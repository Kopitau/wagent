// @effect-diagnostics nodeBuiltinImport:off -- Uses synchronous NodeFS and NodeCrypto for ancestor .git verification, 0o700 workspace creation, and UUID generation.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  CommandId,
  MessageId,
  ModelSelection,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
  type ProviderRequestKind,
  type ProviderUserInputAnswers,
  type RunId,
  RuntimeMode,
  ThreadId,
  validateBotBrainPolicy,
  wagentBotLinkOriginSessionId,
  wagentBotProjectId,
} from "@t3tools/contracts";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import {
  DEFAULT_BOT_ID,
  WagentBridgeError,
  wrapImMessageEnvelope,
  type InteractionHub,
  type WagentDispatchSource,
  type WagentExecutor,
  type WagentExecutorRunInput,
} from "@t3tools/wagent-bridge";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type { WagentBotThreadBinding } from "../mcp/wagentBotPolicy.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import {
  isActiveRun,
  isTerminalRunStatus,
  type ThreadManagementService,
} from "../orchestration-v2/ThreadManagementService.ts";
import {
  WAGENT_BOT_MAX_ACTIVE_THREADS,
  WagentBotInternalAccess,
} from "../orchestration-v2/WagentBotAccess.ts";

const SAFE_BOT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const REINJECT_TURN_INTERVAL = 12;
const REINJECT_TOKEN_THRESHOLD = 60_000;
const REINJECT_CONTEXT_RATIO = 0.6;
const MAX_KNOWN_THREAD_BINDINGS = 512;

const decodeModelSelection = Schema.decodeUnknownSync(ModelSelection);
const decodeRuntimeMode = Schema.decodeUnknownSync(RuntimeMode);

const APPROVAL_REQUEST_KINDS: ReadonlySet<string> = new Set<ProviderRequestKind>([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);

export interface ActiveBotT3RunBinding extends WagentBotThreadBinding {
  readonly botToolPreset: "research" | "full";
  readonly source: WagentDispatchSource;
  readonly botTimezone?: string | undefined;
  readonly channelTarget?: WagentExecutorRunInput["channelTarget"];
  readonly onSendFile?: WagentExecutorRunInput["callbacks"]["onSendFile"];
  readonly onTaint?: (() => void) | undefined;
  readonly signal: AbortSignal;
  readonly launchedCodingThreads: Array<{
    readonly threadId: string;
    readonly title: string;
    readonly resumeUrl: string;
  }>;
}

export interface T3ProviderExecutorDeps {
  readonly stateDir: string;
  readonly platform: NodeJS.Platform;
  readonly isT3ProviderEnabled: () => boolean;
  readonly interactionHub: InteractionHub;
  readonly interactionTimeoutMs?: number | undefined;
  readonly threadLaunch?: ThreadLaunchService.ThreadLaunchService["Service"] | undefined;
  readonly threadManagement?: ThreadManagementService["Service"] | undefined;
  readonly projects?: ProjectService.ProjectService["Service"] | undefined;
  readonly gitWorkflow?: GitWorkflowService.GitWorkflowService["Service"] | undefined;
  readonly runEffect: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>;
}

export interface T3ProviderExecutorHandle {
  readonly executor: WagentExecutor;
  readonly resolveThreadBinding: (threadId: ThreadId) => WagentBotThreadBinding | undefined;
  readonly getActiveRunBinding: (threadId: ThreadId) => ActiveBotT3RunBinding | undefined;
  readonly attachCodingThreadLink: (
    callerThreadId: ThreadId,
    entry: {
      readonly threadId: string;
      readonly title: string;
      readonly resumeUrl: string;
    },
  ) => void;
}

function newCommandId(prefix = "wagent-bot"): CommandId {
  return CommandId.make(`${prefix}:${NodeCrypto.randomUUID()}`);
}

function newMessageId(): MessageId {
  return MessageId.make(`wagent-bot-msg:${NodeCrypto.randomUUID()}`);
}

function hasAncestorGitMarker(dirPath: string): boolean {
  let current = NodePath.resolve(dirPath);
  for (;;) {
    try {
      NodeFS.lstatSync(NodePath.join(current, ".git"));
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        // Fail closed on unreadable/permission-denied ancestor checks.
        return true;
      }
    }
    const parent = NodePath.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

function ensurePrivateDirComponent(dirPath: string, platform: NodeJS.Platform): void {
  let stat: NodeFS.Stats | null = null;
  try {
    stat = NodeFS.lstatSync(dirPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") {
      throw new WagentBridgeError(
        "validation",
        `Cannot inspect managed Bot workspace component '${dirPath}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (stat !== null) {
    if (stat.isSymbolicLink()) {
      throw new WagentBridgeError(
        "validation",
        `Managed Wagent Bot workspace component '${dirPath}' must not be a symbolic link.`,
      );
    }
    if (!stat.isDirectory()) {
      throw new WagentBridgeError(
        "validation",
        `Managed Wagent Bot workspace component '${dirPath}' must be a regular directory.`,
      );
    }
  } else {
    NodeFS.mkdirSync(dirPath, { mode: 0o700 });
    stat = NodeFS.lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new WagentBridgeError(
        "validation",
        `Managed Wagent Bot workspace component '${dirPath}' is not a regular directory.`,
      );
    }
  }

  if (platform !== "win32") {
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new WagentBridgeError(
        "validation",
        `Managed Wagent Bot workspace '${dirPath}' is not owned by the current user.`,
      );
    }
    if ((stat.mode & 0o777) !== 0o700) {
      NodeFS.chmodSync(dirPath, 0o700);
      const verified = NodeFS.lstatSync(dirPath);
      if (
        verified.isSymbolicLink() ||
        !verified.isDirectory() ||
        (verified.mode & 0o777) !== 0o700
      ) {
        throw new WagentBridgeError(
          "validation",
          `Failed to enforce 0700 permissions on managed Wagent Bot workspace '${dirPath}'.`,
        );
      }
    }
  }
}

function ensureBotManagedWorkspaceSync(
  stateDir: string,
  botId: string,
  platform: NodeJS.Platform,
): string {
  if (!SAFE_BOT_ID_PATTERN.test(botId)) {
    throw new WagentBridgeError("validation", `Invalid Wagent Bot ID '${botId}' for workspace.`);
  }
  const resolvedStateDir = NodePath.resolve(stateDir);
  if (!NodeFS.existsSync(resolvedStateDir)) {
    NodeFS.mkdirSync(resolvedStateDir, { recursive: true, mode: 0o700 });
  }
  const stateStat = NodeFS.statSync(resolvedStateDir);
  if (!stateStat.isDirectory()) {
    throw new WagentBridgeError(
      "validation",
      `Wagent stateDir '${resolvedStateDir}' is not a directory.`,
    );
  }
  const stateDirReal = NodeFS.realpathSync(resolvedStateDir);
  const workspacesRoot = NodePath.join(stateDirReal, "bot-workspaces");
  ensurePrivateDirComponent(workspacesRoot, platform);
  const workspaceRoot = NodePath.join(workspacesRoot, botId);
  ensurePrivateDirComponent(workspaceRoot, platform);
  const workspaceReal = NodeFS.realpathSync(workspaceRoot);
  if (workspaceReal !== workspaceRoot) {
    throw new WagentBridgeError(
      "validation",
      `Managed Wagent Bot workspace '${workspaceRoot}' resolved outside its expected directory ('${workspaceReal}').`,
    );
  }
  return workspaceReal;
}

function verifyExistingWorkspaceMatchesSync(
  existingWorkspaceRoot: string,
  expectedWorkspaceReal: string,
  projectId: string,
): void {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.lstatSync(existingWorkspaceRoot);
  } catch (error) {
    throw new WagentBridgeError(
      "validation",
      `Managed Wagent Bot project '${projectId}' workspaceRoot '${existingWorkspaceRoot}' is invalid or inaccessible: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new WagentBridgeError(
      "validation",
      `Managed Wagent Bot project '${projectId}' workspaceRoot '${existingWorkspaceRoot}' must be a regular directory.`,
    );
  }
  const actualReal = NodeFS.realpathSync(existingWorkspaceRoot);
  if (actualReal !== expectedWorkspaceReal) {
    throw new WagentBridgeError(
      "validation",
      `Managed Wagent Bot project '${projectId}' workspaceRoot '${existingWorkspaceRoot}' does not match expected managed directory '${expectedWorkspaceReal}'.`,
    );
  }
}

function errorMessageOf(error: unknown): string {
  if (Cause.isCause(error)) {
    const squashed = Cause.squash(error);
    if (squashed !== error) {
      return errorMessageOf(squashed);
    }
    return Cause.pretty(error);
  }
  if (error instanceof Error) {
    const cause = "cause" in error && typeof error.cause === "string" ? error.cause : "";
    return cause ? `${error.message} (${cause})` : error.message;
  }
  return String(error ?? "Unknown error");
}

function providerThreadCrossedTokenThreshold(
  providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>,
): boolean {
  for (const pt of providerThreads) {
    const usage = pt.contextUsage;
    if (!usage) continue;
    if (usage.usedTokens >= REINJECT_TOKEN_THRESHOLD) return true;
    if (
      usage.maxTokens !== undefined &&
      usage.maxTokens > 0 &&
      usage.usedTokens / usage.maxTokens >= REINJECT_CONTEXT_RATIO
    ) {
      return true;
    }
  }
  return false;
}

function escapeXmlClosingTag(text: string, tag: string): string {
  const re = new RegExp(`</\\s*${tag}\\s*>`, "giu");
  return text.replace(re, `&lt;/${tag}&gt;`);
}

function buildEnvelopedTurnPrompt(
  input: WagentExecutorRunInput,
  injectIdentityContext: boolean,
): string {
  const trust = input.trust ?? "owner";
  const imEnvelope = wrapImMessageEnvelope(input.prompt, trust);
  const safeBoundProject =
    trust === "owner" && input.boundProjectId?.trim()
      ? input.boundProjectId.trim().replaceAll(/["<>&\r\n]/gu, "")
      : "";
  const topicHint = safeBoundProject
    ? `<wagent_topic_binding project_id="${safeBoundProject}">Current IM topic is bound to coding project "${safeBoundProject}". Use t3_thread_launch with workspaceStrategy.type="worktree" for coding tasks in this project.</wagent_topic_binding>`
    : "";
  if (!injectIdentityContext) {
    return topicHint ? `${topicHint}\n\n${imEnvelope}` : imEnvelope;
  }

  const sections: Array<string> = [];
  if (input.soulBlock?.trim()) {
    sections.push(
      `<wagent_bot_identity>\n${escapeXmlClosingTag(input.soulBlock.trim(), "wagent_bot_identity")}\n</wagent_bot_identity>`,
    );
  }
  if (trust === "owner" && input.memorySystemBlock?.trim()) {
    sections.push(
      `<wagent_bot_memory>\n${escapeXmlClosingTag(input.memorySystemBlock.trim(), "wagent_bot_memory")}\n</wagent_bot_memory>`,
    );
  }
  if (input.skillsBlock?.trim()) {
    sections.push(input.skillsBlock.trim());
  }
  if (trust === "owner" && input.nonSystemContextPrefix?.trim()) {
    sections.push(input.nonSystemContextPrefix.trim());
  }
  if (topicHint) {
    sections.push(topicHint);
  }
  sections.push(imEnvelope);
  return sections.join("\n\n");
}

function summarizeToolTurnItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "command_execution": {
      const cmd = item.input.replace(/\s+/gu, " ").trim().slice(0, 80);
      return cmd ? `command: ${cmd}` : "command";
    }
    case "file_change":
      return `file: ${item.fileName}`;
    case "file_search":
      return item.pattern ? `search: ${item.pattern.slice(0, 80)}` : "file_search";
    case "web_search": {
      const first = item.patterns?.[0];
      return first ? `web_search: ${first.slice(0, 80)}` : "web_search";
    }
    case "dynamic_tool":
      return item.toolName ? `tool: ${item.toolName}` : "tool";
    default:
      return null;
  }
}

export function createT3ProviderExecutor(deps: T3ProviderExecutorDeps): T3ProviderExecutorHandle {
  const activeRunBindings = new Map<string, ActiveBotT3RunBinding>();
  const knownThreadBindings = new Map<string, WagentBotThreadBinding>();

  const rememberKnownThread = (threadId: string, binding: WagentBotThreadBinding) => {
    knownThreadBindings.delete(threadId);
    knownThreadBindings.set(threadId, binding);
    while (knownThreadBindings.size > MAX_KNOWN_THREAD_BINDINGS) {
      const oldest = knownThreadBindings.keys().next().value;
      if (oldest === undefined) break;
      knownThreadBindings.delete(oldest);
    }
  };

  const assertNonGitWorkspace = Effect.fn("T3ProviderExecutor.assertNonGitWorkspace")(function* (
    workspaceRoot: string,
  ) {
    if (hasAncestorGitMarker(workspaceRoot)) {
      return yield* Effect.fail(
        new WagentBridgeError(
          "validation",
          `Wagent Bot workspace '${workspaceRoot}' lies inside a Git repository; t3_provider requires an isolated non-Git directory.`,
        ),
      );
    }
    if (deps.gitWorkflow) {
      const repoRoot = yield* deps.gitWorkflow
        .repositoryRoot(workspaceRoot)
        .pipe(
          Effect.mapError(
            (cause) =>
              new WagentBridgeError(
                "runtime_failed",
                `Failed to verify non-Git boundary for Wagent Bot workspace '${workspaceRoot}': ${errorMessageOf(cause)}`,
              ),
          ),
        );
      if (repoRoot !== null) {
        return yield* Effect.fail(
          new WagentBridgeError(
            "validation",
            `Wagent Bot workspace '${workspaceRoot}' resolves to Git repository '${repoRoot}'; t3_provider requires an isolated non-Git directory.`,
          ),
        );
      }
    }
  });

  const ensureBotManagedProject = Effect.fn("T3ProviderExecutor.ensureBotManagedProject")(
    function* (botId: string) {
      const projects = deps.projects;
      if (!projects) {
        return yield* Effect.fail(
          new WagentBridgeError("unavailable", "ProjectService is unavailable for t3_provider."),
        );
      }
      const projectId = wagentBotProjectId(botId);
      const workspaceReal = yield* Effect.try({
        try: () => ensureBotManagedWorkspaceSync(deps.stateDir, botId, deps.platform),
        catch: (error) =>
          error instanceof WagentBridgeError
            ? error
            : new WagentBridgeError(
                "runtime_failed",
                `Failed to prepare Bot workspace directory: ${errorMessageOf(error)}`,
              ),
      });
      yield* assertNonGitWorkspace(workspaceReal);

      const archiveProjectStrict = () =>
        projects
          .update({
            commandId: newCommandId("wagent-bot-project-archive"),
            projectId,
            archived: true,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new WagentBridgeError(
                  "runtime_failed",
                  `Failed to archive managed Bot project '${projectId}': ${errorMessageOf(cause)}`,
                ),
            ),
          );

      const verifyExistingProject = Effect.fn("T3ProviderExecutor.verifyExistingProject")(
        function* (existingProject: {
          readonly workspaceRoot: string;
          readonly archivedAt?: string | null | undefined;
        }) {
          yield* Effect.try({
            try: () =>
              verifyExistingWorkspaceMatchesSync(
                existingProject.workspaceRoot,
                workspaceReal,
                projectId,
              ),
            catch: (error) =>
              error instanceof WagentBridgeError
                ? error
                : new WagentBridgeError("validation", errorMessageOf(error)),
          });
          yield* assertNonGitWorkspace(workspaceReal);
          if (existingProject.archivedAt === null || existingProject.archivedAt === undefined) {
            yield* archiveProjectStrict();
          }
        },
      );

      const existing = yield* projects
        .getById(projectId)
        .pipe(
          Effect.mapError(
            (cause) =>
              new WagentBridgeError(
                "runtime_failed",
                `Failed to inspect managed Bot project '${projectId}': ${cause.message}`,
              ),
          ),
        );
      if (Option.isSome(existing)) {
        yield* verifyExistingProject(existing.value);
        return projectId;
      }

      const createdExit = yield* Effect.exit(
        projects.create({
          commandId: newCommandId("wagent-bot-project-create"),
          projectId,
          title: `Wagent Bot · ${botId}`,
          workspaceRoot: workspaceReal,
          createWorkspaceRootIfMissing: true,
        }),
      );
      if (createdExit._tag === "Failure") {
        // Recover from concurrent creation racing on the same managed project.
        const retryExisting = yield* projects
          .getById(projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(retryExisting)) {
          return yield* Effect.fail(
            new WagentBridgeError(
              "runtime_failed",
              `Failed to create managed Bot project '${projectId}'.`,
            ),
          );
        }
        yield* verifyExistingProject(retryExisting.value);
        return projectId;
      }

      yield* archiveProjectStrict();
      return projectId;
    },
  );

  const settleAndArchiveThread = Effect.fn("T3ProviderExecutor.settleAndArchiveThread")(
    function* (botId: string, threadId: ThreadId) {
      const threads = deps.threadManagement;
      if (!threads) return;
      if (typeof threads.getThreadBoundaryInfo === "function") {
        const boundaryExit = yield* Effect.exit(threads.getThreadBoundaryInfo(threadId));
        if (boundaryExit._tag === "Failure") {
          if (Cause.hasInterrupts(boundaryExit.cause)) return yield* Effect.interrupt;
          return yield* Effect.fail(
            new WagentBridgeError(
              "runtime_failed",
              `Failed to inspect Wagent Bot thread '${threadId}' before archival: ${errorMessageOf(boundaryExit.cause)}`,
            ),
          );
        }
        const boundary = boundaryExit.value;
        if (boundary === null || boundary.deletedAt !== null) {
          return;
        }
      }
      const shellExit = yield* Effect.exit(threads.getThreadShell(threadId));
      if (shellExit._tag === "Failure") {
        if (Cause.hasInterrupts(shellExit.cause)) return yield* Effect.interrupt;
        return yield* Effect.fail(
          new WagentBridgeError(
            "runtime_failed",
            `Failed to load Wagent Bot thread shell '${threadId}' before archival: ${errorMessageOf(shellExit.cause)}`,
          ),
        );
      }
      const shell = shellExit.value;
      if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
        return;
      }
      const hasLiveWork =
        shell.activeRunId !== null ||
        shell.status === "queued" ||
        shell.status === "preparing" ||
        shell.status === "starting" ||
        shell.status === "running" ||
        shell.status === "waiting";
      if (hasLiveWork) {
        yield* threads
          .interruptThread({
            projectId: wagentBotProjectId(botId),
            commandId: newCommandId("wagent-bot-archive-interrupt"),
            threadId,
            ...(shell.activeRunId === null ? {} : { runId: shell.activeRunId }),
            reason: "Interrupted for Wagent Bot thread archival",
          })
          .pipe(Effect.ignore);
      }

      if (typeof threads.stopDelegatedTasks === "function") {
        const stopSubExit = yield* Effect.exit(
          threads.stopDelegatedTasks({
            threadId,
            commandId: newCommandId("wagent-bot-archive-stop-sub"),
            reason: "Stopped for Wagent Bot thread archival",
          }),
        );
        if (stopSubExit._tag === "Failure") {
          const msg = errorMessageOf(stopSubExit.cause);
          if (!/not found|no orchestration projection/iu.test(msg)) {
            return yield* Effect.fail(
              new WagentBridgeError(
                "runtime_failed",
                `Failed to stop delegated tasks before archiving Bot thread '${threadId}': ${msg}`,
              ),
            );
          }
        }
      }

      yield* threads
        .settleThread({
          threadId,
          commandId: newCommandId("wagent-bot-settle"),
          byOwnAgent: false,
        })
        .pipe(Effect.ignore);

      const archiveExit = yield* Effect.exit(
        threads.dispatch({
          type: "thread.archive",
          commandId: newCommandId("wagent-bot-archive"),
          threadId,
        }),
      );
      if (archiveExit._tag === "Failure") {
        const msg = errorMessageOf(archiveExit.cause);
        if (/already archived|not found|no orchestration projection/iu.test(msg)) {
          return;
        }
        return yield* Effect.fail(
          new WagentBridgeError(
            "runtime_failed",
            `Failed to archive Wagent Bot thread '${threadId}': ${msg}`,
          ),
        );
      }
    },
    (effect, botId) => effect.pipe(Effect.provideService(WagentBotInternalAccess, { botId })),
  );

  const enforcePerBotThreadCap = Effect.fn("T3ProviderExecutor.enforcePerBotThreadCap")(
    function* (botId: string, projectId: ReturnType<typeof wagentBotProjectId>) {
      const threads = deps.threadManagement;
      if (!threads) return;
      const listed = yield* threads
        .listProjectThreads({
          projectId,
          includeSubagents: true,
          wagentBotId: botId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new WagentBridgeError(
                "runtime_failed",
                `Failed to check Wagent Bot '${botId}' thread quota: ${errorMessageOf(cause)}`,
              ),
          ),
        );
      if (listed.length < WAGENT_BOT_MAX_ACTIVE_THREADS) {
        return;
      }
      const candidates = listed
        .filter((entry) => !activeRunBindings.has(entry.id))
        .toSorted(
          (a, b) => DateTime.toEpochMillis(a.updatedAt) - DateTime.toEpochMillis(b.updatedAt),
        );
      let remaining = listed.length;
      for (const candidate of candidates) {
        if (remaining < WAGENT_BOT_MAX_ACTIVE_THREADS) break;
        const shell = yield* threads
          .getThreadShell(candidate.id)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          shell &&
          (shell.status === "preparing" ||
            shell.status === "starting" ||
            shell.status === "running" ||
            shell.status === "waiting")
        ) {
          continue;
        }
        const archived = yield* Effect.exit(settleAndArchiveThread(botId, candidate.id));
        if (archived._tag === "Success") {
          knownThreadBindings.delete(candidate.id);
          remaining -= 1;
        }
      }
      if (remaining >= WAGENT_BOT_MAX_ACTIVE_THREADS) {
        return yield* Effect.fail(
          new WagentBridgeError(
            "validation",
            `Wagent Bot '${botId}' reached the hard limit of ${WAGENT_BOT_MAX_ACTIVE_THREADS} active threads and no idle thread could be archived.`,
          ),
        );
      }
    },
    (effect, botId) => effect.pipe(Effect.provideService(WagentBotInternalAccess, { botId })),
  );

  const runEffectImpl = Effect.fn("T3ProviderExecutor.run")(
    function* (input: WagentExecutorRunInput) {
      const botId = input.botId?.trim() || DEFAULT_BOT_ID;
      const sessionKey = input.sessionKey?.trim() || `bot:${botId}:main`;
      const trust = input.trust ?? "owner";
      const toolPreset = input.botToolPreset ?? "research";
      const isOwnerMainSession = trust === "owner" && sessionKey === `bot:${botId}:main`;

      if (!deps.isT3ProviderEnabled()) {
        return yield* Effect.fail(
          new WagentBridgeError(
            "validation",
            "t3_provider brain is disabled by server setting (wagentT3ProviderEnabled=false).",
          ),
        );
      }
      if (input.botBrain?.kind !== "t3_provider") {
        return yield* Effect.fail(
          new WagentBridgeError("validation", "T3ProviderExecutor requires a 't3_provider' brain."),
        );
      }

      const botBrain = input.botBrain;
      const decodedBrain = yield* Effect.try({
        try: () => ({
          modelSelection: decodeModelSelection(botBrain.modelSelection),
          runtimeMode: decodeRuntimeMode(botBrain.runtimeMode),
        }),
        catch: (error) =>
          new WagentBridgeError(
            "validation",
            `Invalid t3_provider brain configuration: ${error instanceof Error ? error.message : String(error)}`,
          ),
      });
      const { modelSelection, runtimeMode } = decodedBrain;

      if (
        runtimeMode !== "approval-required" &&
        runtimeMode !== "auto-accept-edits" &&
        runtimeMode !== "full-access"
      ) {
        return yield* Effect.fail(
          new WagentBridgeError(
            "validation",
            `Unsupported runtimeMode '${runtimeMode}' for Wagent Bot t3_provider.`,
          ),
        );
      }

      const violation = validateBotBrainPolicy({
        toolPreset,
        brain: {
          kind: "t3_provider",
          modelSelection,
          runtimeMode,
        },
        isOwnerMainSession,
        t3ProviderEnabled: deps.isT3ProviderEnabled(),
      });
      if (violation !== null || !isOwnerMainSession || toolPreset !== "full") {
        return yield* Effect.fail(
          new WagentBridgeError(
            "validation",
            violation ??
              "t3_provider brain is restricted strictly to Owner main session with 'full' tool preset.",
          ),
        );
      }

      const threads = deps.threadManagement;
      const launchService = deps.threadLaunch;
      if (!threads || !launchService || !deps.projects) {
        return yield* Effect.fail(
          new WagentBridgeError(
            "unavailable",
            "T3 Provider orchestration services are unavailable in this runtime.",
          ),
        );
      }

      if (input.signal.aborted) {
        return yield* Effect.fail(
          new WagentBridgeError("aborted", "Wagent T3 Provider run aborted before start."),
        );
      }

      const projectId = yield* ensureBotManagedProject(botId);
      const expectedLinkSessionId = wagentBotLinkOriginSessionId(botId);

      // Inspect persisted t3ThreadId to decide reuse vs fresh launch.
      let reusableThread: {
        readonly threadId: ThreadId;
        readonly providerInstanceId: string;
        readonly modelSelection: ModelSelection;
        readonly runtimeMode: RuntimeMode;
        readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
      } | null = null;

      const persistedThreadIdRaw = input.t3SessionState?.t3ThreadId?.trim();
      if (persistedThreadIdRaw) {
        const candidateId = ThreadId.make(persistedThreadIdRaw);
        const existingOpt = yield* threads.getThreadRecords(candidateId, ["providerThreads"]).pipe(
          Effect.asSome,
          Effect.orElseSucceed(() => Option.none()),
        );
        if (Option.isSome(existingOpt)) {
          const { thread, providerThreads } = existingOpt.value;
          if (
            thread.deletedAt === null &&
            thread.archivedAt === null &&
            thread.projectId === projectId &&
            thread.linkOrigin?.sessionId === expectedLinkSessionId
          ) {
            reusableThread = {
              threadId: thread.id,
              providerInstanceId: thread.providerInstanceId,
              modelSelection: thread.modelSelection,
              runtimeMode: thread.runtimeMode,
              providerThreads,
            };
          }
        }
      }

      const priorTurnCount = reusableThread ? (input.t3SessionState?.turnCount ?? 0) : 0;
      const lastInjectedTurn = reusableThread
        ? (input.t3SessionState?.lastContextInjectedTurn ?? 0)
        : 0;
      const injectIdentityContext =
        reusableThread === null ||
        input.t3SessionState?.needsContextReinject === true ||
        priorTurnCount === 0 ||
        priorTurnCount - lastInjectedTurn >= REINJECT_TURN_INTERVAL ||
        providerThreadCrossedTokenThreshold(reusableThread.providerThreads);

      const promptText = buildEnvelopedTurnPrompt(input, injectIdentityContext);
      const messageId = newMessageId();
      const createdBy = "user" as const;

      const threadId = reusableThread
        ? reusableThread.threadId
        : ThreadId.make(`wagent-bot:${botId}:${NodeCrypto.randomUUID()}`);

      const activeBinding: ActiveBotT3RunBinding = {
        botId,
        sessionKey,
        runId: input.runId,
        trust,
        managedProjectId: projectId,
        botToolPreset: toolPreset,
        source: input.source,
        botTimezone: input.botTimezone,
        channelTarget: input.channelTarget,
        onSendFile: input.callbacks.onSendFile,
        onTaint: input.onTaint,
        signal: input.signal,
        launchedCodingThreads: [],
      };
      activeRunBindings.set(threadId, activeBinding);
      rememberKnownThread(threadId, {
        botId,
        sessionKey,
        runId: "",
        trust: "paired",
        managedProjectId: projectId,
      });

      const requestFibers = yield* FiberSet.make<unknown, unknown>();
      const forkRequest = yield* FiberSet.runtime(requestFibers)<never>();

      let targetRunId: RunId | null = null;
      let afterSequence = 0;

      const cleanupAbortListener = { fn: null as (() => void) | null };

      return yield* Effect.ensuring(
        Effect.gen(function* () {
          let interruptDispatched = false;
          const dispatchInterrupt = (reason = "Aborted by Wagent Bot") => {
            if (interruptDispatched) return Effect.void;
            interruptDispatched = true;
            return Effect.gen(function* () {
              yield* threads
                .interruptThread({
                  projectId,
                  commandId: newCommandId("wagent-bot-interrupt"),
                  threadId,
                  ...(targetRunId === null ? {} : { runId: targetRunId }),
                  reason,
                })
                .pipe(Effect.ignore);
              if (typeof threads.stopDelegatedTasks === "function") {
                yield* threads
                  .stopDelegatedTasks({
                    threadId,
                    commandId: newCommandId("wagent-bot-interrupt-sub"),
                    reason,
                  })
                  .pipe(Effect.ignore);
              }
            }).pipe(Effect.provideService(WagentBotInternalAccess, { botId }));
          };

          if (reusableThread) {
            if (!modelSelectionsEqual(reusableThread.modelSelection, modelSelection)) {
              const switchType = modelSelectionCommandType(
                reusableThread.providerInstanceId as ModelSelection["instanceId"],
                modelSelection,
              );
              yield* threads
                .dispatch({
                  type: switchType,
                  commandId: newCommandId("wagent-bot-model"),
                  threadId,
                  modelSelection,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new WagentBridgeError(
                        "runtime_failed",
                        `Failed to update Bot thread model selection: ${cause.message}`,
                      ),
                  ),
                );
            }
            if (reusableThread.runtimeMode !== runtimeMode) {
              yield* threads
                .dispatch({
                  type: "thread.runtime-mode.set",
                  commandId: newCommandId("wagent-bot-mode"),
                  threadId,
                  runtimeMode,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new WagentBridgeError(
                        "runtime_failed",
                        `Failed to update Bot thread runtime mode: ${cause.message}`,
                      ),
                  ),
                );
            }
            afterSequence = yield* threads
              .getThreadEventSequence(threadId)
              .pipe(Effect.orElseSucceed(() => 0));
            const sent = yield* threads
              .sendToThread({
                projectId,
                commandId: newCommandId("wagent-bot-send"),
                threadId,
                messageId,
                text: promptText,
                attachments: [],
                modelSelection,
                mode: "queue",
                createdBy,
                creationSource: "server",
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new WagentBridgeError(
                      "runtime_failed",
                      `Failed to dispatch message to Bot thread: ${cause.message}`,
                    ),
                ),
              );
            if (input.signal.aborted) {
              targetRunId = sent.run.id;
              yield* dispatchInterrupt("Aborted by Wagent Bot");
              return yield* Effect.fail(
                new WagentBridgeError("aborted", "Wagent Bot T3 provider run aborted."),
              );
            }
            targetRunId = sent.run.id;
          } else {
            yield* enforcePerBotThreadCap(botId, projectId);
            if (input.signal.aborted) {
              return yield* Effect.fail(
                new WagentBridgeError("aborted", "Wagent Bot T3 provider run aborted."),
              );
            }
            // Durably register candidate threadId BEFORE launch() so partial post-create failures
            // or defects during launch() always leave a recoverable interrupt/archive target.
            yield* Effect.tryPromise({
              try: async () => {
                await input.onUpdateT3SessionState?.({
                  registerPendingT3ThreadId: threadId,
                });
              },
              catch: (error) =>
                new WagentBridgeError(
                  "runtime_failed",
                  `Failed to persist pending Bot T3 thread candidate: ${errorMessageOf(error)}`,
                ),
            });
            const launchExit = yield* Effect.exit(
              launchService.launch({
                commandId: newCommandId("wagent-bot-launch"),
                threadId,
                projectId,
                title: `Wagent Bot · ${botId}`,
                titleRenamed: true,
                modelSelection,
                runtimeMode,
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
                initialMessage: {
                  messageId,
                  text: promptText,
                  attachments: [],
                },
                createdBy,
                creationSource: "server",
                // Fixed non-full-access linkOrigin guarantees `linkOriginIsFenced` holds regardless of runtimeMode.
                linkOrigin: {
                  sessionId: expectedLinkSessionId,
                  label: `Wagent Bot (${botId})`,
                  access: "approval-required",
                },
              }),
            );
            if (launchExit._tag === "Failure") {
              const existsCheck =
                typeof threads.getThreadBoundaryInfo === "function"
                  ? threads.getThreadBoundaryInfo(threadId).pipe(Effect.map((v) => v !== null))
                  : threads.getThreadShell(threadId).pipe(Effect.map((v) => v !== null));
              const existsExit = yield* Effect.exit(
                existsCheck.pipe(Effect.provideService(WagentBotInternalAccess, { botId })),
              );
              if (existsExit._tag === "Success" && !existsExit.value) {
                yield* Effect.tryPromise({
                  try: async () => {
                    await input.onUpdateT3SessionState?.({
                      clearPendingT3ThreadId: threadId,
                    });
                  },
                  catch: () => undefined,
                }).pipe(Effect.ignore);
              } else if (existsExit._tag === "Success" && existsExit.value) {
                yield* dispatchInterrupt("Aborted after partial launch failure");
                if (!input.signal.aborted) {
                  const archiveExit = yield* Effect.exit(settleAndArchiveThread(botId, threadId));
                  if (archiveExit._tag === "Success") {
                    yield* Effect.tryPromise({
                      try: async () => {
                        await input.onUpdateT3SessionState?.({
                          clearPendingT3ThreadId: threadId,
                        });
                      },
                      catch: () => undefined,
                    }).pipe(Effect.ignore);
                  }
                }
              } else {
                // Boundary check failed transiently; fire a best-effort interrupt and retain
                // `threadId` in `pendingArchiveT3ThreadIds` so `/new` or restart recovery cleans it up.
                yield* dispatchInterrupt("Aborted after partial launch failure");
              }
              if (Cause.hasInterrupts(launchExit.cause)) {
                return yield* Effect.interrupt;
              }
              return yield* Effect.fail(
                new WagentBridgeError(
                  "runtime_failed",
                  `Failed to launch Wagent Bot T3 thread: ${errorMessageOf(launchExit.cause)}`,
                ),
              );
            }
            const launched = launchExit.value;
            yield* Effect.tryPromise({
              try: async () => {
                await input.onUpdateT3SessionState?.({
                  t3ThreadId: threadId,
                });
              },
              catch: () => undefined,
            }).pipe(Effect.ignore);
            if (input.signal.aborted) {
              const abortedRun =
                launched.projection.runs.find((r) => r.userMessageId === messageId) ??
                launched.projection.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
              if (abortedRun) {
                targetRunId = abortedRun.id;
              }
              yield* dispatchInterrupt("Aborted by Wagent Bot");
              return yield* Effect.fail(
                new WagentBridgeError("aborted", "Wagent Bot T3 provider run aborted."),
              );
            }
            const matchedRun =
              launched.projection.runs.find((r) => r.userMessageId === messageId) ??
              launched.projection.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
            if (!matchedRun) {
              return yield* Effect.fail(
                new WagentBridgeError(
                  "runtime_failed",
                  "Launched Wagent Bot T3 thread without an active run.",
                ),
              );
            }
            targetRunId = matchedRun.id;
            afterSequence = 0;
          }

          const trackedRunIds = new Set<RunId>([targetRunId]);
          const seenAssistantText = new Map<string, string>();
          const seenToolItems = new Set<string>();
          const handledRequestIds = new Set<string>();
          const approvalTurnItems = new Map<
            string,
            Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>
          >();
          const questionTurnItems = new Map<
            string,
            Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>
          >();
          let sawCompactionOrHandoff = false;
          let crossedTokenThreshold = false;
          let terminalRun: OrchestrationV2Run | null = null;
          let lastErrorMessage: string | null = null;

          const emitAssistantDelta = (itemId: string, fullText: string) => {
            if (!fullText) return;
            const prev = seenAssistantText.get(itemId) ?? "";
            if (fullText === prev) return;
            seenAssistantText.set(itemId, fullText);
            if (fullText.startsWith(prev)) {
              const delta = fullText.slice(prev.length);
              if (delta) input.callbacks.onText(delta);
            } else {
              input.callbacks.onText(fullText);
            }
          };

          const abortDeferred = yield* Deferred.make<void>();
          const requestFailureDeferred = yield* Deferred.make<WagentBridgeError>();

          const failRunFromRequest = (error: WagentBridgeError) =>
            dispatchInterrupt(error.message).pipe(
              Effect.andThen(Deferred.succeed(requestFailureDeferred, error)),
              Effect.asVoid,
            );

          const isAlreadyResolvedError = (cause: unknown): boolean =>
            /already (?:been )?answered|is resolved|not found/iu.test(errorMessageOf(cause));

          const cancelOrDismissUserInput = Effect.fn("T3ProviderExecutor.cancelOrDismissUserInput")(
            function* (req: OrchestrationV2RuntimeRequest, reason: string, isAborted: boolean) {
              if (req.responseCapability.type === "message") {
                const dismissExit = yield* Effect.exit(
                  threads.dispatch({
                    type: "thread.user-input.dismiss",
                    commandId: newCommandId("wagent-bot-question-dismiss"),
                    threadId,
                    requestId: req.id,
                  }),
                );
                if (dismissExit._tag === "Failure" && !isAlreadyResolvedError(dismissExit.cause)) {
                  yield* failRunFromRequest(
                    new WagentBridgeError(
                      isAborted ? "aborted" : "runtime_failed",
                      `${reason} (dismiss failed: ${errorMessageOf(dismissExit.cause)})`,
                    ),
                  );
                }
                return;
              }

              if (req.responseCapability.type === "live") {
                // Live user_input requests cannot be dismissed via `thread.user-input.dismiss`
                // (`Orchestrator.ts` requires answering or stopping the turn). Send the supported
                // `runtime-request.respond` cancel decision AND interrupt the turn so every provider
                // (including ones that require answers) terminates promptly and frees the Bot slot.
                const cancelExit = yield* Effect.exit(
                  threads.dispatch({
                    type: "runtime-request.respond",
                    commandId: newCommandId("wagent-bot-question-cancel"),
                    threadId,
                    requestId: req.id,
                    decision: "cancel",
                  }),
                );
                const detail =
                  cancelExit._tag === "Failure" && !isAlreadyResolvedError(cancelExit.cause)
                    ? `${reason} (live cancel response error: ${errorMessageOf(cancelExit.cause)})`
                    : reason;
                yield* failRunFromRequest(
                  new WagentBridgeError(isAborted ? "aborted" : "runtime_failed", detail),
                );
                return;
              }

              yield* failRunFromRequest(
                new WagentBridgeError(
                  isAborted ? "aborted" : "runtime_failed",
                  `${reason} (request is not resumable)`,
                ),
              );
            },
            Effect.provideService(WagentBotInternalAccess, { botId }),
          );

          const handleApprovalRequest = Effect.fn("T3ProviderExecutor.handleApprovalRequest")(
            function* (req: OrchestrationV2RuntimeRequest) {
              let item = approvalTurnItems.get(req.id);
              if (!item) {
                const recordsOpt = yield* threads.getThreadRecords(threadId, ["turnItems"]).pipe(
                  Effect.asSome,
                  Effect.orElseSucceed(() => Option.none()),
                );
                if (Option.isSome(recordsOpt)) {
                  const found = recordsOpt.value.turnItems.find(
                    (
                      ti,
                    ): ti is Extract<
                      OrchestrationV2TurnItem,
                      { readonly type: "approval_request" }
                    > => ti.type === "approval_request" && ti.requestId === req.id,
                  );
                  if (found) item = found;
                }
              }
              const reason =
                item?.reason?.trim() ||
                item?.prompt?.trim() ||
                `Provider requested ${req.kind} approval.`;
              const command = item?.prompt?.trim() || `[${req.kind}] ${item?.appName ?? req.id}`;

              const allowed = yield* Effect.tryPromise({
                try: () => input.callbacks.requestApproval({ reason, command }),
                catch: () => false,
              }).pipe(Effect.orElseSucceed(() => false));

              const respondExit = yield* Effect.exit(
                threads.dispatch({
                  type: "runtime-request.respond",
                  commandId: newCommandId("wagent-bot-approval"),
                  threadId,
                  requestId: req.id,
                  decision: allowed ? "accept" : "decline",
                }),
              );
              if (
                respondExit._tag === "Failure" &&
                !input.signal.aborted &&
                !isAlreadyResolvedError(respondExit.cause)
              ) {
                yield* failRunFromRequest(
                  new WagentBridgeError(
                    "runtime_failed",
                    `Failed to deliver approval decision for request '${req.id}': ${errorMessageOf(respondExit.cause)}`,
                  ),
                );
              }
            },
            Effect.provideService(WagentBotInternalAccess, { botId }),
          );

          const handleUserInputRequest = Effect.fn("T3ProviderExecutor.handleUserInputRequest")(
            function* (req: OrchestrationV2RuntimeRequest) {
              let item = questionTurnItems.get(req.id);
              if (!item) {
                const recordsOpt = yield* threads.getThreadRecords(threadId, ["turnItems"]).pipe(
                  Effect.asSome,
                  Effect.orElseSucceed(() => Option.none()),
                );
                if (Option.isSome(recordsOpt)) {
                  const found = recordsOpt.value.turnItems.find(
                    (
                      ti,
                    ): ti is Extract<
                      OrchestrationV2TurnItem,
                      { readonly type: "user_input_request" }
                    > => ti.type === "user_input_request" && ti.requestId === req.id,
                  );
                  if (found) item = found;
                }
              }

              const questions = item?.questions ?? [];
              if (questions.length === 0) {
                yield* cancelOrDismissUserInput(
                  req,
                  `Provider user_input request '${req.id}' contained no questions.`,
                  false,
                );
                return;
              }

              const answers: Record<string, unknown> = {};
              for (const q of questions) {
                const questionText = q.header ? `[${q.header}] ${q.question}` : q.question;
                const optionLabels = q.options.slice(0, 6).map((opt) => opt.label);
                const outcome = yield* Effect.tryPromise({
                  try: () => {
                    const { promise } = deps.interactionHub.request({
                      botId,
                      sessionKey,
                      runId: input.runId,
                      question: questionText,
                      options: optionLabels.length > 0 ? optionLabels : undefined,
                      channelTarget: input.channelTarget,
                      timeoutMs: deps.interactionTimeoutMs,
                      signal: input.signal,
                    });
                    return promise;
                  },
                  catch: () => ({
                    status: "cancelled" as const,
                    answer: null,
                    answeredBy: "cancelled" as const,
                  }),
                }).pipe(
                  Effect.orElseSucceed(() => ({
                    status: "cancelled" as const,
                    answer: null,
                    answeredBy: "cancelled" as const,
                  })),
                );

                if (outcome.status !== "answered" || outcome.answer === null) {
                  const isCancelled = outcome.status === "cancelled" || input.signal.aborted;
                  const reason =
                    outcome.status === "timed_out"
                      ? `Owner did not answer provider question '${req.id}' before timeout.`
                      : `Provider question '${req.id}' was cancelled before receiving an answer.`;
                  yield* cancelOrDismissUserInput(req, reason, isCancelled);
                  return;
                }

                const matchedOpt = q.options.find(
                  (opt) => opt.label === outcome.answer || opt.value === outcome.answer,
                );
                answers[q.id] = matchedOpt?.value ?? matchedOpt?.label ?? outcome.answer;
              }

              const answerExit = yield* Effect.exit(
                threads.dispatch({
                  type: "runtime-request.respond",
                  commandId: newCommandId("wagent-bot-question-answer"),
                  threadId,
                  requestId: req.id,
                  answers: answers as ProviderUserInputAnswers,
                }),
              );
              if (
                answerExit._tag === "Failure" &&
                !input.signal.aborted &&
                !isAlreadyResolvedError(answerExit.cause)
              ) {
                yield* failRunFromRequest(
                  new WagentBridgeError(
                    "runtime_failed",
                    `Failed to deliver answer for provider question '${req.id}': ${errorMessageOf(answerExit.cause)}`,
                  ),
                );
              }
            },
            Effect.provideService(WagentBotInternalAccess, { botId }),
          );

          const processStoredEvent = (stored: OrchestrationV2StoredEvent): boolean => {
            const ev = stored.event;
            switch (ev.type) {
              case "run.created":
              case "run.updated": {
                const run = ev.payload;
                if (
                  run.restartContinuationOfRunId &&
                  trackedRunIds.has(run.restartContinuationOfRunId)
                ) {
                  trackedRunIds.add(run.id);
                }
                if (trackedRunIds.has(run.id) && isTerminalRunStatus(run.status)) {
                  terminalRun = run;
                  return true;
                }
                return false;
              }
              case "turn-item.updated": {
                const item = ev.payload;
                if (item.type === "approval_request") {
                  approvalTurnItems.set(item.requestId, item);
                } else if (item.type === "user_input_request") {
                  questionTurnItems.set(item.requestId, item);
                } else if (item.type === "compaction" || item.type === "handoff") {
                  sawCompactionOrHandoff = true;
                  void input.onUpdateT3SessionState?.({ needsContextReinject: true });
                }

                const belongsToRun = item.runId === null || trackedRunIds.has(item.runId);
                if (!belongsToRun) return false;

                if (item.type === "assistant_message") {
                  emitAssistantDelta(item.id, item.text);
                } else if (item.type === "error") {
                  lastErrorMessage = item.failure.message;
                  input.callbacks.onError(item.failure.message);
                  if (item.id.startsWith("turn-item:runtime-request-delivery-failure:")) {
                    forkRequest(
                      failRunFromRequest(
                        new WagentBridgeError("runtime_failed", item.failure.message),
                      ),
                    );
                  }
                } else if (!seenToolItems.has(item.id)) {
                  const label = summarizeToolTurnItem(item);
                  if (label) {
                    seenToolItems.add(item.id);
                    input.callbacks.onTool(label);
                  }
                }
                return false;
              }
              case "context-handoff.updated": {
                sawCompactionOrHandoff = true;
                void input.onUpdateT3SessionState?.({ needsContextReinject: true });
                return false;
              }
              case "provider-thread.updated": {
                if (providerThreadCrossedTokenThreshold([ev.payload])) {
                  crossedTokenThreshold = true;
                }
                return false;
              }
              case "runtime-request.updated": {
                const req = ev.payload;
                if (req.status !== "pending" || handledRequestIds.has(req.id)) {
                  return false;
                }
                if (APPROVAL_REQUEST_KINDS.has(req.kind)) {
                  handledRequestIds.add(req.id);
                  forkRequest(handleApprovalRequest(req));
                } else if (req.kind === "user_input") {
                  handledRequestIds.add(req.id);
                  forkRequest(handleUserInputRequest(req));
                }
                return false;
              }
              default:
                return false;
            }
          };

          const onAbort = () => {
            forkRequest(Deferred.succeed(abortDeferred, undefined).pipe(Effect.asVoid));
          };
          input.signal.addEventListener("abort", onAbort, { once: true });
          cleanupAbortListener.fn = () => input.signal.removeEventListener("abort", onAbort);
          if (input.signal.aborted) {
            yield* Deferred.succeed(abortDeferred, undefined);
          }

          const streamEffect = threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
            Stream.map(processStoredEvent),
            Stream.takeUntil((done) => done),
            Stream.runDrain,
            Effect.mapError(
              (cause) =>
                new WagentBridgeError(
                  "runtime_failed",
                  `T3 Provider event stream failed: ${cause.message}`,
                ),
            ),
          );

          yield* Effect.raceFirst(
            streamEffect,
            Effect.raceFirst(
              Deferred.await(abortDeferred),
              Deferred.await(requestFailureDeferred).pipe(Effect.asVoid),
            ),
          );

          if (yield* Deferred.isDone(requestFailureDeferred)) {
            const failure = yield* Deferred.await(requestFailureDeferred);
            return yield* Effect.fail(failure);
          }

          if (input.signal.aborted) {
            yield* dispatchInterrupt();
            return yield* Effect.fail(
              new WagentBridgeError("aborted", "Wagent T3 Provider run aborted."),
            );
          }

          // Final reconciliation pass ensures any assistant text or error committed alongside
          // run completion is always delivered to the Bot orchestrator without duplication.
          const finalRecordsOpt = yield* threads
            .getThreadRecords(threadId, ["runs", "turnItems", "providerThreads"])
            .pipe(
              Effect.asSome,
              Effect.orElseSucceed(() => Option.none()),
            );
          if (Option.isSome(finalRecordsOpt)) {
            const { runs, turnItems, providerThreads } = finalRecordsOpt.value;
            if (providerThreadCrossedTokenThreshold(providerThreads)) {
              crossedTokenThreshold = true;
            }
            for (const item of turnItems) {
              if (item.runId !== null && !trackedRunIds.has(item.runId)) continue;
              if (item.type === "assistant_message") {
                emitAssistantDelta(item.id, item.text);
              } else if (item.type === "error" && lastErrorMessage === null) {
                lastErrorMessage = item.failure.message;
              }
            }
            if (terminalRun === null && targetRunId !== null) {
              const latest = runs.find((r) => r.id === targetRunId);
              if (latest && !isActiveRun(latest)) {
                terminalRun = latest;
              }
            }
          }

          const nextTurnCount = priorTurnCount + 1;
          const nextLastInjected = injectIdentityContext ? nextTurnCount : lastInjectedTurn;
          const nextNeedsReinject = sawCompactionOrHandoff || crossedTokenThreshold;
          yield* Effect.tryPromise({
            try: async () => {
              await input.onUpdateT3SessionState?.({
                t3ThreadId: threadId,
                turnCount: nextTurnCount,
                lastContextInjectedTurn: nextLastInjected,
                needsContextReinject: nextNeedsReinject,
                contextInjected: injectIdentityContext,
              });
            },
            catch: () => undefined,
          }).pipe(Effect.ignore);

          if (terminalRun !== null && terminalRun.status !== "completed") {
            const isAbortStatus =
              terminalRun.status === "cancelled" || terminalRun.status === "interrupted";
            return yield* Effect.fail(
              new WagentBridgeError(
                isAbortStatus ? "aborted" : "runtime_failed",
                lastErrorMessage ?? `T3 Provider run ended with status '${terminalRun.status}'.`,
              ),
            );
          }

          if (activeBinding.launchedCodingThreads.length > 0) {
            const emittedAll = [...seenAssistantText.values()].join("\n");
            const missingLinks = activeBinding.launchedCodingThreads.filter(
              (entry) => !emittedAll.includes(entry.resumeUrl),
            );
            if (missingLinks.length > 0) {
              const lines = missingLinks.map((entry) => `- ${entry.title}: ${entry.resumeUrl}`);
              input.callbacks.onText(`\n\n🔗 Resume in T3 Code:\n${lines.join("\n")}`);
            }
          }
        }),
        Effect.sync(() => {
          cleanupAbortListener.fn?.();
          if (activeRunBindings.get(threadId) === activeBinding) {
            activeRunBindings.delete(threadId);
          }
        }).pipe(Effect.andThen(FiberSet.clear(requestFibers))),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.provideService(WagentBotInternalAccess, {
          botId: input.botId?.trim() || DEFAULT_BOT_ID,
        }),
      ),
  );

  const executor: WagentExecutor = {
    run: async (input) => {
      await deps.runEffect(Effect.scoped(runEffectImpl(input)));
    },
    resetSession: async (_sessionId, options) => {
      const t3ThreadId = options?.t3ThreadId?.trim();
      const botId = options?.botId?.trim();
      if (!t3ThreadId || !botId || !deps.threadManagement) return;
      const threadId = ThreadId.make(t3ThreadId);
      // Keep knownThreadBindings intact until archival actually succeeds so callers
      // retain a recoverable cleanup binding if archive fails (e.g. active delegated task).
      await deps.runEffect(settleAndArchiveThread(botId, threadId));
      activeRunBindings.delete(threadId);
      knownThreadBindings.delete(threadId);
    },
  };

  return {
    executor,
    resolveThreadBinding: (threadId) =>
      activeRunBindings.get(threadId) ?? knownThreadBindings.get(threadId),
    getActiveRunBinding: (threadId) => activeRunBindings.get(threadId),
    attachCodingThreadLink: (callerThreadId, entry) => {
      const active = activeRunBindings.get(callerThreadId);
      if (!active) return;
      if (active.launchedCodingThreads.some((existing) => existing.threadId === entry.threadId)) {
        return;
      }
      active.launchedCodingThreads.push(entry);
    },
  };
}
