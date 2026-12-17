// The subagent & split-model Prep model chips (spec/SUBAGENTS.md §5.1a; spec/AGENTIC-RP.md):
// beside the model chip, reusing the main `ModelPicker` (search, connection filter, sort, pinned
// models with drag-to-reorder, recents, pricing, context windows, Refresh, Manage connections…).
import {
  parsePostSyncModelPick,
  parsePrepModelPick,
  parseSidecarModelPick,
  resolveAgentSettings,
  SPLIT_WORKFLOW_OPTIONS
} from "@dreamspan/shared/agentDefaults.ts"
import type { SplitWorkflowMode } from "@dreamspan/shared/docs/preset.ts"
import type { PostSyncModelDefault } from "@dreamspan/shared/generation.ts"
import type { SidecarTiming } from "@dreamspan/shared/state.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { useAtomValue } from "@effect/atom-react"
import { useNavigate } from "@tanstack/react-router"
import { AsyncResult } from "effect/reactivity"
import { useMemo, useState, useSyncExternalStore } from "react"
import { MAX_PICKS, SAME, SUMMARY, type SubagentSettings } from "@dreamspan/shared/subagents.ts"
import { useAction } from "../../actions.tsx"
import { AppClient } from "../../rpc.ts"
import { Icon } from "../../ui/Icon.tsx"
import { Select, type SelectItem } from "../../ui/Select.tsx"
import { useViewPrefs } from "../../ui/viewPrefs.ts"
import { type ModelChoice, useModelChoiceList } from "../chat/modelChoices.ts"
import { ChipText, chipClass, LoadingChip, PopoverRow } from "../chat/nextReplyStrip.tsx"
import type { ChatSession } from "../chat/session.ts"
import { useReplyTools } from "../chat/agent/replyTools.ts"
import { defaultsAtom, useRefreshOnContext } from "../pickers/defaults.ts"
import { ModelPicker } from "../pickers/ModelPicker.tsx"
import { type ModelSelection, useModelUse } from "../pickers/modelSelection.ts"
import { type PickerBodyProps, PickerPopover } from "../pickers/PickerParts.tsx"
import { capabilitiesAtom, type WorkshopCapability } from "./capabilities.ts"

/** The capability that allows subagents (agent/capabilities.ts on the server). */
const SUBAGENTS = "subagents"

/** What a change to the account's subagent settings invalidates. */
export const SUBAGENT_SETTINGS_KEY = "subagent-settings"

export const subagentSettingsAtom = AppClient.query(
  "GetSubagentSettings",
  {},
  {
    reactivityKeys: ["settings", SUBAGENT_SETTINGS_KEY]
  }
)

interface SubagentPicksSelection {
  readonly loaded: boolean
  /** The picks in force here: the chat's own while it's locked, else the account's. */
  readonly picks: ReadonlyArray<string>
  readonly settings: SubagentSettings | undefined
  readonly lock?: { readonly locked: boolean; readonly change: (locked: boolean) => void }
  readonly choose: (picks: ReadonlyArray<string>) => Promise<boolean>
  readonly error: ReturnType<typeof useAction>["error"]
}

const noSubscribe = () => () => {}
const noSnapshot = () => null

/** The chip's picks, read and written as the model chip's model is (`useModelSelection`). */
function useSubagentPicks(session: ChatSession | null): SubagentPicksSelection {
  const action = useAction()
  const result = useAtomValue(subagentSettingsAtom)
  const settings = AsyncResult.isSuccess(result) ? result.value : undefined
  const view = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.snapshot ?? noSnapshot)
  const own = view?.cast?.subagentModels
  const locked = own !== undefined
  const picks = own ?? settings?.models.picks ?? []
  return {
    loaded: settings !== undefined && (!session || view?.cast != null),
    picks,
    settings,
    ...(session
      ? {
          lock: {
            locked,
            change: (on: boolean) => void session.changeCast({ _tag: "SubagentModels", picks: on ? [...picks] : null })
          }
        }
      : {}),
    choose: async (next) => {
      if (locked && session) return (await session.changeCast({ _tag: "SubagentModels", picks: [...next] })).ok
      return (
        await action.run(
          (client) => client("ChangeSubagentSettings", { picks: [...next] }),
          ["settings", SUBAGENT_SETTINGS_KEY]
        )
      ).ok
    },
    error: action.error
  }
}

const SAME_LABEL = "Same as this chat's model"
const SUMMARY_LABEL = "This chat's summary model"

/** A pick's name: the two that track the chat, or the model as its lists name it. */
export const pickLabel = (pick: string, choices: ReadonlyArray<ModelChoice>) =>
  pick === SAME
    ? SAME_LABEL
    : pick === SUMMARY
      ? SUMMARY_LABEL
      : (choices.find((c) => c.value === pick)?.label ?? "Model not found")

/** The short name on the chip: "Same model", "Summary model", or the model's name without its connection. */
const shortLabel = (pick: string, choices: ReadonlyArray<ModelChoice>) => {
  if (pick === SAME) return "Same model"
  if (pick === SUMMARY) return "Summary model"
  const label = choices.find((c) => c.value === pick)?.label
  return label ? label.slice(label.indexOf(" · ") + 3) : "Model not found"
}

/** Where subagents may then send what they read (§5.2), said where a model is picked. */
const consent = (choice: ModelChoice | undefined) =>
  `Subagents in your chats may send what they read (your cards, chats or files) to ${choice?.connectionName ?? "this model's connection"}.`

const SUBAGENT_TRACKING: ReadonlyArray<ModelChoice> = [
  { value: SAME, label: SAME_LABEL, description: "Subagents may use the model this chat's replies use." },
  { value: SUMMARY, label: SUMMARY_LABEL, description: "Only where summaries are on" }
]

const PREP_TRACKING: ReadonlyArray<ModelChoice> = [
  { value: SAME, label: "Same as reply model", description: "Run Prep on the same model as Write" },
  { value: SUMMARY, label: SUMMARY_LABEL, description: "Uses this chat's summary model when set" }
]

const postSyncTracking = (hasPrep: boolean, current: string): ReadonlyArray<ModelChoice> => [
  { value: "off", label: "Off", description: "No post-reply state sync pass" },
  ...(hasPrep || current === "prep"
    ? [{ value: "prep", label: "Same as prep model", description: "Runs post-sync on the Prep model" }]
    : []),
  { value: "write", label: "Same as reply model", description: "Runs post-sync on the reply model" },
  { value: SUMMARY, label: SUMMARY_LABEL, description: "Uses this chat's summary model when set" }
]

const sidecarTracking = (hasPrep: boolean, current: string): ReadonlyArray<ModelChoice> => [
  { value: "off", label: "Off", description: "No parallel sidecar pass" },
  ...(hasPrep || current === "prep"
    ? [{ value: "prep", label: "Same as prep model", description: "Runs sidecar on the Prep model (shares KV cache)" }]
    : []),
  { value: "write", label: "Same as reply model", description: "Runs sidecar on the reply model (shares KV cache)" },
  { value: SUMMARY, label: SUMMARY_LABEL, description: "Uses this chat's summary model when set" }
]

const SIDECAR_TIMING_ITEMS: ReadonlyArray<SelectItem<SidecarTiming>> = [
  { value: "after_write", label: "After write (non-blocking)" },
  { value: "during_write", label: "During write (parallel after Prep)" }
]

const postSyncShortLabel = (pick: string, choices: ReadonlyArray<ModelChoice>): string => {
  if (pick === "off") return "Off"
  if (pick === "prep") return "Prep model"
  if (pick === "write") return "Reply model"
  if (pick === SUMMARY) return "Summary model"
  const label = choices.find((c) => c.value === pick)?.label
  return label ? label.slice(label.indexOf(" · ") + 3) : "Model not found"
}

const WORKFLOW_ITEMS: ReadonlyArray<SelectItem<SplitWorkflowMode>> = SPLIT_WORKFLOW_OPTIONS.map((opt) => ({
  value: opt.value,
  label: opt.label
}))

const workflowShortName = (mode: SplitWorkflowMode): string => {
  switch (mode) {
    case "single":
      return "Single model"
    case "agent_writer":
      return "Agent → Write"
    case "research_writer":
      return "Research → Write"
    case "research_agent":
      return "Research → Agent"
  }
}

function SubagentModelPicker({
  selection,
  choices,
  used,
  refresh,
  body
}: {
  selection: SubagentPicksSelection
  choices: ReadonlyArray<ModelChoice>
  used: ReadonlyMap<string, number>
  refresh: () => void
  body: PickerBodyProps
}) {
  const { picks } = selection
  const picked = useMemo(() => new Set(picks), [picks])
  const models = useMemo<ReadonlyArray<ModelChoice>>(() => {
    const known = new Set(choices.map((c) => c.value))
    const missing = picks
      .filter((p) => p.includes(" ") && !known.has(p))
      .map((value): ModelChoice => ({ value, label: "Model not found", description: "Its connection is gone" }))
    return [
      ...SUBAGENT_TRACKING,
      ...missing,
      ...choices.filter((c) => c.value.includes(" ") && (!c.hidden || picked.has(c.value)))
    ]
  }, [choices, picks, picked])

  const pickerSelection: ModelSelection = {
    loaded: selection.loaded,
    value: picks[0] ?? null,
    current: undefined,
    models,
    used,
    ...(selection.lock
      ? { lock: { locked: selection.lock.locked, disabled: false, change: selection.lock.change } }
      : {}),
    choose: async (pick) => {
      const on = !picked.has(pick)
      if (on && picks.length >= MAX_PICKS) return false
      return selection.choose(on ? [...picks.filter((p) => p !== pick), pick] : picks.filter((p) => p !== pick))
    },
    refresh,
    error: selection.error
  }

  return (
    <ModelPicker
      {...body}
      selection={pickerSelection}
      dataAttr="subagent-model-picker"
      lockHint="This chat keeps these subagent models when you change them elsewhere."
      header={
        <p className="shrink-0 text-xs text-muted">The assistant picks one of these for each subagent it starts.</p>
      }
      selectedValues={picked}
      maxSelected={MAX_PICKS}
      rowDataAttr="subagent-add"
      rowTooltip={(choice, checked, disabled) => {
        if (disabled) return `At most ${MAX_PICKS} models.`
        if (choice.value === SAME) return "Subagents may use the model this chat's replies use."
        if (choice.value === SUMMARY)
          return "Subagents may use the model this chat's summaries use, where it isn't the chat's own. Only in chats with summaries on, which already send to it."
        return checked
          ? `Subagents may use it. Untick to stop. ${consent(choice)}`
          : `Lets subagents use it. ${consent(choice)}`
      }}
    />
  )
}

/**
 * The chip: "Subagents: Same model", "+2" for more. `session` null in a chat not made yet: the
 * account's picks, which a new chat follows.
 */
function SubagentModelsChip({ session }: { session: ChatSession | null }) {
  useViewPrefs()
  const selection = useSubagentPicks(session)
  const { used, refresh } = useModelUse(session)
  const navigate = useNavigate()
  const [opening, setOpening] = useState(0)
  const { choices, loaded } = useModelChoiceList(
    true,
    selection.picks.filter((p) => p.includes(" "))
  )
  if (!selection.loaded || !loaded) return <LoadingChip label="Subagent models" />
  const names = selection.picks.map((pick) => shortLabel(pick, choices))
  const text = names.length === 0 ? "None" : names.length === 1 ? names[0]! : `${names[0]} +${names.length - 1}`
  const full = names.length === 0 ? "none" : selection.picks.map((pick) => pickLabel(pick, choices)).join(", ")
  return (
    <PickerPopover
      title="Subagent models"
      triggerLabel={`Subagent models: ${full}. Change them`}
      hint={
        names.length === 0
          ? "No model is picked for subagents, so the assistant can't start any."
          : `Models the assistant's subagents may use: ${full}`
      }
      triggerClassName={chipClass(names.length === 0 ? "warning" : "neutral")}
      onOpen={() => {
        setOpening((n) => n + 1)
        refresh()
      }}
      trigger={
        <>
          {selection.lock?.locked && (
            <span role="img" aria-label="Subagent models locked for this chat">
              <Icon name="lock" size={12} />
            </span>
          )}
          <Icon name="tool" size={12} className="text-muted" />
          <ChipText>Subagents: {text}</ChipText>
        </>
      }
      footer={(close) => (
        <PopoverRow
          onClick={() => {
            close()
            void navigate({ to: "/settings/assistant-tools" })
          }}
        >
          Subagent settings…
        </PopoverRow>
      )}
    >
      {(body) => (
        <SubagentModelPicker
          key={opening}
          selection={selection}
          choices={choices}
          used={used}
          refresh={refresh}
          body={body}
        />
      )}
    </PickerPopover>
  )
}

/** Whether subagents are allowed here: the `subagents` capability isn't Off (spec/SUBAGENTS.md §5.4). */
const subagentsAllowed = (capabilities: ReadonlyArray<WorkshopCapability>) =>
  capabilities.some((c) => c.id === SUBAGENTS && c.mode !== "off")

/** The saved workshop's chip, shown while its `subagents` capability isn't Off. */
export function SavedSubagentModelsChip({ session }: { session: ChatSession }) {
  const result = useAtomValue(capabilitiesAtom(session.chatId))
  if (!AsyncResult.isSuccess(result)) return <LoadingChip label="Subagent models" />
  return subagentsAllowed(result.value) ? <SubagentModelsChip session={session} /> : null
}

interface PrepModelSelection {
  readonly loaded: boolean
  readonly splitMode: SplitWorkflowMode
  readonly splitModeSource: "chat" | "preset" | "account" | "default"
  readonly pick: string
  readonly source: "chat" | "preset" | "account" | "default"
  readonly postSyncModel: string
  readonly postSync: boolean
  readonly postSyncSource: "chat" | "preset" | "account" | "default"
  readonly sidecarModel: string
  readonly sidecar: boolean
  readonly sidecarSource: "chat" | "preset" | "account" | "default"
  readonly sidecarTiming: SidecarTiming
  readonly lock: { readonly locked: boolean; readonly change: (locked: boolean) => void }
  readonly setSplitMode: (mode: SplitWorkflowMode) => Promise<boolean>
  readonly choose: (pick: string) => Promise<boolean>
  readonly setPostSyncModel: (pick: string) => Promise<boolean>
  readonly setSidecarModel: (pick: string) => Promise<boolean>
  readonly setSidecarTiming: (timing: SidecarTiming) => Promise<boolean>
  readonly error: ReturnType<typeof useAction>["error"]
}

const toAccountPostSyncModel = (pick: string): PostSyncModelDefault => {
  const parsed = parsePostSyncModelPick(pick)
  if (parsed.kind === "off" || parsed.kind === "prep" || parsed.kind === "write" || parsed.kind === "summary")
    return parsed.kind
  return { connection: parsed.connection as ConnectionId, model: parsed.model as ModelId }
}

const toAccountSidecarModel = (pick: string): PostSyncModelDefault => {
  const parsed = parseSidecarModelPick(pick)
  if (parsed.kind === "off" || parsed.kind === "prep" || parsed.kind === "write" || parsed.kind === "summary")
    return parsed.kind
  return { connection: parsed.connection as ConnectionId, model: parsed.model as ModelId }
}

/** Account default + preset default + per-chat Lock for the Turn workflow, Prep, Post-sync, and Sidecar models. */
function usePrepModelSelection(session: ChatSession): PrepModelSelection {
  const action = useAction()
  const defaultsResult = useAtomValue(defaultsAtom)
  useRefreshOnContext(session, defaultsAtom)
  const defaults = AsyncResult.isSuccess(defaultsResult) ? defaultsResult.value : undefined
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  const resolved = resolveAgentSettings(cast, cast?.presetAgentDefaults, defaults)
  const locked =
    cast?.splitMode !== undefined ||
    cast?.prepModel !== undefined ||
    cast?.postSyncModel !== undefined ||
    cast?.postSync !== undefined ||
    cast?.sidecarModel !== undefined ||
    cast?.sidecarTiming !== undefined
  return {
    loaded: defaults !== undefined && cast != null,
    splitMode: resolved.splitMode,
    splitModeSource: resolved.splitModeSource,
    pick: resolved.prepModel,
    source: resolved.prepModelSource,
    postSyncModel: resolved.postSyncModel,
    postSync: resolved.postSync,
    postSyncSource: resolved.postSyncSource,
    sidecarModel: resolved.sidecarModel,
    sidecar: resolved.sidecar,
    sidecarSource: resolved.sidecarSource,
    sidecarTiming: resolved.sidecarTiming,
    lock: {
      locked,
      change: (on: boolean) => {
        void (async () => {
          if (on) {
            await session.changeCast({ _tag: "SplitMode", mode: resolved.splitMode })
            await session.changeCast({ _tag: "PrepModel", pick: resolved.prepModel })
            await session.changeCast({ _tag: "PostSyncModel", pick: resolved.postSyncModel })
            await session.changeCast({ _tag: "SidecarModel", pick: resolved.sidecarModel })
            await session.changeCast({ _tag: "SidecarTiming", timing: resolved.sidecarTiming })
          } else {
            await session.changeCast({ _tag: "SplitMode", mode: null })
            await session.changeCast({ _tag: "PrepModel", pick: null })
            await session.changeCast({ _tag: "PostSyncModel", pick: null })
            await session.changeCast({ _tag: "SidecarModel", pick: null })
            await session.changeCast({ _tag: "SidecarTiming", timing: null })
            if (cast?.postSync !== undefined) await session.changeCast({ _tag: "PostSync", on: null })
          }
        })()
      }
    },
    setSplitMode: async (mode) => {
      if (locked) return (await session.changeCast({ _tag: "SplitMode", mode })).ok
      return (
        await action.run((client) => client("ChangeGenerationDefaults", { change: { splitMode: mode } }), ["settings"])
      ).ok
    },
    choose: async (next) => {
      if (locked) return (await session.changeCast({ _tag: "PrepModel", pick: next })).ok
      const parsed = parsePrepModelPick(next)
      const prepModel =
        parsed.kind === "same"
          ? null
          : parsed.kind === "summary"
            ? ("summary" as const)
            : { connection: parsed.connection as ConnectionId, model: parsed.model as ModelId }
      return (await action.run((client) => client("ChangeGenerationDefaults", { change: { prepModel } }), ["settings"]))
        .ok
    },
    setPostSyncModel: async (next) => {
      if (locked) return (await session.changeCast({ _tag: "PostSyncModel", pick: next })).ok
      const postSyncModel = toAccountPostSyncModel(next)
      return (
        await action.run(
          (client) =>
            client("ChangeGenerationDefaults", {
              change: { postSyncModel, prepPostSync: postSyncModel !== "off" }
            }),
          ["settings"]
        )
      ).ok
    },
    setSidecarModel: async (next) => {
      if (locked) return (await session.changeCast({ _tag: "SidecarModel", pick: next })).ok
      const sidecarModel = toAccountSidecarModel(next)
      return (
        await action.run((client) => client("ChangeGenerationDefaults", { change: { sidecarModel } }), ["settings"])
      ).ok
    },
    setSidecarTiming: async (timing) => {
      if (locked) return (await session.changeCast({ _tag: "SidecarTiming", timing })).ok
      return (
        await action.run(
          (client) => client("ChangeGenerationDefaults", { change: { sidecarTiming: timing } }),
          ["settings"]
        )
      ).ok
    },
    error: action.error
  }
}

function PrepModelPickerSection({
  prep,
  choices,
  used,
  refresh,
  body
}: {
  prep: PrepModelSelection
  choices: ReadonlyArray<ModelChoice>
  used: ReadonlyMap<string, number>
  refresh: () => void
  body: PickerBodyProps
}) {
  const hasPrep = prep.splitMode !== "single"
  const [phaseTarget, setPhaseTarget] = useState<"prep" | "post" | "sidecar">(hasPrep ? "prep" : "post")
  const activeTarget = !hasPrep && phaseTarget === "prep" ? "post" : phaseTarget
  const activeValue =
    activeTarget === "prep" ? prep.pick : activeTarget === "post" ? prep.postSyncModel : prep.sidecarModel

  const models = useMemo<ReadonlyArray<ModelChoice>>(() => {
    const tracking =
      activeTarget === "prep"
        ? PREP_TRACKING
        : activeTarget === "post"
          ? postSyncTracking(hasPrep, prep.postSyncModel)
          : sidecarTracking(hasPrep, prep.sidecarModel)
    return [...tracking, ...choices.filter((c) => c.value.includes(" ") && (!c.hidden || c.value === activeValue))]
  }, [activeTarget, hasPrep, prep.postSyncModel, prep.sidecarModel, choices, activeValue])

  const workflowMeta = SPLIT_WORKFLOW_OPTIONS.find((opt) => opt.value === prep.splitMode)
  const prepShort = shortLabel(prep.pick, choices)
  const postShort = postSyncShortLabel(prep.postSyncModel, choices)
  const sidecarShort = postSyncShortLabel(prep.sidecarModel, choices)

  const pickerSelection: ModelSelection = {
    loaded: prep.loaded,
    value: activeValue,
    current: models.find((m) => m.value === activeValue),
    models,
    used,
    lock: { locked: prep.lock.locked, disabled: false, change: prep.lock.change },
    choose:
      activeTarget === "prep" ? prep.choose : activeTarget === "post" ? prep.setPostSyncModel : prep.setSidecarModel,
    refresh,
    error: prep.error
  }
  return (
    <ModelPicker
      {...body}
      selection={pickerSelection}
      dataAttr="prep-model-picker"
      lockHint="This chat keeps its turn workflow, Prep, Post-sync, and Sidecar models when you change them elsewhere."
      header={
        <div className="flex shrink-0 flex-col gap-2">
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-text">Turn workflow</span>
              {prep.splitModeSource === "preset" && !prep.lock.locked && (
                <span className="text-xs text-muted">Preset default</span>
              )}
            </div>
            <Select<SplitWorkflowMode>
              ariaLabel="Turn workflow"
              items={WORKFLOW_ITEMS}
              value={prep.splitMode}
              onValueChange={(next) => void prep.setSplitMode(next)}
            />
            {workflowMeta && <p className="text-xs text-muted">{workflowMeta.description}</p>}
          </div>
          <div
            role="tablist"
            aria-label="Phase model to pick"
            className={`grid shrink-0 gap-1 rounded-md border border-border bg-surface p-0.5 ${
              hasPrep ? "grid-cols-3" : "grid-cols-2"
            }`}
          >
            {hasPrep && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTarget === "prep"}
                onClick={() => setPhaseTarget("prep")}
                className={`truncate rounded px-1.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                  activeTarget === "prep" ? "bg-surface-raised text-text" : "text-muted hover:text-text"
                }`}
              >
                Prep: {prepShort}
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={activeTarget === "post"}
              onClick={() => setPhaseTarget("post")}
              className={`truncate rounded px-1.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                activeTarget === "post" ? "bg-surface-raised text-text" : "text-muted hover:text-text"
              }`}
            >
              Post: {postShort}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTarget === "sidecar"}
              onClick={() => setPhaseTarget("sidecar")}
              className={`truncate rounded px-1.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                activeTarget === "sidecar" ? "bg-surface-raised text-text" : "text-muted hover:text-text"
              }`}
            >
              Sidecar: {sidecarShort}
            </button>
          </div>
          {activeTarget === "sidecar" && (
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-text">Sidecar timing</span>
              <Select<SidecarTiming>
                ariaLabel="Sidecar timing"
                items={hasPrep ? SIDECAR_TIMING_ITEMS : SIDECAR_TIMING_ITEMS.filter((i) => i.value === "after_write")}
                value={hasPrep ? prep.sidecarTiming : "after_write"}
                onValueChange={(next) => void prep.setSidecarTiming(next)}
              />
              {!hasPrep && (
                <p className="text-xs text-muted">
                  Switch Turn workflow to a Prep mode to run Sidecar concurrently during Write.
                </p>
              )}
            </div>
          )}
        </div>
      }
    />
  )
}

/**
 * A story's chip (spec/AGENTIC-RP.md & spec/SUBAGENTS.md §9): shown whenever Tools are enabled.
 * Always offers the Turn workflow, Prep model, and Post-sync model picker, and adds a Subagents tab
 * whenever a subagent-capable tool (such as `ask_helper`) is allowed in the chat.
 */
export function StorySubagentModelsChip({ session }: { session: ChatSession }) {
  useViewPrefs()
  const [tab, setTab] = useState<"prep" | "subagents">("prep")
  const [opening, setOpening] = useState(0)
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  const { tools } = useReplyTools(session)
  const prep = usePrepModelSelection(session)
  const subagents = useSubagentPicks(session)
  const { used, refresh } = useModelUse(session)
  const navigate = useNavigate()
  const resolved = resolveAgentSettings(cast, cast?.presetAgentDefaults)
  const allowedTools = resolved.tools ?? tools?.defaultTools ?? []
  const subagentsEnabled = Boolean(tools?.tools.some((t) => t.subagents && allowedTools.includes(t.id)))
  const activeTab = subagentsEnabled ? tab : "prep"
  const extraIds = useMemo(() => {
    const list = subagents.picks.filter((p) => p.includes(" "))
    if (prep.pick.includes(" ") && !list.includes(prep.pick)) list.push(prep.pick)
    if (prep.postSyncModel.includes(" ") && !list.includes(prep.postSyncModel)) list.push(prep.postSyncModel)
    if (prep.sidecarModel.includes(" ") && !list.includes(prep.sidecarModel)) list.push(prep.sidecarModel)
    return list
  }, [subagents.picks, prep.pick, prep.postSyncModel, prep.sidecarModel])
  const { choices, loaded } = useModelChoiceList(true, extraIds)
  if (!cast || !resolved.enabled || !tools) return null
  if (!prep.loaded || (subagentsEnabled && !subagents.loaded) || !loaded) return <LoadingChip label="Workflow" />

  const prepShort = shortLabel(prep.pick, choices)
  const prepFull = pickLabel(prep.pick, choices)
  const postShort = postSyncShortLabel(prep.postSyncModel, choices)
  const sidecarShort = postSyncShortLabel(prep.sidecarModel, choices)
  const subNames = subagents.picks.map((pick) => shortLabel(pick, choices))
  const subText =
    subNames.length === 0 ? "None" : subNames.length === 1 ? subNames[0]! : `${subNames[0]} +${subNames.length - 1}`
  const anyLocked = prep.lock.locked || (subagentsEnabled && subagents.lock?.locked === true)
  const sidecarSuffix = prep.sidecar ? " · Sidecar" : ""
  const workflowBase =
    prep.splitMode === "single"
      ? prep.postSync
        ? `${prep.postSyncModel === "write" ? "Single · Post" : `Single · Post: ${postShort}`}${sidecarSuffix}`
        : `Single model${sidecarSuffix}`
      : `${workflowShortName(prep.splitMode)}${prep.pick !== SAME ? `: ${prepShort}` : ""}${prep.postSync ? " · Post" : ""}${sidecarSuffix}`
  const chipLabel = subagentsEnabled
    ? prep.splitMode === "single" && !prep.postSync && !prep.sidecar
      ? `Subagents: ${subText}`
      : `${workflowBase} · Subagents: ${subText}`
    : workflowBase
  const warn = subagentsEnabled && subNames.length === 0
  const workflowLabel = SPLIT_WORKFLOW_OPTIONS.find((opt) => opt.value === prep.splitMode)?.label ?? prep.splitMode
  return (
    <PickerPopover
      title={subagentsEnabled ? "Turn workflow & subagents" : "Turn workflow"}
      triggerLabel={`Workflow: ${workflowLabel}${prep.splitMode !== "single" ? `. Prep: ${prepFull}` : ""}${prep.postSync ? `. Post-sync: ${postShort}` : ""}${prep.sidecar ? `. Sidecar: ${sidecarShort}` : ""}${subagentsEnabled ? `. Subagent models: ${subText}` : ""}. Change them`}
      hint={
        prep.splitMode === "single"
          ? `Turn workflow: ${workflowLabel}${prep.postSync ? ` · Post-sync: ${postShort}` : ""}${prep.sidecar ? ` · Sidecar: ${sidecarShort}` : !prep.postSync ? " (click to configure split phases, post-reply sync, or sidecar)" : ""}`
          : `Turn workflow: ${workflowLabel} · Prep: ${prepFull}${prep.postSync ? ` · Post-sync: ${postShort}` : ""}${prep.sidecar ? ` · Sidecar: ${sidecarShort}` : ""}`
      }
      triggerClassName={chipClass(warn ? "warning" : "neutral")}
      onOpen={() => {
        setOpening((n) => n + 1)
        refresh()
      }}
      trigger={
        <>
          {anyLocked && (
            <span role="img" aria-label="Models locked for this chat">
              <Icon name="lock" size={12} />
            </span>
          )}
          <Icon name="tool" size={12} className="text-muted" />
          <ChipText>{chipLabel}</ChipText>
        </>
      }
      {...(subagentsEnabled && activeTab === "subagents"
        ? {
            footer: (close: () => void) => (
              <PopoverRow
                onClick={() => {
                  close()
                  void navigate({ to: "/settings/assistant-tools" })
                }}
              >
                Subagent settings…
              </PopoverRow>
            )
          }
        : {})}
    >
      {(body) => (
        <div key={opening} className="flex min-h-0 flex-1 flex-col gap-2.5">
          {subagentsEnabled && (
            <div
              role="tablist"
              aria-label="Model picker section"
              className="grid shrink-0 grid-cols-2 gap-1 rounded-md border border-border bg-surface p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "prep"}
                onClick={() => setTab("prep")}
                className={`rounded px-2 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                  activeTab === "prep" ? "bg-surface-raised text-text" : "text-muted hover:text-text"
                }`}
              >
                Workflow
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "subagents"}
                onClick={() => setTab("subagents")}
                className={`rounded px-2 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                  activeTab === "subagents" ? "bg-surface-raised text-text" : "text-muted hover:text-text"
                }`}
              >
                Subagents{subNames.length > 0 ? ` (${subNames.length})` : ""}
              </button>
            </div>
          )}
          {activeTab === "prep" ? (
            <PrepModelPickerSection prep={prep} choices={choices} used={used} refresh={refresh} body={body} />
          ) : (
            <SubagentModelPicker selection={subagents} choices={choices} used={used} refresh={refresh} body={body} />
          )}
        </div>
      )}
    </PickerPopover>
  )
}
