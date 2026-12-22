// "Still in use" (spec/WORKSHOP-CARDS.md §2.1): what stops Undo and Revert all from binning an item a
// side chat's reply made, for every kind of item and every place that can hold it, those in the bin
// included. Through the real tools and the worker, with synthetic data.
import { assert, describe, it } from "@effect/vitest"
import type { Chat, EntityId, ForkId } from "@dreamspan/shared/chat.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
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
})
