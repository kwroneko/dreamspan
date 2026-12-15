// The subagent model chip (spec/SUBAGENTS.md §5.1a; DESIGN §7.10 [D]): beside the model chip
// wherever subagents are allowed in a chat, a multiselect of the models the assistant's
// subagents may use. It follows the model chip's own scope and carry-over rules: a choice is the
// account's, which every chat follows, unless the chat is locked to its own (Lock for this chat,
// the `subagents.models` state key). "Same as this chat's model" tracks the model chip and is the
// default; picks change only when the user changes them. Picking a model is the consent for its
// connection (§5.2), so its row says where subagents may then send what they read.
import { parsePrepModelPick, resolveAgentSettings } from "@dreamspan/shared/agentDefaults.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { useAtomValue } from "@effect/atom-react"
import { useNavigate } from "@tanstack/react-router"
import { AsyncResult } from "effect/reactivity"
import { useId, useMemo, useState, useSyncExternalStore } from "react"
import { MAX_PICKS, SAME, SUMMARY, type SubagentSettings } from "@dreamspan/shared/subagents.ts"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { AppClient } from "../../rpc.ts"
import { Checkbox, Switch } from "../../ui/Choice.tsx"
import { Field } from "../../ui/Field.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { WindowedList } from "../../ui/WindowedList.tsx"
import { type ModelChoice, useModelChoiceList } from "../chat/modelChoices.ts"
import { ChipText, chipClass, LoadingChip, PopoverRow } from "../chat/nextReplyStrip.tsx"
import type { ChatSession } from "../chat/session.ts"
import { defaultsAtom, useRefreshOnContext } from "../pickers/defaults.ts"
import { PickerLockRow, PickerPopover, PickerSearch } from "../pickers/PickerParts.tsx"
import { useReplyTools } from "../chat/agent/replyTools.ts"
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

const tracking = [SAME, SUMMARY]

function SubagentModelPicker({
  selection,
  choices,
  focusRef
}: {
  selection: SubagentPicksSelection
  choices: ReadonlyArray<ModelChoice>
  focusRef: React.RefObject<HTMLElement | null>
}) {
  const [query, setQuery] = useState("")
  const listId = useId()
  const { picks } = selection
  const picked = useMemo(() => new Set(picks), [picks])
  const toggle = (pick: string, on: boolean) =>
    void selection.choose(on ? [...picks.filter((p) => p !== pick), pick] : picks.filter((p) => p !== pick))
  const folded = query.trim().toLowerCase()
  // Models not picked yet, to add: the catalog's (a choice's value is "<connection> <model>").
  const addable = useMemo(
    () =>
      choices.filter(
        (c) =>
          c.value.includes(" ") &&
          !c.hidden &&
          !picked.has(c.value) &&
          (folded === "" || c.label.toLowerCase().includes(folded) || (c.modelKey ?? "").toLowerCase().includes(folded))
      ),
    [choices, picked, folded]
  )
  const full = picks.length >= MAX_PICKS
  return (
    <div data-subagent-model-picker="" className="flex min-h-0 flex-1 flex-col gap-2">
      {selection.lock && (
        <PickerLockRow
          checked={selection.lock.locked}
          disabled={false}
          onCheckedChange={selection.lock.change}
          hint="This chat keeps these subagent models when you change them elsewhere."
        >
          Lock for this chat
        </PickerLockRow>
      )}
      <p className="shrink-0 text-sm text-muted">The assistant picks one of these for each subagent it starts.</p>
      <div role="group" aria-label="Models subagents may use" className="flex shrink-0 flex-col gap-2">
        {[...tracking, ...picks.filter((p) => !tracking.includes(p))].map((pick) => {
          const choice = choices.find((c) => c.value === pick)
          return (
            <Checkbox
              key={pick}
              checked={picked.has(pick)}
              onCheckedChange={(on) => toggle(pick, on)}
              hint={
                pick === SAME
                  ? "Subagents may use the model this chat's replies use."
                  : pick === SUMMARY
                    ? "Subagents may use the model this chat's summaries use, where it isn't the chat's own. Only in chats with summaries on, which already send to it."
                    : picked.has(pick)
                      ? `Subagents may use it. Untick to stop. ${consent(choice)}`
                      : consent(choice)
              }
              description={
                pick === SAME
                  ? undefined
                  : pick === SUMMARY
                    ? "Only where summaries are on"
                    : (choice?.connectionName ?? "Its connection is gone")
              }
            >
              {pickLabel(pick, choices)}
            </Checkbox>
          )
        })}
      </div>
      <Field label="Add a model" labelHidden className="shrink-0">
        <PickerSearch
          label="Add a model"
          placeholder="Add a model: search name or id"
          value={query}
          onChange={setQuery}
          inputRef={focusRef}
          controls={listId}
        />
      </Field>
      <WindowedList
        id={listId}
        items={addable}
        itemKey={(c) => c.value}
        estimateSize={44}
        gap={false}
        className="flex max-h-64 min-h-0 flex-1 flex-col overflow-y-auto p-2"
        renderItem={(choice) => (
          <Tooltip label={full ? `At most ${MAX_PICKS} models.` : `Lets subagents use it. ${consent(choice)}`}>
            <button
              type="button"
              disabled={full}
              data-subagent-add={choice.value}
              onClick={() => toggle(choice.value, true)}
              className="flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-60"
            >
              <Icon name="plus" size={14} className="mt-0.5 shrink-0 text-muted" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{choice.label}</span>
            </button>
          </Tooltip>
        )}
      />
      {addable.length === 0 && (
        <p className="shrink-0 text-sm text-muted">
          {folded ? "No other model matches." : "Every model your connections list is picked."}
        </p>
      )}
      <ErrorAlert error={selection.error} />
    </div>
  )
}

/**
 * The chip: "Subagents: Same model", "+2" for more. `session` null in a chat not made yet: the
 * account's picks, which a new chat follows.
 */
function SubagentModelsChip({ session }: { session: ChatSession | null }) {
  const selection = useSubagentPicks(session)
  const navigate = useNavigate()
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
      {({ focusRef }) => <SubagentModelPicker selection={selection} choices={choices} focusRef={focusRef} />}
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
  readonly pick: string
  readonly source: "chat" | "preset" | "account" | "default"
  readonly postSync: boolean
  readonly lock: { readonly locked: boolean; readonly change: (locked: boolean) => void }
  readonly choose: (pick: string) => Promise<boolean>
  readonly setPostSync: (on: boolean) => Promise<boolean>
  readonly error: ReturnType<typeof useAction>["error"]
}

/** Account default + preset default + per-chat Lock for the split-model Prep / tools phase. */
function usePrepModelSelection(session: ChatSession): PrepModelSelection {
  const action = useAction()
  const defaultsResult = useAtomValue(defaultsAtom)
  useRefreshOnContext(session, defaultsAtom)
  const defaults = AsyncResult.isSuccess(defaultsResult) ? defaultsResult.value : undefined
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  const resolved = resolveAgentSettings(cast, cast?.presetAgentDefaults, defaults)
  const locked = cast?.prepModel !== undefined || cast?.postSync !== undefined
  return {
    loaded: defaults !== undefined && cast != null,
    pick: resolved.prepModel,
    source: resolved.prepModelSource,
    postSync: resolved.postSync,
    lock: {
      locked,
      change: (on: boolean) => {
        if (on) {
          void session.changeCast({ _tag: "PrepModel", pick: resolved.prepModel })
          void session.changeCast({ _tag: "PostSync", on: resolved.postSync })
        } else {
          void session.changeCast({ _tag: "PrepModel", pick: null })
          void session.changeCast({ _tag: "PostSync", on: null })
        }
      }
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
    setPostSync: async (on) => {
      if (locked) return (await session.changeCast({ _tag: "PostSync", on })).ok
      return (
        await action.run((client) => client("ChangeGenerationDefaults", { change: { prepPostSync: on } }), ["settings"])
      ).ok
    },
    error: action.error
  }
}

function PrepModelPickerSection({
  prep,
  choices,
  focusRef
}: {
  prep: PrepModelSelection
  choices: ReadonlyArray<ModelChoice>
  focusRef?: React.RefObject<HTMLElement | null>
}) {
  const [query, setQuery] = useState("")
  const listId = useId()
  const folded = query.trim().toLowerCase()
  const filtered = useMemo(
    () =>
      choices.filter(
        (c) =>
          c.value.includes(" ") &&
          (!c.hidden || c.value === prep.pick) &&
          (folded === "" || c.label.toLowerCase().includes(folded) || (c.modelKey ?? "").toLowerCase().includes(folded))
      ),
    [choices, prep.pick, folded]
  )
  const optionRow = (value: string, label: string, description?: string) => {
    const active = prep.pick === value
    return (
      <button
        key={value}
        type="button"
        data-prep-model={value}
        aria-pressed={active}
        onClick={() => void prep.choose(value)}
        className={`flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus ${
          active ? "bg-surface-raised font-medium" : ""
        }`}
      >
        <Icon name="check" size={14} className={`mt-0.5 shrink-0 ${active ? "text-accent" : "opacity-0"}`} />
        <span className="min-w-0 flex-1">
          <span className="block [overflow-wrap:anywhere]">{label}</span>
          {description && <span className="block text-xs font-normal text-muted">{description}</span>}
        </span>
      </button>
    )
  }
  return (
    <div data-prep-model-picker="" className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex shrink-0 flex-col gap-2">
        <PickerLockRow
          checked={prep.lock.locked}
          disabled={false}
          onCheckedChange={prep.lock.change}
          hint="This chat keeps its Prep / tools model and post-reply sync setting when you change them elsewhere."
        >
          Lock for this chat
        </PickerLockRow>
        <p className="text-xs text-muted">
          Runs tool calls before the reply model writes prose in 1 plain request.
          {prep.source === "preset" && !prep.lock.locked ? " (Preset default)" : ""}
        </p>
        {prep.pick !== SAME && (
          <Switch
            checked={prep.postSync}
            onCheckedChange={(on) => void prep.setPostSync(on)}
            hint="After the reply model finishes writing, run a short pass on the Prep model to update notes, HUD, or presence if the reply changed state."
          >
            Post-reply note sync
          </Switch>
        )}
      </div>
      <div
        role="group"
        aria-label="Prep / tools model"
        className="flex shrink-0 flex-col gap-0.5 border-y border-border py-1.5"
      >
        {optionRow(SAME, "Same as reply model", "Single-model agentic loop")}
        {optionRow(SUMMARY, SUMMARY_LABEL, "Uses this chat's summary model when set")}
      </div>
      <Field label="Search prep models" labelHidden className="shrink-0">
        <PickerSearch
          label="Search prep models"
          placeholder="Search model for tool prep…"
          value={query}
          onChange={setQuery}
          {...(focusRef ? { inputRef: focusRef } : {})}
          controls={listId}
        />
      </Field>
      <WindowedList
        id={listId}
        items={filtered}
        itemKey={(c) => c.value}
        estimateSize={40}
        gap={false}
        className="flex max-h-64 min-h-0 flex-1 flex-col overflow-y-auto p-1"
        renderItem={(choice) => optionRow(choice.value, choice.label)}
      />
      {filtered.length === 0 && (
        <p className="shrink-0 text-xs text-muted">{folded ? "No model matches." : "No models available."}</p>
      )}
      <ErrorAlert error={prep.error} />
    </div>
  )
}

/**
 * A story's chip (spec/AGENTIC-RP.md & spec/SUBAGENTS.md §9): shown whenever Tools are enabled.
 * Always offers the split-model Prep / tools model selector, and adds a Subagents tab whenever
 * a subagent-capable tool (such as `ask_helper`) is allowed in the chat.
 */
export function StorySubagentModelsChip({ session }: { session: ChatSession }) {
  const [tab, setTab] = useState<"prep" | "subagents">("prep")
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  const { tools } = useReplyTools(session)
  const prep = usePrepModelSelection(session)
  const subagents = useSubagentPicks(session)
  const navigate = useNavigate()
  const resolved = resolveAgentSettings(cast, cast?.presetAgentDefaults)
  const allowedTools = resolved.tools ?? tools?.defaultTools ?? []
  const subagentsEnabled = Boolean(tools?.tools.some((t) => t.subagents && allowedTools.includes(t.id)))
  const activeTab = subagentsEnabled ? tab : "prep"
  const extraIds = useMemo(() => {
    const list = subagents.picks.filter((p) => p.includes(" "))
    if (prep.pick.includes(" ") && !list.includes(prep.pick)) list.push(prep.pick)
    return list
  }, [subagents.picks, prep.pick])
  const { choices, loaded } = useModelChoiceList(true, extraIds)
  if (!cast || !resolved.enabled || !tools) return null
  if (!prep.loaded || (subagentsEnabled && !subagents.loaded) || !loaded) return <LoadingChip label="Prep & tools" />

  const prepShort = shortLabel(prep.pick, choices)
  const prepFull = pickLabel(prep.pick, choices)
  const subNames = subagents.picks.map((pick) => shortLabel(pick, choices))
  const subText =
    subNames.length === 0 ? "None" : subNames.length === 1 ? subNames[0]! : `${subNames[0]} +${subNames.length - 1}`
  const anyLocked = prep.lock.locked || (subagentsEnabled && subagents.lock?.locked === true)
  const chipLabel =
    prep.pick !== SAME
      ? subagentsEnabled
        ? `Prep: ${prepShort} · Subagents: ${subText}`
        : `Prep: ${prepShort}`
      : subagentsEnabled
        ? `Subagents: ${subText}`
        : "Prep: Same model"
  const warn = subagentsEnabled && subNames.length === 0
  return (
    <PickerPopover
      title={subagentsEnabled ? "Prep & subagent models" : "Prep / tools model"}
      triggerLabel={`Prep model: ${prepFull}${subagentsEnabled ? `. Subagent models: ${subText}` : ""}. Change them`}
      hint={
        prep.pick !== SAME
          ? `Prep / tools model: ${prepFull}${prep.postSync ? " (post-reply sync on)" : ""}`
          : "Prep / tools model: Same as reply model (click to split tool calls onto a fast model)"
      }
      triggerClassName={chipClass(warn ? "warning" : "neutral")}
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
      {({ focusRef }) => (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5">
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
                Prep / tools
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
            <PrepModelPickerSection prep={prep} choices={choices} focusRef={focusRef} />
          ) : (
            <SubagentModelPicker selection={subagents} choices={choices} focusRef={focusRef} />
          )}
        </div>
      )}
    </PickerPopover>
  )
}
