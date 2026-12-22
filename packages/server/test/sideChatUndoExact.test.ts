// What Undo and Revert all leave after a side chat's change (spec/WORKSHOP-CARDS.md §2.1): the whole
// saved state of the story as it was before, a made item only while something uses it, and no success
// said where nothing was taken back. Through the real tools and the worker, with synthetic data.
import { assert, describe, it } from "@effect/vitest"
import type { Chat, ForkId } from "@dreamspan/shared/chat.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import { Reader } from "../src/db/Database.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { besideStory, type Step } from "./support/sideChat.ts"

type Fixture = Effect.Success<typeof besideStory>
const GRANTS = ["library.presets", "library.lorebooks", "library.cards", "library.write", "settings"].map(
  (capability) => ({ capability, mode: "allow" as const })
)
const TAKEN = "This was changed again since, so the newer choice stays."

/** The story's whole folded state where it ends, on the branch shown or another. */
const stateOf = (f: Fixture, forkId?: ForkId) =>
  Effect.gen(function* () {
    const chat = yield* f.api.GetChat({ chatId: f.story.chat.id })
    const at = { chatId: chat.id, slotId: chat.activeLeafSlotId, forkId: forkId ?? chat.currentForkId }
    return foldState(yield* (yield* Reader).StateEventsAt({ userId: f.userId, ...at, displayEnd: true }))
  })
const setup = (f: Fixture, change: Record<string, unknown>): Step => ["change_chat", { chat: f.story.chat.id, change }]
const run = (f: Fixture, workshop: Chat, calls: ReadonlyArray<Step>) =>
  Effect.tap(f.reply(workshop, calls, "allow"), ({ results }) =>
    Effect.sync(() =>
      assert.deepStrictEqual(
        results.filter((r) => r.isError),
        []
      )
    )
  )
const pending = (f: Fixture, workshop: Chat) =>
  Effect.map(f.api.ListRolloutEffects({ chatId: workshop.id }), (all) =>
    // An item's edits are reverted together, and keep what was.
    all.filter((e) => e.undoneAt === null && (e.reversion?.fields.length ?? 0) < (e.reversion?.of.length ?? 1))
  )
const undoNewest = (f: Fixture, workshop: Chat) =>
  Effect.flatMap(pending(f, workshop), ([newest]) => f.api.UndoRolloutEffect(newest!))
/** Why the newest row's Undo refuses. */
const refusal = (f: Fixture, workshop: Chat) =>
  Effect.map(Effect.flip(undoNewest(f, workshop)), (error) => (error as { message: string }).message)
const undoAll = (f: Fixture, workshop: Chat) =>
  Effect.gen(function* () {
    const { rolloutId } = (yield* pending(f, workshop))[0]!
    const report = yield* f.api.UndoRolloutEffects({ chatId: workshop.id, rolloutId })
    return {
      undone: report.undone.map((one) => bare(one.title)),
      refused: report.refused.map((one) => [bare(one.effect.title), one.reason])
    }
  })
/** A row's title without the branch and message it was made at. */
const bare = (title: string) => title.split(" · ")[0]!
const labelOf = (f: Fixture, refId: RefId) => Effect.map(f.api.OpenEditor({ refId }), ({ ref }) => ref.label)

describe("Undo of a card swap", () => {
  /** Mira is in; another version of her was, with choices of every kind, and left. */
  const versions = Effect.gen(function* () {
    const f = yield* besideStory
    const a = f.story.mira.ref.entityId
    const made = yield* f.api.ForkCard({
      refId: f.story.mira.ref.id,
      name: "Mira two",
      nickname: "",
      characterVersion: ""
    })
    const b = made.entityId
    const wren = (yield* f.api.CreateCard({ label: "Wren", name: "Wren" })).entityId
    yield* f.change({ _tag: "Join", entityId: wren })
    const tove = (yield* f.api.CreateCard({ label: "Tove", name: "Tove" })).entityId
    const workshop = yield* f.beside(GRANTS)
    const by = (changes: ReadonlyArray<CastChange>) => Effect.forEach(changes, (change) => f.change(change))
    return { f, a, b, wren, tove, workshop, by }
  })
  const every = (entityId: Chat["id"] | string): ReadonlyArray<CastChange> =>
    [
      { _tag: "CardLorebook", entityId, on: false },
      { _tag: "Role", entityId, role: "narrator" },
      { _tag: "Presence", entityId, present: false }
    ] as never

  it.live("puts back the whole state, whatever either version had kept", () =>
    Effect.gen(function* () {
      const { f, a, b, tove, workshop, by } = yield* versions
      const swap = setup(f, { _tag: "Swap", entityId: b, replaces: a })
      yield* by([
        // Played by the user for a while, before it was in the cast.
        { _tag: "Persona", entityId: b },
        { _tag: "Persona", entityId: tove },
        { _tag: "Join", entityId: b },
        ...every(b),
        { _tag: "Leave", entityId: b }
      ])
      const settings: ReadonlyArray<ReadonlyArray<CastChange>> = [
        [],
        // Then with Mira's own set as well, and one that can't be together with those.
        every(a),
        [
          { _tag: "Role", entityId: a, role: null },
          { _tag: "Presence", entityId: a, present: true },
          { _tag: "Away", entityId: a, away: true }
        ]
      ]
      for (const changes of settings) {
        yield* by(changes)
        const now = yield* f.api.GetChat({ chatId: f.story.chat.id })
        const { fork } = yield* f.api.CreateFork({
          chatId: now.id,
          fromForkId: now.currentForkId!,
          atSlotId: now.activeLeafSlotId
        })
        // The branch made is shown now: the change goes to it, and the other must not notice.
        const before = yield* stateOf(f)
        const there = yield* stateOf(f, now.currentForkId!)
        assert.deepStrictEqual([before.embeddedLorebooks[b], before.roles[b]], [false, "narrator"])
        const beside = yield* f.beside(GRANTS, fork.id)
        yield* run(f, beside, [swap])
        const swapped = yield* stateOf(f)
        assert.include(swapped.participants, b)
        assert.notInclude(swapped.participants, a)
        yield* undoNewest(f, beside)
        assert.deepStrictEqual(yield* stateOf(f), before, JSON.stringify(changes))
        // A second time is no different, nor is Revert all.
        yield* run(f, beside, [swap])
        assert.deepStrictEqual(yield* stateOf(f), swapped)
        assert.lengthOf((yield* undoAll(f, beside)).undone, 1)
        assert.deepStrictEqual(yield* stateOf(f), before)
        assert.deepStrictEqual(yield* stateOf(f, now.currentForkId!), there)
      }
      assert.lengthOf(yield* pending(f, workshop), 0)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("there, back and there again undo one by one, each to what it found", () =>
    Effect.gen(function* () {
      const { f, a, b, workshop, by } = yield* versions
      yield* by([{ _tag: "Join", entityId: b }, ...every(b), { _tag: "Leave", entityId: b }])
      const to = (entityId: string, replaces: string) => setup(f, { _tag: "Swap", entityId, replaces })
      const found: Array<unknown> = []
      for (const call of [to(b, a), to(a, b), to(b, a)]) {
        found.push(yield* stateOf(f))
        yield* run(f, workshop, [call])
      }
      // The same swap once more has nothing to do, and says so.
      const again = yield* f.reply(workshop, [to(b, a)], "allow")
      assert.isTrue(again.results[0]!.isError)
      assert.lengthOf(yield* pending(f, workshop), 3)
      while (found.length > 0) {
        yield* undoNewest(f, workshop)
        assert.deepStrictEqual(yield* stateOf(f), found.pop())
      }
      // In one reply, too.
      const before = yield* stateOf(f)
      yield* run(f, workshop, [to(b, a), setup(f, { _tag: "CardsRotation", on: true }), to(a, b), to(b, a)])
      assert.deepStrictEqual((yield* undoAll(f, workshop)).refused, [])
      assert.deepStrictEqual(yield* stateOf(f), before)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("refuses for a recorded swap that changed nothing, or took one of two versions out", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { f, a, b, wren } = yield* versions
      const cases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
        [[b, wren], "This swap changed nothing, so there is nothing to undo."],
        [[a, b, wren], "Both versions were in the chat before this swap. Change the cast in the chat instead."]
      ]
      for (const [cast, reason] of cases) {
        const workshop = yield* f.beside(GRANTS)
        yield* run(f, workshop, [setup(f, { _tag: "Swap", entityId: b, replaces: a })])
        // As such a swap was recorded before it was refused.
        yield* fixtureSql(config.dataDir, [
          { sql: "DROP TRIGGER IF EXISTS rollout_effects_identity" },
          {
            sql: `UPDATE rollout_effects SET undo_json = json_set(undo_json, '$.prior.state.participants', json(?))
              WHERE undone_at IS NULL`,
            params: [JSON.stringify(cast)]
          }
        ])
        const now = yield* stateOf(f)
        assert.strictEqual(yield* refusal(f, workshop), reason)
        const report = yield* undoAll(f, workshop)
        assert.deepStrictEqual(report, { undone: [], refused: [["Replaced Mira with Mira two", reason]] })
        assert.deepStrictEqual(yield* stateOf(f), now)
        yield* f.change({ _tag: "Swap", entityId: a, replaces: b })
        yield* fixtureSql(config.dataDir, [
          { sql: "UPDATE rollout_effects SET undone_at = created_at, undo_result_json = '{}' WHERE undone_at IS NULL" }
        ])
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})

describe("an item a reply made, and what uses it", () => {
  const make = (f: Fixture, workshop: Chat, label: string) =>
    Effect.gen(function* () {
      yield* run(f, workshop, [["create_preset", { label }]])
      return (yield* f.api.ListLibrary({ kind: "preset" })).find((one) => one.label === label)!
    })
  /** One reply: makes a preset, then what `next` does with it. */
  const makeAnd = (f: Fixture, workshop: Chat, next: (id: RefId) => ReadonlyArray<Step>) =>
    Effect.gen(function* () {
      const calls: Array<Step> = [
        ["create_preset", { label: "Made" }],
        ["get_cast", { chat: f.story.chat.id }]
      ]
      let id = "" as RefId
      f.midReply(
        1,
        Effect.map(f.api.ListLibrary({ kind: "preset" }), (all) => {
          id = all.find((one) => one.label === "Made")!.id
          calls.push(...next(id))
        })
      )
      const { results } = yield* f.reply(workshop, calls, "allow")
      assert.deepStrictEqual(
        results.filter((r) => r.isError),
        []
      )
      return id
    })
  const editing = (id: RefId): Step => ["edit_preset", { preset: id, changes: [{ prompt: "main", text: "MADE" }] }]
  const live = (f: Fixture, id: RefId) =>
    Effect.map(f.api.ListLibrary({ kind: "preset" }), (all) => all.some((one) => one.id === id))

  it.live("Revert all keeps one that a change that stays uses, and says which", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const workshop = yield* f.beside(GRANTS)
      // Made the default, then edited: the newest edit is no reason to bin it before the default is tried.
      const byDefault = yield* makeAnd(f, workshop, (id) => [
        ["change_generation_defaults", { change: { preset: id } }],
        editing(id)
      ])
      yield* api.ChangeGenerationDefaults({ change: { preset: own.id } })
      yield* api.ChangeGenerationDefaults({ change: { preset: byDefault } })
      const kept = yield* undoAll(f, workshop)
      assert.isTrue(yield* live(f, byDefault))
      assert.strictEqual((yield* api.GetGenerationDefaults()).preset, byDefault)
      assert.deepStrictEqual(
        kept.refused.map(([title]) => title),
        ["Changed the default preset to Made", "Created the preset Made"]
      )
      assert.strictEqual(kept.refused[0]![1], TAKEN)
      yield* api.ChangeGenerationDefaults({ change: { preset: own.id } })
      yield* api.RenameRef({
        refId: byDefault,
        label: "Kept",
        subtitle: "",
        expectedRowVersion: (yield* api.OpenEditor({ refId: byDefault })).ref.rowVersion
      })

      // Used by a change that goes back too: both go, whatever else the user chose meanwhile.
      const other = yield* f.beside(GRANTS)
      const before = yield* stateOf(f)
      const free = yield* makeAnd(f, other, (id) => [
        ["change_generation_defaults", { change: { preset: id } }],
        setup(f, { _tag: "Preset", ref: id }),
        editing(id)
      ])
      yield* api.ChangeGenerationDefaults({ change: { judgeEndings: true } })
      yield* f.change({ _tag: "CardsRotation", on: true })
      assert.deepStrictEqual((yield* undoAll(f, other)).refused, [])
      assert.isFalse(yield* live(f, free))
      const defaults = yield* api.GetGenerationDefaults()
      assert.strictEqual(defaults.preset, own.id)
      assert.isTrue(defaults.judgeEndings)
      assert.deepStrictEqual(yield* stateOf(f), { ...before, cardsRotation: true })

      // The user uses it themselves elsewhere: the use here goes back, and the item says where it is used.
      const third = yield* f.beside(GRANTS)
      const shared = yield* makeAnd(f, third, (id) => [setup(f, { _tag: "Preset", ref: id }), editing(id)])
      yield* api.ChangeGenerationDefaults({ change: { preset: shared } })
      const report = yield* undoAll(f, third)
      assert.deepStrictEqual(report.undone, ["Changed the chat's preset to Made"])
      assert.lengthOf(report.refused, 1)
      assert.strictEqual(
        report.refused[0]![1],
        "Still in use: your default preset. Use this item's Undo to confirm moving it to the bin."
      )
      assert.isTrue(yield* live(f, shared))
      assert.deepStrictEqual(yield* stateOf(f), { ...before, cardsRotation: true })
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("its own Undo asks before it leaves a default pointing at nothing", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const workshop = yield* f.beside(GRANTS)
      const uses = (named: string) =>
        Effect.gen(function* () {
          const asked = (yield* Effect.flip(undoNewest(f, workshop))) as {
            message: string
            binConfirmation?: { uses?: ReadonlyArray<string> }
          }
          assert.deepStrictEqual(asked.binConfirmation?.uses, [named], asked.message)
        })
      const defaults: ReadonlyArray<readonly [string, (id: string) => object, object]> = [
        ["your default preset", (preset) => ({ preset }), { preset: null }],
        ["your summary preset", (preset) => ({ lcm: { preset } }), { lcm: { preset: null } }]
      ]
      for (const [named, chosen, none] of defaults) {
        const { id } = yield* make(f, workshop, named)
        yield* api.ChangeGenerationDefaults({ change: chosen(id) as never })
        yield* uses(named)
        assert.isTrue(yield* live(f, id))
        yield* api.ChangeGenerationDefaults({ change: none as never })
        yield* undoNewest(f, workshop)
        assert.isFalse(yield* live(f, id))
      }
      yield* run(f, workshop, [["create_card", { name: "Pilot", description: "A pilot." }]])
      const pilot = (yield* api.ListLibrary({ kind: "card" })).find((one) => one.label === "Pilot")!
      yield* api.SetPersona({ entityId: pilot.entityId, persona: true })
      yield* api.ChangeGenerationDefaults({ change: { persona: pilot.entityId } })
      yield* uses("your default persona")
      yield* api.ChangeGenerationDefaults({ change: { persona: null } })
      // The user's mark on it is still a reason to ask, the default no longer is.
      const marked = (yield* Effect.flip(undoNewest(f, workshop))) as {
        binConfirmation?: { uses?: ReadonlyArray<string> }
      }
      assert.isDefined(marked.binConfirmation)
      assert.isEmpty(marked.binConfirmation!.uses ?? [])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("Retrying the reply that made an item", () => {
  it.live("asks before it bins one that a default or a chat uses", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const defaults = (change: object) => api.ChangeGenerationDefaults({ change: change as never })
      const library = Effect.gen(function* () {
        return [...(yield* api.ListLibrary({ kind: "preset" })), ...(yield* api.ListLibrary({ kind: "card" }))]
      })
      type Made = Effect.Success<typeof library>[number]
      const mark = (entityId: Made["entityId"], persona: boolean) => api.SetPersona({ entityId, persona })
      const preset = (label: string): Step => ["create_preset", { label }]
      const card = (name: string): Step => ["create_card", { name, description: "A pilot." }]
      const each: ReadonlyArray<
        readonly [
          named: string,
          make: (label: string) => Step,
          use: (made: Made) => Effect.Effect<unknown, unknown>,
          free?: (made: Made) => Effect.Effect<unknown, unknown>
        ]
      > = [
        ["your default preset", preset, ({ id }) => defaults({ preset: id }), () => defaults({ preset: null })],
        [
          "your summary preset",
          preset,
          ({ id }) => defaults({ lcm: { preset: id } }),
          () => defaults({ lcm: { preset: null } })
        ],
        [
          "your default persona",
          card,
          ({ entityId }) => Effect.andThen(mark(entityId, true), defaults({ persona: entityId })),
          ({ entityId }) => Effect.andThen(defaults({ persona: null }), mark(entityId, false))
        ],
        [
          `“${f.story.chat.title}”`,
          preset,
          // Unlocked again it would still apply at an earlier message, so that is no way back.
          ({ id }) => f.change({ _tag: "Preset", ref: id })
        ]
      ]
      for (const [at, [named, make, use, free]] of each.entries()) {
        const workshop = yield* f.beside(GRANTS)
        const { versionId } = yield* f.reply(workshop, [make(`Made ${at}`)], "allow")
        const made = (yield* library).find((one) => one.label === `Made ${at}`)!
        const stays = Effect.map(library, (all) => all.some((one) => one.id === made.id))
        const state = Effect.map(api.ListVersionEffects({ versionId }), ([effect]) => effect!.swipe!)
        const retry = Effect.gen(function* () {
          const { activeLeafSlotId } = yield* api.GetChat({ chatId: workshop.id })
          const { entry } = yield* (yield* Reader).GetSlot({ userId: f.userId, slotId: activeLeafSlotId! })
          const { slotId, rowVersion } = entry
          return yield* api.Regenerate({ slotId, expectedRowVersion: rowVersion, autoRevert: versionId })
        })
        assert.isTrue((yield* state).clean, named)
        yield* use(made)
        // What the client asks with; a retry that asks nothing is refused.
        const used = yield* state
        assert.isFalse(used.clean, named)
        assert.strictEqual(used.reason, `Still in use: ${named}.`)
        assert.strictEqual(
          ((yield* Effect.flip(retry)) as { message: string }).message,
          "The reply's changes need review. Try the swipe again."
        )
        assert.isTrue(yield* stays, named)
        if (!free) continue
        yield* free(made)
        assert.isTrue((yield* state).clean, named)
        const again = yield* retry
        assert.isFalse(yield* stays, named)
        // The retry makes its own, and is done before the next.
        const running = (yield* Reader).GetVersion({ userId: f.userId, versionId: again.version.id })
        while ((yield* running).status === "generating") yield* Effect.sleep("20 millis")
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("Revert all of what changes no text", () => {
  it.live("takes back a rename, the archive and a persona mark, and has nothing to do twice", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const wren = yield* api.CreateCard({ label: "Wren", name: "Wren" })
      const state = Effect.gen(function* () {
        const { ref } = yield* api.OpenEditor({ refId: own.id })
        const persona = (yield* api.ListCards()).find((one) => one.entityId === wren.entityId)!.persona ?? false
        return {
          label: ref.label,
          archived: (ref.archivedAt ?? null) !== null,
          persona,
          text: yield* f.mainPrompt(own.id)
        }
      })
      const before = yield* state
      const item = { kind: "preset", item: own.id }
      const renamed: Step = ["rename_ref", { ...item, label: "Renamed", subtitle: "" }]
      const archived: Step = ["set_ref_archived", { ...item, archived: true }]
      const marked: Step = ["set_persona", { card: "Wren", persona: true }]
      const edited: Step = ["edit_preset", { preset: own.id, changes: [{ prompt: "main", text: "OTHER WORDS" }] }]
      for (const calls of [
        [renamed],
        [archived],
        [marked],
        [renamed, edited],
        [edited, renamed, archived, marked],
        [renamed, ["rename_ref", { ...item, label: "Again", subtitle: "" }] as Step, edited]
      ]) {
        const workshop = yield* f.beside(GRANTS)
        yield* run(f, workshop, calls)
        assert.notDeepEqual(yield* state, before)
        const { rolloutId } = (yield* pending(f, workshop))[0]!
        const report = yield* undoAll(f, workshop)
        const name = calls.map(([tool]) => tool).join(", ")
        assert.deepStrictEqual(report.refused, [], name)
        assert.lengthOf(report.undone, calls.length, name)
        assert.deepStrictEqual(yield* state, before, name)
        assert.deepStrictEqual(
          (yield* pending(f, workshop)).map((one) => [one.title, one.kind]),
          [],
          name
        )
        const again = yield* Effect.exit(api.UndoRolloutEffects({ chatId: workshop.id, rolloutId }))
        if (again._tag === "Success") assert.lengthOf(again.value.undone, 0, name)
        assert.deepStrictEqual(yield* state, before)
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("never past what the user set by hand after, though the assistant had set it back", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const wren = yield* api.CreateCard({ label: "Wren", name: "Wren" })
      const chatId = f.story.chat.id
      const pins = Effect.map(
        fixtureSql(
          config.dataDir,
          [{ sql: "SELECT count(*) AS n FROM chat_pins WHERE chat_id = ?", params: [chatId] }],
          {
            readOnly: true
          }
        ),
        (rows) => (rows as unknown as ReadonlyArray<ReadonlyArray<{ n: number }>>)[0]![0]!.n > 0
      )
      const cases: ReadonlyArray<
        readonly [(on: boolean) => Step, Effect.Effect<unknown, unknown>, Effect.Effect<boolean, unknown>]
      > = [
        [
          (pinned) => ["set_chat_pin", { chat: chatId, pinned }],
          api.SetChatPin({ chatId, pinned: true, leaf: null }),
          pins
        ],
        [
          (persona) => ["set_persona", { card: "Wren", persona }],
          api.SetPersona({ entityId: wren.entityId, persona: true }),
          Effect.map(api.ListCards(), (all) => all.find((one) => one.entityId === wren.entityId)!.persona ?? false)
        ],
        [
          (archived) => ["set_ref_archived", { kind: "preset", item: own.id, archived }],
          api.SetRefArchived({ refId: own.id, archived: true }),
          Effect.map(api.OpenEditor({ refId: own.id }), ({ ref }) => (ref.archivedAt ?? null) !== null)
        ]
      ]
      for (const [step, byHand, read] of cases) {
        const workshop = yield* f.beside(GRANTS)
        yield* run(f, workshop, [step(true), step(false)])
        assert.isFalse(yield* read)
        yield* byHand
        const report = yield* undoAll(f, workshop)
        assert.isTrue(yield* read, JSON.stringify(step(true)))
        assert.deepStrictEqual(report.undone, [])
        assert.lengthOf(report.refused, 2)
        // Without the user's own, both go back.
        const next = yield* f.beside(GRANTS)
        yield* run(f, next, [step(false), step(true)])
        assert.deepStrictEqual((yield* undoAll(f, next)).refused, [])
        assert.isTrue(yield* read)
      }
      assert.strictEqual(yield* labelOf(f, own.id), "Noir prose")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})
