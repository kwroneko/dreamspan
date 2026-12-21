// The history browser's reads (@dreamspan/shared/agentHistoryApi.ts): nothing here writes.
import type { HistoryRange } from "@dreamspan/shared/agentHistoryApi.ts"
import { CurrentUser } from "@dreamspan/shared/api.ts"
import type { ChatId, EntityId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import { Effect } from "effect"
import { Reader } from "../db/Database.ts"
import { internal } from "./internal.ts"

interface Branch {
  readonly chatId: ChatId
  readonly viewer?: EntityId
  readonly forkId?: ForkId | null
}
interface AttemptInput extends Branch {
  readonly stageId: string
  readonly slotId: SlotId
  readonly versionId: VersionId
  readonly rolloutId?: string
}

export const makeAgentHistoryHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const userId = Effect.map(CurrentUser, (u) => u.id)
  return {
    ListHistoryAgents: ({ forkId, ...input }: Branch) =>
      Effect.flatMap(userId, (id) => reader.RanAgents({ ...input, userId: id, forkId: forkId ?? null })).pipe(
        internal("ListHistoryAgents")
      ),
    ReadAgentHistory: ({ forkId, ...input }: Branch & { readonly stageId: string; readonly range: HistoryRange }) =>
      Effect.flatMap(userId, (id) => reader.ReadAgentHistory({ ...input, userId: id, forkId: forkId ?? null })).pipe(
        internal("ReadAgentHistory")
      ),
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
