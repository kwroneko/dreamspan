// The account's model and the models to choose from, as every model picker reads them: the
// composer's chip and the Model tab.
import { useAtomRefresh, useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"
import { useMemo, useSyncExternalStore } from "react"
import { useAction } from "../../actions.tsx"
import { AppClient } from "../../rpc.ts"
import { type ModelChoice, modelValue, parseModelValue, useModelChoiceList } from "../chat/modelChoices.ts"
import type { ChatSession } from "../chat/session.ts"
import { defaultsAtom, noSnapshot, noSubscribe, useRefreshOnContext } from "./defaults.ts"

const modelUseAtom = AppClient.query("ListModelUse", undefined, {
  reactivityKeys: ["models", "settings"],
  timeToLive: "400 millis"
})
const unused: ReadonlyMap<string, number> = new Map()

export interface ModelSelection {
  readonly selectedValues?: ReadonlySet<string>
  /** Optional custom lock hint overriding the default model lock explanation. */
  readonly lockHint?: string | undefined
  /** Optional per-row tooltip override (e.g. subagent consent text). */
  readonly rowTooltip?: ((choice: ModelChoice, checked: boolean, disabled: boolean) => string) | undefined
  /** Optional warning notice rendered beneath `Lock for this chat` and above search. */
  readonly notice?: string | undefined
  /** Optional `data-subagent-add` attribute on unticked catalog rows in multi-select mode. */
  readonly rowDataAttr?: "subagent-add" | undefined
  /** Optional test/layout container attribute. */
  readonly dataAttr?: "subagent-model-picker" | undefined
  /** False until the account's choice and the model lists are read. */
  readonly lock?: { readonly locked: boolean; readonly disabled: boolean; readonly change: (locked: boolean) => void }
  readonly loaded: boolean
  /** The chosen model's `modelValue`, or null with none chosen. */
  readonly value: string | null
  /** The chosen model as listed; undefined when none is chosen or no list has it. */
  readonly current: ModelChoice | undefined
  /** Hidden models are left out, except the current one, named as hidden. */
  readonly models: ReadonlyArray<ModelChoice>
  /** A model's last reply for the user, by its `modelValue`. */
  readonly used: ReadonlyMap<string, number>
  /** Exactly what choosing in the composer does: the account's model, for every chat's next reply. */
  readonly choose: (value: string) => Promise<boolean>
  /** Keep the picker open and record the recent choice only after a successful write. */
  readonly waitForChoice?: boolean
  readonly refresh: () => void
  readonly error: ReturnType<typeof useAction>["error"]
}

export function useModelSelection(session: ChatSession | null, picks?: readonly string[]): ModelSelection {
  const action = useAction()
  const defaults = useAtomValue(defaultsAtom)
  const { used, refresh: refreshUse } = useModelUse(session)
  useRefreshOnContext(session, defaultsAtom)
  const view = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.snapshot ?? noSnapshot)
  const locked = view?.cast?.model != null
  const chosen = view?.cast?.model ?? (AsyncResult.isSuccess(defaults) ? defaults.value.model : undefined)
  const value = chosen ? modelValue(chosen.connection, chosen.model) : null
  const keep = picks ? (value ? [value, ...picks] : picks) : value
  const { choices, loaded } = useModelChoiceList(true, keep)
  return {
    ...(session
      ? {
          lock: {
            locked,
            disabled: !chosen,
            change: (on: boolean) => {
              if (on && chosen) void session.changeCast({ _tag: "Model", ...chosen })
              else if (!on) void session.changeCast({ _tag: "DefaultModel" })
            }
          }
        }
      : {}),
    loaded: loaded && chosen !== undefined && (!session || view?.cast != null),
    value,
    current: choices.find((model) => model.value === value),
    models: choices,
    used,
    choose: async (next) => {
      const model = parseModelValue(next)
      if (locked && session) return (await session.changeCast({ _tag: "Model", ...model })).ok
      return (await action.run((client) => client("ChangeGenerationDefaults", { change: { model } }), ["settings"])).ok
    },
    refresh: refreshUse,
    error: action.error
  }
}

/** Recent replies are shared by every picker, including restricted decision lists. */
export function useModelUse(session: ChatSession | null = null) {
  const result = useAtomValue(modelUseAtom)
  const refresh = useAtomRefresh(modelUseAtom)
  useRefreshOnContext(session, modelUseAtom)
  const entries = AsyncResult.isSuccess(result) ? result.value : undefined
  const used = useMemo(
    () =>
      entries?.length
        ? new Map(entries.map((row) => [modelValue(row.connectionId, row.modelId), row.lastUsedAt]))
        : unused,
    [entries]
  )
  return { used, refresh }
}
