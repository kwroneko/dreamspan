// Random side chat replies with the user's own changes in between, then Undo of some rows and Revert
// all. After each, everything has to be as if only the changes that stand had ever been made: the
// story's whole state is held against another branch from the same start, on which just those are
// made again. Fixed seeds, synthetic data, the real tools and the worker.
import { assert, describe, it } from "@effect/vitest"
import type { ForkId } from "@dreamspan/shared/chat.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import { Reader } from "../src/db/Database.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { besideStory, type Step } from "./support/sideChat.ts"

const GRANTS = ["library.presets", "library.lorebooks", "library.cards", "library.write", "settings"].map(
  (capability) => ({ capability, mode: "allow" as const })
)
const ROUNDS = 6

/** One change, as the assistant makes it and as the user does. */
interface Change {
  /** What it sets; Undo of it is held back only by the user's own later change of the same. */
  readonly sets: string
  readonly by: "assistant" | "user"
  readonly step: Step
  /** The story's, on the branch given; the version of Mira there is the one it is about. */
  readonly story?: (mira: string) => CastChange
  /** Anything else: the value it leaves. */
  readonly value?: unknown
  readonly hand: Effect.Effect<unknown, unknown>
}

const seeded = (from: number) => {
  let seed = from
  return (below: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return Math.floor((seed / 2147483648) * below)
  }
}

const rounds = (seed: number, dataDir: string) =>
  Effect.gen(function* () {
    const pick = seeded(seed)
    const f = yield* besideStory
    const { api } = f
    const chatId = f.story.chat.id
    const connection = f.story.connection.id
    const mira = f.story.mira.ref.entityId
    const card = (name: string) => Effect.map(api.CreateCard({ label: name, name }), (made) => made.entityId)
    const [wren, tove] = [yield* card("Wren"), yield* card("Tove")]
    const two = (yield* api.ForkCard({
      refId: f.story.mira.ref.id,
      name: "Mira two",
      nickname: "",
      characterVersion: ""
    })).entityId
    const presets = [yield* f.preset("Noir prose", "N"), yield* f.preset("Pulp prose", "P")]
    const plain = yield* f.preset("Plain prose", "O")
    const models = [
      f.story.model.id,
      (yield* api.AddUserModel({ connectionId: connection, key: "other", overrides: {} })).id
    ]
    const book = (yield* api.CreateLorebook({ label: "Harbour" })).id
    const note = yield* api.CreateChatNote({ chatId, title: "Weather", content: "Rain." })
    // The other version was in before, with settings of its own, and left.
    for (const change of [
      { _tag: "Join", entityId: two },
      { _tag: "CardLorebook", entityId: two, on: false },
      { _tag: "Role", entityId: two, role: "narrator" },
      { _tag: "Leave", entityId: two }
    ] as ReadonlyArray<CastChange>)
      yield* f.change(change)

    const stateOn = (forkId: ForkId) =>
      Effect.gen(function* () {
        const chat = yield* api.GetChat({ chatId })
        const at = { chatId, slotId: chat.activeLeafSlotId, forkId }
        return foldState(yield* (yield* Reader).StateEventsAt({ userId: f.userId, ...at, displayEnd: true }))
      })
    /** Everything else that is changed here, by what sets it. */
    const others = Effect.gen(function* () {
      const defaults = yield* api.GetGenerationDefaults()
      const { ref } = yield* api.OpenEditor({ refId: plain.id })
      const cards = yield* api.ListCards()
      const [pins] = (yield* fixtureSql(
        dataDir,
        [{ sql: "SELECT count(*) AS n FROM chat_pins WHERE chat_id = ?", params: [chatId] }],
        { readOnly: true }
      )) as unknown as ReadonlyArray<ReadonlyArray<{ n: number }>>
      return {
        "default preset": defaults.preset,
        "default workflow": defaults.workflow ?? null,
        "default tail": defaults.lcm?.tail ?? null,
        "default thinking": defaults.thinkingDefaults?.rp?.lastN ?? null,
        "default summary length": defaults.lcm?.leafTarget ?? null,
        "item's name": ref.label,
        "item's archive": (ref.archivedAt ?? null) !== null,
        "persona mark": cards.find((one) => one.entityId === tove)?.persona ?? false,
        pin: pins![0]!.n > 0,
        "chat's name": (yield* api.GetChat({ chatId })).title
      } as Record<string, unknown>
    })

    let serial = 0
    /**
     * A pin and a persona mark keep no trace of being set again, or off and on: the user only ever
     * switches one over, once a round.
     */
    const switched = new Set<string>()
    const toggle = (
      sets: string,
      step: (on: boolean) => Step,
      set: (on: boolean) => Effect.Effect<unknown, unknown>
    ) => {
      const change = { sets, by: "user" as const, step: step(true), value: true as unknown }
      return Object.assign(change, {
        hand: Effect.gen(function* () {
          const on = (yield* others)[sets] !== true
          Object.assign(change, { value: on, step: step(on) })
          yield* set(on)
        })
      }) as Change
    }
    /** The next change; `now` is the version of Mira in the cast then, kept up to date. */
    const next = (now: { mira: string; wren: boolean }, by: Change["by"]): Change => {
      const on = pick(2) === 0
      serial += 1
      const story = (sets: string, change: (mira: string) => CastChange, said?: Record<string, unknown>): Change => {
        const made = change(now.mira)
        return {
          sets,
          by,
          story: change,
          step: ["change_chat", { chat: chatId, change: said ?? made }],
          hand: Effect.suspend(() => f.change(made))
        }
      }
      const other = (sets: string, value: unknown, step: Step, hand: Effect.Effect<unknown, unknown>): Change => ({
        sets,
        by,
        value,
        step,
        hand
      })
      const setting = (sets: string, value: unknown, change: object) =>
        other(
          sets,
          value,
          ["change_generation_defaults", { change }],
          api.ChangeGenerationDefaults({ change: change as never })
        )
      const preset = presets[pick(2)]!.id
      const item = { kind: "preset", item: plain.id }
      const label = `Name ${serial}`
      switch (pick(23)) {
        case 0:
          return story("preset", () => ({ _tag: "Preset", ref: preset }))
        case 1:
          return story("preset", () => ({ _tag: "DefaultPreset" }))
        case 2:
          return story("model", () => ({ _tag: "Model", connection, model: models[on ? 0 : 1]! }))
        case 3:
          return story("lorebook", () => ({ _tag: "Lorebook", ref: book, active: on }))
        case 4:
          return story("own lorebook", (entityId) => ({ _tag: "CardLorebook", entityId, on }) as CastChange)
        case 5:
          return story("note", () => ({ _tag: "Note", entityId: note.entityId, active: on }), {
            _tag: "Note",
            note: note.id,
            active: on
          })
        case 6:
          return story("order", () => ({ _tag: "ReplyOrder", order: on ? "list" : "natural" }))
        case 7:
          return story("rotation", () => ({ _tag: "CardsRotation", on }))
        case 8:
          return story("tools", () => ({ _tag: "AgentEnabled", on }))
        case 9:
          return story("workflow", () => ({ _tag: "Workflow", ref: on ? "builtin:ttrpg-gm" : "builtin:plain" }))
        case 10: {
          now.wren = !now.wren
          const _tag = now.wren ? ("Join" as const) : ("Leave" as const)
          return story("cast", () => ({ _tag, entityId: wren }))
        }
        case 11:
          return story("cast", () => ({ _tag: "Persona", entityId: tove }))
        case 12:
        case 13:
        case 14: {
          const replaces = now.mira as typeof mira
          const entityId = replaces === mira ? two : mira
          const made = story("cast", () => ({ _tag: "Swap", entityId, replaces }))
          now.mira = entityId
          return made
        }
        case 15:
          return setting("default preset", preset, { preset })
        case 16:
          return on
            ? setting("default workflow", "builtin:ttrpg-gm", { workflow: "builtin:ttrpg-gm" })
            : setting("default tail", `Tail ${serial}.`, { tail: `Tail ${serial}.` })
        case 17:
          return on
            ? setting("default thinking", serial, { thinkingDefaults: { rp: { mode: "last_n", lastN: serial } } })
            : setting("default summary length", 600 + serial, { lcm: { leafTarget: 600 + serial } })
        case 18:
          return other(
            "item's name",
            label,
            ["rename_ref", { ...item, label, subtitle: "" }],
            Effect.flatMap(api.OpenEditor({ refId: plain.id }), ({ ref }) =>
              api.RenameRef({
                refId: plain.id,
                label,
                subtitle: "",
                expectedRowVersion: ref.rowVersion
              })
            )
          )
        case 19:
          return other(
            "item's archive",
            on,
            ["set_ref_archived", { ...item, archived: on }],
            api.SetRefArchived({ refId: plain.id, archived: on })
          )
        case 20:
          return other(
            "chat's name",
            `Chat ${serial}`,
            ["rename_chat", { chat: chatId, name: `Chat ${serial}` }],
            api.RenameChat({ chatId, name: `Chat ${serial}` })
          )
        case 21:
          if (by === "user" && !switched.has("persona mark")) {
            switched.add("persona mark")
            return toggle(
              "persona mark",
              (persona) => ["set_persona", { card: tove, persona }],
              (persona) => api.SetPersona({ entityId: tove, persona })
            )
          }
          if (by === "user") return next(now, by)
          return other(
            "persona mark",
            on,
            ["set_persona", { card: tove, persona: on }],
            api.SetPersona({ entityId: tove, persona: on })
          )
        default:
          if (by === "user" && !switched.has("pin")) {
            switched.add("pin")
            return toggle(
              "pin",
              (pinned) => ["set_chat_pin", { chat: chatId, pinned }],
              (pinned) => api.SetChatPin({ chatId, pinned, leaf: null })
            )
          }
          if (by === "user") return next(now, by)
          return other(
            "pin",
            on,
            ["set_chat_pin", { chat: chatId, pinned: on }],
            api.SetChatPin({ chatId, pinned: on, leaf: null })
          )
      }
    }

    const now = { mira: mira as string, wren: false }
    for (let round = 0; round < ROUNDS; round += 1) {
      const { currentForkId, activeLeafSlotId } = yield* api.GetChat({ chatId })
      const branch = Effect.map(
        api.CreateFork({ chatId, fromForkId: currentForkId, atSlotId: activeLeafSlotId }),
        ({ fork }) => fork.id as ForkId
      )
      const found = yield* stateOn(currentForkId!)
      // Two to hold it against, and the one shown last, which the side chat is for.
      const twins = [yield* branch, yield* branch]
      const here = yield* branch
      const start = yield* others
      switched.clear()
      for (const made of [here, ...twins]) assert.deepStrictEqual(yield* stateOn(made), found)
      const atStart = now.mira

      const workshop = yield* f.beside(GRANTS, here)
      const made: Array<Change & { call?: number; undone?: boolean }> = []
      const calls: Array<Step> = []
      const between = new Map<number, Array<Change>>()
      for (let at = 4 + pick(4); at > 0; at -= 1) {
        const change = next(now, "assistant")
        made.push({ ...change, call: calls.length })
        calls.push(change.step)
        if (pick(2) === 0) {
          const own = next(now, "user")
          made.push(own)
          between.set(calls.length, [...(between.get(calls.length) ?? []), own])
        }
      }
      const context = yield* Effect.context<never>()
      const arm = (at: number): void => {
        const upcoming = [...between.keys()].filter((one) => one >= at && one < calls.length)
        if (upcoming.length === 0) return
        const first = Math.min(...upcoming)
        f.midReply(
          first,
          Effect.forEach(between.get(first)!, (change) => change.hand).pipe(
            Effect.andThen(Effect.sync(() => arm(first + 1))),
            Effect.provideContext(context)
          )
        )
      }
      arm(0)
      const { results } = yield* f.reply(workshop, calls, "allow")
      for (const change of between.get(calls.length) ?? []) yield* change.hand
      const story = () =>
        made.map(({ by, step, undone }) => `${undone ? "undone " : ""}${by}: ${JSON.stringify(step[1])}`)
      const told = (text: string) => `seed ${seed}, round ${round}, ${text}\n${story().join("\n")}`
      // One may find nothing to do, and then changes nothing.
      for (const { call } of [...made]) {
        if (call === undefined || !results[call]!.isError) continue
        assert.match(results[call]!.text, /\balready\b/, told(results[call]!.text))
        made.splice(
          made.findIndex((one) => one.call === call),
          1
        )
      }

      const rows = Effect.map(api.ListRolloutEffects({ chatId: workshop.id }), (all) =>
        all.map((row) => ({ row, change: made.find((one) => one.call === Number(row.toolCallId.split("-").at(-1)))! }))
      )
      assert.lengthOf(yield* rows, results.filter((one) => !one.isError).length)
      /** All is as the changes that stand leave it, made on this other branch from the start. */
      const check = (twin: ForkId, when: string) =>
        Effect.gen(function* () {
          let version = atStart
          const expected = { ...start }
          for (const change of made) {
            if (change.undone) continue
            if (change.story) {
              const value = change.story(version)
              yield* f.change(value, twin)
              if (value._tag === "Swap") version = value.entityId
            } else expected[change.sets] = change.value
          }
          assert.deepStrictEqual(yield* others, expected, told(when))
          assert.deepStrictEqual(yield* stateOn(here), yield* stateOn(twin), told(when))
          for (const { row, change } of yield* rows)
            assert.strictEqual(row.undoneAt !== null, change.undone ?? false, told(`${when}: ${row.title}`))
          now.mira = version
        })

      for (let tries = 1 + pick(3); tries > 0; tries -= 1) {
        const open = (yield* rows).filter(({ row }) => row.undoneAt === null)
        if (open.length === 0) break
        const { row, change } = open[pick(open.length)]!
        const undone = yield* Effect.exit(api.UndoRolloutEffect(row))
        if (undone._tag === "Success") change.undone = true
      }
      yield* check(twins[0]!, "after Undo of some")
      const joined = (yield* stateOn(here)).participants.includes(wren)
      now.wren = joined
      if (pick(2) === 0) {
        const own = next(now, "user")
        yield* own.hand
        made.push(own)
      }
      const left = (yield* rows).filter(({ row }) => row.undoneAt === null)
      if (left.length > 0) {
        const report = yield* api.UndoRolloutEffects({ chatId: workshop.id, rolloutId: left[0]!.row.rolloutId })
        const called = (id: string) => made.find((one) => one.call === Number(id.split("-").at(-1)))!
        for (const row of report.undone) called(row.toolCallId).undone = true
        // Only the user's own later choice of the same thing holds one back.
        for (const { effect, reason } of report.refused) {
          const change = called(effect.toolCallId)
          assert.isTrue(
            made.slice(made.indexOf(change) + 1).some((one) => one.by === "user" && one.sets === change.sets),
            told(`${effect.title}: ${reason}`)
          )
        }
        assert.lengthOf([...report.undone, ...report.refused], left.length)
      }
      yield* check(twins[1]!, "after Revert all")
      now.wren = (yield* stateOn(here)).participants.includes(wren)
    }
  })

describe("Undo and Revert all of random replies", () => {
  for (const seed of process.env.UNDO_SEEDS?.split(",").map(Number) ?? [3, 11, 29, 47])
    it.live(`leave only what stands (seed ${seed})`, () => {
      const config = testConfig()
      return rounds(seed, config.dataDir).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    })
})
