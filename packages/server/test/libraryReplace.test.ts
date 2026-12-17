// Search and replace across the library (db/libraryReplace.ts, db/libraryReplaceWrites.ts): it
// finds text in every kind with counts per kind, as each editor shows it (unsaved changes
// included); a replace changes only the entries and fields left ticked, as one undoable replace
// that writes a revision per entry; an entry changed since its preview is left alone; undo
// keeps an entry changed since.
import { assert, describe, it } from "@effect/vitest"
import { textField, valueField } from "@dreamspan/shared/editing.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import type { LibraryPreview, LibrarySearch } from "@dreamspan/shared/libraryReplace.ts"
import { Effect } from "effect"
import { Writer } from "../src/db/Database.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { cardDoc, presetDoc } from "./support/docs.ts"
import { loreBook, loreEntry } from "./support/loreFixtures.ts"

const search = (find: string, replace: string, options: Partial<LibrarySearch> = {}): LibrarySearch => ({
  find,
  replace,
  matchCase: false,
  wholeWord: false,
  regex: false,
  preserveCase: false,
  kinds: ["card", "lorebook", "preset", "note"],
  ...options
})

const setup = Effect.gen(function* () {
  const api = yield* client()
  const mira = yield* api.CreateCard({
    label: "Mira",
    name: "Mira",
    description: "{{char}} keeps the lighthouse. {{char}} waves."
  })
  const odo = yield* api.CreateCard({ label: "Odo", name: "Odo", description: "{{char}} sails at dawn." })
  const note = yield* api.CreateSharedNote({ title: "Harbour", content: "Ask {{char}} about the tide." })
  const book = yield* api.CreateLorebook({ label: "Lighthouse lore" })
  const text = (refId: RefId, path: ReadonlyArray<string>) =>
    Effect.map(api.OpenEditor({ refId }), (opened) =>
      path.reduce((at: unknown, key) => (at as Record<string, unknown>)[key], opened.doc)
    )
  const entry = (preview: LibraryPreview, refId: RefId) => preview.entries.find((e) => e.refId === refId)
  const all = (preview: LibraryPreview) =>
    preview.entries
      .filter((e) => e.blocked === null)
      .map((e) => ({ refId: e.refId, stamp: e.stamp, fields: e.fields.map((f) => f.field) }))
  /** Every entry found, blocked ones too, as the panel sends them so a replace can say it skipped them. */
  const every = (preview: LibraryPreview) =>
    preview.entries.map((e) => ({ refId: e.refId, stamp: e.stamp, fields: e.fields.map((f) => f.field) }))
  return { api, mira: mira.id, odo: odo.id, note: note.id, book: book.id, text, entry, all, every }
})

describe("library search and replace", () => {
  it.effect("finds saved non-ASCII case equivalents of ASCII search text", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const card = yield* api.CreateCard({ label: "Unicode", name: "Unicode", description: "Kelvin and ſail" })
      for (const find of ["kelvin", "sail"]) {
        const asked = search(find, "", { kinds: ["card"] })
        const preview = yield* api.PreviewLibraryReplace({ search: asked })
        assert.deepEqual(
          preview.entries.map((entry) => entry.refId),
          [card.id]
        )
        const exact = yield* api.PreviewLibraryReplace({ search: { ...asked, matchCase: true } })
        assert.isEmpty(exact.entries)
      }
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("undo restores prior regex approval after the user changed scripts with replace", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const opened = yield* f.api.OpenEditor({ refId: f.mira })
      yield* f.api.SaveEditorDraft({
        draftId: null,
        expectedSession: null,
        refId: f.mira,
        field: valueField(["regex"]),
        content: JSON.stringify([
          {
            id: "script",
            name: "lighthouse",
            find_regex: "/x/g",
            replace_string: "y",
            placement: [2],
            disabled: false,
            markdown_only: false,
            prompt_only: false,
            run_on_edit: false,
            substitute_regex: "none",
            min_depth: null,
            max_depth: null,
            trim_strings: []
          }
        ]),
        expectedRowVersion: null,
        baseRevisionId: opened.ref.headRevisionId
      })
      const drafted = yield* f.api.OpenEditor({ refId: f.mira })
      yield* f.api.CommitEditorDrafts({
        refId: f.mira,
        expectedRowVersion: drafted.ref.rowVersion,
        fields: drafted.drafts
          .filter((d) => d.status === "active")
          .map((d) => ({ field: d.key.field, draftId: d.id, expectedRowVersion: d.rowVersion })),
        message: null
      })
      const saved = yield* f.api.OpenEditor({ refId: f.mira })
      yield* f.api.SetRegexApproval({ refId: f.mira, approved: true, expectedRowVersion: saved.ref.rowVersion })
      const asked = search("lighthouse", "beacon")
      const preview = yield* f.api.PreviewLibraryReplace({ search: asked })
      const result = yield* f.api.ApplyLibraryReplace({ search: asked, choices: f.all(preview) })
      // The user's own replace keeps an approved script approved (owner, 2026-11-13).
      assert.isTrue((yield* f.api.OpenEditor({ refId: f.mira })).doc.regex_approved)
      yield* f.api.UndoLibraryEdit({ editId: result.editId! })
      assert.isTrue((yield* f.api.OpenEditor({ refId: f.mira })).doc.regex_approved)
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("does not checkpoint a draft that conflicts with a later saved revision", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const opened = yield* f.api.OpenEditor({ refId: f.odo })
      yield* f.api.SaveEditorDraft({
        draftId: null,
        expectedSession: null,
        refId: f.odo,
        field: textField(["description"]),
        content: "Draft at dawn.",
        expectedRowVersion: null,
        baseRevisionId: opened.ref.headRevisionId
      })
      const writer = yield* Writer
      yield* writer.EditRef({
        userId: (yield* f.api.Whoami()).id,
        refId: f.odo,
        doc: { ...opened.doc, description: "Later saved at dawn." },
        expectedRowVersion: opened.ref.rowVersion,
        message: null,
        commitDraft: null
      })
      const asked = search("dawn", "dusk")
      const preview = yield* f.api.PreviewLibraryReplace({ search: asked })
      const result = yield* f.api.ApplyLibraryReplace({
        search: asked,
        choices: [{ refId: f.odo, stamp: f.entry(preview, f.odo)!.stamp, fields: [textField(["description"])] }]
      })
      assert.strictEqual(result.entries, 0)
      assert.match(result.skipped[0]!.reason, /unsaved|changed/i)
      const after = yield* f.api.OpenEditor({ refId: f.odo })
      assert.strictEqual(after.doc.description, "Later saved at dawn.")
      assert.strictEqual(after.drafts.find((d) => d.status === "active")!.content, "Draft at dawn.")
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("undo keeps an entry with later unsaved changes", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const asked = search("dawn", "dusk")
      const result = yield* f.api.ApplyLibraryReplace({
        search: asked,
        choices: f.all(yield* f.api.PreviewLibraryReplace({ search: asked }))
      })
      const opened = yield* f.api.OpenEditor({ refId: f.odo })
      yield* f.api.SaveEditorDraft({
        draftId: null,
        expectedSession: null,
        refId: f.odo,
        field: textField(["description"]),
        content: "Later draft at dusk.",
        expectedRowVersion: null,
        baseRevisionId: opened.ref.headRevisionId
      })
      const undone = yield* f.api.UndoLibraryEdit({ editId: result.editId! })
      assert.strictEqual(undone.undone, 0)
      assert.strictEqual(undone.kept[0]!.refId, f.odo)
      assert.strictEqual((yield* f.api.OpenEditor({ refId: f.odo })).doc.description, "{{char}} sails at dusk.")
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("a replacement that changes nothing neither checkpoints drafts nor creates an edit", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const opened = yield* f.api.OpenEditor({ refId: f.odo })
      yield* f.api.SaveEditorDraft({
        draftId: null,
        expectedSession: null,
        refId: f.odo,
        field: textField(["description"]),
        content: "{{char}} waits.",
        expectedRowVersion: null,
        baseRevisionId: opened.ref.headRevisionId
      })
      const asked = search("{{char}}", "{{char}}")
      const result = yield* f.api.ApplyLibraryReplace({
        search: asked,
        choices: f.all(yield* f.api.PreviewLibraryReplace({ search: asked }))
      })
      assert.strictEqual(result.entries, 0)
      assert.lengthOf(yield* f.api.ListLibraryEdits(), 0)
      const after = yield* f.api.OpenEditor({ refId: f.odo })
      assert.strictEqual(after.ref.headRevisionId, opened.ref.headRevisionId)
      assert.isTrue(after.drafts.some((d) => d.status === "active"))
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("does not save a note draft naming a card outside the user's library", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const opened = yield* f.api.OpenEditor({ refId: f.note })
      yield* f.api.SaveEditorDraft({
        draftId: null,
        expectedSession: null,
        refId: f.note,
        field: valueField(["condition"]),
        content: JSON.stringify({ when: "turn", cards: ["0190a000-0000-7000-8000-000000000099"] }),
        expectedRowVersion: null,
        baseRevisionId: opened.ref.headRevisionId
      })
      const asked = search("tide", "waves", { kinds: ["note"] })
      const result = yield* f.api.ApplyLibraryReplace({
        search: asked,
        choices: f.every(yield* f.api.PreviewLibraryReplace({ search: asked }))
      })
      assert.strictEqual(result.entries, 0)
      assert.strictEqual(result.skipped[0]!.refId, f.note)
      const after = yield* f.api.OpenEditor({ refId: f.note })
      assert.strictEqual(after.ref.headRevisionId, opened.ref.headRevisionId)
      assert.isTrue(after.drafts.some((d) => d.status === "active"))
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("finds text in every kind, with counts per kind and the match in its context", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const preview = yield* f.api.PreviewLibraryReplace({ search: search("{{char}}", "{{user}}") })
      const mira = f.entry(preview, f.mira)!
      assert.strictEqual(mira.count, 2)
      assert.strictEqual(mira.kind, "card")
      const description = mira.fields.find((x) => x.field === textField(["description"]))!
      assert.strictEqual(description.label, "Description")
      assert.strictEqual(description.count, 2)
      const { excerpt } = description
      assert.strictEqual(excerpt.text.slice(excerpt.at, excerpt.at + excerpt.length), "{{char}}")
      assert.strictEqual(excerpt.replacement, "{{user}}")
      assert.isDefined(f.entry(preview, f.note))
      const cards = preview.counts.find((c) => c.kind === "card")!
      assert.isAtLeast(cards.entries, 2)
      assert.isAtLeast(cards.matches, 3)
      assert.strictEqual(preview.counts.find((c) => c.kind === "note")!.matches, 1)
      // A kind left out isn't searched; a name is a field like the others.
      const notes = yield* f.api.PreviewLibraryReplace({ search: search("{{char}}", "", { kinds: ["note"] }) })
      assert.deepStrictEqual(
        notes.entries.map((e) => e.refId),
        [f.note]
      )
      const named = yield* f.api.PreviewLibraryReplace({ search: search("lighthouse", "beacon", { wholeWord: true }) })
      assert.isDefined(f.entry(named, f.book))
      assert.strictEqual(f.entry(named, f.mira)!.count, 1)
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("replaces only what's ticked, as one undoable replace with a revision per entry", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const asked = search("{{char}}", "Mira")
      const preview = yield* f.api.PreviewLibraryReplace({ search: asked })
      // Odo is left out.
      const choices = f.all(preview).filter((c) => c.refId !== f.odo)
      const result = yield* f.api.ApplyLibraryReplace({ search: asked, choices })
      assert.isNotNull(result.editId)
      assert.strictEqual(result.entries, choices.length)
      assert.deepStrictEqual(result.skipped, [])
      assert.strictEqual(yield* f.text(f.mira, ["description"]), "Mira keeps the lighthouse. Mira waves.")
      assert.strictEqual(yield* f.text(f.note, ["content"]), "Ask Mira about the tide.")
      assert.strictEqual(yield* f.text(f.odo, ["description"]), "{{char}} sails at dawn.")
      const revisions = yield* f.api.ListRevisions({ refId: f.mira, limit: 5 })
      assert.strictEqual(revisions[0]!.origin, "changeset")
      assert.strictEqual(revisions[0]!.message, "Replaced “{{char}}” with “Mira” across the library")
      const edits = yield* f.api.ListLibraryEdits()
      assert.strictEqual(edits[0]!.id, result.editId)
      assert.strictEqual(edits[0]!.entries, choices.length)
      assert.strictEqual(edits[0]!.matches, result.matches)

      // Undo takes it back everywhere nothing changed since; the note changed since keeps its change.
      const note = yield* f.api.OpenEditor({ refId: f.note })
      yield* f.api.SaveEditorDraft({
        draftId: null,
        expectedSession: null,
        refId: f.note,
        field: textField(["content"]),
        content: "Ask Mira about the tide, twice.",
        expectedRowVersion: null,
        baseRevisionId: note.ref.headRevisionId
      })
      const drafted = yield* f.api.OpenEditor({ refId: f.note })
      yield* f.api.CommitEditorDrafts({
        refId: f.note,
        expectedRowVersion: drafted.ref.rowVersion,
        fields: drafted.drafts
          .filter((d) => d.status === "active")
          .map((d) => ({ field: d.key.field, draftId: d.id, expectedRowVersion: d.rowVersion })),
        message: null
      })
      const undone = yield* f.api.UndoLibraryEdit({ editId: result.editId! })
      assert.strictEqual(undone.undone, choices.length - 1)
      assert.deepStrictEqual(
        undone.kept.map((k) => k.refId),
        [f.note]
      )
      assert.strictEqual(yield* f.text(f.mira, ["description"]), "{{char}} keeps the lighthouse. {{char}} waves.")
      assert.strictEqual(yield* f.text(f.note, ["content"]), "Ask Mira about the tide, twice.")
      assert.strictEqual((yield* f.api.ListLibraryEdits())[0]!.undone, choices.length - 1)
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("leaves out a field that isn't ticked", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const asked = search("lighthouse", "beacon")
      const preview = yield* f.api.PreviewLibraryReplace({ search: asked })
      const book = f.entry(preview, f.book)!
      const name = textField(["name"])
      assert.isTrue(book.fields.some((x) => x.field === name))
      const mira = f.entry(preview, f.mira)!
      yield* f.api.ApplyLibraryReplace({
        search: asked,
        choices: [{ refId: mira.refId, stamp: mira.stamp, fields: mira.fields.map((x) => x.field) }]
      })
      assert.strictEqual(yield* f.text(f.book, ["name"]), "Lighthouse lore")
      assert.strictEqual(yield* f.text(f.mira, ["description"]), "{{char}} keeps the beacon. {{char}} waves.")
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("lists an entry with unsaved changes, marked, and skips it (libraryReplaceDecisions.test.ts)", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const opened = yield* f.api.OpenEditor({ refId: f.odo })
      yield* f.api.SaveEditorDraft({
        draftId: null,
        expectedSession: null,
        refId: f.odo,
        field: textField(["scenario"]),
        content: "A storm; {{char}} stays ashore.",
        expectedRowVersion: null,
        baseRevisionId: opened.ref.headRevisionId
      })
      const asked = search("ashore", "at sea", { kinds: ["card"] })
      const preview = yield* f.api.PreviewLibraryReplace({ search: asked })
      const odo = f.entry(preview, f.odo)!
      assert.isTrue(odo.unsaved)
      assert.isNotNull(odo.blocked)
      const result = yield* f.api.ApplyLibraryReplace({ search: asked, choices: f.every(preview) })
      assert.strictEqual(result.entries, 0)
      assert.strictEqual(result.skipped[0]!.refId, f.odo)
      const after = yield* f.api.OpenEditor({ refId: f.odo })
      assert.notInclude(String(after.doc.scenario ?? ""), "at sea")
      assert.isTrue(after.drafts.some((d) => d.status === "active"))
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("leaves an entry changed since its preview as it is", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const asked = search("dawn", "dusk", { kinds: ["card"] })
      const preview = yield* f.api.PreviewLibraryReplace({ search: asked })
      const opened = yield* f.api.OpenEditor({ refId: f.odo })
      yield* f.api.SaveEditorDraft({
        draftId: null,
        expectedSession: null,
        refId: f.odo,
        field: textField(["personality"]),
        content: "Calm.",
        expectedRowVersion: null,
        baseRevisionId: opened.ref.headRevisionId
      })
      const result = yield* f.api.ApplyLibraryReplace({ search: asked, choices: f.all(preview) })
      assert.strictEqual(result.entries, 0)
      assert.isNull(result.editId)
      assert.strictEqual(result.skipped[0]!.refId, f.odo)
      assert.strictEqual(yield* f.text(f.odo, ["description"]), "{{char}} sails at dawn.")
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("replaces with a regular expression's groups, and says why a bad one can't run", () =>
    Effect.gen(function* () {
      const f = yield* setup
      const asked = search("(\\w+) at (dawn)", "$2: $1", { regex: true, kinds: ["card"] })
      const preview = yield* f.api.PreviewLibraryReplace({ search: asked })
      yield* f.api.ApplyLibraryReplace({ search: asked, choices: f.all(preview) })
      assert.strictEqual(yield* f.text(f.odo, ["description"]), "{{char}} dawn: sails.")
      const bad = yield* Effect.flip(f.api.PreviewLibraryReplace({ search: search("(", "", { regex: true }) }))
      assert.strictEqual(bad._tag, "LibraryReplaceRejected")
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("two concurrent replaces commit only one revision and report the stale entry", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const ref = yield* api.CreateCard({ label: "Race", name: "Race", description: "lighthouse" })
      const asked = search("lighthouse", "beacon")
      const preview = yield* api.PreviewLibraryReplace({ search: asked })
      const choices = preview.entries.map((e) => ({
        refId: e.refId,
        stamp: e.stamp,
        fields: e.fields.map((f) => f.field)
      }))
      const results = yield* Effect.all(
        [api.ApplyLibraryReplace({ search: asked, choices }), api.ApplyLibraryReplace({ search: asked, choices })],
        { concurrency: 2 }
      )
      assert.deepStrictEqual(results.map((r) => r.entries).sort(), [0, 1])
      assert.strictEqual(results.find((r) => r.entries === 0)!.skipped[0]!.refId, ref.id)
      assert.lengthOf(yield* api.ListRevisions({ refId: ref.id, limit: 10 }), 2)
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )

  it.effect("edits text leaves without treating JSON, regex, macros or keys as document structure", () =>
    Effect.gen(function* () {
      const api = yield* client(),
        writer = yield* Writer
      const userId = (yield* api.Whoami()).id
      const create = (kind: "card" | "lorebook" | "preset", doc: Record<string, unknown>) =>
        writer.CreateEntity({
          userId,
          kind,
          label: kind,
          subtitle: "",
          doc,
          schemaVersion: 1,
          origin: "import",
          sourcePath: null
        })
      const book = loreBook([
        loreEntry(
          {
            keys: ["{{char}}", "untouched"],
            secondary_keys: ["prefix {{char}} suffix"],
            content: '{"who":"{{char}}"}'
          },
          7
        )
      ]).document
      const card = yield* create(
        "card",
        cardDoc("Card", {
          description: '{"who":"{{char}}"}',
          alternate_greetings: ["{{char}}", "unchanged"],
          character_book: book
        })
      )
      const preset = yield* create(
        "preset",
        presetDoc([{ identifier: "main", content: "{{char}}" }]) as unknown as Record<string, unknown>
      )
      const lore = yield* create("lorebook", book)
      const asked = search("{{char}}", 'quoted "\\ value\n')
      const preview = yield* api.PreviewLibraryReplace({ search: asked })
      const pick = (p: LibraryPreview) =>
        p.entries.map((e) => ({ refId: e.refId, stamp: e.stamp, fields: e.fields.map((f) => f.field) }))
      yield* api.ApplyLibraryReplace({ search: asked, choices: pick(preview) })
      const after = yield* api.OpenEditor({ refId: card.ref.id })
      assert.deepStrictEqual(after.doc.alternate_greetings, [asked.replace, "unchanged"])
      assert.strictEqual(after.doc.description, `{"who":"${asked.replace}"}`)
      const actual = (yield* api.OpenEditor({ refId: lore.ref.id })).doc.entries as Array<Record<string, unknown>>
      assert.deepStrictEqual(actual[0]!.keys, [asked.replace, "untouched"])
      assert.strictEqual(actual[0]!.uid, 7)
      assert.strictEqual(
        ((yield* api.OpenEditor({ refId: preset.ref.id })).doc.prompts as Array<Record<string, unknown>>)[0]!.content,
        asked.replace
      )
      const next = search('quoted "', "replacement")
      const again = yield* api.PreviewLibraryReplace({ search: next })
      assert.isTrue(again.entries.some((e) => e.fields.some((f) => f.field === textField(["description"]))))
      const split = yield* api.CreateCard({ label: "Split", name: "Split", description: "before {{char}} after" })
      const crossing = search("ar}} af", "X")
      yield* api.ApplyLibraryReplace({
        search: crossing,
        choices: pick(yield* api.PreviewLibraryReplace({ search: crossing }))
      })
      assert.strictEqual((yield* api.OpenEditor({ refId: split.id })).doc.description, "before {{chXter")
    }).pipe(Effect.provide(serverLayer(testConfig())))
  )
})
