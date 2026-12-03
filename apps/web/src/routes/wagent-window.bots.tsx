import { createFileRoute } from "@tanstack/react-router";

import { BotsPage } from "~/wagentWindow/bots/BotsPage";

export const Route = createFileRoute("/wagent-window/bots")({
  component: BotsPage,
});
