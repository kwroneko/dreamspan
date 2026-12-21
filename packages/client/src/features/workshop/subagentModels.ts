// Workshop subagent model picks and helpers (spec/SUBAGENTS.md §5.1a): exposed as a "Subagents"
// tab inside the shared model picker whenever the workshop's `subagents` capability isn't Off,
// keeping `subagents.models` account settings and branch locks (`_tag: "SubagentModels"`) separate
// from RP workflow slot bindings.
import { useAtomValue } from "@effect/atom-react"
import { AsyncResult, Atom } from "effect/reactivity"
import { useSyncExternalStore } from "react"
import { MAX_PICKS, SAME, SUMMARY, type SubagentSettings } from "@dreamspan/shared/subagents.ts"
import { useAction } from "../../actions.tsx"
import { AppClient } from "../../rpc.ts"
import { showToast } from "../../ui/Toast.tsx"
import type { ModelChoice } from "../chat/modelChoices.ts"
import type { ChatSession } from "../chat/session.ts"
import { noSnapshot, noSubscribe } from "../pickers/defaults.ts"
import { capabilitiesAtom, type WorkshopCapability } from "./capabilities.ts"

/** The capability that allows subagents (agent/capabilities.ts on the server). */
const SUBAGENTS = "subagents"

/** Stable synthetic slot key for the workshop's Subagents tab inside `ModelPicker`. */
export const WORKSHOP_SUBAGENTS_SCOPE_KEY = "workshop:model:subagents"

/** What a change to the account's subagent settings invalidates. */
export const SUBAGENT_SETTINGS_KEY = "subagent-settings"

export const subagentSettingsAtom = AppClient.query(
  "GetSubagentSettings",
  {},
  {
    reactivityKeys: ["settings", SUBAGENT_SETTINGS_KEY]
  }
)

const idleCapabilitiesAtom: Atom.Atom<AsyncResult.AsyncResult<ReadonlyArray<WorkshopCapability> | null, unknown>> =
  Atom.make(AsyncResult.success(null))
const idleSettingsAtom: Atom.Atom<AsyncResult.AsyncResult<SubagentSettings | null, unknown>> = Atom.make(
  AsyncResult.success(null)
)

const SAME_LABEL = "Same as this chat's model"
const SUMMARY_LABEL = "This chat's summary model"

/** A pick's name: the two that track the chat, or the model as its lists name it. */
export const pickLabel = (pick: string, choices: ReadonlyArray<ModelChoice>) =>
  pick === SAME
    ? SAME_LABEL
    : pick === SUMMARY
      ? SUMMARY_LABEL
      : (choices.find((c) => c.value === pick)?.label ?? "Model not found")

/** The two tracking picks offered at the top of the workshop Subagents tab. */
export const SUBAGENT_TRACKING: ReadonlyArray<ModelChoice> = [
  { value: SAME, label: SAME_LABEL, description: "Subagents may use the model this chat's replies use." },
  { value: SUMMARY, label: SUMMARY_LABEL, description: "Only where summaries are on" }
]

/** Where subagents may then send what they read (§5.2), said where a model is picked. */
const consent = (choice: ModelChoice | undefined) =>
  `Subagents in your chats may send what they read (your cards, chats or files) to ${choice?.connectionName ?? "this model's connection"}.`

/** Shared row tooltip for subagent multi-select model pickers (workshops and RP workflows). */
export const subagentRowTooltip = (choice: ModelChoice, checked: boolean, disabled: boolean): string => {
  if (disabled) return `At most ${MAX_PICKS} models.`
  if (choice.value === SAME) return "Subagents may use the model this chat's replies use."
  if (choice.value === SUMMARY)
    return "Subagents may use the model this chat's summaries use, where it isn't the chat's own. Only in chats with summaries on, which already send to it."
  return checked
    ? `Subagents may use it. Untick to stop. ${consent(choice)}`
    : `Lets subagents use it. ${consent(choice)}`
}

/** Whether subagents are allowed here: the `subagents` capability isn't Off (spec/SUBAGENTS.md §5.4). */
export const subagentsAllowed = (capabilities: ReadonlyArray<WorkshopCapability>) =>
  capabilities.some((c) => c.id === SUBAGENTS && c.mode !== "off")

export interface WorkshopSubagentSlotState {
  readonly allowed: boolean
  readonly loading: boolean
  readonly picks: ReadonlyArray<string>
  readonly locked: boolean
  readonly lock?: { readonly locked: boolean; readonly disabled: boolean; readonly change: (locked: boolean) => void }
  readonly choose: (picks: ReadonlyArray<string>) => Promise<boolean>
  readonly error: ReturnType<typeof useAction>["error"]
}

/**
 * Workshop subagent picks, capability gating, and per-chat lock.
 * When `active` is false (e.g. story chats), uses idle atoms so no workshop RPCs run.
 */
export function useWorkshopSubagentSlot(session: ChatSession | null, active: boolean): WorkshopSubagentSlotState {
  const action = useAction()
  const capabilitiesResult = useAtomValue(active && session ? capabilitiesAtom(session.chatId) : idleCapabilitiesAtom)
  const settingsResult = useAtomValue(active ? subagentSettingsAtom : idleSettingsAtom)
  const view = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.snapshot ?? noSnapshot)

  const capabilities = AsyncResult.isSuccess(capabilitiesResult) ? capabilitiesResult.value : null
  const capabilitiesPending =
    active &&
    session !== null &&
    !AsyncResult.isSuccess(capabilitiesResult) &&
    !AsyncResult.isFailure(capabilitiesResult)
  const allowed = active && (session === null || (capabilities !== null && subagentsAllowed(capabilities)))

  const settings = AsyncResult.isSuccess(settingsResult) ? settingsResult.value : null
  const settingsPending =
    active && allowed && !AsyncResult.isSuccess(settingsResult) && !AsyncResult.isFailure(settingsResult)

  const own = view?.cast?.subagentModels
  const locked = own !== undefined
  const picks: ReadonlyArray<string> = own ?? settings?.models.picks ?? []
  const loading =
    capabilitiesPending || settingsPending || (active && allowed && session !== null && view?.cast == null)

  const changeCastPicks = async (next: ReadonlyArray<string> | null) => {
    if (!session) return false
    const result = await session.changeCast({ _tag: "SubagentModels", picks: next ? [...next] : null })
    if (!result.ok) showToast({ title: "Chat selection wasn’t changed", description: result.error.message })
    return result.ok
  }

  return {
    allowed,
    loading,
    picks,
    locked,
    ...(session
      ? {
          lock: {
            locked,
            disabled: loading,
            change: (on: boolean) => void changeCastPicks(on ? picks : null)
          }
        }
      : {}),
    choose: async (next) => {
      if (locked && session) return changeCastPicks(next)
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
