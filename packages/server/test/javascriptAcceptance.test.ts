// The compendium and guard example of spec/JAVASCRIPT.md §§2, 8 and 10 with JavaScript off: what
// the GM needs a request per dependent call for, what the Writer is given, and what it all costs.
// The baseline the JavaScript modes are compared with, on the story of support/acceptanceStory.ts.
import { afterAll, assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  type AcceptanceTurn,
  acceptanceStory,
  COMPENDIUM_LABEL,
  type CompendiumRecord,
  finishStage,
  type GmStrategy,
  turnMetrics
} from "./support/acceptanceStory.ts"
import { acceptanceWires, chatCompletions } from "./support/acceptanceWires.ts"
import { serverLayer, testConfig } from "./support/config.ts"

/** 1d20+4 is 5 to 24: the real dice always hit AC 5 and never AC 25. */
const guard = (targetAC: number): CompendiumRecord => ({
  id: "npc-chapel-guard",
  name: "Chapel guard",
  room: "chapel",
  summary: "Watches the side door.",
  targetAC,
  damage: "2d4+1",
  secret: "Sworn to the drowned bell."
})
const harborGuard: CompendiumRecord = {
  ...guard(12),
  id: "npc-harbor-guard",
  name: "Harbor guard",
  room: "harbor",
  secret: "Takes bribes in salt."
}
const relics = Array.from({ length: 200 }, (_, i): CompendiumRecord => ({
  ...guard(10),
  id: `relic-${i}`,
  name: `Relic ${i}`,
  room: "vault",
  summary: i % 80 === 30 ? "It hums when the tide turns." : "Dust, and a faded tag.",
  secret: `Relic secret ${i}.`
}))

/** The payload in a compendium result that has it as text. */
const payload = (text: string) => JSON.parse(text.slice(text.indexOf("\n") + 1))
const total = (roll: string) => Number(/ = (\d+)/.exec(roll)![1])

/** §2 by direct calls: each is made from what the last one returned. */
const guardAttack: GmStrategy = ({ names, results }) => {
  const [search, get, attack, damage] = results.map((r) => r.text)
  if (search === undefined) return [{ name: names.search, args: { query: "chapel guard" } }]
  const found = payload(search).matches.find((m: CompendiumRecord) => m.room === "chapel")
  if (!found) return [finishStage("Nobody guards the chapel.")]
  if (get === undefined) return [{ name: names.get, args: { id: found.id } }]
  if (attack === undefined) return [{ name: "roll_dice", args: { expression: "1d20+4", reason: "Guard attack" } }]
  if (total(attack) < payload(get).targetAC) return [finishStage("The guard misses.")]
  if (damage === undefined)
    return [{ name: "roll_dice", args: { expression: payload(get).damage, reason: "Guard damage" } }]
  return [finishStage(`The guard hits for ${total(damage)}.`)]
}
const singleLookup: GmStrategy = ({ names, results }) =>
  results.length === 0
    ? [{ name: names.search, args: { query: "chapel" } }]
    : [finishStage(payload(results[0]!.text).matches[0].summary)]
/** §8's 200 records: reads them all, then picks the last of the three that hum. */
const relicChoice: GmStrategy = ({ names, results }) => {
  if (results.length === 0) return [{ name: names.search, args: { query: "relic" } }]
  const text = results.map((r) => r.text).join("")
  if (!text.endsWith("]}")) return [{ name: "read_result", args: { call: results[0]!.id, offset: text.length } }]
  const humming = payload(text).matches.filter((m: CompendiumRecord) => m.summary.includes("hums"))
  return [finishStage(`Of ${humming.length} humming relics, ${humming.at(-1).name} is loudest.`)]
}

const story = (options: Partial<Parameters<typeof acceptanceStory>[0]> = {}) =>
  acceptanceStory({
    wire: chatCompletions,
    records: [harborGuard, guard(5)],
    payloadAsText: true,
    stage: { javaScript: "off" },
    gm: guardAttack,
    ...options
  })
type Story = Effect.Success<ReturnType<typeof story>>

/** What every direct turn keeps to: one GM request per call, one plain Writer request, nothing asked. */
const direct = ({ api, events, names }: Story, turn: AcceptanceTurn) =>
  Effect.gen(function* () {
    const { brief } = turn.calls.at(-1)!.args
    assert.deepStrictEqual(
      turn.requests.map((r) => r.from),
      [...turn.calls.map(() => "gm"), "writer"]
    )
    for (const request of turn.requests.slice(0, -1))
      assert.sameMembers([...request.tools], ["roll_dice", names.search, names.get, "read_result", "finish_stage"])

    const steps = (yield* api.GetRolloutSteps({ versionId: turn.versionId })).filter((s) => s.kind === "tool")
    assert.deepStrictEqual(
      steps.map((s) => [s.tool, s.status]),
      turn.calls.map((call) => [call.name, "done"])
    )
    const live = events.flatMap((e) => (e._tag === "Steps" && e.versionId === turn.versionId ? e.steps : []))
    assert.isEmpty(live.filter((s) => s.kind === "tool" && (s.status === "waiting" || s.approval)))

    // The Writer has the rolls as the GM saw them, then the brief, and nothing of the compendium.
    const writer = turn.requests.at(-1)!
    assert.isEmpty(writer.tools)
    const sent = writer.recorded.raw!
    const rolls = steps.filter((s) => s.tool === "roll_dice").map((s) => s.result!)
    const handoff = rolls.length ? `Dice rolls:\n${rolls.map((r) => `- ${r}`).join("\n")}\n\nBrief:\n${brief}` : brief
    assert.include(
      sent,
      JSON.stringify(`<stage_handoff from="Game Master">\n${handoff}\n</stage_handoff>`).slice(1, -1)
    )
    assert.notMatch(sent, /compendium|npc-|relic-|matches|targetAC|Sworn to|Takes bribes|Relic secret/i)
    return rolls
  })

const run = <A, E>(test: Effect.Effect<A, E, Effect.Services<ReturnType<typeof story>>>) =>
  test.pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
const searched = (query: string) => ({ name: "compendium_search", args: { query } })
const fetched = { name: "compendium_get", args: { id: "npc-chapel-guard" } }

describe("the compendium story with JavaScript off", () => {
  it.live("a hit takes a GM request for each dependent call, on this turn and the next", () =>
    run(
      Effect.gen(function* () {
        const told = yield* story()
        const second = yield* told.play(told.first.slotId, "The guard swings again.")
        for (const turn of [told.first, second]) {
          assert.deepStrictEqual(turn.lookups, [searched("chapel guard"), fetched])
          assert.include(turn.requests.at(-2)!.recorded.raw, guard(5).secret, "the GM reads the whole record")
          assert.deepStrictEqual(
            turn.calls.slice(0, -1).map(({ name, args }) => ({ name, args })),
            [
              { name: told.names.search, args: { query: "chapel guard" } },
              { name: told.names.get, args: { id: "npc-chapel-guard" } },
              { name: "roll_dice", args: { expression: "1d20+4", reason: "Guard attack" } },
              { name: "roll_dice", args: { expression: "2d4+1", reason: "Guard damage" } }
            ]
          )
          const [attack, damage] = yield* direct(told, turn)
          assert.match(attack!, /^Guard attack: 1d20\+4 = \d+\n/)
          assert.match(damage!, /^Guard damage: 2d4\+1 = \d+\n/)
          assert.deepInclude(turn.calls.at(-1), finishStage(`The guard hits for ${total(damage!)}.`))
        }
      })
    )
  )

  it.live("a miss never rolls damage", () =>
    run(
      Effect.gen(function* () {
        const told = yield* story({ records: [harborGuard, guard(25)] })
        assert.deepStrictEqual(told.first.lookups, [searched("chapel guard"), fetched])
        const rolls = yield* direct(told, told.first)
        assert.lengthOf(rolls, 1)
        assert.match(rolls[0]!, /^Guard attack: /)
        assert.deepInclude(told.first.calls.at(-1), finishStage("The guard misses."))
      })
    )
  )

  it.live("with no guard in the chapel nothing is fetched or rolled", () =>
    run(
      Effect.gen(function* () {
        const told = yield* story({ records: [harborGuard] })
        assert.deepStrictEqual(told.first.lookups, [searched("chapel guard")])
        assert.isEmpty(yield* direct(told, told.first))
        assert.deepInclude(told.first.calls.at(-1), finishStage("Nobody guards the chapel."))
      })
    )
  )

  it.live("a server that sends its data only as structured content gives a direct GM its label alone", () =>
    run(
      Effect.gen(function* () {
        const shown: Array<string> = []
        const told = yield* story({
          payloadAsText: false,
          gm: ({ names, results }) => {
            if (!results.length) return [{ name: names.search, args: { query: "chapel guard" } }]
            shown.push(...results.map((r) => r.text))
            return [finishStage("The compendium was no help.")]
          }
        })
        assert.deepStrictEqual(shown, [COMPENDIUM_LABEL])
        assert.deepStrictEqual(told.first.lookups, [searched("chapel guard")])
        for (const request of told.first.requests)
          assert.notInclude(request.recorded.raw, guard(5).id, "the data reached a request")
      })
    )
  )

  const costs: Array<Record<string, unknown>> = []
  afterAll(() => console.table(costs))
  // A server each, so every row's tools have the same names.
  const cases: ReadonlyArray<{ readonly name: string } & Partial<Parameters<typeof acceptanceStory>[0]>> = [
    { name: "single lookup", gm: singleLookup },
    { name: "one of 200 records", records: relics, gm: relicChoice },
    ...acceptanceWires.map((wire) => ({ name: "§2 hit", wire }))
  ]
  for (const { name, wire = chatCompletions, records, gm = guardAttack } of cases)
    it.live(`what ${name} costs on ${wire.label}`, () =>
      run(
        Effect.gen(function* () {
          const told = yield* story({ wire, gm, ...(records ? { records } : {}) })
          yield* direct(told, told.first)
          costs.push({ case: name, wire: wire.label, ...(yield* turnMetrics(wire, told.first)) })
          if (records)
            assert.deepInclude(told.first.calls.at(-1), finishStage("Of 3 humming relics, Relic 190 is loudest."))
        })
      )
    )
})
