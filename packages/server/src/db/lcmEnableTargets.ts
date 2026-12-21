import type { AgentEnable } from "@dreamspan/shared/lcm.ts"
import type { StageLcmFields } from "@dreamspan/shared/lcmSettings.ts"
import { stageLcmFields } from "@dreamspan/shared/stageLcm.ts"
import type { ChatState } from "@dreamspan/shared/state.ts"
import type { Effect } from "effect"
import type { stageContexts } from "./stageAudience.ts"

/** One replacement event, shared by the preview and publication. */
export const enabledStageFields = (own: StageLcmFields, mode: AgentEnable): StageLcmFields => {
  const { enabled: _enabled, ...kept } = own
  return mode === "followAll" ? {} : mode === "follow" ? kept : { ...kept, enabled: true }
}

type Contexts = Effect.Success<ReturnType<typeof stageContexts>>
export type EnableContext = Contexts[number] | undefined

/** Histories switched on with Main. A persistent Writer can coexist with per-turn stages
 * that still need the ordinary story pass. All per-turn stages share that single pass. */
export const enableFollowers = (main: ChatState, contexts: Contexts): EnableContext[] => {
  if (main.lcm?.enabled) return []
  const followers: EnableContext[] = contexts.filter(
    (c) => c.stageId && c.stage.continuity === "persistent" && stageLcmFields(main, c.stageId)?.enabled === undefined
  )
  if (
    contexts.some((c) => !c.stageId && c.stage.continuity === "persistent") &&
    contexts.some((c) => c.stage.continuity !== "persistent")
  )
    followers.push(undefined)
  return followers
}
