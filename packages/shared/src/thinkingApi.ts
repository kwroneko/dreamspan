// Thinking controls, thinking-preservation settings, turn reminders, and provider-native
// compactions, in a group of their own: AppCoreApi is at TypeScript's instantiation depth (TS2589).
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { ChatId, EntityId, ForkId, PathEntry, SlotId, ThinkingPart, VersionId } from "./chat.ts"
import { NotFound, ServerError } from "./errors.ts"
import { ProviderCompactionView, ThinkingPreservationChange, TurnReminder } from "./thinkingPreservation.ts"

export class ThinkingApi extends RpcGroup.make(
  /**
   * Hides a version's thinking from the model in fork `forkId` (absent or null: the fork
   * through its message), or sends it again: the provider's reasoning, or the thinking captured
   * from the reply by the preset's tags. It stays on the message, marked, and isn't sent in any
   * later request. Each version has its own; like any edit it never starts a generation.
   * Returns the message as that fork shows it.
   */
  Rpc.make("SetThinkingHidden", {
    payload: {
      versionId: VersionId,
      part: ThinkingPart,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      hidden: Schema.Boolean
    },
    success: PathEntry,
    error: Schema.Union([NotFound, ServerError])
  }),
  /** Updates this chat's thinking-preservation & context-discipline settings (`thinking.settings`). */
  Rpc.make("ChangeThinkingSettings", {
    payload: { chatId: ChatId, forkId: Schema.optionalKey(Schema.NullOr(ForkId)), change: ThinkingPreservationChange },
    success: Schema.Void,
    error: Schema.Union([NotFound, ServerError])
  }),
  /** Lists immutable per-turn reminders persisted along the active branch path. */
  Rpc.make("ListTurnReminders", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      leafSlotId: Schema.optionalKey(Schema.NullOr(SlotId)),
      stageId: Schema.optionalKey(Schema.String)
    },
    success: Schema.Array(TurnReminder),
    error: Schema.Union([NotFound, ServerError])
  }),
  /** Lists valid provider-native compactions along the active branch path (Summaries UI). */
  Rpc.make("ListProviderCompactions", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      leafSlotId: Schema.optionalKey(Schema.NullOr(SlotId)),
      stageId: Schema.optionalKey(Schema.String)
    },
    success: Schema.Array(ProviderCompactionView),
    error: Schema.Union([NotFound, ServerError])
  }),
  /** Converts a readable signed provider compaction into a normal editable LCM summary (strips signature). */
  Rpc.make("ConvertProviderCompaction", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      leafSlotId: Schema.optionalKey(Schema.NullOr(SlotId)),
      compactionId: Schema.String,
      /** The persistent agent it was made for (`stage.id`); absent or "": the Writer. */
      stageId: Schema.optionalKey(Schema.String)
    },
    success: Schema.Struct({ summaryId: Schema.String, revisionId: Schema.String }),
    error: Schema.Union([NotFound, ServerError])
  }),
  /** Moves an active depth-placed note to tail placement (`{ mode: "tail", role }`) for Thinking Health CTA. */
  Rpc.make("MoveNoteToTail", {
    payload: { chatId: ChatId, entityId: EntityId },
    success: Schema.Void,
    error: Schema.Union([NotFound, ServerError])
  })
) {}
