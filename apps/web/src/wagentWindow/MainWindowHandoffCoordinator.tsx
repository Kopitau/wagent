import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type DesktopMainActiveContext,
  type DesktopWagentHandoffAck,
  type DesktopWagentHandoffRequest,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { toastManager } from "~/components/ui/toast";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { createNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { readProjects, useProjects, useQuietThreadShell } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "~/threadRoutes";

import { publishMainActiveContext, subscribeIncomingHandoffs } from "./handoffBridge";

const DRAFT_TARGET_PREFIX = "draft:";

export function MainWindowHandoffCoordinator() {
  const router = useRouter();
  const gt = useGT();
  const primaryEnvId = usePrimaryEnvironmentId();
  const routeTarget = useThreadRouteTarget();
  const projects = useProjects();

  const activeDraftSession = useComposerDraftStore((state) =>
    routeTarget?.kind === "draft" ? state.getDraftSession(routeTarget.draftId) : null,
  );
  const serverThreadShell = useQuietThreadShell(
    routeTarget?.kind === "server" ? routeTarget.threadRef : null,
  );

  const activeEnvironmentId =
    routeTarget?.kind === "server"
      ? routeTarget.threadRef.environmentId
      : (activeDraftSession?.environmentId ?? primaryEnvId);

  const activeProjectId =
    serverThreadShell?.projectId ??
    activeDraftSession?.projectId ??
    projects.find((p) => p.environmentId === activeEnvironmentId)?.id ??
    projects[0]?.id ??
    null;

  const activeProject =
    projects.find(
      (p) =>
        p.id === activeProjectId &&
        (activeEnvironmentId === null || p.environmentId === activeEnvironmentId),
    ) ?? null;

  const activeThreadToken =
    routeTarget?.kind === "server"
      ? routeTarget.threadRef.threadId
      : routeTarget?.kind === "draft"
        ? `${DRAFT_TARGET_PREFIX}${routeTarget.draftId}`
        : null;

  const activeThreadTitle =
    routeTarget?.kind === "server"
      ? (serverThreadShell?.title ?? gt("Current thread"))
      : routeTarget?.kind === "draft"
        ? gt("Unsent draft thread")
        : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the main window's active project and thread context to the cross-window IPC and BroadcastChannel bridge
  useEffect(() => {
    if (!activeEnvironmentId) {
      publishMainActiveContext(null);
      return;
    }
    const payload: DesktopMainActiveContext = {
      environmentId: activeEnvironmentId,
      projectId: activeProjectId ? TrimmedNonEmptyString.make(activeProjectId) : null,
      projectTitle: activeProject?.title ?? null,
      threadId: activeThreadToken ? TrimmedNonEmptyString.make(activeThreadToken) : null,
      threadTitle: activeThreadTitle,
      updatedAt: new Date().toISOString(),
    };
    publishMainActiveContext(payload);
  }, [
    activeEnvironmentId,
    activeProject?.title,
    activeProjectId,
    activeThreadTitle,
    activeThreadToken,
  ]);

  const handledIdsRef = useRef<Set<string>>(new Set());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to cross-window Send-to-T3-Code draft handoff requests from the external Wagent window
  useEffect(() => {
    return subscribeIncomingHandoffs(
      async (request: DesktopWagentHandoffRequest): Promise<DesktopWagentHandoffAck> => {
        if (handledIdsRef.current.has(request.handoffId)) {
          return {
            handoffId: request.handoffId,
            ok: true,
            threadId: null,
          };
        }
        handledIdsRef.current.add(request.handoffId);
        if (handledIdsRef.current.size > 128) {
          const oldest = handledIdsRef.current.values().next().value;
          if (oldest !== undefined) {
            handledIdsRef.current.delete(oldest);
          }
        }

        try {
          const target = request.target;
          if (target.kind === "new-thread") {
            const allProjects = readProjects();
            const fallbackProject =
              allProjects.find(
                (p) => p.environmentId === target.environmentId && p.id === target.projectId,
              ) ??
              allProjects.find((p) => p.environmentId === target.environmentId) ??
              allProjects[0] ??
              null;

            const resolvedEnvId = fallbackProject?.environmentId ?? target.environmentId;
            const resolvedProjectId = fallbackProject?.id ?? ProjectId.make(target.projectId);

            const handleNewThread = createNewThreadHandler(router);
            const created = await handleNewThread(
              {
                environmentId: resolvedEnvId,
                projectId: resolvedProjectId,
              },
              {
                prompt: request.prompt,
              },
            );
            if (!created) {
              return {
                handoffId: request.handoffId,
                ok: false,
                error: gt("Unable to create a new draft thread in the selected project."),
              };
            }
            toastManager.add({
              type: "success",
              title: gt("Draft received from Wagent"),
              description: gt("Review and edit the prompt in the composer before sending."),
            });
            return {
              handoffId: request.handoffId,
              ok: true,
              threadId: created.threadId,
            };
          }

          // Active thread draft injection (never auto-submitting)
          const store = useComposerDraftStore.getState();
          const rawThreadId = target.threadId;
          if (rawThreadId.startsWith(DRAFT_TARGET_PREFIX)) {
            const draftId = rawThreadId.slice(DRAFT_TARGET_PREFIX.length) as DraftId;
            const existing = store.getComposerDraft(draftId)?.prompt ?? "";
            const merged = existing.trim()
              ? `${existing.trimEnd()}\n\n${request.prompt}`
              : request.prompt;
            store.setPrompt(draftId, merged);
            await router.navigate({
              to: "/draft/$draftId",
              params: buildDraftThreadRouteParams(draftId),
            });
            toastManager.add({
              type: "success",
              title: gt("Appended context from Wagent"),
              description: gt("Added to your active draft composer without auto-sending."),
            });
            return {
              handoffId: request.handoffId,
              ok: true,
              threadId: rawThreadId,
            };
          }

          const threadRef = scopeThreadRef(target.environmentId, ThreadId.make(rawThreadId));
          const existing = store.getComposerDraft(threadRef)?.prompt ?? "";
          const merged = existing.trim()
            ? `${existing.trimEnd()}\n\n${request.prompt}`
            : request.prompt;
          store.setPrompt(threadRef, merged);
          await router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          });
          toastManager.add({
            type: "success",
            title: gt("Appended context from Wagent"),
            description: gt("Added to your active thread composer without auto-sending."),
          });
          return {
            handoffId: request.handoffId,
            ok: true,
            threadId: rawThreadId,
          };
        } catch (cause) {
          return {
            handoffId: request.handoffId,
            ok: false,
            error: cause instanceof Error ? cause.message : String(cause),
          };
        }
      },
    );
  }, [gt, router]);

  return null;
}
