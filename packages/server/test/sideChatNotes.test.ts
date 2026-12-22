// A chat's own notes, edited and deleted by the workshop beside it as their own editor does it: an
// edit is one branch's, from its latest message on; a delete goes to the bin, out of every branch.
// Through the real tools and the database worker, with synthetic data and a loopback provider only.
import { assert, describe, it } from "@effect/vitest"
import { textField } from "@dreamspan/shared/editing.ts"
import type { ForkId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { Effect, Stream } from "effect"
import { toolDataBody } from "../src/agent/toolData.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { eventually } from "./support/generation.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { besideStory, type Step } from "./support/sideChat.ts"

type Fixture = Effect.Success<typeof besideStory>

/** The chat's notes as its Notes panel lists them on a branch. */
const notesOn = (f: Fixture, forkId?: ForkId) =>
  Effect.gen(function* () {
    const now = yield* f.api.GetChat({ chatId: f.story.chat.id })
    return yield* f.api.ListChatNotes({
      chatId: now.id,
      slotId: now.activeLeafSlotId,
      forkId: forkId ?? now.currentForkId
    })
  })
const noteOn = (f: Fixture, id: string, forkId?: ForkId) =>
  Effect.map(notesOn(f, forkId), (notes) => notes.find((note) => note.ref.id === id))
const textOn = (f: Fixture, id: string, forkId?: ForkId) =>
  Effect.map(noteOn(f, id, forkId), (note) => String(note?.doc.content))
const makeNote = (f: Fixture, title: string, content: string) =>
  Effect.gen(function* () {
    const note = yield* f.api.CreateChatNote({ chatId: f.story.chat.id, title, content })
    yield* f.change({ _tag: "Note", entityId: note.entityId, active: true })
    return note
  })
const branch = (f: Fixture) =>
  Effect.gen(function* () {
    const now = yield* f.api.GetChat({ chatId: f.story.chat.id })
    const made = yield* f.api.CreateFork({
      chatId: now.id,
      fromForkId: now.currentForkId!,
      atSlotId: now.activeLeafSlotId!,
      name: "Sibling"
    })
    return { here: made.fork.id, there: now.currentForkId! }
  })
const edit = (f: Fixture, note: string, revision: string, content: string): Step => [
  "edit_chat_note",
  { chat: f.story.chat.id, note, revision, content }
]
const remove = (f: Fixture, note: string): Step => ["delete_chat_note", { chat: f.story.chat.id, note }]
const read = (f: Fixture): Step => ["list_chat_notes", { chat: f.story.chat.id }]
const undo = (f: Fixture, workshopId: string) =>
  Effect.gen(function* () {
    const effect = (yield* f.api.ListRolloutEffects({ chatId: workshopId as never })).find((e) => e.undoneAt === null)!
    yield* f.api.UndoRolloutEffect(effect)
    return effect
  })
/** What the user types into a note's text on the branch shown, and maybe saves. */
const type = (f: Fixture, refId: RefId, content: string, save: boolean) =>
  Effect.gen(function* () {
    const now = yield* f.api.GetChat({ chatId: f.story.chat.id })
    const chatNote = { chatId: now.id, slotId: now.activeLeafSlotId, forkId: now.currentForkId }
    const read = f.api.OpenEditor({ refId, chatNote })
    const open = yield* read
    const [draft] = open.drafts
    yield* f.api.SaveEditorDraft({
      refId,
      field: textField(["content"]),
      scope: open.chatNote!.scope,
      draftId: draft?.id ?? null,
      content,
      expectedRowVersion: draft?.rowVersion ?? null,
      expectedSession: draft?.session ?? null,
      baseRevisionId: open.ref.headRevisionId
    })
    if (!save) return
    const typed = yield* read
    yield* f.api.CommitEditorDrafts({
      refId,
      chatNote,
      expectedRowVersion: typed.ref.rowVersion,
      fields: typed.drafts
        .filter((d) => d.status === "active")
        .map((d) => ({ field: d.key.field, draftId: d.id, expectedRowVersion: d.rowVersion })),
      message: null
    })
  })
const failed = (run: { results: ReadonlyArray<{ isError: boolean }> }) => run.results.map((r) => r.isError)

describe("a chat's own notes beside it", () => {
  it.live("edits one on this branch only, for the next reply, with a diff, a row and Undo", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const note = yield* makeNote(f, "Weather", "It rains on the harbour.")
      const { here, there } = yield* branch(f)
      const workshop = yield* f.beside([{ capability: "chats.setup", mode: "ask" }], here)
      const listed = yield* f.reply(workshop, [read(f)])
      const [row] = (
        JSON.parse(toolDataBody(listed.results[0]!.text)) as { entries: ReadonlyArray<{ revision: string }> }
      ).entries
      const change = edit(f, note.id, row!.revision, "The sun is out.")
      const declined = yield* f.reply(workshop, [change])
      assert.deepStrictEqual(failed(declined), [true])
      const [asked] = declined.asked
      assert.strictEqual(asked!.title, `Edit the note “Weather” in “${f.story.chat.title}”`)
      assert.deepStrictEqual(asked!.changes, [
        { field: "Text", before: "It rains on the harbour.", after: "The sun is out." }
      ])
      assert.deepStrictEqual(asked!.rows, [{ label: "Applies", value: "Branch “Sibling”, from its latest message on" }])
      assert.isUndefined(asked!.storyScope)
      assert.strictEqual(yield* textOn(f, note.id, here), "It rains on the harbour.")

      const events: Array<ChatEvent> = []
      yield* f.api.SubscribeChat({ chatId: f.story.chat.id }).pipe(
        Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
        Effect.forkScoped
      )
      yield* eventually(() => events.length > 0)
      const states = () => events.filter((event) => event._tag === "State").length
      const run = yield* f.reply(workshop, [change], "allow")
      assert.deepStrictEqual(failed(run), [false], run.results[0]!.text)
      yield* eventually(() => states() > 0)
      assert.strictEqual(yield* textOn(f, note.id, here), "The sun is out.")
      assert.strictEqual(yield* textOn(f, note.id, there), "It rains on the harbour.")
      // The library's own copy, which a new branch elsewhere would start from, is left as it was.
      assert.strictEqual((yield* f.api.OpenEditor({ refId: note.id })).doc.content, "It rains on the harbour.")
      const sent = yield* f.storyRequest
      assert.include(sent, "The sun is out.")
      assert.notInclude(sent, "It rains on the harbour.")

      // The story has gone on since: Undo writes the text back from here on, as the editor would.
      const before = states()
      const effect = yield* undo(f, workshop.id)
      assert.match(effect.title, /^Edited the note Weather · .*Sibling.* · from message \d+$/)
      yield* eventually(() => states() > before)
      assert.strictEqual(yield* textOn(f, note.id, here), "It rains on the harbour.")
      assert.include(yield* f.storyRequest, "It rains on the harbour.")
      assert.isTrue((yield* noteOn(f, note.id, here))!.active)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a made note's row knows its chat and branch, one from before only its chat, a library note's none", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const f = yield* besideStory
      const workshop = yield* f.beside([{ capability: "library.write", mode: "allow" }])
      const chatId = f.story.chat.id
      const { currentForkId } = yield* f.api.GetChat({ chatId })
      const { results, versionId } = yield* f.reply(
        workshop,
        [
          ["create_chat_note", { chat: chatId, title: "Tide", content: "Low." }],
          ["create_shared_note", { title: "House style", content: "Plain." }]
        ],
        "allow"
      )
      assert.deepStrictEqual(
        results.map((r) => r.isError),
        [false, false],
        JSON.stringify(results)
      )
      const lists = [f.api.ListRolloutEffects({ chatId: workshop.id }), f.api.ListVersionEffects({ versionId })]
      const madeIn = Effect.map(Effect.all(lists), (all) =>
        all.map((rows) =>
          Object.fromEntries(rows.map((row) => [row.title.replace(/^Created the note /, ""), row.undo?.chatNote]))
        )
      )
      const now = { Tide: { chatId, forkId: currentForkId }, "House style": undefined }
      assert.deepStrictEqual(yield* madeIn, [now, now])
      // As rows recorded before it have it.
      yield* fixtureSql(config.dataDir, [
        { sql: "DROP TRIGGER rollout_effects_identity" },
        { sql: "UPDATE rollout_effects SET undo_json = json_remove(undo_json, '$.chatNote')", params: [] }
      ])
      const old = { ...now, Tide: { chatId } }
      assert.deepStrictEqual(yield* madeIn, [old, old])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("undoes edits one by one, and never over the user's own newer text", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const note = yield* makeNote(f, "Weather", "One.")
      const workshop = yield* f.beside()
      const head = () => Effect.map(noteOn(f, note.id), (found) => found!.ref.headRevisionId)
      assert.deepStrictEqual(failed(yield* f.reply(workshop, [edit(f, note.id, yield* head(), "Two.")])), [false])
      assert.deepStrictEqual(failed(yield* f.reply(workshop, [edit(f, note.id, yield* head(), "Three.")])), [false])
      yield* undo(f, workshop.id)
      assert.strictEqual(yield* textOn(f, note.id), "Two.")
      yield* undo(f, workshop.id)
      assert.strictEqual(yield* textOn(f, note.id), "One.")

      const stale = yield* head()
      assert.deepStrictEqual(failed(yield* f.reply(workshop, [edit(f, note.id, stale, "Four.")])), [false])
      yield* type(f, note.id, "The user's own.", true)
      const late = yield* f.reply(workshop, [edit(f, note.id, stale, "Too late.")])
      assert.deepStrictEqual(failed(late), [true])
      assert.include(late.results[0]!.text, "changed since that revision")
      const refused = yield* undo(f, workshop.id).pipe(Effect.exit)
      assert.strictEqual(refused._tag, "Failure")
      assert.strictEqual(yield* textOn(f, note.id), "The user's own.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("leaves a note alone while the user has unsaved text in it", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const note = yield* makeNote(f, "Weather", "One.")
      const workshop = yield* f.beside([{ capability: "chats.setup", mode: "ask" }])
      const { headRevisionId } = (yield* noteOn(f, note.id))!.ref
      yield* type(f, note.id, "Half a sente", false)
      const run = yield* f.reply(workshop, [edit(f, note.id, headRevisionId, "Two.")], "allow")
      assert.deepStrictEqual(failed(run), [true])
      assert.lengthOf(run.asked, 0)
      assert.include(run.results[0]!.text, "unsaved changes")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("deletes one into the bin, out of every branch, and Undo puts it back as it was", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const note = yield* makeNote(f, "Weather", "It rains on the harbour.")
      const { here, there } = yield* branch(f)
      const workshop = yield* f.beside([{ capability: "chats.setup", mode: "ask" }], here)
      const saved = [yield* noteOn(f, note.id, here), yield* noteOn(f, note.id, there)]
      const declined = yield* f.reply(workshop, [remove(f, note.id)])
      assert.deepStrictEqual(failed(declined), [true])
      assert.strictEqual(declined.asked[0]!.title, `Move the note “Weather” of “${f.story.chat.title}” to the bin`)
      assert.deepStrictEqual(declined.asked[0]!.rows, [{ label: "Applies", value: "Every branch of the chat" }])
      assert.isDefined(yield* noteOn(f, note.id, here))

      const run = yield* f.reply(workshop, [remove(f, note.id)], "allow")
      assert.deepStrictEqual(failed(run), [false], run.results[0]!.text)
      assert.isUndefined(yield* noteOn(f, note.id, here))
      assert.isUndefined(yield* noteOn(f, note.id, there))
      assert.notInclude(yield* f.storyRequest, "It rains on the harbour.")
      const items = yield* f.api.ListBin({ limit: 50, before: null })
      assert.isTrue(items.some((item) => item.title === "Weather"))

      const effect = yield* undo(f, workshop.id)
      assert.strictEqual(effect.title, "Moved the note Weather to the bin")
      assert.strictEqual(effect.kind, "library.delete")
      assert.deepStrictEqual([yield* noteOn(f, note.id, here), yield* noteOn(f, note.id, there)], saved)
      assert.include(yield* f.storyRequest, "It rains on the harbour.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("says why a delete can't be undone once the user deleted the note for good", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const note = yield* makeNote(f, "Weather", "It rains on the harbour.")
      const workshop = yield* f.beside()
      assert.deepStrictEqual(failed(yield* f.reply(workshop, [remove(f, note.id)])), [false])
      const item = (yield* f.api.ListBin({ limit: 50, before: null })).find((one) => one.title === "Weather")!
      yield* f.api.PurgeBinItem({ itemId: item.id })
      const refused = yield* Effect.flip(undo(f, workshop.id))
      assert.include((refused as { message: string }).message, "no longer in the bin")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("refuses with Set up chats off, another chat, a card's or shared note's text, and a workshop's reach", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const note = yield* makeNote(f, "Weather", "One.")
      const { headRevisionId } = (yield* noteOn(f, note.id))!.ref
      const calls = [edit(f, note.id, headRevisionId, "Two."), remove(f, note.id)]
      const off = yield* f.beside([{ capability: "chats.setup", mode: "off" }])
      const refused = yield* f.reply(off, calls)
      assert.deepStrictEqual(failed(refused), [true, true])
      assert.lengthOf(refused.asked, 0)

      const card = yield* f.api.CreateCardNote({ cardRefId: f.story.mira.ref.id, title: "Habits" })
      const shared = yield* f.api.CreateSharedNote({ title: "Everywhere", content: "Shared words." })
      const linked = yield* f.api.CreateChatNote({ chatId: f.story.chat.id, title: "Linked", link: shared.entityId })
      const other = yield* f.api.CreateChat({ title: "Another story" })
      const workshop = yield* f.beside()
      const revisionOf = (id: string) => Effect.map(noteOn(f, id), (found) => found!.ref.headRevisionId)
      const run = yield* f.reply(workshop, [
        edit(f, card.id, yield* revisionOf(card.id), "Two."),
        remove(f, card.id),
        edit(f, linked.id, yield* revisionOf(linked.id), "Two."),
        ["edit_chat_note", { chat: other.id, note: note.id, revision: headRevisionId, content: "Two." }],
        ["edit_library_note", { note: note.id, content: "Two." }],
        ["delete_note", { note: note.id }]
      ])
      assert.deepStrictEqual(failed(run), [true, true, true, true, true, true])
      assert.include(run.results[0]!.text, "card")
      assert.include(run.results[2]!.text, "shared note")
      assert.strictEqual(yield* textOn(f, note.id), "One.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
