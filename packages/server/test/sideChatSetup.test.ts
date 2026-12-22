// What a workshop beside a story can see and change of the rest of its setup (spec/WORKSHOP-CARDS.md
// §2.1): its workflow and stage presets, and locks taken off again. Through the real tools and the
// database worker, with synthetic data and a scripted loopback provider only.
import { assert, describe, it } from "@effect/vitest"
import type { ForkId } from "@dreamspan/shared/chat.ts"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import { Effect } from "effect"
import { Writer } from "../src/db/Database.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { besideStory, factsIn, type Step } from "./support/sideChat.ts"

type Fixture = Effect.Success<typeof besideStory>
const GM = "TTRPG (GM + Writer)"

const changeOf = (f: Fixture, change: Record<string, unknown>): Step => [
  "change_chat",
  { chat: f.story.chat.id, change }
]
/** The story's saved choices where its tab shows it (or on another branch). */
const cast = (f: Fixture, forkId?: ForkId) =>
  Effect.gen(function* () {
    const now = yield* f.api.GetChat({ chatId: f.story.chat.id })
    return yield* f.api.GetCast({ chatId: now.id, slotId: now.activeLeafSlotId, forkId: forkId ?? now.currentForkId })
  })
const undoNewest = (f: Fixture, workshopId: string) =>
  Effect.gen(function* () {
    const effect = (yield* f.api.ListRolloutEffects({ chatId: workshopId as never })).find((e) => e.undoneAt === null)!
    yield* f.api.UndoRolloutEffect(effect)
    return effect
  })
const sibling = (f: Fixture) =>
  Effect.gen(function* () {
    const now = yield* f.api.GetChat({ chatId: f.story.chat.id })
    const made = yield* f.api.CreateFork({
      chatId: now.id,
      fromForkId: now.currentForkId!,
      atSlotId: now.activeLeafSlotId!,
      name: "Sibling"
    })
    // The new branch is now the story's current one: the workshop sits beside it.
    return { here: made.fork.id, there: now.currentForkId! }
  })
const ok = (run: { results: ReadonlyArray<{ isError: boolean; text: string }> }) =>
  assert.deepStrictEqual(
    run.results.filter((r) => r.isError),
    []
  )

describe("the story's workflow", () => {
  it.live("chooses a workflow and a stage's preset for this branch, and the next reply uses both", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const agents = yield* f.preset("Agent preset", "AGENT WORDS")
      const { here, there } = yield* sibling(f)
      const workshop = yield* f.beside([{ capability: "library.presets", mode: "allow" }], here)

      const before = yield* f.facts(workshop)
      assert.strictEqual(before.workflow!.name, "Plain chat")
      assert.deepStrictEqual(
        before.workflow!.stages!.map((s) => s.stage),
        ["Reply"]
      )
      const run = yield* f.reply(workshop, [
        changeOf(f, { _tag: "Workflow", ref: GM }),
        changeOf(f, { _tag: "SlotPreset", stage: "Game Master", ref: agents.id })
      ])
      ok(run)
      assert.lengthOf(run.asked, 0)
      const told = factsIn(run.results[1]!.text)
      assert.strictEqual(told.workflow!.id, "builtin:ttrpg-gm")
      assert.strictEqual(told.workflow!.name, GM)
      const master = told.workflow!.stages!.find((s) => s.stage === "Game Master")!
      assert.strictEqual(master.preset, "Agent preset")
      assert.strictEqual(master.from, "this chat")
      // The stages share one slot, so both change, and the answer says so.
      assert.strictEqual(told.workflow!.stages!.find((s) => s.stage === "State Scribe")!.preset, "Agent preset")
      assert.deepStrictEqual(told.stagePresets![0]!.stages, ["Game Master", "State Scribe"])

      const elsewhere = yield* cast(f, there)
      assert.isUndefined(elsewhere.workflowBinding)
      assert.isUndefined(elsewhere.slotPresetBindings)
      assert.include(yield* f.storyRequest, "AGENT WORDS")

      const back = yield* f.reply(workshop, [
        changeOf(f, { _tag: "SlotPreset", stage: "State Scribe", ref: null }),
        changeOf(f, { _tag: "Workflow", ref: null })
      ])
      ok(back)
      assert.isUndefined(factsIn(back.results[0]!.text).stagePresets)
      assert.strictEqual(factsIn(back.results[1]!.text).workflow!.name, "Plain chat")
      assert.strictEqual((yield* cast(f)).workflowBinding?.ref, "builtin:plain")
      assert.notInclude(yield* f.storyRequest, "AGENT WORDS")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("Undo puts back the workflow and stage preset there were, chosen or not", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const first = yield* f.preset("First agents", "FIRST AGENTS")
      const second = yield* f.preset("Second agents", "SECOND AGENTS")
      const own = yield* f.api.CreateWorkflow({ label: "House rules", doc: getBuiltinWorkflow("ttrpg-gm")!.doc })
      const workshop = yield* f.beside([{ capability: "library.presets", mode: "allow" }])
      const untouched = yield* cast(f)
      const set = (change: Record<string, unknown>) =>
        Effect.gen(function* () {
          const run = yield* f.reply(workshop, [changeOf(f, change)])
          ok(run)
        })
      yield* set({ _tag: "Workflow", ref: "House rules" })
      assert.strictEqual((yield* cast(f)).workflowBinding?.ref, own.id)
      const effect = yield* undoNewest(f, workshop.id)
      assert.include(effect.title, "Changed the chat's workflow")
      const undone = yield* cast(f)
      assert.isUndefined(undone.workflowBinding)
      assert.deepStrictEqual({ ...undone, slotId: null }, { ...untouched, slotId: null })

      // Saved with a pinned revision each, as the app can: Undo restores the pin too.
      yield* f.change({ _tag: "Workflow", ref: own.id, revision: own.headRevisionId })
      const scopeKey = "builtin:preset:agent"
      yield* f.change({ _tag: "SlotPreset", scopeKey, ref: first.id, revision: first.headRevisionId })
      const pinned = yield* cast(f)
      yield* set({ _tag: "SlotPreset", stage: "Game Master", ref: "Second agents" })
      assert.deepStrictEqual((yield* cast(f)).slotPresetBindings, { [scopeKey]: { ref: second.id } })
      yield* undoNewest(f, workshop.id)
      assert.deepStrictEqual((yield* cast(f)).slotPresetBindings, pinned.slotPresetBindings)
      yield* set({ _tag: "SlotPreset", stage: "Game Master", ref: null })
      assert.isUndefined((yield* cast(f)).slotPresetBindings?.[scopeKey])
      yield* undoNewest(f, workshop.id)
      assert.deepStrictEqual((yield* cast(f)).slotPresetBindings, pinned.slotPresetBindings)
      yield* set({ _tag: "Workflow", ref: null })
      yield* undoNewest(f, workshop.id)
      assert.deepStrictEqual((yield* cast(f)).workflowBinding, pinned.workflowBinding)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("asks in plain words, and changes nothing when declined or turned off", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const agents = yield* f.preset("Agent preset", "AGENT WORDS")
      yield* f.change({ _tag: "Workflow", ref: "builtin:ttrpg-gm" })
      const before = yield* cast(f)
      const calls: ReadonlyArray<Step> = [
        changeOf(f, { _tag: "Workflow", ref: null }),
        changeOf(f, { _tag: "SlotPreset", stage: "Game Master", ref: agents.id }),
        changeOf(f, { _tag: "Preset", ref: agents.id }),
        changeOf(f, { _tag: "Model", connection: f.story.connection.id, model: f.story.model.id })
      ]
      const asking = yield* f.beside([
        { capability: "chats.setup", mode: "ask" },
        { capability: "library.presets", mode: "allow" }
      ])
      const declined = yield* f.reply(asking, calls)
      assert.isTrue(declined.results.every((r) => r.isError))
      const title = f.story.chat.title
      assert.deepStrictEqual(
        declined.asked.map((a) => a.title),
        [
          `Use the workflow “Plain chat” in “${title}”`,
          `Use the preset “Agent preset” for a stage in “${title}”`,
          `Lock the preset “Agent preset” in “${title}”`,
          `Lock the model “${f.story.connection.name} · ${f.story.model.key}” in “${title}”`
        ]
      )
      assert.deepStrictEqual(declined.asked[1]!.rows[0], { label: "Stages", value: "Game Master, State Scribe" })
      for (const asked of declined.asked)
        for (const text of [asked.title, ...asked.rows.map((r) => `${r.label} ${r.value}`)])
          for (const id of [agents.id, f.story.chat.id, f.story.model.id, "builtin:", "{"]) assert.notInclude(text, id)
      const off = yield* f.beside([{ capability: "chats.setup", mode: "off" }])
      const refused = yield* f.reply(off, calls)
      assert.isTrue(refused.results.every((r) => r.isError))
      assert.lengthOf(refused.asked, 0)
      assert.deepStrictEqual(yield* cast(f), before)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("refuses what the app has no such choice for, and says what to do", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const agents = yield* f.preset("Agent preset", "AGENT WORDS")
      const workshop = yield* f.beside([{ capability: "library.presets", mode: "allow" }])
      const before = yield* cast(f)
      const run = yield* f.reply(workshop, [
        changeOf(f, { _tag: "Workflow", ref: "No such workflow" }),
        changeOf(f, { _tag: "SlotPreset", stage: "Reply", ref: agents.id }),
        changeOf(f, { _tag: "SlotPreset", stage: "Game Master", ref: agents.id }),
        changeOf(f, { _tag: "DefaultPreset" }),
        changeOf(f, { _tag: "DefaultModel" }),
        ["change_chat", { chat: workshop.id, change: { _tag: "Workflow", ref: GM } }]
      ])
      assert.isTrue(run.results.every((r) => r.isError))
      const [none, main, unknown, preset, model] = run.results.map((r) => r.text)
      assert.include(none, "list_chat_options")
      assert.include(main, "Preset")
      assert.include(unknown, "Reply")
      assert.include(preset, "locked: it follows the default already")
      assert.include(model, "locked: it follows the default already")
      assert.deepStrictEqual(yield* cast(f), before)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("recovers a story whose workflow is gone", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const doomed = yield* f.api.CreateWorkflow({ label: "Doomed", doc: getBuiltinWorkflow("ttrpg-gm")!.doc })
      yield* f.change({ _tag: "Workflow", ref: doomed.id })
      yield* f.api.DeleteWorkflow({ refId: doomed.id })
      const workshop = yield* f.beside([{ capability: "library.presets", mode: "allow" }])
      assert.include((yield* f.facts(workshop)).workflow!.note, "gone")
      const run = yield* f.reply(workshop, [
        changeOf(f, { _tag: "SlotPreset", stage: "Game Master", ref: null }),
        changeOf(f, { _tag: "Workflow", ref: null })
      ])
      assert.deepStrictEqual(
        run.results.map((r) => r.isError),
        [true, false]
      )
      assert.strictEqual(factsIn(run.results[1]!.text).preset.id, f.story.preset.ref.id)
      assert.strictEqual((yield* f.storyReply).status, "complete")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("locks taken off", () => {
  it.live("unlocks the preset: the chat follows the default again, by name, on this branch only", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Story preset", "STORY WORDS")
      yield* f.change({ _tag: "Preset", ref: own.id })
      const { here, there } = yield* sibling(f)
      // What it follows again isn't in view yet: sideChatReach.test.ts.
      const workshop = yield* f.beside([{ capability: "library.presets", mode: "allow" }], here)
      const run = yield* f.reply(workshop, [changeOf(f, { _tag: "DefaultPreset" })])
      ok(run)
      const { preset } = factsIn(run.results[0]!.text)
      assert.strictEqual(preset.id, f.story.preset.ref.id)
      assert.strictEqual(preset.name, "Preset")
      assert.strictEqual(preset.from, "the account's current preset")
      assert.isFalse((yield* cast(f)).presetLocked ?? false)
      assert.strictEqual((yield* cast(f, there)).preset, own.id)
      const effect = yield* undoNewest(f, workshop.id)
      assert.include(effect.title, "Unlocked the chat's preset")
      assert.strictEqual((yield* cast(f)).preset, own.id)
      ok(yield* f.reply(workshop, [changeOf(f, { _tag: "DefaultPreset" })]))
      assert.notInclude(yield* f.storyRequest, "STORY WORDS")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("Undo tells following the default apart from being locked to the same preset", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const account = f.story.preset.ref
      const workshop = yield* f.beside([{ capability: "library.presets", mode: "allow" }])
      ok(yield* f.reply(workshop, [changeOf(f, { _tag: "Preset", ref: account.id })]))
      assert.strictEqual((yield* f.facts(workshop)).preset.from, "this chat")
      yield* undoNewest(f, workshop.id)
      assert.strictEqual((yield* f.facts(workshop)).preset.from, "the account's current preset")
      // Locked to the same preset: unlocking changes nothing sent, and Undo locks it again.
      yield* f.change({ _tag: "Preset", ref: account.id })
      ok(yield* f.reply(workshop, [changeOf(f, { _tag: "DefaultPreset" })]))
      yield* undoNewest(f, workshop.id)
      const again = yield* f.facts(workshop)
      assert.strictEqual(again.preset.id, account.id)
      assert.strictEqual(again.preset.from, "this chat")
      // Locked to the built-in Default is a lock too.
      yield* f.change({ _tag: "Preset", ref: null })
      ok(yield* f.reply(workshop, [changeOf(f, { _tag: "DefaultPreset" })]))
      assert.strictEqual((yield* f.facts(workshop)).preset.id, account.id)
      yield* undoNewest(f, workshop.id)
      const builtIn = yield* f.facts(workshop)
      assert.isTrue(builtIn.preset.builtIn)
      assert.strictEqual(builtIn.preset.from, "this chat")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("unlocks the model, and asks first where set to", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const other = yield* f.api.AddUserModel({ connectionId: f.story.connection.id, key: "other", overrides: {} })
      yield* f.change({ _tag: "Model", connection: f.story.connection.id, model: other.id })
      const workshop = yield* f.beside([{ capability: "chats.setup", mode: "ask" }])
      const unlock = [changeOf(f, { _tag: "DefaultModel" })]
      const declined = yield* f.reply(workshop, unlock)
      assert.isTrue(declined.results[0]!.isError)
      const { name } = f.story.connection
      assert.deepStrictEqual(declined.asked[0]!.rows, [
        { label: "Locked now", value: `${name} · other` },
        { label: "Will use", value: `${name} · ${f.story.model.key}` }
      ])
      assert.strictEqual((yield* cast(f)).model?.model, other.id)
      const run = yield* f.reply(workshop, unlock, "allow")
      ok(run)
      const { model } = factsIn(run.results[0]!.text)
      assert.strictEqual(model.model, f.story.model.id)
      assert.strictEqual(model.from, "the account's current model")
      assert.isNull((yield* cast(f)).model)
      yield* undoNewest(f, workshop.id)
      assert.strictEqual((yield* cast(f)).model?.model, other.id)
      ok(yield* f.reply(workshop, unlock, "allow"))
      assert.notInclude(yield* f.storyRequest, '"model":"other"')
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("takes no lock off with Set up chats off", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      yield* f.change({ _tag: "Preset", ref: f.story.preset.ref.id })
      yield* f.change({ _tag: "Model", connection: f.story.connection.id, model: f.story.model.id })
      const before = yield* cast(f)
      const run = yield* f.reply(yield* f.beside([{ capability: "chats.setup", mode: "off" }]), [
        changeOf(f, { _tag: "DefaultPreset" }),
        changeOf(f, { _tag: "DefaultModel" })
      ])
      assert.isTrue(run.results.every((r) => r.isError))
      assert.lengthOf(run.asked, 0)
      assert.deepStrictEqual(yield* cast(f), before)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("Undo locks the chat to the version of its preset it stayed on", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Story preset", "OLD WORDS")
      const { ref, doc } = yield* f.api.OpenEditor({ refId: own.id })
      const writer = yield* Writer
      yield* writer.EditRef({
        userId: f.userId,
        refId: own.id,
        doc: JSON.parse(JSON.stringify(doc).replace("OLD WORDS", "NEW WORDS")),
        expectedRowVersion: ref.rowVersion,
        message: null,
        commitDraft: null
      })
      const pinned = own.headRevisionId
      const at = yield* f.api.GetChat({ chatId: f.story.chat.id })
      yield* writer.AddStateEvent({
        userId: f.userId,
        chatId: at.id,
        forkId: at.currentForkId,
        slotId: at.activeLeafSlotId,
        versionId: null,
        scope: null,
        data: { key: "preset.binding", value: { ref: own.id, revision: pinned } }
      })
      const workshop = yield* f.beside([{ capability: "library.presets", mode: "allow" }])
      for (const change of [{ _tag: "DefaultPreset" }, { _tag: "Preset", ref: own.id }]) {
        ok(yield* f.reply(workshop, [changeOf(f, change)]))
        assert.isUndefined((yield* f.facts(workshop)).preset.revision)
        yield* undoNewest(f, workshop.id)
        const { preset } = yield* f.facts(workshop)
        assert.strictEqual(preset.id, own.id)
        assert.strictEqual(preset.revision, pinned)
        assert.strictEqual(preset.from, "this chat")
      }
      const sent = yield* f.storyRequest
      assert.include(sent, "OLD WORDS")
      assert.notInclude(sent, "NEW WORDS")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
