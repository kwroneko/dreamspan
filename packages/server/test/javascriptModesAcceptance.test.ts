// The compendium and guard example of spec/JAVASCRIPT.md §§2, 8 and 10 with the GM in Mixed and in
// JavaScript only, on the story of support/acceptanceStory.ts. The compendium's text is always its
// unhelpful label, so everything a script finds it finds in the structured data. The Off baseline
// is javascriptAcceptance.test.ts.
import { afterAll, assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { RUN_JS } from "../src/agent/javascript/catalog.ts"
import type { RunJavaScript } from "../src/agent/javaScript.ts"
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
  textIn,
  turnMetrics
} from "./support/acceptanceStory.ts"
import { acceptanceWires, chatCompletions, pairedResults } from "./support/acceptanceWires.ts"
import { eventually, finished } from "./support/generation.ts"
import { account, savedStages } from "./support/javaScriptPlanner.ts"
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
/** The wires that say of a result that it is an error; the other two have only its text. */
const MARKS_FAILURE = new Set(["Anthropic", "Gemini"])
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
const gmRequests = (turn: AcceptanceTurn) => turn.requests.filter((r) => r.from === "gm")
const times = (text: string, part: string) => text.split(part).length - 1

/** How Only's guidance begins, and what its refusal of a direct call says too. */
const ONLY_START = "Do all work through run_js."
/** What else is in Only's guidance alone: how its index begins and ends. */
const ONLY_INDEX = ["Results have .text; → shows .data.", "For more, return catalog.groups()"]
/**
 * Every GM request offers exactly the mode's tools, by the same definitions each time, and only
 * Only's have the guidance frozen with the stage: whole, and once.
 */
const assertOffer = ({ api, names }: Story, turn: AcceptanceTurn, mode: Mode | "off", wire = chatCompletions) =>
  Effect.gen(function* () {
    const plan = (yield* savedStages(api, turn.versionId))!["gm"] as RunJavaScript
    assert.strictEqual(plan.mode, mode)
    const guidance = plan.wire?.guidance ?? null
    assert.strictEqual(guidance !== null, mode === "only")
    if (guidance !== null) {
      assert.isTrue(guidance.startsWith(`${ONLY_START} Call ${FINISH_STAGE} directly, never from JS.\n`))
      for (const part of [...ONLY_INDEX, ...directTools(names).slice(0, 3)]) assert.include(guidance, part)
    }
    const gm = gmRequests(turn)
    for (const { recorded, tools } of gm) {
      const body = recorded.body!
      assert.sameMembers([...tools], sentTools(mode, names))
      assert.deepStrictEqual(wire.definitions(body), wire.definitions(gm[0]!.recorded.body!))
      const text = textIn(body)
      const refusals = pairedResults(wire, body).filter((r) => r.text.includes(ONLY_START)).length
      assert.strictEqual(times(text, ONLY_START), refusals + (guidance === null ? 0 : 1))
      for (const part of ONLY_INDEX) assert.strictEqual(times(text, part), guidance === null ? 0 : 1, part)
      if (guidance !== null) assert.strictEqual(times(text, guidance), 1, "the guidance, word for word")
      if (mode !== "only") assert.strictEqual(refusals, 0)
    }
  })

/**
 * Each GM request has every call before it with that call's own result, and results never change once
 * sent. `after` is the turn before, where the stage is persistent: its calls come first, as they were.
 */
const assertPairing = (turn: AcceptanceTurn, wire: StoryOptions["wire"], after?: AcceptanceTurn) => {
  let sent = after ? pairedResults(wire, gmRequests(after).at(-1)!.recorded.body!) : []
  const earlier = [...sent, ...(after ? [after.calls.at(-1)!] : [])]
  for (const [i, { recorded }] of gmRequests(turn).entries()) {
    const results = pairedResults(wire, recorded.body!)
    assert.deepStrictEqual(
      results.map(({ id, name }) => [id, name]),
      [...earlier, ...turn.calls.slice(0, i)].map(({ id, name }) => [id, name])
    )
    assert.deepStrictEqual(results.slice(0, sent.length), sent)
    sent = results
  }
}

/**
 * What every turn with scripts keeps to: one GM request for each of its model turns, the mode's
 * tools and guidance in all of them, each call with its own result, one plain Writer request, the
 * scripts' calls as `scripts` lists them and no others, a failure shown as one in Steps and to the
 * model, nothing asked, no compendium text outside a script and no code outside the GM's stage.
 * Answers each roll as it was recorded, in order.
 */
const checkTurn = (
  told: Story,
  turn: AcceptanceTurn,
  options: {
    readonly mode: Mode
    readonly wire?: StoryOptions["wire"]
    /** The turn before, for a persistent GM. */
    readonly after?: AcceptanceTurn
    readonly scripts: ReadonlyArray<{ readonly status?: "completed" | "failed"; readonly calls: ReadonlyArray<Call> }>
  }
) =>
  Effect.gen(function* () {
    const { api, events, names, records } = told
    const { after, mode, scripts, wire = chatCompletions } = options
    // The scripted GM makes one call in each of its turns.
    assert.deepStrictEqual(
      turn.requests.map((r) => r.from),
      [...turn.calls.map(() => "gm"), "writer"]
    )
    yield* assertOffer(told, turn, mode, wire)
    assertPairing(turn, wire, after)

    // Steps: the GM's own calls alone, each script's under its own. In Only, any other work call failed.
    const ends = scripts.map(({ status }) => (status === "failed" ? "error" : "done")).values()
    const expected = turn.calls.map(({ name }) =>
      name === RUN_JS ? ends.next().value : name === FINISH_STAGE ? "done" : "error"
    )
    const steps = (yield* api.GetRolloutSteps({ versionId: turn.versionId })).filter((s) => s.kind === "tool")
    assert.deepStrictEqual(
      steps.map((s) => [s.tool, providerId(s.id), s.status]),
      turn.calls.map((call, i) => [call.name, call.id, expected[i]])
    )
    // The same to the model, on the wires with a mark for it.
    const marks = MARKS_FAILURE.has(wire.label)
    assert.deepStrictEqual(
      pairedResults(wire, gmRequests(turn).at(-1)!.recorded.body!)
        .filter((r) => turn.calls.some((call) => call.id === r.id))
        .map((r) => r.failed),
      expected.slice(0, -1).map((status) => (marks ? status === "error" : undefined))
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
    assert.notMatch(writer, /run_js|dsjs_|await tools|catalog\.(?:help|groups)|through run_js/)
    for (const line of outer.flatMap((call) => String(call.args.code).split("\n")))
      if (line.trim().length > 12)
        assert.notInclude(writer, JSON.stringify(line.trim()).slice(1, -1), "a script's source reached the Writer")
    return rolls
  })

/** What the GM's last request has under the turn's call `n`: the quoted value, all of the text, and any error mark. */
const shownResult = (turn: AcceptanceTurn, n: number, wire = chatCompletions) => {
  const last = turn.requests.findLast((r) => r.from === "gm")!
  const { text, failed } = pairedResults(wire, last.recorded.body!).find((r) => r.id === turn.calls[n]!.id)!
  return { text, value: unquoteToolData(text), failed }
}

/** A failure says what is wrong in the script and nothing of the host: no path, no stack. */
const assertNoHost = (text: string) =>
  assert.notMatch(text, /file:|node:|\/home\/|\/tmp\/|\/packages\/|\.[cm]?[jt]s\b|\n\s*at /)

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

    for (const wire of acceptanceWires)
      it.live(`a persistent GM is told on ${wire.label} what failed and what stands, on this turn and the next`, () =>
        runStory(
          Effect.gen(function* () {
            const told = yield* story(mode, {
              wire,
              stage: { javaScript: mode, continuity: "persistent" },
              gm: ({ names, results }) => {
                const lookup = `await tools.${names.search}(${JSON.stringify(SEARCH)})`
                const scripts = [
                  `return (${lookup}).data.matches.length`,
                  "const guard = {{",
                  `const found = ${lookup}\nreturn found.data.records[0].id`,
                  guardScript(names)
                ]
                const next = scripts[results.length]
                return next ? [runJs(next)] : [finishStage(guardBrief(JSON.parse(results.at(-1)!.text) as Json))]
              }
            })
            const { names, first } = told
            const [search, get, attack] = guardCalls(names)
            const rolls = yield* checkTurn(told, first, {
              mode,
              wire,
              scripts: [
                { calls: [search!] },
                { status: "failed", calls: [] },
                { status: "failed", calls: [search!] },
                { calls: guardCalls(names) }
              ]
            })
            assert.lengthOf(rolls, 2)
            assert.deepInclude(first.calls.at(-1), finishStage(`The guard hits for ${total(rolls[1]!)}.`))

            // A second turn on the first's calls: a tool is turned off while its script runs.
            const second = yield* told.play(first.slotId, "The guard swings again.", (view) => {
              const { api, compendium, connection, results } = view
              if (results.length) return [finishStage("The compendium went dark.")]
              const answer = compendium.state.call!
              compendium.state.call = async (...call) => {
                const found = await answer(...call)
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
                runJs(`const roll = await tools.roll_dice(${JSON.stringify(ATTACK)})
const hits = await tools.${names.search}(${JSON.stringify(SEARCH)})
const guard = hits.data.matches.find(m => m.room === "chapel")
return (await tools.${names.get}({ id: guard.id })).data`)
              ]
            })
            // Refused unsent and unasked, and the roll before it stands.
            const [stands, ...more] = yield* checkTurn(told, second, {
              mode,
              wire,
              after: first,
              scripts: [{ status: "failed", calls: [attack!, search!, [get![0], get![1], "refused"]] }]
            })
            assert.isEmpty(more)

            const [lookup, syntax, type] = [0, 1, 2].map((n) => shownResult(first, n, wire))
            const revoked = shownResult(second, 0, wire)
            assert.strictEqual(lookup!.value, "2")
            assert.match(syntax!.value, /^SyntaxError: .+ \(line 1, column \d+\)$/)
            // It called nothing, so nothing is said to stand.
            assert.notMatch(syntax!.text, /already done|still in effect|Answered by|Rolled|Not done/)
            assert.match(type!.value, /^TypeError: cannot read property of undefined \(line 2, column \d+\)$/)
            // As a tool that was never there.
            assert.match(
              revoked.value,
              new RegExp(`^ToolError: Tool ${names.get} not found \\(line 4, column \\d+\\)$`)
            )
            // The search is only said to be answered: it may be made again, unlike a change or a roll.
            const searched = `Answered by a server: ${names.search} (dsjs_`
            for (const { text } of [type!, revoked]) {
              assert.include(
                text,
                "The script failed, but what it had already done stays. Don't repeat changes or rolls, but a lookup can be repeated if needed."
              )
              assert.include(text, searched)
              assert.notInclude(text, "still in effect")
            }
            assert.include(revoked.text, `Rolled: 1d20+4 = ${total(stands!)} (dsjs_`)
            assert.include(revoked.text, `Not done: ${names.get} (dsjs_`)
            for (const { text } of [syntax!, type!, revoked]) assertNoHost(text)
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
          /** The structured data of each answer, as the server really sent it. */
          const answered: Array<number> = []
          const told = yield* story(mode, {
            records: relics,
            gm: ({ compendium, names, results }) => {
              if (!results.length) {
                const answer = compendium.state.call!
                compendium.state.call = async (...call) => {
                  const found = await answer(...call)
                  answered.push(JSON.stringify((found as { structuredContent: unknown }).structuredContent).length)
                  return found
                }
                return [
                  runJs(`
const { matches } = (await tools.${names.search}({ query: "relic" })).data
const humming = matches.filter(m => m.summary.includes("hums"))
const loudest = (await tools.${names.get}({ id: humming.at(-1).id })).data
console.log(loudest.secret)
return { all: matches.length, humming: humming.length, loudest: loudest.name }`)
                ]
              }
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
          assert.lengthOf(answered, 2)
          const [searched, fetched] = answered
          assert.isAbove(searched!, 500_000)
          for (const { recorded } of told.first.requests) assert.isBelow(recorded.raw!.length, searched! / 20)
          costs.push({
            case: "one of 1,500 records",
            mode,
            searched,
            fetched,
            wire: chatCompletions.label,
            ...(yield* turnMetrics(chatCompletions, told.first))
          })
        }),
        withJavaScript
      )
    )

    for (const wire of acceptanceWires)
      it.live(`a Resume on ${wire.label} repeats the stopped request to the byte, whatever the setting is now`, () =>
        runStory(
          Effect.gen(function* () {
            // The stage follows the account, so the setting changed while it's stopped is its own.
            const told = yield* story(mode, { wire, stage: {}, gm: () => [finishStage("The bell is quiet.")] })
            yield* account(told.api, mode)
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
            const other = mode === "mixed" ? "only" : "mixed"
            yield* account(told.api, other)
            const versionId = yield* resume(told.api, told.chat, turn.versionId)
            yield* eventually(() => finished(told.events, versionId) !== undefined)
            assert.strictEqual(finished(told.events, versionId)!.status, "complete")
            // The turn's own lists go on filling: the request that was stopped is one more of the GM's.
            assert.deepStrictEqual(
              turn.requests.map((r) => r.from),
              ["gm", "gm", "gm", "writer"]
            )
            const [stopped, resumed] = turn.requests.slice(1).map((r) => r.recorded)
            assert.deepStrictEqual(resumed!.body, stopped!.body)
            assert.strictEqual(resumed!.raw, stopped!.raw)
            const rolls = yield* checkTurn(
              told,
              { ...turn, versionId, requests: turn.requests.filter((_, i) => i !== 1) },
              { mode, wire, scripts: [{ calls: guardCalls(told.names) }] }
            )
            assert.lengthOf(rolls, 2)
            // The change was real: the next turn has it.
            const next = yield* told.play(turn.slotId, "And again.", guardAttack)
            yield* checkTurn(told, next, { mode: other, wire, scripts: [{ calls: guardCalls(told.names) }] })
          }),
          withJavaScript
        )
      )
  })

describe("the compendium story around a JavaScript GM", () => {
  for (const wire of acceptanceWires)
    it.live(
      `Only takes no work tool directly on ${wire.label}: nothing is looked up or rolled until a script does it`,
      () =>
        runStory(
          Effect.gen(function* () {
            const told = yield* story("only", {
              wire,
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
            // Three refused calls, none of them a script, then the script's own four and no more.
            const rolls = yield* checkTurn(told, told.first, {
              mode: "only",
              wire,
              scripts: [{ calls: guardCalls(told.names) }]
            })
            assert.lengthOf(rolls, 2)
            const marks = MARKS_FAILURE.has(wire.label)
            for (const [n, name] of [told.names.get, "roll_dice", "call_tool"].entries()) {
              const { text, failed } = shownResult(told.first, n, wire)
              assert.strictEqual(text, `Tool ${name} not found. ${ONLY_START}`)
              assert.strictEqual(failed, marks ? true : undefined)
            }
            assert.strictEqual(shownResult(told.first, 3, wire).failed, marks ? false : undefined)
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
        yield* assertOffer(told, last, "off")
        assertPlainWriter(last, told.records, "The bell is quiet.")
      }),
      withJavaScript
    )
  )
})
