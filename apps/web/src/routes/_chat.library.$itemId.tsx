import { createFileRoute } from "@tanstack/react-router";
import { T } from "gt-react";
import { ArrowUpRightIcon, BookOpenIcon } from "lucide-react";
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

interface LibraryItemRouteSearch {
  env?: string | undefined;
}

function LibraryItemRedirectRoute() {
  const { itemId } = Route.useParams();
  const { env } = Route.useSearch();
  const navigateToMainApp = useNavigateToMainApp();
  const [popupBlocked, setPopupBlocked] = useState(false);

  const encodedId = encodeURIComponent(itemId);
  const targetPath = env
    ? `/wagent-window/read/${encodedId}?env=${encodeURIComponent(env)}`
    : `/wagent-window/read/${encodedId}`;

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
              <BookOpenIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>DeepRead opens in the standalone Wagent window</T>
            </EmptyTitle>
            <EmptyDescription>
              {popupBlocked ? (
                <T>Click below to open this document in Wagent.</T>
              ) : (
                <T>Opening DeepRead in Wagent...</T>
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
              <T>Open in Wagent</T>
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

export const Route = createFileRoute("/_chat/library/$itemId")({
  validateSearch: (raw: Record<string, unknown>): LibraryItemRouteSearch =>
    typeof raw.env === "string" && raw.env.trim().length > 0 ? { env: raw.env.trim() } : {},
  component: LibraryItemRedirectRoute,
});
