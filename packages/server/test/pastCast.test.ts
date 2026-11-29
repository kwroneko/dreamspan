// The Cast tab's "Earlier in this chat" (Cast.pastMembers): who wrote on the branch's path and
// is no longer in the cast, from the authored versions, never from join/leave events alone.
import { assert, describe, it } from "@effect/vitest"
import { type EntityId, type ForkId, NewVersion, type SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { Effect } from "effect"
import { Generator } from "../src/chat/Generator.ts"
import { Writer } from "../src/db/Database.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { cardDoc } from "./support/docs.ts"

const setup = Effect.gen(function* () {
  const api = yield* client()
  const writer = yield* Writer
  const userId = (yield* api.Whoami()).id as UserId
  const card = (name: string) =>
    writer.CreateEntity({
      userId,
      kind: "card",
      label: name,
      subtitle: "",
      doc: cardDoc(name),
      schemaVersion: 1,
      origin: "user",
      sourcePath: null
    })
  const host = yield* card("Host")
  const chat = yield* writer.CreateChat({
    userId,
    kind: "rp",
    status: "active",
    title: "Synthetic story",
    participants: [host.entityId],
    greeting: null
  })
  const forkId = chat.currentForkId as ForkId
  const append = (parentSlotId: SlotId | null, speaker: EntityId, fork = forkId, branch = false) =>
    writer.AppendMessage({
      userId,
      chatId: chat.id,
      forkId: fork,
      parentSlotId,
      branch,
      version: new NewVersion({
        speakerEntityId: speaker,
        writer: "human",
        content: "A synthetic turn.",
        status: "complete",
        macroMode: "verbatim",
        origin: "user_written"
      }),
      commitDraft: null
    })
  const event = (slotId: SlotId, key: "participant.join" | "participant.leave", entity: EntityId) =>
    writer.AddStateEvent({
      userId,
      chatId: chat.id,
      forkId,
      slotId,
      versionId: null,
      scope: null,
      data: { key, value: { entity } }
    })
  const castAt = (slotId: SlotId, fork = forkId) => api.GetCast({ chatId: chat.id, forkId: fork, slotId })
  return { api, writer, userId, card, host, chatId: chat.id, forkId, append, event, castAt }
})

const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(serverLayer(testConfig(), Generator.none)))

describe("past cast members", () => {
  it.live("lists a former persona and a character who left after writing, latest first, with their cards", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup
        const ada = yield* t.card("Ada")
        const bo = yield* t.card("Bo")
        const wren = yield* t.card("Wren")
        const quiet = yield* t.card("Quiet")
        yield* t.writer.SetEntityTags({ userId: t.userId, entityId: ada.entityId, tags: ["persona"] })
        yield* t.writer.SetEntityTags({ userId: t.userId, entityId: bo.entityId, tags: ["persona"] })
        const first = yield* t.append(null, t.host.entityId)
        yield* t.api.ChangeCast({
          chatId: t.chatId,
          forkId: t.forkId,
          slotId: first.slotId,
          change: { _tag: "Persona", entityId: ada.entityId }
        })
        const byAda = yield* t.append(first.slotId, ada.entityId)
        // Wren joins, writes, leaves; Quiet joins and leaves without a word.
        yield* t.event(byAda.slotId, "participant.join", wren.entityId)
        yield* t.event(byAda.slotId, "participant.join", quiet.entityId)
        const byWren = yield* t.append(byAda.slotId, wren.entityId)
        yield* t.event(byWren.slotId, "participant.leave", wren.entityId)
        yield* t.event(byWren.slotId, "participant.leave", quiet.entityId)
        yield* t.api.ChangeCast({
          chatId: t.chatId,
          forkId: t.forkId,
          slotId: byWren.slotId,
          change: { _tag: "Persona", entityId: bo.entityId }
        })
        const byBo = yield* t.append(byWren.slotId, bo.entityId)
        const cast = yield* t.castAt(byBo.slotId)
        assert.deepStrictEqual(cast.playedByMe, [bo.entityId])
        assert.deepStrictEqual(cast.pastMembers, [wren.entityId, ada.entityId])
        const names = new Map(cast.cards.map((c) => [c.entityId as string, c.name]))
        assert.strictEqual(names.get(ada.entityId), "Ada")
        assert.strictEqual(names.get(wren.entityId), "Wren")
        // GetCasts, the per-message casts, doesn't read it.
        const [positional] = yield* t.api.GetCasts({ chatId: t.chatId, forkId: t.forkId, slotIds: [byBo.slotId] })
        assert.isUndefined(positional!.pastMembers)

        // Back in the chat, she isn't earlier any more.
        yield* t.api.ChangeCast({
          chatId: t.chatId,
          forkId: t.forkId,
          slotId: byBo.slotId,
          change: { _tag: "Join", entityId: ada.entityId }
        })
        assert.deepStrictEqual((yield* t.castAt(byBo.slotId)).pastMembers, [wren.entityId])
      })
    )
  )

  it.live("follows the branch's path and needs no join event", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup
        const stray = yield* t.card("Stray")
        const first = yield* t.append(null, t.host.entityId)
        // An author never in the cast (an import's speaker by its card, say).
        const byStray = yield* t.append(first.slotId, stray.entityId)
        assert.deepStrictEqual((yield* t.castAt(byStray.slotId)).pastMembers, [stray.entityId])
        const { fork } = yield* t.api.CreateFork({ chatId: t.chatId, fromForkId: t.forkId, atSlotId: first.slotId })
        const other = yield* t.append(first.slotId, t.host.entityId, fork.id, true)
        const branched = yield* t.castAt(other.slotId, fork.id)
        assert.isUndefined(branched.pastMembers, "a branch made before the message doesn't list its author")
      })
    )
  )
})
