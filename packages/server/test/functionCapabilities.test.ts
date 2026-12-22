// What a workshop's capability list says of the function library (spec/JAVASCRIPT.md §9): its row is
// there while the workshop's turns use JavaScript, asks first, and changes with nothing else.
import { assert, describe, it } from "@effect/vitest"
import { type ChatId, type ForkId, NewVersion } from "@dreamspan/shared/chat.ts"
import type { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import { Effect } from "effect"
import type { AppConfigShape } from "../src/config.ts"
import { Writer } from "../src/db/Database.ts"
import { client, outcome, serverLayer, testConfig } from "./support/config.ts"
import { tempDir } from "./support/tempDir.ts"

const FUNCTIONS = "library.functions"
const server = (javaScriptTools: boolean, more: Partial<AppConfigShape> = {}) =>
  serverLayer(testConfig({ dataDir: tempDir("function-capabilities"), javaScriptTools, ...more }))

const rowsOf = (chatId: ChatId, forkId?: ForkId) =>
  Effect.gen(function* () {
    const rows = yield* (yield* client()).ListWorkshopCapabilities({ chatId, ...(forkId ? { forkId } : {}) })
    const find = (id: string) => rows.find((row) => row.id === id)
    return { ids: rows.map((row) => row.id), functions: find(FUNCTIONS), write: find("library.write")! }
  })

describe("the function library among a workshop's capabilities", () => {
  it.live("is there while the workshop uses JavaScript, asks first, and takes nothing for granted", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const { id: chatId } = yield* api.CreateWorkshop({ title: "Synthetic workshop" })
      const mode = (next: JavaScriptMode | null) =>
        api.ChangeCast({ chatId, slotId: null, change: { _tag: "JavaScriptMode", mode: next } })

      // Before it exists, a workshop lists what it will offer.
      const pending = yield* api.ListNewWorkshopCapabilities({})
      assert.include(
        pending.find((row) => row.id === FUNCTIONS)!,
        { mode: "ask", chosen: false }
      )

      const on = yield* rowsOf(chatId)
      assert.include(on.functions!, { mode: "ask", defaultMode: "ask", chosen: false })
      assert.include(on.write.explanation, "JavaScript functions")

      // Off takes away that row alone, and what library.write says of functions; its mode is its own.
      yield* mode("off")
      const off = yield* rowsOf(chatId)
      assert.deepStrictEqual(
        off.ids,
        on.ids.filter((id) => id !== FUNCTIONS)
      )
      assert.notInclude(off.write.explanation, "JavaScript functions")
      assert.strictEqual(off.write.mode, on.write.mode)
      const refused = yield* outcome(api.SetWorkshopGrant({ chatId, capability: FUNCTIONS, mode: "allow" }))
      assert.include(JSON.stringify(refused), "GrantRefused")

      // Allowing one of the two never moves the other.
      yield* mode("only")
      yield* api.SetWorkshopGrant({ chatId, capability: "library.write", mode: "off" })
      assert.strictEqual((yield* rowsOf(chatId)).functions!.mode, "ask")
      yield* api.SetWorkshopGrant({ chatId, capability: FUNCTIONS, mode: "allow" })
      const both = yield* rowsOf(chatId)
      assert.strictEqual(both.functions!.mode, "allow")
      assert.strictEqual(both.write.mode, "off")

      // Inherited: the account's Off leaves it out as the workshop's own does.
      yield* mode(null)
      yield* api.ChangeGenerationDefaults({ change: { javaScript: "off" } })
      assert.isUndefined((yield* rowsOf(chatId)).functions)

      const story = yield* api.CreateChat({ title: "Synthetic story" })
      assert.deepStrictEqual((yield* rowsOf(story.id)).ids, [])
    }).pipe(Effect.provide(server(true)), Effect.scoped)
  )

  it.live("follows the branch shown, whichever is current, and grants for the whole workshop", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const writer = yield* Writer
      const { id: userId } = yield* api.Whoami()
      const workshop = yield* api.CreateWorkshop({ title: "Synthetic workshop" })
      const chatId = workshop.id
      const first = workshop.currentForkId!
      const { fork } = yield* api.CreateFork({
        chatId,
        fromForkId: first,
        atSlotId: workshop.activeLeafSlotId
      })
      const second = fork.id
      const tips = new Map([first, second].map((id) => [id, workshop.activeLeafSlotId]))
      // Each branch has a message of its own, where its mode is set: the other's end doesn't say it.
      const say = (forkId: ForkId, mode: JavaScriptMode) =>
        Effect.gen(function* () {
          const { slotId } = yield* writer.AppendMessage({
            userId,
            chatId,
            forkId,
            parentSlotId: tips.get(forkId) ?? null,
            branch: false,
            commitDraft: null,
            version: new NewVersion({
              speakerEntityId: null,
              writer: "human",
              content: "Synthetic message.",
              status: "complete",
              macroMode: "verbatim",
              origin: "user_written"
            })
          })
          tips.set(forkId, slotId)
          yield* api.ChangeCast({ chatId, forkId, slotId, change: { _tag: "JavaScriptMode", mode } })
        })
      const allow = (forkId?: ForkId) =>
        api.SetWorkshopGrant({ chatId, ...(forkId ? { forkId } : {}), capability: FUNCTIONS, mode: "allow" })
      const current = Effect.map(api.GetChat({ chatId }), (chat) => chat.currentForkId)

      for (const [shown, other] of [
        [first, second],
        [second, first]
      ] as const) {
        // `shown` uses JavaScript only and `other` is Off, while `other` is the chat's current one.
        yield* say(shown, "only")
        yield* say(other, "off")
        assert.strictEqual(yield* current, other)

        const on = yield* rowsOf(chatId, shown)
        assert.strictEqual(on.functions!.mode, "ask")
        assert.include(on.write.explanation, "JavaScript functions")
        // No branch named is the current one, as before.
        for (const off of [yield* rowsOf(chatId, other), yield* rowsOf(chatId)]) {
          assert.isUndefined(off.functions)
          assert.notInclude(off.write.explanation, "JavaScript functions")
        }

        assert.include(JSON.stringify(yield* outcome(allow(other))), "GrantRefused")
        assert.include(JSON.stringify(yield* outcome(allow())), "GrantRefused")
        assert.strictEqual((yield* rowsOf(chatId, shown)).functions!.mode, "ask")
        const granted = yield* allow(shown)
        assert.strictEqual(granted.find((row) => row.id === FUNCTIONS)?.mode, "allow")

        // The grant is the workshop's: it stands on the other branch once that uses JavaScript too.
        yield* say(other, "only")
        assert.strictEqual((yield* rowsOf(chatId, other)).functions!.mode, "allow")
        yield* api.SetWorkshopGrant({ chatId, forkId: other, capability: FUNCTIONS, mode: null })
        assert.strictEqual((yield* rowsOf(chatId, shown)).functions!.mode, "ask")
      }

      // Another chat's branch says nothing here, and grants nothing.
      const elsewhere = yield* api.CreateWorkshop({ title: "Another synthetic workshop" })
      const foreign = elsewhere.currentForkId!
      const read = yield* outcome(api.ListWorkshopCapabilities({ chatId, forkId: foreign }))
      assert.include(JSON.stringify(read), "NotFound")
      assert.include(JSON.stringify(yield* outcome(allow(foreign))), "NotFound")
      assert.strictEqual((yield* rowsOf(chatId, second)).functions!.mode, "ask")
    }).pipe(Effect.provide(server(true)), Effect.scoped)
  )

  it.live("is gone while the server can't run JavaScript, though its settings show", () =>
    Effect.gen(function* () {
      for (const more of [
        { javaScriptDisabled: true },
        // No room for one script: the runtime itself says no.
        { javaScript: { memoryMb: 256, totalMemoryMb: 300, activeSeconds: 15 } }
      ])
        yield* Effect.gen(function* () {
          const api = yield* client()
          const { id } = yield* api.CreateWorkshop({ title: "Synthetic workshop" })
          // Inherited, and asked for: neither can call a function now.
          for (const mode of [null, "only"] as const) {
            yield* api.ChangeCast({ chatId: id, slotId: null, change: { _tag: "JavaScriptMode", mode } })
            const rows = yield* rowsOf(id)
            assert.isUndefined(rows.functions)
            assert.notInclude(rows.write.explanation, "JavaScript functions")
          }
          assert.isUndefined((yield* api.ListNewWorkshopCapabilities({})).find((row) => row.id === FUNCTIONS))
        }).pipe(Effect.provide(server(true, more)), Effect.scoped)
    })
  )

  it.live("is never there while the server keeps JavaScript off", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const { id } = yield* api.CreateWorkshop({ title: "Synthetic workshop" })
      yield* api.ChangeCast({ chatId: id, slotId: null, change: { _tag: "JavaScriptMode", mode: "only" } })
      assert.isUndefined((yield* rowsOf(id)).functions)
      assert.isUndefined((yield* api.ListNewWorkshopCapabilities({})).find((row) => row.id === FUNCTIONS))
    }).pipe(Effect.provide(server(false)), Effect.scoped)
  )
})
