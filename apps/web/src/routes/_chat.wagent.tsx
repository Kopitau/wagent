import { createFileRoute } from "@tanstack/react-router";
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

function WagentLegacyRedirectRoute() {
  const navigateToMainApp = useNavigateToMainApp();
  const [popupBlocked, setPopupBlocked] = useState(false);
  const targetPath = "/wagent-window/intel?drawer=wagent";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the external Wagent window and navigates the main router back to chat
  useEffect(() => {
    void openWagentWindow({ path: targetPath }).then(({ opened }) => {
      if (opened) {
        void navigateToMainApp();
      } else {
        setPopupBlocked(true);
      }
    });
  }, [navigateToMainApp]);

  return (
    <SidebarInset>
      <div className="flex h-dvh items-center justify-center p-6">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BotIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Wagent runs in its own standalone window</T>
            </EmptyTitle>
            <EmptyDescription>
              {popupBlocked ? (
                <T>Click below to open Wagent alongside T3 Code.</T>
              ) : (
                <T>Opening standalone Wagent window...</T>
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

export const Route = createFileRoute("/_chat/wagent")({
  component: WagentLegacyRedirectRoute,
});
