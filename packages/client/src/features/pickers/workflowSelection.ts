import { useAtomRefresh, useAtomValue } from "@effect/atom-react"
import { BUILTIN_PRESETS, DEFAULT_PRESET_REF } from "@dreamspan/shared/builtins/presets.ts"
import { isBuiltinRef } from "@dreamspan/shared/builtins/slots.ts"
import { BUILTIN_WORKFLOWS, DEFAULT_WORKFLOW_REF, getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import {
  validateWorkflowDoc,
  WorkflowDoc,
  type StageTrigger,
  type ToolSlotItem
} from "@dreamspan/shared/docs/workflow.ts"
import type { Doc, LibraryRef, RefId, RevisionId } from "@dreamspan/shared/library.ts"
import { MAX_PICKS, parseModelPick, SAME } from "@dreamspan/shared/subagents.ts"
import type { BuiltinWorkflowInfo } from "@dreamspan/shared/workflowApi.ts"
import {
  effectiveStageTrigger,
  EMPTY_SLOT_BINDINGS,
  formatModelSlotPick,
  manualSkippedBackgroundIds,
  planWorkflowStages,
  resolveWorkflowSlots,
  SLOT_SAME,
  type ModelSlotChoice,
  type ResolvedModelSlot,
  type ResolvedPresetSlot,
  type ResolvedToolSlot
} from "@dreamspan/shared/workflowResolution.ts"
import { Schema } from "effect"
import { AsyncResult, Atom } from "effect/reactivity"
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { showToast } from "../../ui/Toast.tsx"
import { describeCause } from "../../errors.ts"
import { useAction } from "../../actions.tsx"
import { onLibraryChange } from "../../libraryChanges.ts"
import { AppClient } from "../../rpc.ts"
import type { ModelChoice } from "../chat/modelChoices.ts"
import type { ChatSession } from "../chat/session.ts"
import { connectionsAtom } from "../connections/data.ts"
import { libraryListAtom } from "../library/queries.ts"
import {
  SUBAGENT_TRACKING,
  subagentRowTooltip,
  useWorkshopSubagentSlot,
  WORKSHOP_SUBAGENTS_SCOPE_KEY
} from "../workshop/subagentModels.ts"
import { defaultsAtom, noSubscribe, useRefreshOnContext } from "./defaults.ts"
import { useModelSelection, type ModelSelection } from "./modelSelection.ts"
import { duplicatePresetLabel } from "./presetList.ts"
import { BUILTIN, presetsAtom, usePresetSelection, type PresetSelection } from "./presetSelection.ts"

const workflows = libraryListAtom("workflow")
const archivedWorkflows = libraryListAtom("workflow", true)
const builtinWorkflows = AppClient.query("ListBuiltinWorkflows", {}, { timeToLive: "5 minutes" })
export const builtinPresetsAtom = AppClient.query("ListBuiltinPresets", {}, { timeToLive: "5 minutes" })
export const slotBindingsAtom = AppClient.query("GetSlotBindings", {}, { reactivityKeys: ["settings"] })
// Execution uses the saved revision. Drafts in a concurrently open editor must not change the pickers.
const revision = Atom.family((key: string): Atom.Atom<AsyncResult.AsyncResult<Doc | null, unknown>> => {
  if (!key) return Atom.make(AsyncResult.success(null))
  const [refId, revisionId] = JSON.parse(key) as [RefId, RevisionId]
  return AppClient.query("GetRevision", { refId, revisionId }, { timeToLive: "1 minute" })
})
const isWorkflow = Schema.is(WorkflowDoc)
const plain = getBuiltinWorkflow(DEFAULT_WORKFLOW_REF)!.doc
/** The tools that read the story's reference folder: a story without one offers none of them. */
export const referenceTools: ReadonlySet<string> = new Set(["ref_list_files", "ref_search_files", "ref_read_file"])

async function changeLock(session: ChatSession, change: Parameters<ChatSession["changeCast"]>[0]) {
  const result = await session.changeCast(change)
  if (!result.ok) showToast({ title: "Chat selection wasn’t changed", description: result.error.message })
  return result.ok
}

/** Holds a source-card pending chat's chosen workflow and trigger overrides before StartChat creates it. */
export const PendingWorkflowContext = createContext<{
  readonly value: string | null
  readonly set: (ref: string) => void
  readonly stageTriggers: Readonly<Record<string, StageTrigger>>
  readonly setStageTrigger: (stageId: string, trigger: StageTrigger | null) => void
} | null>(null)

export interface BackgroundStageTriggerState {
  readonly id: string
  readonly name: string
  readonly defaultTrigger: StageTrigger
  readonly effectiveTrigger: StageTrigger
  readonly overridden: boolean
  readonly waitsOnManualNames: ReadonlyArray<string>
}

export function useWorkflowSelection(session: ChatSession | null) {
  const action = useAction()
  const pendingWorkflow = useContext(PendingWorkflowContext)
  const defaults = useAtomValue(defaultsAtom)
  const registry = useAtomValue(builtinWorkflows)
  const library = useAtomValue(workflows)
  const hidden = useAtomValue(archivedWorkflows)
  const refreshLive = useAtomRefresh(workflows)
  const refreshHidden = useAtomRefresh(archivedWorkflows)
  useEffect(
    () =>
      onLibraryChange(() => {
        refreshLive()
        refreshHidden()
      }),
    [refreshLive, refreshHidden]
  )
  useRefreshOnContext(session, defaultsAtom)
  useRefreshOnContext(session, workflows)
  useRefreshOnContext(session, archivedWorkflows)
  const subscribe = session?.subscribe ?? noSubscribe
  const cast = useSyncExternalStore(subscribe, () => session?.snapshot().cast ?? null)
  const forkId = useSyncExternalStore(subscribe, () => session?.snapshot().forkId ?? null)
  const kind = useSyncExternalStore(subscribe, () => session?.snapshot().chat?.kind ?? null)
  const loadingChat = session !== null && kind === null
  const workshop = kind === "workshop"
  const account = AsyncResult.isSuccess(defaults) ? defaults.value : null
  const binding = cast?.workflowBinding
  const defaultWorkflow = account?.workflow ?? DEFAULT_WORKFLOW_REF
  // Workflows are per-chat (carrying across forks); new chats inherit `defaultWorkflow` at creation time.
  const value =
    workshop || loadingChat
      ? DEFAULT_WORKFLOW_REF
      : session !== null
        ? (binding?.ref ?? DEFAULT_WORKFLOW_REF)
        : pendingWorkflow !== null
          ? (pendingWorkflow.value ?? defaultWorkflow)
          : defaultWorkflow
  const builtins = AsyncResult.isSuccess(registry) ? registry.value : BUILTIN_WORKFLOWS
  const live = AsyncResult.isSuccess(library) ? library.value : []
  const archived = AsyncResult.isSuccess(hidden) ? hidden.value : []
  const current = live.find((r) => r.id === value) ?? archived.find((r) => r.id === value) ?? null
  const builtin = builtins.find((b) => b.ref === value)
  const saved = useAtomValue(
    revision(current ? JSON.stringify([current.id, binding?.revision ?? current.headRevisionId]) : "")
  )
  const candidate = current && AsyncResult.isSuccess(saved) && isWorkflow(saved.value) ? saved.value : null
  const issues = useMemo(() => (candidate ? validateWorkflowDoc(candidate) : []), [candidate])
  const doc = builtin?.doc ?? (issues.length === 0 ? candidate : null)
  const invalid =
    current && AsyncResult.isSuccess(saved) && !doc
      ? {
          tag: "InvalidDocument",
          message: "This workflow revision cannot run.",
          reason: null,
          problems: candidate ? issues.map((issue) => issue.message) : ["The saved workflow is missing or malformed."]
        }
      : null
  const loaded =
    workshop ||
    !!(
      !loadingChat &&
      account &&
      (!session || cast) &&
      AsyncResult.isSuccess(library) &&
      AsyncResult.isSuccess(hidden) &&
      (!current || AsyncResult.isSuccess(saved))
    )
  const loadError = AsyncResult.isFailure(saved)
    ? describeCause(saved.cause)
    : AsyncResult.isFailure(library)
      ? describeCause(library.cause)
      : AsyncResult.isFailure(hidden)
        ? describeCause(hidden.cause)
        : AsyncResult.isFailure(defaults)
          ? describeCause(defaults.cause)
          : null
  const setDefaultForNewChats = async (ref: string | null) =>
    (
      await action.run(
        (api) =>
          api("ChangeGenerationDefaults", {
            change: { workflow: ref === null || ref === DEFAULT_WORKFLOW_REF ? null : ref }
          }),
        ["settings"]
      )
    ).ok
  const choose = async (ref: string) => {
    if (session) return changeLock(session, { _tag: "Workflow", ref })
    if (pendingWorkflow) {
      pendingWorkflow.set(ref)
      return true
    }
    return setDefaultForNewChats(ref)
  }
  const [creating, setCreating] = useState(false)
  const createNew = async (label?: string) => {
    if (creating) return null
    setCreating(true)
    try {
      const labels = new Set([...live, ...archived].map((r) => r.label))
      let next = "New workflow"
      for (let n = 2; labels.has(next); n++) next = `New workflow ${n}`
      const created = await action.run((api) => api("CreateWorkflow", { label: label ?? next }), ["library"])
      return created.ok && (await choose(created.value.id)) ? created.value : null
    } finally {
      setCreating(false)
    }
  }
  const duplicateBuiltin = async (id = value, select = true) => {
    const created = await action.run(
      (api) => api("DuplicateBuiltinWorkflow", { id, copyCustomBindings: true }),
      ["library", "settings"]
    )
    return created.ok && (!select || (await choose(created.value.id))) ? created.value : null
  }
  const defaultWorkflowLabel =
    builtins.find((b) => b.ref === defaultWorkflow)?.label ??
    live.find((r) => r.id === defaultWorkflow)?.label ??
    archived.find((r) => r.id === defaultWorkflow)?.label ??
    "Plain chat"
  const stageTriggers = useMemo<Readonly<Record<string, StageTrigger>>>(
    () =>
      workshop || loadingChat
        ? {}
        : session !== null
          ? (cast?.stageTriggers ?? {})
          : pendingWorkflow !== null
            ? pendingWorkflow.stageTriggers
            : {},
    [workshop, loadingChat, session, cast?.stageTriggers, pendingWorkflow]
  )
  const backgroundStages = useMemo<ReadonlyArray<BackgroundStageTriggerState>>(() => {
    if (workshop || !doc) return []
    try {
      const plan = planWorkflowStages(doc)
      if (plan.backgroundStages.length === 0) return []
      const skipped = manualSkippedBackgroundIds(plan, stageTriggers)
      const nameById = new Map(plan.backgroundStages.map((bg) => [bg.stage.id, bg.stage.name]))
      return plan.backgroundStages.map((bg) => {
        const eff = effectiveStageTrigger(bg.stage, stageTriggers)
        const waitsOnManualNames =
          eff === "auto" && skipped.has(bg.stage.id)
            ? bg.effectiveAfter.filter((dep) => skipped.has(dep)).map((dep) => nameById.get(dep) ?? dep)
            : []
        return {
          id: bg.stage.id,
          name: bg.stage.name,
          defaultTrigger: bg.stage.trigger ?? "auto",
          effectiveTrigger: eff,
          overridden: stageTriggers[bg.stage.id] !== undefined,
          waitsOnManualNames
        }
      })
    } catch {
      return []
    }
  }, [workshop, doc, stageTriggers])
  const canOverrideStageTriggers = !workshop && (session !== null || pendingWorkflow !== null)
  const setStageTrigger = async (stageId: string, trigger: StageTrigger) => {
    const stageDefault = doc?.stages.find((s) => s.id === stageId)?.trigger ?? "auto"
    const stored: StageTrigger | null = trigger === stageDefault ? null : trigger
    if (session) return changeLock(session, { _tag: "StageTrigger", stageId, trigger: stored })
    if (pendingWorkflow) {
      pendingWorkflow.setStageTrigger(stageId, stored)
      return true
    }
    return false
  }
  return {
    value,
    ref: value,
    forkId,
    scope: `${value}:${forkId ?? ""}`,
    doc,
    loaded,
    loading: !loaded && !loadError,
    builtin,
    current,
    builtins,
    live,
    archived,
    account,
    cast,
    workshop,
    defaultWorkflow,
    defaultWorkflowLabel,
    setDefaultForNewChats,
    stageTriggers,
    backgroundStages,
    canOverrideStageTriggers,
    setStageTrigger,
    lock: undefined,
    label: loaded || loadError ? (builtin?.label ?? current?.label ?? "Workflow unavailable") : null,
    choose,
    createNew,
    duplicateBuiltin,
    setArchived: async (ref: LibraryRef, next: boolean) => {
      const result = await action.run((api) => api("SetRefArchived", { refId: ref.id, archived: next }), ["library"])
      return result.ok ? result.value : null
    },
    refresh: () => {
      refreshLive()
      refreshHidden()
    },
    error:
      action.error ?? invalid ?? loadError ?? (AsyncResult.isFailure(registry) ? describeCause(registry.cause) : null),
    pending: creating || action.pending
  }
}
export type WorkflowSelection = ReturnType<typeof useWorkflowSelection>

export interface EditedWorkflowSelection {
  readonly usage: "edit"
  readonly lock?: undefined
  readonly loaded: boolean
  readonly value: string
  readonly builtin: BuiltinWorkflowInfo | undefined
  readonly current: LibraryRef | null
  readonly builtins: ReadonlyArray<BuiltinWorkflowInfo>
  readonly live: ReadonlyArray<LibraryRef>
  readonly archived: ReadonlyArray<LibraryRef>
  readonly label: string
  readonly choose: (value: string) => Promise<boolean>
  readonly setArchived: (ref: LibraryRef, archived: boolean) => Promise<LibraryRef | null>
  readonly refresh: () => void
  readonly error: ReturnType<typeof useAction>["error"]
  readonly pending: boolean
}

/**
 * The workflow an editor views or edits, as its header's switcher (switching documents in the
 * editor without changing the chat's or account's active workflow).
 */
export function useEditedWorkflowSelection(
  refId: string,
  label: string,
  open: (refId: string) => void
): EditedWorkflowSelection {
  const action = useAction()
  const registry = useAtomValue(builtinWorkflows)
  const library = useAtomValue(workflows)
  const hidden = useAtomValue(archivedWorkflows)
  const refreshLive = useAtomRefresh(workflows)
  const refreshHidden = useAtomRefresh(archivedWorkflows)
  useEffect(
    () =>
      onLibraryChange(() => {
        refreshLive()
        refreshHidden()
      }),
    [refreshLive, refreshHidden]
  )
  const builtins = AsyncResult.isSuccess(registry) ? registry.value : BUILTIN_WORKFLOWS
  const live = AsyncResult.isSuccess(library) ? library.value : []
  const archived = AsyncResult.isSuccess(hidden) ? hidden.value : []
  const current = live.find((ref) => ref.id === refId) ?? archived.find((ref) => ref.id === refId) ?? null
  const builtin = builtins.find((item) => item.ref === refId)
  const loadError = AsyncResult.isFailure(library)
    ? describeCause(library.cause)
    : AsyncResult.isFailure(hidden)
      ? describeCause(hidden.cause)
      : AsyncResult.isFailure(registry)
        ? describeCause(registry.cause)
        : null
  return {
    usage: "edit",
    loaded: AsyncResult.isSuccess(library) && AsyncResult.isSuccess(hidden),
    value: refId,
    builtin,
    current,
    builtins,
    live,
    archived,
    label: builtin?.label ?? current?.label ?? label,
    choose: (value) => {
      if (value !== refId) open(value)
      return Promise.resolve(true)
    },
    setArchived: async (ref, next) => {
      const result = await action.run((api) => api("SetRefArchived", { refId: ref.id, archived: next }), ["library"])
      return result.ok ? result.value : null
    },
    refresh: () => {
      refreshLive()
      refreshHidden()
    },
    error: action.error ?? loadError,
    pending: action.pending
  }
}

export function useActiveWorkflowSlots(session: ChatSession | null) {
  const workflow = useWorkflowSelection(session)
  const { account, cast, doc, current, value, workshop } = workflow
  const action = useAction()
  const bindings = useAtomValue(slotBindingsAtom)
  const connections = useAtomValue(connectionsAtom)
  useRefreshOnContext(session, slotBindingsAtom)
  const connection = (cast?.model ?? account?.model)?.connection
  const presetsResult = useAtomValue(presetsAtom)
  const activeConnection = AsyncResult.isSuccess(connections)
    ? connections.value.find((c) => c.id === connection)
    : null
  const overrideId = activeConnection?.presetOverrideRefId
  const override =
    !workshop && overrideId && AsyncResult.isSuccess(presetsResult)
      ? (presetsResult.value.live.find((p) => p.id === overrideId) ??
        presetsResult.value.archived.find((p) => p.id === overrideId))
      : null
  const resolved = resolveWorkflowSlots({
    workflowKey: current?.entityId ?? value,
    doc: doc ?? plain,
    accountBindings: AsyncResult.isSuccess(bindings) ? bindings.value : EMPTY_SLOT_BINDINGS,
    chatSlotBindings: {
      models: cast?.slotModelBindings ?? {},
      presets: cast?.slotPresetBindings ?? {},
      tools: cast?.slotToolBindings ?? {}
    },
    chatMainModel: cast?.model,
    accountMainModel: account?.model,
    chatMainPreset: cast?.presetLocked ? { locked: true, ref: cast.preset } : null,
    accountMainPresetRef: account?.preset,
    connectionMainPresetRef: override?.id
  })
  const ready = AsyncResult.isSuccess(bindings) && workflow.loaded && doc !== null
  const slots = (doc ?? plain).slots
  const models = slots.models.map((s) => resolved.models[s.id]!)
  const presets = slots.presets.map((s) => resolved.presets[s.id]!)
  const tools = slots.tools.map((s) => resolved.tools[s.id]!)
  function toolSelection({ locked, scopeKey, items }: ResolvedToolSlot) {
    return {
      lock: session
        ? {
            locked,
            disabled: !ready,
            change: (on: boolean) => void changeLock(session, { _tag: "SlotTool", scopeKey, items: on ? items : null })
          }
        : undefined,
      choose: async (next: readonly ToolSlotItem[]) => {
        if (session && locked) {
          // A queued blur must never write the previous branch's tools into the newly opened branch.
          if (workflow.forkId !== session.snapshot().forkId)
            return {
              ok: false as const,
              error: { message: "The active branch changed before the tools could be saved." }
            }
          return session.changeCast({ _tag: "SlotTool", scopeKey, items: next })
        }
        return action.run((api) => api("SetSlotToolBinding", { scopeKey, items: next }), ["settings"])
      }
    }
  }

  const usesReferences =
    doc?.stages.some(
      (s) =>
        s.enabled &&
        (s.builtinTools.some((t) => referenceTools.has(t)) ||
          s.toolSlots.some((id) =>
            resolved.tools[id]?.items.some((t) => t.kind === "builtin" && referenceTools.has(t.toolId))
          ))
    ) ?? false
  return {
    workflow,
    override: override ? activeConnection?.name : undefined,
    resolved,
    models,
    presets,
    tools,
    toolSelection,
    usesReferences,
    ready,
    action,
    session,
    error: action.error ?? (AsyncResult.isFailure(bindings) ? describeCause(bindings.cause) : workflow.error)
  }
}

export interface ActiveModelSlot extends ResolvedModelSlot {
  /** True when a slot has no model picked and requires attention (e.g. workshop subagents empty). */
  readonly needsSetup?: boolean
  /** Accessible label for the warning indicator when `needsSetup` is true. */
  readonly warningLabel?: string
}

const SUBAGENT_LOCK_HINT = "This chat keeps these subagent models when you change them elsewhere."

export function useModelSlots(session: ChatSession | null) {
  const { models, presets, tools, ready, action, error, workflow, resolved } = useActiveWorkflowSlots(session)
  const workshopSubagents = useWorkshopSubagentSlot(session, workflow.workshop)
  const slots: ReadonlyArray<ActiveModelSlot> = useMemo(() => {
    if (!workflow.workshop || !workshopSubagents.allowed) return models
    const mainChoice = resolved.models.main?.models[0] ?? null
    const concrete: Array<ModelSlotChoice> = []
    const seen = new Set<string>()
    for (const pick of workshopSubagents.picks) {
      const parsed = pick === SAME ? mainChoice : parseModelPick(pick)
      const choice: ModelSlotChoice | null = parsed
        ? {
            connection: parsed.connection as ModelSlotChoice["connection"],
            model: parsed.model as ModelSlotChoice["model"]
          }
        : null
      if (!choice) continue
      const key = formatModelSlotPick(choice)
      if (seen.has(key)) continue
      seen.add(key)
      concrete.push(choice)
    }
    const subagentsSlot: ActiveModelSlot = {
      slot: {
        id: "subagents",
        scope: "builtin",
        label: "Subagents",
        cardinality: "multi",
        description: "The assistant picks one of these for each subagent it starts."
      },
      scopeKey: WORKSHOP_SUBAGENTS_SCOPE_KEY,
      models: concrete,
      rawPicks: workshopSubagents.picks,
      source: workshopSubagents.locked ? "chat" : "account",
      locked: workshopSubagents.locked,
      isFollowingMain: workshopSubagents.picks.length === 1 && workshopSubagents.picks[0] === SAME,
      needsSetup: workshopSubagents.picks.length === 0,
      warningLabel: "No models picked"
    }
    return [...models, subagentsSlot]
  }, [
    workflow.workshop,
    workshopSubagents.allowed,
    workshopSubagents.picks,
    workshopSubagents.locked,
    models,
    resolved.models.main
  ])
  const main = useModelSelection(
    session,
    slots.flatMap((m) => m.rawPicks.filter((p) => p.includes(" ")))
  )
  function selection({ slot, scopeKey, locked, rawPicks }: ActiveModelSlot): ModelSelection {
    if (slot.id === "main") {
      return {
        ...main,
        models: main.models.filter((m) => !m.hidden || m.value === main.value)
      }
    }
    if (scopeKey === WORKSHOP_SUBAGENTS_SCOPE_KEY) {
      const picks = workshopSubagents.picks
      const picked = new Set(picks)
      const known = new Set(main.models.map((c) => c.value))
      const missing = picks
        .filter((p) => p.includes(" ") && !known.has(p))
        .map((value): ModelChoice => ({ value, label: "Model not found", description: "Its connection is gone" }))
      const catalog = main.models.filter((c) => c.value.includes(" ") && (!c.hidden || picked.has(c.value)))
      const allChoices = [...SUBAGENT_TRACKING, ...missing, ...catalog]
      return {
        loaded: main.loaded && !workshopSubagents.loading,
        value: picks[0] ?? null,
        current: allChoices.find((c) => picked.has(c.value)),
        models: allChoices,
        selectedValues: picked,
        used: main.used,
        ...(workshopSubagents.lock ? { lock: workshopSubagents.lock } : {}),
        lockHint: SUBAGENT_LOCK_HINT,
        rowTooltip: subagentRowTooltip,
        rowDataAttr: "subagent-add",
        dataAttr: "subagent-model-picker",
        ...(picks.length === 0 ? { notice: "No model is picked, so the assistant can't start any subagents." } : {}),
        choose: async (pick) => {
          const on = !picked.has(pick)
          if (on && picks.length >= MAX_PICKS) return false
          return workshopSubagents.choose(
            on ? [...picks.filter((p) => p !== pick), pick] : picks.filter((p) => p !== pick)
          )
        },
        refresh: main.refresh,
        error: workshopSubagents.error
      }
    }
    const multi = slot.cardinality === "multi"
    const visibleModels = main.models.filter((m) => !m.hidden || rawPicks.includes(m.value))
    const missing = multi
      ? rawPicks
          .filter((pick) => pick !== SLOT_SAME && !visibleModels.some((m) => m.value === pick))
          .map((value) => ({
            value,
            label: "Model not found",
            description: "Uncheck to remove this unavailable model."
          }))
      : []
    const choices = [
      { value: SLOT_SAME, label: "Same as Main", description: main.current?.label ?? "Follow the main model" },
      ...visibleModels
    ]
    return {
      ...main,
      models: [...choices, ...missing],
      value: rawPicks[0] ?? null,
      current: choices.find((m) => rawPicks.includes(m.value)),
      ...(multi
        ? {
            selectedValues: new Set(rawPicks),
            lockHint: SUBAGENT_LOCK_HINT,
            rowTooltip: subagentRowTooltip,
            rowDataAttr: "subagent-add" as const,
            dataAttr: "subagent-model-picker" as const
          }
        : {}),
      ...(session
        ? {
            lock: {
              locked,
              disabled: !ready,
              change: (on: boolean) =>
                void changeLock(session, { _tag: "SlotModel", scopeKey, picks: on ? rawPicks : null })
            }
          }
        : {}),
      waitForChoice: true,
      error,
      choose: async (next) => {
        const picks = multi
          ? rawPicks.includes(next)
            ? rawPicks.filter((p) => p !== next)
            : [...rawPicks, next]
          : [next]
        if (!ready || picks.length > MAX_PICKS) return false
        if (!picks.length) picks.push(SLOT_SAME)
        if (locked && session) return changeLock(session, { _tag: "SlotModel", scopeKey, picks })
        return (await action.run((api) => api("SetSlotModelBinding", { scopeKey, picks }), ["settings"])).ok
      }
    }
  }
  return {
    slots,
    main,
    selection,
    workflow,
    presets,
    tools,
    ready: ready && !workshopSubagents.loading,
    loading: workflow.loading || workshopSubagents.loading
  }
}

export function usePresetCatalog(session: ChatSession | null) {
  const main = usePresetSelection(session)
  const registry = useAtomValue(builtinPresetsAtom)
  const builtins = AsyncResult.isSuccess(registry) ? registry.value : BUILTIN_PRESETS
  const find = (id: string) => main.live.find((r) => r.id === id) ?? main.archived.find((r) => r.id === id) ?? null
  const labelFor = (ref: string) =>
    builtins.find((b) => b.ref === ref)?.label ?? find(ref)?.label ?? "Preset unavailable"
  return { main, registry, builtins, find, labelFor }
}

export function usePresetSlots(session: ChatSession | null) {
  const { presets, ready, action, workflow, error, override } = useActiveWorkflowSlots(session)
  const { main, registry, builtins, find, labelFor } = usePresetCatalog(session)
  function selection({ slot, scopeKey, locked, rawRef, preset }: ResolvedPresetSlot): PresetSelection {
    const failure = error ?? main.error ?? (AsyncResult.isFailure(registry) ? describeCause(registry.cause) : null)
    if (workflow.workshop) return { ...main, error: failure }
    const primary = slot.id === "main"
    const overridden = primary && !locked && override !== undefined
    const overrideNotice = overridden
      ? `${override} overrides the account preset with “${labelFor(rawRef)}”. ` +
        (session
          ? "Choosing another preset locks it for this chat."
          : "A new choice changes the account default. This connection will keep its override.")
      : undefined
    return {
      ...main,
      builtins,
      secondary: !primary,
      ...(overrideNotice ? { overrideNotice } : {}),
      value: rawRef,
      current: find(rawRef),
      label: main.loaded ? (rawRef === SLOT_SAME ? "Same as Main" : labelFor(preset.ref)) : null,
      ...(session
        ? {
            lock: {
              locked,
              disabled: !main.loaded || (!primary && !ready),
              change: (on: boolean) => {
                if (primary)
                  void changeLock(
                    session,
                    on
                      ? { _tag: "Preset", ref: rawRef === DEFAULT_PRESET_REF ? null : (rawRef as RefId) }
                      : { _tag: "DefaultPreset" }
                  )
                else void changeLock(session, { _tag: "SlotPreset", scopeKey, ref: on ? rawRef : null })
              }
            }
          }
        : {}),
      error: failure,
      choose: async (ref) => {
        if (overridden && session)
          return changeLock(session, { _tag: "Preset", ref: ref === DEFAULT_PRESET_REF ? null : (ref as RefId) })
        if (primary) return main.choose(ref === DEFAULT_PRESET_REF ? BUILTIN : ref)
        if (!ready) return false
        if (locked && session) return changeLock(session, { _tag: "SlotPreset", scopeKey, ref })
        return (await action.run((api) => api("SetSlotPresetBinding", { scopeKey, binding: { ref } }), ["settings"])).ok
      }
    }
  }
  async function duplicate(slot: ResolvedPresetSlot) {
    const ref = slot.preset.ref
    const label = duplicatePresetLabel(labelFor(ref), slot.slot.label, [...main.live, ...main.archived])
    const result = isBuiltinRef(ref)
      ? await action.run((api) => api("DuplicateBuiltinPreset", { id: ref, label }), ["library"])
      : await action.run(
          (api) => api("ForkVariant", { refId: ref as RefId, label, subtitle: "Copy", moveDrafts: false }),
          ["library"]
        )
    if (result.ok) await selection(slot).choose(result.value.id)
  }
  return { slots: presets, workflow, selection, builtins, labelFor, duplicate, pending: action.pending }
}

export function useActiveSlot<T extends ResolvedModelSlot | ResolvedPresetSlot | ResolvedToolSlot>(
  slots: readonly T[],
  scope: string
) {
  const [picked, setPicked] = useState<{ scope: string; key: string } | null>(null)
  if (picked && picked.scope !== scope) setPicked(null)
  const key = picked?.scope === scope ? picked.key : null
  const active = slots.find((s) => s.scopeKey === key) ?? slots.find((s) => s.slot.id === "main") ?? slots[0]!
  return { slots, active, onChange: (key: string) => setPicked({ scope, key }) }
}
