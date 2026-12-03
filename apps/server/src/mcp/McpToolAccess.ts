import {
  type EnvironmentId,
  type OrchestrationV2LinkOrigin,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Struct from "effect/Struct";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { McpSchema } from "effect/ai";
import type { Tool, Toolkit } from "effect/ai";

import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  isWagentBotDelegatedCodingThread,
  WagentBotInternalAccess,
  wagentBotIdOfThreadShell,
} from "../orchestration-v2/WagentBotAccess.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import {
  assertFullAccessNamingLink,
  assertNotLinked,
  assertSameLink,
  callerLinkOrigin,
} from "./linkOrigin.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  isToolAllowedForWagentBot,
  isWagentBotOnlyTool,
  WagentBotThreadBindings,
} from "./wagentBotPolicy.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "./delegatedTaskModes.ts";
import {
  assertFullAccess,
  assertLiveCaller,
  assertTargetWithinLimits,
  type Caller,
  loadCaller,
  readCaller,
  unavailable,
} from "./threadAccess.ts";

/** Private constructors only enforce types; the token also blocks runtime construction. */
const builtHere: unique symbol = Symbol("t3/mcp/McpToolAccess/builtHere");

const refuseOutsideConstruction = (token: symbol) => {
  if (token !== builtHere) {
    throw new TypeError("Only McpToolAccess builds MCP tool declarations and handler layers.");
  }
};

let declare: <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  remote: RemoteCheck<P> | undefined,
  forwarded?: Forwarded<P, A, E, R>,
) => Declaration<(params: P) => Effect.Effect<A, E, R>>;

/**
 * What a call bound for a linked environment checks here before it goes: the
 * caller, not the thread or project it names, which live there and are
 * checked there. `undefined` for tools that act as the calling thread itself.
 */
type RemoteCheck<P> = (
  params: P,
) => Effect.Effect<unknown, OrchestratorMcpFailure, Effect.Services<typeof writingCaller>>;
let remoteCheckOf: <Handler>(declaration: Declaration<Handler>) => RemoteCheck<never> | undefined;

/** What a call answered in a linked environment does here before it returns. */
type Forwarded<P, A, E, R> = (
  params: P,
  environmentId: EnvironmentId,
  result: A,
) => Effect.Effect<A, E, R>;
let forwardedOf: <Handler>(
  declaration: Declaration<Handler>,
) => Forwarded<never, unknown, unknown, unknown> | undefined;

type CheckedHandlerOf<D> = D extends Declaration<infer Handler> ? Handler : never;

interface CheckedHandler extends Struct.Lambda {
  <Handler>(declaration: Declaration<Handler>): Handler;
  readonly "~lambda.out": CheckedHandlerOf<this["~lambda.in"]>;
}
let checkedHandler: CheckedHandler;

let handlersLayer: <Tools extends Record<string, Tool.Any>, EX, RX>(
  layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
) => HandlersLayer<Tools, EX, RX>;

/** t3code/no-raw-mcp-registration confines Effect's unchecked registration API to McpHttpServer. */
export class Declaration<out Handler> {
  readonly #handle: Handler;
  readonly #remote: RemoteCheck<never> | undefined;
  readonly #forwarded: Forwarded<never, unknown, unknown, unknown> | undefined;
  private constructor(
    token: typeof builtHere,
    handle: Handler,
    remote: RemoteCheck<never> | undefined,
    forwarded: Forwarded<never, unknown, unknown, unknown> | undefined,
  ) {
    refuseOutsideConstruction(token);
    this.#handle = handle;
    this.#remote = remote;
    this.#forwarded = forwarded;
  }
  static {
    declare = (handle, remote, forwarded) =>
      new Declaration(
        builtHere,
        handle,
        remote,
        forwarded as Forwarded<never, unknown, unknown, unknown> | undefined,
      );
    checkedHandler = Struct.lambda<CheckedHandler>((declaration) => declaration.#handle);
    remoteCheckOf = (declaration) => declaration.#remote;
    forwardedOf = (declaration) => declaration.#forwarded;
  }
}

const refuseReadOnlyClient = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.client?.access === "read-only"
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "This tool changes the environment, and this MCP client was approved for read-only access.",
          }),
        )
      : Effect.void,
  ),
);

const writingCaller = refuseReadOnlyClient.pipe(
  Effect.andThen(loadCaller()),
  Effect.tap(assertLiveCaller),
);

const orchestratingCaller = refuseReadOnlyClient.pipe(
  Effect.andThen(readCaller()),
  Effect.tap(assertLiveCaller),
);

const requireThreadCaller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This tool")),
);

export const reads = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) => handle(params),
    () => Effect.void,
  );

export const readsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare((params: P) => requireThreadCaller.pipe(Effect.flatMap(() => handle(params))), undefined);

export const actsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) =>
      requireThreadCaller.pipe(
        Effect.andThen(writingCaller),
        Effect.flatMap(() => handle(params)),
      ),
    undefined,
  );

/**
 * Changes something that belongs to no thread, such as a pending upload or a
 * scheduled task. Work a linked environment started may not: none of it
 * carries the link's origin, so none of it is that link's.
 */
export const writes = <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: {
    /** Whether a linked caller may make it, as for uploads its own sends need. */
    readonly linkedCallers?: "allowed";
  },
) =>
  declare(
    (params: P) =>
      orchestratingCaller.pipe(
        Effect.tap((caller) =>
          options?.linkedCallers === "allowed"
            ? Effect.void
            : assertNotLinked(caller, "change this environment's scheduled tasks"),
        ),
        Effect.flatMap(() => handle(params)),
      ),
    () => orchestratingCaller,
  );

/**
 * Dispatches work to a host-level domain (such as Wagent) that does not enforce
 * a calling thread's restricted `approval-required` or `plan` ceiling.
 */
export const writesFullAccess = <P, A, E, R>(
  actionDescription: string,
  handle: (params: P) => Effect.Effect<A, E, R>,
) =>
  declare(
    (params: P) =>
      orchestratingCaller.pipe(
        Effect.tap((caller) => assertNotLinked(caller, actionDescription)),
        Effect.tap((caller) =>
          assertFullAccess(
            caller,
            `Cannot ${actionDescription}: caller runs in ${caller.limits.runtimeMode}/${caller.limits.interactionMode} mode, below full-access/default.`,
          ),
        ),
        Effect.flatMap(() => handle(params)),
      ),
    () =>
      orchestratingCaller.pipe(
        Effect.tap((caller) =>
          assertFullAccess(
            caller,
            `Cannot ${actionDescription}: caller runs in ${caller.limits.runtimeMode}/${caller.limits.interactionMode} mode, below full-access/default.`,
          ),
        ),
      ),
  );

/** Requires handler capability checks, not thread control; linked work is refused the same way. */
export const writesWithCapability = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) =>
      writingCaller.pipe(
        Effect.tap((caller) => assertNotLinked(caller, "start work here that is not its link's")),
        Effect.flatMap(() => handle(params)),
      ),
    () => writingCaller,
  );

export const writesThreads = <P, A, E, R>(
  threads: (params: P) => ReadonlyArray<ThreadId | undefined>,
  handle: (params: P) => Effect.Effect<A, E, R>,
) =>
  declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        for (const threadId of threads(params)) {
          if (threadId === undefined || threadId === caller.scope.thread?.threadId) continue;
          const target = yield* caller.threads
            .getThreadShell(threadId)
            .pipe(Effect.mapError(unavailable));
          if (target !== null && target.deletedAt === null) {
            yield* assertTargetWithinLimits(caller.limits, target);
            yield* assertSameLink(caller, target);
          }
        }
        // Modes can rise after this check; the orchestrator rechecks under lock and records refusal before handlers wrap errors.
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        return yield* handle(params).pipe(
          Effect.provideService(DispatchModeLimit, { ...caller.limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              Effect.fail<E | OrchestratorMcpFailure>(
                refusal === undefined ? error : escalationDenied(refusal),
              ),
            ),
          ),
        );
      }),
    () => writingCaller,
  );

const escalationDenied = (refusal: DispatchModeRefusal) =>
  new OrchestratorMcpFailure({
    code:
      refusal.mode === "runtime"
        ? "runtime_mode_escalation_denied"
        : "interaction_mode_escalation_denied",
    message: `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's. Its user changed it while this call ran.`,
  });

export interface StartedModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The linked environment the caller acts for. The thread must carry it. */
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
}

/**
 * Starts threads with the modes `modes` requests, which may not be broader
 * than the caller's. `linked` says what a linked caller gets: threads stamped
 * with its `linkOrigin`, or a refusal where the tool cannot carry one.
 */
export const startsThreads = <P, A, E, R>(
  modes: (params: P) => {
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  },
  handle: (params: P, modes: StartedModes) => Effect.Effect<A, E, R>,
  linked: "stamped" | { readonly refused: string },
) => {
  const started = Effect.fn("McpToolAccess.started")(function* (caller: Caller, params: P) {
    const requested = modes(params);
    return {
      runtimeMode: yield* resolveRuntimeMode(caller.limits.runtimeMode, requested.runtimeMode),
      interactionMode: yield* resolveInteractionMode(
        caller.limits.interactionMode,
        requested.interactionMode,
      ),
      linkOrigin: callerLinkOrigin(caller),
    } satisfies StartedModes;
  });
  return declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        if (linked !== "stamped") yield* assertNotLinked(caller, linked.refused);
        return yield* handle(params, yield* started(caller, params));
      }),
    (params: P) => Effect.flatMap(writingCaller, (caller) => started(caller, params)),
  );
};

/** One tool with two access rules, picked per call, such as create versus update. */
export const either = <P, A, E, R, A2, E2, R2>(
  useFirst: (params: P) => boolean,
  first: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  second: Declaration<(params: P) => Effect.Effect<A2, E2, R2>>,
) => {
  const remotes = [remoteCheckOf(first), remoteCheckOf(second)] as ReadonlyArray<
    RemoteCheck<P> | undefined
  >;
  return declare(
    (params: P): Effect.Effect<A | A2, E | E2, R | R2> =>
      useFirst(params) ? checkedHandler(first)(params) : checkedHandler(second)(params),
    (params) =>
      remotes[useFirst(params) ? 0 : 1]?.(params) ??
      Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This action acts as the calling thread, which is here. Omit environmentId.",
        }),
      ),
  );
};

/**
 * `declaration`, whose result from a linked environment then goes through
 * `forwarded` here, for what this environment records about the call.
 */
export const afterForwarding = <P, A, E, R, E2, R2>(
  declaration: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  forwarded: Forwarded<P, A, E2, R2>,
) =>
  declare(
    checkedHandler(declaration) as (params: P) => Effect.Effect<A, E | E2, R | R2>,
    remoteCheckOf(declaration) as RemoteCheck<P> | undefined,
    forwarded,
  );

const fullAccessRequired =
  "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client.";
const changesEnvironment = "change projects or environment settings";

/** Recheck after waits before writing; caller modes may have changed. */
export const writesEnvironment = <P, A, E, R>(
  handle: (
    params: P,
    check: Effect.Effect<Caller, OrchestratorMcpFailure, CheckServices>,
  ) => Effect.Effect<A, E, R>,
  options?: {
    /**
     * Whether a linked caller may make it, as for adding a project: it leaves
     * everything already here as it was.
     */
    readonly linkedCallers?: "allowed";
  },
) => {
  const check = orchestratingCaller.pipe(
    Effect.tap((caller) =>
      options?.linkedCallers === "allowed"
        ? Effect.void
        : assertNotLinked(caller, changesEnvironment),
    ),
    Effect.tap((caller) =>
      assertFullAccessNamingLink(caller, fullAccessRequired, changesEnvironment),
    ),
  );
  return declare(
    (params: P) => check.pipe(Effect.flatMap(() => handle(params, check))),
    // Linked work never reaches a link at all; that is checked as the call goes.
    () =>
      orchestratingCaller.pipe(
        Effect.tap((caller) => assertFullAccess(caller, fullAccessRequired)),
      ),
  );
};

type CheckServices = Effect.Services<typeof orchestratingCaller>;

type Declarations<Handlers> = {
  readonly [Name in keyof Handlers]: Declaration<Handlers[Name]> & NotCallable;
};

type NotCallable = { readonly call?: never } & { readonly apply?: never };

export type Handlers<Tools extends Record<string, Tool.Any>> = Declarations<
  Toolkit.HandlersFrom<Tools>
>;

export class HandlersLayer<Tools extends Record<string, Tool.Any>, EX = never, RX = never> {
  readonly #layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>;
  private constructor(
    token: typeof builtHere,
    layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
  ) {
    refuseOutsideConstruction(token);
    this.#layer = layer;
  }
  static {
    handlersLayer = (layer) => new HandlersLayer(builtHere, layer);
  }
  static layer<Tools extends Record<string, Tool.Any>, EX, RX>(
    handlers: HandlersLayer<Tools, EX, RX>,
  ) {
    return handlers.#layer;
  }
}

const checkedHandlers = <Handlers>(declarations: Declarations<Handlers>): Handlers =>
  Struct.map(declarations, checkedHandler);

/**
 * A tool runs in a linked environment when its parameters take this target
 * as `environmentId`. Other tools may name an environment for their own
 * reasons, such as the one to link or to move a thread to.
 */
const takesLinkedEnvironment = (tool: Tool.Any) => {
  const parameters: unknown = tool.parametersSchema;
  return (
    Predicate.hasProperty(parameters, "fields") &&
    Predicate.hasProperty(parameters.fields, "environmentId") &&
    parameters.fields.environmentId === OrchestratorMcpEnvironmentTarget
  );
};

const linksUnavailable = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "This environment cannot reach linked environments.",
});

const THREAD_ONLY = new Set<unknown>([
  McpInvocationContext.hiddenFromOutsideClients,
  McpInvocationContext.hiddenWithoutBackgroundWait,
  McpInvocationContext.visibleOnlyToWagentBots,
  McpInvocationContext.visibleOnlyToWagentBotNonSubagent,
]);

interface ResolvedBotCallAccess {
  readonly botId: string;
  readonly isDelegatedCodingThread: boolean;
  readonly enableBrowser: boolean;
  readonly allowedProjectIds: ReadonlyArray<string>;
  readonly resolveLiveAllowedProjectIds?: (() => Effect.Effect<ReadonlyArray<string>>) | undefined;
}

interface ResolvedCallerIdentity {
  readonly botAccess: ResolvedBotCallAccess | undefined;
  readonly isSubagent: boolean;
  readonly lineageUnverified: boolean;
}

const resolveCallerWagentBotAccess = Effect.fnUntraced(function* (
  scope: McpInvocationContext.McpInvocationScope | undefined,
): Effect.fn.Return<ResolvedCallerIdentity, OrchestratorMcpFailure> {
  if (scope === undefined) {
    return { botAccess: undefined, isSubagent: false, lineageUnverified: false };
  }
  let botId = scope.wagentBotId;
  let isDelegatedCodingThread = scope.wagentBotPolicy?.isDelegatedCodingThread === true;
  let effectiveSubagent = scope.thread?.subagent === true;
  let lineageUnverified = scope.thread?.lineageUnverified === true;
  const bindingsOpt = yield* Effect.serviceOption(WagentBotThreadBindings);
  if (
    scope.thread !== undefined &&
    (botId === undefined ||
      scope.wagentBotPolicy === undefined ||
      lineageUnverified ||
      (!isDelegatedCodingThread && !effectiveSubagent))
  ) {
    let resolvedIdentity = false;
    if (Option.isSome(bindingsOpt)) {
      const boundResult = yield* bindingsOpt.value
        .resolveThreadBinding(scope.thread.threadId)
        .pipe(Effect.result);
      if (boundResult._tag === "Failure") {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Unable to verify caller thread Wagent Bot binding.",
        });
      }
      if (boundResult.success !== undefined) {
        botId = botId ?? boundResult.success.botId;
        if (lineageUnverified) {
          effectiveSubagent = false;
          lineageUnverified = false;
        }
        resolvedIdentity = true;
      }
    }
    if (!resolvedIdentity) {
      const threadsOpt = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
      if (Option.isSome(threadsOpt)) {
        const shellResult = yield* threadsOpt.value
          .getThreadShell(scope.thread.threadId)
          .pipe(Effect.result);
        if (shellResult._tag === "Failure") {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Unable to verify caller thread identity.",
          });
        }
        if (shellResult.success !== null) {
          const lineage = shellResult.success.lineage as
            | { readonly relationshipToParent?: string | null }
            | undefined;
          const shellIsSubagent =
            lineage === undefined ? undefined : lineage.relationshipToParent === "subagent";
          if (botId === undefined) {
            botId = wagentBotIdOfThreadShell(shellResult.success);
          }
          if (isWagentBotDelegatedCodingThread(shellResult.success)) {
            isDelegatedCodingThread = true;
          }
          if (shellIsSubagent !== undefined) {
            if (lineageUnverified) {
              effectiveSubagent = shellIsSubagent;
              lineageUnverified = false;
            } else {
              effectiveSubagent = effectiveSubagent || shellIsSubagent;
            }
          }
          resolvedIdentity = true;
        }
      }
    }
    if (!resolvedIdentity) {
      const projectionsOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
      if (Option.isSome(projectionsOpt)) {
        const shellResult = yield* projectionsOpt.value
          .getThreadShell(scope.thread.threadId)
          .pipe(Effect.result);
        if (shellResult._tag === "Failure") {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Unable to verify caller thread identity from ProjectionStore.",
          });
        }
        if (shellResult.success !== null) {
          const lineage = shellResult.success.lineage as
            | { readonly relationshipToParent?: string | null }
            | undefined;
          const shellIsSubagent =
            lineage === undefined ? undefined : lineage.relationshipToParent === "subagent";
          if (botId === undefined) {
            botId = wagentBotIdOfThreadShell(shellResult.success);
          }
          if (isWagentBotDelegatedCodingThread(shellResult.success)) {
            isDelegatedCodingThread = true;
          }
          if (shellIsSubagent !== undefined) {
            if (lineageUnverified) {
              effectiveSubagent = shellIsSubagent;
              lineageUnverified = false;
            } else {
              effectiveSubagent = effectiveSubagent || shellIsSubagent;
            }
          }
          resolvedIdentity = true;
        }
      }
    }
    if (lineageUnverified) {
      effectiveSubagent = true;
    }
  }
  if (botId === undefined) {
    return {
      botAccess: undefined,
      isSubagent: effectiveSubagent,
      lineageUnverified,
    };
  }
  if (isDelegatedCodingThread) {
    return {
      botAccess: {
        botId,
        isDelegatedCodingThread: true,
        enableBrowser: false,
        allowedProjectIds: [],
      },
      isSubagent: effectiveSubagent,
      lineageUnverified,
    };
  }
  if (Option.isSome(bindingsOpt) && bindingsOpt.value.resolveBotPolicy) {
    const resolveBotPolicy = bindingsOpt.value.resolveBotPolicy;
    const livePolicy = yield* resolveBotPolicy(botId).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        () => Effect.undefined,
      ),
    );
    return {
      botAccess: {
        botId,
        isDelegatedCodingThread: false,
        enableBrowser: livePolicy?.enableBrowser === true,
        allowedProjectIds: livePolicy?.allowedProjectIds ?? [],
        resolveLiveAllowedProjectIds: () =>
          resolveBotPolicy(botId).pipe(
            Effect.map((policy) => policy?.allowedProjectIds ?? []),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              () => Effect.succeed([]),
            ),
          ),
      },
      isSubagent: effectiveSubagent,
      lineageUnverified,
    };
  }
  return {
    botAccess: {
      botId,
      isDelegatedCodingThread: false,
      enableBrowser: scope.wagentBotPolicy?.enableBrowser === true,
      allowedProjectIds: scope.wagentBotPolicy?.allowedProjectIds ?? [],
    },
    isSubagent: effectiveSubagent,
    lineageUnverified,
  };
});

const enforceWagentBotCallPolicy = Effect.fnUntraced(function* (
  name: string,
  scope: McpInvocationContext.McpInvocationScope | undefined,
) {
  const identity = yield* resolveCallerWagentBotAccess(scope);
  const { botAccess, isSubagent } = identity;
  if (botAccess !== undefined) {
    if (
      !isToolAllowedForWagentBot(name, {
        isSubagent,
        isDelegatedCodingThread: botAccess.isDelegatedCodingThread,
        enableBrowser: botAccess.enableBrowser,
        hasAllowedProjects: botAccess.allowedProjectIds.length > 0,
      })
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: botAccess.isDelegatedCodingThread
          ? `Tool '${name}' is not permitted inside delegated coding threads of Wagent Bot '${botAccess.botId}'.`
          : isSubagent
            ? `Tool '${name}' is not permitted for delegated subagents of Wagent Bot '${botAccess.botId}'.`
            : `Tool '${name}' is not enabled on the Wagent Bot MCP allowlist for '${botAccess.botId}'.`,
      });
    }
    return identity;
  }
  if (isWagentBotOnlyTool(name)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Tool '${name}' is only available inside Wagent Bot threads.`,
    });
  }
  return identity;
});

/**
 * Every tool registered through `McpToolAccess` enforces the bidirectional Wagent Bot
 * allowlist at call time, and tools taking a linked environment forward only after checking
 * the caller here (never forwarding Bot callers to linked peers).
 */
const routed = Effect.fn("McpToolAccess.routed")(function* <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
  declarations: Handlers<Tools>,
  checked: Toolkit.HandlersFrom<Tools>,
) {
  // Optional so toolkits that never leave this environment build without it.
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const handlers: Record<string, unknown> = { ...checked };
  for (const [name, declaration] of Object.entries<Declaration<unknown>>(declarations)) {
    const tool = toolkit.tools[name];
    if (tool === undefined) continue;
    const remote = remoteCheckOf(declaration);
    if (
      remote === undefined &&
      !THREAD_ONLY.has(Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen))
    )
      return yield* Effect.die(
        `${name} acts as its calling thread, so outside clients must not be offered it.`,
      );
    const hasLinkedEnvironment = takesLinkedEnvironment(tool);
    const forwarded = forwardedOf(declaration) as
      | Forwarded<object, unknown, Tool.Failure<Tools[keyof Tools]>, never>
      | undefined;
    if (hasLinkedEnvironment && remote === undefined)
      return yield* Effect.die(
        `${name} takes a linked environment, but it acts as its calling thread, which is here.`,
      );
    const here = handlers[name] as (
      params: object,
    ) => Effect.Effect<unknown, Tool.Failure<Tools[keyof Tools]>>;
    handlers[name] = (rawParams: { readonly environmentId?: EnvironmentId }) =>
      Effect.gen(function* () {
        const scopeOption = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
        const scope = Option.getOrUndefined(scopeOption);
        const identity = yield* enforceWagentBotCallPolicy(name, scope);
        const botAccess = identity.botAccess;
        const effectiveThread =
          scope?.thread === undefined
            ? undefined
            : identity.isSubagent === (scope.thread.subagent === true) &&
                identity.lineageUnverified === (scope.thread.lineageUnverified === true)
              ? scope.thread
              : {
                  threadId: scope.thread.threadId,
                  providerSessionId: scope.thread.providerSessionId,
                  providerInstanceId: scope.thread.providerInstanceId,
                  subagent: identity.isSubagent,
                  ...(identity.lineageUnverified ? { lineageUnverified: true } : {}),
                };
        const runHere = (params: object) => {
          const effect = here(params);
          if (botAccess === undefined) {
            if (scope !== undefined && effectiveThread !== scope.thread) {
              return effect.pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, {
                  ...scope,
                  thread: effectiveThread,
                }),
              );
            }
            return effect;
          }
          const withBotAccess = effect.pipe(
            Effect.provideService(WagentBotInternalAccess, {
              botId: botAccess.botId,
              allowedProjectIds: botAccess.allowedProjectIds,
              isDelegatedCodingThread: botAccess.isDelegatedCodingThread,
              ...(botAccess.resolveLiveAllowedProjectIds === undefined
                ? {}
                : { resolveLiveAllowedProjectIds: botAccess.resolveLiveAllowedProjectIds }),
              ...(scope?.thread?.threadId === undefined
                ? {}
                : { callerThreadId: scope.thread.threadId }),
            }),
          );
          return scope !== undefined
            ? withBotAccess.pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, {
                  ...scope,
                  thread: effectiveThread,
                  wagentBotId: botAccess.botId,
                  wagentBotPolicy: {
                    enableBrowser: botAccess.enableBrowser,
                    allowedProjectIds: botAccess.allowedProjectIds,
                    isDelegatedCodingThread: botAccess.isDelegatedCodingThread,
                  },
                }),
              )
            : withBotAccess;
        };
        if (!hasLinkedEnvironment) {
          return yield* runHere(rawParams);
        }
        const { environmentId, ...params } = rawParams;
        const resolvedScope = yield* McpInvocationContext.McpInvocationContext;
        const target = PeerForwarding.remoteTarget(resolvedScope, environmentId);
        if (target === undefined) return yield* runHere(params);
        if (botAccess !== undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `Wagent Bot '${botAccess.botId}' cannot invoke tools on linked remote environments.`,
          });
        }
        if (resolvedScope.linkedEnvironments === false)
          return yield* PeerForwarding.linkedEnvironmentsOff;
        yield* (remote as RemoteCheck<typeof params>)(params);
        if (Option.isNone(forwarding)) return yield* linksUnavailable;
        const result = yield* forwarding.value.call(resolvedScope, tool, target, {
          ...params,
          environmentId,
        });
        return forwarded === undefined ? result : yield* forwarded(params, target, result);
      });
  }
  return handlers as Toolkit.HandlersFrom<Tools>;
});

export const toLayer = <Tools extends Record<string, Tool.Any>, EX = never, RX = never>(
  toolkit: Toolkit.Toolkit<Tools>,
  build: Handlers<Tools> | Effect.Effect<Handlers<Tools>, EX, RX>,
): HandlersLayer<Tools, EX, Exclude<RX, Scope.Scope>> => {
  // Checked as soon as they are given, so a forged declaration fails here.
  const withDeclarations = (declarations: Handlers<Tools>) =>
    routed(toolkit, declarations, checkedHandlers(declarations));
  return handlersLayer(
    toolkit.toLayer(
      Effect.isEffect(build) ? Effect.flatMap(build, withDeclarations) : withDeclarations(build),
    ),
  );
};
