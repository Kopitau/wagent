import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

const STUDY_QUERY_IDLE_TTL_MS = 15_000;

export function createStudyEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const revisionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.withLabel(`environment-data:study:revision:${environmentId}`)),
  );

  const bumpRevision = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    registry.update(revisionAtom(environmentId), (current) => current + 1);
  };

  return {
    revisionAtom,
    invalidate: bumpRevision,
    listTree: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:study:list-tree",
      tag: WS_METHODS.studyListTree,
      staleTimeMs: 0,
      idleTtlMs: STUDY_QUERY_IDLE_TTL_MS,
      refreshTrigger: ({ environmentId }) => revisionAtom(environmentId),
    }),
    upsertSubject: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:study:upsert-subject",
      tag: WS_METHODS.studyUpsertSubject,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    upsertPlan: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:study:upsert-plan",
      tag: WS_METHODS.studyUpsertPlan,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    upsertModule: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:study:upsert-module",
      tag: WS_METHODS.studyUpsertModule,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    deleteNode: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:study:delete-node",
      tag: WS_METHODS.studyDeleteNode,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    addItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:study:add-item",
      tag: WS_METHODS.studyAddItem,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    updateItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:study:update-item",
      tag: WS_METHODS.studyUpdateItem,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
    reorderItems: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:study:reorder-items",
      tag: WS_METHODS.studyReorderItems,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          bumpRevision(registry, environmentId);
        }),
    }),
  };
}
