// Cardex Blind Roulette: SourceRandom (native /api/v1/random + 404 fallback), starting a blind
// chat while hiding its newly adopted card from library/search/archive lists, explicit Reveal,
// and companion-binning + restoring an unrevealed blind chat without spoiling the character's name.
import { afterAll, assert, describe, layer } from "@effect/vitest"
import { emptySourceQuery, remoteEntityId } from "@dreamspan/shared/cardSources.ts"
import { Effect } from "effect"
import * as CardSources from "../src/sources/CardSources.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { fakeCardexAdapter, startFakeCardex } from "./support/fakeCardex.ts"

const archive = await startFakeCardex({ cards: 40 })
afterAll(() => archive.close())

const alice = { "Remote-User": "blind-alice" }
const config = testConfig({ authMode: "proxy" })
const functionalRate = { perSecond: 10, burst: 1000 }
const sources = CardSources.layerWith({
  adapters: [{ ...fakeCardexAdapter(archive), rate: functionalRate }]
})
const testServer = serverLayer(config, undefined, undefined, sources)

describe("Cardex Blind Roulette", () => {
  layer(testServer, { timeout: 60_000 })("random rolling and blind chat lifecycle", (it) => {
    it.effect("SourceRandom rolls characters via /api/v1/random, skips lorebooks & excludes seen ids", () =>
      Effect.gen(function* () {
        archive.reset()
        const api = yield* client(alice)
        yield* api.Whoami()

        const batch = yield* api.SourceRandom({
          sourceId: "cardex",
          query: emptySourceQuery,
          count: 8,
          hasGreeting: true,
          skipHeld: true,
          exclude: []
        })
        assert.isAbove(batch.items.length, 0)
        for (const item of batch.items) {
          assert.notStrictEqual(item.kind, "lorebook")
          assert.isUndefined(item.held)
        }

        const excluded = batch.items.map((item) => item.remoteId)
        const nextBatch = yield* api.SourceRandom({
          sourceId: "cardex",
          query: emptySourceQuery,
          count: 8,
          hasGreeting: true,
          skipHeld: true,
          exclude: excluded
        })
        for (const item of nextBatch.items) {
          assert.notInclude(excluded, item.remoteId)
        }
      })
    )

    it.effect("SourceRandom falls back cleanly to /api/v1/search when /api/v1/random returns 404", () =>
      Effect.gen(function* () {
        archive.reset()
        archive.failNext(404)
        const api = yield* client(alice)
        const batch = yield* api.SourceRandom({
          sourceId: "cardex",
          query: emptySourceQuery,
          count: 5,
          hasGreeting: false,
          skipHeld: false
        })
        assert.isAbove(batch.items.length, 0)
        for (const item of batch.items) {
          assert.notStrictEqual(item.kind, "lorebook")
        }
      })
    )

    it.effect("blind chat hides adopted card everywhere until explicitly revealed", () =>
      Effect.gen(function* () {
        archive.reset()
        const api = yield* client(alice)
        const rolled = yield* api.SourceRandom({
          sourceId: "cardex",
          query: emptySourceQuery,
          count: 5,
          hasGreeting: true,
          skipHeld: true
        })
        const picked = rolled.items[0]!
        // Opening for roulette passes recordRecent: false so it does not spoil Recent.
        const forChat = yield* api.SourceCardForChat({
          sourceId: "cardex",
          remoteId: picked.remoteId,
          recordRecent: false
        })
        const recentBefore = yield* api.ListRecentRemote({ sourceId: "cardex" })
        assert.isFalse(recentBefore.some((r) => r.remoteId === picked.remoteId))

        // Start a blind chat with the rolled card.
        const placeholder = remoteEntityId("cardex", picked.remoteId)
        const started = yield* api.StartChat({
          cards: [placeholder],
          persona: null,
          greeting: 0,
          blind: { hideIdentity: true },
          first: { _tag: "Send", content: "Hello mystery character!", speakerEntityId: null }
        })
        const adoptedId = started.adopted?.find((c) => c.placeholder === placeholder)?.entityId
        assert.isDefined(adoptedId)

        // Blind chat is recorded in GetBlindChats.
        const blindMap = yield* api.GetBlindChats()
        assert.isDefined(blindMap[started.chat.id])
        assert.strictEqual(blindMap[started.chat.id]!.entityId, adoptedId)
        assert.isTrue(blindMap[started.chat.id]!.ownedCard)
        assert.isTrue(blindMap[started.chat.id]!.hideIdentity)

        // The newly adopted card must be hidden from all library / shell / search / archive reads.
        const shell = yield* api.GetShellCards()
        assert.isFalse(shell.cards.some((c) => c.card.entityId === adoptedId))
        const cards = yield* api.ListCards()
        assert.isFalse(cards.some((c) => c.entityId === adoptedId))
        const library = yield* api.ListLibrary({ kind: "card" })
        assert.isFalse(library.some((c) => c.entityId === adoptedId))
        const archiveList = yield* api.ListArchiveCandidates({ criteria: {} })
        assert.isFalse(archiveList.some((c) => c.entityId === adoptedId))
        const search = yield* api.SearchCardText({
          text: forChat.card.greetings[0]?.slice(0, 12) || forChat.card.card.name,
          parts: ["description", "first_mes"]
        })
        assert.isFalse(search.some((m) => m.entityId === adoptedId))

        // Chat starts titled "Blind chat" so no surface leaks the character's name.
        assert.strictEqual(started.chat.title, "Blind chat")

        // Explicitly revealing makes the card visible, clears blind state, and updates the default title.
        const revealed = yield* api.RevealBlindChat({ chatId: started.chat.id })
        assert.isTrue(revealed.revealed)
        assert.strictEqual(revealed.entityId, adoptedId)

        const blindAfter = yield* api.GetBlindChats()
        assert.isUndefined(blindAfter[started.chat.id])
        const shellAfter = yield* api.GetShellCards()
        assert.isTrue(shellAfter.cards.some((c) => c.card.entityId === adoptedId))
        const chatAfter = yield* api.GetChat({ chatId: started.chat.id })
        assert.notStrictEqual(chatAfter.title, "Blind chat")
        assert.include(chatAfter.title, forChat.card.card.name)
      })
    )

    it.effect(
      "deleting an unrevealed blind chat companion-bins its card under a non-spoiler title and restores both",
      () =>
        Effect.gen(function* () {
          archive.reset()
          const api = yield* client(alice)
          const rolled = yield* api.SourceRandom({
            sourceId: "cardex",
            query: emptySourceQuery,
            count: 5,
            hasGreeting: true,
            skipHeld: true
          })
          const picked = rolled.items[0]!
          const placeholder = remoteEntityId("cardex", picked.remoteId)
          yield* api.SourceCardForChat({
            sourceId: "cardex",
            remoteId: picked.remoteId,
            recordRecent: false
          })

          const started = yield* api.StartChat({
            cards: [placeholder],
            persona: null,
            greeting: 0,
            blind: { hideIdentity: true },
            first: { _tag: "Send", content: "Testing delete before reveal", speakerEntityId: null }
          })
          const adoptedId = started.adopted?.find((c) => c.placeholder === placeholder)?.entityId
          assert.isDefined(adoptedId)

          // Delete the unrevealed blind chat.
          const binned = yield* api.DeleteChat({ chatId: started.chat.id })
          assert.strictEqual(binned.title, "Blind chat")

          // The bin lists the chat as "Blind chat" and hides its companion card as a separate entry.
          const binItems = yield* api.ListBin({ limit: 50, before: null })
          assert.isTrue(binItems.some((item) => item.id === binned.id && item.title === "Blind chat"))
          assert.isFalse(binItems.some((item) => item.targetId === adoptedId))

          // The unrevealed card still does not appear in the library.
          const cardsWhileBinned = yield* api.ListCards()
          assert.isFalse(cardsWhileBinned.some((c) => c.entityId === adoptedId))

          // Restoring the bin item restores both the chat and the companion card (still blind).
          yield* api.RestoreBinItem({ itemId: binned.id })
          const blindRestored = yield* api.GetBlindChats()
          assert.isDefined(blindRestored[started.chat.id])
          const cardsWhileStillBlind = yield* api.ListCards()
          assert.isFalse(cardsWhileStillBlind.some((c) => c.entityId === adoptedId))

          // Revealing after restore makes the card appear in the library.
          yield* api.RevealBlindChat({ chatId: started.chat.id })
          const cardsAfterReveal = yield* api.ListCards()
          assert.isTrue(cardsAfterReveal.some((c) => c.entityId === adoptedId))
        })
    )
  })
})
