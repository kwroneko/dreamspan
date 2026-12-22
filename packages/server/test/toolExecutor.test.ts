// The one executor behind the model's calls and a running tool's own (spec/JAVASCRIPT.md §6),
// against synthetic tools and storage: resolution, checks, order, permission, receipts, results
// and stops. nestedCalls.test.ts runs it inside real agent loops.
import { assert, describe, it } from "@effect/vitest"
import { Type } from "@earendil-works/pi-ai"
import type { LibraryRef } from "@dreamspan/shared/library.ts"
import { Data, Deferred, Effect, Exit, Fiber, Logger, Option, Scheduler, Semaphore } from "effect"
import type { PermitInput, PermitResult } from "../src/agent/approvals.ts"
import { BAD_ARGS, missingTool } from "../src/agent/dispatcher.ts"
import { issueOrder } from "../src/agent/parallelReads.ts"
import { toolData } from "../src/agent/toolData.ts"
import { cardSightRefusal } from "../src/agent/tools/library.ts"
import {
  CallerEnded,
  callState,
  isIndependent,
  makeToolExecutor,
  type NestedCall,
  type NestedCalls,
  type NestedResult,
  type ToolExecutorDeps
} from "../src/agent/toolExecutor.ts"
import { pendingOperationResult, recoveredOperationText } from "../src/db/operationReceipts.ts"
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
  deps: Partial<ToolExecutorDeps> & {
    readonly receipts?: Map<string, { text: string; isError: boolean }>
    readonly outer?: Partial<RolloutTool<never>>
  } = {}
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
      { [nestedCaller]: true, ...deps.outer }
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

  it.effect("a result the caller can't save is kept, marked and ends the caller", () =>
    Effect.gen(function* () {
      const logged: Array<string> = []
      const logger = Logger.make(({ message }) => void logged.push(String(message)))
      class Broken extends Data.TaggedError("Broken")<{ readonly message: string }> {}
      for (const [failure, kind] of [
        [Effect.fail(new Broken({ message: "private words" })), "Broken"],
        [Effect.die(new Error("private words")), "defect"]
      ] as const) {
        logged.length = 0
        const ran: Array<string> = []
        const change = tool("change", (c) => Effect.sync(() => (ran.push(c.toolCallId), { text: "Changed." })), {
          effect: "library"
        })
        const { out, log, receipts } = yield* nesting([change], (_nested, call) =>
          Effect.gen(function* () {
            return [yield* call("a", "change", { settled: () => failure }), yield* call("b", "change")]
          })
        ).pipe(Effect.provide(Logger.layer([logger])))
        assert.deepStrictEqual(
          out.map((r) => [r.outcome, r.reason, r.unsaved, r.fatal, r.output.text]),
          [
            ["completed", undefined, true, true, "Changed."],
            ["refused", "ended", undefined, true, "An earlier tool call could not be saved, so nothing more was done."]
          ]
        )
        assert.deepStrictEqual(ran, ["a"])
        assert.deepStrictEqual(log, ["record a"])
        assert.isTrue(receipts.has("stage:a"))
        assert.lengthOf(logged, 1)
        assert.include(logged[0]!, `settled hook failed (${kind})`)
        assert.notInclude(logged[0]!, "private words")
      }
      // A failure's own words and outcome stay too.
      const { out } = yield* nesting(
        [tool("fails", () => Effect.succeed({ text: "No.", isError: true }))],
        (_n, call) => call("a", "fails", { settled: () => Effect.die("synthetic") })
      )
      assert.deepStrictEqual([out.outcome, out.output.text, out.unsaved, out.fatal], ["failed", "No.", true, true])
    })
  )

  it.effect("a tool that is off answers as one that was never there, also to arguments that don't fit", () =>
    Effect.gen(function* () {
      const { out } = yield* nesting(
        [tool("off", says("No."), { effect: "library" }), tool("on", says("Yes."))],
        (_nested, call) =>
          Effect.gen(function* () {
            return [
              yield* call("a", "off", { args: { n: "1" } }),
              yield* call("b", "gone", { args: { n: "1" } }),
              yield* call("c", "on", { args: { n: "1" } })
            ]
          }),
        {
          permit: ({ tool: asked, validate, unavailableText }) =>
            Effect.sync((): PermitResult => {
              if (asked.id === "off") return { run: false, text: unavailableText! }
              const invalid = validate?.()
              return invalid ? { run: false, text: invalid } : { run: true }
            })
        }
      )
      const [off, gone, on] = out
      const shape = (r: NestedResult) => ({ ...r, id: "", tool: "", output: { ...r.output, text: "" } })
      assert.deepStrictEqual(shape(off!), shape(gone!))
      assert.deepStrictEqual([off!.output.text, gone!.output.text], [missingTool("off"), missingTool("gone")])
      assert.deepStrictEqual([on!.reason, on!.output.text], ["invalid", BAD_ARGS])
    })
  )

  it.live("a call cut off after it started is what its receipt says, and unknown without one that settles it", () =>
    Effect.gen(function* () {
      const committed = recoveredOperationText(pendingOperationResult("Synthetic", { ok: true }))
      const mcp = { connection: "c", connectionName: "C", host: "h", key: "k", catalogRevision: 1, tool: "t" }
      const done = { text: toolData("Saved."), isError: false }
      const error = { text: "Server failed.", isError: true }
      // [the tool, its receipt, the server's ledger, the outcome]
      for (const [id, extra, receipt, ledger, outcome] of [
        ["change", { effect: "library" }, done, undefined, "completed"],
        ["change", { effect: "library" }, error, undefined, "failed"],
        ["change", { effect: "library" }, { text: committed, isError: false }, undefined, "completed"],
        ["note", { effect: "chat_state" }, done, undefined, "completed"],
        ["change", { effect: "library" }, undefined, undefined, "unknown"],
        ["send", { effect: "outside" }, done, undefined, "completed"],
        // Only its first step is known to have been saved.
        ["send", { effect: "outside" }, { text: committed, isError: false }, undefined, "unknown"],
        ["remote", { effect: "mcp", mcp }, done, "complete", "completed"],
        ["remote", { effect: "mcp", mcp }, error, "error", "failed"],
        ...(["timeout", "failed", "cancelled", "interrupted", "running"] as const).map(
          (status) => ["remote", { effect: "mcp", mcp }, error, status, "unknown"] as const
        ),
        ["generate_image", {}, undefined, undefined, "unknown"],
        ["agent", {}, done, undefined, "completed"],
        ["look", {}, undefined, undefined, "stopped"]
      ] as const) {
        for (const how of ["stop", "defect"] as const) {
          const label = `${id} ${JSON.stringify(receipt ?? null)} ${ledger} ${how}`
          const stop = new AbortController()
          const receipts = new Map<string, { text: string; isError: boolean }>()
          let states = 0
          const cut = tool(
            id,
            (context) =>
              Effect.suspend(() => {
                if (receipt) receipts.set(`stage:${context.toolCallId}`, receipt)
                if (how === "defect") return Effect.die("synthetic")
                queueMicrotask(() => stop.abort())
                return Effect.never
              }),
            extra
          )
          const { out, log } = yield* nesting([cut], (_nested, call) => call("a", id, { signal: stop.signal }), {
            onState: () => void states++,
            reader: {
              RolloutToolReceipt: ({ toolCallId }: { toolCallId: string }) =>
                Effect.succeed(receipts.get(toolCallId) ?? null),
              McpCallsFor: () => Effect.succeed(ledger ? [{ status: ledger }] : [])
            } as never
          })
          // A read that broke, rather than being stopped, just failed.
          const expected = outcome === "stopped" && how === "defect" ? "failed" : outcome
          assert.strictEqual(out.outcome, expected, label)
          assert.strictEqual(out.fatal, how === "stop" || expected === "unknown", label)
          assert.deepStrictEqual(log, ["record a", `${expected} a`], label)
          if (receipt === done) assert.strictEqual(out.output.text, "Saved.")
          assert.strictEqual(states, id === "note" ? 1 : 0)
        }
      }
      // An error receipt a call is answered with, without running, says no more about its server.
      const { out } = yield* nesting(
        [tool("remote", says("x"), { effect: "mcp", mcp })],
        (_n, call) => call("a", "remote"),
        {
          reader: {
            RolloutToolReceipt: () => Effect.succeed(error),
            McpCallsFor: () => Effect.succeed([{ status: "interrupted" }])
          } as never
        }
      )
      assert.deepStrictEqual([out.outcome, out.fatal, out.output.text], ["unknown", true, "Server failed."])
      // The receipt is also asked when the result couldn't be saved.
      for (const [saved, outcome] of [
        [done, "completed"],
        [null, "unknown"]
      ] as const) {
        let asked = 0
        const lost = yield* nesting(
          [tool("change", says("Own."), { effect: "library" })],
          (_n, call) => call("a", "change"),
          {
            reader: { RolloutToolReceipt: () => Effect.sync(() => (asked++ === 0 ? null : saved)) } as never,
            writer: { RecordRolloutEffects: () => Effect.fail("synthetic") } as never
          }
        )
        assert.deepStrictEqual([lost.out.outcome, lost.out.fatal], [outcome, saved === null])
      }
    })
  )

  it.effect("reads that act or spend count as done inside the caller; other reads don't", () =>
    Effect.gen(function* () {
      const acting = ["generate_image", "agent", "message_agent", "ask_helper", "cancel_agent"]
      for (const id of [...acting, "look", "roll_dice"]) {
        const { irreversible } = yield* nesting([tool(id, says(""))], (_nested, call) => call("a", id))
        assert.deepStrictEqual(irreversible, acting.includes(id) ? ["outer"] : [], id)
      }
    })
  )

  it.live("a call interrupted at any step gives its turn back", () =>
    Effect.gen(function* () {
      const { out } = yield* nesting([tool("change", says("Done."), { effect: "chat_state" })], (_nested, call) =>
        Effect.gen(function* () {
          // A fiber gives way after every `ops` steps, so over all of these the interruption lands
          // between any two.
          for (const ops of [2, 3, 4, 5])
            for (let turns = 0; turns < 60; turns++) {
              const at = `${ops}-${turns}`
              const fiber = yield* call(`a${at}`, "change").pipe(
                Effect.provideService(Scheduler.MaxOpsBeforeYield, ops),
                Effect.forkChild({ startImmediately: true })
              )
              for (let i = 0; i < turns; i++) yield* Effect.yieldNow
              yield* Fiber.interrupt(fiber)
              const next = yield* call(`b${at}`, "change").pipe(Effect.timeoutOption(500))
              if (Option.isNone(next)) return at
            }
          return null
        })
      )
      assert.isNull(out)
    })
  )

  it.live("beforeDispatch runs between the permission and the tool, and its failure ends the caller", () =>
    Effect.gen(function* () {
      const seen: Array<string> = []
      const mark = (what: string) => Effect.sync(() => void seen.push(what))
      const change = tool("change", () => Effect.as(mark("tool"), { text: "Done." }), { effect: "library" })
      const permit = ({ context, validate }: PermitInput) =>
        Effect.sync((): PermitResult => {
          const invalid = validate?.()
          if (invalid) return { run: false, text: invalid }
          if (context.toolCallId === "outer") return { run: true }
          seen.push("permit")
          return context.toolCallId === "no" ? { run: false, text: "Not now." } : { run: true }
        })
      const receipts = new Map([["stage:again", { text: "Before.", isError: false }]])
      const { out } = yield* nesting(
        [change],
        (_nested, call) =>
          Effect.gen(function* () {
            const input = (id: string) => ({
              record: () => Effect.as(mark("record"), true),
              beforeDispatch: mark(`dispatch ${id}`),
              settled: (r: NestedResult) => mark(r.outcome)
            })
            const steps = (id: string, args?: unknown) =>
              Effect.gen(function* () {
                seen.length = 0
                yield* call(id, "change", { ...input(id), ...(args ? { args } : {}) })
                return [...seen]
              })
            return [yield* steps("a"), yield* steps("no"), yield* steps("bad", { n: "1" }), yield* steps("again")]
          }),
        { permit, receipts }
      )
      assert.deepStrictEqual(out, [
        ["record", "permit", "dispatch a", "tool", "completed"],
        ["record", "permit", "refused"],
        // Never recorded, so its host settles it from the result.
        [],
        ["record", "completed"]
      ])

      for (const failure of [Effect.fail("synthetic"), Effect.die("synthetic"), Effect.interrupt]) {
        seen.length = 0
        const refused = yield* nesting([change], (_nested, call) =>
          Effect.gen(function* () {
            return [yield* call("a", "change", { beforeDispatch: failure }), yield* call("b", "change")]
          })
        )
        assert.deepStrictEqual(
          refused.out.map((r) => [r.outcome, r.reason, r.fatal]),
          [
            ["refused", "unsaved", true],
            ["refused", "ended", true]
          ]
        )
        assert.deepStrictEqual(seen, [])
        assert.deepStrictEqual(refused.log, ["record a", "refused a"])
      }

      // A stop waits for the hook, then keeps the tool from starting.
      seen.length = 0
      const stop = new AbortController()
      const stopped = yield* nesting([change], (_nested, call) =>
        call("a", "change", {
          signal: stop.signal,
          beforeDispatch: Effect.andThen(
            Effect.suspend(() => (stop.abort(), Effect.sleep(5))),
            mark("saved")
          )
        })
      )
      assert.deepStrictEqual([stopped.out.outcome, stopped.out.fatal], ["stopped", true])
      assert.deepStrictEqual(seen, ["saved"])
    })
  )

  it.live("a call whose own code ended is refused at each step before its tool, and the caller goes on", () =>
    Effect.gen(function* () {
      const seen: Array<string> = []
      const closed = new Set<string>()
      const close = (id: string) => Effect.sync(() => void closed.add(id))
      const mark = (what: string) => Effect.sync(() => void seen.push(what))
      const asked = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      const change = tool(
        "change",
        // Its code ends while the first runs: that one goes on.
        ({ toolCallId }) =>
          mark(`tool ${toolCallId}`).pipe(Effect.andThen(close("queue")), Effect.as({ text: "Done." })),
        { effect: "library" }
      )
      const permit = ({ context: { toolCallId: id }, validate }: PermitInput) =>
        Effect.gen(function* () {
          if (id === "outer") return { run: true } as PermitResult
          const invalid = validate?.()
          if (invalid) return { run: false, text: invalid } as PermitResult
          seen.push(`permit ${id}`)
          if (id !== "asked" && id !== "declined") return { run: true } as PermitResult
          yield* Deferred.succeed(asked, undefined)
          if (id === "asked") yield* Deferred.await(answer)
          else closed.add(id)
          return id === "asked"
            ? ({ run: true } as PermitResult)
            : ({ run: false, text: "No.", reason: "declined" } as PermitResult)
        })
      const own = (id: string, code = id): Partial<NestedCall> => ({
        callerEnded: () => (closed.has(code) ? `${id}: over` : undefined),
        beforeDispatch: mark(`dispatch ${id}`)
      })
      const { out, log, irreversible } = yield* nesting(
        [change],
        (_nested, call) =>
          Effect.gen(function* () {
            const queued = yield* Effect.all(
              [call("first", "change", own("first", "queue")), call("queued", "change", own("queued", "queue"))],
              { concurrency: "unbounded" }
            )
            const recorded = yield* call("recorded", "change", {
              ...own("recorded"),
              record: () => Effect.as(close("recorded"), true)
            })
            const waiting = yield* Effect.forkChild(call("asked", "change", own("asked")))
            yield* Deferred.await(asked)
            closed.add("asked")
            yield* Deferred.succeed(answer, undefined)
            const answered = yield* Fiber.join(waiting)
            // The hook found it out itself, after its own last wait.
            const hook = yield* call("hook", "change", {
              beforeDispatch: Effect.fail(new CallerEnded({ message: "hook: over" }))
            })
            const open = yield* call("open", "change", own("open"))
            const declined = yield* call("declined", "change", own("declined"))
            return [...queued, recorded, answered, hook, open, declined, yield* call("after", "change", own("queued"))]
          }),
        { permit }
      )
      const late = ["refused", "caller_ended", false]
      assert.deepStrictEqual(
        out.map((r) => [r.outcome, r.reason, r.fatal]),
        [
          ["completed", undefined, false],
          late,
          late,
          late,
          late,
          ["completed", undefined, false],
          // What ends the caller still does.
          ["refused", "declined", true],
          ["refused", "ended", true]
        ]
      )
      assert.isTrue(out.slice(1, 5).every((r) => r.output.text === `${r.id}: over`))
      assert.deepStrictEqual(seen, [
        "permit first",
        "dispatch first",
        "tool first",
        "permit asked",
        "permit hook",
        "permit open",
        "dispatch open",
        "tool open",
        "permit declined"
      ])
      // `queued` was over before its turn: its host settles that one.
      assert.isFalse(log.some((line) => line.endsWith(" queued")))
      assert.includeMembers(log, ["refused recorded", "refused asked", "refused hook"])
      assert.lengthOf(irreversible, 6)
    })
  )

  it.effect("a record that can't be saved ends the caller, also once the call's own code has ended", () =>
    Effect.gen(function* () {
      let open = true
      const change = tool("change", () => Effect.sync(() => ((open = false), { text: "Done." })), { effect: "library" })
      const callerEnded = () => (open ? undefined : "over")
      const unsettled = yield* nesting([change], (_nested, call) =>
        call("a", "change", { callerEnded, settled: () => Effect.fail("synthetic") })
      )
      assert.deepStrictEqual(
        [unsettled.out.outcome, unsettled.out.unsaved, unsettled.out.fatal],
        ["completed", true, true]
      )
      open = true
      const undispatched = yield* nesting([change], (_nested, call) =>
        call("a", "change", {
          callerEnded,
          beforeDispatch: Effect.suspend(() => ((open = false), Effect.fail("synthetic")))
        })
      )
      assert.deepStrictEqual([undispatched.out.reason, undispatched.out.fatal], ["unsaved", true])
    })
  )

  it.effect("a look at the library the user denies ends the caller, but not one that is off", () =>
    Effect.gen(function* () {
      type Gate = Effect.Success<ReturnType<NonNullable<ToolContext["sight"]>["gate"]>>
      const asks =
        (partial: boolean): Execute =>
        (context) =>
          Effect.map(context.sight!.gate("library.cards", "It wants to look."), (allowed): ToolOutput =>
            allowed.ok ? { text: "Seen." } : partial ? { text: "The rest." } : { text: allowed.text, isError: true }
          )
      const tools = [
        tool("look", asks(false)),
        tool("part", asks(true)),
        tool("change", asks(false), { effect: "library" })
      ]
      for (const [decision, id, outcome, fatal] of [
        [{ ok: true }, "look", "completed", false],
        [{ ok: false, text: "Off." }, "look", "failed", false],
        [{ ok: false, text: "No.", reason: "declined" }, "look", "refused", true],
        [{ ok: false, text: "Off now.", reason: "revoked" }, "look", "refused", true],
        [{ ok: false, text: "No.", reason: "declined" }, "part", "completed", true],
        // It had started, so it says itself how it ended.
        [{ ok: false, text: "No.", reason: "declined" }, "change", "failed", true]
      ] as ReadonlyArray<readonly [Gate, string, string, boolean]>) {
        const { out } = yield* nesting(
          tools,
          (_nested, call) =>
            Effect.gen(function* () {
              return [yield* call("a", id), yield* call("b", "look")]
            }),
          {
            context: (toolCallId) =>
              ({
                toolCallId,
                sight: { gate: () => Effect.succeed(decision), inView: () => Effect.succeed(false) }
              }) as never
          }
        )
        const reason = decision.ok ? undefined : decision.reason
        assert.deepStrictEqual([out[0]!.outcome, out[0]!.reason, out[0]!.fatal], [outcome, reason, fatal])
        assert.strictEqual(out[1]!.reason === "ended", fatal)
      }
    })
  )

  it.effect("a denial the tool reports ends the caller, also once its code is over; a direct call has none", () =>
    Effect.gen(function* () {
      for (const reason of ["declined", "revoked"] as const) {
        let over = false
        const copies = tool("agent", (context) =>
          Effect.sync(() => {
            over = true
            assert.strictEqual(context.callerEnded!(), "over")
            context.userDenied!(reason)
            return { text: "No copy was made.", isError: true }
          })
        )
        const { out } = yield* nesting(
          [copies],
          (_nested, call) =>
            Effect.gen(function* () {
              return [
                yield* call("a", "agent", { callerEnded: () => (over ? "over" : undefined) }),
                yield* call("b", "agent")
              ]
            }),
          {
            context: (toolCallId) => ({ toolCallId }) as never
          }
        )
        assert.deepStrictEqual(
          out.map((r) => [r.outcome, r.reason, r.fatal]),
          [
            ["failed", reason, true],
            ["refused", "ended", true]
          ]
        )
      }
      let direct: ToolContext | undefined
      yield* nesting([], () => Effect.void, {
        outer: { execute: (context) => Effect.sync(() => ((direct = context), { text: "" })) }
      })
      assert.isUndefined(direct!.userDenied)
    })
  )

  it.effect("looking up whether a class is allowed ends nothing; a card whose access went does", () =>
    Effect.gen(function* () {
      const modes: Array<string | undefined> = []
      const sight = {
        inView: () => Effect.succeed(false),
        allows: () => Effect.succeed(false),
        gate: (_class: string, _line: string, mode?: "current") =>
          Effect.sync(() => (modes.push(mode), { ok: false, text: "Off now.", reason: "revoked" }))
      }
      const card = { kind: "card", id: "card", entityId: "card", label: "Mara Quill" } as unknown as LibraryRef
      const { out } = yield* nesting(
        [
          tool("peek", (context) =>
            Effect.map(context.sight!.allows!("library.functions"), (allowed) => ({ text: String(allowed) }))
          ),
          tool("reopen", (context) =>
            Effect.map(cardSightRefusal(context, card), (refusal) => ({ text: refusal!, isError: true }))
          )
        ],
        (_nested, call) =>
          Effect.gen(function* () {
            return [yield* call("a", "peek"), yield* call("b", "reopen"), yield* call("c", "peek")]
          }),
        { context: (toolCallId) => ({ toolCallId, sight }) as never }
      )
      assert.deepStrictEqual(out.map((r) => [r.outcome, r.reason, r.fatal, r.output.text]).slice(0, 2), [
        ["completed", undefined, false, "false"],
        ["refused", "revoked", true, "Off now."]
      ])
      assert.strictEqual(out[2]!.reason, "ended")
      assert.deepStrictEqual(modes, ["current"])
    })
  )

  it.effect("a question of the tool's own that its code didn't live to see tells what the tool still did", () =>
    Effect.gen(function* () {
      let over = false
      let asked = 0
      const late = { ok: false, text: "over", reason: "caller_ended" } as const
      const sight = {
        inView: () => Effect.succeed(false),
        gate: (_class: string, _line: string, _mode: undefined, callerEnded: () => string | undefined) =>
          Effect.sync(() => {
            asked++
            over = true
            return callerEnded() === undefined ? { ok: true } : late
          })
      }
      const asks =
        (refused: ToolOutput): Execute =>
        (context) =>
          Effect.gen(function* () {
            const first = yield* context.sight!.gate("library.cards", "It wants to look.")
            // It asks no more, whatever the tool makes of the first answer.
            const second = yield* context.sight!.gate("library.lorebooks", "It wants to look.")
            assert.deepStrictEqual([first, second], [late, late])
            return refused
          })
      const no = { text: "Not done.", isError: true } as const
      const effects = [{ kind: "x", targetKind: "x", targetId: "x", title: "Did a part", undo: null }]
      const tools = [
        tool("look", asks(no)),
        tool("part", asks({ text: "The rest." })),
        tool("change", asks(no), { effect: "library" }),
        tool("changed", asks({ ...no, effects }), { effect: "library" }),
        // Nothing says what it did before it asked.
        tool("outside", asks(no), { effect: "outside" }),
        tool("agent", asks(no)),
        tool("plain", says("Fine."), { effect: "library" })
      ]
      for (const [id, outcome, text] of [
        ["look", "refused", "over"],
        ["part", "completed", "The rest."],
        ["change", "refused", "over"],
        ["changed", "failed", "Not done."],
        ["outside", "failed", "Not done."],
        ["agent", "refused", "over"]
      ] as const) {
        over = false
        asked = 0
        const { out, log } = yield* nesting(
          tools,
          (_nested, call) =>
            Effect.gen(function* () {
              return [
                yield* call("a", id, { callerEnded: () => (over ? "over" : undefined) }),
                yield* call("b", "plain")
              ]
            }),
          { context: (toolCallId) => ({ toolCallId, sight }) as never }
        )
        const [own, after] = out
        assert.deepStrictEqual(
          [own!.outcome, own!.reason, own!.fatal, own!.output.text],
          [outcome, "caller_ended", false, text],
          id
        )
        assert.strictEqual(after!.outcome, "completed")
        assert.strictEqual(asked, 1)
        assert.include(log, `${outcome} a`)
      }
    })
  )

  it.live("a tool that makes calls is never read beside others, nor holds the chat's lock from its own", () =>
    Effect.gen(function* () {
      const plain = tool("look", says(""), { [parallelRead]: true })
      assert.deepStrictEqual([isIndependent(plain), isIndependent({ ...plain, [nestedCaller]: true })], [true, false])
      const lock = Semaphore.makeUnsafe(1)
      const { out } = yield* nesting(
        [tool("note", says("Noted."), { effect: "chat_state" })],
        (_nested, call) => call("a", "note").pipe(Effect.timeoutOption(1000)),
        { chatStateMutex: lock, outer: { effect: "chat_state" } }
      )
      assert.strictEqual(Option.getOrUndefined(out)?.outcome, "completed")
    })
  )
})
