import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/wagent-window/")({
  beforeLoad: ({ location }) => {
    throw redirect({
      to: "/wagent-window/intel",
      search: location.search,
      replace: true,
    });
  },
});
