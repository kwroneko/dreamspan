// The workshop subagent model chip (spec/SUBAGENTS.md §5.1a):
// beside the model chip, reusing the main `ModelPicker` (search, connection filter, sort, pinned
// models with drag-to-reorder, recents, pricing, context windows, Refresh, Manage connections…).
import { useAtomValue } from "@effect/atom-react"
import { useNavigate } from "@tanstack/react-router"
import { AsyncResult } from "effect/reactivity"
import { useMemo, useState, useSyncExternalStore } from "react"
import { MAX_PICKS, SAME, SUMMARY, type SubagentSettings } from "@dreamspan/shared/subagents.ts"
import { useAction } from "../../actions.tsx"
import { AppClient } from "../../rpc.ts"
import { Icon } from "../../ui/Icon.tsx"
import { useViewPrefs } from "../../ui/viewPrefs.ts"
import { type ModelChoice, useModelChoiceList } from "../chat/modelChoices.ts"
import { ChipText, chipClass, LoadingChip, PopoverRow } from "../chat/nextReplyStrip.tsx"
import type { ChatSession } from "../chat/session.ts"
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
