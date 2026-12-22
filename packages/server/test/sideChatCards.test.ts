// What a side chat's questions and cards say: names the user knows, in plain words, never the raw
// change. Through the real tools and the database worker, with synthetic data and a scripted
// loopback provider only.
import { assert, describe, it } from "@effect/vitest"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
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
  it.live("a question says the whole change, since its answer may be all that is asked", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { title } = yield* f.api.GetChat({ chatId: f.story.chat.id })
      const chat = `“${title}”`
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const its = yield* f.preset("Connection preset", "CONNECTION WORDS")
      const ren = yield* f.api.CreateCard({ label: "Ren", name: "Ren" })
      const older = yield* f.api.ForkCard({
        refId: f.story.mira.ref.id,
        name: "Older Mira",
        nickname: "",
        characterVersion: ""
      })
      const book = yield* f.api.CreateLorebook({ label: "Harbour" })
      const rules = yield* f.api.CreateWorkflow({ label: "House rules", doc: getBuiltinWorkflow("ttrpg-gm")!.doc })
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
      const mira = f.story.mira.ref.label
      const defaults = (change: Record<string, unknown>): Step => ["change_generation_defaults", { change }]
      const asks: ReadonlyArray<readonly [Step, string]> = [
        [
          changeOf(f, { _tag: "Preset", ref: "Noir prose" }),
          `lock the preset “Noir prose” in ${chat}, which lets it open the preset “Noir prose”`
        ],
        [
          changeOf(f, { _tag: "Model", connection: "Second", model: "Other" }),
          `lock the model “Second · Other” in ${chat}, which lets it open the preset “Connection preset”`
        ],
        [
          changeOf(f, { _tag: "Workflow", ref: rules.id }),
          `use the workflow “House rules” in ${chat}, which lets it open the workflow “House rules”`
        ],
        [changeOf(f, { _tag: "Join", entityId: "Ren" }), `add “Ren” to ${chat}, which lets it open the card “Ren”`],
        [
          changeOf(f, { _tag: "Persona", entityId: ren.id }),
          `play as “Ren” in ${chat}, which lets it open the card “Ren”`
        ],
        [
          changeOf(f, { _tag: "Swap", entityId: older.id, replaces: mira }),
          `replace “${mira}” with “Older Mira” in ${chat}, which lets it open the card “Older Mira”`
        ],
        [
          changeOf(f, { _tag: "Lorebook", ref: book.id, active: true }),
          `switch on the lorebook “Harbour” in ${chat}, which lets it open the lorebook “Harbour”`
        ],
        [
          defaults({ preset: "Noir prose" }),
          "change the default preset to “Noir prose”, which lets it open the preset “Noir prose”"
        ],
        [
          defaults({ model: choice }),
          "change the default model to “Second · Other” and the default preset to “Connection preset”, which lets it open the preset “Connection preset”"
        ],
        [
          defaults({ persona: ren.entityId, judgeEndings: true, prepPostSync: true }),
          "change the persona for new chats to “Ren”, the default “Post-reply note sync” to “On” and 1 more default, which lets it open the card “Ren”"
        ],
        [
          defaults({ workflow: "House rules" }),
          "change the default workflow to “House rules”, which lets it open the workflow “House rules”"
        ],
        [
          defaults({ lcm: { preset: "Noir prose" } }),
          "change the default “Preset for summaries” to “Noir prose”, which lets it open the preset “Noir prose”"
        ]
      ]
      const said = (steps: ReadonlyArray<Step>) =>
        Effect.gen(function* () {
          const lines: Array<string> = []
          // A class declined once isn't asked for again in the same reply.
          for (const step of steps) {
            const run = yield* f.reply(yield* f.beside(), [step])
            lines.push(run.asked[0]?.scoped?.line ?? run.results[0]!.text)
          }
          return lines
        })
      assert.deepStrictEqual(
        yield* said(asks.map(([step]) => step)),
        asks.map(([, line]) => `It wants to ${line}.`)
      )
      yield* f.change({ _tag: "Preset", ref: own.id })
      yield* f.change({ _tag: "Workflow", ref: "builtin:ttrpg-gm" })
      assert.deepStrictEqual(
        yield* said([
          changeOf(f, { _tag: "DefaultPreset" }),
          changeOf(f, { _tag: "SlotPreset", stage: "Game Master", ref: its.id })
        ]),
        [
          `It wants to unlock the preset in ${chat} (it will use Preset), which lets it open the preset “Preset”.`,
          `It wants to use the preset “Connection preset” for stages in ${chat}, which lets it open the preset “Connection preset”.`
        ]
      )
      // No such item: the call can't make a change, and nothing says so before the user allows a look.
      assert.deepStrictEqual(yield* said([changeOf(f, { _tag: "Preset", ref: "Nowhere" })]), [
        "It wants to open the preset “Nowhere”."
      ])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("refuses what can't be done, or changes nothing, before asking", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const ren = yield* f.api.CreateCard({ label: "Ren", name: "Ren" })
      const sable = yield* f.api.CreateCard({ label: "Sable", name: "Sable" })
      yield* f.change({ _tag: "Join", entityId: ren.entityId })
      const version = (refId: typeof ren.id, name: string) =>
        f.api.ForkCard({ refId, name, nickname: "", characterVersion: "" })
      yield* version(ren.id, "Older Ren")
      const mira = f.story.mira.ref.id
      yield* f.change({ _tag: "Join", entityId: (yield* version(mira, "Older Mira")).entityId })
      const at = Effect.gen(function* () {
        const now = yield* f.api.GetChat({ chatId: f.story.chat.id })
        return yield* f.api.GetCast({ chatId: now.id, slotId: now.activeLeafSlotId, forkId: now.currentForkId })
      })
      const before = yield* at
      const refusals: ReadonlyArray<readonly [Record<string, unknown>, ReadonlyArray<string>]> = [
        [{ _tag: "Swap", entityId: sable.id, replaces: "Ren" }, ["another version of the same card", "Join"]],
        // Alike for a card there isn't, so it tells nothing about the library.
        [{ _tag: "Swap", entityId: "Nobody", replaces: "Ren" }, ["another version of the same card", "Join"]],
        [{ _tag: "Swap", entityId: "Older Ren", replaces: "Sable" }, ["isn't in this chat"]],
        [{ _tag: "Swap", entityId: "Older Mira", replaces: mira }, ["already in this chat"]],
        [{ _tag: "Swap", entityId: mira, replaces: "Older Mira" }, ["already in this chat"]],
        [{ _tag: "Swap", entityId: mira, replaces: mira }, ["already in this chat"]],
        [{ _tag: "Join", entityId: "Ren" }, ["“Ren” is already in this chat", "nothing to do"]],
        [{ _tag: "Join", entityId: ren.id }, ["already in this chat", "nothing to do"]],
        [{ _tag: "Join", entityId: mira }, ["already in this chat", "nothing to do"]],
        [{ _tag: "Leave", entityId: sable.id }, ["isn't in this chat"]],
        [{ _tag: "Leave", entityId: "Nobody" }, ["isn't in this chat"]],
        [{ _tag: "ReplyOrder", order: "talkative" }, ["natural", "list", "pooled", "manual"]],
        [{ _tag: "AgentTools", tools: ["roll_dice", "nonsense_tool"] }, ["nonsense_tool", "search_chat"]]
      ]
      for (const grants of [ASK, []])
        for (const [change, told] of refusals) {
          const workshop = yield* f.beside(grants)
          const run = yield* f.reply(workshop, [changeOf(f, change)], "allow")
          assert.lengthOf(run.asked, 0, JSON.stringify([change, run.asked]))
          assert.isTrue(run.results[0]!.isError, JSON.stringify(change))
          for (const words of told) assert.include(run.results[0]!.text.replaceAll("&apos;", "'"), words)
          assert.lengthOf(yield* f.api.ListRolloutEffects({ chatId: workshop.id }), 0)
        }
      assert.deepStrictEqual(yield* at, before)
      // Every order the app has is taken.
      const workshop = yield* f.beside()
      const orders = yield* f.reply(
        workshop,
        ["list", "pooled", "manual", "natural"].map((order) => changeOf(f, { _tag: "ReplyOrder", order }))
      )
      assert.deepStrictEqual(
        orders.results.filter((result) => result.isError),
        []
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a rename, a pin and a preset for several stages in plain words", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const chat = `“${(yield* f.api.GetChat({ chatId: f.story.chat.id })).title}”`
      yield* f.change({ _tag: "Workflow", ref: "builtin:ttrpg-gm" })
      const id = f.story.chat.id
      const shown = yield* cards(f, [
        ["rename_chat", { chat: id, name: "The long tide" }],
        ["set_chat_pin", { chat: id, pinned: true }],
        ["set_chat_pin", { chat: id, pinned: false }],
        changeOf(f, { _tag: "SlotPreset", stage: "Game Master", ref: "Preset" }),
        changeOf(f, { _tag: "SlotPreset", stage: "Game Master", ref: "same" })
      ])
      assert.deepStrictEqual(shown.slice(0, 3), [
        { title: `Rename ${chat} to “The long tide”`, rows: [] },
        { title: `Pin ${chat}`, rows: [] },
        { title: `Unpin ${chat}`, rows: [] }
      ])
      assert.strictEqual(shown[3]!.title, `Use the preset “Preset” for stages in ${chat}`)
      assert.strictEqual(shown[3]!.rows[0]!.label, "Stages")
      assert.strictEqual(shown[4]!.title, `Use the chat's preset for stages in ${chat}`)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("every change to a chat says what it does, in names", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const chat = `“${(yield* f.api.GetChat({ chatId: f.story.chat.id })).title}”`
      const card = (name: string) => f.api.CreateCard({ label: name, name })
      const wren = yield* card("Wren")
      yield* card("Mira")
      yield* card("Tove")
      yield* f.api.ForkCard({ refId: wren.id, name: "Older Wren", nickname: "", characterVersion: "" })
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
          card: { title: `Switch off Wren's own lorebook in ${chat}`, rows: [] }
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
        Join: { change: { entityId: "Tove" }, card: { title: `Add “Tove” to ${chat}`, rows: [] } },
        Leave: { change: { entityId: "Wren" }, card: { title: `Take “Wren” out of ${chat}`, rows: [] } },
        Swap: {
          change: { entityId: "Older Wren", replaces: "Wren" },
          card: { title: `Replace “Wren” with “Older Wren” in ${chat}`, rows: [] }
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

  it.live("kept thinking sent for one kind of chat keeps the other's, and names only what changes", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const kept = Effect.map(f.api.GetGenerationDefaults(), (all) => all.thinkingDefaults)
      const thinking = (thinkingDefaults: unknown): Step => [
        "change_generation_defaults",
        { change: { thinkingDefaults } }
      ]
      const own = { rp: { mode: "last_n", lastN: 2 }, workshop: { mode: "off" } } as const
      const each: ReadonlyArray<
        readonly [sent: object | null, rows: Shown["rows"], after: object | undefined, done: string]
      > = [
        [
          { rp: { mode: "all" } },
          [{ label: "Kept thinking in stories", value: "All" }],
          { rp: { mode: "all", lastN: 2 }, workshop: { mode: "off" } },
          "Changed the default “Kept thinking in stories” to All"
        ],
        [
          { workshop: { mode: "all" } },
          [{ label: "Kept thinking in workshops", value: "All" }],
          { ...own, workshop: { mode: "all" } },
          "Changed the default “Kept thinking in workshops” to All"
        ],
        // Both sent, one as it is already.
        [
          { rp: { lastN: 2, mode: "last_n" }, workshop: { mode: "all" } },
          [{ label: "Kept thinking in workshops", value: "All" }],
          { ...own, workshop: { mode: "all" } },
          "Changed the default “Kept thinking in workshops” to All"
        ],
        // A part of a kind's choice keeps the rest of it.
        [
          { rp: { lastN: 5 } },
          [{ label: "Kept thinking in stories", value: "Last 5 turns" }],
          { ...own, rp: { mode: "last_n", lastN: 5 } },
          "Changed the default “Kept thinking in stories” to Last 5 turns"
        ],
        [
          { rp: {} },
          [{ label: "Kept thinking in stories", value: "Default" }],
          { workshop: { mode: "off" } },
          "Changed the default “Kept thinking in stories” to Default"
        ],
        [
          null,
          [{ label: "Kept thinking", value: "Default" }],
          undefined,
          "Changed the default “Kept thinking” to Default"
        ]
      ]
      for (const [sent, rows, after, done] of each) {
        yield* f.api.ChangeGenerationDefaults({ change: { thinkingDefaults: own } })
        const workshop = yield* f.beside(ASK)
        const run = yield* f.reply(workshop, [thinking(sent)], "allow")
        assert.isFalse(run.results[0]!.isError, run.results[0]!.text)
        assert.deepStrictEqual(run.asked[0]!.rows, rows)
        assert.deepStrictEqual(yield* kept, after as never)
        const [effect] = yield* f.api.ListRolloutEffects({ chatId: workshop.id })
        assert.strictEqual(effect!.title, done)
        yield* f.api.UndoRolloutEffect(effect!)
        assert.deepStrictEqual(yield* kept, own)
      }
      // As it is already: nothing to ask, nothing to undo. Beside another change, only that one is named.
      const next = yield* f.preset("Next default", "NEXT WORDS")
      const workshop = yield* f.beside(ASK)
      const same = yield* f.reply(workshop, [thinking({ rp: { lastN: 2, mode: "last_n" } })], "allow")
      assert.lengthOf(same.asked, 0)
      assert.include(same.results[0]!.text, "nothing to do")
      assert.lengthOf(yield* f.api.ListRolloutEffects({ chatId: workshop.id }), 0)
      const [other] = yield* cards(f, [
        ["change_generation_defaults", { change: { preset: next.id, thinkingDefaults: own } }]
      ])
      assert.deepStrictEqual(
        other!.rows.map((row) => row.label),
        ["Default preset"]
      )
      // The other kind's choice made while the card is open is never lost.
      const late = yield* f.beside(ASK)
      const overtaken = yield* f.reply(late, [thinking({ rp: { mode: "all" } })], () =>
        f.api
          .ChangeGenerationDefaults({ change: { thinkingDefaults: { ...own, workshop: { mode: "all" } } } })
          .pipe(Effect.as("allow" as const))
      )
      assert.isTrue(overtaken.results[0]!.isError)
      assert.deepStrictEqual(yield* kept, { ...own, workshop: { mode: "all" } })
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
