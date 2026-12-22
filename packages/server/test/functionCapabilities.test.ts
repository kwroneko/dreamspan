// What a workshop's capability list says of the function library (spec/JAVASCRIPT.md §9): its row is
// there while the workshop's turns use JavaScript, asks first, and changes with nothing else.
import { assert, describe, it } from "@effect/vitest"
import type { ChatId } from "@dreamspan/shared/chat.ts"
import type { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import { Effect } from "effect"
import { client, outcome, serverLayer, testConfig } from "./support/config.ts"
import { tempDir } from "./support/tempDir.ts"

const FUNCTIONS = "library.functions"
const server = (javaScriptTools: boolean) =>
  serverLayer(testConfig({ dataDir: tempDir("function-capabilities"), javaScriptTools }))

const rowsOf = (chatId: ChatId) =>
  Effect.gen(function* () {
    const rows = yield* (yield* client()).ListWorkshopCapabilities({ chatId })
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
