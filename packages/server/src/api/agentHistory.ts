// The history browser's reads (@dreamspan/shared/agentHistoryApi.ts): nothing here writes.
import type { HistoryAgent, HistoryRange } from "@dreamspan/shared/agentHistoryApi.ts"
import { CurrentUser } from "@dreamspan/shared/api.ts"
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { RevisionId } from "@dreamspan/shared/library.ts"
import { type FoldableEvent, foldState } from "@dreamspan/shared/state.ts"
import { planWorkflowStages } from "@dreamspan/shared/workflowResolution.ts"
import { Effect } from "effect"
import { legacyPhaseForStage } from "../agent/workflowEngine.ts"
import { Reader } from "../db/Database.ts"
import { internal } from "./internal.ts"

interface Branch {
  readonly chatId: ChatId
  readonly forkId?: ForkId | null
}
interface AttemptInput extends Branch {
  readonly stageId: string
  readonly slotId: SlotId
  readonly versionId: VersionId
  readonly rolloutId?: string
}

const position = { prep: "upstream", write: "reply", post: "downstream", sidecar: "background" } as const

export const makeAgentHistoryHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const userId = Effect.map(CurrentUser, (u) => u.id)
  return {
    ListHistoryAgents: ({ chatId, forkId }: Branch) =>
      Effect.gen(function* () {
        const id = yield* userId
        const recordedHere = yield* reader.RanAgents({ userId: id, chatId, forkId: forkId ?? null })
        const ran = new Map(recordedHere.agents.map((a) => [a.stageId, a]))
        const at = yield* reader.StateAtDisplayPosition({
          userId: id,
          chatId,
          slotId: recordedHere.tip,
          forkId: forkId ?? null
        })
        const state = foldState(at.events as unknown as ReadonlyArray<FoldableEvent>)
        const binding = state.workflowBinding
        // Names, order and settings only: what the stages' models and presets resolve to doesn't matter here.
        const plan = yield* reader
          .ReadStoryWorkflow({
            userId: id,
            ...(binding
              ? {
                  workflowBinding: {
                    ref: binding.ref,
                    ...(binding.revision ? { revision: binding.revision as RevisionId } : {})
                  }
                }
              : {})
          })
          .pipe(
            Effect.flatMap((workflow) =>
              Effect.try({ try: () => planWorkflowStages(workflow.doc), catch: () => null })
            ),
            // A deleted or invalid workflow leaves the agents that ran.
            Effect.orElseSucceed(() => null)
          )
        const current = Object.values(plan?.byId ?? {}).map(({ stage }): HistoryAgent => {
          const stageId = stage.kind === "reply" ? "" : stage.id
          const recorded = ran.get(stageId)
          return {
            stageId,
            name: stage.name,
            position: position[legacyPhaseForStage(plan!, stage.id)],
            continuity: stage.continuity ?? "per_turn",
            persistentFrom: recorded?.persistentFrom ?? null,
            last: recorded?.last ?? null
          }
        })
        const order = ["upstream", "reply", "downstream", "background"]
        current.sort((a, b) => order.indexOf(a.position!) - order.indexOf(b.position!))
        const known = new Set(current.map((a) => a.stageId))
        const reply: HistoryAgent = {
          stageId: "",
          name: "Reply",
          position: "reply",
          continuity: null,
          persistentFrom: null,
          last: null
        }
        const former = [...ran.values()].filter((a) => !known.has(a.stageId))
        return known.has("") || ran.has("") ? [...current, ...former] : [reply, ...current, ...former]
      }).pipe(internal("ListHistoryAgents")),
    ReadAgentHistory: ({
      chatId,
      forkId,
      stageId,
      range
    }: Branch & { readonly stageId: string; readonly range: HistoryRange }) =>
      Effect.flatMap(userId, (id) =>
        reader.ReadAgentHistory({ userId: id, chatId, forkId: forkId ?? null, stageId, range })
      ).pipe(internal("ReadAgentHistory")),
    ReadAgentHistoryTurn: ({ forkId, ...input }: AttemptInput) =>
      Effect.flatMap(userId, (id) =>
        reader.ReadAgentHistoryTurn({ ...input, userId: id, forkId: forkId ?? null })
      ).pipe(internal("ReadAgentHistoryTurn")),
    ReadAgentHistoryEvent: ({ forkId, ...input }: AttemptInput & { readonly eventId: string }) =>
      Effect.flatMap(userId, (id) =>
        reader.ReadAgentHistoryEvent({ ...input, userId: id, forkId: forkId ?? null })
      ).pipe(internal("ReadAgentHistoryEvent"))
  }
})
