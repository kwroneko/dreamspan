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

/** A turn by `speaker` that failed, with what went wrong, as a provider error leaves one. */
const failedTurn = (speaker: EntityId) =>
  new NewVersion({
    speakerEntityId: speaker,
    writer: "model",
    content: "",
    status: "failed",
    macroMode: "verbatim",
    origin: "generated",
    error: { class: "server", message: "The connection dropped." }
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

  it.live("lists no card the branch swapped out, and the character once, by the card its leave names", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup
        const first = yield* t.append(null, t.host.entityId)
        const second = yield* t.append(first.slotId, t.host.entityId)
        // Fork for this chat: Host's messages keep Host as their speaker; the branch plays the copy.
        const copy = yield* t.api.ForkCardForChat({
          chatId: t.chatId,
          forkId: t.forkId,
          slotId: second.slotId,
          entityId: t.host.entityId,
          name: "Host",
          nickname: "",
          characterVersion: "this chat"
        })
        const swapped = yield* t.castAt(second.slotId)
        assert.deepStrictEqual(swapped.participants, [copy.entityId])
        assert.isUndefined(swapped.pastMembers, "the swapped-out card isn't an earlier member")
        // Use another version: another swap, from the copy to another card of its family.
        const other = yield* t.api.ForkCard({ refId: copy.id, name: "Host", nickname: "", characterVersion: "older" })
        yield* t.api.ChangeCast({
          chatId: t.chatId,
          forkId: t.forkId,
          slotId: second.slotId,
          change: { _tag: "Swap", entityId: other.entityId, replaces: copy.entityId }
        })
        assert.isUndefined((yield* t.castAt(second.slotId)).pastMembers, "nor is any card on the way")
        // The character leaves. A leave is recorded on the card the branch swapped out, so the
        // swaps no longer apply: that card is listed, once, and Add to chat joins it, which the
        // branch's swaps make its replacement again.
        yield* t.event(second.slotId, "participant.leave", other.entityId)
        const left = yield* t.castAt(second.slotId)
        assert.deepStrictEqual(left.participants, [])
        assert.deepStrictEqual(left.pastMembers, [t.host.entityId])
        yield* t.api.ChangeCast({
          chatId: t.chatId,
          forkId: t.forkId,
          slotId: second.slotId,
          change: { _tag: "Join", entityId: t.host.entityId }
        })
        const back = yield* t.castAt(second.slotId)
        assert.deepStrictEqual(back.participants, [other.entityId])
        assert.isUndefined(back.pastMembers)
      })
    )
  )

  it.live("counts no author whose versions failed or were deleted on this branch", () =>
    run(
      Effect.gen(function* () {
        const t = yield* setup
        const failing = yield* t.card("Failing")
        const deleted = yield* t.card("Deleted")
        const swiped = yield* t.card("Swiped")
        const elsewhere = yield* t.card("Elsewhere")
        const first = yield* t.append(null, t.host.entityId)
        // Only a failed turn.
        const failed = yield* t.writer.AppendMessage({
          userId: t.userId,
          chatId: t.chatId,
          forkId: t.forkId,
          parentSlotId: first.slotId,
          branch: false,
          version: failedTurn(failing.entityId),
          commitDraft: null
        })
        // A message deleted on this branch: its reply stays.
        const gone = yield* t.append(failed.slotId, deleted.entityId)
        const after = yield* t.append(gone.slotId, t.host.entityId)
        // A swipe deleted on this branch, the message's other version kept.
        const swipe = yield* t.writer.AddVersion({
          userId: t.userId,
          slotId: after.slotId,
          forkId: t.forkId,
          version: new NewVersion({
            speakerEntityId: swiped.entityId,
            writer: "human",
            content: "Another take.",
            status: "complete",
            macroMode: "verbatim",
            origin: "user_written"
          }),
          select: false,
          commitDraft: null
        })
        // A message another branch deleted: still on this one's path, so it counts here.
        const kept = yield* t.append(after.slotId, elsewhere.entityId)
        const tip = yield* t.append(kept.slotId, t.host.entityId)
        const { fork } = yield* t.api.CreateFork({ chatId: t.chatId, fromForkId: t.forkId, atSlotId: tip.slotId })
        yield* t.api.DeleteMessage({ slotId: kept.slotId, forkId: fork.id })
        assert.deepStrictEqual((yield* t.castAt(tip.slotId)).pastMembers, [
          elsewhere.entityId,
          swiped.entityId,
          deleted.entityId
        ])
        assert.deepStrictEqual(
          (yield* t.castAt(tip.slotId, fork.id)).pastMembers,
          [swiped.entityId, deleted.entityId],
          "the branch that deleted it doesn't count its author"
        )
        yield* t.api.DeleteMessage({ slotId: gone.slotId, forkId: t.forkId })
        yield* t.api.DeleteVersion({ versionId: swipe.id, forkId: t.forkId })
        const cast = yield* t.castAt(tip.slotId)
        assert.deepStrictEqual(cast.pastMembers, [elsewhere.entityId], "failed and deleted authors aren't listed")
        // The branch made before those deletions keeps them: the deletions were the original's.
        assert.deepStrictEqual((yield* t.castAt(tip.slotId, fork.id)).pastMembers, [swiped.entityId, deleted.entityId])
      })
    )
  )
})
