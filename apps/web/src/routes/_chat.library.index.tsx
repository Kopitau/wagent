import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute, useSearch } from "@tanstack/react-router";
import { T } from "gt-react";
import { ArrowUpRightIcon, BotIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useNavigateToMainApp } from "~/components/sidebar/mainAppLocation";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { SidebarInset } from "~/components/ui/sidebar";
import { openWagentWindow } from "~/wagentWindow/openWagentWindow";

interface LibrarySearch {
  readonly env?: EnvironmentId | undefined;
}

function LibraryRedirectRoute() {
  const search = useSearch({ from: "/_chat/library/" });
  const navigateToMainApp = useNavigateToMainApp();
  const [popupBlocked, setPopupBlocked] = useState(false);
  const targetPath = search.env
    ? `/wagent-window/study?env=${encodeURIComponent(search.env)}`
    : "/wagent-window/study";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the external Wagent window and navigates the main router back to chat
  useEffect(() => {
    void openWagentWindow({ path: targetPath }).then(({ opened }) => {
      if (opened) {
        void navigateToMainApp();
      } else {
        setPopupBlocked(true);
      }
    });
  }, [navigateToMainApp, targetPath]);

  return (
    <SidebarInset>
      <div className="flex h-dvh items-center justify-center p-6">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BotIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Study & Reading moved to the standalone Wagent window</T>
            </EmptyTitle>
            <EmptyDescription>
              {popupBlocked ? (
                <T>Click below to open Wagent in its independent window.</T>
              ) : (
                <T>Opening Wagent window...</T>
              )}
            </EmptyDescription>
          </EmptyHeader>
          <div className="mt-4 flex items-center gap-2">
            <Button
              size="sm"
              onClick={() => {
                void openWagentWindow({ path: targetPath }).then(({ opened }) => {
                  if (opened) void navigateToMainApp();
                });
              }}
            >
              <ArrowUpRightIcon className="size-3.5" />
              <T>Open Wagent window</T>
            </Button>
            <Button size="sm" variant="outline" onClick={() => void navigateToMainApp()}>
              <T>Return to coding</T>
            </Button>
          </div>
        </Empty>
      </div>
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/library/")({
  validateSearch: (raw: Record<string, unknown>): LibrarySearch =>
    typeof raw.env === "string" && raw.env.trim().length > 0
      ? { env: EnvironmentId.make(raw.env.trim().slice(0, 200)) }
      : {},
  component: LibraryRedirectRoute,
});
