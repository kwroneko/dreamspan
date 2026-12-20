// Pure slot resolution and topological DAG execution planning for Story Workflows
// (spec/WORKFLOWS.md §4.3, §5.3, §5.5). Shared by both the server execution engine (Unit 2)
// and client composer/sidebar/editor UIs (Units 3–4).
import { Schema } from "effect"
import { DEFAULT_PRESET_REF } from "./builtins/presets.ts"
import { slotScopeKey } from "./builtins/slots.ts"
import {
  bridgeDisabledDependencies,
  ToolSlotItem,
  validateWorkflowDoc,
  type StageHandoffMode,
  type StageTrigger,
  type WorkflowDoc,
  type WorkflowModelSlot,
  type WorkflowPresetSlot,
  type WorkflowStage,
  type WorkflowToolSlot
} from "./docs/workflow.ts"
import { RevisionId } from "./library.ts"
import type { ConnectionId, ModelId } from "./providers.ts"
import { MAX_PICKS } from "./subagents.ts"

/** Sentinel pick/ref for secondary Model and Preset slots tracking the effective Main slot. */
export const SLOT_SAME = "same"

export const ModelSlotPick = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))
export type ModelSlotPick = typeof ModelSlotPick.Type

export const ModelSlotBindingValue = Schema.Array(ModelSlotPick).check(Schema.isMaxLength(MAX_PICKS))
export type ModelSlotBindingValue = typeof ModelSlotBindingValue.Type

export const PresetSlotBindingValue = Schema.Struct({
  /** `"same"`, `"builtin:<id>"`, or a Library `RefId`. */
  ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  revision: Schema.optionalKey(RevisionId)
})
export type PresetSlotBindingValue = typeof PresetSlotBindingValue.Type

export const ToolSlotBindingValue = Schema.Array(ToolSlotItem).check(Schema.isMaxLength(100))
export type ToolSlotBindingValue = typeof ToolSlotBindingValue.Type

/** Resolves a background stage's effective trigger (`"auto"` vs `"manual"`), honoring per-chat overrides. */
export const effectiveStageTrigger = (
  stage: Pick<WorkflowStage, "id" | "blocking" | "trigger">,
  overrides?: Readonly<Record<string, StageTrigger>> | undefined
): StageTrigger => {
  if (stage.blocking) return "auto"
  return overrides?.[stage.id] ?? stage.trigger ?? "auto"
}

/**
 * Returns the set of enabled background stage IDs skipped from automatic launch during a turn:
 * any background stage whose effective trigger is `"manual"`, plus any background stage that
 * transitively depends on a skipped manual stage.
 */
export const manualSkippedBackgroundIds = (
  plan: Pick<WorkflowStagePlan, "backgroundStages">,
  overrides?: Readonly<Record<string, StageTrigger>> | undefined
): ReadonlySet<string> => {
  const skipped = new Set<string>()
  for (const bg of plan.backgroundStages) {
    if (effectiveStageTrigger(bg.stage, overrides) === "manual" || bg.effectiveAfter.some((dep) => skipped.has(dep))) {
      skipped.add(bg.stage.id)
    }
  }
  return skipped
}

/**
 * Computes the background stages to launch when explicitly triggering `rootStageId` on demand
 * (or redoing it via `SplitSwipe`): always includes `rootStageId`, plus any transitive background
 * dependents whose effective trigger is `"auto"` and whose background dependencies are either in
 * this cascade or already completed on the target version (never crossing another `"manual"` stage).
 */
export const cascadeAutoBackgroundStages = (
  plan: Pick<WorkflowStagePlan, "backgroundStages">,
  rootStageId: string,
  overrides?: Readonly<Record<string, StageTrigger>> | undefined,
  completedIds?: ReadonlySet<string> | undefined
): ReadonlyArray<PlannedBackgroundStage> => {
  const bgIds = new Set(plan.backgroundStages.map((s) => s.stage.id))
  if (!bgIds.has(rootStageId)) return []
  const included = new Set<string>([rootStageId])
  for (const bg of plan.backgroundStages) {
    if (bg.stage.id === rootStageId) continue
    const bgDeps = bg.effectiveAfter.filter((dep) => bgIds.has(dep))
    if (bgDeps.length === 0) continue
    if (!bgDeps.some((dep) => included.has(dep))) continue
    if (effectiveStageTrigger(bg.stage, overrides) !== "auto") continue
    if (bgDeps.every((dep) => included.has(dep) || (completedIds?.has(dep) ?? false))) {
      included.add(bg.stage.id)
    }
  }
  return plan.backgroundStages.filter((s) => included.has(s.stage.id))
}

/** Hard cap on stored entries per slot category (`models`, `presets`, `tools`) to bound settings size. */
export const MAX_SLOT_BINDINGS_PER_CATEGORY = 256

const cappedRecord = <V extends Schema.Top>(value: V) =>
  Schema.Record(Schema.String, value).check(
    Schema.makeFilter(
      (record: Readonly<Record<string, unknown>>) =>
        Object.keys(record).length <= MAX_SLOT_BINDINGS_PER_CATEGORY ||
        `At most ${MAX_SLOT_BINDINGS_PER_CATEGORY} slot bindings per category are allowed.`
    )
  )

/** Account-level or branch-level slot bindings keyed by canonical `slotScopeKey`. */
export const SlotBindingsDoc = Schema.Struct({
  models: cappedRecord(ModelSlotBindingValue),
  presets: cappedRecord(PresetSlotBindingValue),
  tools: cappedRecord(ToolSlotBindingValue)
})
export type SlotBindingsDoc = typeof SlotBindingsDoc.Type

export const EMPTY_SLOT_BINDINGS: SlotBindingsDoc = {
  models: {},
  presets: {},
  tools: {}
}

export interface ModelSlotChoice {
  readonly connection: ConnectionId
  readonly model: ModelId
}

export interface PresetSlotChoice {
  /** `"builtin:<id>"` or a Library `RefId`. */
  readonly ref: string
  readonly revision?: RevisionId | undefined
}

export const formatModelSlotPick = (choice: { readonly connection: string; readonly model: string }): string =>
  `${choice.connection} ${choice.model}`

export type ParsedModelSlotPick =
  { readonly kind: "same" } | { readonly kind: "model"; readonly connection: ConnectionId; readonly model: ModelId }

/** Parses a secondary model slot pick (`"same"` or `"<connectionId> <modelId>"`); null if malformed. */
export const parseModelSlotPick = (pick: string): ParsedModelSlotPick | null => {
  if (pick === SLOT_SAME) return { kind: "same" }
  const space = pick.indexOf(" ")
  if (space <= 0 || space === pick.length - 1) return null
  const connection = pick.slice(0, space)
  const model = pick.slice(space + 1)
  if (connection.includes(" ") || model.length === 0) return null
  return { kind: "model", connection: connection as ConnectionId, model: model as ModelId }
}

export type SlotResolutionSource = "chat" | "account" | "default"

export interface ResolvedModelSlot {
  readonly slot: WorkflowModelSlot
  readonly scopeKey: string
  /** Concrete resolved model choices (0–1 for `single`; 0..N for `multi`). */
  readonly models: ReadonlyArray<ModelSlotChoice>
  /** Raw picks from the winning binding (`["same"]` when falling back to Main). */
  readonly rawPicks: ReadonlyArray<string>
  readonly source: SlotResolutionSource
  /** True when explicitly locked on the current chat branch. */
  readonly locked: boolean
  /** True for secondary slots currently tracking the effective `main` model. */
  readonly isFollowingMain: boolean
}

export interface ResolvedPresetSlot {
  readonly slot: WorkflowPresetSlot
  readonly scopeKey: string
  /** Concrete resolved preset (`"builtin:<id>"` or Library `RefId`, plus optional pinned revision). */
  readonly preset: PresetSlotChoice
  /** Raw ref from the winning binding (`"same"` when falling back to Main). */
  readonly rawRef: string
  readonly source: SlotResolutionSource
  readonly locked: boolean
  readonly isFollowingMain: boolean
}

export interface ResolvedToolSlot {
  readonly slot: WorkflowToolSlot
  readonly scopeKey: string
  readonly items: ReadonlyArray<ToolSlotItem>
  readonly source: SlotResolutionSource
  readonly locked: boolean
  /** True when `slot.required === true` and `items.length === 0`. */
  readonly needsSetup: boolean
}

export interface ResolvedWorkflowSlots {
  readonly workflowKey: string
  readonly models: Readonly<Record<string, ResolvedModelSlot>>
  readonly presets: Readonly<Record<string, ResolvedPresetSlot>>
  readonly tools: Readonly<Record<string, ResolvedToolSlot>>
  /** True when any declared tool slot has `required: true` and resolved to empty. */
  readonly hasMissingRequiredTools: boolean
}

export interface ResolveWorkflowSlotsInput {
  /** Library workflow `EntityId` or `"builtin:<id>"` for custom slot scoping. */
  readonly workflowKey: string
  readonly doc: WorkflowDoc
  readonly accountBindings: SlotBindingsDoc
  readonly chatSlotBindings?: Partial<SlotBindingsDoc> | null | undefined
  /** Branch-locked `main` model (from `model.binding`). */
  readonly chatMainModel?: ModelSlotChoice | null | undefined
  /** Account default `main` model (from `GenerationDefaults.model`). */
  readonly accountMainModel?: ModelSlotChoice | null | undefined
  /** Branch-locked `main` preset (from `preset.binding`; `locked: true` with `ref: null` means locked to `builtin:default`). */
  readonly chatMainPreset?:
    | {
        readonly ref?: string | null | undefined
        readonly revision?: RevisionId | undefined
        readonly locked?: boolean | undefined
      }
    | null
    | undefined
  /** Optional connection-level preset override (`connection.presetOverrideRefId`) for `main` preset. */
  readonly connectionMainPresetRef?: string | null | undefined
  /** Account default `main` preset (from `GenerationDefaults.preset`). */
  readonly accountMainPresetRef?: string | null | undefined
}

const dedupeModels = (choices: ReadonlyArray<ModelSlotChoice>): ReadonlyArray<ModelSlotChoice> => {
  const seen = new Set<string>()
  const out: Array<ModelSlotChoice> = []
  for (const choice of choices) {
    const key = formatModelSlotPick(choice)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(choice)
  }
  return out
}

const expandModelPicks = (
  picks: ReadonlyArray<string>,
  mainModel: ModelSlotChoice | null
): ReadonlyArray<ModelSlotChoice> => {
  const expanded: Array<ModelSlotChoice> = []
  for (const pick of picks) {
    const parsed = parseModelSlotPick(pick)
    if (!parsed) continue
    if (parsed.kind === "same") {
      if (mainModel) expanded.push(mainModel)
    } else {
      expanded.push({ connection: parsed.connection, model: parsed.model })
    }
  }
  return dedupeModels(expanded)
}

/**
 * Resolves every declared Model, Preset, and Tool slot of a workflow using strict precedence:
 * `chat branch lock > account binding > default fallback` (spec/WORKFLOWS.md §4.3 [D]).
 */
export const resolveWorkflowSlots = (input: ResolveWorkflowSlotsInput): ResolvedWorkflowSlots => {
  const { workflowKey, doc, accountBindings, chatSlotBindings } = input

  // --- 1. Resolve `main` model slot first
  const mainModelSlot = doc.slots.models.find((s) => s.id === "main")
  const mainModelKey = slotScopeKey(workflowKey, "builtin", "model", "main")
  let effectiveMainModel: ModelSlotChoice | null = null
  let mainModelSource: SlotResolutionSource = "default"
  let mainModelLocked = false
  let mainModelRawPicks: ReadonlyArray<string> = []

  const chatMainSlotPicks = chatSlotBindings?.models?.[mainModelKey]
  const chatMainSlotResolved = chatMainSlotPicks
    ? expandModelPicks(chatMainSlotPicks, input.accountMainModel ?? null)
    : []
  const accountMainSlotPicks = accountBindings.models[mainModelKey]
  const accountMainSlotResolved = accountMainSlotPicks ? expandModelPicks(accountMainSlotPicks, null) : []

  if (input.chatMainModel) {
    effectiveMainModel = input.chatMainModel
    mainModelSource = "chat"
    mainModelLocked = true
    mainModelRawPicks = [formatModelSlotPick(input.chatMainModel)]
  } else if (chatMainSlotResolved.length > 0) {
    effectiveMainModel = chatMainSlotResolved[0]!
    mainModelSource = "chat"
    mainModelLocked = true
    mainModelRawPicks = chatMainSlotPicks!
  } else if (input.accountMainModel) {
    effectiveMainModel = input.accountMainModel
    mainModelSource = "account"
    mainModelLocked = false
    mainModelRawPicks = [formatModelSlotPick(input.accountMainModel)]
  } else if (accountMainSlotResolved.length > 0) {
    effectiveMainModel = accountMainSlotResolved[0]!
    mainModelSource = "account"
    mainModelLocked = false
    mainModelRawPicks = accountMainSlotPicks!
  }

  // --- 2. Resolve `main` preset slot first
  const mainPresetSlot = doc.slots.presets.find((s) => s.id === "main")
  const mainPresetKey = slotScopeKey(workflowKey, "builtin", "preset", "main")
  let effectiveMainPreset: PresetSlotChoice = { ref: DEFAULT_PRESET_REF }
  let mainPresetSource: SlotResolutionSource = "default"
  let mainPresetLocked = false

  const chatMainPresetLocked =
    input.chatMainPreset?.locked === true || input.chatMainPreset?.ref != null || input.chatMainPreset?.revision != null

  if (chatMainPresetLocked) {
    effectiveMainPreset = {
      ref: input.chatMainPreset?.ref ?? DEFAULT_PRESET_REF,
      ...(input.chatMainPreset?.revision ? { revision: input.chatMainPreset.revision } : {})
    }
    mainPresetSource = "chat"
    mainPresetLocked = true
  } else if (chatSlotBindings?.presets?.[mainPresetKey]) {
    const binding = chatSlotBindings.presets[mainPresetKey]!
    effectiveMainPreset = {
      ref: binding.ref === SLOT_SAME ? DEFAULT_PRESET_REF : binding.ref,
      ...(binding.revision ? { revision: binding.revision } : {})
    }
    mainPresetSource = "chat"
    mainPresetLocked = true
  } else if (input.connectionMainPresetRef) {
    effectiveMainPreset = { ref: input.connectionMainPresetRef }
    mainPresetSource = "account"
    mainPresetLocked = false
  } else if (input.accountMainPresetRef) {
    effectiveMainPreset = { ref: input.accountMainPresetRef }
    mainPresetSource = "account"
    mainPresetLocked = false
  } else if (accountBindings.presets[mainPresetKey]) {
    const binding = accountBindings.presets[mainPresetKey]!
    effectiveMainPreset = {
      ref: binding.ref === SLOT_SAME ? DEFAULT_PRESET_REF : binding.ref,
      ...(binding.revision ? { revision: binding.revision } : {})
    }
    mainPresetSource = "account"
    mainPresetLocked = false
  }

  // --- 3. Resolve all declared Model slots
  const models: Record<string, ResolvedModelSlot> = {}
  for (const slot of doc.slots.models) {
    const key = slotScopeKey(workflowKey, slot.scope, "model", slot.id)
    if (slot.id === "main" && mainModelSlot) {
      models[slot.id] = {
        slot,
        scopeKey: key,
        models: effectiveMainModel ? [effectiveMainModel] : [],
        rawPicks: mainModelRawPicks,
        source: mainModelSource,
        locked: mainModelLocked,
        isFollowingMain: false
      }
      continue
    }
    const chatPicks = chatSlotBindings?.models?.[key]
    const accountPicks = accountBindings.models[key]
    const locked = chatPicks !== undefined
    const source: SlotResolutionSource = locked ? "chat" : accountPicks !== undefined ? "account" : "default"
    const rawPicks: ReadonlyArray<string> = chatPicks ?? accountPicks ?? [SLOT_SAME]

    if (slot.cardinality === "single") {
      const firstPick = rawPicks[0]
      const expanded =
        firstPick !== undefined && firstPick !== SLOT_SAME ? expandModelPicks([firstPick], effectiveMainModel) : []
      if (expanded.length > 0) {
        models[slot.id] = {
          slot,
          scopeKey: key,
          models: expanded.slice(0, 1),
          rawPicks: [firstPick!],
          source,
          locked,
          isFollowingMain: false
        }
      } else {
        models[slot.id] = {
          slot,
          scopeKey: key,
          models: effectiveMainModel ? [effectiveMainModel] : [],
          rawPicks: [SLOT_SAME],
          source,
          locked,
          isFollowingMain: true
        }
      }
    } else {
      const following = rawPicks.length > 0 && rawPicks.every((p) => p === SLOT_SAME)
      const resolved = expandModelPicks(rawPicks, effectiveMainModel)
      models[slot.id] = {
        slot,
        scopeKey: key,
        models: resolved,
        rawPicks,
        source,
        locked,
        isFollowingMain: following
      }
    }
  }

  // --- 4. Resolve all declared Preset slots
  const presets: Record<string, ResolvedPresetSlot> = {}
  for (const slot of doc.slots.presets) {
    const key = slotScopeKey(workflowKey, slot.scope, "preset", slot.id)
    if (slot.id === "main" && mainPresetSlot) {
      presets[slot.id] = {
        slot,
        scopeKey: key,
        preset: effectiveMainPreset,
        rawRef: effectiveMainPreset.ref,
        source: mainPresetSource,
        locked: mainPresetLocked,
        isFollowingMain: false
      }
      continue
    }
    const chatBinding = chatSlotBindings?.presets?.[key]
    const accountBinding = accountBindings.presets[key]
    const locked = chatBinding !== undefined
    const source: SlotResolutionSource = locked ? "chat" : accountBinding !== undefined ? "account" : "default"
    const winning = chatBinding ?? accountBinding
    const following = !winning || winning.ref === SLOT_SAME
    const preset: PresetSlotChoice = following
      ? effectiveMainPreset
      : { ref: winning.ref, ...(winning.revision ? { revision: winning.revision } : {}) }
    presets[slot.id] = {
      slot,
      scopeKey: key,
      preset,
      rawRef: winning?.ref ?? SLOT_SAME,
      source,
      locked,
      isFollowingMain: following
    }
  }

  // --- 5. Resolve all declared Tool slots
  const tools: Record<string, ResolvedToolSlot> = {}
  let hasMissingRequiredTools = false
  for (const slot of doc.slots.tools) {
    const key = slotScopeKey(workflowKey, slot.scope, "tool", slot.id)
    const chatItems = chatSlotBindings?.tools?.[key]
    const accountItems = accountBindings.tools[key]
    const locked = chatItems !== undefined
    const source: SlotResolutionSource = locked ? "chat" : accountItems !== undefined ? "account" : "default"
    const items = chatItems ?? accountItems ?? []
    const needsSetup = slot.required === true && items.length === 0
    if (needsSetup) hasMissingRequiredTools = true
    tools[slot.id] = {
      slot,
      scopeKey: key,
      items,
      source,
      locked,
      needsSetup
    }
  }

  return { workflowKey, models, presets, tools, hasMissingRequiredTools }
}

// ---------------------------------------------------------------------------
// Topological DAG Execution Planning
// ---------------------------------------------------------------------------

export interface PlannedInboundHandoff {
  readonly from: string
  readonly fromName: string
  readonly mode: StageHandoffMode
  readonly allowEmpty: boolean
}

export interface PlannedOutboundHandoff {
  readonly to: string
  readonly toName: string
  readonly mode: StageHandoffMode
  readonly allowEmpty: boolean
}

export interface PlannedStage {
  readonly stage: WorkflowStage
  /** Enabled stages that must complete before this stage starts (with disabled intermediates bridged). */
  readonly effectiveAfter: ReadonlyArray<string>
  /** Enabled upstream stages whose handoffs address this stage. */
  readonly inboundHandoffs: ReadonlyArray<PlannedInboundHandoff>
  /** Enabled downstream stages this stage may hand off to (disabled targets dropped). */
  readonly outboundHandoffs: ReadonlyArray<PlannedOutboundHandoff>
}

export interface PlannedBackgroundStage extends PlannedStage {
  /**
   * True when all transitive dependencies sit upstream of `reply` (or empty), allowing the stage
   * to launch concurrently before/alongside `reply`; false when it depends on `reply` or any
   * downstream stage and starts only after `reply` completes.
   */
  readonly startsBeforeReply: boolean
}

export interface WorkflowStagePlan {
  /** Blocking stages upstream of `reply`, grouped into concurrent execution waves. */
  readonly upstreamWaves: ReadonlyArray<ReadonlyArray<PlannedStage>>
  /** The primary `reply` stage. */
  readonly reply: PlannedStage
  /** Blocking stages after `reply`, grouped into concurrent execution waves. */
  readonly downstreamWaves: ReadonlyArray<ReadonlyArray<PlannedStage>>
  /** Non-blocking (`blocking: false`) stages in topological order. */
  readonly backgroundStages: ReadonlyArray<PlannedBackgroundStage>
  /** Lookup of every enabled stage plan by ID. */
  readonly byId: Readonly<Record<string, PlannedStage>>
  /** Stage IDs that were disabled and transparently skipped/bridged. */
  readonly skippedStageIds: ReadonlyArray<string>
}

const topoWaves = (
  ids: ReadonlyArray<string>,
  effectiveAfter: ReadonlyMap<string, ReadonlyArray<string>>,
  plannedById: Readonly<Record<string, PlannedStage>>
): ReadonlyArray<ReadonlyArray<PlannedStage>> => {
  if (ids.length === 0) return []
  const subset = new Set(ids)
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, Array<string>>()
  for (const id of ids) {
    const internalDeps = (effectiveAfter.get(id) ?? []).filter((dep) => subset.has(dep))
    inDegree.set(id, internalDeps.length)
    for (const dep of internalDeps) {
      const list = dependents.get(dep) ?? []
      list.push(id)
      dependents.set(dep, list)
    }
  }
  const waves: Array<ReadonlyArray<PlannedStage>> = []
  let ready = ids.filter((id) => inDegree.get(id) === 0)
  while (ready.length > 0) {
    waves.push(ready.map((id) => plannedById[id]!))
    const next: Array<string> = []
    for (const id of ready) {
      for (const child of dependents.get(id) ?? []) {
        const rem = (inDegree.get(child) ?? 0) - 1
        inDegree.set(child, rem)
        if (rem === 0) next.push(child)
      }
    }
    // Preserve document order within each wave for deterministic execution & display.
    ready = ids.filter((id) => next.includes(id))
  }
  return waves
}

/**
 * Computes the bridged, topologically sorted execution plan for a valid `WorkflowDoc`:
 * - Transparently skips disabled stages by bridging their `after` dependencies.
 * - Drops handoffs targeting disabled stages.
 * - Partitions enabled stages into `upstreamWaves` (blocking ancestors of `reply`), `reply`,
 *   `downstreamWaves` (remaining blocking stages), and `backgroundStages` (non-blocking stages
 *   tagged with `startsBeforeReply`).
 */
export const planWorkflowStages = (doc: WorkflowDoc): WorkflowStagePlan => {
  const issues = validateWorkflowDoc(doc)
  if (issues.length > 0) {
    throw new Error(`Invalid workflow document: ${issues.map((i) => i.message).join("; ")}`)
  }

  const { enabledStages, skippedStageIds, effectiveAfter } = bridgeDisabledDependencies(doc.stages)
  const enabledById = new Map(enabledStages.map((s) => [s.id, s]))
  const replyStage = enabledStages.find((s) => s.kind === "reply")!

  // Compute effective handoffs (dropping disabled targets cleanly).
  const outboundByStage = new Map<string, Array<PlannedOutboundHandoff>>()
  const inboundByStage = new Map<string, Array<PlannedInboundHandoff>>()
  for (const stage of enabledStages) {
    outboundByStage.set(stage.id, [])
    inboundByStage.set(stage.id, [])
  }
  for (const stage of enabledStages) {
    for (const handoff of stage.handoffs) {
      const target = enabledById.get(handoff.to)
      if (!target) continue
      const allowEmpty = handoff.allowEmpty === true
      outboundByStage.get(stage.id)!.push({
        to: target.id,
        toName: target.name,
        mode: handoff.mode,
        allowEmpty
      })
      inboundByStage.get(target.id)!.push({
        from: stage.id,
        fromName: stage.name,
        mode: handoff.mode,
        allowEmpty
      })
    }
  }

  const byId: Record<string, PlannedStage> = {}
  for (const stage of enabledStages) {
    byId[stage.id] = {
      stage,
      effectiveAfter: effectiveAfter.get(stage.id) ?? [],
      inboundHandoffs: inboundByStage.get(stage.id)!,
      outboundHandoffs: outboundByStage.get(stage.id)!
    }
  }

  // Transitive ancestors on the bridged enabled graph.
  const ancestorsMemo = new Map<string, Set<string>>()
  const ancestorsOf = (id: string): Set<string> => {
    const cached = ancestorsMemo.get(id)
    if (cached) return cached
    const set = new Set<string>()
    for (const dep of effectiveAfter.get(id) ?? []) {
      set.add(dep)
      for (const anc of ancestorsOf(dep)) set.add(anc)
    }
    ancestorsMemo.set(id, set)
    return set
  }

  const replyAncestors = ancestorsOf(replyStage.id)
  const upstreamIds = enabledStages
    .filter((s) => s.blocking && s.id !== replyStage.id && replyAncestors.has(s.id))
    .map((s) => s.id)
  const downstreamIds = enabledStages
    .filter((s) => s.blocking && s.id !== replyStage.id && !replyAncestors.has(s.id))
    .map((s) => s.id)
  const downstreamSet = new Set(downstreamIds)

  const upstreamWaves = topoWaves(upstreamIds, effectiveAfter, byId)
  const downstreamWaves = topoWaves(downstreamIds, effectiveAfter, byId)

  const backgroundIds = enabledStages.filter((s) => !s.blocking).map((s) => s.id)
  const backgroundWaves = topoWaves(backgroundIds, effectiveAfter, byId)
  const backgroundStages: Array<PlannedBackgroundStage> = backgroundWaves.flatMap((wave) =>
    wave.map((planned) => {
      const anc = ancestorsOf(planned.stage.id)
      const dependsOnReplyOrDownstream = anc.has(replyStage.id) || [...anc].some((id) => downstreamSet.has(id))
      return {
        ...planned,
        startsBeforeReply: !dependsOnReplyOrDownstream
      }
    })
  )

  return {
    upstreamWaves,
    reply: byId[replyStage.id]!,
    downstreamWaves,
    backgroundStages,
    byId,
    skippedStageIds
  }
}
