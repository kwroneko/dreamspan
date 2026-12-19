// Database writer handlers for Story Workflow slot bindings and atomic built-in workflow
// duplication (spec/WORKFLOWS.md §3, §9). Runs in the single writer worker, one synchronous
// transaction per operation.
import { parseSlotScopeKey, slotScopeKey, type SlotKind } from "@dreamspan/shared/builtins/slots.ts"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import { WORKFLOW_SCHEMA_VERSION } from "@dreamspan/shared/docs/workflow.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { EntityId } from "@dreamspan/shared/chat.ts"
import { MAX_SLOT_BINDINGS_PER_CATEGORY } from "@dreamspan/shared/workflowResolution.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { makeLibraryQueries, toLibraryRef } from "./library.ts"
import { encodeLibraryDoc } from "./libraryWrites.ts"
import { NotFound, StorageError, type WriteOps } from "./ops.ts"
import { putUserSetting } from "./settings.ts"
import { transaction } from "./tx.ts"
import { readRawSlotBindings, readSlotBindings, WORKFLOW_SLOT_BINDINGS_KEY } from "./workflowReads.ts"
import {
  validateModelSlotPicks,
  validatePresetSlotBinding,
  validateSlotScopeKey,
  validateToolSlotItems
} from "./workflowRefs.ts"

const copyCustomEntries = <V>(
  record: Readonly<Record<string, V>>,
  expectedKind: SlotKind,
  fromWorkflowKey: string,
  toWorkflowKey: string
): Readonly<Record<string, V>> => {
  let changed = false
  const next: Record<string, V> = { ...record }
  for (const [key, value] of Object.entries(record)) {
    const parsed = parseSlotScopeKey(key)
    if (!parsed || parsed.scope !== "custom" || parsed.kind !== expectedKind) continue
    if (parsed.workflowKey !== fromWorkflowKey) continue
    next[slotScopeKey(toWorkflowKey, "custom", expectedKind, parsed.slotId)] = value
    changed = true
  }
  return changed ? next : record
}

const assertWithinSlotCap = (category: SlotKind, record: Readonly<Record<string, unknown>>, operation: string) =>
  Object.keys(record).length > MAX_SLOT_BINDINGS_PER_CATEGORY
    ? Effect.fail(
        new StorageError({
          reason: "constraint",
          operation,
          message: `At most ${MAX_SLOT_BINDINGS_PER_CATEGORY} ${category} slot bindings are allowed.`
        })
      )
    : Effect.void

export const makeWorkflowWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const lib = makeLibraryQueries(sql)

  return {
    DuplicateBuiltinWorkflow: ({ userId, id, label, copyCustomBindings }) =>
      Effect.gen(function* () {
        const builtin = getBuiltinWorkflow(id)
        if (!builtin) return yield* new NotFound({ entity: "builtin workflow", id })

        const at = Date.now()
        const entityId = uuidv7() as EntityId
        const refId = uuidv7()
        const revId = uuidv7()
        const encoded = encodeLibraryDoc(builtin.doc)
        const resolvedLabel = label ?? `${builtin.label} (copy)`
        const originRef = `${builtin.ref}@${builtin.docHash}`

        yield* sql`INSERT INTO entities ${sql.insert({
          id: entityId,
          owner_user_id: userId,
          kind: "workflow",
          created_at: at
        })}`
        yield* sql`INSERT INTO entity_revisions ${sql.insert({
          id: revId,
          entity_id: entityId,
          parents: "[]",
          doc_json: encoded.json,
          doc_hash: encoded.hash,
          schema_version: WORKFLOW_SCHEMA_VERSION,
          origin: "user",
          origin_ref: originRef,
          message: `Duplicated from ${builtin.label}`,
          search_text: encoded.searchText,
          created_at: at
        })}`
        yield* sql`INSERT INTO entity_refs ${sql.insert({
          id: refId,
          entity_id: entityId,
          head_revision_id: revId,
          merge_base_revision_id: null,
          label: resolvedLabel,
          subtitle: "",
          source_path: null,
          source_hash: null,
          created_at: at,
          updated_at: at
        })}`

        if (copyCustomBindings !== false) {
          const current = yield* readSlotBindings(sql, userId)
          const models = copyCustomEntries(current.models, "model", builtin.ref, entityId)
          const presets = copyCustomEntries(current.presets, "preset", builtin.ref, entityId)
          const tools = copyCustomEntries(current.tools, "tool", builtin.ref, entityId)
          if (models !== current.models || presets !== current.presets || tools !== current.tools) {
            yield* assertWithinSlotCap("model", models, "DuplicateBuiltinWorkflow")
            yield* assertWithinSlotCap("preset", presets, "DuplicateBuiltinWorkflow")
            yield* assertWithinSlotCap("tool", tools, "DuplicateBuiltinWorkflow")
            yield* putUserSetting(sql, userId, WORKFLOW_SLOT_BINDINGS_KEY, { models, presets, tools })
          }
        }

        const [row] = yield* lib.refsWhere("r.id = ?", [refId])
        return toLibraryRef(row!)
      }).pipe(transaction(sql, "DuplicateBuiltinWorkflow")),

    SetSlotModelBinding: ({ userId, scopeKey, picks }) =>
      Effect.gen(function* () {
        const parsed = yield* validateSlotScopeKey(sql, userId, scopeKey, "model", {
          allowDeletedCustom: picks === null
        })
        if (picks !== null) yield* validateModelSlotPicks(sql, userId, picks, parsed)
        const current = yield* readRawSlotBindings(sql, userId)
        const models = { ...current.models }
        if (picks === null) delete models[scopeKey]
        else models[scopeKey] = [...picks]
        if (picks !== null && Object.keys(models).length > MAX_SLOT_BINDINGS_PER_CATEGORY) {
          const live = yield* readSlotBindings(sql, userId)
          const pruned = { ...live.models, [scopeKey]: [...picks] }
          yield* assertWithinSlotCap("model", pruned, "SetSlotModelBinding")
          yield* putUserSetting(sql, userId, WORKFLOW_SLOT_BINDINGS_KEY, { ...live, models: pruned })
        } else {
          yield* putUserSetting(sql, userId, WORKFLOW_SLOT_BINDINGS_KEY, { ...current, models })
        }
        return yield* readSlotBindings(sql, userId)
      }).pipe(transaction(sql, "SetSlotModelBinding")),

    SetSlotPresetBinding: ({ userId, scopeKey, binding }) =>
      Effect.gen(function* () {
        yield* validateSlotScopeKey(sql, userId, scopeKey, "preset", { allowDeletedCustom: binding === null })
        if (binding !== null) yield* validatePresetSlotBinding(sql, userId, binding)
        const current = yield* readRawSlotBindings(sql, userId)
        const presets = { ...current.presets }
        if (binding === null) delete presets[scopeKey]
        else presets[scopeKey] = binding
        if (binding !== null && Object.keys(presets).length > MAX_SLOT_BINDINGS_PER_CATEGORY) {
          const live = yield* readSlotBindings(sql, userId)
          const pruned = { ...live.presets, [scopeKey]: binding }
          yield* assertWithinSlotCap("preset", pruned, "SetSlotPresetBinding")
          yield* putUserSetting(sql, userId, WORKFLOW_SLOT_BINDINGS_KEY, { ...live, presets: pruned })
        } else {
          yield* putUserSetting(sql, userId, WORKFLOW_SLOT_BINDINGS_KEY, { ...current, presets })
        }
        return yield* readSlotBindings(sql, userId)
      }).pipe(transaction(sql, "SetSlotPresetBinding")),

    SetSlotToolBinding: ({ userId, scopeKey, items }) =>
      Effect.gen(function* () {
        yield* validateSlotScopeKey(sql, userId, scopeKey, "tool", { allowDeletedCustom: items === null })
        if (items !== null) yield* validateToolSlotItems(sql, userId, items)
        const current = yield* readRawSlotBindings(sql, userId)
        const tools = { ...current.tools }
        if (items === null) delete tools[scopeKey]
        else tools[scopeKey] = [...items]
        if (items !== null && Object.keys(tools).length > MAX_SLOT_BINDINGS_PER_CATEGORY) {
          const live = yield* readSlotBindings(sql, userId)
          const pruned = { ...live.tools, [scopeKey]: [...items] }
          yield* assertWithinSlotCap("tool", pruned, "SetSlotToolBinding")
          yield* putUserSetting(sql, userId, WORKFLOW_SLOT_BINDINGS_KEY, { ...live, tools: pruned })
        } else {
          yield* putUserSetting(sql, userId, WORKFLOW_SLOT_BINDINGS_KEY, { ...current, tools })
        }
        return yield* readSlotBindings(sql, userId)
      }).pipe(transaction(sql, "SetSlotToolBinding"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
})
