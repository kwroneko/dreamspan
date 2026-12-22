// What support/acceptanceStory.ts itself promises the tests built on it: each result is read under
// its own id on every wire, a scripted model that breaks fails the test at once and with its own
// error, a turn can be expected to end incomplete, and a leak to the Writer is caught.
import { assert, describe, it } from "@effect/vitest"
import { Cause, Effect, Exit } from "effect"
import {
  type AcceptanceTurn,
  acceptanceStory,
  assertPlainWriter,
  chapelGuard,
  finishStage,
  type GmStrategy,
  harborGuard,
  runStory
} from "./support/acceptanceStory.ts"
import { acceptanceWires, chatCompletions, pairedResults, type ToolItem } from "./support/acceptanceWires.ts"
import { eventually } from "./support/generation.ts"

type Json = Record<string, unknown>
const records = [harborGuard, chapelGuard(5)]
const brief = "The bell is quiet."
const handOff: GmStrategy = () => [finishStage(brief)]
const story = (options: Partial<Parameters<typeof acceptanceStory>[0]> = {}) =>
  acceptanceStory({ wire: chatCompletions, records, payloadAsText: true, gm: handOff, ...options })

/** The object that holds a tool result's id on each wire, and the field it is in. */
const resultId: Record<string, (node: Json) => readonly [Json, string] | undefined> = {
  "OpenAI-compatible": (node) => (node.role === "tool" ? [node, "tool_call_id"] : undefined),
  Responses: (node) => (node.type === "function_call_output" ? [node, "call_id"] : undefined),
  Anthropic: (node) => (node.type === "tool_result" ? [node, "tool_use_id"] : undefined),
  Gemini: (node) => (node.functionResponse ? [node.functionResponse as Json, "id"] : undefined)
}
/** A copy of a request the app sent, with its tool results in order put through `change`. */
const withResults = (wire: string, body: Json, change: (results: ReadonlyArray<Json>) => ReadonlyArray<Json>) => {
  const copy = structuredClone(body)
  const visit = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return
    if (Array.isArray(value)) {
      const results = value.filter((node: Json) => resultId[wire]!(node))
      // Every wire keeps the results of one model turn together in one list.
      if (results.length) value.splice(value.indexOf(results[0]), results.length, ...change(results))
    }
    Object.values(value).forEach(visit)
  }
  visit(copy)
  return copy
}
const renamed = (wire: string, node: Json, id: string | undefined) => {
  const copy = structuredClone(node)
  const [holder, field] = resultId[wire]!(copy)!
  holder[field] = id
  return copy
}

describe("the acceptance story's scripted model", () => {
  for (const wire of acceptanceWires)
    it.live(`parallel results and an error are read by id on ${wire.label}`, () =>
      runStory(
        Effect.gen(function* () {
          const seen: Array<{ id: string; name: string; text: string; failed?: boolean }> = []
          const parallel: GmStrategy = ({ names, results }) => {
            if (!results.length)
              return [
                { name: names.get, args: { id: "npc-harbor-guard" } },
                { name: names.get, args: { id: "npc-nobody" } },
                { name: "roll_dice", args: { expression: "1d20+4", reason: "Guard attack" } },
                { name: names.get, args: { id: "npc-chapel-guard" } }
              ]
            seen.push(...results.map(({ call, ...result }) => ({ ...result, name: call.name })))
            return [finishStage(brief)]
          }
          const told = yield* story({ wire, gm: parallel })
          const { names } = told
          const [harbor, nobody, roll, chapel] = seen
          assert.deepStrictEqual(
            seen.map(({ id, name }) => [id, name]),
            [
              ["call_1", names.get],
              ["call_2", names.get],
              ["call_3", "roll_dice"],
              ["call_4", names.get]
            ]
          )
          assert.include(harbor!.text, harborGuard.secret)
          assert.include(nobody!.text, "No such record.")
          assert.match(roll!.text, /^Guard attack: 1d20\+4 = \d+/)
          assert.include(chapel!.text, chapelGuard(5).secret)
          // Chat Completions and Responses have no mark for an error.
          const marks = wire.label === "Anthropic" || wire.label === "Gemini"
          assert.deepStrictEqual(
            seen.map((result) => result.failed),
            marks ? [false, true, false, false] : [undefined, undefined, undefined, undefined]
          )

          // The request the app really sent, then broken in every way a wrong id can break it.
          const body = told.first.requests.findLast((r) => r.from === "gm")!.recorded.body!
          const sent = pairedResults(wire, body)
          const change = (edit: (results: ReadonlyArray<Json>) => ReadonlyArray<Json>) => () =>
            pairedResults(wire, withResults(wire.label, body, edit))
          const rename = (id: string | undefined) => (results: ReadonlyArray<Json>) => [
            ...results.slice(0, -1),
            renamed(wire.label, results.at(-1)!, id)
          ]
          assert.deepStrictEqual(change((results) => results)(), sent)
          assert.deepStrictEqual(change((results) => results.toReversed())(), sent, "order doesn't matter, ids do")
          assert.throws(change(rename("call_9")), "the result call_9 answers no call before it")
          assert.throws(change(rename("call_1")), "the call call_1 has two results")
          assert.throws(change(rename(undefined)), "a tool result has no id")
          assert.throws(
            change((results) => results.slice(1)),
            "the call call_1 has no result"
          )
          const reading = (edit: (item: ToolItem) => ReadonlyArray<ToolItem>) => () =>
            pairedResults({ ...wire, items: (b) => wire.items(b).flatMap(edit) }, body)
          assert.throws(
            reading((item) => (item.kind === "call" ? [item, item] : [item])),
            "two tool calls have the id call_1"
          )
          assert.throws(
            reading((item) => (item.kind === "result" ? [{ ...item, name: "another_tool" }] : [item])),
            "the result call_1 is from another_tool"
          )
          assert.throws(
            reading((item) => (item.kind === "result" ? [{ ...item, text: "No result provided" }] : [item])),
            "the call call_1 has no result"
          )
        })
      )
    )

  it.live("an earlier turn's results in a request are checked, and aren't this turn's", () =>
    runStory(
      Effect.gen(function* () {
        const look: GmStrategy = ({ names, results }) =>
          results.length ? [finishStage(brief)] : [{ name: names.search, args: { query: "chapel" } }]
        // The app sends a stage none of its earlier turns, so the wire puts them back.
        let earlier: ReadonlyArray<ToolItem> = []
        const wire = {
          ...chatCompletions,
          items: (body: Json) => [...earlier, ...chatCompletions.items(body)]
        }
        const told = yield* story({ wire, gm: look })
        const last = told.first.requests.findLast((r) => r.from === "gm")!
        earlier = chatCompletions.items(last.recorded.body!)
        assert.lengthOf(earlier, 2)
        const shown: Array<ReadonlyArray<string>> = []
        const second = yield* told.play(told.first.slotId, "And now?", (view) => {
          shown.push(view.results.map((r) => r.id))
          return look(view)
        })
        assert.deepStrictEqual(shown, [[], [second.calls[0]!.id]])

        earlier = earlier.map((item) => ({ ...item, id: "call_of_nobody" }))
        const exit = yield* Effect.exit(told.play(second.slotId, "And now?"))
        assert.include(failure(exit), "never made the call call_of_nobody")
      })
    )
  )

  const failure = (exit: Exit.Exit<unknown, unknown>) =>
    Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "it succeeded"
  const broken: ReadonlyArray<{
    readonly name: string
    readonly options: Partial<Parameters<typeof acceptanceStory>[0]>
    readonly error: string
  }> = [
    {
      name: "a strategy that throws",
      options: {
        gm: () => {
          throw new Error("the GM lost the plot")
        }
      },
      error: "the GM lost the plot"
    },
    {
      name: "a strategy that rejects",
      options: { gm: () => Promise.reject(new Error("the GM left")) },
      error: "the GM left"
    },
    {
      name: "a result under another call's id",
      options: {
        gm: ({ names, results }) =>
          results.length ? [finishStage(brief)] : [{ name: names.search, args: { query: "chapel" } }],
        wire: {
          ...chatCompletions,
          items: (body) =>
            chatCompletions.items(body).map((item) => (item.kind === "result" ? { ...item, id: "WRONG" } : item))
        }
      },
      error: "the result WRONG answers no call before it"
    }
  ]
  for (const { name, options, error } of broken)
    it.live(`${name} fails the first turn with its own error`, () =>
      runStory(
        Effect.gen(function* () {
          assert.include(failure(yield* Effect.exit(story(options))), error)
        })
      )
    )

  it.live("a strategy that breaks on a later turn is asked once, and the app doesn't try again", () =>
    runStory(
      Effect.gen(function* () {
        const told = yield* story()
        const before = told.provider.requests().length
        let asked = 0
        const exit = yield* Effect.exit(
          told.play(told.first.slotId, "And now?", () => {
            asked += 1
            throw new Error("the GM lost the plot")
          })
        )
        assert.include(failure(exit), "the GM lost the plot")
        // The app's own end of the turn comes after the test's.
        yield* eventually(() => told.events.some((e) => e._tag === "Version" && e.version.status === "failed"))
        assert.strictEqual(told.provider.requests().length, before + 1)
        assert.strictEqual(asked, 1)
      })
    )
  )

  it.live("a turn can be expected to end stopped, and the story goes on", () =>
    runStory(
      Effect.gen(function* () {
        const told = yield* story()
        const turn = yield* told.play(
          told.first.slotId,
          "Wait.",
          async ({ api, names, results }) => {
            if (!results.length) return [{ name: names.search, args: { query: "chapel" } }]
            const reply = told.events.findLast((e) => e._tag === "Steps")!
            await Effect.runPromise(api.StopGeneration({ versionId: reply.versionId }))
            return [finishStage("Too late.")]
          },
          "stopped"
        )
        assert.strictEqual(turn.version.status, "stopped")
        assert.deepStrictEqual(
          turn.requests.map((r) => r.from),
          ["gm", "gm"]
        )
        assert.lengthOf(turn.calls, 1, "the app never got the second call")
        const next = yield* told.play(turn.slotId, "Go on.")
        assertPlainWriter(next, told.records, brief)
      })
    )
  )

  it.live("a turn that ends otherwise than expected fails", () =>
    runStory(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(story({ ends: "stopped" }))
        assert.include(failure(exit), "expected 'complete' to")
      })
    )
  )

  it.live("anything of a record beside the brief is a leak to the Writer", () =>
    runStory(
      Effect.gen(function* () {
        const { first } = yield* story()
        const writer = first.requests.at(-1)!
        /** The turn, with `text` added to what the Writer was sent. */
        const leaking = (text: string): Pick<AcceptanceTurn, "requests"> => {
          const body = structuredClone(writer.recorded.body!)
          ;(body.messages as Array<Json>).push({ role: "user", content: text })
          return { requests: [{ ...writer, recorded: { ...writer.recorded, body } }] }
        }
        assertPlainWriter(first, records, brief)
        assertPlainWriter(leaking("The tide turns."), records, brief)
        const { id, name, room, summary, damage, secret } = harborGuard
        for (const value of [id, name, room, summary, damage, secret, secret.toUpperCase()])
          assert.throws(() => assertPlainWriter(leaking(`So: ${value}`), records, brief), "reached the Writer")
        for (const key of ["targetAC", "matches", "compendium_get"])
          assert.throws(() => assertPlainWriter(leaking(key), records, brief))
        const again = `<stage_handoff from="Game Master">\n${brief}\n</stage_handoff>`
        assert.throws(() => assertPlainWriter(leaking(again), records, brief), "once, word for word")
        assert.throws(() => assertPlainWriter(first, records, "Another brief."), "once, word for word")
      })
    )
  )
})
