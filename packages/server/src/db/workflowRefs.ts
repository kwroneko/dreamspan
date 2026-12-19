// Ownership and reference validation helpers shared by workflow state events (`stateRefs.ts`),
// account slot bindings (`workflowReads.ts`, `workflowWrites.ts`), and generation defaults
// (`generationSettings.ts`, `generationWrites.ts`). Every read/write validates resources against
// the acting user inside the database worker transaction.
import { getBuiltinPreset } from "@dreamspan/shared/builtins/presets.ts"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import {
  getBuiltinModelSlot,
  isBuiltinRef,
  isBuiltinSlotId,
  isValidBuiltinToolId,
  parseSlotScopeKey,
  type ParsedSlotScopeKey,
  type SlotKind
} from "@dreamspan/shared/builtins/slots.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { parseModelSlotPick, SLOT_SAME } from "@dreamspan/shared/workflowResolution.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { isValidWorkflowRef, ownedModel, ownedPreset, ownedWorkflowRef } from "./generationSettings.ts"
import { NotFound, StorageError } from "./ops.ts"

export { isValidWorkflowRef, ownedWorkflowRef }

/** A workflow entity owned by the user (live unless `allowDeleted` is true). */
export const ownedWorkflowEntity = (sql: SqlClient.SqlClient, userId: UserId, entityId: string, allowDeleted = false) =>
  sql<{ n: number }>`
    SELECT count(*) AS n FROM entities
    WHERE id = ${entityId} AND owner_user_id = ${userId} AND kind = 'workflow'
      AND (${allowDeleted ? 1 : 0} = 1 OR deleted_at IS NULL)`.pipe(Effect.map(([row]) => row?.n === 1))

/** A live preset revision belonging to `refId`'s entity and owned by the user. */
export const ownedPresetRevision = (sql: SqlClient.SqlClient, userId: UserId, refId: string, revisionId: string) =>
  sql<{ n: number }>`
    SELECT count(*) AS n FROM entity_revisions v JOIN entities e ON e.id = v.entity_id
    WHERE v.id = ${revisionId} AND e.owner_user_id = ${userId} AND e.kind = 'preset' AND e.deleted_at IS NULL
      AND v.entity_id = (SELECT entity_id FROM entity_refs WHERE id = ${refId})`.pipe(
    Effect.map(([row]) => row?.n === 1)
  )

/** An active MCP server the user can use (owned or shared via `mcp_uses`), not in the bin. */
export const ownedMcpConnection = (sql: SqlClient.SqlClient, userId: UserId, connectionId: string) =>
  sql<{ n: number }>`
    SELECT count(*) AS n FROM mcp_connections m
    JOIN mcp_uses u ON u.connection_id = m.id AND u.user_id = ${userId}
    WHERE m.id = ${connectionId} AND m.deleted_at IS NULL AND m.purged_at IS NULL`.pipe(
    Effect.map(([row]) => row?.n === 1)
  )

/** Validates a slot `scopeKey` for `expectedKind`, checking built-in slot IDs and custom workflow ownership. */
export const validateSlotScopeKey = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  scopeKey: string,
  expectedKind: SlotKind,
  options?: { readonly allowDeletedCustom?: boolean }
) =>
  Effect.gen(function* () {
    const parsed = parseSlotScopeKey(scopeKey)
    if (!parsed || parsed.kind !== expectedKind) {
      return yield* new NotFound({ entity: "slot", id: scopeKey })
    }
    if (parsed.scope === "builtin") {
      if (!isBuiltinSlotId(expectedKind, parsed.slotId)) {
        return yield* new NotFound({ entity: "slot", id: scopeKey })
      }
      // `main` model & preset slots use GenerationDefaults + model.binding/preset.binding as single source of truth.
      if ((expectedKind === "model" || expectedKind === "preset") && parsed.slotId === "main") {
        return yield* new NotFound({ entity: "slot", id: scopeKey })
      }
      return parsed
    }
    if (isBuiltinSlotId(expectedKind, parsed.slotId)) {
      return yield* new NotFound({ entity: "slot", id: scopeKey })
    }
    if (isBuiltinRef(parsed.workflowKey)) {
      if (getBuiltinWorkflow(parsed.workflowKey) === undefined) {
        return yield* new NotFound({ entity: "workflow", id: parsed.workflowKey })
      }
      return parsed
    }
    if (!(yield* ownedWorkflowEntity(sql, userId, parsed.workflowKey, options?.allowDeletedCustom === true))) {
      return yield* new NotFound({ entity: "workflow", id: parsed.workflowKey })
    }
    return parsed
  })

/** Validates every pick in a model slot binding (`"same"` or an owned live `"<connectionId> <modelId>"`). */
export const validateModelSlotPicks = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  picks: ReadonlyArray<string>,
  parsedScope?: ParsedSlotScopeKey
) =>
  Effect.gen(function* () {
    if (
      parsedScope?.scope === "builtin" &&
      getBuiltinModelSlot(parsedScope.slotId)?.cardinality === "single" &&
      picks.length > 1
    ) {
      return yield* new StorageError({
        reason: "constraint",
        operation: "model slot binding",
        message: `Built-in model slot "${parsedScope.slotId}" accepts at most one model.`
      })
    }
    yield* Effect.forEach(
      picks,
      (pick) =>
        Effect.gen(function* () {
          if (pick === SLOT_SAME) return
          const parsed = parseModelSlotPick(pick)
          if (!parsed || parsed.kind !== "model") {
            return yield* new NotFound({ entity: "model", id: pick })
          }
          if (!(yield* ownedModel(sql, userId, parsed.connection, parsed.model))) {
            return yield* new NotFound({ entity: "model", id: parsed.model })
          }
        }),
      { discard: true }
    )
  })

/** Validates a preset slot binding (`"same"`, a registered `builtin:<id>`, or an owned live preset ref + optional revision). */
export const validatePresetSlotBinding = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  binding: { readonly ref: string; readonly revision?: string | undefined }
) =>
  Effect.gen(function* () {
    if (binding.ref === SLOT_SAME) {
      if (binding.revision !== undefined) {
        return yield* new NotFound({ entity: "revision", id: binding.revision })
      }
      return
    }
    if (isBuiltinRef(binding.ref)) {
      if (getBuiltinPreset(binding.ref) === undefined) {
        return yield* new NotFound({ entity: "preset", id: binding.ref })
      }
      if (binding.revision !== undefined) {
        return yield* new NotFound({ entity: "revision", id: binding.revision })
      }
      return
    }
    if (!(yield* ownedPreset(sql, userId, binding.ref))) {
      return yield* new NotFound({ entity: "ref", id: binding.ref })
    }
    if (binding.revision !== undefined && !(yield* ownedPresetRevision(sql, userId, binding.ref, binding.revision))) {
      return yield* new NotFound({ entity: "revision", id: binding.revision })
    }
  })

export type RawToolSlotItem =
  | { readonly kind: "mcp_server"; readonly connectionId: string; readonly tools?: ReadonlyArray<string> | undefined }
  | {
      readonly kind: "image_model"
      readonly connection: string
      readonly model: string
      readonly label?: string | undefined
      readonly note?: string | undefined
    }
  | { readonly kind: "builtin"; readonly toolId: string }

/** Validates every item in a tool slot binding against the acting user's owned resources. */
export const validateToolSlotItems = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  items: ReadonlyArray<RawToolSlotItem>
) =>
  Effect.forEach(
    items,
    (item) =>
      Effect.gen(function* () {
        switch (item.kind) {
          case "mcp_server":
            if (!(yield* ownedMcpConnection(sql, userId, item.connectionId))) {
              return yield* new NotFound({ entity: "mcp_connection", id: item.connectionId })
            }
            return
          case "image_model":
            if (!(yield* ownedModel(sql, userId, item.connection, item.model))) {
              return yield* new NotFound({ entity: "model", id: item.model })
            }
            return
          case "builtin":
            if (!isValidBuiltinToolId(item.toolId)) {
              return yield* new StorageError({
                reason: "constraint",
                operation: "tool slot binding",
                message: `Invalid built-in tool ID "${item.toolId}".`
              })
            }
            return
        }
      }),
    { discard: true }
  )
