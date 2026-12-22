// "Still in use" (spec/WORKSHOP-CARDS.md §2.1): what stops Undo and Revert all from binning an item a
// side chat's reply made, for every kind of item and every place that can hold it, those in the bin
// included. Through the real tools and the worker, with synthetic data.
import { assert, describe, it } from "@effect/vitest"
import type { Chat, EntityId, ForkId } from "@dreamspan/shared/chat.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import { textField } from "@dreamspan/shared/editing.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { Effect } from "effect"
import { Reader } from "../src/db/Database.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { besideStory, linkBooks, type Step } from "./support/sideChat.ts"

type Fixture = Effect.Success<typeof besideStory>
const GRANTS = [
  "library.presets",
  "library.lorebooks",
  "library.cards",
  "library.notes",
  "library.write",
  "chats.setup",
  "settings"
].map((capability) => ({ capability, mode: "allow" as const }))

interface Made {
  readonly id: RefId
  readonly entityId: EntityId
}
const run = (f: Fixture, workshop: Chat, calls: ReadonlyArray<Step>) =>
  Effect.gen(function* () {
    const { results } = yield* f.reply(workshop, calls, "allow")
    assert.deepStrictEqual(
      results.filter((r) => r.isError),
      []
    )
  })
const pending = (f: Fixture, workshop: Chat) =>
  Effect.map(f.api.ListRolloutEffects({ chatId: workshop.id }), (all) => all.filter((e) => e.undoneAt === null))
const isLive = (f: Fixture, { id }: Made) =>
  Effect.map(Effect.exit(f.api.OpenEditor({ refId: id })), (x) => x._tag === "Success")
const refused = (f: Fixture, workshop: Chat) =>
  Effect.gen(function* () {
    const { rolloutId } = (yield* pending(f, workshop)).at(-1)!
    const report = yield* f.api.UndoRolloutEffects({ chatId: workshop.id, rolloutId })
    return report.refused.map((one) => one.reason)
  })
/** What the Undo of the newest change says is still in use. */
const uses = (f: Fixture, workshop: Chat) =>
  Effect.gen(function* () {
    const [newest] = yield* pending(f, workshop)
    const asked = yield* Effect.exit(f.api.UndoRolloutEffect(newest!))
    if (asked._tag === "Success") return "nothing"
    const error = (asked.cause as unknown as { reasons: ReadonlyArray<{ error: unknown }> }).reasons[0]!.error as {
      message: string
      binConfirmation?: { uses?: ReadonlyArray<string> }
    }
    return error.binConfirmation?.uses ?? error.message
  })
/** One reply of a side chat of its own makes an item; the item, by the change's own record. */
const make = (f: Fixture, step: Step, forkId?: ForkId) =>
  Effect.gen(function* () {
    const workshop = yield* f.beside(GRANTS, forkId)
    yield* run(f, workshop, [step])
    const [effect] = yield* pending(f, workshop)
    return { workshop, made: { id: effect!.undo!.refId, entityId: effect!.targetId } as Made }
  })
const changeIn = (f: Fixture, chat: Chat, change: CastChange) =>
  Effect.gen(function* () {
    const { currentForkId, activeLeafSlotId } = yield* f.api.GetChat({ chatId: chat.id })
    yield* f.api.ChangeCast({ chatId: chat.id, forkId: currentForkId, slotId: activeLeafSlotId, change })
  })
const connection = (preset: RefId) => ({
  kind: "openai-chat" as const,
  settings: {
    name: "Spare",
    baseUrl: "http://127.0.0.1:1/v1",
    compat: {},
    cacheTtlS: null,
    maxConcurrent: null,
    presetOverrideRefId: preset
  }
})

const preset: Step = ["create_preset", { label: "Made" }]
const lorebook: Step = ["create_lorebook", { label: "Made" }]
const card: Step = ["create_card", { name: "Made", description: "A pilot." }]
const sharedNote: Step = ["create_shared_note", { title: "Made", content: "Shared words." }]
const scopeKey = "builtin:preset:agent"

type Case = readonly [
  what: string,
  make: Step,
  named: (f: Fixture) => string,
  use: (f: Fixture, made: Made) => Effect.Effect<unknown, unknown, never>
]
const story = (f: Fixture) => `“${f.story.chat.title}”`
const cases: ReadonlyArray<Case> = [
  [
    "a shared note a card's note shows",
    sharedNote,
    () => "a note of the card “Mira”",
    (f, made) => f.api.CreateCardNote({ cardRefId: f.story.mira.ref.id, title: "", link: made.entityId })
  ],
  [
    "a shared note a chat's note shows",
    sharedNote,
    (f) => `a note of ${story(f)}`,
    (f, made) => f.api.CreateChatNote({ chatId: f.story.chat.id, title: "", link: made.entityId })
  ],
  [
    "a card's note that is on in a chat",
    ["create_card_note", { card: "Mira", title: "Made" }],
    story,
    (f, made) => f.change({ _tag: "Note", entityId: made.entityId, active: true })
  ],
  [
    "a persona locked to a character",
    ["create_card", { name: "Made", description: "A pilot.", persona: true }],
    () => "the persona lock of “Mira”",
    (f, made) => f.api.SetPersonaLock({ entityId: f.story.mira.ref.entityId, persona: made.entityId })
  ],
  [
    "a workshop's persona",
    ["create_card", { name: "Made", description: "A pilot.", persona: true }],
    () => "“Beside”",
    (f, made) => f.api.CreateWorkshop({ title: "Beside", persona: made.entityId })
  ],
  [
    "a workshop's assistant",
    card,
    () => "“Beside too”",
    (f, made) => f.api.CreateWorkshop({ title: "Beside too", card: made.entityId })
  ],
  ["a card in the cast", card, story, (f, made) => f.change({ _tag: "Join", entityId: made.entityId })],
  [
    "a card in a chat not started yet",
    card,
    () => "a new chat not started yet",
    (f, made) => f.api.OpenDraftChat({ draftFor: `card:${made.entityId}` })
  ],
  [
    "the preset of a chat not started yet",
    preset,
    () => "a new chat not started yet",
    (f, made) =>
      Effect.gen(function* () {
        const { id } = yield* f.api.OpenDraftChat({ draftFor: `card:${f.story.mira.ref.entityId}` })
        const { currentForkId, activeLeafSlotId } = yield* f.api.GetChat({ chatId: id })
        yield* f.api.ChangeCast({
          chatId: id,
          forkId: currentForkId,
          slotId: activeLeafSlotId,
          change: { _tag: "Preset", ref: made.id }
        })
      })
  ],
  [
    "the workshops' persona",
    ["create_card", { name: "Made", description: "A pilot.", persona: true }],
    () => "your workshop defaults",
    (f, made) => f.api.SetWorkshopPersona({ persona: made.entityId })
  ],
  ["a chat's lorebook", lorebook, story, (f, made) => f.change({ _tag: "Lorebook", ref: made.id, active: true })],
  [
    "a preset's lorebook",
    lorebook,
    () => "the preset “Noir”",
    (f, made) =>
      Effect.flatMap(f.preset("Noir", "N"), ({ id }) => linkBooks(f, id, [{ id: made.id, enabled: true }])) as never
  ],
  ["a chat's preset", preset, story, (f, made) => f.change({ _tag: "Preset", ref: made.id })],
  ["a stage's preset", preset, story, (f, made) => f.change({ _tag: "SlotPreset", scopeKey, ref: made.id })],
  [
    "a stage's default preset",
    preset,
    () => "a stage's default preset",
    (f, made) => f.api.SetSlotPresetBinding({ scopeKey, binding: { ref: made.id } })
  ],
  [
    "a connection's own preset",
    preset,
    () => "a connection's own preset",
    (f, made) => f.api.CreateConnection(connection(made.id))
  ]
]

describe("an item is in use", () => {
  it.live("wherever it can be chosen, and Undo and Revert all say where", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const found: Record<string, unknown> = {}
      const expected: Record<string, unknown> = {}
      for (const [what, step, named, use] of cases) {
        const { workshop, made } = yield* make(f, step)
        yield* use(f, made)
        found[what] = [yield* uses(f, workshop), yield* refused(f, workshop), yield* isLive(f, made)]
        expected[what] = [
          [named(f)],
          [`Still in use: ${named(f)}. Use this item's Undo to confirm moving it to the bin.`],
          true
        ]
      }
      assert.deepStrictEqual(found, expected)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("where what uses it is in the bin and can come back, until that is gone for good", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const { id: chatId } = f.story.chat
      const mira = f.story.mira.ref.id
      const branch = Effect.gen(function* () {
        const { currentForkId, activeLeafSlotId } = yield* api.GetChat({ chatId })
        return (yield* api.CreateFork({ chatId, fromForkId: currentForkId!, atSlotId: activeLeafSlotId })).fork.id
      })
      const binned: ReadonlyArray<
        readonly [string, Step, string, (made: Made) => Effect.Effect<{ readonly id: string }, unknown>]
      > = [
        [
          "a deleted branch's preset",
          preset,
          `a branch of ${story(f)} in the bin`,
          (made) =>
            Effect.gen(function* () {
              const fork = yield* branch
              yield* f.change({ _tag: "Preset", ref: made.id }, fork)
              return yield* api.DeleteFork({ forkId: fork })
            })
        ],
        [
          "a deleted branch's card",
          card,
          `a branch of ${story(f)} in the bin`,
          (made) =>
            Effect.gen(function* () {
              const fork = yield* branch
              yield* f.change({ _tag: "Join", entityId: made.entityId }, fork)
              return yield* api.DeleteFork({ forkId: fork })
            })
        ],
        [
          "a deleted chat's preset",
          preset,
          "“Old” in the bin",
          (made) =>
            Effect.gen(function* () {
              const other = yield* api.CreateWorkshop({ title: "Old" })
              yield* changeIn(f, other, { _tag: "Preset", ref: made.id })
              return yield* api.DeleteChat({ chatId: other.id })
            })
        ],
        [
          "a deleted chat's card",
          card,
          "“Old” in the bin",
          (made) =>
            Effect.gen(function* () {
              const other = yield* api.CreateWorkshop({ title: "Old", card: made.entityId })
              return yield* api.DeleteChat({ chatId: other.id })
            })
        ],
        [
          "a deleted message's preset",
          preset,
          `a message of ${story(f)} in the bin`,
          (made) =>
            Effect.gen(function* () {
              yield* f.storyReply
              yield* f.change({ _tag: "Preset", ref: made.id })
              const { activeLeafSlotId } = yield* api.GetChat({ chatId })
              return yield* api.DeleteMessage({ slotId: activeLeafSlotId! })
            })
        ],
        [
          "a deleted note's shared note",
          sharedNote,
          "a note of the card “Mira” in the bin",
          (made) =>
            Effect.gen(function* () {
              const note = yield* api.CreateCardNote({ cardRefId: mira, title: "", link: made.entityId })
              return yield* api.DeleteNote({ noteRefId: note.id })
            })
        ],
        [
          "a deleted connection's preset",
          preset,
          "a connection's own preset in the bin",
          (made) =>
            Effect.gen(function* () {
              const { id } = yield* api.CreateConnection(connection(made.id))
              return yield* api.DeleteConnection({ connectionId: id })
            })
        ]
      ]
      const found: Record<string, unknown> = {}
      const expected: Record<string, unknown> = {}
      for (const [what, step, named, use] of binned) {
        const { workshop, made } = yield* make(f, step)
        const item = yield* use(made)
        found[what] = [yield* uses(f, workshop), yield* isLive(f, made)]
        expected[what] = [[named], true]
        yield* api.PurgeBinItem({ itemId: item.id })
        found[`${what}, gone for good`] = [yield* uses(f, workshop), yield* isLive(f, made)]
        expected[`${what}, gone for good`] = ["nothing", false]
      }
      assert.deepStrictEqual(found, expected)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("not by what the assistant made and Undo has taken back, nor by a note that is off", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const workshop = yield* f.beside(GRANTS)
      yield* run(f, workshop, [sharedNote, ["create_card_note", { card: "Mira", title: "Slot", shared_note: "Made" }]])
      assert.deepStrictEqual(yield* refused(f, workshop), [])
      assert.isEmpty(yield* pending(f, workshop))
      const { workshop: other, made } = yield* make(f, ["create_card_note", { card: "Mira", title: "Made" }])
      yield* f.change({ _tag: "Note", entityId: made.entityId, active: true })
      yield* f.change({ _tag: "Note", entityId: made.entityId, active: false })
      assert.strictEqual(yield* uses(f, other), "nothing")
      // A retry takes both back at once: neither holds the other.
      const third = yield* f.beside(GRANTS)
      const { versionId } = yield* f.reply(
        third,
        [sharedNote, ["create_card_note", { card: "Mira", title: "Slot", shared_note: "Made" }]],
        "allow"
      )
      const states = yield* api.ListVersionEffects({ versionId })
      assert.deepStrictEqual(
        states.map((one) => one.swipe?.reason),
        [undefined, undefined]
      )
      const { activeLeafSlotId } = yield* api.GetChat({ chatId: third.id })
      const { entry } = yield* (yield* Reader).GetSlot({ userId: f.userId, slotId: activeLeafSlotId! })
      yield* api.Regenerate({ slotId: entry.slotId, expectedRowVersion: entry.rowVersion, autoRevert: versionId })
      assert.isEmpty(yield* api.ListSharedNotes({}))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a persona locked to a character keeps its persona mark, too", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { workshop, made } = yield* make(f, card)
      const entityId = f.story.mira.ref.entityId
      yield* run(f, workshop, [["set_persona", { card: "Made", persona: true }]])
      yield* f.api.SetPersonaLock({ entityId, persona: made.entityId })
      assert.strictEqual(yield* uses(f, workshop), "It's locked to “Mira” now. Clear that lock first.")
      assert.strictEqual((yield* f.api.GetPersonaLock({ entityId }))?.entityId, made.entityId)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("the editor's count of chats leaves out a choice that was undone", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { id } = yield* f.preset("Noir", "N")
      const count = Effect.map(f.api.OpenEditor({ refId: id }), (open) => open.usedByChats)
      const workshop = yield* f.beside(GRANTS)
      yield* run(f, workshop, [["change_chat", { chat: f.story.chat.id, change: { _tag: "Preset", ref: id } }]])
      assert.strictEqual(yield* count, 1)
      yield* f.api.UndoRolloutEffect((yield* pending(f, workshop))[0]!)
      assert.strictEqual(yield* count, 0)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a chat's own note the user has since worked on, on any branch, asks first", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const chatId = f.story.chat.id
      const now = yield* api.GetChat({ chatId })
      const slotId = now.activeLeafSlotId
      const fork = Effect.map(
        api.CreateFork({ chatId, fromForkId: now.currentForkId!, atSlotId: slotId }),
        (made) => made.fork.id
      )
      const side = yield* fork
      const at = (forkId: ForkId | null) => ({ chatId, forkId, slotId })
      const type = (made: Made, content: string, save: boolean, forkId: ForkId = side) =>
        Effect.gen(function* () {
          const read = api.OpenEditor({ refId: made.id, chatNote: at(forkId) })
          const open = yield* read
          yield* api.SaveEditorDraft({
            refId: made.id,
            field: textField(["content"]),
            scope: open.chatNote!.scope,
            draftId: null,
            content,
            expectedRowVersion: null,
            expectedSession: null,
            baseRevisionId: open.ref.headRevisionId
          })
          if (!save) return
          const typed = yield* read
          yield* api.CommitEditorDrafts({
            refId: made.id,
            chatNote: at(forkId),
            expectedRowVersion: typed.ref.rowVersion,
            fields: typed.drafts
              .filter((d) => d.status === "active")
              .map((d) => ({ field: d.key.field, draftId: d.id, expectedRowVersion: d.rowVersion })),
            message: null
          })
        })
      const revision = (made: Made, forkId: ForkId | null) =>
        Effect.map(api.OpenEditor({ refId: made.id, chatNote: at(forkId) }), (open) => open.ref.headRevisionId)
      const edit = (f: Fixture, workshop: Chat, made: Made, content: string) =>
        Effect.gen(function* () {
          const args = { chat: chatId, note: made.id, revision: yield* revision(made, now.currentForkId), content }
          yield* run(f, workshop, [["edit_chat_note", args]])
        })
      const turn = (made: Made, active: boolean): Step => [
        "change_chat",
        { chat: chatId, change: { _tag: "Note", note: made.id, active } }
      ]
      const undoNewest = (workshop: Chat) =>
        Effect.flatMap(pending(f, workshop), ([newest]) => api.UndoRolloutEffect(newest!))
      type Work = (made: Made, workshop: Chat) => Effect.Effect<unknown, unknown>
      const users: ReadonlyArray<readonly [string, Work]> = [
        ["rewritten on another branch", (made) => type(made, "My words.", true)],
        ["rewritten here", (made) => type(made, "My words.", true, now.currentForkId!)],
        ["unsaved text on another branch", (made) => type(made, "My words", false)],
        ["switched on elsewhere", (made) => f.change({ _tag: "Note", entityId: made.entityId, active: true }, side)],
        [
          "rewritten on a branch now in the bin",
          (made) =>
            Effect.gen(function* () {
              const gone = yield* fork
              yield* type(made, "My words.", true, gone)
              yield* api.DeleteFork({ forkId: gone })
            })
        ],
        [
          "rewritten, then edited by the assistant, and that undone",
          (made, workshop) =>
            Effect.gen(function* () {
              yield* type(made, "My words.", true, now.currentForkId!)
              yield* edit(f, workshop, made, "Its words, after mine.")
              yield* undoNewest(workshop)
            })
        ],
        [
          "switched off after the assistant switched it on",
          (made, workshop) =>
            Effect.gen(function* () {
              yield* run(f, workshop, [turn(made, true)])
              yield* f.change({ _tag: "Note", entityId: made.entityId, active: false }, side)
              yield* undoNewest(workshop)
            })
        ]
      ]
      const theirs: ReadonlyArray<readonly [string, Work]> = [
        ["left alone", () => Effect.void],
        [
          "edited by the assistant, twice, and both undone",
          (made, workshop) =>
            Effect.gen(function* () {
              yield* edit(f, workshop, made, "Its second words.")
              yield* edit(f, workshop, made, "Its third words.")
              yield* undoNewest(workshop)
              yield* undoNewest(workshop)
            })
        ],
        [
          "switched by the assistant, and that undone",
          (made, workshop) =>
            Effect.gen(function* () {
              yield* run(f, workshop, [turn(made, true)])
              yield* undoNewest(workshop)
            })
        ]
      ]
      const found: Record<string, unknown> = {}
      const expected: Record<string, unknown> = {}
      for (const [mine, all] of [
        [true, users],
        [false, theirs]
      ] as const)
        for (const [what, work] of all) {
          const workshop = yield* f.beside(GRANTS, now.currentForkId!)
          const title = `Weather ${what}`
          const { versionId } = yield* f.reply(
            workshop,
            [["create_chat_note", { chat: chatId, title, content: "Its words." }]],
            "allow"
          )
          const [effect] = yield* pending(f, workshop)
          const made = { id: effect!.undo!.refId, entityId: effect!.targetId } as Made
          yield* work(made, workshop)
          const [state] = yield* api.ListVersionEffects({ versionId })
          const asked = mine ? yield* Effect.exit(api.UndoRolloutEffect(effect!)) : null
          const question =
            asked?._tag === "Failure"
              ? (asked.cause as unknown as { reasons: ReadonlyArray<{ error: { binConfirmation?: unknown } }> })
                  .reasons[0]!.error.binConfirmation
              : null
          found[what] = [state!.swipe?.clean, question, (yield* refused(f, workshop)).length, yield* isLive(f, made)]
          expected[what] = mine ? [false, { changed: true, chats: 0, uses: [] }, 1, true] : [true, null, 0, false]
          if (!mine) continue
          yield* api.UndoRolloutEffect({ ...effect!, binAnyway: true })
          found[`${what}, confirmed`] = yield* isLive(f, made)
          expected[`${what}, confirmed`] = false
        }
      assert.deepStrictEqual(found, expected)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a retry takes back a chat's note with the edit the same reply made to it", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const { id: chatId, currentForkId, activeLeafSlotId } = yield* api.GetChat({ chatId: f.story.chat.id })
      const list = api.ListChatNotes({ chatId, forkId: currentForkId, slotId: activeLeafSlotId })
      const workshop = yield* f.beside(GRANTS)
      const args = { chat: chatId, note: "", revision: "", content: "Its second words." }
      f.midReply(
        1,
        Effect.map(list, ([note]) => Object.assign(args, { note: note!.ref.id, revision: note!.ref.headRevisionId }))
      )
      const { results, versionId } = yield* f.reply(
        workshop,
        [
          ["create_chat_note", { chat: chatId, title: "Weather", content: "Its words." }],
          ["edit_chat_note", args]
        ],
        "allow"
      )
      assert.deepStrictEqual(
        results.map((one) => one.isError),
        [false, false]
      )
      const states = yield* api.ListVersionEffects({ versionId })
      assert.isTrue(states.find((one) => one.kind === "library.create")!.swipe!.clean)
      assert.deepStrictEqual(yield* refused(f, workshop), [])
      assert.isEmpty(yield* list)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a made card with a note added since names the note, and asks nothing", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const { workshop, made } = yield* make(f, card)
      const [effect] = yield* pending(f, workshop)
      const said = (binAnyway: boolean) =>
        Effect.map(Effect.flip(api.UndoRolloutEffect({ ...effect!, ...(binAnyway ? { binAnyway } : {}) })), (error) => [
          error.message,
          (error as { binConfirmation?: unknown }).binConfirmation
        ])
      const mine = yield* api.CreateCardNote({ cardRefId: made.id, title: "Mine" })
      yield* run(f, workshop, [["create_card_note", { card: made.id, title: "Its" }]])
      const [its] = yield* pending(f, workshop)
      const blocked = ["The note “Mine” was added to this card since. Move it to the bin first.", undefined]
      assert.deepStrictEqual([yield* said(false), yield* said(true)], [blocked, blocked])
      yield* api.DeleteNote({ noteRefId: mine.id })
      const first = ["Undo the note “Its” first.", undefined]
      assert.deepStrictEqual([yield* said(false), yield* said(true)], [first, first])
      assert.isTrue(yield* isLive(f, made))
      yield* api.UndoRolloutEffect(its!)
      yield* api.UndoRolloutEffect(effect!)
      assert.isFalse(yield* isLive(f, made))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("the bin tells a note that shows a shared note from the shared note, by its place", () =>
    Effect.gen(function* () {
      const f = yield* besideStory
      const { api } = f
      const shared = yield* api.CreateSharedNote({ title: "Shared", content: "Shared words." })
      const cardNote = yield* api.CreateCardNote({ cardRefId: f.story.mira.ref.id, title: "", link: shared.entityId })
      const chatNote = yield* api.CreateChatNote({ chatId: f.story.chat.id, title: "", link: shared.entityId })
      const own = yield* api.CreateCardNote({ cardRefId: f.story.mira.ref.id, title: "Own" })
      const titles = yield* Effect.forEach([cardNote, chatNote, own, shared], ({ id }) =>
        Effect.map(api.DeleteNote({ noteRefId: id }), (item) => item.title)
      )
      assert.deepStrictEqual(titles, ["Note of “Mira”", `Note of ${story(f)}`, "Own", "Shared"])
      const listed = yield* api.ListBin({ limit: 50, before: null })
      assert.sameMembers(
        listed.map((item) => item.title),
        titles
      )
      yield* api.RestoreBinItem({ itemId: listed.find((item) => item.targetId === cardNote.entityId)!.id })
      assert.strictEqual((yield* api.OpenEditor({ refId: cardNote.id })).ref.label, "Shared")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
