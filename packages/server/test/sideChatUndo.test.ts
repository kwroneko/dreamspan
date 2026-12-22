// Undo of what the workshop beside a story changed in one reply (spec/WORKSHOP-CARDS.md §2.1): each
// change goes by what it wrote itself, so an unrelated one never holds it back, and a newer choice of
// the same thing always does. Through the real tools and the database worker, with synthetic data and
// a scripted loopback provider only.
import { assert, describe, it } from "@effect/vitest"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import type { Chat } from "@dreamspan/shared/chat.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { textField } from "@dreamspan/shared/editing.ts"
import type { UndoAllReport } from "@dreamspan/shared/workshopApi.ts"
import { Effect } from "effect"
import { Writer } from "../src/db/Database.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { besideStory, type Step } from "./support/sideChat.ts"

type Fixture = Effect.Success<typeof besideStory>
const GM = "TTRPG (GM + Writer)"
const DEFAULT = "Default (built-in)"
const PRESETS = [{ capability: "library.presets", mode: "allow" }] as const

const here = (f: Fixture) =>
  Effect.gen(function* () {
    const now = yield* f.api.GetChat({ chatId: f.story.chat.id })
    return { chatId: now.id, slotId: now.activeLeafSlotId, forkId: now.currentForkId }
  })
const cast = (f: Fixture) => Effect.flatMap(here(f), (at) => f.api.GetCast(at))
const noteOf = (f: Fixture, id: string) =>
  Effect.flatMap(here(f), (at) => f.api.ListChatNotes(at)).pipe(
    Effect.map((notes) => notes.find((note) => note.ref.id === id))
  )
/** What Undo has to put back: every setting of the chat, and the note. */
const standing = (f: Fixture, note: string) =>
  Effect.gen(function* () {
    const found = yield* noteOf(f, note)
    return { cast: { ...(yield* cast(f)), slotId: null }, text: found?.doc.content, active: found?.active }
  })
const setup = (f: Fixture, change: Record<string, unknown>): Step => ["change_chat", { chat: f.story.chat.id, change }]
const makeNote = (f: Fixture, title = "Weather", content = "It rains.") =>
  Effect.gen(function* () {
    const note = yield* f.api.CreateChatNote({ chatId: f.story.chat.id, title, content })
    yield* f.change({ _tag: "Note", entityId: note.entityId, active: true })
    return (yield* noteOf(f, note.id))!.ref
  })
const edit = (f: Fixture, note: { id: string; headRevisionId: string }, content = "The sun is out."): Step => [
  "edit_chat_note",
  { chat: f.story.chat.id, note: note.id, revision: note.headRevisionId, content }
]
const remove = (f: Fixture, note: { id: string }): Step => [
  "delete_chat_note",
  { chat: f.story.chat.id, note: note.id }
]
const run = (f: Fixture, workshop: Chat, calls: ReadonlyArray<Step>) =>
  Effect.tap(f.reply(workshop, calls), ({ results }) =>
    Effect.sync(() =>
      assert.deepStrictEqual(
        results.filter((r) => r.isError),
        []
      )
    )
  )
const pending = (f: Fixture, workshop: Chat) =>
  Effect.map(f.api.ListRolloutEffects({ chatId: workshop.id }), (all) => all.filter((e) => e.undoneAt === null))
const newest = (f: Fixture, workshop: Chat) => Effect.map(pending(f, workshop), (all) => all[0]!)
const undoNewest = (f: Fixture, workshop: Chat) =>
  Effect.flatMap(newest(f, workshop), (effect) => f.api.UndoRolloutEffect(effect))
/** Leaves this setting out of what every change of defaults kept, as those recorded before did. */
const forget = (dataDir: string, key: string) => {
  const left = (at: string) => `(SELECT json_group_array(json(value)) FROM json_each(undo_json, '$.${at}')
    WHERE json_extract(value, '$.key') <> '${key}')`
  return fixtureSql(dataDir, [
    { sql: "DROP TRIGGER IF EXISTS rollout_effects_identity" },
    {
      sql: `UPDATE rollout_effects SET undo_json = json_set(undo_json, '$.prior', ${left("prior")}, '$.next', ${left("next")})
        WHERE json_extract(undo_json, '$.operation') = 'ChangeGenerationDefaults'`
    }
  ])
}
/** The row of the change whose title starts so, and why its Undo refuses. */
const refusal = (f: Fixture, workshop: Chat, title: string) =>
  Effect.gen(function* () {
    const effect = (yield* pending(f, workshop)).find((e) => e.title.startsWith(title))
    assert.isDefined(effect, title)
    return ((yield* Effect.flip(f.api.UndoRolloutEffect(effect!))) as { message: string }).message
  })
const undoAll = (f: Fixture, workshop: Chat) =>
  Effect.gen(function* () {
    const { rolloutId } = yield* newest(f, workshop)
    return yield* f.api.UndoRolloutEffects({ chatId: workshop.id, rolloutId })
  })
/** The user's own save of a library item's text. */
const typeField = (f: Fixture, refId: RefId, name: string, content: string) =>
  Effect.gen(function* () {
    const field = textField([name])
    const { ref } = yield* f.api.OpenEditor({ refId })
    const draft = yield* f.api.SaveEditorDraft({
      refId,
      field,
      draftId: null,
      content,
      expectedRowVersion: null,
      expectedSession: null,
      baseRevisionId: ref.headRevisionId
    })
    yield* f.api.CommitEditorDrafts({
      refId,
      expectedRowVersion: ref.rowVersion,
      fields: [{ field, draftId: draft.id, expectedRowVersion: draft.rowVersion }],
      message: null
    })
  })
const reasons = (report: UndoAllReport) => report.refused.map((one) => one.reason)
const TAKEN = "This was changed again since, so the newer choice stays."
const EDITED = "The note was edited since. Its history has the earlier text."
const GONE = "The message it was made at is gone. Change it back in the chat instead."
/** What the user types into a note's text here, and maybe saves. */
const type = (f: Fixture, refId: RefId, content: string, save: boolean) =>
  Effect.gen(function* () {
    const chatNote = yield* here(f)
    const open = yield* f.api.OpenEditor({ refId, chatNote })
    const field = textField(["content"])
    const draft = yield* f.api.SaveEditorDraft({
      refId,
      field,
      scope: open.chatNote!.scope,
      draftId: null,
      content,
      expectedRowVersion: null,
      expectedSession: null,
      baseRevisionId: open.ref.headRevisionId
    })
    if (save)
      yield* f.api.CommitEditorDrafts({
        refId,
        chatNote,
        expectedRowVersion: open.ref.rowVersion,
        fields: [{ field, draftId: draft.id, expectedRowVersion: draft.rowVersion }],
        message: null
      })
  })

describe("Undo of a reply that changed the setup and a note", () => {
  it.live("Revert all puts everything back, whichever came first", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const other = yield* f.api.AddUserModel({ connectionId: f.story.connection.id, key: "other", overrides: {} })
      const lock = setup(f, { _tag: "Preset", ref: own.id })
      const workshop = yield* f.beside(PRESETS)
      const note = yield* makeNote(f)
      const second = yield* makeNote(f, "Harbour", "Boats.")
      const model = setup(f, { _tag: "Model", connection: f.story.connection.id, model: other.id })
      const orders: ReadonlyArray<ReadonlyArray<Step>> = [
        [lock, edit(f, note)],
        [edit(f, second), lock],
        [
          setup(f, { _tag: "Workflow", ref: GM }),
          setup(f, { _tag: "SlotPreset", stage: "Game Master", ref: own.id }),
          model,
          lock
        ]
      ]
      for (const order of orders) {
        const before = [yield* standing(f, note.id), yield* standing(f, second.id)]
        const calls =
          order === orders[2] ? [...order, edit(f, (yield* noteOf(f, note.id))!.ref), remove(f, note)] : order
        yield* run(f, workshop, calls)
        assert.notDeepEqual([yield* standing(f, note.id), yield* standing(f, second.id)], before)
        const report = yield* undoAll(f, workshop)
        assert.deepStrictEqual(report.refused, [])
        assert.lengthOf(report.undone, calls.length)
        assert.deepStrictEqual([yield* standing(f, note.id), yield* standing(f, second.id)], before)
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("one at a time, newest first or not, each takes back only its own", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const next = yield* f.preset("Pulp prose", "PULP WORDS")
      const note = yield* makeNote(f)
      const before = yield* standing(f, note.id)
      const workshop = yield* f.beside(PRESETS)
      const calls = [
        setup(f, { _tag: "Preset", ref: own.id }),
        setup(f, { _tag: "Workflow", ref: GM }),
        edit(f, note),
        setup(f, { _tag: "Preset", ref: next.id }),
        remove(f, note)
      ]
      yield* run(f, workshop, calls)
      yield* Effect.forEach(calls, () => undoNewest(f, workshop))
      assert.deepStrictEqual(yield* standing(f, note.id), before)

      // Out of order: the workflow is not held back by what came after it, the older preset is.
      yield* run(f, workshop, [
        setup(f, { _tag: "Preset", ref: own.id }),
        setup(f, { _tag: "Workflow", ref: GM }),
        setup(f, { _tag: "Preset", ref: next.id })
      ])
      const [, workflow, preset] = yield* pending(f, workshop)
      yield* f.api.UndoRolloutEffect(workflow!)
      assert.isUndefined((yield* cast(f)).workflowBinding)
      assert.strictEqual((yield* cast(f)).preset, next.id)
      const why = (yield* Effect.flip(f.api.UndoRolloutEffect(preset!))) as { message: string }
      assert.strictEqual(why.message, "Undo the later preset change first.")
      yield* undoNewest(f, workshop)
      yield* undoNewest(f, workshop)
      assert.deepStrictEqual(yield* standing(f, note.id), before)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("never undoes over the user's newer choice of the same setting, even an equal one", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const next = yield* f.preset("Pulp prose", "PULP WORDS")
      const note = yield* makeNote(f)
      const workshop = yield* f.beside(PRESETS)
      const taken = "This was changed again since, so the newer choice stays."
      const { entityId } = f.story.mira.ref
      const changes: ReadonlyArray<readonly [string, Record<string, unknown>, ReadonlyArray<CastChange>]> = [
        [
          "Changed the chat's preset",
          { _tag: "Preset", ref: own.id },
          [
            { _tag: "Preset", ref: next.id },
            { _tag: "Preset", ref: own.id }
          ]
        ],
        ["Changed the chat's workflow", { _tag: "Workflow", ref: GM }, [{ _tag: "Workflow", ref: "builtin:ttrpg-gm" }]],
        ["Took ", { _tag: "Leave", entityId }, [{ _tag: "Join", entityId }]]
      ]
      for (const [title, change, byHand] of changes) {
        yield* run(f, workshop, [setup(f, change), edit(f, (yield* noteOf(f, note.id))!.ref, title)])
        for (const one of byHand) yield* f.change(one)
        const now = yield* standing(f, note.id)
        assert.strictEqual(yield* refusal(f, workshop, title), taken)
        const report = yield* undoAll(f, workshop)
        assert.deepStrictEqual(reasons(report), [taken])
        assert.lengthOf(report.undone, 1)
        assert.deepStrictEqual((yield* standing(f, note.id)).cast, now.cast)
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("undoes over another setting the user changed, and keeps that one", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const other = yield* f.api.AddUserModel({ connectionId: f.story.connection.id, key: "other", overrides: {} })
      const workshop = yield* f.beside(PRESETS)
      const { entityId } = f.story.mira.ref
      yield* run(f, workshop, [setup(f, { _tag: "Preset", ref: own.id })])
      yield* f.change({ _tag: "Model", connection: f.story.connection.id, model: other.id })
      yield* f.change({ _tag: "Presence", entityId, present: false })
      yield* f.api.RenameChat({ chatId: f.story.chat.id, name: "Renamed by hand" })
      const away = (yield* cast(f)).absent
      yield* undoNewest(f, workshop)
      const now = yield* cast(f)
      assert.isFalse(now.presetLocked ?? false)
      assert.strictEqual(now.model?.model, other.id)
      assert.deepStrictEqual(now.absent, away)

      // Nor does an unrelated change hold back a rename.
      yield* run(f, workshop, [["rename_chat", { chat: f.story.chat.id, name: "Renamed for you" }]])
      yield* f.change({ _tag: "DefaultModel" })
      yield* undoNewest(f, workshop)
      assert.strictEqual((yield* f.api.GetChat({ chatId: f.story.chat.id })).title, "Renamed by hand")
      yield* run(f, workshop, [["rename_chat", { chat: f.story.chat.id, name: "Renamed for you" }]])
      yield* f.api.RenameChat({ chatId: f.story.chat.id, name: "Mine again" })
      assert.strictEqual(yield* refusal(f, workshop, "Renamed"), "The chat was renamed again since.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("Undo and the cast", () => {
  /** Mira and Bram are in, Bram away and Mira muted, and Tobin is played by the user; Wren and Sable are not in. */
  const peopled = Effect.gen(function* () {
    const f = yield* besideStory
    const own = yield* f.preset("Noir prose", "NOIR WORDS")
    const card = (name: string) => f.api.CreateCard({ label: name, name })
    const bramCard = yield* card("Bram")
    const bram = bramCard.entityId
    const wren = (yield* card("Wren")).entityId
    const sable = (yield* card("Sable")).entityId
    const mira = f.story.mira.ref.entityId
    // A swap goes to another variant of the same card.
    const variant = (refId: RefId, name: string) =>
      Effect.map(f.api.ForkCard({ refId, name, nickname: "", characterVersion: "" }), (made) => made.entityId)
    const miraToo = yield* variant(f.story.mira.ref.id, "Mira too")
    const bramToo = yield* variant(bramCard.id, "Bram too")
    yield* f.change({ _tag: "Join", entityId: bram })
    yield* f.change({ _tag: "Away", entityId: bram, away: true })
    yield* f.change({ _tag: "Presence", entityId: mira, present: false })
    const workshop = yield* f.beside([...PRESETS, { capability: "library.cards", mode: "allow" }])
    return { f, own, workshop, mira, miraToo, bram, bramToo, wren, sable }
  })
  const people = (f: Fixture) =>
    Effect.map(cast(f), ({ participants, absent, away, playedByMe }) => ({ participants, absent, away, playedByMe }))

  it.live("undoing a preset leaves the cast as the user changed it since", () =>
    Effect.gen(function* () {
      const { f, own, workshop, mira, miraToo, bram, wren, sable } = yield* peopled
      const locked = (yield* cast(f)).presetLocked ?? false
      const byHand: ReadonlyArray<ReadonlyArray<CastChange>> = [
        [
          { _tag: "Presence", entityId: bram, present: false },
          { _tag: "Join", entityId: wren }
        ],
        [
          { _tag: "Join", entityId: sable },
          { _tag: "Leave", entityId: wren }
        ],
        [{ _tag: "Persona", entityId: wren }],
        [{ _tag: "Swap", entityId: miraToo, replaces: mira }]
      ]
      for (const changes of byHand) {
        const before = yield* people(f)
        yield* run(f, workshop, [setup(f, { _tag: "Preset", ref: own.id })])
        assert.strictEqual((yield* cast(f)).preset, own.id)
        for (const change of changes) yield* f.change(change)
        const left = yield* people(f)
        assert.notDeepEqual(left, before)
        yield* undoNewest(f, workshop)
        assert.deepStrictEqual(yield* people(f), left, changes[0]!._tag)
        const now = yield* cast(f)
        assert.strictEqual(now.presetLocked ?? false, locked)
        assert.notStrictEqual(now.preset, own.id)
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("undoing only the preset of a reply keeps who joined in it, and the join undoes after", () =>
    Effect.gen(function* () {
      const { f, own, workshop, wren } = yield* peopled
      const before = yield* people(f)
      yield* run(f, workshop, [setup(f, { _tag: "Preset", ref: own.id }), setup(f, { _tag: "Join", entityId: wren })])
      const joined = yield* people(f)
      assert.include(joined.participants, wren)
      const [, preset] = yield* pending(f, workshop)
      yield* f.api.UndoRolloutEffect(preset!)
      assert.deepStrictEqual(yield* people(f), joined)
      assert.notStrictEqual((yield* cast(f)).preset, own.id)
      yield* undoNewest(f, workshop)
      assert.deepStrictEqual(yield* people(f), before)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("undoing a change of the cast itself puts it back exactly", () =>
    Effect.gen(function* () {
      const { f, workshop, mira, miraToo, bram, bramToo, wren } = yield* peopled
      const before = yield* people(f)
      const changes: ReadonlyArray<CastChange> = [
        { _tag: "Join", entityId: wren },
        { _tag: "Leave", entityId: mira },
        { _tag: "Leave", entityId: bram },
        { _tag: "Persona", entityId: wren },
        { _tag: "Swap", entityId: miraToo, replaces: mira },
        { _tag: "Swap", entityId: bramToo, replaces: bram }
      ]
      for (const change of changes) {
        yield* run(f, workshop, [setup(f, change)])
        assert.notDeepEqual(yield* people(f), before, change._tag)
        yield* undoNewest(f, workshop)
        assert.deepStrictEqual(yield* people(f), before, change._tag)
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("why an Undo is refused", () => {
  it.live("says the story has gone on, and still takes the note back", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const note = yield* makeNote(f)
      const workshop = yield* f.beside(PRESETS)
      yield* run(f, workshop, [setup(f, { _tag: "Preset", ref: own.id }), edit(f, note)])
      yield* f.storyReply
      const report = yield* undoAll(f, workshop)
      assert.deepStrictEqual(reasons(report), ["The story has gone on since. Change it back in the chat instead."])
      assert.strictEqual((yield* noteOf(f, note.id))!.doc.content, "It rains.")
      assert.strictEqual((yield* cast(f)).preset, own.id)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("tells the user's unsaved text in a note from a newer saved one, and both from a restored note", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const note = yield* makeNote(f)
      const workshop = yield* f.beside()
      yield* run(f, workshop, [edit(f, note)])
      yield* type(f, note.id, "Half a sente", false)
      assert.strictEqual(
        yield* refusal(f, workshop, "Edited the note Weather"),
        "You have unsaved text in this note. Discard it before undoing this change."
      )
      const other = yield* makeNote(f, "Harbour", "Boats.")
      yield* run(f, workshop, [edit(f, other)])
      yield* type(f, other.id, "The user's own.", true)
      assert.strictEqual(
        yield* refusal(f, workshop, "Edited the note Harbour"),
        "The note was edited since. Its history has the earlier text."
      )
      assert.strictEqual((yield* noteOf(f, other.id))!.doc.content, "The user's own.")

      yield* run(f, workshop, [remove(f, other)])
      const item = (yield* f.api.ListBin({ limit: 50, before: null })).find((one) => one.title === "Harbour")!
      yield* f.api.RestoreBinItem({ itemId: item.id })
      assert.strictEqual(
        yield* refusal(f, workshop, "Moved the note Harbour"),
        "The note was already restored from the bin."
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("what a change's row and step say", () => {
  it.live("names what the chat uses now, and keeps saying it", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const other = yield* f.api.AddUserModel({
        connectionId: f.story.connection.id,
        key: "vendor/other-1",
        overrides: { name: "Other Model" }
      })
      const workshop = yield* f.beside(PRESETS)
      const { model, connection } = f.story
      yield* run(f, workshop, [
        setup(f, { _tag: "Preset", ref: own.id }),
        setup(f, { _tag: "DefaultPreset" }),
        setup(f, { _tag: "Model", connection: connection.id, model: other.id }),
        setup(f, { _tag: "DefaultModel" }),
        setup(f, { _tag: "Workflow", ref: GM }),
        setup(f, { _tag: "SlotPreset", stage: "Game Master", ref: own.id }),
        setup(f, { _tag: "SlotPreset", stage: "Game Master", ref: "same" }),
        setup(f, { _tag: "SlotPreset", stage: "Game Master", ref: null })
      ])
      const titles = Effect.map(pending(f, workshop), (all) => all.map((e) => String(e.undo!.scopeTitle)).toReversed())
      const said = yield* titles
      assert.deepStrictEqual(said, [
        "Changed the chat's preset to Noir prose",
        "Unlocked the chat's preset (now Preset)",
        "Changed the chat's model to Other Model",
        `Unlocked the chat's model (now ${model.key})`,
        `Changed the chat's workflow to ${GM}`,
        "Changed the stages' preset to Noir prose",
        "Changed the stages' preset to the chat's own",
        said[7]!
      ])
      assert.match(said[7]!, /^Unlocked the stages' preset \(now .+\)$/)
      assert.isTrue((yield* pending(f, workshop)).every((e) => e.title.startsWith(String(e.undo!.scopeTitle))))
      yield* f.api.RenameRef({ refId: own.id, label: "Renamed", subtitle: "", expectedRowVersion: own.rowVersion })
      assert.deepStrictEqual(yield* titles, said)
      // The built-in Default by its name too.
      yield* f.change({ _tag: "Preset", ref: own.id })
      yield* f.api.ChangeGenerationDefaults({ change: { preset: null } })
      yield* run(f, workshop, [setup(f, { _tag: "DefaultPreset" })])
      assert.strictEqual((yield* titles).at(-1), `Unlocked the chat's preset (now ${DEFAULT})`)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("rows name what each change did, and an older one says what to undo first", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const mira = f.story.mira.ref
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const card = (name: string) => api.CreateCard({ label: name, name })
      const [ren, sable] = [yield* card("Ren"), yield* card("Sable")]
      const older = yield* api.ForkCard({ refId: ren.id, name: "Older Ren", nickname: "", characterVersion: "" })
      const lore = yield* api.CreateLorebook({ label: "Outside lore" })
      const note = yield* makeNote(f)
      const workshop = yield* f.beside([
        ...PRESETS,
        { capability: "library.cards", mode: "allow" },
        { capability: "library.lorebooks", mode: "allow" }
      ])
      const rows: ReadonlyArray<readonly [Record<string, unknown>, string, string]> = [
        [{ _tag: "Join", entityId: ren.id }, "Added Ren", "cast"],
        [{ _tag: "Join", entityId: sable.id }, "Added Sable", "cast"],
        [{ _tag: "Swap", entityId: older.id, replaces: ren.id }, "Replaced Ren with Older Ren", "cast"],
        [{ _tag: "Leave", entityId: sable.id }, "Took out Sable", "cast"],
        [{ _tag: "Persona", entityId: sable.id }, "Changed your persona to Sable", "cast"],
        [{ _tag: "Lorebook", ref: lore.id, active: true }, "Switched on the lorebook Outside lore", "lorebook"],
        [{ _tag: "Lorebook", ref: lore.id, active: false }, "Switched off the lorebook Outside lore", "lorebook"],
        [
          { _tag: "CardLorebook", entityId: mira.id, on: false },
          `Switched off ${mira.label}'s own lorebook`,
          "lorebook"
        ],
        [{ _tag: "CardLorebook", entityId: mira.id, on: true }, `Switched on ${mira.label}'s own lorebook`, "lorebook"],
        [{ _tag: "Note", note: note.id, active: false }, "Switched off the note Weather", "note"],
        [{ _tag: "Note", note: note.id, active: true }, "Switched on the note Weather", "note"],
        [{ _tag: "ReplyOrder", order: "list" }, "Changed who replies to List order", "reply order"],
        [{ _tag: "ReplyOrder", order: "manual" }, "Changed who replies to Manual", "reply order"],
        [{ _tag: "CardsRotation", on: true }, "Turned on card swap", "card swap"],
        [{ _tag: "CardsRotation", on: false }, "Turned off card swap", "card swap"],
        [{ _tag: "AgentEnabled", on: true }, "Turned on tools for replies", "tools"],
        [{ _tag: "AgentEnabled", on: false }, "Turned off tools for replies", "tools"],
        [{ _tag: "AgentTools", tools: ["roll_dice", "search_chat"] }, "Chose 2 tools for replies", "tools"],
        [{ _tag: "AgentTools", tools: null }, "Went back to the app's default tools for replies", "tools"],
        [{ _tag: "Preset", ref: own.id }, "Changed the chat's preset to Noir prose", "preset"],
        [{ _tag: "DefaultPreset" }, "Unlocked the chat's preset (now Preset)", "preset"]
      ]
      yield* run(
        f,
        workshop,
        rows.map(([change]) => setup(f, change))
      )
      const made = [...(yield* pending(f, workshop))].reverse()
      assert.deepStrictEqual(
        made.map((row) => row.title.split(" · ")[0]),
        rows.map(([, title]) => title)
      )
      const what = ([change, , setting]: (typeof rows)[number]) =>
        setting === "cast" || setting === "preset"
          ? setting
          : [change._tag, change.ref, change.entityId, change.note].join(" ")
      for (const [at, row] of rows.entries()) {
        const [, title, setting] = row
        if (!rows.slice(at + 1).some((later) => what(later) === what(row))) continue
        const message = ((yield* Effect.flip(api.UndoRolloutEffect(made[at]!))) as { message: string }).message
        assert.strictEqual(message, `Undo the later ${setting} change first.`, title)
      }
      const report = yield* undoAll(f, workshop)
      assert.deepStrictEqual(report.refused, [])
      // The user's own in between is theirs, not the assistant's.
      yield* run(f, workshop, [setup(f, { _tag: "Join", entityId: ren.id })])
      yield* f.change({ _tag: "Join", entityId: sable.entityId })
      yield* run(f, workshop, [setup(f, { _tag: "Leave", entityId: sable.id })])
      assert.strictEqual(yield* refusal(f, workshop, "Added Ren"), TAKEN)
      const refused = yield* undoAll(f, workshop)
      assert.deepStrictEqual(refused.refused, [])
      assert.strictEqual(yield* refusal(f, workshop, "Added Ren"), TAKEN)
      // A name and a pin go the same way.
      const chat = f.story.chat.id
      yield* run(f, workshop, [
        ["rename_chat", { chat, name: "One" }],
        ["rename_chat", { chat, name: "Two" }],
        ["set_chat_pin", { chat, pinned: true }],
        ["set_chat_pin", { chat, pinned: false }]
      ])
      const [, pin, , rename] = yield* pending(f, workshop)
      const why = (effect: typeof pin) =>
        Effect.map(Effect.flip(api.UndoRolloutEffect(effect!)), (error) => (error as { message: string }).message)
      assert.strictEqual(yield* why(pin), "Undo the later pin change first.")
      assert.strictEqual(yield* why(rename), "Undo the later rename first.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("steps name the note and the story, never an id", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const note = yield* makeNote(f)
      const workshop = yield* f.beside([...PRESETS, { capability: "chats.setup", mode: "ask" }])
      const calls = [
        edit(f, note),
        edit(f, note, "Too late."),
        remove(f, note),
        setup(f, { _tag: "Preset", ref: own.id }),
        ["get_cast", { chat: f.story.chat.id }] as Step
      ]
      const story = `“${f.story.chat.title}”`
      const expected = ["“Weather”", "“Weather”", "“Weather”", story, story]
      const titles = (versionId: string) =>
        Effect.map(f.api.GetRolloutSteps({ versionId: versionId as never }), (steps) =>
          steps.flatMap((step) => (step.kind === "tool" ? [step.title] : []))
        )
      const declined = yield* f.reply(workshop, calls, "deny")
      assert.deepStrictEqual(yield* titles(declined.versionId), expected)
      assert.isTrue(declined.asked.every((prompt) => prompt.presentation?.title !== undefined))
      const allowed = yield* f.reply(workshop, calls, "allow")
      assert.deepStrictEqual(
        allowed.results.map((r) => r.isError),
        [false, true, false, false, false]
      )
      assert.deepStrictEqual(yield* titles(allowed.versionId), expected)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("a step while its question is open", () => {
  it.live("names the story or the note from the start, and never an id", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const note = yield* makeNote(f)
      const chat = f.story.chat.id
      const story = `“${f.story.chat.title}”`
      const calls: ReadonlyArray<readonly [Step, string]> = [
        [setup(f, { _tag: "Preset", ref: own.id }), story],
        [["get_cast", { chat }], story],
        [["set_chat_pin", { chat, pinned: true }], story],
        [["list_chat_notes", { chat, note: note.id }], story],
        [["generate_reply", { chat }], story],
        [edit(f, note), "“Weather”"],
        [remove(f, note), "“Weather”"],
        // What it couldn't find has no name to show.
        [["get_cast", { chat: note.id }], ""],
        [["delete_chat_note", { chat, note: chat }], ""]
      ]
      // Asked for the preset's class first, then for the change; every other class as it comes.
      const asks = ["chats.read", "chats.setup", "generate"].map((capability) => ({ capability, mode: "ask" as const }))
      for (const answer of ["deny", "allow"] as const)
        for (const [step, title] of calls) {
          if (step[0] === "generate_reply" && answer === "allow") continue
          const workshop = yield* f.beside(asks)
          const run = yield* f.reply(workshop, [step], answer)
          const of = JSON.stringify([step, answer, run.titles])
          if (title !== "") assert.isAbove(run.asked.length, 0, of)
          assert.isTrue(
            run.asked.every((prompt) => prompt.presentation?.title === title),
            of
          )
          assert.isEmpty(
            run.titles.filter(([tool, shown]) => tool === step[0] && shown !== "" && shown !== title),
            of
          )
          // Once known it stays, also between its answer and its result.
          const known = run.titles.map(([, shown]) => shown)
          assert.isTrue(
            known.slice(known.indexOf(title)).every((shown) => shown === title),
            of
          )
          const steps = yield* f.api.GetRolloutSteps({ versionId: run.versionId })
          assert.deepStrictEqual(
            steps.flatMap((one) => (one.kind === "tool" ? [one.title] : [])),
            [title],
            of
          )
        }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("Revert all past a change that can't be taken back", () => {
  it.live("takes back the rest, and says why each one stays", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const next = yield* f.preset("Pulp prose", "PULP WORDS")
      const note = yield* makeNote(f)
      const other = yield* makeNote(f, "Harbour", "Boats.")
      const workshop = yield* f.beside(PRESETS)
      yield* run(f, workshop, [
        edit(f, note),
        setup(f, { _tag: "Workflow", ref: GM }),
        edit(f, other),
        setup(f, { _tag: "Preset", ref: own.id })
      ])
      yield* type(f, other.id, "The user's own.", true)
      yield* f.change({ _tag: "Preset", ref: next.id })
      const report = yield* undoAll(f, workshop)
      assert.deepStrictEqual(reasons(report), [TAKEN, EDITED])
      assert.match(report.refused[0]!.effect.title, /^Changed the chat's preset/)
      assert.match(report.refused[1]!.effect.title, /^Edited the note Harbour/)
      assert.lengthOf(report.undone, 2)
      const now = yield* cast(f)
      assert.isUndefined(now.workflowBinding)
      assert.strictEqual(now.preset, next.id)
      assert.strictEqual((yield* noteOf(f, note.id))!.doc.content, "It rains.")
      assert.strictEqual((yield* noteOf(f, other.id))!.doc.content, "The user's own.")
      // What stayed still says so, and nothing else is left to take back.
      const again = yield* undoAll(f, workshop)
      assert.isEmpty(again.undone)
      assert.lengthOf(again.refused, 2)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("keeps an older change that a kept newer one builds on", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const next = yield* f.preset("Pulp prose", "PULP WORDS")
      const note = yield* makeNote(f)
      const second = yield* makeNote(f, "Harbour", "Boats.")
      const workshop = yield* f.beside(PRESETS)
      // The same setting, the same note and the chat's name, each changed twice; the user then
      // sets each to what the first change made it.
      yield* run(f, workshop, [
        setup(f, { _tag: "Preset", ref: own.id }),
        setup(f, { _tag: "Preset", ref: next.id }),
        ["rename_chat", { chat: f.story.chat.id, name: "First name" }],
        ["rename_chat", { chat: f.story.chat.id, name: "Second name" }],
        edit(f, second),
        edit(f, note, "The sun is out.")
      ])
      yield* run(f, workshop, [
        edit(f, (yield* noteOf(f, note.id))!.ref, "Snow."),
        setup(f, { _tag: "Workflow", ref: GM })
      ])
      yield* f.change({ _tag: "Preset", ref: own.id })
      yield* f.api.RenameChat({ chatId: f.story.chat.id, name: "First name" })
      yield* type(f, note.id, "The sun is out.", true)
      const later = yield* undoAll(f, workshop)
      assert.deepStrictEqual(reasons(later), [EDITED])
      assert.lengthOf(later.undone, 1)
      const { rolloutId } = (yield* pending(f, workshop)).at(-1)!
      const report = yield* f.api.UndoRolloutEffects({ chatId: workshop.id, rolloutId })
      const renamed = "The chat was renamed again since."
      assert.deepStrictEqual(reasons(report), [EDITED, renamed, renamed, TAKEN, TAKEN])
      assert.lengthOf(report.undone, 1)
      assert.strictEqual((yield* cast(f)).preset, own.id)
      assert.strictEqual((yield* f.api.GetChat({ chatId: f.story.chat.id })).title, "First name")
      assert.strictEqual((yield* noteOf(f, note.id))!.doc.content, "The sun is out.")
      assert.strictEqual((yield* noteOf(f, second.id))!.doc.content, "Boats.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("library items: an edited one the user changed since keeps every edit, the others go back", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const workshop = yield* f.beside([
        ...PRESETS,
        { capability: "library.write", mode: "allow" },
        { capability: "library.cards", mode: "allow" }
      ])
      const card = (yield* api.CreateCard({ label: "Bram", name: "Bram" })).id
      const free = (yield* api.CreateCard({ label: "Wren", name: "Wren" })).id
      const describing = (refId: RefId, text: string): Step => [
        "edit_card",
        { card: refId, changes: [{ field: "description", text }] }
      ]
      const text = (refId: RefId) => Effect.map(api.OpenEditor({ refId }), ({ doc }) => doc.description)
      yield* run(f, workshop, [
        describing(free, "A sailor."),
        describing(card, "A smith."),
        describing(card, "A baker."),
        setup(f, { _tag: "Workflow", ref: GM })
      ])
      yield* typeField(f, card, "description", "A miller.")
      const report = yield* undoAll(f, workshop)
      assert.lengthOf(report.refused, 1)
      assert.include(report.refused[0]!.reason, "Bram changed since in a field")
      assert.strictEqual(yield* text(card), "A miller.")
      assert.strictEqual(yield* text(free), "")
      assert.isUndefined((yield* cast(f)).workflowBinding)
      assert.lengthOf(report.undone, 2)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("an item the reply made", () => {
  it.live("stays while a change that stays uses it", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const workshop = yield* f.beside([
        ...PRESETS,
        { capability: "library.write", mode: "allow" },
        { capability: "library.lorebooks", mode: "allow" }
      ])
      const link = (id: RefId, enabled = true): Step => [
        "edit_preset",
        { preset: own.id, changes: [{ settings: { lorebooks: [{ id, enabled }] } }] }
      ]
      const book = (label: string) =>
        Effect.map(api.ListLibrary({ kind: "lorebook" }), (all) => all.find((one) => one.label === label)?.id)
      const calls: Array<Step> = [
        ["create_lorebook", { label: "Harbour lore" }],
        ["create_lorebook", { label: "Spare lore" }]
      ]
      // The third call links the book the first one made.
      f.midReply(
        1,
        Effect.flatMap(book("Harbour lore"), (id) => Effect.sync(() => calls.push(link(id!))))
      )
      const made = yield* f.reply(workshop, calls)
      assert.isTrue(made.results.every((one) => !one.isError))
      const used = (yield* book("Harbour lore"))!
      const linked = Effect.map(api.OpenEditor({ refId: own.id }), ({ doc }) => doc.lorebooks)
      assert.deepStrictEqual(yield* linked, [{ id: used, enabled: true }])
      // The user turns the link off: their preset stays as it is, and the book in it too.
      const { ref, doc } = yield* api.OpenEditor({ refId: own.id })
      yield* (yield* Writer).EditRef({
        userId: f.userId,
        refId: own.id,
        expectedRowVersion: ref.rowVersion,
        doc: { ...doc, lorebooks: [{ id: used, enabled: false }] },
        message: null,
        commitDraft: null
      })
      const report = yield* undoAll(f, workshop)
      assert.deepStrictEqual(
        report.undone.map((one) => one.title),
        ["Created the lorebook Spare lore"]
      )
      assert.lengthOf(report.refused, 2)
      assert.include(report.refused[0]!.reason, "Noir prose changed since in a field")
      assert.match(report.refused[1]!.reason, /^Another change that stays uses it: Edited the preset Noir prose/)
      assert.strictEqual(yield* book("Harbour lore"), used)
      assert.isUndefined(yield* book("Spare lore"))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("an equal newer choice", () => {
  it.live("counts for a card's own lorebook after the card was swapped", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { id, entityId: mira } = f.story.mira.ref
      const { entityId } = yield* f.api.ForkCard({ refId: id, name: "Mira too", nickname: "", characterVersion: "" })
      const workshop = yield* f.beside([{ capability: "library.cards", mode: "allow" }])
      const off = Effect.map(cast(f), (now) => now.cardLorebooksOff)
      yield* f.change({ _tag: "Swap", entityId, replaces: mira })
      yield* run(f, workshop, [setup(f, { _tag: "CardLorebook", entityId, on: false })])
      yield* f.change({ _tag: "CardLorebook", entityId, on: true })
      yield* f.change({ _tag: "CardLorebook", entityId, on: false })
      assert.strictEqual(yield* refusal(f, workshop, "Switched off"), TAKEN)
      assert.deepStrictEqual(yield* off, [entityId])

      // Swapping the card itself is no newer choice: Undo follows it to the card there now.
      yield* f.change({ _tag: "CardLorebook", entityId, on: true })
      yield* run(f, workshop, [setup(f, { _tag: "CardLorebook", entityId, on: false })])
      yield* f.change({ _tag: "Swap", entityId: mira, replaces: entityId })
      assert.deepStrictEqual(yield* off, [mira])
      yield* undoNewest(f, workshop)
      assert.deepStrictEqual(yield* off, [])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("counts for a note's text, and the assistant's own edits undo in order", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const note = yield* makeNote(f)
      const workshop = yield* f.beside()
      yield* run(f, workshop, [edit(f, note)])
      yield* type(f, note.id, "The user's own.", true)
      yield* type(f, note.id, "The sun is out.", true)
      assert.strictEqual(yield* refusal(f, workshop, "Edited the note Weather"), EDITED)
      assert.strictEqual((yield* noteOf(f, note.id))!.doc.content, "The sun is out.")

      const other = yield* makeNote(f, "Harbour", "a")
      for (const text of ["b", "c", "b"]) yield* run(f, workshop, [edit(f, (yield* noteOf(f, other.id))!.ref, text)])
      const [, , oldest] = yield* pending(f, workshop)
      const why = (yield* Effect.flip(f.api.UndoRolloutEffect(oldest!))) as { message: string }
      assert.strictEqual(why.message, EDITED)
      for (const text of ["c", "b", "a"]) {
        yield* undoNewest(f, workshop)
        assert.strictEqual((yield* noteOf(f, other.id))!.doc.content, text)
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("the true reason", () => {
  it.live("the message a change was made at is gone, and back once it's restored", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const note = yield* makeNote(f)
      const workshop = yield* f.beside(PRESETS)
      const before = yield* standing(f, note.id)
      yield* run(f, workshop, [setup(f, { _tag: "Preset", ref: own.id }), edit(f, note)])
      const at = yield* here(f)
      const item = yield* f.api.DeleteMessage({ slotId: at.slotId!, forkId: at.forkId })
      const report = yield* undoAll(f, workshop)
      assert.deepStrictEqual(reasons(report), ["The message it was made at is gone, and the edit with it.", GONE])
      yield* f.api.RestoreBinItem({ itemId: item.id })
      assert.isEmpty((yield* undoAll(f, workshop)).refused)
      assert.deepStrictEqual(yield* standing(f, note.id), before)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("what the chat had before is gone, not what was changed", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const old = yield* f.preset("Pulp prose", "PULP WORDS")
      yield* f.change({ _tag: "Preset", ref: old.id })
      const workshop = yield* f.beside(PRESETS)
      yield* run(f, workshop, [setup(f, { _tag: "Workflow", ref: GM }), setup(f, { _tag: "Preset", ref: own.id })])
      yield* (yield* Writer).DeleteEntity({ userId: f.userId, entityId: old.entityId })
      const gone = "What was there before is gone, so this can't be undone."
      assert.strictEqual(yield* refusal(f, workshop, "Changed the chat's preset"), gone)
      const report = yield* undoAll(f, workshop)
      assert.deepStrictEqual(reasons(report), [gone])
      assert.lengthOf(report.undone, 1)
      const now = yield* cast(f)
      assert.strictEqual(now.preset, own.id)
      assert.isUndefined(now.workflowBinding)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a generated reply: the chat changed after it, went on, or lost it", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const workshop = yield* f.beside([{ capability: "generate", mode: "allow" }])
      const generate: Step = ["generate_reply", { chat: f.story.chat.id }]
      const why = refusal(f, workshop, "Generated a reply")
      const written = Effect.gen(function* () {
        const before = yield* here(f)
        yield* run(f, workshop, [generate])
        yield* Effect.sleep("1 second")
        assert.notStrictEqual((yield* here(f)).slotId, before.slotId)
      })
      yield* written
      yield* f.change({ _tag: "Preset", ref: own.id })
      assert.strictEqual(yield* why, "The chat was changed after this reply, and undoing it could lose that change.")
      assert.strictEqual((yield* cast(f)).preset, own.id)
      yield* f.storyReply
      assert.strictEqual(yield* why, "The story has gone on since this reply.")
      const at = yield* here(f)
      yield* f.api.DeleteMessage({ slotId: at.slotId!, forkId: at.forkId })
      const reply = yield* here(f)
      yield* f.api.DeleteMessage({ slotId: reply.slotId!, forkId: reply.forkId })
      assert.strictEqual(yield* why, "This reply was already deleted.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("Undo of the rest", () => {
  it.live("puts back the account's default workflow, or says why it can't", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* besideStory
      const change = { workflow: "builtin:ttrpg-gm" }
      const calls: ReadonlyArray<Step> = [["change_generation_defaults", { change }]]
      const defaults = f.api.GetGenerationDefaults()
      const workshop = yield* f.beside()
      const none = yield* defaults
      yield* run(f, workshop, calls)
      assert.notDeepEqual(yield* defaults, none)
      yield* undoNewest(f, workshop)
      assert.deepStrictEqual(yield* defaults, none)
      // What the user had chosen, too.
      yield* f.api.ChangeGenerationDefaults({ change: { workflow: "builtin:plain" } })
      const own = yield* defaults
      yield* run(f, workshop, calls)
      yield* undoNewest(f, workshop)
      assert.deepStrictEqual(yield* defaults, own)
      // A change from before it was kept: another default goes back, and this one says it can't.
      yield* run(f, workshop, [["change_generation_defaults", { change: { judgeEndings: true } }]])
      yield* forget(config.dataDir, "workflow.default")
      // Also once a later change, which kept it, was undone: both have the target such rows always had.
      yield* run(f, workshop, calls)
      const [later, earlier] = yield* pending(f, workshop)
      assert.strictEqual(later!.targetId, earlier!.targetId)
      assert.notInclude(later!.targetId, "workflow.default")
      yield* undoNewest(f, workshop)
      yield* undoNewest(f, workshop)
      assert.deepStrictEqual(yield* defaults, own)
      yield* run(f, workshop, calls)
      yield* forget(config.dataDir, "workflow.default")
      const changed = yield* defaults
      const why = (yield* Effect.flip(undoNewest(f, workshop))) as { message: string }
      assert.strictEqual(why.message, "The earlier default wasn't kept. Choose it in Settings.")
      assert.deepStrictEqual(yield* defaults, changed)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("puts back the account's thinking defaults, unset or chosen", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const calls: ReadonlyArray<Step> = [
        ["change_generation_defaults", { change: { thinkingDefaults: { rp: { mode: "all" } } } }]
      ]
      const defaults = f.api.GetGenerationDefaults()
      const workshop = yield* f.beside()
      const none = yield* defaults
      yield* run(f, workshop, calls)
      assert.deepStrictEqual((yield* defaults).thinkingDefaults, { rp: { mode: "all" } })
      yield* undoNewest(f, workshop)
      assert.deepStrictEqual(yield* defaults, none)
      yield* f.api.ChangeGenerationDefaults({
        change: { thinkingDefaults: { rp: { mode: "last_n", lastN: 2 }, workshop: { mode: "off" } } }
      })
      const own = yield* defaults
      yield* run(f, workshop, calls)
      yield* undoNewest(f, workshop)
      assert.deepStrictEqual(yield* defaults, own)
      // The user's newer choice stays.
      yield* run(f, workshop, calls)
      yield* f.api.ChangeGenerationDefaults({ change: { thinkingDefaults: { rp: { mode: "off" } } } })
      const newer = yield* defaults
      yield* Effect.flip(undoNewest(f, workshop))
      assert.deepStrictEqual(yield* defaults, newer)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  /** Everything one Undo could disturb: every default as it is saved, and the whole chat. */
  const everything = (f: Fixture, note: string) =>
    Effect.gen(function* () {
      return { defaults: yield* f.api.GetGenerationDefaults(), chat: yield* standing(f, note) }
    })
  type Defaults = Record<string, unknown>
  const defaultsTo = (change: Defaults): Step => ["change_generation_defaults", { change }]

  it.live("takes back one default and leaves every other, and the chat, as it is by now", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const noir = yield* f.preset("Noir prose", "NOIR WORDS")
      const pulp = yield* f.preset("Pulp prose", "PULP WORDS")
      const other = yield* api.AddUserModel({ connectionId: f.story.connection.id, key: "other", overrides: {} })
      const choice = { connection: f.story.connection.id, model: other.id }
      const mira = f.story.mira.ref.entityId
      const note = yield* makeNote(f)
      const set = (change: Defaults) => api.ChangeGenerationDefaults({ change } as never)
      /** What the assistant sets, the row, and what the user sets after it. */
      const each: ReadonlyArray<readonly [Defaults, string, Defaults]> = [
        [{ preset: noir.id }, "Changed the default preset to Noir prose", { workflow: "builtin:ttrpg-gm" }],
        [{ workflow: "builtin:ttrpg-gm" }, `Changed the default workflow to ${GM}`, { preset: pulp.id }],
        [{ model: choice }, "Changed the default model to ", { judgeEndings: true }],
        [{ judge: choice }, "Changed the default “Refusal judge” to ", { model: choice }],
        [
          { thinkingDefaults: { rp: { mode: "all" } } },
          "Changed the default “Kept thinking in stories” to All",
          { preset: pulp.id }
        ],
        [
          { thinkingDefaults: { rp: { mode: "all" } } },
          "Changed the default “Kept thinking in stories” to All",
          { thinkingDefaults: { rp: { mode: "all" }, workshop: { mode: "off" } } }
        ],
        [
          { lcm: { leafTarget: 600 } },
          "Changed the default “Summary length” to 600 tokens",
          { lcm: { withNotes: true }, summarizer: choice }
        ],
        [{ summarizer: choice }, "Changed the default “Summary model” to ", { tail: "Be brief.", workflow: null }]
      ]
      const workshop = yield* f.beside(PRESETS)
      const fields = (value: object) => ({ ...value }) as Defaults
      for (const start of [
        {},
        { preset: pulp.id, thinkingDefaults: { workshop: { mode: "last_n", lastN: 2 } }, lcm: { enabled: true } }
      ])
        for (const [change, title, byHand] of each) {
          yield* set({
            preset: null,
            workflow: null,
            model: { connection: f.story.connection.id, model: f.story.model.id },
            judge: null,
            judgeEndings: false,
            summarizer: null,
            tail: null,
            thinkingDefaults: null,
            lcm: { leafTarget: null, withNotes: null, enabled: false },
            ...start
          })
          const before = yield* everything(f, note.id)
          yield* run(f, workshop, [defaultsTo(change)])
          const row = yield* newest(f, workshop)
          assert.isTrue(row.title.startsWith(title), `${row.title} / ${title}`)
          yield* set(byHand)
          yield* f.change({ _tag: "Presence", entityId: mira, present: (yield* cast(f)).absent.includes(mira) })
          const now = yield* everything(f, note.id)
          const undone = yield* Effect.exit(undoNewest(f, workshop))
          assert.strictEqual(
            undone._tag,
            "Success",
            `${title} after ${JSON.stringify(start)}: ${JSON.stringify(undone)}`
          )
          const after = yield* everything(f, note.id)
          assert.deepStrictEqual(after.chat, now.chat, title)
          // What it changed is as before it, and nothing else moved.
          const expected = fields(now.defaults)
          const parts = { ...change, ...(change.lcm as Defaults | undefined) }
          for (const key of Object.keys(change))
            if (key in before.defaults && key !== "lcm") expected[key] = before.defaults[key as "preset"]
            else if (key !== "lcm") delete expected[key]
          if (change.lcm || change.summarizer) {
            const lcm = fields(now.defaults.lcm ?? {})
            for (const key of Object.keys(parts))
              if (key !== "lcm") {
                delete lcm[key]
                const old = fields(before.defaults.lcm ?? {})[key]
                if (old !== undefined) lcm[key] = old
              }
            expected.lcm = lcm
          }
          if (change.thinkingDefaults) {
            const { rp: _gone, ...rest } = (now.defaults.thinkingDefaults ?? {}) as Defaults
            const own = (before.defaults.thinkingDefaults ?? {}) as Defaults
            const left = { ...own, ...rest, ...("rp" in own ? { rp: own.rp } : {}) }
            if (Object.keys(left).length > 0) expected.thinkingDefaults = left
            else delete expected.thinkingDefaults
          }
          assert.deepStrictEqual(fields(after.defaults), expected, title)
        }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a newer choice of the same default stays, and the assistant's own later one goes first", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const [a, b, c] = [
        yield* f.preset("Noir prose", "NOIR WORDS"),
        yield* f.preset("Pulp prose", "PULP WORDS"),
        yield* f.preset("Tide prose", "TIDE WORDS")
      ]
      const defaults = api.GetGenerationDefaults()
      const workshop = yield* f.beside(PRESETS)
      const undo = (title: string) =>
        Effect.gen(function* () {
          const row = (yield* pending(f, workshop)).find((effect) => effect.title === title)
          assert.isDefined(row, title)
          return yield* api.UndoRolloutEffect(row!)
        })
      const to = (name: string) => `Changed the default preset to ${name}`
      const first = yield* defaults
      const cases: ReadonlyArray<readonly [Defaults, Defaults, Defaults, string]> = [
        [{ preset: a.id }, { preset: b.id }, { preset: c.id }, "Undo the later default preset change first."],
        [
          { lcm: { leafTarget: 600 } },
          { lcm: { leafTarget: 700 } },
          { lcm: { leafTarget: 800 } },
          "Undo the later summary settings change first."
        ],
        [
          { thinkingDefaults: { rp: { mode: "all" } } },
          { thinkingDefaults: { rp: { mode: "off" } } },
          { thinkingDefaults: { rp: { mode: "last_n", lastN: 4 } } },
          "Undo the later kept thinking change first."
        ]
      ]
      for (const [one, two, byHand, own] of cases) {
        const start = yield* defaults
        yield* run(f, workshop, [defaultsTo(one), defaultsTo({ workflow: "builtin:ttrpg-gm" }), defaultsTo(two)])
        const [, workflow, older] = yield* pending(f, workshop)
        const now = yield* defaults
        assert.strictEqual(((yield* Effect.flip(api.UndoRolloutEffect(older!))) as { message: string }).message, own)
        assert.deepStrictEqual(yield* defaults, now)
        // Another of its own doesn't hold any back.
        yield* api.UndoRolloutEffect(workflow!)
        const { workflow: _gone, ...rest } = { ...now }
        assert.deepStrictEqual({ ...(yield* defaults) }, {
          ...rest,
          ...(start.workflow === undefined ? {} : { workflow: start.workflow })
        } as never)
        yield* undoNewest(f, workshop)
        yield* undoNewest(f, workshop)
        assert.deepStrictEqual(yield* defaults, start)
        // The user's own comes first, whatever the assistant did before it.
        yield* run(f, workshop, [defaultsTo(one)])
        yield* api.ChangeGenerationDefaults({ change: byHand } as never)
        const chosen = yield* defaults
        assert.strictEqual(yield* refusal(f, workshop, "Changed the default"), TAKEN)
        yield* run(f, workshop, [defaultsTo(two)])
        const [, stuck] = yield* pending(f, workshop)
        assert.strictEqual(((yield* Effect.flip(api.UndoRolloutEffect(stuck!))) as { message: string }).message, TAKEN)
        yield* undoNewest(f, workshop)
        assert.deepStrictEqual(yield* defaults, chosen)
        yield* api.ChangeGenerationDefaults({
          change: { preset: first.preset ?? null, thinkingDefaults: null, lcm: { leafTarget: null } } as never
        })
        yield* fixtureSql(config.dataDir, [
          { sql: "UPDATE rollout_effects SET undone_at = created_at, undo_result_json = '{}' WHERE undone_at IS NULL" }
        ])
      }
      // Set again by the user to the very same preset: still their newer choice.
      yield* run(f, workshop, [defaultsTo({ preset: a.id })])
      yield* api.ChangeGenerationDefaults({ change: { preset: a.id } })
      assert.strictEqual(yield* refusal(f, workshop, to("Noir prose")), TAKEN)
      yield* api.ChangeGenerationDefaults({ change: { workflow: "builtin:plain" } })
      assert.strictEqual(yield* refusal(f, workshop, to("Noir prose")), TAKEN)
      // A row from before a default's earlier value was kept says so, also after another one changed.
      yield* run(f, workshop, [defaultsTo({ workflow: "builtin:ttrpg-gm" })])
      yield* forget(config.dataDir, "workflow.default")
      yield* api.ChangeGenerationDefaults({ change: { judgeEndings: true } })
      const kept = yield* defaults
      const why = (yield* Effect.flip(undoNewest(f, workshop))) as { message: string }
      assert.strictEqual(why.message, "The earlier default wasn't kept. Choose it in Settings.")
      assert.deepStrictEqual(yield* defaults, kept)
      // Named as it was made: a later rename leaves the row.
      yield* run(f, workshop, [defaultsTo({ preset: b.id })])
      yield* undo(to("Pulp prose"))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("following the default model again goes back to the model the chat was locked to", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { connection, model } = f.story
      const workshop = yield* f.beside(PRESETS)
      // Locked to the very model the account's default is: that lock is what comes back.
      yield* f.change({ _tag: "Model", connection: connection.id, model: model.id })
      const locked = yield* cast(f)
      yield* run(f, workshop, [setup(f, { _tag: "DefaultModel" })])
      assert.notDeepEqual({ ...(yield* cast(f)), slotId: null }, { ...locked, slotId: null })
      yield* undoNewest(f, workshop)
      assert.deepStrictEqual({ ...(yield* cast(f)), slotId: null }, { ...locked, slotId: null })
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("works again once a deleted branch is restored, on that branch only", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const own = yield* f.preset("Noir prose", "NOIR WORDS")
      const next = yield* f.preset("Pulp prose", "PULP WORDS")
      const workshop = yield* f.beside(PRESETS)
      const home = yield* here(f)
      const before = yield* f.api.GetCast(home)
      yield* run(f, workshop, [setup(f, { _tag: "Preset", ref: own.id })])
      const { fork } = yield* f.api.CreateFork({
        chatId: home.chatId,
        fromForkId: home.forkId!,
        atSlotId: home.slotId!
      })
      const there = { chatId: home.chatId, forkId: fork.id, slotId: home.slotId }
      yield* f.api.ChangeCast({ ...there, change: { _tag: "Preset", ref: next.id } })
      const other = yield* f.api.GetCast(there)
      const effect = yield* newest(f, workshop)
      const item = yield* f.api.DeleteFork({ forkId: home.forkId! })
      const why = (yield* Effect.flip(f.api.UndoRolloutEffect(effect))) as { message: string }
      assert.strictEqual(why.message, "What this changed is gone, so it can't be undone.")
      yield* f.api.RestoreBinItem({ itemId: item.id })
      yield* f.api.UndoRolloutEffect(effect)
      assert.deepStrictEqual(yield* f.api.GetCast(home), before)
      assert.deepStrictEqual(yield* f.api.GetCast(there), other)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("“Undo the later … first” is said only where doing that lets this one be undone", () => {
  const GRANTS = [...PRESETS, { capability: "library.write", mode: "allow" }] as const
  const WENT_ON = "The story has gone on since. Change it back in the chat instead."
  const ENTRY = "The library entry changed since. Open its history."

  it.live("not where the story has gone on between the two changes, or since both", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const [a, b] = [yield* f.preset("Noir prose", "NOIR WORDS"), yield* f.preset("Pulp prose", "PULP WORDS")]
      const workshop = yield* f.beside(PRESETS)
      const to = (name: string) => `Changed the chat's preset to ${name}`
      yield* run(f, workshop, [setup(f, { _tag: "Preset", ref: a.id })])
      yield* f.storyReply
      yield* run(f, workshop, [setup(f, { _tag: "Preset", ref: b.id })])
      assert.strictEqual(yield* refusal(f, workshop, to("Noir prose")), WENT_ON)
      assert.strictEqual((yield* cast(f)).preset, b.id)
      // The later one can still be undone by itself, and the older one's reason stays true.
      yield* undoNewest(f, workshop)
      assert.strictEqual((yield* cast(f)).preset, a.id)
      assert.strictEqual(yield* refusal(f, workshop, to("Noir prose")), WENT_ON)
      const both = [setup(f, { _tag: "Preset", ref: b.id }), setup(f, { _tag: "Preset", ref: a.id })]
      yield* run(f, workshop, both)
      yield* f.storyReply
      assert.strictEqual(yield* refusal(f, workshop, to("Pulp prose")), WENT_ON)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("not where the user's own rename or archive of the item came in between", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const workshop = yield* f.beside(GRANTS)
      const label = (id: RefId, name: string): Step => [
        "rename_ref",
        { kind: "preset", item: id, label: name, subtitle: "" }
      ]
      const archive = (id: RefId, archived = true): Step => ["set_ref_archived", { kind: "preset", item: id, archived }]
      const rename = (id: RefId, name: string) =>
        Effect.gen(function* () {
          const { rowVersion } = (yield* api.OpenEditor({ refId: id })).ref
          yield* api.RenameRef({ refId: id, label: name, subtitle: "", expectedRowVersion: rowVersion })
        })
      const older = Effect.gen(function* () {
        const [, effect] = yield* pending(f, workshop)
        return ((yield* Effect.flip(api.UndoRolloutEffect(effect!))) as { message: string }).message
      })
      const p = yield* f.preset("Noir prose", "NOIR WORDS")
      yield* run(f, workshop, [label(p.id, "One")])
      yield* rename(p.id, "Mine")
      yield* run(f, workshop, [label(p.id, "Two")])
      assert.strictEqual(yield* older, ENTRY)
      // Named back to what the assistant's first left: still the user's own in between.
      const q = yield* f.preset("Pulp prose", "PULP WORDS")
      yield* run(f, workshop, [label(q.id, "One")])
      yield* rename(q.id, "Mine")
      yield* rename(q.id, "One")
      yield* run(f, workshop, [label(q.id, "Two")])
      assert.strictEqual(yield* older, ENTRY)
      const r = yield* f.preset("Tide prose", "TIDE WORDS")
      yield* run(f, workshop, [archive(r.id)])
      yield* api.SetRefArchived({ refId: r.id, archived: false })
      yield* run(f, workshop, [archive(r.id)])
      assert.strictEqual(yield* older, ENTRY)
      // With nothing of the user's between, the advice stands, and following it works.
      const t = yield* f.preset("Dusk prose", "DUSK WORDS")
      for (const two of [
        [label(t.id, "One"), label(t.id, "Two")],
        [archive(t.id), archive(t.id, false)]
      ]) {
        yield* run(f, workshop, two)
        assert.strictEqual(yield* older, "Undo the later change to it first.")
        yield* undoNewest(f, workshop)
        yield* undoNewest(f, workshop)
      }
      assert.strictEqual((yield* api.OpenEditor({ refId: t.id })).ref.label, "Dusk prose")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("not where the later change is in a deleted side chat, until that is restored", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const [a, b, item] = [
        yield* f.preset("Noir prose", "NOIR WORDS"),
        yield* f.preset("Pulp prose", "PULP WORDS"),
        yield* f.preset("Tide prose", "TIDE WORDS")
      ]
      const chat = f.story.chat.id
      const label = (name: string): Step => ["rename_ref", { kind: "preset", item: item.id, label: name, subtitle: "" }]
      const cases: ReadonlyArray<readonly [string, Step, Step, string, string]> = [
        [
          "a setting of the chat",
          setup(f, { _tag: "Preset", ref: a.id }),
          setup(f, { _tag: "Preset", ref: b.id }),
          TAKEN,
          "preset change"
        ],
        [
          "a default",
          ["change_generation_defaults", { change: { preset: a.id } }],
          ["change_generation_defaults", { change: { preset: b.id } }],
          TAKEN,
          "default preset change"
        ],
        [
          "the chat's name",
          ["rename_chat", { chat, name: "One" }],
          ["rename_chat", { chat, name: "Two" }],
          "The chat was renamed again since.",
          "rename"
        ],
        ["an item's name", label("One"), label("Two"), ENTRY, "change to it"]
      ]
      const grants = [...GRANTS, { capability: "settings", mode: "allow" }] as const
      const found: Record<string, unknown> = {}
      const expected: Record<string, unknown> = {}
      for (const [what, first, second, reason, noun] of cases) {
        const [one, other] = [yield* f.beside(grants), yield* f.beside(grants)]
        yield* run(f, one, [first])
        yield* run(f, other, [second])
        const [older] = yield* pending(f, one)
        const why = Effect.map(
          Effect.flip(api.UndoRolloutEffect(older!)),
          (error) => (error as { message: string }).message
        )
        const binned = yield* api.DeleteChat({ chatId: other.id })
        const deleted = yield* why
        yield* api.RestoreBinItem({ itemId: binned.id })
        found[what] = [deleted, yield* why]
        expected[what] = [reason, `Undo the later ${noun} first.`]
        yield* undoNewest(f, other)
        yield* undoNewest(f, one)
      }
      assert.deepStrictEqual(found, expected)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
