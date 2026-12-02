import { useAtomValue } from "@effect/atom-react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { T, Var } from "gt-react";
import { ArrowLeftIcon, ArrowUpRightIcon, BookOpenIcon, TargetIcon } from "lucide-react";
import { useEffect } from "react";

import { DeepReadWorkbench } from "~/components/library/DeepReadWorkbench";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { Spinner } from "~/components/ui/spinner";
import { useEnvironments } from "~/state/environments";
import { libraryEnvironment, useLibraryEntry, useLibraryReadingState } from "~/state/library";
import { useStudyTree } from "~/state/study";
import { useWagentWindowContext } from "~/wagentWindow/WagentWindowContext";

interface WagentReadSearch {
  readonly moduleId?: string | undefined;
}

function WagentDeepReadRoute() {
  const { entryId } = Route.useParams();
  const { moduleId } = Route.useSearch();
  const navigate = useNavigate();
  const { environmentId, openSendToT3, setActiveEntryContext } = useWagentWindowContext();
  const { environments } = useEnvironments();

  const activeEnv = environments.find((e) => e.environmentId === environmentId) ?? null;
  const isConnected = activeEnv?.connection.phase === "connected";
  const supportsLibrary =
    activeEnv?.serverConfig?.environment.capabilities.researchLibrary === true;
  const canRead = useAtomValue(libraryEnvironment.composeDraft.permissionAtom(environmentId));
  const enabled = environmentId !== null && Boolean(isConnected) && supportsLibrary && canRead;

  const entryQuery = useLibraryEntry(environmentId, entryId, enabled);
  const readingStateQuery = useLibraryReadingState(environmentId, entryId, enabled);
  const studyTreeQuery = useStudyTree(environmentId, enabled);

  const entry = entryQuery.data?.entry ?? null;
  const activeModule =
    moduleId && studyTreeQuery.data
      ? (studyTreeQuery.data.modules.find((m) => m.id === moduleId) ?? null)
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the active DeepRead entry in WagentWindowContext while mounted and clears it on unmount
  useEffect(() => {
    if (!entry) {
      setActiveEntryContext(null);
      return;
    }
    const slug = entry.title
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 64);
    setActiveEntryContext({
      entryId: entry.id,
      title: entry.title,
      sourceId: slug || entry.id.slice(0, 48),
    });
    return () => setActiveEntryContext(null);
  }, [entry, setActiveEntryContext]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener for the Send-to-T3-Code shortcut inside DeepRead
  useEffect(() => {
    if (!entry) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "t") {
        event.preventDefault();
        openSendToT3({
          kind: "entry",
          entry,
          readingState: readingStateQuery.data ?? null,
          moduleGoal: activeModule?.goal ?? null,
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeModule?.goal, entry, openSendToT3, readingStateQuery.data]);

  if (!environmentId || !isConnected) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BookOpenIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Environment disconnected</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Reconnect your environment to continue reading in DeepRead.</T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  if (entryQuery.isPending && !entry) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }

  if (!entry) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BookOpenIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Document not found</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>This material may have been deleted from your library.</T>
            </EmptyDescription>
          </EmptyHeader>
          <Button
            size="sm"
            variant="outline"
            className="mt-4"
            onClick={() => void navigate({ to: "/wagent-window/study" })}
          >
            <ArrowLeftIcon className="size-3.5" />
            <T>Back to Study</T>
          </Button>
        </Empty>
      </div>
    );
  }

  const contextSubbar = (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/65 bg-muted/25 px-3.5 py-1.5 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <Button
          size="xs"
          variant="ghost"
          onClick={() => void navigate({ to: "/wagent-window/study" })}
        >
          <ArrowLeftIcon className="size-3.5" />
          {activeModule ? (
            <T>
              Module: <Var>{activeModule.name}</Var>
            </T>
          ) : (
            <T>Study & DeepRead</T>
          )}
        </Button>
        <span className="truncate font-medium text-foreground">{entry.title}</span>
        {activeModule?.goal ? (
          <Badge variant="outline" size="sm" className="hidden md:inline-flex">
            <TargetIcon className="size-3 text-primary" />
            <span className="max-w-64 truncate">{activeModule.goal}</span>
          </Badge>
        ) : null}
      </div>

      <Button
        size="xs"
        variant="outline"
        onClick={() =>
          openSendToT3({
            kind: "entry",
            entry,
            readingState: readingStateQuery.data ?? null,
            moduleGoal: activeModule?.goal ?? null,
          })
        }
      >
        <ArrowUpRightIcon className="size-3" />
        <T>Send to T3 Code</T>
      </Button>
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <DeepReadWorkbench
        environmentId={environmentId}
        entry={entry}
        headerBanner={contextSubbar}
        onNavigateEntry={(targetEntryId) => {
          void navigate({
            to: "/wagent-window/read/$entryId",
            params: { entryId: targetEntryId },
            search: moduleId ? { moduleId } : {},
          });
        }}
        onRequestSendToT3={({ question, readingState, selectedExcerpt }) => {
          openSendToT3({
            kind: "entry",
            entry,
            readingState: readingState ?? readingStateQuery.data ?? null,
            moduleGoal: question?.trim() || activeModule?.goal || null,
            selectedExcerpt,
          });
        }}
      />
    </div>
  );
}

export const Route = createFileRoute("/wagent-window/read/$entryId")({
  validateSearch: (raw: Record<string, unknown>): WagentReadSearch =>
    typeof raw.moduleId === "string" && raw.moduleId.trim().length > 0
      ? { moduleId: raw.moduleId.trim() }
      : {},
  component: WagentDeepReadRoute,
});
