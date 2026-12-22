// What the same work costs in Off, Mixed and Only (spec/JAVASCRIPT.md §10, JS4): a single lookup, the
// §2 attack, and both §2 and §9's `check` over four turns, by direct calls, by a script written out
// each turn and by a function saved in the first. The real session, runtime, journal and MCP client
// of support/acceptanceStory.ts; the model is scripted and local, so this says what each way costs
// once chosen, never whether a model would choose it. Calls and requests are asserted. Tokens and
// times are only printed, and the scripted provider has no cache, so cache reads aren't known.
import type { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import { afterAll, assert, describe } from "@effect/vitest"
import { Effect } from "effect"
import { prepareTokenizer } from "../src/importer/tokenizer.ts"
import {
  type AcceptanceTurn,
  acceptanceStory,
  chapelGuard,
  type CompendiumRecord,
  finishStage,
  type GmStrategy,
  harborGuard,
  runStory,
  turnMetrics
} from "./support/acceptanceStory.ts"
import { chatCompletions as wire, type ModelCall } from "./support/acceptanceWires.ts"
import { slowIt } from "./support/slow.ts"

const TURNS = 4
const guard = chapelGuard(5)
type Names = Parameters<GmStrategy>[0]["names"]
type Results = Parameters<GmStrategy>[0]["results"]

const runJs = (code: string): ModelCall => ({ name: "run_js", args: { code } })
const roll = (expression: string, reason?: string): ModelCall => ({
  name: "roll_dice",
  args: { expression, ...(reason ? { reason } : {}) }
})
/** The payload in a compendium result that has it as text. */
const payload = (text: string) => JSON.parse(text.slice(text.indexOf("\n") + 1))
const total = (text: string) => Number(/ = (\d+)/.exec(text)![1])
/** What a script returned: one line of JSON, before anything the host adds. */
const returned = (text: string) => JSON.parse(text.split("\n")[0]!)

/** One piece of work, each way of doing it told from what the results so far show. */
interface Work {
  /** Direct calls, each from the last one's result; then the brief. */
  readonly direct: (names: Names, results: Results) => ModelCall
  /** The whole of it as one script, and as a saved function with the script that calls it. */
  readonly script: (names: Names) => string
  readonly saved?: { readonly definition: (names: Names) => Record<string, unknown>; readonly call: string }
  readonly brief: (value: unknown) => string
  /** The calls a turn makes to tools, however they are sent, and those the compendium gets. */
  readonly toolCalls: number
  readonly lookups: ReadonlyArray<ModelCall>
}

const lookup: Work = {
  direct: (names, [found]) =>
    found
      ? finishStage(lookup.brief(payload(found.text).matches[0].summary))
      : { name: names.search, args: { query: "chapel" } },
  script: (names) => `const hits = await tools.${names.search}({ query: "chapel" })
return { summary: hits.data.matches[0].summary }`,
  brief: (value) => (typeof value === "string" ? value : (value as { summary: string }).summary),
  toolCalls: 1,
  lookups: [{ name: "compendium_search", args: { query: "chapel" } }]
}

/** §2's body, with the guard given as `query` and `room` expressions. */
const attackBody = (names: Names, query: string, room: string) =>
  `const hits = await tools.${names.search}({ query: ${query} })
const guard = hits.data.matches.find(m => m.room === ${room})
if (!guard) return { found: false }
const stat = (await tools.${names.get}({ id: guard.id })).data
const hit = (await tools.roll_dice({ expression: "1d20+4", reason: "Guard attack" })).data
if (hit.total < stat.targetAC) return { hit: false }
const damage = (await tools.roll_dice({ expression: stat.damage, reason: "Guard damage" })).data
return { hit: true, damage: damage.total }`
const text = { type: "string" }
const attack: Work = {
  direct: (names, [search, get, hit, damage]) => {
    if (!search) return { name: names.search, args: { query: "chapel guard" } }
    if (!get) {
      const { matches } = payload(search.text) as { readonly matches: ReadonlyArray<CompendiumRecord> }
      return { name: names.get, args: { id: matches.find((m) => m.room === "chapel")!.id } }
    }
    if (!hit) return roll("1d20+4", "Guard attack")
    if (!damage) return roll(payload(get.text).damage, "Guard damage")
    return finishStage(attack.brief({ damage: total(damage.text) }))
  },
  script: (names) => attackBody(names, `"chapel guard"`, `"chapel"`),
  saved: {
    definition: (names) => ({
      name: "guard_attack",
      description: "Find a guard by room, roll its attack and, on a hit, its damage.",
      parameters: {
        type: "object",
        properties: { query: text, room: text },
        required: ["query", "room"],
        additionalProperties: false
      },
      body: attackBody(names, "args.query", "args.room")
    }),
    call: `return await fn.guard_attack({ query: "chapel guard", room: "chapel" })`
  },
  brief: (value) => `The guard hits for ${(value as { damage: number }).damage}.`,
  toolCalls: 4,
  lookups: [
    { name: "compendium_search", args: { query: "chapel guard" } },
    { name: "compendium_get", args: { id: guard.id } }
  ]
}

/** §9's example: one roll and a subtraction. */
const check: Work = {
  direct: (_, [rolled]) => (rolled ? finishStage(check.brief({ margin: total(rolled.text) - 14 })) : roll("1d20")),
  script: () => `const roll = await tools.roll_dice({ expression: "1d20" })
return { margin: roll.data.total - 14 }`,
  saved: {
    definition: () => ({
      name: "check",
      description: "Roll d20 against a target and report the margin.",
      parameters: {
        type: "object",
        properties: { target: { type: "integer" } },
        required: ["target"],
        additionalProperties: false
      },
      body: `const roll = await tools.roll_dice({ expression: "1d20" })\nreturn { margin: roll.data.total - args.target }`
    }),
    call: "return await fn.check({ target: 14 })"
  },
  brief: (value) => `The margin is ${(value as { margin: number }).margin}.`,
  toolCalls: 1,
  lookups: []
}

type Way = "direct" | "script" | "saved"
/** The scripted GM that does `work` one way; a function is saved in the first turn, then called in each. */
const gmFor =
  (work: Work, way: Way, first: boolean): GmStrategy =>
  ({ names, results }) => {
    for (const { failed, text } of results) assert.isNotTrue(failed, text)
    if (way === "direct") return [work.direct(names, results)]
    const saving = way === "saved" && first
    if (saving && results.length === 0)
      return [
        runJs(
          `return await tools.save_function(${JSON.stringify({ ...work.saved!.definition(names), expectedRevision: null })})`
        )
      ]
    const answer = results[saving ? 1 : 0]
    if (!answer) return [runJs(way === "saved" ? work.saved!.call : work.script(names))]
    return [finishStage(work.brief(returned(answer.text)))]
  }

/** The model and its settings: all of a request but its messages, its tools and the chat's own cache key. */
const settingsOf = (turn: AcceptanceTurn) =>
  Object.fromEntries(
    Object.entries(turn.requests[0]!.recorded.body!).filter(
      ([key]) => !["messages", "tools", "prompt_cache_key"].includes(key)
    )
  )

const SUMMED = ["code", "arguments", "requests", "childCalls", "returned", "sent", "wallMs"] as const
type Measured = Readonly<Record<(typeof SUMMED)[number] | "definitions" | "firstRequest", number>>

describe("the same work in Off, Mixed and Only", () => {
  const rows: Array<Record<string, unknown>> = []
  const totals: Array<Record<string, unknown>> = []
  let settings: unknown
  afterAll(() => {
    console.table(rows)
    console.table(totals)
  })

  const cases: ReadonlyArray<readonly [string, Work, number, ReadonlyArray<readonly [JavaScriptMode, Way]>]> = [
    [
      "single lookup",
      lookup,
      1,
      [
        ["off", "direct"],
        ["mixed", "direct"],
        ["mixed", "script"],
        ["only", "script"]
      ]
    ],
    ...(
      [
        ["§2 hit", attack],
        ["§9 check", check]
      ] as const
    ).map(
      ([name, work]) =>
        [
          name,
          work,
          TURNS,
          [
            ["off", "direct"],
            ["mixed", "script"],
            ["mixed", "saved"],
            ["only", "script"],
            ["only", "saved"]
          ]
        ] as const
    )
  ]
  for (const [name, work, turns, ways] of cases)
    for (const [mode, way] of ways)
      slowIt.live(`${name}, ${turns} turn${turns === 1 ? "" : "s"}, ${mode}, ${way}`, () =>
        runStory(
          Effect.gen(function* () {
            const told = yield* acceptanceStory({
              wire,
              records: [harborGuard, guard],
              // A direct GM never sees the structured data, so the server sends it as text to all.
              payloadAsText: true,
              stage: { javaScript: mode },
              gm: gmFor(work, way, true)
            })
            const played = [told.first]
            while (played.length < turns)
              played.push(yield* told.play(played.at(-1)!.slotId, "The guard swings again.", gmFor(work, way, false)))

            const count = yield* Effect.promise(() => prepareTokenizer(wire.encoding))
            const measured: Array<Measured> = []
            for (const [i, turn] of played.entries()) {
              // The same work, whichever way: the same tools ran, and the Writer got the brief alone.
              const saving = way === "saved" && i === 0 ? 1 : 0
              const scripts = yield* told.api.ListStepScripts({ versionId: turn.versionId })
              const childCalls = scripts.reduce((sum, script) => sum + script.counts.total, 0)
              const modelCalls = way === "direct" ? work.toolCalls + 1 : 2 + saving
              assert.deepStrictEqual(turn.lookups, work.lookups)
              assert.strictEqual(turn.calls.length, modelCalls)
              assert.deepStrictEqual(
                turn.requests.map((r) => r.from),
                [...turn.calls.map(() => "gm"), "writer"]
              )
              assert.strictEqual(childCalls, way === "direct" ? 0 : work.toolCalls + saving)
              for (const { status, counts } of scripts) {
                assert.strictEqual(status, "completed")
                assert.strictEqual(counts.completed, counts.total)
              }
              const offered = [
                ...(mode === "only" ? [] : ["roll_dice", told.names.search, told.names.get, "read_result"]),
                ...(mode === "off" ? [] : ["run_js"]),
                "finish_stage"
              ]
              for (const request of turn.requests.slice(0, -1)) assert.sameMembers([...request.tools], offered)
              const writer = turn.requests.at(-1)!
              assert.isEmpty(writer.tools)
              assert.include(writer.recorded.raw, String(turn.calls.at(-1)!.args.brief))
              for (const hidden of [guard.secret, "run_js", "tool_data"]) assert.notInclude(writer.recorded.raw, hidden)
              // Nothing but the offer and the messages differs between the modes.
              assert.deepStrictEqual(settingsOf(turn), (settings ??= settingsOf(turn)))

              const metrics = yield* turnMetrics(wire, turn)
              measured.push({
                definitions: metrics.definitionTokens,
                firstRequest: count(turn.requests[0]!.recorded.raw!),
                code: turn.calls.reduce((sum, { args }) => sum + (args.code ? count(String(args.code)) : 0), 0),
                arguments: metrics.argumentTokens,
                requests: metrics.gmRequests + metrics.writerRequests,
                childCalls,
                returned: metrics.returnedTokens,
                sent: metrics.requestTokens,
                wallMs: metrics.wallMs
              })
            }
            const label = { work: name, mode, way }
            for (const [i, row] of measured.entries())
              rows.push({ ...label, turn: i + 1, ...row, cacheReads: "unknown" })
            totals.push({
              ...label,
              turns,
              ...Object.fromEntries(SUMMED.map((key) => [key, measured.reduce((sum, row) => sum + row[key], 0)]))
            })
          }),
          { javaScriptTools: true }
        )
      )
})
