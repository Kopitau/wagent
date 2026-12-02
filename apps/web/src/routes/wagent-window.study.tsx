import { createFileRoute } from "@tanstack/react-router";

import { StudyPage } from "~/wagentWindow/study/StudyPage";

export const Route = createFileRoute("/wagent-window/study")({
  component: StudyPage,
});
