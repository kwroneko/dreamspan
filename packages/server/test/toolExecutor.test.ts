// The one executor behind the model's calls and a running tool's own (spec/JAVASCRIPT.md §6),
// against synthetic tools and storage: resolution, checks, order, permission, receipts, results
// and stops. nestedCalls.test.ts runs it inside real agent loops.
import { assert, describe, it } from "@effect/vitest"
import { Type } from "@earendil-works/pi-ai"
import { Effect, Exit, Semaphore } from "effect"
import type { PermitInput, PermitResult } from "../src/agent/approvals.ts"
import { BAD_ARGS, missingTool } from "../src/agent/dispatcher.ts"
import { issueOrder } from "../src/agent/parallelReads.ts"
import { toolData } from "../src/agent/toolData.ts"
import {
  callState,
  makeToolExecutor,
  type NestedCall,
  type NestedCalls,
  type NestedResult,
  type ToolExecutorDeps
} from "../src/agent/toolExecutor.ts"
import {
  frozenTool,
  nestedCaller,
  parallelRead,
  type RolloutTool,
  type ToolContext,
  type ToolOutput
} from "../src/agent/tools.ts"

type Execute = (context: ToolContext, args: { readonly n?: number }) => Effect.Effect<ToolOutput>
const tool = (id: string, execute: Execute, extra: Partial<RolloutTool<never>> = {}): RolloutTool<never> =>
  ({
    id,
    label: id,
    description: id,
    effect: "read",
    parameters: Type.Object({ n: Type.Optional(Type.Integer()) }, { additionalProperties: false }),
    execute,
    ...extra
  }) as RolloutTool<never>
const says =
  (text: string): Execute =>
  () =>
    Effect.succeed({ text })
const read = (id: string, execute: Execute) => tool(id, execute, { [parallelRead]: true })

/** Runs `body` as the work of one call ("outer") of a tool that makes calls. */
const nesting = <A>(
  tools: ReadonlyArray<RolloutTool<never>>,
  body: (
    nested: NestedCalls,
    call: (id: string, tool: string, input?: Partial<NestedCall>) => Effect.Effect<NestedResult>
  ) => Effect.Effect<A>,
  deps: Partial<ToolExecutorDeps> & { readonly receipts?: Map<string, { text: string; isError: boolean }> } = {}
) =>
  Effect.gen(function* () {
    const log: Array<string> = []
    const receipts = deps.receipts ?? new Map<string, { text: string; isError: boolean }>()
    const irreversible: Array<string | undefined> = []
    const cache = new Map<string, unknown>()
    const claimed = new Set(["outer"])
    let out: A | undefined
    const outer = tool(
      "outer_tool",
      (context) =>
        body(context.nested!, (id, name, input) =>
          context.nested!.call({
            id,
            tool: name,
            record: () => Effect.sync(() => (log.push(`record ${id}`), true)),
            settled: (r) => Effect.sync(() => void log.push(`${r.outcome} ${id}`)),
            ...input
          })
        ).pipe(
          Effect.map((value) => {
            out = value
            return { text: "" }
          })
        ),
      { [nestedCaller]: true }
    )
    const all = [outer, ...tools]
    const executor = makeToolExecutor({
      userId: "user" as never,
      rolloutId: "rollout",
      reader: {
        RolloutToolReceipt: ({ toolCallId }: { toolCallId: string }) =>
          Effect.succeed(receipts.get(toolCallId) ?? null),
        McpCallsFor: () => Effect.succeed([])
      } as never,
      writer: {
        RecordRolloutEffects: (row: { toolCallId: string; result: string; isError: boolean }) =>
          Effect.sync(() => {
            receipts.set(row.toolCallId, { text: row.result, isError: row.isError })
            return row.result
          })
      } as never,
      tools: all,
      offered: all.map(frozenTool),
      admits: () => true,
      quotesAll: true,
      allowsOutside: true,
      scoped: (id) => `stage:${id}`,
      context: (toolCallId, parentCallId) =>
        ({
          toolCallId,
          ...(parentCallId ? { parentCallId } : {}),
          formatResult: (text: string, frame?: string) => {
            const formatted = toolData(text, frame)
            cache.set(`tool-data:${toolCallId}`, formatted)
            return formatted
          }
        }) as unknown as ToolContext,
      cache,
      onWaiting: () => {},
      claim: (id) => (claimed.has(id) ? false : (claimed.add(id), true)),
      over: () => undefined,
      irreversible: (parent) => void irreversible.push(parent),
      ...deps
    })
    const run = executor.attempt({ tool: outer, id: "outer", args: {}, dangling: false, state: callState() })
    const exit = yield* Effect.exit(run)
    return { out: out as A, exit, log, receipts, irreversible, cache }
  })

describe("nested calls", () => {
  it.effect("reach only the run's own offered tools, under its strict definitions", () =>
    Effect.gen(function* () {
      const ran: Array<string> = []
      const spy =
        (id: string): Execute =>
        () =>
          Effect.sync(() => (ran.push(id), { text: id }))
      const listed = tool("listed", spy("listed"))
      const hidden = tool("hidden", spy("hidden"))
      const checked = tool("checked", spy("checked"), { validateArguments: () => "Not today." })
      const controls = ["send_message", "no_reply", "finish_stage", "ask_user", "call_tool"].map((id) =>
        tool(id, spy(id))
      )
      const all = [listed, hidden, checked, ...controls]
      const { out, log } = yield* nesting(
        all,
        (nested, call) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(
              nested.tools.map((t) => t.name),
              ["listed", "checked"]
            )
            for (const [i, id] of ["hidden", "never_there", "outer_tool", ...controls.map((c) => c.id)].entries()) {
              const refused = yield* call(`u${i}`, id)
              assert.deepStrictEqual(
                [refused.outcome, refused.reason, refused.fatal, refused.output.text],
                ["refused", "unavailable", false, missingTool(id)]
              )
            }
            const loop: Record<string, unknown> = {}
            loop["self"] = loop
            const bad: ReadonlyArray<unknown> = [{ n: "1" }, { m: 1 }, { n: NaN }, "text", [1], loop, { n: () => 1 }]
            for (const [i, args] of bad.entries()) {
              const refused = yield* call(`b${i}`, "listed", { args })
              assert.deepStrictEqual([refused.reason, refused.output.text], ["invalid", BAD_ARGS], String(i))
            }
            assert.strictEqual((yield* call("c", "checked")).output.text, "Not today.")
            assert.strictEqual((yield* call("outer", "listed")).reason, "reused")
            assert.strictEqual((yield* call("ok", "listed", { args: { n: 1 } })).outcome, "completed")
            assert.strictEqual((yield* call("ok", "listed")).reason, "reused")
            const unsaved = yield* call("x", "listed", { record: () => Effect.succeed(false) })
            assert.deepStrictEqual([unsaved.reason, unsaved.fatal], ["unsaved", false])
            return yield* call("none", "listed")
          }),
        { offered: [listed, checked, ...controls].map(frozenTool) }
      )
      assert.strictEqual(out.outcome, "completed")
      assert.deepStrictEqual(ran, ["listed", "listed"])
      assert.deepStrictEqual(log, ["record ok", "completed ok", "record none", "completed none"])
    })
  )

  it.live("run in the order they were made; only neighbouring independent reads overlap, four at most", () =>
    Effect.gen(function* () {
      let reading = 0
      let most = 0
      const order: Array<string> = []
      const look = read("look", (context) =>
        Effect.gen(function* () {
          order.push(context.toolCallId)
          most = Math.max(most, ++reading)
          yield* Effect.sleep(5)
          reading--
          return { text: "" }
        })
      )
      const change = tool(
        "change",
        (context) =>
          Effect.gen(function* () {
            order.push(context.toolCallId)
            assert.strictEqual(reading, 0)
            reading = 100
            yield* Effect.sleep(5)
            reading = 0
            return { text: "" }
          }),
        { effect: "chat_state" }
      )
      const lock = Semaphore.makeUnsafe(1)
      const ids = ["a", "b", "c", "d", "e", "W1", "f", "g", "W2", "W3", "h"]
      yield* nesting(
        [look, change],
        (_nested, call) =>
          Effect.all(
            ids.map((id) => call(id, id.startsWith("W") ? "change" : "look")),
            { concurrency: "unbounded" }
          ),
        { chatStateMutex: lock }
      )
      assert.deepStrictEqual(order, ids)
      // The writes report 100 while they run: no read ever joined one.
      assert.strictEqual(most, 4)
      assert.strictEqual(yield* lock.withPermits(1)(Effect.succeed("free")), "free")
    })
  )

  it("a turn given up in the queue still holds back the ones behind it", async () => {
    const order = issueOrder()
    const [a, b, c] = [order(false), order(false), order(true)]
    let started = false
    void c.ready.then(() => (started = true))
    b.end()
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.isFalse(started)
    a.end()
    await c.ready
  })

  it.effect("ask for permission each time, and end the caller when the user declines or withdraws access", () =>
    Effect.gen(function* () {
      const asked: Array<unknown> = []
      let next: PermitResult = { run: true }
      const permit = (input: PermitInput) =>
        Effect.sync((): PermitResult => {
          const invalid = input.validate?.()
          asked.push([input.context.toolCallId, input.context.parentCallId, input.args, input.dangling])
          return invalid ? { run: false, text: invalid } : next
        })
      const edit = tool("edit", says("Edited."), { effect: "library" })
      for (const reason of ["declined", "revoked"] as const) {
        next = { run: true }
        asked.length = 0
        const { log, irreversible } = yield* nesting(
          [edit],
          (_nested, call) =>
            Effect.gen(function* () {
              assert.strictEqual((yield* call("a", "edit", { args: { n: 1 } })).outcome, "completed")
              // Off now, as if it were never there: the caller may go on without it.
              next = { run: false, text: missingTool("edit") }
              const off = yield* call("b", "edit")
              assert.deepStrictEqual([off.outcome, off.reason, off.fatal], ["refused", "unavailable", false])
              next = { run: false, text: "No.", reason }
              const no = yield* call("c", "edit")
              assert.deepStrictEqual(
                [no.outcome, no.reason, no.fatal, no.output.text],
                ["refused", reason, true, "No."]
              )
              next = { run: true }
              const after = yield* call("d", "edit")
              assert.deepStrictEqual([after.outcome, after.reason, after.fatal], ["refused", "ended", true])
            }),
          { permit }
        )
        assert.deepStrictEqual(asked, [
          ["outer", undefined, {}, false],
          ["a", "outer", { n: 1 }, false],
          ["b", "outer", {}, false],
          ["c", "outer", {}, false]
        ])
        assert.notInclude(log, "record d")
        assert.isTrue(irreversible.every((parent) => parent === "outer"))
      }
      let allowed = true
      const { out } = yield* nesting(
        [edit],
        (_nested, call) =>
          Effect.gen(function* () {
            yield* call("a", "edit")
            allowed = false
            return yield* call("b", "edit")
          }),
        { authorize: Effect.sync(() => allowed) }
      )
      assert.deepStrictEqual([out.reason, out.fatal], ["revoked", true])
    })
  )

  it.effect("keep quoted receipts under their own scoped ids, and give the caller the tool's own whole text", () =>
    Effect.gen(function* () {
      const long = `<b>${"x".repeat(40_000)}</b>`
      let states = 0
      const receipts = new Map([["stage:again", { text: toolData("Done before."), isError: false }]])
      const { out, cache } = yield* nesting(
        [
          tool("plain", says(long), { effect: "library" }),
          tool(
            "formatted",
            (context) => Effect.succeed({ text: context.formatResult!(long, "<m/>"), dataOnly: true as const }),
            { effect: "library" }
          ),
          tool("note", says("Noted."), { effect: "chat_state" }),
          tool("fails", () => Effect.succeed({ text: "No such card.", isError: true })),
          tool("breaks", () => Effect.die("synthetic"))
        ],
        (_nested, call) =>
          Effect.gen(function* () {
            return {
              plain: yield* call("p", "plain"),
              formatted: yield* call("f", "formatted"),
              note: yield* call("n", "note"),
              again: yield* call("again", "note"),
              fails: yield* call("e", "fails"),
              breaks: yield* call("k", "breaks")
            }
          }),
        { receipts, onState: () => void states++ }
      )
      assert.strictEqual(out.plain.output.text, long)
      assert.isUndefined(out.plain.output.dataOnly)
      assert.deepStrictEqual([out.formatted.output.text, out.formatted.output.frame], [long, "<m/>"])
      assert.strictEqual(receipts.get("stage:p")!.text, toolData(long))
      assert.strictEqual(receipts.get("stage:f")!.text, toolData(long, "<m/>"))
      assert.deepStrictEqual([out.again.output.text, out.again.output.replayed], ["Done before.", true])
      assert.strictEqual(states, 2)
      assert.deepStrictEqual(
        [out.fails, out.breaks].map((r) => [r.outcome, r.fatal, r.output.text]),
        [
          ["failed", false, "No such card."],
          ["failed", false, "The tool failed."]
        ]
      )
      assert.isFalse([...cache.keys()].some((key) => key.startsWith("tool-data:")))
    })
  )

  it.live("a stop reaches a running call and says whether it may have taken effect", () =>
    Effect.gen(function* () {
      for (const [effect, outcome] of [
        ["read", "stopped"],
        ["outside", "unknown"]
      ] as const) {
        const stop = new AbortController()
        let cut = false
        const hang = tool(
          "hang",
          () =>
            Effect.suspend(() => {
              queueMicrotask(() => stop.abort())
              return Effect.never
            }).pipe(Effect.onInterrupt(() => Effect.sync(() => void (cut = true)))),
          { effect }
        )
        const { out, log } = yield* nesting([hang], (_nested, call) =>
          Effect.gen(function* () {
            const cutOff = yield* call("a", "hang", { signal: stop.signal })
            return [cutOff, yield* call("b", "hang", { signal: stop.signal })]
          })
        )
        assert.isTrue(cut)
        assert.deepStrictEqual(
          out.map((r) => [r.outcome, r.fatal]),
          [
            [outcome, true],
            ["refused", true]
          ]
        )
        assert.deepStrictEqual(log, ["record a", `${outcome} a`])
      }
    })
  )

  it.live("calls left behind when the caller ends are stopped and settled before its result", () =>
    Effect.gen(function* () {
      const ran: Array<string> = []
      const send = tool(
        "send",
        (context) =>
          Effect.suspend(() => {
            ran.push(context.toolCallId)
            return Effect.never
          }),
        { effect: "outside" }
      )
      let late: ((id: string) => Effect.Effect<NestedResult>) | undefined
      const { exit, log } = yield* nesting([send], (_nested, call) =>
        Effect.sync(() => {
          late = (id) => call(id, "send")
          Effect.runFork(call("a", "send"))
          Effect.runFork(call("b", "send"))
        }).pipe(Effect.andThen(Effect.sleep(10)))
      )
      assert.isTrue(Exit.isSuccess(exit))
      assert.deepStrictEqual(ran, ["a"])
      assert.deepStrictEqual(log, ["record a", "unknown a"])
      assert.strictEqual((yield* late!("c")).reason, "ended")
      assert.deepStrictEqual(ran, ["a"])
    })
  )

  it.effect("a server's failed call is uncertain unless the ledger says how it ended", () =>
    Effect.gen(function* () {
      const mcp = { connection: "c", connectionName: "C", host: "h", key: "k", catalogRevision: 1, tool: "t" }
      const remote = tool("remote", () => Effect.succeed({ text: "Failed.", isError: true }), { effect: "mcp", mcp })
      for (const [status, outcome, fatal] of [
        ["error", "failed", false],
        ["complete", "failed", false],
        ["timeout", "unknown", true],
        [undefined, "failed", false]
      ] as const) {
        const { out } = yield* nesting([remote], (_nested, call) => call("a", "remote"), {
          reader: {
            RolloutToolReceipt: () => Effect.succeed(null),
            McpCallsFor: () => Effect.succeed(status ? [{ status }] : [])
          } as never
        })
        assert.deepStrictEqual([out.outcome, out.fatal, out.output.text], [outcome, fatal, "Failed."])
      }
    })
  )
})
