import { useAtomValue } from "@effect/atom-react";
import { createWagentEnvironmentAtoms } from "@t3tools/client-runtime/state/wagent";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { libraryEnvironment } from "./library";
import { environmentPresentations } from "./presentation";
import { useEnvironmentQuery } from "./query";

export const wagentEnvironment = createWagentEnvironmentAtoms(connectionAtomRuntime, {
  onExportImported: (registry, environmentId) => {
    libraryEnvironment.invalidate(registry, environmentId);
  },
});

const anyWagentReadableAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  for (const [environmentId, presentation] of presentations.entries()) {
    if (
      presentation.serverConfig?.environment.capabilities.wagent === true &&
      get(wagentEnvironment.readPermissionAtom(environmentId))
    ) {
      return true;
    }
  }
  return false;
}).pipe(Atom.withLabel("web-wagent:any-readable"));

export function useAnyWagentReadable(): boolean {
  return useAtomValue(anyWagentReadableAtom);
}

export function useWagentStatus(environmentId: EnvironmentId | null, enabled: boolean) {
  return useEnvironmentQuery(
    enabled && environmentId !== null
      ? wagentEnvironment.status({ environmentId, input: undefined })
      : null,
  );
}

export function useWagentLiveStatus(environmentId: EnvironmentId | null, enabled: boolean) {
  return useEnvironmentQuery(
    enabled && environmentId !== null
      ? wagentEnvironment.liveStatus({ environmentId, input: undefined })
      : null,
  );
}

export function useWagentLiveBots(environmentId: EnvironmentId | null, enabled: boolean) {
  return useEnvironmentQuery(
    enabled && environmentId !== null
      ? wagentEnvironment.liveBots({ environmentId, input: undefined })
      : null,
  );
}

export function useWagentBotsList(environmentId: EnvironmentId | null, enabled: boolean) {
  return useEnvironmentQuery(
    enabled && environmentId !== null
      ? wagentEnvironment.botsQuery({ environmentId, input: { action: "listBots" } })
      : null,
  );
}

export function useWagentBotDetail(
  environmentId: EnvironmentId | null,
  botId: string | null,
  enabled: boolean,
  includeArchivedNotes = false,
) {
  return useEnvironmentQuery(
    enabled && environmentId !== null && botId !== null
      ? wagentEnvironment.botsQuery({
          environmentId,
          input: { action: "getBotDetail", botId, includeArchivedNotes },
        })
      : null,
  );
}

export function useWagentDailyNote(
  environmentId: EnvironmentId | null,
  botId: string | null,
  date: string | null,
  archived: boolean,
  enabled: boolean,
) {
  return useEnvironmentQuery(
    enabled && environmentId !== null && botId !== null && date !== null
      ? wagentEnvironment.botsQuery({
          environmentId,
          input: { action: "getDailyNote", botId, date, archived },
        })
      : null,
  );
}

export function useWagentChannels(environmentId: EnvironmentId | null, enabled: boolean) {
  return useEnvironmentQuery(
    enabled && environmentId !== null
      ? wagentEnvironment.botsQuery({ environmentId, input: { action: "listChannels" } })
      : null,
  );
}

export function useWagentPendingPairings(environmentId: EnvironmentId | null, enabled: boolean) {
  return useEnvironmentQuery(
    enabled && environmentId !== null
      ? wagentEnvironment.botsQuery({ environmentId, input: { action: "listPendingPairings" } })
      : null,
  );
}

export function useWagentBotRoutines(
  environmentId: EnvironmentId | null,
  botId: string | null,
  enabled: boolean,
) {
  return useEnvironmentQuery(
    enabled && environmentId !== null && botId !== null
      ? wagentEnvironment.botsQuery({
          environmentId,
          input: { action: "listRoutines", botId },
        })
      : null,
  );
}

export function useWagentBotSkills(
  environmentId: EnvironmentId | null,
  botId: string | null,
  enabled: boolean,
) {
  return useEnvironmentQuery(
    enabled && environmentId !== null && botId !== null
      ? wagentEnvironment.botsQuery({
          environmentId,
          input: { action: "listSkills", botId },
        })
      : null,
  );
}

export function useWagentTopicBindings(
  environmentId: EnvironmentId | null,
  botId: string | null,
  enabled: boolean,
) {
  return useEnvironmentQuery(
    enabled && environmentId !== null
      ? wagentEnvironment.botsQuery({
          environmentId,
          input: {
            action: "listTopicBindings",
            ...(botId !== null ? { botId } : {}),
          },
        })
      : null,
  );
}

export function useWagentAssignableProjects(environmentId: EnvironmentId | null, enabled: boolean) {
  return useEnvironmentQuery(
    enabled && environmentId !== null
      ? wagentEnvironment.botsQuery({
          environmentId,
          input: { action: "listAssignableProjects" },
        })
      : null,
  );
}

export function useWagentGroupRooms(environmentId: EnvironmentId | null, enabled: boolean) {
  return useEnvironmentQuery(
    enabled && environmentId !== null
      ? wagentEnvironment.botsQuery({
          environmentId,
          input: { action: "listGroupRooms" },
        })
      : null,
  );
}
