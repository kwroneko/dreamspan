// A side chat's setup changes open nothing the assistant may not open (spec/WORKSHOP-CARDS.md §2.1):
// what a change would newly put in view is asked for, or refused, by its class first. And a card
// binds what it promises. Through the real tools and the database worker, with synthetic data and a
// scripted loopback provider only.
import { assert, describe, it } from "@effect/vitest"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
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
      const kept = yield* f.reply(yield* f.beside(OFF), steps)
      assert.deepStrictEqual(failed(kept), [false, true], kept.results[0]!.text)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  const config = testConfig()
  /** `change_chat` of a running reply, with its reader and what its sight does replaced. */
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
      const tool = toolForKind(registry, "workshop", "change_chat")!
      const run = (change: Record<string, unknown>, before: Effect.Effect<unknown, unknown> = Effect.void) =>
        tool.execute(
          {
            ...context,
            // The last thing worked out before the write is where the reply looks from.
            sight: { ...context.sight, position: Effect.tap(context.sight.position!, () => before) as never },
            writer: yieldedWriter,
            toolCallId: `call-${change._tag}`
          },
          { chat: f.story.chat.id, change } as never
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
      for (const mode of ["off", "ask"] as const) {
        const run = yield* f.reply(yield* f.beside([{ capability: "library.presets", mode }]), [choose])
        assert.deepStrictEqual(failed(run), [false], run.results[0]!.text)
        assert.lengthOf(run.asked, 0)
        assert.strictEqual((yield* cast(f)).workflowBinding?.ref, "builtin:ttrpg-gm")
        yield* f.change({ _tag: "Workflow", ref: "builtin:plain" })
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
