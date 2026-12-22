// A side chat's setup changes open nothing the assistant may not open (spec/WORKSHOP-CARDS.md §2.1):
// what a change would newly put in view is asked for, or refused, by its class first. And a card
// binds what it promises. Through the real tools and the database worker, with synthetic data and a
// scripted loopback provider only.
import { assert, describe, it } from "@effect/vitest"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import type { Chat } from "@dreamspan/shared/chat.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { Effect } from "effect"
import { Reader, Writer } from "../src/db/Database.ts"
import { StorageError } from "../src/db/ops.ts"
import { ExecutionRegistry, toolForKind } from "../src/execution.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { besideStory, contextBeside, factsIn, type Grants, linkBooks, type Step } from "./support/sideChat.ts"

type Fixture = Effect.Success<typeof besideStory>
const AGENT_SLOT = "builtin:preset:agent"
const OFF: Grants = [
  { capability: "library.presets", mode: "off" },
  { capability: "library.lorebooks", mode: "off" }
]
const BOOKS_OFF: Grants = [
  { capability: "library.presets", mode: "allow" },
  { capability: "library.lorebooks", mode: "off" }
]

const changeOf = (f: Fixture, change: Record<string, unknown>): Step => [
  "change_chat",
  { chat: f.story.chat.id, change }
]
const readBook = (id: string): Step => ["read_lorebook", { lorebook: id }]
const failed = (run: { results: ReadonlyArray<{ isError: boolean }> }) => run.results.map((r) => r.isError)
const cast = (f: Fixture) =>
  Effect.gen(function* () {
    const now = yield* f.api.GetChat({ chatId: f.story.chat.id })
    return yield* f.api.GetCast({ chatId: now.id, slotId: now.activeLeafSlotId, forkId: now.currentForkId })
  })
/** A lorebook the user linked to a preset. */
const bookOn = (f: Fixture, label: string, preset: RefId) =>
  Effect.gen(function* () {
    const book = yield* f.api.CreateLorebook({ label })
    yield* linkBooks(f, preset, [{ id: book.id, enabled: true }])
    return book
  })
/** These calls are all refused without a question, and leave the story's setup as it was. */
const refusedAll = (f: Fixture, grants: Grants, steps: ReadonlyArray<Step>) =>
  Effect.gen(function* () {
    const before = yield* cast(f)
    const run = yield* f.reply(yield* f.beside(grants), steps, "allow")
    assert.deepStrictEqual(
      failed(run),
      steps.map(() => true),
      JSON.stringify(run.results)
    )
    assert.lengthOf(run.asked, 0)
    for (const { text } of run.results) assert.notInclude(text, "Secret")
    assert.deepStrictEqual(yield* cast(f), before)
  })

/** A preset, a workflow and a persona the assistant hasn't seen, and the default each may become. */
const unseen = (f: Fixture) =>
  Effect.gen(function* () {
    const preset = yield* f.preset("Secret preset", "SECRET WORDS")
    const { doc } = getBuiltinWorkflow("ttrpg-gm")!
    const workflow = yield* f.api.CreateWorkflow({ label: "Secret workflow", doc })
    const persona = yield* f.api.CreateCard({ label: "Secret persona", name: "Secret persona" })
    yield* (yield* Writer).SetEntityTags({ userId: f.userId, entityId: persona.entityId, tags: ["persona"] })
    const saved = Effect.map(f.api.GetGenerationDefaults(), (now) => ({
      workflow: now.workflow ?? null,
      summaries: now.lcm?.preset ?? null,
      persona: now.persona ?? null
    }))
    return { preset, workflow, persona, saved }
  })
const defaultsTo = (change: Record<string, unknown>): Step => ["change_generation_defaults", { change }]

describe("a setup change opens nothing by itself", () => {
  it.live("unlocking the preset: Off refuses, Ask first asks its class, Allowed says so on the card", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const secret = yield* bookOn(f, "Secret", f.story.preset.ref.id)
      const own = yield* f.preset("Story preset", "STORY WORDS")
      yield* f.change({ _tag: "Preset", ref: own.id })
      const unlock = changeOf(f, { _tag: "DefaultPreset" })
      yield* refusedAll(f, OFF, [unlock, readBook(secret.id), ["read_preset", { preset: f.story.preset.ref.id }]])
      yield* refusedAll(f, BOOKS_OFF, [unlock, readBook(secret.id)])

      const asking = yield* f.beside()
      const declined = yield* f.reply(asking, [unlock])
      assert.deepStrictEqual(failed(declined), [true])
      assert.lengthOf(declined.asked, 1)
      assert.include(declined.asked[0]!.scoped!.line, "the preset “Preset”")
      assert.isTrue((yield* cast(f)).presetLocked)

      // Asked once a class in a reply, also for what it opens afterwards.
      const allowed = yield* f.reply(asking, [unlock, readBook(secret.id)], "allow")
      assert.deepStrictEqual(failed(allowed), [false, false], allowed.results[0]!.text)
      assert.deepStrictEqual(
        allowed.asked.map((asked) => asked.capability),
        ["library.presets", "library.lorebooks"]
      )
      assert.include(allowed.asked[1]!.scoped!.line, "the lorebook “Secret”")

      yield* f.change({ _tag: "Preset", ref: own.id })
      const carded = yield* f.reply(
        yield* f.beside([
          { capability: "library.presets", mode: "allow" },
          { capability: "library.lorebooks", mode: "allow" },
          { capability: "chats.setup", mode: "ask" }
        ]),
        [unlock]
      )
      assert.lengthOf(carded.asked, 1)
      assert.deepInclude(carded.asked[0]!.rows, {
        label: "Also opens",
        value: "The preset “Preset” and the lorebook “Secret”"
      })
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a copy made while the book was in view doesn't bring it back", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const secret = yield* bookOn(f, "Secret", f.story.preset.ref.id)
      const workshop = yield* f.beside([{ capability: "library.lorebooks", mode: "off" }])
      const copied = yield* f.reply(workshop, [
        ["fork_variant", { kind: "preset", item: f.story.preset.ref.id, label: "My copy", subtitle: "" }],
        // In view already: the copy opens nothing new.
        changeOf(f, { _tag: "Preset", ref: "My copy" })
      ])
      assert.deepStrictEqual(failed(copied), [false, false], JSON.stringify(copied.results))
      const moved = yield* f.preset("Moved on", "MOVED WORDS")
      yield* f.change({ _tag: "Preset", ref: moved.id })
      const before = yield* cast(f)
      const back = yield* f.reply(workshop, [changeOf(f, { _tag: "Preset", ref: "My copy" }), readBook(secret.id)])
      assert.deepStrictEqual(failed(back), [true, true])
      assert.lengthOf(back.asked, 0)
      assert.deepStrictEqual(yield* cast(f), before)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a workflow, or dropping a stage's choice, that brings the account's stage preset", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const agents = yield* f.preset("Agent preset", "AGENT WORDS")
      const secret = yield* bookOn(f, "Secret", agents.id)
      yield* f.api.SetSlotPresetBinding({ scopeKey: AGENT_SLOT, binding: { ref: agents.id } })
      yield* refusedAll(f, OFF, [changeOf(f, { _tag: "Workflow", ref: "builtin:ttrpg-gm" }), readBook(secret.id)])
      yield* refusedAll(f, BOOKS_OFF, [changeOf(f, { _tag: "Workflow", ref: "builtin:ttrpg-gm" })])

      yield* f.change({ _tag: "Workflow", ref: "builtin:ttrpg-gm" })
      yield* f.change({ _tag: "SlotPreset", scopeKey: AGENT_SLOT, ref: "same" })
      const drop = changeOf(f, { _tag: "SlotPreset", stage: "Game Master", ref: null })
      yield* refusedAll(f, OFF, [drop, readBook(secret.id)])
      yield* refusedAll(f, BOOKS_OFF, [drop, changeOf(f, { _tag: "SlotPreset", stage: "Game Master", ref: agents.id })])
      const asked = yield* f.reply(yield* f.beside(), [drop], "allow")
      assert.deepStrictEqual(failed(asked), [false], asked.results[0]!.text)
      assert.lengthOf(asked.asked, 2)
      // Following the chat's own preset opens nothing.
      const same = yield* f.reply(yield* f.beside(OFF), [
        changeOf(f, { _tag: "SlotPreset", stage: "Game Master", ref: "same" }),
        changeOf(f, { _tag: "Workflow", ref: null })
      ])
      assert.deepStrictEqual(failed(same), [false, false], JSON.stringify(same.results))
      assert.lengthOf(same.asked, 0)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a model whose connection has its own preset, and agent mode, which passes over it", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { connection } = f.story
      const its = yield* f.preset("Connection preset", "CONNECTION WORDS")
      const secret = yield* bookOn(f, "Secret", its.id)
      const { kind, baseUrl } = connection
      const other = yield* f.api.CreateConnection({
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
      const model = yield* f.api.AddUserModel({ connectionId: other.id, key: "second", overrides: {} })
      yield* refusedAll(f, OFF, [
        changeOf(f, { _tag: "Model", connection: other.id, model: model.id }),
        ["change_generation_defaults", { change: { model: { connection: other.id, model: model.id } } }],
        readBook(secret.id)
      ])
      yield* f.change({ _tag: "Model", connection: other.id, model: model.id })
      const locked = yield* f.preset("Story preset", "STORY WORDS")
      // Its default preset instead of the connection's.
      yield* bookOn(f, "Secret too", f.story.preset.ref.id)
      yield* refusedAll(f, OFF, [
        changeOf(f, { _tag: "AgentEnabled", on: true }),
        changeOf(f, { _tag: "DefaultModel" })
      ])
      yield* f.change({ _tag: "Preset", ref: locked.id })
      const nothing = yield* f.reply(yield* f.beside(OFF), [changeOf(f, { _tag: "DefaultModel" })])
      assert.deepStrictEqual(failed(nothing), [false], nothing.results[0]!.text)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("the account's defaults, while the story follows them", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const next = yield* f.preset("Next default", "NEXT WORDS")
      const secret = yield* bookOn(f, "Secret", next.id)
      const steps: ReadonlyArray<Step> = [
        ["change_generation_defaults", { change: { preset: next.id } }],
        readBook(secret.id)
      ]
      yield* refusedAll(f, OFF, steps)
      yield* refusedAll(f, BOOKS_OFF, steps)
      assert.strictEqual((yield* f.api.GetGenerationDefaults()).preset, f.story.preset.ref.id)
      const asked = yield* f.reply(yield* f.beside(), steps, "allow")
      assert.deepStrictEqual(failed(asked), [false, false], asked.results[0]!.text)
      assert.deepStrictEqual(
        asked.asked.map((one) => one.capability),
        ["library.presets", "library.lorebooks"]
      )
      yield* f.api.ChangeGenerationDefaults({ change: { preset: f.story.preset.ref.id } })
      // Another default opens nothing here, and none does while the story keeps its own.
      const free = yield* f.reply(yield* f.beside(OFF), [
        ["change_generation_defaults", { change: { judgeEndings: true } }]
      ])
      assert.deepStrictEqual(failed(free), [false], free.results[0]!.text)
      yield* f.change({ _tag: "Preset", ref: f.story.preset.ref.id })
      const kept = yield* f.reply(yield* f.beside(BOOKS_OFF), steps)
      assert.deepStrictEqual(failed(kept), [false, true], kept.results[0]!.text)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a default is one the assistant may open, also where the story keeps its own", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const hidden = yield* f.preset("Hidden preset", "HIDDEN WORDS")
      yield* f.change({ _tag: "Preset", ref: f.story.preset.ref.id })
      const choose: Step = ["change_generation_defaults", { change: { preset: hidden.id } }]
      const current = Effect.map(f.api.GetGenerationDefaults(), (defaults) => defaults.preset)
      yield* refusedAll(f, OFF, [["read_preset", { preset: hidden.id }], choose])
      const alone = yield* f.api.CreateWorkshop({ grants: OFF })
      assert.deepStrictEqual(failed(yield* f.reply(alone, [choose])), [true])
      assert.deepStrictEqual(failed(yield* f.reply(yield* f.beside(), [choose])), [true])
      assert.strictEqual(yield* current, f.story.preset.ref.id)
      // By name too, as any library item is.
      const asked = yield* f.reply(
        yield* f.beside(),
        [["change_generation_defaults", { change: { preset: "Hidden preset" } }]],
        "allow"
      )
      assert.deepStrictEqual(failed(asked), [false], asked.results[0]!.text)
      assert.lengthOf(asked.asked, 1)
      assert.include(asked.asked[0]!.scoped!.line, "Hidden preset")
      assert.strictEqual(yield* current, hidden.id)
      // The app's own preset is nobody's secret.
      const none = yield* f.reply(yield* f.beside(OFF), [["change_generation_defaults", { change: { preset: null } }]])
      assert.deepStrictEqual(failed(none), [false], none.results[0]!.text)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("the default workflow, summary preset and persona are ones the assistant may open too", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { preset, workflow, persona, saved } = yield* unseen(f)
      const none = yield* saved
      const choices = [
        { change: { workflow: workflow.id }, named: { workflow: "Secret workflow" }, asks: "library.presets" },
        {
          change: { lcm: { preset: preset.id } },
          named: { lcm: { preset: "Secret preset" } },
          asks: "library.presets"
        },
        { change: { persona: persona.entityId }, named: { persona: "Secret persona" }, asks: "library.cards" }
      ] as const
      const steps = choices.map((one) => defaultsTo(one.change))
      const off: Grants = [...OFF, { capability: "library.cards", mode: "off" }]
      yield* refusedAll(f, off, steps)
      const alone = yield* f.reply(yield* f.api.CreateWorkshop({ grants: off }), steps, "allow")
      assert.deepStrictEqual(failed(alone), [true, true, true])
      assert.lengthOf(alone.asked, 0)
      for (const { change, named, asks } of choices) {
        const denied = yield* f.reply(yield* f.beside(), [defaultsTo(change)], "deny")
        assert.deepStrictEqual(failed(denied), [true], denied.results[0]!.text)
        assert.deepStrictEqual(yield* saved, none)
        // By name too, as any library item is, and saved by its id.
        for (const given of [change, named]) {
          const asked = yield* f.reply(yield* f.beside(), [defaultsTo(given)], "allow")
          assert.deepStrictEqual(failed(asked), [false], asked.results[0]!.text)
          assert.deepStrictEqual(
            asked.asked.map((one) => one.capability),
            [asks]
          )
          assert.include(asked.asked[0]!.scoped!.line, "Secret")
          assert.notDeepEqual(yield* saved, none)
          yield* f.api.ChangeGenerationDefaults({ change: { workflow: null, persona: null, lcm: { preset: null } } })
        }
      }
      // The app's own, and none, are nobody's secret.
      const free = yield* f.reply(yield* f.beside(off), [
        defaultsTo({ workflow: "builtin:ttrpg-gm", persona: null, lcm: { preset: null, withNotes: true } }),
        defaultsTo({ workflow: null })
      ])
      assert.deepStrictEqual(failed(free), [false, false], JSON.stringify(free.results))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a summary preset and a default workflow put nothing in view beside the story", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { preset, workflow } = yield* unseen(f)
      const book = yield* bookOn(f, "Secret", preset.id)
      const change = { workflow: workflow.id, lcm: { withPreset: "specific", preset: preset.id } } as const
      // Chosen by the user: the story's own summaries use it, and the assistant still may not look.
      yield* f.api.ChangeGenerationDefaults({ change })
      yield* refusedAll(f, OFF, [["read_preset", { preset: preset.id }], readBook(book.id)])
      const facts = JSON.stringify(yield* f.facts(yield* f.beside(OFF)))
      for (const hidden of ["Secret", preset.id, preset.entityId, workflow.id, workflow.entityId])
        assert.notInclude(facts, hidden)
      // Chosen by an assistant that may open presets: its books stay closed, so none is asked for.
      yield* f.api.ChangeGenerationDefaults({ change: { workflow: null, lcm: { preset: null } } })
      const chosen = yield* f.reply(yield* f.beside(BOOKS_OFF), [defaultsTo(change), readBook(book.id)], "allow")
      assert.deepStrictEqual(failed(chosen), [false, true], JSON.stringify(chosen.results))
      assert.lengthOf(chosen.asked, 0)
      yield* refusedAll(f, OFF, [["read_preset", { preset: preset.id }], readBook(book.id)])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  const LORE_OFF: Grants = [{ capability: "library.lorebooks", mode: "off" }]
  /** Allowed, but only after the user did this while the question was open. */
  const answeredAfter = (
    f: Fixture,
    workshop: Chat,
    steps: ReadonlyArray<Step>,
    meanwhile: Effect.Effect<unknown, unknown>
  ) => {
    let done = false
    return f.reply(workshop, steps, () =>
      Effect.as(
        Effect.suspend(() => {
          if (done) return Effect.void
          done = true
          return meanwhile
        }),
        "allow" as const
      )
    )
  }
  /** Another connection with a model, whose own preset is `preset`. */
  const connectionWith = (f: Fixture, label: string, preset: RefId) =>
    Effect.gen(function* () {
      const { kind, baseUrl } = f.story.connection
      const settings = {
        name: label,
        baseUrl,
        compat: {},
        cacheTtlS: null,
        maxConcurrent: null,
        presetOverrideRefId: preset
      }
      const connection = yield* f.api.CreateConnection({ kind, settings })
      const model = yield* f.api.AddUserModel({ connectionId: connection.id, key: `${label}-model`, overrides: {} })
      return { connection, settings, choice: { connection: connection.id, model: model.id } }
    })

  const MOVED = "The setup or a default changed while the question was open, so nothing was changed. Try again."
  it.live("a default switched while a question was open is never what the answer allows", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Story preset", "STORY WORDS")
      const other = yield* f.preset("Tidewater voice", "OTHER WORDS")
      const plain = yield* f.preset("Plain default", "PLAIN WORDS")
      yield* bookOn(f, "Harbor lore", f.story.preset.ref.id)
      const tide = yield* bookOn(f, "Tide tables", other.id)
      yield* f.change({ _tag: "Preset", ref: own.id })
      const locked = yield* cast(f)
      const makeDefault = (preset: RefId) => f.api.ChangeGenerationDefaults({ change: { preset } })
      const unlock = changeOf(f, { _tag: "DefaultPreset" })
      // Whichever question was open, and also when the new default opens nothing more.
      for (const [at, next, grants] of [
        [0, other, []],
        [1, other, []],
        [0, plain, []],
        [0, other, LORE_OFF],
        [0, other, [{ capability: "library.lorebooks", mode: "allow" }]]
      ] as const) {
        yield* makeDefault(f.story.preset.ref.id)
        let asked = 0
        const run = yield* f.reply(yield* f.beside(grants), [unlock], () =>
          Effect.as(asked++ === at ? makeDefault(next.id) : Effect.void, "allow" as const)
        )
        // No question comes after the one it changed under.
        assert.lengthOf(run.asked, at + 1)
        const lines = run.asked.map((one) => one.scoped!.line).join(" ")
        for (const never of ["Tidewater", "Tide tables", "Plain"]) assert.notInclude(lines, never)
        assert.deepStrictEqual(failed(run), [true])
        assert.include(run.results[0]!.text, MOVED)
        assert.deepStrictEqual(yield* cast(f), locked)
      }
      // Another try names what is there by now.
      yield* makeDefault(other.id)
      const again = yield* f.reply(yield* f.beside(), [unlock, readBook(tide.id)], "allow")
      assert.deepStrictEqual(failed(again), [false, false], again.results[0]!.text)
      assert.include(again.asked[1]!.scoped!.line, "Tide tables")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("the question about what a change chooses names all it opens, and binds it", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { workflow, preset } = yield* unseen(f)
      const other = yield* f.preset("Other preset", "OTHER WORDS")
      const forStage = (ref: RefId) => f.api.SetSlotPresetBinding({ scopeKey: AGENT_SLOT, binding: { ref } })
      const before = yield* cast(f)
      const choose = changeOf(f, { _tag: "Workflow", ref: workflow.id })
      yield* forStage(preset.id)
      const moved = yield* answeredAfter(f, yield* f.beside(), [choose], forStage(other.id))
      assert.lengthOf(moved.asked, 1)
      for (const named of ["the workflow “Secret workflow”", "the preset “Secret preset”"])
        assert.include(moved.asked[0]!.scoped!.line, named)
      assert.include(moved.results[0]!.text, MOVED)
      assert.deepStrictEqual(yield* cast(f), before)
      // A book linked to the chosen preset while the question was open.
      const context = yield* Effect.context<Writer>()
      const linked = yield* answeredAfter(
        f,
        yield* f.beside(),
        [changeOf(f, { _tag: "Preset", ref: other.id })],
        bookOn(f, "Late book", other.id).pipe(Effect.provide(context))
      )
      assert.lengthOf(linked.asked, 1)
      assert.include(linked.results[0]!.text, MOVED)
      assert.deepStrictEqual(yield* cast(f), before)
      const done = yield* f.reply(yield* f.beside(), [choose], "allow")
      assert.deepStrictEqual(failed(done), [false], done.results[0]!.text)
      assert.include(done.asked[0]!.scoped!.line, "Other preset")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a stage's preset, or a connection's own, switched while the question was open", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const [first, second] = [yield* f.preset("First", "FIRST WORDS"), yield* f.preset("Second", "SECOND WORDS")]
      const secret = yield* bookOn(f, "Secret", second.id)
      const forStage = (ref: RefId) => f.api.SetSlotPresetBinding({ scopeKey: AGENT_SLOT, binding: { ref } })
      yield* forStage(first.id)
      const before = yield* cast(f)
      const workflow = yield* answeredAfter(
        f,
        yield* f.beside(LORE_OFF),
        [changeOf(f, { _tag: "Workflow", ref: "builtin:ttrpg-gm" }), readBook(secret.id)],
        forStage(second.id)
      )
      assert.lengthOf(workflow.asked, 1)
      assert.deepStrictEqual(failed(workflow), [true, true], JSON.stringify(workflow.results))
      assert.include(workflow.results[0]!.text, MOVED)
      assert.deepStrictEqual(yield* cast(f), before)

      const { connection, settings, choice } = yield* connectionWith(f, "Second provider", first.id)
      const defaults = yield* answeredAfter(
        f,
        yield* f.beside(LORE_OFF),
        [["change_generation_defaults", { change: { model: choice } }], readBook(secret.id)],
        f.api.UpdateConnection({
          connectionId: connection.id,
          settings: { ...settings, presetOverrideRefId: second.id },
          expectedRowVersion: connection.rowVersion
        })
      )
      assert.lengthOf(defaults.asked, 1)
      assert.deepStrictEqual(failed(defaults), [true, true], JSON.stringify(defaults.results))
      assert.include(defaults.results[0]!.text, MOVED)
      assert.strictEqual((yield* f.api.GetGenerationDefaults()).model?.connection, f.story.connection.id)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a default the assistant's own subagent switches while the question is open", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Story preset", "STORY WORDS")
      const its = yield* f.preset("Connection preset", "CONNECTION WORDS")
      const secret = yield* bookOn(f, "Secret", its.id)
      const { choice } = yield* connectionWith(f, "Second provider", its.id)
      yield* f.change({ _tag: "Preset", ref: own.id })
      // Its own model as well, so a new default model is no change to the story itself.
      const { connection, model } = f.story
      yield* f.change({ _tag: "Model", connection: connection.id, model: model.id })
      let open = () => {}
      const asking = new Promise<void>((resolve) => (open = resolve))
      // The story keeps its own preset, so this opens nothing there and asks nothing.
      f.subagent([["change_generation_defaults", { change: { model: choice } }]], asking)
      const switched = Effect.gen(function* () {
        open()
        for (let i = 0; i < 400; i++) {
          if ((yield* f.api.GetGenerationDefaults()).preset === its.id) return
          yield* Effect.sleep("25 millis")
        }
        return yield* Effect.fail(new Error("The subagent changed nothing."))
      })
      const run = yield* answeredAfter(
        f,
        yield* f.beside([
          ...LORE_OFF,
          { capability: "subagents", mode: "allow" },
          { capability: "settings", mode: "allow" }
        ]),
        [
          ["agent", { type: "general", task: "Switch the default model.", background: true }],
          changeOf(f, { _tag: "DefaultPreset" }),
          readBook(secret.id)
        ],
        switched
      )
      assert.deepStrictEqual(failed(run), [false, true, true], JSON.stringify(run.results))
      assert.include(run.results[1]!.text, MOVED)
      assert.lengthOf(run.asked, 1)
      assert.isTrue((yield* cast(f)).presetLocked)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  const config = testConfig()
  /** A setup tool of a running reply (`change_chat`, unless named), with its reader and what its sight does replaced. */
  const running = (f: Fixture, grants: Grants, over: Partial<Reader["Service"]> = {}) =>
    Effect.gen(function* () {
      const workshop = yield* f.beside(grants)
      const rolloutId = `r-${workshop.id}`
      const context = yield* contextBeside(f, workshop, over, rolloutId)
      yield* fixtureSql(config.dataDir, [
        {
          sql: "INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at) VALUES (?,?,'workshop','running','assistant','interactive',1,1)",
          params: [rolloutId, workshop.id]
        },
        {
          sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json) VALUES (?,?)",
          params: [rolloutId, JSON.stringify({ storyAt: context.storyAt })]
        }
      ])
      const registry = yield* ExecutionRegistry
      const run = (
        change: Record<string, unknown>,
        before: Effect.Effect<unknown, unknown> = Effect.void,
        tool = "change_chat"
      ) =>
        toolForKind(registry, "workshop", tool)!.execute(
          {
            ...context,
            // The last thing worked out before the write is where the reply looks from.
            sight: { ...context.sight, position: Effect.tap(context.sight.position!, () => before) as never },
            writer: yieldedWriter,
            toolCallId: `call-${JSON.stringify(change)}`
          },
          (tool === "change_chat" ? { chat: f.story.chat.id, change } : { change }) as never
        )
      const yieldedWriter = yield* Writer
      return { workshop, run }
    })

  it.live("refuses in plain words when what it opens can't be worked out", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Story preset", "STORY WORDS")
      yield* f.change({ _tag: "Preset", ref: own.id })
      const busy = new StorageError({ reason: "busy", operation: "LorebooksOfPresets", message: "busy" })
      const { run } = yield* running(
        f,
        [
          { capability: "library.presets", mode: "allow" },
          { capability: "library.lorebooks", mode: "allow" }
        ],
        { LorebooksOfPresets: (() => Effect.fail(busy)) as never }
      )
      const refused = yield* run({ _tag: "DefaultPreset" })
      assert.isTrue(refused.isError)
      assert.include(refused.text, "couldn't work out what this change would open")
      assert.isTrue((yield* cast(f)).presetLocked)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  )

  it.live("refuses plainly when what it opens won't hold still", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Story preset", "STORY WORDS")
      yield* f.change({ _tag: "Preset", ref: own.id })
      const reader = yield* Reader
      let reads = 0
      const { run } = yield* running(f, [{ capability: "library.presets", mode: "allow" }], {
        GetLibraryRef: ((input: Parameters<typeof reader.GetLibraryRef>[0]) =>
          Effect.map(reader.GetLibraryRef(input), (ref) => ({ ...ref, rowVersion: ++reads }))) as never
      })
      const refused = yield* run({ _tag: "DefaultPreset" })
      assert.isTrue(refused.isError)
      assert.include(refused.text, "changed while waiting")
      assert.isBelow(reads, 40)
      assert.isTrue((yield* cast(f)).presetLocked)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  )

  it.live("the writer checks the classes again, of what is chosen and what comes with it", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Story preset", "STORY WORDS")
      yield* bookOn(f, "Secret", f.story.preset.ref.id)
      yield* f.change({ _tag: "Preset", ref: own.id })
      const workflow = yield* f.api.CreateWorkflow({ label: "House rules", doc: getBuiltinWorkflow("ttrpg-gm")!.doc })
      const before = yield* cast(f)
      const cases = [
        ["library.lorebooks", { _tag: "DefaultPreset" }],
        ["library.presets", { _tag: "Preset", ref: f.story.preset.ref.id }],
        ["library.presets", { _tag: "Workflow", ref: workflow.id }]
      ] as const
      for (const [capability, change] of cases) {
        const { workshop, run } = yield* running(f, [
          { capability: "library.presets", mode: "allow" },
          { capability: "library.lorebooks", mode: "allow" }
        ])
        const refused = yield* run(change, f.api.SetWorkshopGrant({ chatId: workshop.id, capability, mode: "off" }))
        assert.isTrue(refused.isError, `${change._tag}: ${refused.text}`)
        assert.include(refused.text, "no longer has access")
        assert.deepStrictEqual(yield* cast(f), before)
      }
      // A default it chooses goes the same way, though it changes nothing about this story.
      const { preset, persona, saved } = yield* unseen(f)
      const none = yield* saved
      for (const [capability, change] of [
        ["library.presets", { workflow: workflow.id }],
        ["library.presets", { lcm: { preset: preset.id } }],
        ["library.cards", { persona: persona.entityId }]
      ] as const) {
        const { workshop, run } = yield* running(f, [{ capability, mode: "allow" }])
        const off = f.api.SetWorkshopGrant({ chatId: workshop.id, capability, mode: "off" })
        const refused = yield* run(change, off, "change_generation_defaults")
        assert.isTrue(refused.isError, `${JSON.stringify(change)}: ${refused.text}`)
        assert.include(refused.text, "no longer has access")
        assert.deepStrictEqual(yield* saved, none)
      }
      const { run } = yield* running(f, [
        { capability: "library.presets", mode: "allow" },
        { capability: "library.lorebooks", mode: "allow" }
      ])
      const done = yield* run({ _tag: "DefaultPreset" })
      assert.isUndefined(done.isError, done.text)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  )
})

describe("a card binds what it promises", () => {
  const ASK: Grants = [
    { capability: "chats.setup", mode: "ask" },
    { capability: "library.presets", mode: "allow" },
    { capability: "library.lorebooks", mode: "allow" }
  ]
  /** Allowed, but only after the user changed this while the card was open: refused, and nothing changes. */
  const overtaken = (f: Fixture, change: Record<string, unknown>, meanwhile: Effect.Effect<unknown, unknown>) =>
    Effect.gen(function* () {
      const before = yield* cast(f)
      const run = yield* f.reply(yield* f.beside(ASK), [changeOf(f, change)], () =>
        Effect.as(meanwhile, "allow" as const)
      )
      assert.lengthOf(run.asked, 1)
      assert.deepStrictEqual(failed(run), [true], run.results[0]!.text)
      const after = yield* cast(f)
      for (const key of ["preset", "presetLocked", "model", "modelLocked", "workflowBinding", "slotPresetBindings"])
        assert.deepStrictEqual(after[key as "preset"], before[key as "preset"], key)
    })

  it.live("the default the chat would follow", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Story preset", "STORY WORDS")
      const next = yield* f.preset("Next default", "NEXT WORDS")
      const second = yield* f.api.AddUserModel({ connectionId: f.story.connection.id, key: "second", overrides: {} })
      const context = yield* Effect.context<Writer>()
      const third = yield* f.api.AddUserModel({ connectionId: f.story.connection.id, key: "third", overrides: {} })
      yield* f.change({ _tag: "Preset", ref: own.id })
      yield* f.change({ _tag: "Model", connection: f.story.connection.id, model: second.id })
      yield* overtaken(f, { _tag: "DefaultPreset" }, f.api.ChangeGenerationDefaults({ change: { preset: next.id } }))
      yield* overtaken(
        f,
        { _tag: "DefaultModel" },
        f.api.ChangeGenerationDefaults({ change: { model: { connection: f.story.connection.id, model: third.id } } })
      )
      // The same preset, now with a book the card didn't name.
      yield* overtaken(f, { _tag: "DefaultPreset" }, bookOn(f, "Secret", next.id).pipe(Effect.provide(context)))
      // Nothing changed meanwhile: it is done, and says what the card said.
      const run = yield* f.reply(yield* f.beside(ASK), [changeOf(f, { _tag: "DefaultPreset" })], "allow")
      assert.deepStrictEqual(failed(run), [false], run.results[0]!.text)
      assert.strictEqual(factsIn(run.results[0]!.text).preset.name, "Next default")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("the stages a preset is for, and the preset itself", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const doc = getBuiltinWorkflow("ttrpg-gm")!.doc
      const own = yield* f.api.CreateWorkflow({ label: "House rules", doc })
      const agents = yield* f.preset("Agent preset", "AGENT WORDS")
      yield* f.change({ _tag: "Workflow", ref: own.id })
      const edited = (stages: typeof doc.stages) =>
        Effect.gen(function* () {
          const { ref } = yield* f.api.OpenEditor({ refId: own.id })
          yield* (yield* Writer).EditRef({
            userId: f.userId,
            refId: own.id,
            doc: { ...doc, stages } as never,
            expectedRowVersion: ref.rowVersion,
            message: null,
            commitDraft: null
          })
        })
      const context = yield* Effect.context<Writer>()
      const change = { _tag: "SlotPreset", stage: "Game Master", ref: agents.id }
      const renamed = doc.stages.map((stage) => (stage.id === "state_scribe" ? { ...stage, name: "Archivist" } : stage))
      yield* overtaken(f, change, edited(renamed).pipe(Effect.provide(context)))
      const added = [...renamed, { ...renamed[2]!, id: "second_scribe", name: "Second Scribe" }]
      yield* overtaken(f, change, edited(added).pipe(Effect.provide(context)))
      const bin = (refId: RefId) =>
        Effect.gen(function* () {
          const { ref } = yield* f.api.OpenEditor({ refId })
          yield* (yield* Writer).DeleteEntity({ userId: f.userId, entityId: ref.entityId })
        }).pipe(Effect.provide(context))
      yield* overtaken(f, change, bin(agents.id))
      const other = yield* f.preset("Other preset", "OTHER WORDS")
      yield* overtaken(f, { _tag: "Preset", ref: other.id }, bin(other.id))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("a card isn't refused for what it doesn't mention", () => {
  const ASK: Grants = [
    { capability: "chats.setup", mode: "ask" },
    { capability: "library.presets", mode: "allow" },
    { capability: "library.lorebooks", mode: "allow" }
  ]
  it.live("the preset in use edited or switched under a model, agent mode or a stage", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const context = yield* Effect.context<Writer>()
      const { id: inUse } = f.story.preset.ref
      const other = yield* f.preset("Other preset", "OTHER WORDS")
      const { connection } = f.story
      const add = (key: string) => f.api.AddUserModel({ connectionId: connection.id, key, overrides: {} })
      const [second, third] = [yield* add("second"), yield* add("third")]
      const workshop = yield* f.beside(ASK)
      let edits = 0
      const edited = Effect.suspend(() => bookOn(f, `Book ${++edits}`, inUse)).pipe(Effect.provide(context))
      const defaults = (change: Parameters<typeof f.api.ChangeGenerationDefaults>[0]["change"]) =>
        f.api.ChangeGenerationDefaults({ change })
      const cases: ReadonlyArray<readonly [string, Record<string, unknown>, Effect.Effect<unknown, unknown>]> = [
        ["model, preset edited", { _tag: "Model", connection: connection.id, model: second.id }, edited],
        [
          "model, default preset switched",
          { _tag: "Model", connection: connection.id, model: third.id },
          defaults({ preset: other.id })
        ],
        ["model unlocked, default preset switched", { _tag: "DefaultModel" }, defaults({ preset: inUse })],
        ["agent mode, preset edited", { _tag: "AgentEnabled", on: true }, edited],
        ["agent mode, default preset switched", { _tag: "AgentEnabled", on: false }, defaults({ preset: other.id })],
        [
          "workflow, chat's preset switched",
          { _tag: "Workflow", ref: "builtin:ttrpg-gm" },
          defaults({ preset: inUse })
        ],
        ["stage, chat's preset edited", { _tag: "SlotPreset", stage: "Game Master", ref: other.id }, edited],
        [
          "stage unlocked, chat's preset switched",
          { _tag: "SlotPreset", stage: "Game Master", ref: null },
          defaults({ preset: other.id })
        ]
      ]
      for (const [name, change, meanwhile] of cases) {
        const run = yield* f.reply(workshop, [changeOf(f, change)], () => Effect.as(meanwhile, "allow" as const))
        assert.lengthOf(run.asked, 1, name)
        assert.deepStrictEqual(failed(run), [false], `${name}: ${run.results[0]!.text}`)
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("but is for what it changes: a stage's or a connection's own preset", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const [first, second] = [yield* f.preset("First", "FIRST WORDS"), yield* f.preset("Second", "SECOND WORDS")]
      const { kind, baseUrl } = f.story.connection
      const settings = {
        name: "Second provider",
        baseUrl,
        compat: {},
        cacheTtlS: null,
        maxConcurrent: null,
        presetOverrideRefId: first.id
      }
      const connection = yield* f.api.CreateConnection({ kind, settings })
      const model = yield* f.api.AddUserModel({ connectionId: connection.id, key: "other", overrides: {} })
      const forStage = (ref: RefId) => f.api.SetSlotPresetBinding({ scopeKey: AGENT_SLOT, binding: { ref } })
      yield* forStage(first.id)
      const refused = (change: Record<string, unknown>, meanwhile: Effect.Effect<unknown, unknown>) =>
        Effect.gen(function* () {
          const before = yield* cast(f)
          const run = yield* f.reply(yield* f.beside(ASK), [changeOf(f, change)], () =>
            Effect.as(meanwhile, "allow" as const)
          )
          assert.lengthOf(run.asked, 1)
          assert.deepStrictEqual(failed(run), [true], run.results[0]!.text)
          assert.deepStrictEqual((yield* cast(f)).workflowBinding, before.workflowBinding)
          assert.deepStrictEqual((yield* cast(f)).model, before.model)
        })
      yield* refused({ _tag: "Workflow", ref: "builtin:ttrpg-gm" }, forStage(second.id))
      yield* refused(
        { _tag: "Model", connection: connection.id, model: model.id },
        f.api.UpdateConnection({
          connectionId: connection.id,
          settings: { ...settings, presetOverrideRefId: second.id },
          expectedRowVersion: connection.rowVersion
        })
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("what a refusal tells", () => {
  it.live("a workflow named like a built-in one shows only where the assistant may look", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const label = getBuiltinWorkflow("ttrpg-gm")!.label
      yield* f.api.CreateWorkflow({ label, doc: getBuiltinWorkflow("ttrpg-gm")!.doc })
      const choose = changeOf(f, { _tag: "Workflow", ref: label })
      const open = yield* f.reply(yield* f.beside([{ capability: "library.presets", mode: "allow" }]), [choose])
      assert.deepStrictEqual(failed(open), [true])
      assert.include(open.results[0]!.text, "More than one")
      const off = yield* f.reply(yield* f.beside([{ capability: "library.presets", mode: "off" }]), [choose])
      assert.deepStrictEqual(failed(off), [false], off.results[0]!.text)
      assert.lengthOf(off.asked, 0)
      assert.notInclude(off.results[0]!.text, "More than one")
      assert.strictEqual((yield* cast(f)).workflowBinding?.ref, "builtin:ttrpg-gm")
      yield* f.change({ _tag: "Workflow", ref: "builtin:plain" })
      for (const answer of ["allow", "deny"] as const) {
        const run = yield* f.reply(yield* f.beside(), [choose], answer)
        assert.deepStrictEqual(failed(run), [true], run.results[0]!.text)
        assert.lengthOf(run.asked, 1)
        assert.include(run.asked[0]!.scoped!.line, `the workflow “${label}”`)
        assert.include(run.results[0]!.text, answer === "allow" ? "More than one workflow" : "declined")
        assert.strictEqual((yield* cast(f)).workflowBinding?.ref, "builtin:plain")
      }
      // Its id says which one, and no name of the user's is asked about.
      const byId = yield* f.reply(yield* f.beside(), [changeOf(f, { _tag: "Workflow", ref: "builtin:ttrpg-gm" })])
      assert.deepStrictEqual(failed(byId), [false], byId.results[0]!.text)
      assert.lengthOf(byId.asked, 0)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
