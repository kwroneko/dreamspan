// What the same work costs in Off, Mixed and Only (spec/JAVASCRIPT.md §10, JS4): a single lookup, the
// §2 attack, and both §2 and §9's `check` over four turns, by direct calls, by a script written out
// each turn and by a function saved in the first. "Batched" sends calls that don't need each other's
// results in one response, "unbatched" each in its own. The real session, runtime, journal and MCP
// client of support/acceptanceStory.ts; the model is scripted and local, so this says what each way
// costs once chosen, never whether a model would choose it. The work done, its result, the requests
// and what the Writer gets are asserted. Tokens and times are only printed, and the scripted provider
// has no cache, so cache reads aren't known.
import type { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import { afterAll, assert, describe } from "@effect/vitest"
import { Effect } from "effect"
import { ANSWERED, REPEATING } from "../src/agent/javascript/notice.ts"
import { prepareTokenizer } from "../src/importer/tokenizer.ts"
import {
  type AcceptanceTurn,
  acceptanceStory,
  assertPlainWriter,
  chapelGuard,
  type CompendiumRecord,
  finishStage,
  type GmStrategy,
  harborGuard,
  runStory,
  textIn,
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
  /** Direct calls, each from the results it needs; then the brief. `batched`: all that can go now, go now. */
  readonly direct: (names: Names, results: Results, batched: boolean) => ReadonlyArray<ModelCall>
  /** GM requests that takes: for each batch of calls, then for the brief. */
  readonly directRequests: { readonly unbatched: number; readonly batched: number }
  /** The whole of it as one script, and as a saved function with the script that calls it. */
  readonly script: (names: Names) => string
  readonly saved?: { readonly definition: (names: Names) => SavedFunction; readonly call: string }
  readonly brief: (value: unknown) => string
  /** The calls to tools a turn must make whichever way, in order. */
  readonly calls: (names: Names) => ReadonlyArray<ModelCall>
  /** Those the compendium gets, by its own names. */
  readonly lookups: ReadonlyArray<ModelCall>
  /** The brief those rolls must lead to, worked out apart from what the model was shown. */
  readonly expected: (rolls: ReadonlyArray<number>) => string
}
interface SavedFunction {
  readonly name: string
  readonly description: string
  readonly parameters: unknown
  readonly body: string
}
const within = (value: number | undefined, low: number, high: number) => {
  assert.isTrue(Number.isInteger(value) && value! >= low && value! <= high, `${value} isn't ${low} to ${high}`)
  return value!
}

const lookup: Work = {
  direct: (names, [found]) => [
    found
      ? finishStage(lookup.brief(payload(found.text).matches[0].summary))
      : { name: names.search, args: { query: "chapel" } }
  ],
  directRequests: { unbatched: 2, batched: 2 },
  script: (names) => `const hits = await tools.${names.search}({ query: "chapel" })
return { summary: hits.data.matches[0].summary }`,
  brief: (value) => (typeof value === "string" ? value : (value as { summary: string }).summary),
  calls: (names) => [{ name: names.search, args: { query: "chapel" } }],
  lookups: [{ name: "compendium_search", args: { query: "chapel" } }],
  expected: () => guard.summary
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
  direct: (names, [search, get, hit, damage], batched) => {
    if (!search) return [{ name: names.search, args: { query: "chapel guard" } }]
    // The roll to hit needs nothing of the record, so it can go with the fetch. The damage needs both.
    const swing = roll("1d20+4", "Guard attack")
    if (!get) {
      const { matches } = payload(search.text) as { readonly matches: ReadonlyArray<CompendiumRecord> }
      const fetch = { name: names.get, args: { id: matches.find((m) => m.room === "chapel")!.id } }
      return batched ? [fetch, swing] : [fetch]
    }
    if (!hit) return [swing]
    if (!damage) return [roll(payload(get.text).damage, "Guard damage")]
    return [finishStage(attack.brief({ damage: total(damage.text) }))]
  },
  directRequests: { unbatched: 5, batched: 4 },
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
  calls: (names) => [
    { name: names.search, args: { query: "chapel guard" } },
    { name: names.get, args: { id: guard.id } },
    roll("1d20+4", "Guard attack"),
    roll(guard.damage, "Guard damage")
  ],
  lookups: [
    { name: "compendium_search", args: { query: "chapel guard" } },
    { name: "compendium_get", args: { id: guard.id } }
  ],
  expected: ([hit, damage]) => {
    within(hit, guard.targetAC, 24)
    return `The guard hits for ${within(damage, 3, 9)}.`
  }
}

/** §9's example: one roll and a subtraction. */
const check: Work = {
  direct: (_, [rolled]) => [rolled ? finishStage(check.brief({ margin: total(rolled.text) - 14 })) : roll("1d20")],
  directRequests: { unbatched: 2, batched: 2 },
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
  calls: () => [roll("1d20")],
  lookups: [],
  expected: ([rolled]) => `The margin is ${within(rolled, 1, 20) - 14}.`
}

/** "direct" alone is work of one call, with nothing to batch. A saved function's first turn saves, then calls. */
type Way = "direct" | "direct, unbatched" | "direct, batched" | "script" | "saved, unbatched" | "saved, batched"
const isBatched = (way: Way) => way.endsWith(", batched")
const isDirect = (way: Way) => way.startsWith("direct")
const isSaved = (way: Way) => way.startsWith("saved")

/** The scripted GM that does `work` one way; a function is saved in the first turn, then called in each. */
const gmFor =
  (work: Work, way: Way, first: boolean): GmStrategy =>
  ({ names, results }) => {
    for (const { failed, text } of results) assert.isNotTrue(failed, text)
    if (isDirect(way)) return work.direct(names, results, isBatched(way))
    const run = runJs(isSaved(way) ? work.saved!.call : work.script(names))
    const saving = isSaved(way) && first
    if (saving && results.length === 0) {
      const definition = JSON.stringify({ ...work.saved!.definition(names), expectedRevision: null })
      const save = runJs(`return await tools.save_function(${definition})`)
      return isBatched(way) ? [save, run] : [save]
    }
    const answer = results[saving ? 1 : 0]
    return answer ? [finishStage(work.brief(returned(answer.text)))] : [run]
  }

/** One call the turn's work made, as the app recorded it: a direct one's step, or a script's from the journal. */
interface Done extends ModelCall {
  readonly result: string
}
const opened = ({ api }: Story, versionId: AcceptanceTurn["versionId"]) =>
  Effect.gen(function* () {
    const scripts = yield* api.ListStepScripts({ versionId })
    return yield* Effect.forEach(scripts, ({ id }) => api.GetStepScript({ versionId, scriptId: id }))
  })
type Story = Effect.Success<ReturnType<typeof acceptanceStory>>
type Opened = Effect.Success<ReturnType<typeof opened>>[number]

/** The tools' calls of a turn, with those of its scripts in their place, `save_function` left out. */
const workDone = ({ api }: Story, turn: AcceptanceTurn, way: Way, scripts: ReadonlyArray<Opened>) =>
  Effect.gen(function* () {
    const steps = (yield* api.GetRolloutSteps({ versionId: turn.versionId })).filter((s) => s.kind === "tool")
    assert.deepStrictEqual(
      steps.map((s) => [s.tool, s.status]),
      turn.calls.map((call) => [call.name, "done"])
    )
    for (const { status, calls } of scripts) {
      assert.strictEqual(status, "completed")
      for (const { step, outcome } of calls) assert.strictEqual(outcome, "completed", step.tool)
    }
    const made = isDirect(way) ? steps.slice(0, -1) : scripts.flatMap(({ calls }) => calls.map(({ step }) => step))
    return made
      .filter((s) => s.tool !== "save_function")
      .map((s): Done => ({ name: s.tool, args: s.args as Done["args"], result: s.result! }))
  })

/** Nothing of how the work was done: no script, function, server's tool or word of the host's about a script. */
const assertNoTrace = (text: string, names: Names, work: Work) => {
  const saved = work.saved?.definition(names)
  for (const trace of [
    ...["run_js", "save_function", "tools.", "fn.", "return await", "tool_data", "What this script did", "Rolled:"],
    ...[ANSWERED, REPEATING, names.search, names.get, "compendium_", guard.id, guard.secret],
    ...(saved ? [saved.description, saved.body] : []),
    // "check" alone is an ordinary word, which only the comparison with Off can tell.
    ...(saved && saved.name.includes("_") ? [saved.name] : [])
  ])
    assert.notInclude(text, trace)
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
  /** By turn: all the Writer's request says outside the GM's handoff, the first time it was played. */
  const writers = new Map<number, string>()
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
            ...(work.directRequests.batched < work.directRequests.unbatched
              ? ([
                  ["off", "direct, unbatched"],
                  ["off", "direct, batched"]
                ] as const)
              : ([["off", "direct"]] as const)),
            ...(["mixed", "only"] as const).flatMap(
              (mode) =>
                [
                  [mode, "script"],
                  [mode, "saved, unbatched"],
                  [mode, "saved, batched"]
                ] as const
            )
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
            const revisions = new Set<string>()
            for (const [i, turn] of played.entries()) {
              // The same work, whichever way: the same calls with the same arguments, and the brief
              // their recorded rolls lead to, whatever the model was shown of them.
              const saving = isSaved(way) && i === 0
              const scripts = yield* opened(told, turn.versionId)
              const done = yield* workDone(told, turn, way, scripts)
              assert.deepStrictEqual(
                done.map(({ name, args }) => ({ name, args })),
                [...work.calls(told.names)]
              )
              assert.deepStrictEqual(turn.lookups, work.lookups)
              const rolls = done.filter((call) => call.name === "roll_dice")
              const brief = work.expected(rolls.map((call) => total(call.result)))
              assert.strictEqual(turn.calls.at(-1)!.args.brief, brief)

              // Done the way the row says.
              const gmRequests = isDirect(way)
                ? work.directRequests[isBatched(way) ? "batched" : "unbatched"]
                : saving && !isBatched(way)
                  ? 3
                  : 2
              assert.deepStrictEqual(
                turn.requests.map((r) => r.from),
                [...Array.from({ length: gmRequests }, () => "gm"), "writer"]
              )
              assert.deepStrictEqual(
                turn.calls.map((call) => call.name),
                [
                  ...(isDirect(way) ? done.map((call) => call.name) : saving ? ["run_js", "run_js"] : ["run_js"]),
                  "finish_stage"
                ]
              )
              const madeBy = scripts.map(({ calls }) => calls.map(({ step }) => step.tool))
              const childNames = done.map((call) => call.name)
              assert.deepStrictEqual(madeBy, isDirect(way) ? [] : [...(saving ? [["save_function"]] : []), childNames])
              const childCalls = madeBy.flat().length
              const uses = scripts.flatMap((script) => script.details!.functions)
              if (isSaved(way)) {
                assert.lengthOf(uses, 1)
                assert.strictEqual(uses[0]!.name, work.saved!.definition(told.names).name)
                assert.strictEqual(uses[0]!.status, "completed")
                assert.lengthOf(uses[0]!.callIds, done.length, "the function made the calls")
                revisions.add(uses[0]!.revisionId)
                assert.strictEqual(revisions.size, 1, "every turn runs the revision saved in the first")
              } else assert.isEmpty(uses)

              const offered = [
                ...(mode === "only" ? [] : ["roll_dice", told.names.search, told.names.get, "read_result"]),
                ...(mode === "off" ? [] : ["run_js"]),
                "finish_stage"
              ]
              for (const request of turn.requests.slice(0, -1)) assert.sameMembers([...request.tools], offered)
              const writer = turn.requests.at(-1)!
              const written = textIn(writer.recorded.body)
              // The app's own summary tells the Writer of a function saved this turn, in one line.
              const change = /^- save_function: .*$/m.exec(written)?.[0]
              if (saving)
                assert.match(
                  change ?? "",
                  new RegExp(
                    `^- save_function: function ${work.saved!.definition(told.names).name} created, revision [\\w-]+$`
                  )
                )
              else assert.isUndefined(change)
              // A script's roll is put on one line there, a direct one keeps its two.
              const rolled = rolls.map(({ result }) => `- ${isDirect(way) ? result : result.replaceAll("\n", " · ")}`)
              const handoff = [
                ...(rolled.length ? [`Dice rolls:\n${rolled.join("\n")}`] : []),
                ...(change ? [`State updated before this stage:\n${change}`] : []),
                rolled.length ? `Brief:\n${brief}` : brief
              ].join("\n\n")
              assertPlainWriter(turn, told.records, handoff)
              assertNoTrace(change ? written.replace(change, "") : written, told.names, work)
              // Outside the handoff it reads as it did in Off, so nothing else of the way shows.
              const { prompt_cache_key: _, ...body } = writer.recorded.body!
              const around = textIn(body).replace(handoff, "").replace(/\d+/g, "#")
              if (!writers.has(i)) writers.set(i, around)
              assert.strictEqual(around, writers.get(i))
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
