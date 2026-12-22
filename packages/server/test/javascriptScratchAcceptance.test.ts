// The scratch experiment of spec/JAVASCRIPT.md §§8 and 11 on a real server: a GM searches 200
// compendium records in one script, is shown three titles, and needs the chosen record in the next.
// The same two calls with and without `scratch`, beside direct calls, and when kept data goes or
// stays. The model is scripted, so this measures data flow, never whether a model would use scratch.
// That no other run, stage, subagent or account sees what is kept: javascriptScratch.test.ts ("keeps
// each store to itself") and javascriptScratchActors.test.ts ("for that owner alone").
import { afterAll, assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  type AcceptanceTurn,
  acceptanceStory,
  assertPlainWriter,
  chapelGuard,
  type CompendiumRecord,
  finishStage,
  type GmStrategy,
  runStory,
  turnMetrics
} from "./support/acceptanceStory.ts"
import { type AcceptanceWire, acceptanceWires, chatCompletions } from "./support/acceptanceWires.ts"
import { eventually } from "./support/generation.ts"
import { unquoteToolData } from "./support/toolData.ts"

/** The records of the Off baseline (javascriptAcceptance.test.ts): three of them hum. */
const relics = Array.from({ length: 200 }, (_, i): CompendiumRecord => ({
  ...chapelGuard(10),
  id: `relic-${i}`,
  name: `Relic ${i}`,
  room: "vault",
  summary: i % 80 === 30 ? "It hums when the tide turns." : "Dust, and a faded tag.",
  secret: `Relic secret ${i}.`
}))
const CANDIDATES = ["Relic 30", "Relic 110", "Relic 190"]
const CHOSEN = { name: "Relic 190", room: "vault", summary: "It hums when the tide turns." }
const BRIEF = `${CHOSEN.name} is loudest: ${CHOSEN.summary}`
/** What the search gives a script of all 200, and so what `scratch` keeps. */
const ROWS = JSON.stringify(relics.map(({ id, name, room, summary }) => ({ id, name, room, summary })))

type Names = Parameters<GmStrategy>[0]["names"]
const script = (code: string) => ({ name: "run_js", args: { code } })
const search = (names: Names) => `(await tools[${JSON.stringify(names.search)}]({ query: "relic" })).data.matches`
/** The first call: every record in the script, three titles for the model. */
const shortlist = (names: Names, keep: boolean) =>
  script(
    `const rows = ${search(names)}\n` +
      (keep ? `scratch.set("relics", rows)\n` : "") +
      `return rows.filter(r => r.summary.includes("hums")).map(r => r.name)`
  )
/** The second: the details of the one the model picked, from `rows`. */
const details = (rows: string, picked: string) =>
  script(
    `const rows = ${rows}\n` +
      `const { name, room, summary } = rows.find(r => r.name === ${JSON.stringify(picked)})\n` +
      `return { name, room, summary }`
  )
const KEPT = `scratch.get("relics")`
/** Two scripts with the model's choice between them; without scratch the second searches again. */
const twoScripts =
  (keep: boolean): GmStrategy =>
  ({ names, results }) => {
    const [first, second] = results.map((r) => r.text)
    if (first === undefined) return [shortlist(names, keep)]
    if (second === undefined) return [details(keep ? KEPT : search(names), JSON.parse(first).at(-1))]
    const found = JSON.parse(second)
    return [finishStage(`${found.name} is loudest: ${found.summary}`)]
  }
/** The same choice by direct calls: the model reads every page of the search. */
const directly: GmStrategy = ({ names, results }) => {
  if (!results.length) return [{ name: names.search, args: { query: "relic" } }]
  const text = results.map((r) => r.text).join("")
  if (!text.endsWith("]}")) return [{ name: "read_result", args: { call: results[0]!.id, offset: text.length } }]
  const { matches } = JSON.parse(text.slice(text.indexOf("\n") + 1))
  const found = matches.findLast((m: CompendiumRecord) => m.summary.includes("hums"))
  return [finishStage(`${found.name} is loudest: ${found.summary}`)]
}

type Mode = "off" | "mixed" | "only"
const story = (gm: GmStrategy, mode: Mode = "only", wire: AcceptanceWire = chatCompletions) =>
  acceptanceStory({ wire, records: relics, payloadAsText: true, stage: { javaScript: mode }, gm })
type Story = Effect.Success<ReturnType<typeof story>>
const scripted = <A, E>(test: Parameters<typeof runStory<A, E>>[0]) => runStory(test, { javaScriptTools: true })

const searched = { name: "compendium_search", args: { query: "relic" } }
/** Every record named anywhere in what the provider was sent, the scripts' own code included. */
const named = (turn: AcceptanceTurn) => [
  ...new Set(turn.requests.flatMap((r) => r.recorded.raw!.match(/relic[ -]\d+/gi) ?? []))
]
/** The turn's scripts in order, opened as Steps opens them. */
const opened = ({ api }: Story, { versionId }: AcceptanceTurn) =>
  Effect.gen(function* () {
    const scripts = yield* api.ListStepScripts({ versionId })
    return yield* Effect.forEach(scripts, ({ id }) => api.GetStepScript({ versionId, scriptId: id }))
  })
type Opened = Effect.Success<ReturnType<typeof opened>>[number]
const callsOf = (each: Opened) => each.calls.map((c) => [c.step.tool, c.outcome])
const resetsOf = (each: Opened) => each.details!.scratchResets.map(({ reason, keys }) => ({ reason, keys }))
const returned = (each: Opened) => JSON.parse(unquoteToolData(each.result!.text))
/** As the store counts: the key and the value. */
const bytes = Buffer.byteLength(`relics${ROWS}`)
const added = { key: "relics", action: "added", bytes } as const
const read = { key: "relics", bytes }

/** Plays the two calls once and checks all that must hold with scratch and without. */
const played = (keep: boolean, mode: "mixed" | "only", wire: AcceptanceWire) =>
  scripted(
    Effect.gen(function* () {
      const told = yield* story(twoScripts(keep), mode, wire)
      const { first: turn, api, names } = told
      assert.deepStrictEqual(
        turn.requests.map((r) => r.from),
        ["gm", "gm", "gm", "writer"]
      )
      assert.deepStrictEqual(
        turn.calls.map((c) => c.name),
        ["run_js", "run_js", "finish_stage"]
      )
      for (const { tools } of turn.requests.slice(0, -1))
        if (mode === "only") assert.deepStrictEqual(tools, ["run_js", "finish_stage"])
        else assert.includeMembers([...tools], ["run_js", "finish_stage", names.search, names.get])

      // Three titles and the chosen record reach the model, and nothing of the other 197.
      assert.sameMembers(named(turn), CANDIDATES)
      for (const { recorded } of turn.requests) assert.notInclude(recorded.raw!, "faded tag")
      assertPlainWriter(turn, told.records, BRIEF)

      const steps = (yield* api.GetRolloutSteps({ versionId: turn.versionId })).filter((s) => s.kind === "tool")
      assert.deepStrictEqual(
        steps.map((s) => [s.tool, s.status]),
        turn.calls.map((c) => [c.name, "done"])
      )
      const { javaScript } = yield* api.GetRunContext({ versionId: turn.versionId, stageId: "gm" })
      assert.deepInclude(javaScript, { mode, source: "stage" })
      assert.includeMembers(
        javaScript!.callable!.tools.map((t) => t.name),
        [names.search, names.get]
      )
      const scripts = yield* opened(told, turn)
      assert.deepStrictEqual(
        scripts.map((s) => [s.status, s.stageId]),
        [
          ["completed", "gm"],
          ["completed", "gm"]
        ]
      )
      assert.deepStrictEqual(scripts.map(returned), [CANDIDATES, CHOSEN])
      const definitions = turn.requests.filter((r) => r.from === "gm").map((r) => wire.definitions(r.recorded.body!))
      return { turn, names, scripts, definitions, metrics: yield* turnMetrics(wire, turn) }
    })
  )

const costs: Array<Record<string, unknown>> = []
afterAll(() => console.table(costs))

describe("the chosen one of 200 records, in two scripts", () => {
  const cases = [
    { mode: "only", wire: chatCompletions },
    { mode: "mixed", wire: chatCompletions },
    ...acceptanceWires.filter((w) => w !== chatCompletions).map((wire) => ({ mode: "only", wire }) as const)
  ] as const
  for (const { mode, wire } of cases)
    it.live(`takes one search with scratch and two without, in ${mode} on ${wire.label}`, () =>
      Effect.gen(function* () {
        const kept = yield* played(true, mode, wire)
        const again = yield* played(false, mode, wire)
        for (const [scratch, { metrics }] of [
          ["yes", kept],
          ["no", again]
        ] as const)
          costs.push({ mode, scratch, wire: wire.label, ...metrics })

        assert.deepStrictEqual(kept.turn.lookups, [searched])
        assert.deepStrictEqual(again.turn.lookups, [searched, searched])
        const lookup = [kept.names.search, "completed"]
        assert.deepStrictEqual(kept.scripts.map(callsOf), [[lookup], []])
        assert.deepStrictEqual(again.scripts.map(callsOf), [[lookup], [lookup]])

        // Both were sent the same definitions, word for word, with every request: only the scripts differ.
        assert.include(JSON.stringify(kept.definitions[0]), "scratch.set")
        assert.deepStrictEqual(kept.definitions, again.definitions)
        for (const sent of kept.definitions) assert.deepStrictEqual(sent, kept.definitions[0])

        // One key, whole, written once and read once. It goes when the stage ends.
        const [wrote, used] = kept.scripts.map((s) => s.details!.scratch)
        assert.deepInclude(wrote, { outcome: "committed", read: [], missing: [], changes: [added] })
        assert.deepInclude(used, { outcome: "none", read: [read], missing: [], changes: [] })
        assert.deepStrictEqual(kept.scripts.map(resetsOf), [[], [{ reason: "ended", keys: 1 }]])
        for (const { details: own } of again.scripts)
          assert.deepInclude(own!.scratch, { outcome: "none", read: [], missing: [], changes: [] })
        assert.deepStrictEqual(again.scripts.map(resetsOf), [[], []])
      })
    )

  it.live("puts all 200 in the prompt with direct calls", () =>
    scripted(
      Effect.gen(function* () {
        const { first: turn, records } = yield* story(directly, "off")
        assert.deepStrictEqual(turn.lookups, [searched])
        assert.lengthOf(
          named(turn).filter((name) => name.startsWith("Relic")),
          200
        )
        assertPlainWriter(turn, records, BRIEF)
        costs.push({
          mode: "off",
          scratch: "-",
          wire: chatCompletions.label,
          ...(yield* turnMetrics(chatCompletions, turn))
        })
      })
    )
  )
})

describe("records kept in scratch", () => {
  it.live("can be looked at while the stage runs, and are gone in the next turn, which is told so", () =>
    scripted(
      Effect.gen(function* () {
        const told = yield* story(twoScripts(true))
        const next = yield* told.play(told.first.slotId, "Which one is loudest now?", ({ names, results }) => {
          if (results.length === 0) return [script(`return scratch.get("relics") === undefined`)]
          if (results.length === 1) return [shortlist(names, true)]
          return Effect.runPromise(
            Effect.gen(function* () {
              const live = () => told.events.findLast((e) => e._tag === "Steps" && e.versionId !== told.first.versionId)
              yield* eventually(() => live() !== undefined)
              const { versionId } = live() as { versionId: typeof told.first.versionId }
              const scripts = yield* told.api.ListStepScripts({ versionId })
              assert.deepStrictEqual(
                scripts.map((s) => s.scratchLive),
                [true, true]
              )
              const seen = yield* told.api.GetStepScratch({ versionId, scriptId: scripts[1]!.id, key: "relics" })
              assert.deepStrictEqual(seen!.entries, [read])
              assert.isTrue(seen!.value!.truncated)
              assert.isTrue(ROWS.startsWith(seen!.value!.text))
              return [finishStage("Still Relic 190.")]
            })
          )
        })
        assert.deepStrictEqual(next.lookups, [searched])
        assert.include(next.requests[1]!.recorded.raw!, 'Not in scratch when this script asked: \\"relics\\".')
        const scripts = yield* opened(told, next)
        assert.deepInclude(scripts[0]!.details!.scratch, { outcome: "none", read: [], missing: ["relics"] })
        assert.deepInclude(scripts[1]!.details!.scratch, { outcome: "committed", changes: [added] })
        assert.deepStrictEqual(scripts.map(resetsOf), [[], [{ reason: "ended", keys: 1 }]])
        for (const { id } of scripts)
          assert.isNull(yield* told.api.GetStepScratch({ versionId: next.versionId, scriptId: id }))
        assertPlainWriter(next, told.records, "Still Relic 190.")
      })
    )
  )

  it.live("outlast a script that replaces them and then fails, without another search", () =>
    scripted(
      Effect.gen(function* () {
        const told = yield* story(({ names, results }) => {
          const [first, , third] = results.map((r) => r.text)
          if (first === undefined) return [shortlist(names, true)]
          if (results.length === 1)
            return [
              script(
                `scratch.set("relics", [])\nscratch.set("extra", 1)\n` +
                  `return await tools[${JSON.stringify(names.get)}]({ id: "relic-none" })`
              )
            ]
          if (third === undefined) return [details(KEPT, JSON.parse(first).at(-1))]
          assert.deepStrictEqual(JSON.parse(third), CHOSEN)
          return [finishStage(BRIEF)]
        })
        const { first: turn } = told
        assert.deepStrictEqual(turn.lookups, [searched, { name: "compendium_get", args: { id: "relic-none" } }])
        assert.include(
          turn.requests[2]!.recorded.raw!,
          "This script's changes to scratch weren't kept, because it failed."
        )
        const scripts = yield* opened(told, turn)
        assert.deepStrictEqual(
          scripts.map((s) => [s.status, s.details!.scratch!.outcome]),
          [
            ["completed", "committed"],
            ["failed", "discarded"],
            ["completed", "none"]
          ]
        )
        assert.deepInclude(scripts[1]!.details!.scratch, { discarded: "failed" })
        assert.deepStrictEqual(scripts[2]!.details!.scratch!.read, [read])
        assert.deepStrictEqual(scripts.map(resetsOf), [[], [], [{ reason: "ended", keys: 1 }]])
        assertPlainWriter(turn, told.records, BRIEF)
      })
    )
  )

  it.live("go when their server is deleted between two scripts, and the model is told", () =>
    scripted(
      Effect.gen(function* () {
        const told = yield* story(async ({ api, connection, names, results }) => {
          if (results.length === 0) return [shortlist(names, true)]
          if (results.length > 1) return [finishStage("The relics are lost.")]
          await Effect.runPromise(api.DeleteMcpConnection({ connectionId: connection.id }))
          return [script(`return { kept: scratch.keys() }`)]
        })
        const { first: turn } = told
        assert.deepStrictEqual(turn.lookups, [searched])
        const last = turn.requests[2]!.recorded.raw!
        assert.include(last, "scratch was cleared because what this agent may use was reduced.")
        const scripts = yield* opened(told, turn)
        assert.deepStrictEqual(returned(scripts[1]!), { kept: [] })
        assert.deepStrictEqual(scripts.map(resetsOf), [[{ reason: "permissions", keys: 1 }], []])
        assert.deepInclude(scripts[1]!.details!.scratch, { reset: { reason: "permissions", keys: 1 } })
        assertPlainWriter(turn, told.records, "The relics are lost.")
      })
    )
  )
})
