// What a workshop beside a story can choose from (spec/WORKSHOP-CARDS.md §2.1): the workflows and
// models `list_chat_options` names, and that `change_chat` takes them as given. Synthetic data and a
// scripted loopback provider only.
import { assert, describe, it } from "@effect/vitest"
import { BUILTIN_WORKFLOWS, getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import { Effect } from "effect"
import { toolDataBody } from "../src/agent/toolData.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { besideStory, factsIn, type Step } from "./support/sideChat.ts"

interface Listed {
  readonly entries: ReadonlyArray<Record<string, unknown>>
  readonly remaining: number
  readonly nextOffset: number | null
  readonly note?: string
}
const listedIn = (text: string) => JSON.parse(toolDataBody(text)) as Listed
const list = (args: Record<string, unknown>): Step => ["list_chat_options", args]

describe("list_chat_options", () => {
  it.live("lists the models of the chat's picker by name, and nothing else of their connections", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { connection, model } = f.story
      const named = yield* f.api.AddUserModel({
        connectionId: connection.id,
        key: "vendor/second-1",
        overrides: { name: "Second Model" }
      })
      const hidden = yield* f.api.AddUserModel({ connectionId: connection.id, key: "hidden-1", overrides: {} })
      yield* f.api.SetModelHidden({ modelId: hidden.id, hidden: true })
      yield* f.api.AddUserModel({ connectionId: connection.id, key: "painter-1", overrides: { imageOnly: true } })
      const add = (name: string) =>
        f.api.CreateConnection({
          kind: "openai-chat",
          settings: {
            name,
            baseUrl: "http://127.0.0.1:9/secret-address/v1",
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null,
            proxyMode: "default"
          } as never,
          apiKey: "sk-secret-key-9876"
        })
      const spare = yield* add("Spare line")
      yield* f.api.AddUserModel({ connectionId: spare.id, key: "spare-1", overrides: {} })
      const off = yield* add("Switched off")
      yield* f.api.AddUserModel({ connectionId: off.id, key: "off-1", overrides: {} })
      yield* f.api.SetConnectionDisabled({ connectionId: off.id, disabled: true, expectedRowVersion: off.rowVersion })

      const workshop = yield* f.beside()
      const before = f.mock.requests().length
      const run = yield* f.reply(workshop, [
        list({ kind: "models" }),
        list({ kind: "models", query: "second" }),
        list({ kind: "models", limit: 1 }),
        list({ kind: "models", limit: 1, offset: 1 })
      ])
      assert.lengthOf(run.asked, 0)
      assert.isTrue(run.results.every((r) => !r.isError))
      const second = {
        connection: connection.id,
        connectionName: connection.name,
        model: named.id,
        name: "Second Model",
        key: "vendor/second-1"
      }
      const all = listedIn(run.results[0]!.text)
      const byModel = (rows: Listed["entries"]) =>
        [...rows].sort((a, b) => String(a.model).localeCompare(String(b.model)))
      const first = all.entries.find((row) => row.model === model.id)!
      assert.deepStrictEqual(
        byModel(all.entries),
        byModel([
          first,
          second,
          {
            connection: spare.id,
            connectionName: "Spare line",
            model: all.entries.find((r) => r.name === "spare-1")!.model,
            name: "spare-1"
          }
        ])
      )
      assert.deepStrictEqual(Object.keys(first).sort(), ["connection", "connectionName", "model", "name"])
      assert.notMatch(run.results.map((r) => r.text).join(), /secret|9876|127\.0\.0\.1|http/)
      assert.deepStrictEqual(listedIn(run.results[1]!.text), { entries: [second], remaining: 0, nextOffset: null })
      const [one, two] = [listedIn(run.results[2]!.text), listedIn(run.results[3]!.text)]
      assert.strictEqual(one.remaining, 2)
      assert.strictEqual(one.nextOffset, 1)
      assert.deepStrictEqual([...one.entries, ...two.entries], all.entries.slice(0, 2))
      // Only the workshop's own replies went out.
      assert.isTrue(
        f.mock
          .requests()
          .slice(before)
          .every((r) => r.path === "/v1/chat/completions")
      )

      const chosen = yield* f.reply(workshop, [
        [
          "change_chat",
          { chat: f.story.chat.id, change: { _tag: "Model", connection: second.connection, model: second.model } }
        ],
        [
          "change_chat",
          { chat: f.story.chat.id, change: { _tag: "Model", connection: "Spare line", model: "spare-1" } }
        ],
        [
          "change_chat",
          { chat: f.story.chat.id, change: { _tag: "Model", connection: connection.name, model: "Second Model" } }
        ]
      ])
      assert.deepStrictEqual(
        chosen.results.map((r) => r.isError),
        [false, false, false]
      )
      assert.strictEqual(factsIn(chosen.results[2]!.text).model.name, "Second Model")
      assert.include(yield* f.storyRequest, '"model":"vendor/second-1"')
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("lists the app's workflows freely, and the user's own once allowed", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const workshop = yield* f.beside()
      const free = yield* f.reply(workshop, [
        list({ kind: "workflows" }),
        list({ kind: "workflows", query: "ttrpg gm" })
      ])
      assert.lengthOf(free.asked, 0)
      const builtIn = listedIn(free.results[0]!.text)
      assert.deepStrictEqual(
        builtIn.entries.map((row) => row.id),
        BUILTIN_WORKFLOWS.map((entry) => entry.ref)
      )
      assert.deepStrictEqual(listedIn(free.results[1]!.text).entries[0]!.stages, [
        "Game Master",
        "Reply",
        "State Scribe"
      ])

      const own = yield* f.api.CreateWorkflow({ label: "House rules", doc: getBuiltinWorkflow("ttrpg-gm")!.doc })
      const declined = yield* f.reply(workshop, [list({ kind: "workflows" })])
      assert.lengthOf(declined.asked, 1)
      const without = listedIn(declined.results[0]!.text)
      assert.deepStrictEqual(without.entries, builtIn.entries)
      assert.include(without.note, "own workflows aren't listed")
      assert.notInclude(declined.results[0]!.text, "House rules")

      const allowed = yield* f.reply(workshop, [list({ kind: "workflows", query: "house" })], "allow")
      assert.lengthOf(allowed.asked, 1)
      const [row] = listedIn(allowed.results[0]!.text).entries
      assert.strictEqual(row!.id, own.id)
      assert.strictEqual(row!.name, "House rules")
      assert.include(row!.stages as ReadonlyArray<string>, "Game Master")
      const chosen = yield* f.reply(
        workshop,
        [["change_chat", { chat: f.story.chat.id, change: { _tag: "Workflow", ref: row!.id } }]],
        "allow"
      )
      assert.isFalse(chosen.results[0]!.isError, chosen.results[0]!.text)
      assert.strictEqual(factsIn(chosen.results[0]!.text).workflow!.id, own.id)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("looking never asks for Set up chats, and Off leaves it out", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      yield* f.api.CreateWorkflow({ label: "House rules", doc: getBuiltinWorkflow("ttrpg-gm")!.doc })
      const asking = yield* f.beside([
        { capability: "chats.setup", mode: "ask" },
        { capability: "library.presets", mode: "ask" }
      ])
      const models = yield* f.reply(asking, [list({ kind: "models" })])
      assert.lengthOf(models.asked, 0)
      assert.isFalse(models.results[0]!.isError, models.results[0]!.text)
      const looked = yield* f.reply(asking, [list({ kind: "workflows" })], "allow")
      assert.deepStrictEqual(
        looked.asked.map((a) => [a.capability, a.scoped?.line]),
        [["library.presets", "It wants to see your workflows, and to read what it finds."]]
      )
      assert.include(looked.results[0]!.text, "House rules")

      const off = yield* f.beside([{ capability: "chats.setup", mode: "off" }])
      const refused = yield* f.reply(off, [list({ kind: "models" })])
      assert.lengthOf(refused.asked, 0)
      assert.isTrue(refused.results[0]!.isError)
      assert.notInclude(refused.results[0]!.text, f.story.model.id)
      const { tools } = yield* f.api.GetRunTranscript({ versionId: refused.versionId })
      assert.isFalse(tools.some((tool) => tool.name === "list_chat_options"))
      // Turned off while the reply runs: the call itself refuses.
      const late = yield* f.beside()
      f.midReply(1, f.api.SetWorkshopGrant({ chatId: late.id, capability: "chats.setup", mode: "off" }))
      const cut = yield* f.reply(late, [list({ kind: "models" }), list({ kind: "models" })])
      assert.deepStrictEqual(
        cut.results.map((r) => r.isError),
        [false, true]
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
