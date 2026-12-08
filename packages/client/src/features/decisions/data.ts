// The decision points registered on the server, the user's decision & refusal-retry settings,
// and model-choice helpers for System-One decision models and unified refusal detectors.
import { resolveModel, type Connection, type Model } from "@dreamspan/shared/providers.ts"
import { Effect, Exit } from "effect"
import { useEffect, useMemo, useState } from "react"
import { useAction } from "../../actions.tsx"
import { AppClient } from "../../rpc.ts"
import { modelValue, useModelChoiceList, type ModelChoice } from "../chat/modelChoices.ts"

export const pointsAtom = AppClient.query("ListDecisionPoints", undefined, { timeToLive: "5 minutes" })
export const settingsAtom = AppClient.query("GetDecisionSettings", undefined, { reactivityKeys: ["decisions"] })
export const refusalRetryAtom = AppClient.query("GetRefusalRetrySettings", undefined, {
  reactivityKeys: ["settings", "refusal-retry"]
})

export const REFUSAL_RETRY_KEYS = ["settings", "refusal-retry"] as const

interface DecisionModelList {
  readonly choices: ReadonlyArray<ModelChoice>
  readonly connections: ReadonlyArray<Connection>
  readonly loaded: boolean
}

/** Reads all models belonging to connections whose provider kind answers decision questions (System-One / OpenRouter Decisions). */
function useDecisionModelChoices(enabled: boolean, current: string | null = null): DecisionModelList {
  const action = useAction()
  const [state, setState] = useState<{
    readonly loaded: boolean
    readonly connections: ReadonlyArray<Connection>
    readonly models: ReadonlyArray<ModelChoice & { readonly hidden: boolean }>
  }>({ loaded: false, connections: [], models: [] })

  useEffect(() => {
    if (!enabled) return
    let live = true
    void action
      .run((client) =>
        Effect.gen(function* () {
          const decisionKinds = new Set(
            (yield* client("ListProviderKinds", undefined)).flatMap((kind) =>
              kind.decisions ? [kind.id as string] : []
            )
          )
          const connections = (yield* client("ListConnections", undefined)).filter(
            (c) => !c.disabled && decisionKinds.has(c.kind)
          )
          const lists = yield* Effect.forEach(
            connections,
            (connection) =>
              Effect.exit(client("ListModels", { connectionId: connection.id, includeHidden: true })).pipe(
                Effect.map((exit) => ({ connection, exit }))
              ),
            { concurrency: 4 }
          )
          return {
            connections,
            models: lists.flatMap(({ connection, exit }) =>
              Exit.isSuccess(exit)
                ? exit.value.map((model: Model) => {
                    const resolved = resolveModel(model.key, model.upstream, model.overrides)
                    return {
                      value: modelValue(connection.id, model.id),
                      label: `${connection.name} · ${model.key}`,
                      description: "Decision model (System-One)",
                      connectionId: connection.id,
                      connectionName: connection.name,
                      modelKey: model.key,
                      name: resolved.name.value,
                      hidden: model.hidden
                    }
                  })
                : []
            )
          }
        })
      )
      .then((result) => {
        if (!live) return
        if (result.ok) setState({ loaded: true, connections: result.value.connections, models: result.value.models })
        else setState((prev) => ({ ...prev, loaded: true }))
      })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, current])

  const choices = useMemo(
    () =>
      state.models.flatMap(({ hidden, ...choice }) =>
        !hidden
          ? [choice]
          : current === choice.value
            ? [{ ...choice, hidden: true, label: `${choice.label} (hidden)`, name: `${choice.name} (hidden)` }]
            : []
      ),
    [state.models, current]
  )

  return { choices, connections: state.connections, loaded: state.loaded }
}

/**
 * Unified detector choices for refusal detection: System-One decision models first (Jev, Liquid,
 * Clef, etc.), followed by ordinary chat models (LLM refusal judge).
 */
export function useRefusalDetectorChoices(enabled: boolean, current: string | null = null) {
  const decision = useDecisionModelChoices(enabled, current)
  const chat = useModelChoiceList(enabled, current)
  const systemOneValues = useMemo(() => new Set(decision.choices.map((c) => c.value)), [decision.choices])
  const allChoices = useMemo<ReadonlyArray<ModelChoice>>(
    () => [...decision.choices, ...chat.choices],
    [decision.choices, chat.choices]
  )
  return {
    loaded: decision.loaded && chat.loaded,
    hasDecisionConnection: decision.connections.length > 0,
    decisionChoices: decision.choices,
    chatChoices: chat.choices,
    allChoices,
    isSystemOne: (value: string | null) => value !== null && systemOneValues.has(value)
  }
}
