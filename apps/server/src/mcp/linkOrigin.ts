import {
  isWagentBotLinkOrigin,
  isWagentBotProjectId,
  linkOriginIsFenced,
  OrchestratorMcpFailure,
  wagentBotProjectId,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { assertFullAccess, type Caller } from "./threadAccess.ts";

/**
 * Below full access, work a link starts here (all of it carries that session in `linkOrigin`)
 * may change only work from the same link: not the user's threads, projects or settings, nor
 * this environment's links. For peer links, reads are not fenced; for Wagent Bot threads
 * (`wagent-bot:` prefix), reads are also strictly fenced to that same Bot's threads.
 */

type LinkOriginCaller = {
  readonly scope: Caller["scope"];
  readonly caller?: Pick<OrchestrationV2ThreadShell, "linkOrigin"> | undefined;
};

/** The link a caller acts for: its own session, or the link that started its thread. */
export const callerLinkOrigin = (caller: LinkOriginCaller): OrchestrationV2LinkOrigin | undefined =>
  caller.caller?.linkOrigin ??
  (caller.scope.wagentBotId !== undefined
    ? {
        sessionId: `wagent-bot:${caller.scope.wagentBotId}`,
        label: `Wagent Bot (${caller.scope.wagentBotId})`,
        access: "approval-required",
      }
    : caller.scope.client?.linked === true
      ? {
          sessionId: caller.scope.client.sessionId,
          label: caller.scope.client.label,
          access: caller.scope.client.access,
        }
      : undefined);

/** The link that fences a caller, if any: one paired below full access, or any `wagent-bot:` origin. */
export const fencingLinkOrigin = (caller: LinkOriginCaller) => {
  const origin = callerLinkOrigin(caller);
  return origin !== undefined && (isWagentBotLinkOrigin(origin) || linkOriginIsFenced(origin))
    ? origin
    : undefined;
};

const outsideLinkMessage = (origin: OrchestrationV2LinkOrigin, message: string) =>
  isWagentBotLinkOrigin(origin)
    ? `This work runs inside ${origin.label}, so ${message}`
    : `This work was started from ${origin.label} through a linked environment, so ${message} A link paired with full access is not limited this way.`;

const outsideLink = (origin: OrchestrationV2LinkOrigin, message: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: outsideLinkMessage(origin, message),
  });

function isBotAllowedTargetProject(
  caller: LinkOriginCaller,
  target: Pick<OrchestrationV2ThreadShell, "id" | "linkOrigin"> & {
    readonly projectId?: string | null | undefined;
  },
): boolean {
  const botId = caller.scope.wagentBotId;
  if (botId === undefined) return true;
  if (caller.scope.wagentBotPolicy?.isDelegatedCodingThread === true) {
    return caller.scope.thread?.threadId === target.id;
  }
  const projectId = target.projectId;
  if (projectId === undefined || projectId === null) return true;
  if (projectId === wagentBotProjectId(botId)) return true;
  if (isWagentBotProjectId(projectId)) return false;
  return (caller.scope.wagentBotPolicy?.allowedProjectIds ?? []).includes(projectId);
}

/** A thread a fenced caller may change: one its own link (or Wagent Bot) started. */
export const assertSameLink = (
  caller: LinkOriginCaller,
  target: Pick<OrchestrationV2ThreadShell, "id" | "linkOrigin"> & {
    readonly projectId?: string | null | undefined;
  },
) => {
  const origin = fencingLinkOrigin(caller);
  if (origin !== undefined) {
    if (
      target.linkOrigin?.sessionId === origin.sessionId &&
      isBotAllowedTargetProject(caller, target)
    ) {
      return Effect.void;
    }
    return Effect.fail(
      outsideLink(
        origin,
        isWagentBotLinkOrigin(origin)
          ? "it may change only authorized threads belonging to this Wagent Bot."
          : "it may change only threads that link started.",
      ),
    );
  }
  if (isWagentBotLinkOrigin(target.linkOrigin)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "This thread belongs to a Wagent Bot and cannot be modified outside that Bot.",
      }),
    );
  }
  return Effect.void;
};

/** Enforces the `wagent-bot:` read fence: Bots read own authorized threads; coding workers read only themselves; non-Bots cannot read Bot threads over MCP. */
export const assertReadableByLink = (
  caller: LinkOriginCaller,
  target: Pick<OrchestrationV2ThreadShell, "id" | "linkOrigin"> & {
    readonly projectId?: string | null | undefined;
  },
) => {
  const origin = fencingLinkOrigin(caller);
  if (origin !== undefined && isWagentBotLinkOrigin(origin)) {
    return target.linkOrigin?.sessionId === origin.sessionId &&
      isBotAllowedTargetProject(caller, target)
      ? Effect.void
      : Effect.fail(
          outsideLink(origin, "it may read only authorized threads belonging to this Wagent Bot."),
        );
  }
  if (isWagentBotLinkOrigin(target.linkOrigin)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The thread was not found.",
      }),
    );
  }
  return Effect.void;
};

/** Fenced work never changes what the environment already has: projects, settings, scheduled runs. */
export const assertNotLinked = (caller: LinkOriginCaller, what: string) => {
  const origin = fencingLinkOrigin(caller);
  return origin === undefined
    ? Effect.void
    : Effect.fail(outsideLink(origin, `it cannot ${what}.`));
};

/** A fenced caller is held below full access by its link, not its thread, so the refusal names the link. */
export const assertFullAccessNamingLink = (caller: Caller, message: string, what: string) => {
  const origin = fencingLinkOrigin(caller);
  return assertFullAccess(
    caller,
    origin === undefined
      ? message
      : outsideLinkMessage(
          origin,
          isWagentBotLinkOrigin(origin)
            ? `it does not hold full environment access needed to ${what}.`
            : `it has that link's ${origin.access === undefined ? "" : `${origin.access} `}access, which is below the full access needed to ${what}.`,
        ),
  );
};
