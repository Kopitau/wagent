import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { LibraryEntry, LibraryReadingModelOption } from "./library.ts";

export const IntelCategory = Schema.Literals(["x", "paper", "hf", "blog", "custom"]);
export type IntelCategory = typeof IntelCategory.Type;

export const IntelAdapterKind = Schema.Literals([
  "rss",
  "arxiv",
  "hf_daily_papers",
  "hf_trending",
  "github_releases",
  "x_watchlist",
  "web_index",
]);
export type IntelAdapterKind = typeof IntelAdapterKind.Type;

export const IntelPortalAuthMode = Schema.Literals(["none", "t3_browser", "bearer_secret"]);
export type IntelPortalAuthMode = typeof IntelPortalAuthMode.Type;

export const IntelPortalStatus = Schema.Literals(["ok", "needs_login", "error", "idle"]);
export type IntelPortalStatus = typeof IntelPortalStatus.Type;

export const IntelDigestStyle = Schema.Literals([
  "3_sentence_summary",
  "5_bullets",
  "table",
  "deep_memo",
]);
export type IntelDigestStyle = typeof IntelDigestStyle.Type;

export const IntelDigestLanguage = Schema.Literals(["zh-CN", "en", "bilingual"]);
export type IntelDigestLanguage = typeof IntelDigestLanguage.Type;

const IntelId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const IntelPortal = Schema.Struct({
  id: IntelId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  category: IntelCategory,
  adapter: IntelAdapterKind,
  target: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  enabled: Schema.Boolean,
  authMode: IntelPortalAuthMode,
  intervalMinutes: Schema.Int.check(Schema.isBetween({ minimum: 15, maximum: 10_080 })),
  maxItems: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
  lastFetchedAt: Schema.NullOr(IsoDateTime),
  lastStatus: IntelPortalStatus,
  lastError: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  lastFetchedCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type IntelPortal = typeof IntelPortal.Type;

export const IntelFocusTopic = Schema.Struct({
  id: IntelId,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  weight: Schema.Number,
  expiresAt: Schema.NullOr(IsoDateTime),
});
export type IntelFocusTopic = typeof IntelFocusTopic.Type;

export const IntelCategoryRule = Schema.Struct({
  category: IntelCategory,
  mustInclude: Schema.Array(Schema.String.check(Schema.isMaxLength(120))).check(
    Schema.isMaxLength(32),
  ),
  mustExclude: Schema.Array(Schema.String.check(Schema.isMaxLength(120))).check(
    Schema.isMaxLength(32),
  ),
  customInstruction: Schema.String.check(Schema.isMaxLength(2_000)),
});
export type IntelCategoryRule = typeof IntelCategoryRule.Type;

export const IntelDigestFormat = Schema.Struct({
  style: IntelDigestStyle,
  language: IntelDigestLanguage,
  includeWhyItMatters: Schema.Boolean,
  maxItemsPerRun: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 })),
});
export type IntelDigestFormat = typeof IntelDigestFormat.Type;

export const IntelProfile = Schema.Struct({
  revision: PositiveInt,
  currentFocus: Schema.Array(IntelFocusTopic).check(Schema.isMaxLength(24)),
  categoryRules: Schema.Array(IntelCategoryRule).check(Schema.isMaxLength(12)),
  digestFormat: IntelDigestFormat,
  preferredInstanceId: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
  preferredModel: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
  summaryNote: Schema.String.check(Schema.isMaxLength(500)),
  updatedAt: IsoDateTime,
});
export type IntelProfile = typeof IntelProfile.Type;

export const IntelProfileRevisionSummary = Schema.Struct({
  revision: PositiveInt,
  summaryNote: Schema.String.check(Schema.isMaxLength(500)),
  updatedAt: IsoDateTime,
});
export type IntelProfileRevisionSummary = typeof IntelProfileRevisionSummary.Type;

export const IntelPortalPatchSpec = Schema.Struct({
  id: Schema.optional(IntelId),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  category: IntelCategory,
  adapter: IntelAdapterKind,
  target: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  authMode: Schema.optional(IntelPortalAuthMode),
  enabled: Schema.optional(Schema.Boolean),
});
export type IntelPortalPatchSpec = typeof IntelPortalPatchSpec.Type;

export const IntelProfilePatch = Schema.Struct({
  summary: Schema.String.check(Schema.isMaxLength(500)),
  addFocus: Schema.optional(Schema.Array(IntelFocusTopic).check(Schema.isMaxLength(16))),
  removeFocusIds: Schema.optional(Schema.Array(IntelId).check(Schema.isMaxLength(24))),
  replaceFocus: Schema.optional(Schema.Array(IntelFocusTopic).check(Schema.isMaxLength(24))),
  upsertCategoryRules: Schema.optional(
    Schema.Array(IntelCategoryRule).check(Schema.isMaxLength(12)),
  ),
  digestFormatPatch: Schema.optional(
    Schema.Struct({
      style: Schema.optional(IntelDigestStyle),
      language: Schema.optional(IntelDigestLanguage),
      includeWhyItMatters: Schema.optional(Schema.Boolean),
      maxItemsPerRun: Schema.optional(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 })),
      ),
    }),
  ),
  preferredInstanceId: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(128)))),
  preferredModel: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(200)))),
  upsertPortals: Schema.optional(Schema.Array(IntelPortalPatchSpec).check(Schema.isMaxLength(16))),
  togglePortalIds: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: IntelId,
        enabled: Schema.Boolean,
      }),
    ).check(Schema.isMaxLength(24)),
  ),
  deletePortalIds: Schema.optional(Schema.Array(IntelId).check(Schema.isMaxLength(24))),
});
export type IntelProfilePatch = typeof IntelProfilePatch.Type;

export const IntelItem = Schema.Struct({
  id: IntelId,
  portalId: IntelId,
  portalName: Schema.String.check(Schema.isMaxLength(200)),
  category: IntelCategory,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
  url: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048))),
  author: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
  publishedAt: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  fetchedAt: IsoDateTime,
  rawExcerpt: Schema.String.check(Schema.isMaxLength(24_000)),
  digestBullets: Schema.Array(Schema.String.check(Schema.isMaxLength(600))).check(
    Schema.isMaxLength(12),
  ),
  whyItMatters: Schema.String.check(Schema.isMaxLength(1_000)),
  relevanceScore: Schema.Number,
  matchedFocus: Schema.Array(Schema.String.check(Schema.isMaxLength(120))).check(
    Schema.isMaxLength(16),
  ),
  filteredOut: Schema.Boolean,
  filterReason: Schema.NullOr(Schema.String.check(Schema.isMaxLength(300))),
  savedEntryId: Schema.NullOr(IntelId),
  savedToModuleId: Schema.NullOr(IntelId),
  sentToT3At: Schema.NullOr(IsoDateTime),
  openedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  dismissed: Schema.Boolean,
});
export type IntelItem = typeof IntelItem.Type;

export const IntelBrief = Schema.Struct({
  id: IntelId,
  generatedAt: IsoDateTime,
  profileRevision: PositiveInt,
  headline: Schema.String.check(Schema.isMaxLength(400)),
  overviewBullets: Schema.Array(Schema.String.check(Schema.isMaxLength(600))).check(
    Schema.isMaxLength(12),
  ),
  itemIds: Schema.Array(IntelId).check(Schema.isMaxLength(100)),
  filteredCount: NonNegativeInt,
  modelId: Schema.String.check(Schema.isMaxLength(240)),
});
export type IntelBrief = typeof IntelBrief.Type;

export const IntelProposalStatus = Schema.Literals(["none", "pending", "applied", "ignored"]);
export type IntelProposalStatus = typeof IntelProposalStatus.Type;

export const IntelDirectorMessage = Schema.Struct({
  id: IntelId,
  role: Schema.Literals(["user", "assistant"]),
  content: Schema.String.check(Schema.isMaxLength(8_000)),
  proposedPatch: Schema.NullOr(IntelProfilePatch),
  patchStatus: IntelProposalStatus,
  resultingRevision: Schema.NullOr(PositiveInt),
  createdAt: IsoDateTime,
});
export type IntelDirectorMessage = typeof IntelDirectorMessage.Type;

export const IntelBootstrapInput = Schema.Struct({
  category: Schema.optional(IntelCategory),
  includeDismissed: Schema.optional(Schema.Boolean),
});
export type IntelBootstrapInput = typeof IntelBootstrapInput.Type;

export const IntelBootstrapResult = Schema.Struct({
  profile: IntelProfile,
  revisions: Schema.Array(IntelProfileRevisionSummary),
  portals: Schema.Array(IntelPortal),
  latestBrief: Schema.NullOr(IntelBrief),
  items: Schema.Array(IntelItem),
  directorMessages: Schema.Array(IntelDirectorMessage),
  models: Schema.Array(LibraryReadingModelOption),
});
export type IntelBootstrapResult = typeof IntelBootstrapResult.Type;

export const IntelRefreshInput = Schema.Struct({
  category: Schema.optional(IntelCategory),
  portalIds: Schema.optional(Schema.Array(IntelId).check(Schema.isMaxLength(32))),
  instanceId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  model: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
});
export type IntelRefreshInput = typeof IntelRefreshInput.Type;

export const IntelRefreshResult = Schema.Struct({
  brief: Schema.NullOr(IntelBrief),
  portals: Schema.Array(IntelPortal),
  items: Schema.Array(IntelItem),
  fetchedCount: NonNegativeInt,
  curatedCount: NonNegativeInt,
  filteredCount: NonNegativeInt,
  warnings: Schema.Array(Schema.String),
});
export type IntelRefreshResult = typeof IntelRefreshResult.Type;

export const IntelUpsertPortalInput = Schema.Struct({
  id: Schema.optional(IntelId),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  category: IntelCategory,
  adapter: IntelAdapterKind,
  target: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  enabled: Schema.optional(Schema.Boolean),
  authMode: Schema.optional(IntelPortalAuthMode),
  intervalMinutes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 15, maximum: 10_080 })),
  ),
  maxItems: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type IntelUpsertPortalInput = typeof IntelUpsertPortalInput.Type;

export const IntelTogglePortalInput = Schema.Struct({
  id: IntelId,
  enabled: Schema.Boolean,
});
export type IntelTogglePortalInput = typeof IntelTogglePortalInput.Type;

export const IntelDeletePortalInput = Schema.Struct({
  id: IntelId,
});
export type IntelDeletePortalInput = typeof IntelDeletePortalInput.Type;

export const IntelDeletePortalResult = Schema.Struct({
  deleted: Schema.Boolean,
});
export type IntelDeletePortalResult = typeof IntelDeletePortalResult.Type;

export const IntelDirectorSendInput = Schema.Struct({
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)),
  instanceId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  model: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
});
export type IntelDirectorSendInput = typeof IntelDirectorSendInput.Type;

export const IntelDirectorSendResult = Schema.Struct({
  userMessage: IntelDirectorMessage,
  assistantMessage: IntelDirectorMessage,
});
export type IntelDirectorSendResult = typeof IntelDirectorSendResult.Type;

export const IntelApplyPatchInput = Schema.Struct({
  baseRevision: PositiveInt,
  patch: IntelProfilePatch,
  messageId: Schema.optional(IntelId),
});
export type IntelApplyPatchInput = typeof IntelApplyPatchInput.Type;

export const IntelApplyPatchResult = Schema.Struct({
  profile: IntelProfile,
  revisions: Schema.Array(IntelProfileRevisionSummary),
  portals: Schema.Array(IntelPortal),
  updatedMessage: Schema.NullOr(IntelDirectorMessage),
});
export type IntelApplyPatchResult = typeof IntelApplyPatchResult.Type;

export const IntelIgnoreProposalInput = Schema.Struct({
  messageId: IntelId,
});
export type IntelIgnoreProposalInput = typeof IntelIgnoreProposalInput.Type;

export const IntelIgnoreProposalResult = Schema.Struct({
  updatedMessage: Schema.NullOr(IntelDirectorMessage),
});
export type IntelIgnoreProposalResult = typeof IntelIgnoreProposalResult.Type;

export const IntelRollbackProfileInput = Schema.Struct({
  targetRevision: PositiveInt,
});
export type IntelRollbackProfileInput = typeof IntelRollbackProfileInput.Type;

export const IntelRollbackProfileResult = Schema.Struct({
  profile: IntelProfile,
  revisions: Schema.Array(IntelProfileRevisionSummary),
});
export type IntelRollbackProfileResult = typeof IntelRollbackProfileResult.Type;

export const IntelUpdateItemStateInput = Schema.Struct({
  id: IntelId,
  dismissed: Schema.optional(Schema.Boolean),
  savedEntryId: Schema.optional(Schema.NullOr(IntelId)),
  savedToModuleId: Schema.optional(Schema.NullOr(IntelId)),
  markSentToT3: Schema.optional(Schema.Boolean),
  markOpened: Schema.optional(Schema.Boolean),
});
export type IntelUpdateItemStateInput = typeof IntelUpdateItemStateInput.Type;

export const IntelOpenInDeepReadInput = Schema.Struct({
  id: IntelId,
});
export type IntelOpenInDeepReadInput = typeof IntelOpenInDeepReadInput.Type;

export const IntelOpenInDeepReadResult = Schema.Struct({
  entry: LibraryEntry,
  item: IntelItem,
});
export type IntelOpenInDeepReadResult = typeof IntelOpenInDeepReadResult.Type;

export const IntelVpsSyncMode = Schema.Literals(["push_and_pull", "pull_only", "push_only"]);
export type IntelVpsSyncMode = typeof IntelVpsSyncMode.Type;

export const IntelVpsDeviceRole = Schema.Literals(["desktop", "mobile"]);
export type IntelVpsDeviceRole = typeof IntelVpsDeviceRole.Type;

export const IntelVpsSyncConfigSummary = Schema.Struct({
  enabled: Schema.Boolean,
  vpsUrl: Schema.String.check(Schema.isMaxLength(2048)),
  hasDeviceToken: Schema.Boolean,
  workerId: Schema.String.check(Schema.isMaxLength(120)),
  syncMode: IntelVpsSyncMode,
  syncIntel: Schema.Boolean,
  syncLibrary: Schema.Boolean,
  wkbMcpUrl: Schema.String.check(Schema.isMaxLength(2048)),
  pollIntervalMs: Schema.Int.check(Schema.isBetween({ minimum: 3_000, maximum: 300_000 })),
});
export type IntelVpsSyncConfigSummary = typeof IntelVpsSyncConfigSummary.Type;

export const IntelVpsSyncStatusResult = Schema.Struct({
  config: IntelVpsSyncConfigSummary,
  connected: Schema.Boolean,
  deviceRole: Schema.NullOr(IntelVpsDeviceRole),
  lastSyncAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  lastIntelPushedCount: NonNegativeInt,
  lastIntelPulledCount: NonNegativeInt,
  lastLibraryPulledCount: NonNegativeInt,
  lastNotesPulledCount: NonNegativeInt,
});
export type IntelVpsSyncStatusResult = typeof IntelVpsSyncStatusResult.Type;

export const IntelVpsSyncUpdateConfigInput = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  vpsUrl: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
  deviceToken: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
  clearDeviceToken: Schema.optional(Schema.Boolean),
  workerId: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  syncMode: Schema.optional(IntelVpsSyncMode),
  syncIntel: Schema.optional(Schema.Boolean),
  syncLibrary: Schema.optional(Schema.Boolean),
  wkbMcpUrl: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
  pollIntervalMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 3_000, maximum: 300_000 })),
  ),
});
export type IntelVpsSyncUpdateConfigInput = typeof IntelVpsSyncUpdateConfigInput.Type;

export const IntelVpsSyncTestInput = Schema.Struct({
  vpsUrl: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
  deviceToken: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
});
export type IntelVpsSyncTestInput = typeof IntelVpsSyncTestInput.Type;

export const IntelVpsSyncTestResult = Schema.Struct({
  ok: Schema.Boolean,
  reachable: Schema.Boolean,
  authenticated: Schema.Boolean,
  deviceRole: Schema.NullOr(IntelVpsDeviceRole),
  remoteIntelRevision: Schema.NullOr(NonNegativeInt),
  remoteIntelItemCount: NonNegativeInt,
  remoteSourceCount: NonNegativeInt,
  message: Schema.String.check(Schema.isMaxLength(500)),
});
export type IntelVpsSyncTestResult = typeof IntelVpsSyncTestResult.Type;

export const IntelVpsSyncRunResult = Schema.Struct({
  ok: Schema.Boolean,
  intelPushed: NonNegativeInt,
  intelPulled: NonNegativeInt,
  libraryPulled: NonNegativeInt,
  notesPulled: NonNegativeInt,
  warnings: Schema.Array(Schema.String),
  status: IntelVpsSyncStatusResult,
});
export type IntelVpsSyncRunResult = typeof IntelVpsSyncRunResult.Type;
