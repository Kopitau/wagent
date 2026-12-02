import { createStudyEnvironmentAtoms } from "@t3tools/client-runtime/state/study";
import type { EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";

export const studyEnvironment = createStudyEnvironmentAtoms(connectionAtomRuntime);

export function useStudyTree(environmentId: EnvironmentId | null, enabled: boolean) {
  return useEnvironmentQuery(
    enabled && environmentId !== null
      ? studyEnvironment.listTree({ environmentId, input: undefined })
      : null,
  );
}
