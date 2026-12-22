// Database reader handlers for Story Workflow account slot bindings (spec/WORKFLOWS.md §9).
// Reads `workflow.slot_bindings` from `settings` and filters out any references to deleted,
// purged, or no-longer-owned resources so callers always receive clean, valid bindings.
import { getBuiltinPreset } from "@dreamspan/shared/builtins/presets.ts"
import { DEFAULT_WORKFLOW_REF, getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import {
  isBuiltinRef,
  isBuiltinSlotId,
  isValidBuiltinToolId,
  parseSlotScopeKey
} from "@dreamspan/shared/builtins/slots.ts"
import { validateWorkflowDoc, WorkflowDoc, type ToolSlotItem } from "@dreamspan/shared/docs/workflow.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { RevisionId } from "@dreamspan/shared/library.ts"
import { resolveModel, type ConnectionId, type ModelId } from "@dreamspan/shared/providers.ts"
import { findProvider, resolveProviderSettings } from "@dreamspan/shared/providerDefinitions.ts"
import type { StageThinkingHealth } from "@dreamspan/shared/thinkingSends.ts"
import type {
  ContinuityMode,
  ResolvedThinkingPreservation,
  ThinkingPreservationMode
} from "@dreamspan/shared/thinkingPreservation.ts"
import { type ChatState, foldState, FoldableEvent } from "@dreamspan/shared/state.ts"
import { CurrentProviderDefinitions } from "../providers/definitions.ts"
import { eventApplies } from "./forkState.ts"
import { type JavaScriptMode, stageHasTools } from "@dreamspan/shared/javaScriptMode.ts"
import { activePathSlots } from "./thinkingPreservation.ts"
import {
  connectionColumns,
  connectionFrom,
  type ConnectionRow,
  type ModelRow,
  toConnection,
  toModel
} from "./providers.ts"
import {
  EMPTY_SLOT_BINDINGS,
  formatModelSlotPick,
  parseModelSlotPick,
  resolveWorkflowSlots,
  SLOT_SAME,
  SlotBindingsDoc,
  type ModelSlotBindingValue,
  type ModelSlotChoice,
  type PresetSlotBindingValue
} from "@dreamspan/shared/workflowResolution.ts"
import { Effect, Result, Schema } from "effect"
import { SqlClient, type SqlError } from "effect/sql"
import { ownedModel, ownedPreset, readDefaults } from "./generationSettings.ts"
import type { GenerationDefaults } from "@dreamspan/shared/generation.ts"
import { recipientNames } from "./noteRecipients.ts"
import { NotFound, type ReadOps } from "./ops.ts"
import { readSetting } from "./settings.ts"
import { query } from "./tx.ts"
import { ownedMcpConnection, ownedPresetRevision, ownedWorkflowEntity } from "./workflowRefs.ts"

export const WORKFLOW_SLOT_BINDINGS_KEY = "workflow.slot_bindings"

const decodeBindings = Schema.decodeUnknownResult(SlotBindingsDoc)
const decodeWorkflowDoc = Schema.decodeUnknownResult(WorkflowDoc)

/** Reads the raw decoded `SlotBindingsDoc` from `settings` (or empty if missing/malformed). */
export const readRawSlotBindings = (sql: SqlClient.SqlClient, userId: UserId) =>
  Effect.map(readSetting(sql, "user", userId, WORKFLOW_SLOT_BINDINGS_KEY), ({ value }): SlotBindingsDoc => {
    if (value === null || typeof value !== "object") return EMPTY_SLOT_BINDINGS
    const decoded = decodeBindings(value)
    return Result.isSuccess(decoded) ? decoded.success : EMPTY_SLOT_BINDINGS
  })

const liveScopeKey = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  scopeKey: string,
  expectedKind: "model" | "preset" | "tool"
) =>
  Effect.gen(function* () {
    const parsed = parseSlotScopeKey(scopeKey)
    if (!parsed || parsed.kind !== expectedKind) return false
    if (parsed.scope === "builtin") {
      if ((expectedKind === "model" || expectedKind === "preset") && parsed.slotId === "main") return false
      return isBuiltinSlotId(expectedKind, parsed.slotId)
    }
    if (isBuiltinSlotId(expectedKind, parsed.slotId)) return false
    if (isBuiltinRef(parsed.workflowKey)) return getBuiltinWorkflow(parsed.workflowKey) !== undefined
    return yield* ownedWorkflowEntity(sql, userId, parsed.workflowKey)
  })

/** Reads the user's `SlotBindingsDoc`, filtering out deleted/unowned models, presets, workflows, and MCP servers. */
export const readSlotBindings = (sql: SqlClient.SqlClient, userId: UserId) =>
  Effect.gen(function* () {
    const raw = yield* readRawSlotBindings(sql, userId)
    const models: Record<string, ModelSlotBindingValue> = {}
    for (const [scopeKey, picks] of Object.entries(raw.models)) {
      if (!(yield* liveScopeKey(sql, userId, scopeKey, "model"))) continue
      const kept: Array<string> = []
      for (const pick of picks) {
        if (pick === SLOT_SAME) {
          kept.push(pick)
          continue
        }
        const parsed = parseModelSlotPick(pick)
        if (parsed && parsed.kind === "model" && (yield* ownedModel(sql, userId, parsed.connection, parsed.model))) {
          kept.push(pick)
        }
      }
      if (kept.length > 0 || picks.length === 0) models[scopeKey] = kept
    }

    const presets: Record<string, PresetSlotBindingValue> = {}
    for (const [scopeKey, binding] of Object.entries(raw.presets)) {
      if (!(yield* liveScopeKey(sql, userId, scopeKey, "preset"))) continue
      if (binding.ref === SLOT_SAME) {
        if (binding.revision === undefined) presets[scopeKey] = { ref: SLOT_SAME }
        continue
      }
      if (isBuiltinRef(binding.ref)) {
        if (getBuiltinPreset(binding.ref) !== undefined && binding.revision === undefined) {
          presets[scopeKey] = { ref: binding.ref }
        }
        continue
      }
      if (!(yield* ownedPreset(sql, userId, binding.ref))) continue
      if (binding.revision !== undefined && !(yield* ownedPresetRevision(sql, userId, binding.ref, binding.revision))) {
        continue
      }
      presets[scopeKey] = {
        ref: binding.ref,
        ...(binding.revision === undefined ? {} : { revision: binding.revision as RevisionId })
      }
    }

    const tools: Record<string, ReadonlyArray<ToolSlotItem>> = {}
    for (const [scopeKey, items] of Object.entries(raw.tools)) {
      if (!(yield* liveScopeKey(sql, userId, scopeKey, "tool"))) continue
      const kept: Array<ToolSlotItem> = []
      for (const item of items) {
        if (item.kind === "builtin") {
          if (isValidBuiltinToolId(item.toolId)) kept.push(item)
        } else if (item.kind === "image_model") {
          if (yield* ownedModel(sql, userId, item.connection, item.model)) kept.push(item)
        } else if (item.kind === "mcp_server") {
          if (yield* ownedMcpConnection(sql, userId, item.connectionId)) kept.push(item)
        }
      }
      if (kept.length > 0 || items.length === 0) tools[scopeKey] = kept
    }

    return { models, presets, tools } satisfies SlotBindingsDoc
  })

const readOwnedModelKey = (sql: SqlClient.SqlClient, userId: UserId, connection: string, model: string) =>
  sql<{ model_key: string }>`
    SELECT m.model_key FROM models m JOIN connections c ON c.id = m.connection_id
    WHERE m.id = ${model} AND c.id = ${connection} AND c.owner_user_id = ${userId}
      AND c.deleted_at IS NULL AND c.purged_at IS NULL`.pipe(Effect.map(([row]) => row?.model_key ?? null))

const sanitizeChatSlotBindings = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  input: {
    readonly slotModelBindings?: Readonly<Record<string, ReadonlyArray<string>>> | undefined
    readonly slotPresetBindings?:
      Readonly<Record<string, { readonly ref: string; readonly revision?: RevisionId | undefined }>> | undefined
    readonly slotToolBindings?: Readonly<Record<string, ReadonlyArray<ToolSlotItem>>> | undefined
  }
) =>
  Effect.gen(function* () {
    const models: Record<string, ModelSlotBindingValue> = {}
    for (const [scopeKey, picks] of Object.entries(input.slotModelBindings ?? {})) {
      if (!(yield* liveScopeKey(sql, userId, scopeKey, "model"))) continue
      const kept: Array<string> = []
      for (const pick of picks) {
        if (pick === SLOT_SAME) {
          kept.push(pick)
          continue
        }
        const parsed = parseModelSlotPick(pick)
        if (parsed && parsed.kind === "model" && (yield* ownedModel(sql, userId, parsed.connection, parsed.model))) {
          kept.push(pick)
        }
      }
      if (kept.length > 0 || picks.length === 0) models[scopeKey] = kept
    }

    const presets: Record<string, PresetSlotBindingValue> = {}
    for (const [scopeKey, binding] of Object.entries(input.slotPresetBindings ?? {})) {
      if (!(yield* liveScopeKey(sql, userId, scopeKey, "preset"))) continue
      if (binding.ref === SLOT_SAME) {
        if (binding.revision === undefined) presets[scopeKey] = { ref: SLOT_SAME }
        continue
      }
      if (isBuiltinRef(binding.ref)) {
        if (getBuiltinPreset(binding.ref) !== undefined && binding.revision === undefined) {
          presets[scopeKey] = { ref: binding.ref }
        }
        continue
      }
      if (!(yield* ownedPreset(sql, userId, binding.ref))) continue
      if (binding.revision !== undefined && !(yield* ownedPresetRevision(sql, userId, binding.ref, binding.revision))) {
        continue
      }
      presets[scopeKey] = {
        ref: binding.ref,
        ...(binding.revision === undefined ? {} : { revision: binding.revision })
      }
    }

    const tools: Record<string, ReadonlyArray<ToolSlotItem>> = {}
    for (const [scopeKey, items] of Object.entries(input.slotToolBindings ?? {})) {
      if (!(yield* liveScopeKey(sql, userId, scopeKey, "tool"))) continue
      const kept: Array<ToolSlotItem> = []
      for (const item of items) {
        if (item.kind === "builtin") {
          if (isValidBuiltinToolId(item.toolId)) kept.push(item)
        } else if (item.kind === "image_model") {
          if (yield* ownedModel(sql, userId, item.connection, item.model)) kept.push(item)
        } else if (item.kind === "mcp_server") {
          if (yield* ownedMcpConnection(sql, userId, item.connectionId)) kept.push(item)
        }
      }
      if (kept.length > 0 || items.length === 0) tools[scopeKey] = kept
    }

    return { models, presets, tools } satisfies SlotBindingsDoc
  })

export const newChatWorkflowBinding = (
  sql: SqlClient.SqlClient,
  userId: UserId
): Effect.Effect<{ readonly ref: string } | null, SqlError.SqlError> =>
  Effect.gen(function* () {
    const defaults = yield* readDefaults(sql, userId)
    const ref = defaults.workflow
    if (!ref || ref === DEFAULT_WORKFLOW_REF) return null
    if (isBuiltinRef(ref)) return getBuiltinWorkflow(ref) ? { ref } : null
    const [row] = yield* sql<{ readonly id: string }>`
      SELECT r.id FROM entity_refs r JOIN entities e ON e.id = r.entity_id
      WHERE r.id = ${ref} AND e.owner_user_id = ${userId} AND e.kind = 'workflow' AND e.deleted_at IS NULL`
    return row ? { ref } : null
  })

export const resolveNewChatWorkflowBinding = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  explicit?: string | null
): Effect.Effect<{ readonly ref: string } | null, NotFound | SqlError.SqlError> =>
  Effect.gen(function* () {
    if (explicit === undefined) return yield* newChatWorkflowBinding(sql, userId)
    if (explicit === null || explicit === DEFAULT_WORKFLOW_REF) return null
    if (isBuiltinRef(explicit)) {
      if (!getBuiltinWorkflow(explicit)) return yield* new NotFound({ entity: "workflow", id: explicit })
      return { ref: explicit }
    }
    const [row] = yield* sql<{ readonly id: string }>`
      SELECT r.id FROM entity_refs r JOIN entities e ON e.id = r.entity_id
      WHERE r.id = ${explicit} AND e.owner_user_id = ${userId} AND e.kind = 'workflow' AND e.deleted_at IS NULL`
    if (!row) return yield* new NotFound({ entity: "workflow", id: explicit })
    return { ref: explicit }
  })

export const resolveStoryWorkflow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly userId: UserId
    readonly workflowBinding?: { readonly ref: string; readonly revision?: RevisionId } | undefined
    readonly slotModelBindings?: Readonly<Record<string, ReadonlyArray<string>>> | undefined
    readonly slotPresetBindings?:
      Readonly<Record<string, { readonly ref: string; readonly revision?: RevisionId }>> | undefined
    readonly slotToolBindings?: Readonly<Record<string, ReadonlyArray<ToolSlotItem>>> | undefined
    readonly mainModelBinding?: { readonly connection: string; readonly model: string } | null | undefined
    readonly mainPresetBinding?:
      | {
          readonly ref?: string | null
          readonly revision?: RevisionId
          readonly locked?: boolean
        }
      | null
      | undefined
    readonly defaults?: Partial<Pick<GenerationDefaults, "model" | "preset">> | undefined
  }
) =>
  Effect.gen(function* () {
    const {
      userId,
      workflowBinding,
      slotModelBindings,
      slotPresetBindings,
      slotToolBindings,
      mainModelBinding,
      mainPresetBinding
    } = input
    const defaults = { ...(yield* readDefaults(sql, userId)), ...input.defaults }
    const accountBindings = yield* readSlotBindings(sql, userId)
    // Workflows are per-chat (`workflow.binding`); new chats inherit `workflow.default` at
    // creation time, while existing chats without a binding stay on Plain chat.
    const explicit = workflowBinding !== undefined
    const workflowRef = workflowBinding?.ref ?? DEFAULT_WORKFLOW_REF

    let workflowKey: string
    let workflowLabel: string
    let doc: WorkflowDoc

    if (isBuiltinRef(workflowRef)) {
      const builtin = getBuiltinWorkflow(workflowRef)
      if (!builtin) return yield* new NotFound({ entity: "workflow", id: workflowRef })
      workflowKey = builtin.ref
      workflowLabel = builtin.label
      doc = builtin.doc
    } else {
      const [refRow] = yield* sql<{
        readonly entity_id: string
        readonly head_revision_id: string
        readonly label: string
      }>`
        SELECT r.entity_id, r.head_revision_id, r.label
        FROM entity_refs r JOIN entities e ON e.id = r.entity_id
        WHERE r.id = ${workflowRef} AND e.owner_user_id = ${userId}
          AND e.kind = 'workflow' AND e.deleted_at IS NULL`
      if (!refRow) return yield* new NotFound({ entity: "workflow", id: workflowRef })
      const targetRev = workflowBinding?.revision ?? refRow.head_revision_id
      const [revRow] = yield* sql<{ readonly doc_json: string }>`
        SELECT doc_json FROM entity_revisions
        WHERE id = ${targetRev} AND entity_id = ${refRow.entity_id}`
      if (!revRow) return yield* new NotFound({ entity: "revision", id: targetRev })
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(revRow.doc_json)
      } catch {
        return yield* new NotFound({ entity: "workflow", id: workflowRef })
      }
      const decoded = decodeWorkflowDoc(parsedJson)
      if (!Result.isSuccess(decoded) || validateWorkflowDoc(decoded.success).length > 0) {
        return yield* new NotFound({ entity: "workflow", id: workflowRef })
      }
      workflowKey = refRow.entity_id
      workflowLabel = refRow.label
      doc = decoded.success
    }

    const chatSlotBindings = yield* sanitizeChatSlotBindings(sql, userId, {
      slotModelBindings,
      slotPresetBindings,
      slotToolBindings
    })

    let chatMainModel: ModelSlotChoice | null = null
    if (mainModelBinding && (yield* ownedModel(sql, userId, mainModelBinding.connection, mainModelBinding.model))) {
      chatMainModel = {
        connection: mainModelBinding.connection as ConnectionId,
        model: mainModelBinding.model as ModelId
      }
    }

    let chatMainPreset: {
      readonly ref?: string | null
      readonly revision?: RevisionId
      readonly locked?: boolean
    } | null = null
    if (mainPresetBinding) {
      const locked =
        mainPresetBinding.locked === true || mainPresetBinding.ref != null || mainPresetBinding.revision != null
      if (locked) {
        const pRef = mainPresetBinding.ref ?? null
        if (pRef === null) {
          chatMainPreset = { ref: null, locked: true }
        } else if (isBuiltinRef(pRef)) {
          if (getBuiltinPreset(pRef) !== undefined && mainPresetBinding.revision === undefined) {
            chatMainPreset = { ref: pRef, locked: true }
          }
        } else if (yield* ownedPreset(sql, userId, pRef)) {
          const revOk =
            mainPresetBinding.revision === undefined ||
            (yield* ownedPresetRevision(sql, userId, pRef, mainPresetBinding.revision))
          if (revOk) {
            chatMainPreset = {
              ref: pRef,
              ...(mainPresetBinding.revision ? { revision: mainPresetBinding.revision } : {}),
              locked: true
            }
          }
        }
      }
    }

    const effectiveMainConn = chatMainModel?.connection ?? defaults.model?.connection ?? null
    let connectionMainPresetRef: string | null = null
    if (effectiveMainConn) {
      const [connRow] = yield* sql<{ readonly preset_override_ref_id: string | null }>`
        SELECT preset_override_ref_id FROM connections
        WHERE id = ${effectiveMainConn} AND owner_user_id = ${userId}
          AND deleted_at IS NULL AND purged_at IS NULL`
      const overrideRef = connRow?.preset_override_ref_id ?? null
      if (overrideRef && (yield* ownedPreset(sql, userId, overrideRef))) {
        connectionMainPresetRef = overrideRef
      }
    }

    const resolvedSlots = resolveWorkflowSlots({
      workflowKey,
      doc,
      accountBindings,
      chatSlotBindings,
      chatMainModel,
      accountMainModel: defaults.model,
      chatMainPreset,
      connectionMainPresetRef,
      accountMainPresetRef: defaults.preset
    })

    return { workflowRef, workflowKey, workflowLabel, explicit, doc, resolvedSlots }
  })

/** What a chat's folded state says of its workflow and slots, resolved; null when the workflow is gone. */
export const resolveStateWorkflow = (sql: SqlClient.SqlClient, userId: UserId, state: ChatState) => {
  const mainPresetBinding = state.presetBindings[""]
  return resolveStoryWorkflow(sql, {
    userId,
    ...(state.workflowBinding
      ? {
          workflowBinding: {
            ref: state.workflowBinding.ref,
            ...(state.workflowBinding.revision ? { revision: state.workflowBinding.revision as RevisionId } : {})
          }
        }
      : {}),
    ...(state.slotModelBindings ? { slotModelBindings: state.slotModelBindings } : {}),
    ...(state.slotPresetBindings
      ? {
          slotPresetBindings: Object.fromEntries(
            Object.entries(state.slotPresetBindings).map(([k, v]) => [
              k,
              { ref: v.ref, ...(v.revision ? { revision: v.revision as RevisionId } : {}) }
            ])
          )
        }
      : {}),
    ...(state.slotToolBindings ? { slotToolBindings: state.slotToolBindings } : {}),
    mainModelBinding: state.modelBindings[""] ?? null,
    mainPresetBinding:
      mainPresetBinding !== undefined
        ? {
            ref: mainPresetBinding.ref ?? null,
            ...(mainPresetBinding.revision ? { revision: mainPresetBinding.revision as RevisionId } : {}),
            locked: true
          }
        : null
  }).pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
}

/** The keys `resolveStateWorkflow` reads. */
export const WORKFLOW_STATE_KEYS = [
  "workflow.binding",
  "workflow.unbind",
  "slot.model.binding",
  "slot.model.unbind",
  "slot.preset.binding",
  "slot.preset.unbind",
  "slot.tool.binding",
  "slot.tool.unbind",
  "model.binding",
  "model.unbind",
  "preset.binding",
  "preset.unbind"
] as const

const decodeFoldableEvent = Schema.decodeUnknownResult(FoldableEvent)

/** The chat's state of some keys along a path, folded: what applies to a reply after it on that branch. */
export const readFoldedState = (
  sql: SqlClient.SqlClient,
  chatId: string,
  pathSlotIds: ReadonlyArray<string>,
  forkId: string | null,
  keys: ReadonlyArray<string>
): Effect.Effect<ChatState, SqlError.SqlError> =>
  Effect.gen(function* () {
    const rows = yield* sql<{
      readonly key: string
      readonly scope: string | null
      readonly value_json: string
    }>`
      SELECT e.key, e.scope, e.value_json
      FROM state_events e
      WHERE e.chat_id = ${chatId}
        AND (e.slot_id IS NULL ${pathSlotIds.length > 0 ? sql`OR e.slot_id IN ${sql.in(pathSlotIds)}` : sql``})
        AND e.key IN ${sql.in(keys)}
        AND ${eventApplies(sql, forkId, "e")}
      ORDER BY e.seq ASC, e.id ASC`
    const events: Array<FoldableEvent> = []
    for (const row of rows) {
      try {
        const parsed = decodeFoldableEvent({
          scope: row.scope,
          data: { key: row.key, value: JSON.parse(row.value_json) }
        })
        if (Result.isSuccess(parsed)) events.push(parsed.success)
      } catch {
        // Ignore malformed historical state rows
      }
    }
    return foldState(events)
  })

export interface WorkflowThinkingInfo {
  readonly workflowKey: string
  readonly replyContinuity: ContinuityMode
  readonly replyHasTools: boolean
  readonly replyStageId: string | undefined
  /** The Reply stage's own choice of JavaScript; undefined inherits. */
  readonly replyJavaScript: JavaScriptMode | undefined
  readonly replyStageName: string | null
  readonly replyThinkingMode: ThinkingPreservationMode
  readonly replyThinkingLastN: number
  readonly stages: ReadonlyArray<StageThinkingHealth> | undefined
}

/**
 * Resolves the active story workflow's thinking & Persistent Agent state for `CacheWarmth` /
 * `NextRequest`: reports the reply stage's explicit continuity and tool presence (so Thinking
 * Health can warn when a non-persistent tool-using reply stage breaks prefix-locked thinking),
 * and computes per-stage Thinking Health rows for multi-stage workflows (>1 enabled stage).
 */
export const readWorkflowThinkingInfo = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  chatId: string,
  leafSlotId: string | null,
  forkId: string | null,
  chatThinking: ResolvedThinkingPreservation
): Effect.Effect<WorkflowThinkingInfo | undefined, SqlError.SqlError> =>
  Effect.gen(function* () {
    const path = yield* activePathSlots(sql, chatId, leafSlotId)
    const pathSlotIds = path.map((p) => p.slotId)
    const state = yield* readFoldedState(sql, chatId, pathSlotIds, forkId, WORKFLOW_STATE_KEYS)
    const resolved = yield* resolveStateWorkflow(sql, userId, state)
    if (!resolved) return undefined
    const enabledStages = resolved.doc.stages.filter((s) => s.enabled)
    const { tools } = resolved.resolvedSlots
    const replyStage = enabledStages.find((s) => s.kind === "reply")
    const replyContinuity: ContinuityMode = replyStage?.continuity ?? "per_turn"
    const replyHasTools = replyStage ? stageHasTools(replyStage, tools) : false
    const replyPick = replyStage?.thinkingPreservation ?? "inherit"
    const replyThinkingMode: ThinkingPreservationMode = replyPick === "inherit" ? chatThinking.mode : replyPick
    const replyThinkingLastN =
      replyPick === "inherit" ? chatThinking.lastN : (replyStage?.thinkingLastN ?? chatThinking.lastN)

    if (enabledStages.length <= 1) {
      return {
        workflowKey: resolved.workflowKey,
        replyContinuity,
        replyHasTools,
        replyStageId: replyStage?.id,
        replyJavaScript: replyStage?.javaScript,
        replyStageName: replyStage?.name ?? null,
        replyThinkingMode,
        replyThinkingLastN,
        stages: undefined
      }
    }

    const providers = yield* CurrentProviderDefinitions
    const rows: Array<StageThinkingHealth> = []
    for (const stage of enabledStages) {
      const continuity: ContinuityMode = stage.continuity ?? "per_turn"
      const pick = stage.thinkingPreservation ?? "inherit"
      const mode = pick === "inherit" ? chatThinking.mode : pick
      const hasTools = stageHasTools(stage, tools)
      const modelChoice = resolved.resolvedSlots.models[stage.modelSlot]?.models[0] ?? null
      let modelKey: string | null = null
      let binding: StageThinkingHealth["binding"] = "prefix_bound"
      let bindingSource: StageThinkingHealth["bindingSource"] = "unknown"
      if (modelChoice) {
        const [connRow] = yield* sql<ConnectionRow>`
          SELECT ${sql.literal(connectionColumns)} FROM ${sql.literal(connectionFrom)}
          WHERE c.id = ${modelChoice.connection} AND c.owner_user_id = ${userId}
            AND c.deleted_at IS NULL AND c.purged_at IS NULL`
        const [modelRow] = connRow
          ? yield* sql<ModelRow>`SELECT * FROM models WHERE id = ${modelChoice.model} AND connection_id = ${connRow.id}`
          : []
        if (connRow && modelRow) {
          const c = toConnection(connRow)
          const m = toModel(modelRow)
          const provider = findProvider(providers, c.provider, c.kind, c.baseUrl)
          const providerSettings = resolveProviderSettings(provider, c.providerSettings)
          const effective = resolveModel(m.key, m.upstream, m.overrides, c.compat, providerSettings, {
            ...c,
            provider: provider?.id ?? c.provider
          })
          modelKey = m.key
          binding = effective.thinkingBinding.value
          bindingSource = effective.thinkingBinding.source
        }
      }
      let healthy = true
      let note: string | null = null
      if (hasTools && continuity === "per_turn" && mode !== "off" && binding === "prefix_bound") {
        healthy = false
        note = "Tools reset between turns (enable Persistent Agent in workflow to keep thinking)."
      }
      rows.push({
        stageId: stage.id,
        stageName: stage.name,
        continuity,
        mode,
        modelKey,
        binding,
        bindingSource,
        healthy,
        note
      })
    }
    return {
      workflowKey: resolved.workflowKey,
      replyContinuity,
      replyHasTools,
      replyStageId: replyStage?.id,
      replyJavaScript: replyStage?.javaScript,
      replyStageName: replyStage?.name ?? null,
      replyThinkingMode,
      replyThinkingLastN,
      stages: rows
    }
  })

export const makeWorkflowReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    GetSlotBindings: ({ userId }) => readSlotBindings(sql, userId).pipe(query("GetSlotBindings")),

    NoteRecipients: ({ userId, agents }) => recipientNames(sql, userId, agents).pipe(query("NoteRecipients")),

    ReadStoryWorkflow: (input) =>
      Effect.gen(function* () {
        const { workflowRef, workflowKey, workflowLabel, explicit, doc, resolvedSlots } = yield* resolveStoryWorkflow(
          sql,
          input
        )

        // Collect model keys for all bound image_model items so generate_image displays clear names.
        const imageModelKeys: Record<string, string> = {}
        for (const resolvedTool of Object.values(resolvedSlots.tools)) {
          for (const item of resolvedTool.items) {
            if (item.kind !== "image_model") continue
            const pickKey = formatModelSlotPick(item)
            if (pickKey in imageModelKeys) continue
            const modelKey = yield* readOwnedModelKey(sql, input.userId, item.connection, item.model)
            if (modelKey) imageModelKeys[pickKey] = modelKey
          }
        }

        return {
          workflowRef,
          workflowKey,
          workflowLabel,
          explicit,
          doc,
          resolvedSlotsJson: JSON.stringify(resolvedSlots),
          imageModelKeys
        }
      }).pipe(query("ReadStoryWorkflow"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
