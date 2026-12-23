// The composer's drafts (@dreamspan/shared/composerApi.ts): one per fork of a chat, on the
// draft store every text field shares (ARCHITECTURE §3.10). A closing page sends its unsaved
// text to POST /library/drafts with the editors' (importer/routes.ts).
import { type AppApi, CurrentUser } from "@dreamspan/shared/api.ts"
import { ComposerLibraryApi, TextTooLong } from "@dreamspan/shared/composerApi.ts"
import { composerKey } from "@dreamspan/shared/drafts.ts"
import { Effect } from "effect"
import { CacheWarmth } from "../chat/CacheWarmth.ts"
import { ChatHub } from "../chat/ChatHub.ts"
import { Reader, Writer } from "../db/Database.ts"
import { AppConfig } from "../config.ts"
import { WorkshopFiles } from "../files/WorkshopFiles.ts"
import { MediaHolds } from "../importer/MediaHolds.ts"
import { discardMedia } from "../importer/mediaFiles.ts"
import { internal } from "./internal.ts"

export const makeComposerHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const hub = yield* ChatHub
  const warmth = yield* CacheWarmth
  const { dataDir } = yield* AppConfig
  const { quota } = yield* WorkshopFiles
  const { pending } = yield* MediaHolds

  const userId = Effect.map(CurrentUser, (user) => user.id)

  const handlers = {
    // Only for a live chat of the caller's: a draft is never more than its chat. A composer
    // already there is read in a reader; only a new one, or a copy, takes the writer.
    OpenComposer: ({ chatId, forkId, copyFrom }) =>
      Effect.gen(function* () {
        const id = yield* userId
        if (copyFrom === undefined) {
          const chat = yield* reader.GetChat({ userId: id, chatId })
          const there = yield* reader.GetDraft({ userId: id, key: composerKey(chatId, forkId ?? chat.currentForkId) })
          if (there !== null) return there
        }
        return yield* writer.OpenComposer({ userId: id, chatId, forkId, copyFrom: copyFrom ?? null })
      }).pipe(internal("OpenComposer")),

    AppendComposer: (payload) =>
      Effect.flatMap(userId, (id) => writer.AppendComposer({ userId: id, ...payload })).pipe(
        Effect.catchTag("DraftTooLarge", ({ length, max }) => Effect.fail(new TextTooLong({ length, max }))),
        internal("AppendComposer")
      ),

    SaveComposer: (payload) =>
      Effect.flatMap(userId, (id) => writer.SaveComposer({ userId: id, ...payload })).pipe(
        Effect.catchTag("DraftTooLarge", ({ length, max }) => Effect.fail(new TextTooLong({ length, max }))),
        internal("SaveComposer")
      ),

    ComposerHistory: ({ chatId, draftId, limit }) =>
      Effect.flatMap(userId, (id) => reader.ComposerHistory({ userId: id, chatId, draftId, limit })).pipe(
        internal("ComposerHistory")
      ),

    RestoreComposer: (payload) =>
      Effect.flatMap(userId, (id) => writer.RestoreComposer({ userId: id, ...payload })).pipe(
        internal("RestoreComposer")
      ),

    GetComposerImages: (payload) =>
      Effect.flatMap(userId, (id) => reader.GetComposerImages({ userId: id, ...payload })).pipe(
        internal("GetComposerImages")
      ),
    SetComposerImage: (payload) =>
      Effect.gen(function* () {
        const id = yield* userId
        const { image, discardedHash, removedStaged } = yield* writer.SetComposerImage({ userId: id, ...payload })
        if (discardedHash)
          yield* discardMedia(
            dataDir,
            discardedHash,
            Effect.suspend(() =>
              pending.has(discardedHash) ? Effect.succeed(true) : reader.IsMediaRecorded({ sha256: discardedHash })
            )
          )
        if (removedStaged) yield* quota.measure(id, true)
        yield* warmth.refreshUser(id)
        return image
      }).pipe(Effect.uninterruptible, internal("SetComposerImage")),
    GetComposerChoice: ({ chatId, draftId }) =>
      Effect.flatMap(userId, (id) => reader.GetComposerChoice({ userId: id, chatId, draftId })).pipe(
        internal("GetComposerChoice")
      ),

    // Every tab of the chat shows the composer's speaker as it is now (ST-GRIPES D8).
    SetComposerChoice: (payload) =>
      Effect.flatMap(userId, (id) => writer.SetComposerChoice({ userId: id, ...payload })).pipe(
        Effect.tap((choice) => Effect.sync(() => hub.publish(payload.chatId, { _tag: "ComposerChoice", choice }))),
        internal("SetComposerChoice")
      )
  } satisfies Partial<Parameters<typeof AppApi.of>[0]>
  return handlers
})

/** A workshop composer's library items (spec/WORKSHOP-CARDS.md §4.4), a group of its own. */
export const makeComposerLibraryHandlers = Effect.gen(function* () {
  const reader = yield* Reader
  const writer = yield* Writer
  const userId = Effect.map(CurrentUser, (user) => user.id)
  return {
    GetComposerLibrary: (payload) =>
      Effect.flatMap(userId, (id) => reader.GetComposerLibrary({ userId: id, ...payload })).pipe(
        internal("GetComposerLibrary")
      ),
    SetComposerLibrary: (payload) =>
      Effect.flatMap(userId, (id) => writer.SetComposerLibrary({ userId: id, ...payload })).pipe(
        internal("SetComposerLibrary")
      )
  } satisfies Parameters<typeof ComposerLibraryApi.of>[0]
})
