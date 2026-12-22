// The compendium and guard example of spec/JAVASCRIPT.md §§2, 8 and 10 with the GM in Mixed and in
// JavaScript only, on the story of support/acceptanceStory.ts. The compendium's text is always its
// unhelpful label, so everything a script finds it finds in the structured data. The Off baseline
// is javascriptAcceptance.test.ts. Nothing here looks at guidance or prompts beyond what must never
// be in them.
import { afterAll, assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { RUN_JS } from "../src/agent/javascript/catalog.ts"
import { FINISH_STAGE } from "../src/agent/workflowEngine.ts"
import {
  type AcceptanceTurn,
  acceptanceStory,
  assertPlainWriter,
  chapelGuard,
  COMPENDIUM_LABEL,
  type CompendiumRecord,
  finishStage,
  type GmStrategy,
  harborGuard,
  runStory,
  turnMetrics
} from "./support/acceptanceStory.ts"
import { acceptanceWires, chatCompletions, pairedResults } from "./support/acceptanceWires.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished } from "./support/generation.ts"
import { resume } from "./support/subagentFlow.ts"
import { unquoteToolData } from "./support/toolData.ts"

type Mode = "mixed" | "only"
const MODES: ReadonlyArray<Mode> = ["mixed", "only"]
const withJavaScript = { javaScriptTools: true }

type StoryOptions = Parameters<typeof acceptanceStory>[0]
type Story = Effect.Success<ReturnType<typeof acceptanceStory>>
type Names = Story["names"]
type Json = Record<string, unknown>

const runJs = (code: string) => ({ name: RUN_JS, args: { code } })

/** The body of §2 as it stands there, with the names the tools really have. */
const guardScript = (names: Names) => `
const hits = await tools.${names.search}({ query: "chapel guard" })
const guard = hits.data.matches.find(m => m.room === "chapel")
if (!guard) return { found: false }
const stat = (await tools.${names.get}({ id: guard.id })).data
const hit = (await tools.roll_dice({ expression: "1d20+4", reason: "Guard attack" })).data
if (hit.total < stat.targetAC) return { hit: false }
const damage = (await tools.roll_dice({ expression: stat.damage, reason: "Guard damage" })).data
return { hit: true, damage: damage.total }
`
/** The GM's brief from what its script returned. */
const guardBrief = (value: Json) => {
  if (value.found === false) return "Nobody guards the chapel."
  return value.hit ? `The guard hits for ${String(value.damage)}.` : "The guard misses."
}
const guardAttack: GmStrategy = ({ names, results }) =>
  results.length ? [finishStage(guardBrief(JSON.parse(results[0]!.text) as Json))] : [runJs(guardScript(names))]

const story = (mode: Mode, options: Partial<StoryOptions> = {}) =>
  acceptanceStory({
    wire: chatCompletions,
    records: [harborGuard, chapelGuard(5)],
    stage: { javaScript: mode },
    gm: guardAttack,
    ...options
  })

/** A script's call as the journal has it: its tool, arguments and end. */
type Call = readonly [tool: string, args: Json, outcome: string]
const SEARCH = { query: "chapel guard" }
const FETCH = { id: "npc-chapel-guard" }
const ATTACK = { expression: "1d20+4", reason: "Guard attack" }
const DAMAGE = { expression: "2d4+1", reason: "Guard damage" }
const guardCalls = (names: Names): ReadonlyArray<Call> => [
  [names.search, SEARCH, "completed"],
  [names.get, FETCH, "completed"],
  ["roll_dice", ATTACK, "completed"],
  ["roll_dice", DAMAGE, "completed"]
]
/** The provider's own id of a call: on Responses the app keeps it as "<call id>|<item id>". */
const providerId = (id: string) => id.split("|")[0]!
const total = (roll: string) => Number(/ = (\d+)/.exec(roll)![1])

/** The work tools a direct GM is sent: Mixed keeps them. */
const directTools = (names: Names) => ["roll_dice", names.search, names.get, "read_result"]
const sentTools = (mode: Mode | "off", names: Names) => [
  ...(mode === "only" ? [] : directTools(names)),
  FINISH_STAGE,
  ...(mode === "off" ? [] : [RUN_JS])
]
/** Every GM request offers exactly the mode's tools, by the same definitions each time. */
const assertOffer = ({ names }: Story, turn: AcceptanceTurn, mode: Mode | "off", wire = chatCompletions) => {
  const gm = turn.requests.filter((r) => r.from === "gm")
  for (const request of gm) {
    assert.sameMembers([...request.tools], sentTools(mode, names))
    assert.deepStrictEqual(wire.definitions(request.recorded.body!), wire.definitions(gm[0]!.recorded.body!))
  }
}

/**
 * What every turn with scripts keeps to: one GM request for each of its model turns, the mode's
 * tools in all of them, one plain Writer request, the scripts' calls as `scripts` lists them and no
 * others, nothing asked, no compendium text outside a script and no code outside the GM's stage.
 * Answers each roll as it was recorded, in order.
 */
const checkTurn = (
  told: Story,
  turn: AcceptanceTurn,
  options: {
    readonly mode: Mode
    readonly wire?: StoryOptions["wire"]
    readonly scripts: ReadonlyArray<{ readonly status?: "completed" | "failed"; readonly calls: ReadonlyArray<Call> }>
  }
) =>
  Effect.gen(function* () {
    const { api, events, names, records } = told
    const { mode, scripts, wire = chatCompletions } = options
    // The scripted GM makes one call in each of its turns.
    assert.deepStrictEqual(
      turn.requests.map((r) => r.from),
      [...turn.calls.map(() => "gm"), "writer"]
    )
    assertOffer(told, turn, mode, wire)

    // Steps: the GM's own calls alone, each script's under its own.
    const steps = (yield* api.GetRolloutSteps({ versionId: turn.versionId })).filter((s) => s.kind === "tool")
    assert.deepStrictEqual(
      steps.map((s) => [s.tool, providerId(s.id)]),
      turn.calls.map((call) => [call.name, call.id])
    )
    const live = events.flatMap((e) => (e._tag === "Steps" && e.versionId === turn.versionId ? e.steps : []))
    assert.isEmpty(live.filter((s) => s.kind === "tool" && (s.status === "waiting" || s.approval)))

    const outer = turn.calls.filter((call) => call.name === RUN_JS)
    const listed = yield* api.ListStepScripts({ versionId: turn.versionId })
    assert.sameMembers(
      listed.map((s) => providerId(s.callId)),
      outer.map((call) => call.id)
    )
    assert.lengthOf(scripts, outer.length)
    const rolls: Array<string> = []
    for (const [i, { status = "completed", calls }] of scripts.entries()) {
      const { id, args } = outer[i]!
      const script = yield* api.GetStepScript({
        versionId: turn.versionId,
        scriptId: listed.find((s) => providerId(s.callId) === id)!.id
      })
      assert.strictEqual(script.status, status, JSON.stringify(script.error))
      assert.strictEqual(script.stageId, "gm")
      assert.strictEqual(script.source, args.code)
      assert.deepStrictEqual(
        script.calls.map(({ step, outcome }) => [step.tool, step.args, outcome]),
        calls.map((call) => [...call])
      )
      assert.isEmpty(script.calls.filter((call) => call.approval !== null))
      rolls.push(
        ...script.calls.flatMap(({ step, outcome }) =>
          step.tool === "roll_dice" && outcome === "completed" ? [step.result!] : []
        )
      )
    }
    // What the server really got is what the scripts asked for, in the same order.
    const compendium = new Map([
      [names.search, "compendium_search"],
      [names.get, "compendium_get"]
    ])
    assert.deepStrictEqual(
      turn.lookups,
      scripts.flatMap(({ calls }) =>
        calls.flatMap(([tool, args, outcome]) =>
          outcome === "completed" && compendium.has(tool) ? [{ name: compendium.get(tool)!, args }] : []
        )
      )
    )

    // No request has a whole record or an answer of the server's.
    for (const { recorded } of turn.requests)
      for (const text of [COMPENDIUM_LABEL, ...records.flatMap((r) => [r.secret, r.summary])])
        assert.notInclude(recorded.raw!, text, "raw compendium text reached a request")

    // The Writer: each roll once in the order made, then the brief.
    const brief = String(turn.calls.at(-1)!.args.brief)
    const lines = rolls.map((roll) => `- ${roll.trim().replace(/\s*\n\s*/g, " · ")}`)
    assertPlainWriter(turn, records, lines.length ? `Dice rolls:\n${lines.join("\n")}\n\nBrief:\n${brief}` : brief)
    const writer = turn.requests.at(-1)!.recorded.raw!
    assert.notMatch(writer, /run_js|dsjs_|await tools|catalog\.(?:help|groups)/)
    for (const line of outer.flatMap((call) => String(call.args.code).split("\n")))
      if (line.trim().length > 12)
        assert.notInclude(writer, JSON.stringify(line.trim()).slice(1, -1), "a script's source reached the Writer")
    return rolls
  })

/** What the GM's last request has under the turn's call `n`: the quoted value, and all of the text. */
const shownResult = (turn: AcceptanceTurn, n: number, wire = chatCompletions) => {
  const last = turn.requests.findLast((r) => r.from === "gm")!
  const { text } = pairedResults(wire, last.recorded.body!).find((r) => r.id === turn.calls[n]!.id)!
  return { text, value: unquoteToolData(text) }
}

const costs: Array<Json> = []
afterAll(() => console.table(costs))

for (const mode of MODES)
  describe(`the compendium story with the GM in ${mode === "only" ? "JavaScript only" : "Mixed"}`, () => {
    for (const wire of acceptanceWires)
      it.live(`a hit takes one script and two GM requests on ${wire.label}, on this turn and the next`, () =>
        runStory(
          Effect.gen(function* () {
            const told = yield* story(mode, { wire })
            const second = yield* told.play(told.first.slotId, "The guard swings again.")
            for (const turn of [told.first, second]) {
              const rolls = yield* checkTurn(told, turn, { mode, wire, scripts: [{ calls: guardCalls(told.names) }] })
              assert.lengthOf(turn.requests, 3)
              const [attack, damage] = rolls
              assert.match(attack!, /^Guard attack: 1d20\+4 = \d+/)
              assert.match(damage!, /^Guard damage: 2d4\+1 = \d+/)
              const { text, value } = shownResult(turn, 0, wire)
              assert.deepStrictEqual(JSON.parse(value), { hit: true, damage: total(damage!) })
              // The app states the rolls beside it, whatever the script returned.
              assert.include(text, `1d20+4 = ${total(attack!)}`)
              assert.include(text, `2d4+1 = ${total(damage!)}`)
              // Not even what a script looked up by reaches the GM: no id, no name.
              for (const { recorded } of turn.requests)
                for (const { id, name } of told.records) {
                  assert.notInclude(recorded.raw!, id)
                  assert.notInclude(recorded.raw!, name)
                }
            }
            costs.push({ case: "§2 hit", mode, wire: wire.label, ...(yield* turnMetrics(wire, told.first)) })
          }),
          withJavaScript
        )
      )

    it.live("a miss never rolls damage", () =>
      runStory(
        Effect.gen(function* () {
          const told = yield* story(mode, { records: [harborGuard, chapelGuard(25)] })
          const rolls = yield* checkTurn(told, told.first, {
            mode,
            scripts: [{ calls: guardCalls(told.names).slice(0, 3) }]
          })
          assert.lengthOf(rolls, 1)
          assert.deepStrictEqual(JSON.parse(shownResult(told.first, 0).value), { hit: false })
          assert.deepInclude(told.first.calls.at(-1), finishStage("The guard misses."))
        }),
        withJavaScript
      )
    )

    it.live("with no guard in the chapel nothing is fetched or rolled", () =>
      runStory(
        Effect.gen(function* () {
          const told = yield* story(mode, { records: [harborGuard] })
          const rolls = yield* checkTurn(told, told.first, {
            mode,
            scripts: [{ calls: guardCalls(told.names).slice(0, 1) }]
          })
          assert.isEmpty(rolls)
          assert.deepStrictEqual(JSON.parse(shownResult(told.first, 0).value), { found: false })
          assert.deepInclude(told.first.calls.at(-1), finishStage("Nobody guards the chapel."))
        }),
        withJavaScript
      )
    )

    it.live("the offer stays the same after a lookup and after failed scripts, and a correction works", () =>
      runStory(
        Effect.gen(function* () {
          const told = yield* story(mode, {
            gm: (view) => {
              const { names, results } = view
              const lookup = `return (await tools.${names.search}(${JSON.stringify(SEARCH)})).data.matches.length`
              const scripts = [
                lookup,
                "const guard = {{",
                `const found = await tools.${names.search}(${JSON.stringify(SEARCH)})
                 return found.data.records[0].id`,
                guardScript(names)
              ]
              const next = scripts[results.length]
              return next ? [runJs(next)] : [finishStage(guardBrief(JSON.parse(results.at(-1)!.text) as Json))]
            }
          })
          const [search] = guardCalls(told.names)
          const rolls = yield* checkTurn(told, told.first, {
            mode,
            scripts: [
              { calls: [search!] },
              { status: "failed", calls: [] },
              { status: "failed", calls: [search!] },
              { calls: guardCalls(told.names) }
            ]
          })
          assert.lengthOf(rolls, 2)
          assert.strictEqual(shownResult(told.first, 0).value, "2")
          assert.deepInclude(told.first.calls.at(-1), finishStage(`The guard hits for ${total(rolls[1]!)}.`))
        }),
        withJavaScript
      )
    )

    it.live("a tool turned off while a script runs is refused unsent and unasked, and the roll before it stands", () =>
      runStory(
        Effect.gen(function* () {
          const told = yield* story(mode)
          const turn = yield* told.play(told.first.slotId, "The guard swings again.", (view) => {
            const { api, compendium, connection, names, results } = view
            if (results.length) return [finishStage("The compendium went dark.")]
            const answer = compendium.state.call!
            compendium.state.call = async (name, args, signal, progress) => {
              const found = await answer(name, args, signal, progress)
              await Effect.runPromise(
                api.SetMcpUse({
                  connectionId: connection.id,
                  tools: {
                    choices: { compendium_get: { on: false } },
                    reviewedRevision: connection.use.reviewedRevision
                  }
                })
              )
              return found
            }
            return [
              runJs(`
const roll = await tools.roll_dice(${JSON.stringify(ATTACK)})
const hits = await tools.${names.search}(${JSON.stringify(SEARCH)})
const guard = hits.data.matches.find(m => m.room === "chapel")
return (await tools.${names.get}({ id: guard.id })).data`)
            ]
          })
          const [search, get, attack] = guardCalls(told.names)
          const rolls = yield* checkTurn(told, turn, {
            mode,
            scripts: [{ status: "failed", calls: [attack!, search!, [get![0], get![1], "refused"]] }]
          })
          assert.lengthOf(rolls, 1)
          assert.include(shownResult(turn, 0).text, `1d20+4 = ${total(rolls[0]!)}`)
        }),
        withJavaScript
      )
    )

    it.live("a large structured answer is filtered in the script, and none of it reaches a request", () =>
      runStory(
        Effect.gen(function* () {
          const relics = Array.from({ length: 1_500 }, (_, i): CompendiumRecord => ({
            ...chapelGuard(10),
            id: `relic-${i}`,
            name: `Relic ${i}`,
            room: "vault",
            summary: `Shelf ${i}: ${i % 600 === 30 ? "it hums when the tide turns" : "dust and a faded tag"}. ${"Catalogued. ".repeat(20)}`,
            secret: `Relic secret ${i}.`
          }))
          const payload = JSON.stringify(relics).length
          assert.isAbove(payload, 500_000)
          const told = yield* story(mode, {
            records: relics,
            gm: ({ names, results }) => {
              if (!results.length)
                return [
                  runJs(`
const { matches } = (await tools.${names.search}({ query: "relic" })).data
const humming = matches.filter(m => m.summary.includes("hums"))
const loudest = (await tools.${names.get}({ id: humming.at(-1).id })).data
console.log(loudest.secret)
return { all: matches.length, humming: humming.length, loudest: loudest.name }`)
                ]
              const found = JSON.parse(results[0]!.text) as Json
              return [finishStage(`Of ${String(found.humming)} humming relics, ${String(found.loudest)} is loudest.`)]
            }
          })
          yield* checkTurn(told, told.first, {
            mode,
            scripts: [
              {
                calls: [
                  [told.names.search, { query: "relic" }, "completed"],
                  [told.names.get, { id: "relic-1230" }, "completed"]
                ]
              }
            ]
          })
          assert.lengthOf(told.first.requests, 3)
          assert.deepStrictEqual(JSON.parse(shownResult(told.first, 0).value), {
            all: 1_500,
            humming: 3,
            loudest: "Relic 1230"
          })
          for (const { recorded } of told.first.requests) assert.isBelow(recorded.raw!.length, payload / 4)
          costs.push({
            case: "one of 1,500 records",
            mode,
            wire: chatCompletions.label,
            ...(yield* turnMetrics(chatCompletions, told.first))
          })
        }),
        withJavaScript
      )
    )

    it.live("a Resume after the script keeps its offer and result, and runs nothing again", () =>
      Effect.gen(function* () {
        const told = yield* story(mode, { gm: () => [finishStage("The bell is quiet.")] })
        let stop = true
        const turn = yield* told.play(
          told.first.slotId,
          "The guard swings.",
          async (view) => {
            if (view.results.length && stop) {
              stop = false
              const reply = told.events.findLast((e) => e._tag === "Steps")!
              await Effect.runPromise(view.api.StopGeneration({ versionId: reply.versionId }))
            }
            return guardAttack(view)
          },
          "stopped"
        )
        assert.lengthOf(turn.calls, 1, "the app never got the call after the stop")
        const before = shownResult(turn, 0).text
        const versionId = yield* resume(told.api, told.chat, turn.versionId)
        yield* eventually(() => finished(told.events, versionId) !== undefined)
        assert.strictEqual(finished(told.events, versionId)!.status, "complete")
        // The turn's own lists go on filling: the request that was stopped is one more of the GM's.
        assert.deepStrictEqual(
          turn.requests.map((r) => r.from),
          ["gm", "gm", "gm", "writer"]
        )
        assertOffer(told, turn, mode)
        assert.strictEqual(shownResult(turn, 0).text, before)
        const rolls = yield* checkTurn(
          told,
          { ...turn, versionId, requests: turn.requests.filter((_, i) => i !== 1) },
          { mode, scripts: [{ calls: guardCalls(told.names) }] }
        )
        assert.lengthOf(rolls, 2)
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig(withJavaScript))))
    )
  })

describe("the compendium story around a JavaScript GM", () => {
  it.live("Only takes no work tool directly: nothing is looked up or rolled until a script does it", () =>
    runStory(
      Effect.gen(function* () {
        const told = yield* story("only", {
          gm: (view) => {
            const { names, results } = view
            const forged = [
              { name: names.get, args: FETCH },
              { name: "roll_dice", args: ATTACK },
              { name: "call_tool", args: { name: names.search, arguments: SEARCH } }
            ][results.length]
            if (forged) return [forged]
            return guardAttack({ ...view, results: results.slice(3) })
          }
        })
        // Three refused calls, then the script's own four and no more.
        const rolls = yield* checkTurn(told, told.first, {
          mode: "only",
          scripts: [{ calls: guardCalls(told.names) }]
        })
        assert.lengthOf(rolls, 2)
        const steps = (yield* told.api.GetRolloutSteps({ versionId: told.first.versionId })).filter(
          (s) => s.kind === "tool"
        )
        assert.deepStrictEqual(
          steps.map((s) => s.status),
          ["error", "error", "error", "done", "done"]
        )
      }),
      withJavaScript
    )
  )

  it.live("an account default changes the GM that inherits it from the next turn, and never the plain Writer", () =>
    runStory(
      Effect.gen(function* () {
        const handOff: GmStrategy = () => [finishStage("The bell is quiet.")]
        // No mode of its own. The first turn has whatever the release's default is.
        const told = yield* acceptanceStory({
          wire: chatCompletions,
          records: [harborGuard, chapelGuard(5)],
          gm: handOff
        })
        let { slotId } = told.first
        for (const mode of MODES) {
          yield* told.api.ChangeGenerationDefaults({ change: { javaScript: mode } })
          const turn = yield* told.play(slotId, "The guard swings again.", guardAttack)
          yield* checkTurn(told, turn, { mode, scripts: [{ calls: guardCalls(told.names) }] })
          slotId = turn.slotId
        }
        yield* told.api.ChangeGenerationDefaults({ change: { javaScript: "off" } })
        const last = yield* told.play(slotId, "And now?", handOff)
        assertOffer(told, last, "off")
        assertPlainWriter(last, told.records, "The bell is quiet.")
      }),
      withJavaScript
    )
  )
})
