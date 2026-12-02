import { createFileRoute } from "@tanstack/react-router";

import { IntelPage } from "~/wagentWindow/intel/IntelPage";

export const Route = createFileRoute("/wagent-window/intel")({
  component: IntelPage,
});
