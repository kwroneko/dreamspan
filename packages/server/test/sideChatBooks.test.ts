// The lorebooks linked from the presets a story uses, in view for the workshop beside it exactly
// while the presets are (spec/WORKSHOP-CARDS.md §2.1 point 4). Synthetic data and a scripted
// loopback provider only.
import { assert, describe, it } from "@effect/vitest"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { Effect } from "effect"
import { Writer } from "../src/db/Database.ts"
import { StorageError } from "../src/db/ops.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { besideStory, sightBeside, type Step } from "./support/sideChat.ts"

type Fixture = Effect.Success<typeof besideStory>

const read = (lorebook: string): Step => ["read_lorebook", { lorebook }]
const addEntry = (lorebook: string, content: string): Step => [
  "edit_lorebook",
  { lorebook, changes: [{ add: { uid: 0, content } }] }
]
/** The user links these books to a preset, in place of any before. */
const link = (f: Fixture, refId: RefId, books: ReadonlyArray<{ readonly id: string; readonly enabled: boolean }>) =>
  Effect.gen(function* () {
    const writer = yield* Writer
    const { ref, doc } = yield* f.api.OpenEditor({ refId })
    const { ref: saved } = yield* writer.EditRef({
      userId: f.userId,
      refId,
      doc: { ...doc, lorebooks: books },
      expectedRowVersion: ref.rowVersion,
      message: null,
      commitDraft: null
    })
    return saved
  })
const booksOf = (f: Fixture, refId: RefId) =>
  Effect.map(f.api.OpenEditor({ refId }), ({ doc }) =>
    ((doc.lorebooks ?? []) as ReadonlyArray<{ id: string }>).map((book) => book.id)
  )
const failed = (run: { results: ReadonlyArray<{ isError: boolean }> }) => run.results.map((r) => r.isError)

describe("lorebooks linked from the story's presets", () => {
  it.live("are read and changed without asking, on or off, until the preset is no longer in effect", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const preset = f.story.preset.ref
      const [on, off, other] = [
        yield* f.api.CreateLorebook({ label: "Harbour" }),
        yield* f.api.CreateLorebook({ label: "Lighthouse" }),
        yield* f.api.CreateLorebook({ label: "Elsewhere" })
      ]
      yield* link(f, preset.id, [
        { id: on.id, enabled: true },
        { id: off.id, enabled: false }
      ])
      const workshop = yield* f.beside()
      const run = yield* f.reply(workshop, [read("Harbour"), addEntry(off.id, "The lamp is out."), read(other.id)])
      assert.deepStrictEqual(failed(run), [false, false, true])
      assert.lengthOf(run.asked, 1)
      const { doc } = yield* f.api.OpenEditor({ refId: off.id })
      assert.strictEqual(
        (doc as { entries: ReadonlyArray<{ content: string }> }).entries[0]!.content,
        "The lamp is out."
      )

      // The user locks another preset to the story while the reply runs: the books go with the old one.
      const second = yield* f.preset("Second preset", "SECOND WORDS")
      yield* link(f, second.id, [{ id: other.id, enabled: true }])
      f.midReply(1, f.change({ _tag: "Preset", ref: second.id }))
      const later = yield* f.reply(workshop, [read(on.id), addEntry(on.id, "TOO LATE"), read(other.id)])
      assert.deepStrictEqual(failed(later), [false, true, false])
      assert.lengthOf(later.asked, 1)
      const kept = yield* f.api.OpenEditor({ refId: on.id })
      assert.lengthOf((kept.doc as { entries: ReadonlyArray<unknown> }).entries, 0)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("counts a stage's preset at the version it stays on, and the story's own workflow by name", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const [mainBook, pinnedBook, headBook] = [
        yield* f.api.CreateLorebook({ label: "Main book" }),
        yield* f.api.CreateLorebook({ label: "Pinned book" }),
        yield* f.api.CreateLorebook({ label: "Head book" })
      ]
      const own = yield* f.preset("Story preset", "STORY WORDS")
      yield* link(f, own.id, [{ id: mainBook.id, enabled: true }])
      const agents = yield* f.preset("Agent preset", "AGENT WORDS")
      const pinned = yield* link(f, agents.id, [{ id: pinnedBook.id, enabled: true }])
      yield* link(f, agents.id, [{ id: headBook.id, enabled: true }])
      const workflow = yield* f.api.CreateWorkflow({ label: "House rules", doc: getBuiltinWorkflow("ttrpg-gm")!.doc })
      const scopeKey = "builtin:preset:agent"
      yield* f.change({ _tag: "Workflow", ref: workflow.id })
      yield* f.change({ _tag: "SlotPreset", scopeKey, ref: agents.id, revision: pinned.headRevisionId })
      yield* f.change({ _tag: "Preset", ref: own.id })
      const workshop = yield* f.beside()
      const sight = yield* sightBeside(f, workshop)
      assert.isTrue(yield* sight.inView(mainBook.entityId))
      assert.isTrue(yield* sight.inView(pinnedBook.entityId))
      assert.isFalse(yield* sight.inView(headBook.entityId))
      assert.strictEqual((yield* f.facts(workshop)).workflow!.name, "House rules")
      // What the database worker checks a write with is worked out again each time.
      assert.include((yield* sight.position!).refs, mainBook.id)
      yield* f.change({ _tag: "DefaultPreset" })
      const { refs } = yield* sight.position!
      assert.notInclude(refs, mainBook.id)
      assert.include(refs, pinnedBook.id)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("only these books drop out when they can't be worked out", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const attached = yield* f.api.CreateLorebook({ label: "Attached" })
      const linked = yield* f.api.CreateLorebook({ label: "Linked" })
      yield* f.change({ _tag: "Lorebook", ref: attached.id, active: true })
      yield* link(f, f.story.preset.ref.id, [{ id: linked.id, enabled: true }])
      const workshop = yield* f.beside()
      assert.isTrue(yield* (yield* sightBeside(f, workshop)).inView(linked.entityId))
      const busy = new StorageError({ reason: "busy", operation: "LorebooksOfPresets", message: "busy" })
      const sight = yield* sightBeside(f, workshop, { LorebooksOfPresets: (() => Effect.fail(busy)) as never })
      assert.isFalse(yield* sight.inView(linked.entityId))
      assert.isTrue(yield* sight.inView(attached.entityId))
      assert.isTrue(yield* sight.inView(f.story.mira.entityId))
      assert.isTrue(yield* sight.inView(f.story.preset.ref.entityId))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("linking a book the assistant can't see asks for it, by any way a preset gains one", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const preset = f.story.preset.ref
      const secret = yield* f.api.CreateLorebook({ label: "Secret" })
      const books = [{ id: secret.id, enabled: true }]
      const linkIt: Step = ["edit_preset", { preset: preset.id, changes: [{ settings: { lorebooks: books } }] }]
      const workshop = yield* f.beside([{ capability: "library.lorebooks", mode: "off" }])
      const off = yield* f.reply(workshop, [linkIt, read(secret.id)])
      assert.deepStrictEqual(failed(off), [true, true])
      assert.deepStrictEqual(yield* booksOf(f, preset.id), [])

      // The user linked it once and took it out again: going back is a link too.
      const before = yield* link(f, preset.id, books)
      const removed = yield* link(f, preset.id, [])
      const back = yield* f.reply(workshop, [
        ["restore_revision", { kind: "preset", item: preset.id, revision: before.headRevisionId }],
        ["revert_change", { kind: "preset", item: preset.id, revision: removed.headRevisionId }]
      ])
      assert.deepStrictEqual(failed(back), [true, true])
      assert.lengthOf(back.asked, 0)
      assert.deepStrictEqual(yield* booksOf(f, preset.id), [])

      const asking = yield* f.beside()
      const declined = yield* f.reply(asking, [linkIt])
      assert.lengthOf(declined.asked, 1)
      assert.include(declined.asked[0]!.scoped!.line, "link the lorebook “Secret”")
      assert.deepStrictEqual(yield* booksOf(f, preset.id), [])
      const allowed = yield* f.reply(asking, [linkIt], "allow")
      assert.deepStrictEqual(failed(allowed), [false], allowed.results[0]!.text)
      assert.deepStrictEqual(yield* booksOf(f, preset.id), [secret.id])
      // Linked already, it is in view: an edit that keeps it asks nothing.
      const kept = yield* f.reply(yield* f.beside([{ capability: "library.lorebooks", mode: "off" }]), [
        ["edit_preset", { preset: preset.id, changes: [{ prompt: "main", text: "KEPT" }] }]
      ])
      assert.deepStrictEqual(failed(kept), [false])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
