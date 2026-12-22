// What a side chat's questions and cards say: names the user knows, in plain words, never the raw
// change. Through the real tools and the database worker, with synthetic data and a scripted
// loopback provider only.
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { exposedCastChanges } from "../src/agent/exposures/builtins.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { besideStory, type Grants, type Step } from "./support/sideChat.ts"

type Fixture = Effect.Success<typeof besideStory>
type Shown = {
  readonly title: string
  readonly rows: ReadonlyArray<{ readonly label: string; readonly value: string }>
}
const ASK: Grants = [
  { capability: "chats.setup", mode: "ask" },
  { capability: "settings", mode: "ask" },
  { capability: "library.presets", mode: "allow" },
  { capability: "library.lorebooks", mode: "allow" },
  { capability: "library.cards", mode: "allow" }
]
const changeOf = (f: Fixture, change: Record<string, unknown>): Step => [
  "change_chat",
  { chat: f.story.chat.id, change }
]
/** The card each call shows, checked for raw data. */
const cards = (f: Fixture, steps: ReadonlyArray<Step>, answer: "allow" | "deny" = "deny") =>
  Effect.gen(function* () {
    const run = yield* f.reply(yield* f.beside(ASK), steps, answer)
    assert.lengthOf(run.asked, steps.length, JSON.stringify(run.results))
    return run.asked.map((card): Shown => {
      const text = [card.title, ...card.rows.flatMap((row) => [row.label, row.value])].join("\n")
      assert.notMatch(text, /[{}[\]]|_tag|[0-9a-f]{8}-[0-9a-f]{4}-|undefined|null/, text)
      return { title: card.title, rows: card.rows.map(({ label, value }) => ({ label, value })) }
    })
  })

describe("a side chat's cards", () => {
  it.live("a question about a story names the story", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { title } = yield* f.api.GetChat({ chatId: f.story.chat.id })
      const own = yield* f.preset("Story preset", "STORY WORDS")
      yield* f.change({ _tag: "Preset", ref: own.id })
      const run = yield* f.reply(yield* f.beside(), [changeOf(f, { _tag: "DefaultPreset" })])
      assert.strictEqual(
        run.asked[0]!.scoped!.line,
        `It wants to change the setup of “${title}”, which lets it open the preset “Preset”.`
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("every change to a chat says what it does, in names", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const chat = `“${(yield* f.api.GetChat({ chatId: f.story.chat.id })).title}”`
      const card = (name: string) => f.api.CreateCard({ label: name, name })
      const wren = yield* card("Wren")
      yield* card("Mira")
      const book = yield* f.api.CreateLorebook({ label: "Harbour" })
      yield* f.change({ _tag: "Join", entityId: wren.entityId })
      yield* f.change({ _tag: "Preset", ref: f.story.preset.ref.id })
      yield* f.change({ _tag: "Model", connection: f.story.connection.id, model: f.story.model.id })
      yield* f.change({ _tag: "Workflow", ref: "builtin:ttrpg-gm" })
      const note = yield* f.api.CreateChatNote({ chatId: f.story.chat.id, title: "Weather", content: "Rain." })
      const said: Record<string, { readonly change: Record<string, unknown>; readonly card: Partial<Shown> }> = {
        Persona: { change: { entityId: "Mira" }, card: { title: `Play as “Mira” in ${chat}`, rows: [] } },
        Lorebook: {
          change: { ref: book.id, active: true },
          card: { title: `Switch on the lorebook “Harbour” in ${chat}`, rows: [] }
        },
        CardLorebook: {
          change: { entityId: "Wren", on: false },
          card: { title: `Switch off the own lorebook of “Wren” in ${chat}`, rows: [] }
        },
        AgentEnabled: { change: { on: true }, card: { title: `Turn on tools for replies in ${chat}`, rows: [] } },
        AgentTools: {
          change: { tools: ["roll_dice"] },
          card: { title: `Choose the tools for replies in ${chat}` }
        },
        CardsRotation: { change: { on: true }, card: { title: `Turn on card swap in ${chat}` } },
        ReplyOrder: {
          change: { order: "list" },
          card: { title: `Change who replies in ${chat}`, rows: [{ label: "Who replies", value: "List order" }] }
        },
        Join: { change: { entityId: "Mira" }, card: { title: `Add “Mira” to ${chat}`, rows: [] } },
        Leave: { change: { entityId: "Wren" }, card: { title: `Take “Wren” out of ${chat}`, rows: [] } },
        Swap: {
          change: { entityId: "Mira", replaces: "Wren" },
          card: { title: `Replace “Wren” with “Mira” in ${chat}`, rows: [] }
        },
        Note: { change: { note: note.id, active: true }, card: {} },
        Model: { change: { connection: "Mock", model: f.story.model.key }, card: {} },
        Preset: { change: { ref: "Preset" }, card: {} },
        Workflow: { change: { ref: null }, card: {} },
        SlotPreset: { change: { stage: "Game Master", ref: "Preset" }, card: {} },
        DefaultPreset: { change: {}, card: {} },
        DefaultModel: { change: {}, card: {} }
      }
      // A change added later says what its card shows here too.
      assert.sameMembers(Object.keys(said), [...exposedCastChanges])
      const shown = yield* cards(
        f,
        Object.entries(said).map(([_tag, { change }]) => changeOf(f, { _tag, ...change }))
      )
      for (const [at, [tag, { card: expected }]] of Object.entries(said).entries()) {
        assert.include(shown[at]!.title, chat, tag)
        assert.deepInclude(shown[at]!, expected, tag)
      }
      assert.notInclude(JSON.stringify(shown[4]), "roll_dice")
      const [reset] = yield* cards(f, [changeOf(f, { _tag: "AgentTools", tools: null })])
      assert.deepStrictEqual(reset, { title: `Use the app's default tools for replies in ${chat}`, rows: [] })
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a change of the defaults lists each one by name", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const next = yield* f.preset("Next default", "NEXT WORDS")
      const its = yield* f.preset("Connection preset", "CONNECTION WORDS")
      const mira = yield* f.api.CreateCard({ label: "Mira", name: "Mira" })
      const { kind, baseUrl } = f.story.connection
      const second = yield* f.api.CreateConnection({
        kind,
        settings: {
          name: "Second",
          baseUrl,
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: its.id
        }
      })
      const model = yield* f.api.AddUserModel({ connectionId: second.id, key: "other", overrides: { name: "Other" } })
      const choice = { connection: second.id, model: model.id }
      const defaults = (change: Record<string, unknown>): Step => ["change_generation_defaults", { change }]
      const shown = yield* cards(f, [
        defaults({ preset: next.id }),
        defaults({ model: choice }),
        defaults({ preset: null, judgeEndings: true }),
        defaults({
          persona: mira.entityId,
          model: choice,
          splitMode: "agent_writer",
          prepModel: "summary",
          prepPostSync: false,
          postSyncModel: "write",
          imageModel: null,
          sidecarModel: choice,
          sidecarTiming: "after_write",
          preset: next.id,
          workflow: "builtin:ttrpg-gm",
          judge: choice,
          judgeEndings: false,
          fallback: null,
          summarizer: choice,
          tail: "Be brief.",
          lcm: {
            enabled: false,
            withPreset: "specific",
            preset: next.id,
            withNotes: true,
            tail: null,
            recentTarget: 12000,
            recentMax: 20000,
            layerTarget: 14000,
            layerMax: null,
            when: "next-reply",
            style: "direct",
            leafInput: 9000,
            backlogInput: 32000,
            leafTarget: 600,
            providerCompaction: "lcm"
          },
          thinkingDefaults: { rp: { mode: "last_n", lastN: 3, continuity: "per_turn" }, workshop: { mode: "all" } }
        })
      ])
      for (const card of shown) assert.strictEqual(card.title, "Change your defaults")
      assert.deepStrictEqual(shown[0]!.rows, [{ label: "Default preset", value: "Preset → Next default" }])
      // What comes with it is on the card too.
      assert.deepStrictEqual(shown[1]!.rows, [
        { label: "Default model", value: `${f.story.connection.name} · ${f.story.model.key} → Second · Other` },
        { label: "Default preset", value: "Preset → Connection preset" }
      ])
      assert.deepStrictEqual(shown[2]!.rows, [
        { label: "Default preset", value: "Preset → Default (built-in)" },
        { label: "Judge replies that were never sent", value: "On" }
      ])
      // The new connection's own preset, which the story would use, is the last.
      assert.lengthOf(shown[3]!.rows, 16 + 15 + 2 + 1)
      assert.deepInclude(shown[3]!.rows, { label: "Persona for new chats", value: "Mira" })
      assert.deepInclude(shown[3]!.rows, { label: "Refusal judge", value: "Second · Other" })
      assert.deepInclude(shown[3]!.rows, { label: "Recent messages, target", value: "12,000 tokens" })
      assert.deepInclude(shown[3]!.rows, { label: "Kept thinking in stories", value: "Last 3 turns" })
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
