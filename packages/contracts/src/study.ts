import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { LibraryEntrySummary } from "./library.ts";

export const StudyPlanMode = Schema.Literals(["plan", "library"]);
export type StudyPlanMode = typeof StudyPlanMode.Type;

export const StudyItemStatus = Schema.Literals(["todo", "reading", "done"]);
export type StudyItemStatus = typeof StudyItemStatus.Type;

export const StudyItemAddedFrom = Schema.Literals(["intel", "manual", "wkb"]);
export type StudyItemAddedFrom = typeof StudyItemAddedFrom.Type;

const StudyNodeId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const StudyName = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const StudyGoal = Schema.String.check(Schema.isMaxLength(2_000));
const StudyNotesMd = Schema.String.check(Schema.isMaxLength(120_000));

export const StudySubject = Schema.Struct({
  id: StudyNodeId,
  name: StudyName,
  icon: Schema.String.check(Schema.isMaxLength(32)),
  goal: StudyGoal,
  order: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type StudySubject = typeof StudySubject.Type;

export const StudyPlan = Schema.Struct({
  id: StudyNodeId,
  subjectId: StudyNodeId,
  name: StudyName,
  mode: StudyPlanMode,
  targetDate: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  order: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type StudyPlan = typeof StudyPlan.Type;

export const StudyModule = Schema.Struct({
  id: StudyNodeId,
  planId: StudyNodeId,
  name: StudyName,
  goal: StudyGoal,
  notesMd: StudyNotesMd,
  order: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type StudyModule = typeof StudyModule.Type;

export const StudyItem = Schema.Struct({
  id: StudyNodeId,
  moduleId: StudyNodeId,
  entryId: StudyNodeId,
  order: NonNegativeInt,
  status: StudyItemStatus,
  progressPct: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  addedFrom: StudyItemAddedFrom,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  entry: Schema.NullOr(LibraryEntrySummary),
});
export type StudyItem = typeof StudyItem.Type;

export const StudyTreeResult = Schema.Struct({
  subjects: Schema.Array(StudySubject),
  plans: Schema.Array(StudyPlan),
  modules: Schema.Array(StudyModule),
  items: Schema.Array(StudyItem),
  unfiledEntries: Schema.Array(LibraryEntrySummary),
});
export type StudyTreeResult = typeof StudyTreeResult.Type;

export const StudyUpsertSubjectInput = Schema.Struct({
  id: Schema.optional(StudyNodeId),
  name: StudyName,
  icon: Schema.optional(Schema.String.check(Schema.isMaxLength(32))),
  goal: Schema.optional(StudyGoal),
  order: Schema.optional(NonNegativeInt),
});
export type StudyUpsertSubjectInput = typeof StudyUpsertSubjectInput.Type;

export const StudyUpsertPlanInput = Schema.Struct({
  id: Schema.optional(StudyNodeId),
  subjectId: StudyNodeId,
  name: StudyName,
  mode: StudyPlanMode,
  targetDate: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)))),
  order: Schema.optional(NonNegativeInt),
});
export type StudyUpsertPlanInput = typeof StudyUpsertPlanInput.Type;

export const StudyUpsertModuleInput = Schema.Struct({
  id: Schema.optional(StudyNodeId),
  planId: StudyNodeId,
  name: StudyName,
  goal: Schema.optional(StudyGoal),
  notesMd: Schema.optional(StudyNotesMd),
  order: Schema.optional(NonNegativeInt),
});
export type StudyUpsertModuleInput = typeof StudyUpsertModuleInput.Type;

export const StudyDeleteNodeKind = Schema.Literals(["subject", "plan", "module", "item"]);
export type StudyDeleteNodeKind = typeof StudyDeleteNodeKind.Type;

export const StudyDeleteNodeInput = Schema.Struct({
  kind: StudyDeleteNodeKind,
  id: StudyNodeId,
});
export type StudyDeleteNodeInput = typeof StudyDeleteNodeInput.Type;

export const StudyDeleteNodeResult = Schema.Struct({
  deleted: Schema.Boolean,
});
export type StudyDeleteNodeResult = typeof StudyDeleteNodeResult.Type;

export const StudyAddItemInput = Schema.Struct({
  moduleId: StudyNodeId,
  entryId: Schema.optional(StudyNodeId),
  url: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
  body: Schema.optional(Schema.String.check(Schema.isMaxLength(240_000))),
  note: Schema.optional(Schema.String.check(Schema.isMaxLength(240_000))),
  tags: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).check(Schema.isMaxLength(32)),
  ),
  addedFrom: Schema.optional(StudyItemAddedFrom),
  status: Schema.optional(StudyItemStatus),
});
export type StudyAddItemInput = typeof StudyAddItemInput.Type;

export const StudyUpdateItemInput = Schema.Struct({
  id: StudyNodeId,
  moduleId: Schema.optional(StudyNodeId),
  status: Schema.optional(StudyItemStatus),
  progressPct: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  order: Schema.optional(NonNegativeInt),
});
export type StudyUpdateItemInput = typeof StudyUpdateItemInput.Type;

export const StudyReorderItemsInput = Schema.Struct({
  moduleId: StudyNodeId,
  orderedItemIds: Schema.Array(StudyNodeId).check(Schema.isMaxLength(500)),
});
export type StudyReorderItemsInput = typeof StudyReorderItemsInput.Type;

export const StudyReorderItemsResult = Schema.Struct({
  updated: NonNegativeInt,
});
export type StudyReorderItemsResult = typeof StudyReorderItemsResult.Type;
