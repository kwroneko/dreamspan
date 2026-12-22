// A chat's own notes, changed by its workshop as their editor changes them (spec/WORKSHOP-CARDS.md
// §2.1): an edit is one branch's, from its latest message on; a delete takes the note out of every
// branch, into the bin. The database worker checks, saves and records each with its Undo
// (`ReviseChatNote`, `DeleteChatNote`), and the chat's open tabs read their notes again.
import { CurrentUser } from "@dreamspan/shared/api.ts"
import { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import { HistoryRejected } from "@dreamspan/shared/historyApi.ts"
import { RefId, RevisionId } from "@dreamspan/shared/library.ts"
import { Effect, Schema } from "effect"
import { CacheWarmth } from "../chat/CacheWarmth.ts"
import { ChatHub } from "../chat/ChatHub.ts"
import { makeCommand, type Command } from "../commands.ts"
import { Writer } from "../db/Database.ts"
import type { Registry } from "../registry.ts"
import { OperationCall } from "./operations.ts"

const refuse = (message: string) => new HistoryRejected({ message })

export const installChatNoteCommands = (commands: Registry<Command>) =>
  Effect.gen(function* () {
    // The writer itself: the calls below are already the receipted workshop operation.
    const writer = yield* Writer
    const hub = yield* ChatHub
    const warmth = yield* CacheWarmth
    const run = (operation: "ReviseChatNote" | "DeleteChatNote", payload: { readonly chatId: ChatId }) =>
      Effect.gen(function* () {
        const call = yield* OperationCall
        const { id: userId } = yield* CurrentUser
        if (!call) return yield* refuse("This command needs a workshop call.")
        const done = yield* writer
          .RunWorkshopOperation({ ...call, userId, operation, payload: { ...payload, userId } })
          .pipe(
            Effect.mapError((error) =>
              refuse(
                error._tag === "EffectUndoRefused"
                  ? error.message
                  : error._tag === "InvalidDocument"
                    ? error.problems.join("; ")
                    : error._tag === "NotFound"
                      ? "That note is no longer there. Read the chat's notes again."
                      : "The note could not be saved. Try again."
              )
            )
          )
        hub.publish(payload.chatId, { _tag: "State" })
        yield* warmth.refreshUser(userId, operation === "DeleteChatNote")
        return done
      })
    yield* commands.register(
      makeCommand({
        id: "chat.note.revise",
        description: "Replace the text of a chat's own note on one branch, from its latest message on.",
        input: Schema.Struct({
          chatId: ChatId,
          forkId: Schema.NullOr(ForkId),
          slotId: Schema.NullOr(SlotId),
          refId: RefId,
          revisionId: RevisionId,
          content: Schema.String
        }),
        output: Schema.Unknown,
        execute: (input) => run("ReviseChatNote", input)
      })
    )
    yield* commands.register(
      makeCommand({
        id: "chat.note.delete",
        description: "Move a chat's own note to the bin, out of every branch.",
        input: Schema.Struct({ chatId: ChatId, refId: RefId }),
        output: Schema.Unknown,
        execute: (input) => run("DeleteChatNote", input)
      })
    )
  })
