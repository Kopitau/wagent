import { createIntelEnvironmentAtoms } from "@t3tools/client-runtime/state/intel";
import type { EnvironmentId, IntelBootstrapInput } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";

export const intelEnvironment = createIntelEnvironmentAtoms(connectionAtomRuntime);

export function useIntelBootstrap(
  environmentId: EnvironmentId | null,
  input: IntelBootstrapInput,
  enabled: boolean,
) {
  return useEnvironmentQuery(
    enabled && environmentId !== null ? intelEnvironment.bootstrap({ environmentId, input }) : null,
  );
}
