import { WagentBridgeError } from "./errors.ts";

/**
 * Windows NTFS-safe identifier pattern for Bot IDs and Channel IDs (lowercase alphanumeric + hyphen).
 * Disallows colons (:), path separators, and dots so IDs map safely to ServerSecretStore `.bin` filenames
 * across macOS, Linux, and Windows portable builds.
 */
export const SAFE_WAGENT_ENTITY_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/u;

export type ChannelSecretKind = "bot-token" | "app-secret" | "proxy-url";

export type RoutineSecretKind = "webhook-token" | "webhook-secret";

export function validateSafeEntityId(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!SAFE_WAGENT_ENTITY_ID_RE.test(trimmed)) {
    throw new WagentBridgeError(
      "validation",
      `${label} '${trimmed}' must match ^[a-z0-9][a-z0-9-]{0,47}$ (lowercase letters, digits, hyphens).`,
    );
  }
  return trimmed;
}

export function channelSecretKey(channelId: string, kind: ChannelSecretKind): string {
  const validId = validateSafeEntityId(channelId, "Channel ID");
  return `wagent-channel-${validId}-${kind}`;
}

export function routineSecretKey(routineId: string, kind: RoutineSecretKind): string {
  const validId = validateSafeEntityId(routineId, "Routine ID");
  return `wagent-routine-${validId}-${kind}`;
}
