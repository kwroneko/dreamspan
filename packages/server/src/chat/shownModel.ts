// Regeneration and Continue use the current branch choice even on an earlier message.
import type { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { type FoldableEvent, foldState } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import type { GenerationDefaults } from "@dreamspan/shared/generation.ts"

export interface ShownModel {
  readonly connection: ConnectionId
  readonly model: ModelId
}

/** Resolve the default here too, including a chat binding the user cleared. */
export const shownModel = <E>(
  reader: {
    readonly GetGenerationDefaults: (payload: { readonly userId: UserId }) => Effect.Effect<GenerationDefaults, E>
    readonly StateEventsAt: (payload: {
      readonly userId: UserId
      readonly chatId: ChatId
      readonly slotId: SlotId | null
      readonly forkId: ForkId | null
      readonly reply: true
    }) => Effect.Effect<ReadonlyArray<FoldableEvent>, E>
  },
  at: { readonly userId: UserId; readonly chatId: ChatId; readonly slotId: SlotId; readonly forkId: ForkId | null }
): Effect.Effect<ShownModel | null, E> =>
  Effect.gen(function* () {
    const events = yield* reader.StateEventsAt({ ...at, reply: true })
    const binding = foldState(events).modelBindings[""]
    return binding
      ? { connection: binding.connection as ConnectionId, model: binding.model as ModelId }
      : (yield* reader.GetGenerationDefaults({ userId: at.userId })).model
  })
