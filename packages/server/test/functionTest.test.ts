// Fixture tests of stored functions (functions/functionTest.ts) in the real QuickJS process: what a
// test runs, what it answers from, and what it shows of it. Synthetic functions, no server.
import { FunctionTestResult, type TestTool } from "@dreamspan/shared/functionTestApi.ts"
import type { FrozenFunction, FunctionDefinition, FunctionId, FunctionRevisionId } from "@dreamspan/shared/functions.ts"
import { functionUses } from "@dreamspan/shared/functions.ts"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { type JavaScriptOptions, runJavaScript } from "../src/agent/javascript/runtime.ts"
import { type FunctionTest, testFunction } from "../src/functions/functionTest.ts"

const config = { memoryMb: 64, totalMemoryMb: 4096, activeSeconds: 15 }
const define = (body: string, fields: Partial<FunctionDefinition> = {}): FunctionDefinition => ({
  name: "main",
  description: "",
  parameters: { type: "object" },
  body,
  ...fields
})
const returns = (text: string, data?: unknown) =>
  ({ _tag: "Returns", text, ...(data === undefined ? {} : { data }) }) as TestTool["results"][number]
const fails = (code: string, message: string): TestTool["results"][number] => ({ _tag: "Fails", code, message })
const tool = (name: string, ...results: ReadonlyArray<TestTool["results"][number]>): TestTool => ({
  tool: name,
  results,
  repeatLast: false
})
const small = (value: unknown) => {
  const text = JSON.stringify(value)
  return { text, bytes: Buffer.byteLength(text), cut: false }
}

/** `others`: bodies by the name they're called by. */
const run = async (
  definition: FunctionDefinition,
  options: Partial<FunctionTest> & { readonly others?: Record<string, string | FunctionDefinition> } = {}
) => {
  const { others = {}, ...rest } = options
  const loads: Array<string> = []
  const saved = new Map(
    Object.entries(others).map(([name, one]) => [name, typeof one === "string" ? define(one, { name }) : one])
  )
  const table = [...saved].map(([name, one]): FrozenFunction => ({
    name,
    source: "local",
    functionId: `id-${name}` as FunctionId,
    revisionId: `rev-${name}` as FunctionRevisionId,
    description: "",
    group: null,
    parameters: one.parameters,
    result: one.result ?? null,
    uses: functionUses(one)
  }))
  const ran = await testFunction({
    config,
    definition,
    name: definition.name,
    functionId: "id-main",
    table,
    load: async ({ name }) => (loads.push(name), saved.get(name)!.body),
    input: {},
    tools: [],
    signal: new AbortController().signal,
    ...rest
  })
  if (ran._tag !== "Tested") throw new Error(`Not run: ${ran.reason} ${ran.message}`)
  // Whatever happened, it's an answer the client can read.
  expect(Schema.is(FunctionTestResult)(ran.result)).toBe(true)
  return { ...ran.result, loads }
}
const outcomeOf = async (...args: Parameters<typeof run>) => (await run(...args)).outcome

describe("a test that ends well", () => {
  it("runs the function once and shows its calls, nested ones included, in the order they were made", async () => {
    const result = await run(
      define(
        `console.log("rolling", args.target)
        const roll = await fn.roll({ sides: 20 })
        const notes = await Promise.all([tools.note({ n: 1 }), tools.note({ n: 2 })])
        await fn.quiet()
        return { margin: roll - args.target, notes: notes.map((one) => one.text), id: typeof notes[0].callId }`,
        { result: { type: "object", required: ["margin"] } }
      ),
      {
        input: { target: 14 },
        tools: [tool("roll_dice", returns("17", { total: 17 })), tool("note", returns("a"), returns("b"))],
        others: {
          roll: 'return (await tools.roll_dice({ expression: "1d" + args.sides })).data.total',
          quiet: "console.log('quiet')",
          unused: "return 1"
        }
      }
    )
    expect(result.outcome).toEqual({
      _tag: "Returned",
      value: small({ margin: 3, notes: ["a", "b"], id: "string" })
    })
    expect(result.logs).toEqual({ text: "rolling 14\nquiet", bytes: 16, cut: false })
    const done = { status: "returned", error: null }
    expect(result.calls).toEqual([
      {
        _tag: "Function",
        name: "roll",
        revisionId: "rev-roll",
        parent: null,
        args: small({ sides: 20 }),
        result: small(17),
        ...done
      },
      {
        _tag: "Tool",
        name: "roll_dice",
        call: 1,
        parent: 0,
        args: small({ expression: "1d20" }),
        result: small({ callId: "test-roll_dice-1", text: "17", data: { total: 17 } }),
        ...done
      },
      {
        _tag: "Tool",
        name: "note",
        call: 1,
        parent: null,
        args: small({ n: 1 }),
        result: small({ callId: "test-note-1", text: "a" }),
        ...done
      },
      {
        _tag: "Tool",
        name: "note",
        call: 2,
        parent: null,
        args: small({ n: 2 }),
        result: small({ callId: "test-note-2", text: "b" }),
        ...done
      },
      { _tag: "Function", name: "quiet", revisionId: "rev-quiet", parent: null, args: small({}), result: null, ...done }
    ])
    expect(result.callCount).toBe(5)
    // Only what was called is read.
    expect(result.loads).toEqual(["roll", "quiet"])
  })

  it("gives results in order, the last again where asked, and failures the code can catch", async () => {
    const body = `const seen = []
      for (let i = 0; i < 4; i++)
        try { seen.push((await tools.look()).text) } catch (e) { seen.push([e.name, e.code, e.message]) }
      return seen`
    const result = await run(define(body), {
      tools: [{ ...tool("look", returns("one"), fails("busy", "Later"), returns("last")), repeatLast: true }]
    })
    expect(result.outcome).toEqual({
      _tag: "Returned",
      value: small(["one", ["ToolError", "busy", "Later"], "last", "last"])
    })
    expect(result.calls.map(({ status, error }) => [status, error])).toEqual([
      ["returned", null],
      ["failed", "Later"],
      ["returned", null],
      ["returned", null]
    ])
  })

  it("has what every script has: lib, and input that stays data", async () => {
    const quote = '"\\`${1}\u2028\ud800'
    const body = "return [args.quote, typeof lib, Object.keys(catalog).length > 0, typeof scratch]"
    expect(await outcomeOf(define(body), { input: { quote } })).toEqual({
      _tag: "Returned",
      value: small([quote, "object", true, "undefined"])
    })
    expect(await outcomeOf(define(""))).toEqual({ _tag: "Returned", value: null })
    // Refused as a script's own argument is, and never a prototype.
    const input = JSON.parse('{"__proto__":{"evil":1}}') as Record<string, unknown>
    expect(await outcomeOf(define("return args.evil"), { input })).toEqual({
      _tag: "Failed",
      kind: "input",
      message: `TypeError: The arguments of fn.main["__proto__"] isn't an allowed key`,
      at: null
    })
  })
})

describe("a call without a result", () => {
  it("ends the test, however the code hides it", async () => {
    const missing = (call: number, name = "look") => ({ _tag: "MissingResult", tool: name, call })
    const look = [tool("look", returns("one"))]
    expect(
      await outcomeOf(define("await tools.look(); try { await tools.look() } catch {} return 1"), { tools: look })
    ).toEqual(missing(2))
    // Neither waited for nor left to be handed over, behind as many calls as run at once.
    const many = "for (let i = 0; i < 12; i++) tools.look().catch(() => {}); return 1"
    const twelve = await run(define(many), { tools: [tool("look", ...Array(10).fill(returns("x")))] })
    expect(twelve.outcome).toEqual(missing(11))
    expect(twelve.calls).toHaveLength(11)
    // Never named in the request, by a function that another one reaches.
    const nested = await run(define("try { return await fn.outer() } catch { return 1 }"), {
      others: { outer: "try { return await fn.inner() } catch { return 2 }", inner: "return await tools.secret()" }
    })
    expect(nested.outcome).toEqual(missing(1, "secret"))
    expect(nested.calls.map(({ name, parent, status }) => [name, parent, status])).toEqual([
      ["outer", null, "unfinished"],
      ["inner", 0, "unfinished"],
      ["secret", 1, "missing"]
    ])
  })
})

describe("a test that fails", () => {
  const failed = (kind: string, message: unknown, at: unknown = null) => ({ _tag: "Failed", kind, message, at })
  const at = (line: number, name: string | null = null) => ({ function: name, line, column: expect.any(Number) })

  it("says which part of the definition or the input is wrong, and runs nothing", async () => {
    const target = { parameters: { type: "object", properties: { target: { type: "integer" } } } }
    const none = async (...args: Parameters<typeof run>) => {
      const result = await run(...args)
      expect([result.callCount, result.logs.text]).toEqual([0, ""])
      return result.outcome
    }
    const log = "console.log('ran')\n"
    expect(await none(define(`${log}return a +* 2`))).toEqual(
      failed("syntax", expect.stringMatching(/^SyntaxError/), at(2))
    )
    expect(await none(define("} return 1; {"))).toMatchObject({ kind: "syntax" })
    expect(await none(define(log, target), { input: { target: "14" } })).toEqual(
      failed("input", 'args["target"] must be an integer')
    )
    expect(await none(define(log, { parameters: { type: "object", madeUp: 1 } }))).toMatchObject({ kind: "input" })
    expect(await none(define(log, { result: { madeUp: 1 } }))).toMatchObject({ kind: "result" })
  })

  it("tells a wrong result, an error and unfinished work apart, with the line", async () => {
    expect(await outcomeOf(define("return '3'", { result: { type: "integer" } }))).toEqual(
      failed("result", "result must be an integer")
    )
    expect(await outcomeOf(define("return { f() {} }"))).toMatchObject(
      failed("result", expect.stringContaining("isn't valid data"))
    )
    expect(await outcomeOf(define("const a = 1\na.b.c()"))).toEqual(
      failed("error", expect.stringMatching(/^TypeError: /), at(2))
    )
    // A code of its own doesn't pass for the runtime's.
    const posing = "throw Object.assign(new Error('mine'), { code: 'invalid_arguments' })"
    expect(await outcomeOf(define(posing))).toEqual(failed("error", "Error: mine", at(1)))
    expect(await outcomeOf(define("tools.look(); return 1"), { tools: [tool("look", returns(""))] })).toMatchObject({
      kind: "error"
    })
    expect(await outcomeOf(define("await new Promise(() => {})"))).toMatchObject({ kind: "error" })
    expect(
      await outcomeOf(define("\nawait tools.look()"), { tools: [tool("look", fails("tool_error", "Gone"))] })
    ).toEqual(failed("error", "ToolError: Gone", at(2)))
  })

  it("places an error where it began, in a function it called or where it called one", async () => {
    const others = {
      outer: "\nreturn await fn.inner(args)",
      inner: "\n\nreturn args.a.b",
      picky: define("", { name: "picky", parameters: { type: "object", required: ["x"] } })
    }
    const deep = await run(define("return await fn.outer()"), { others })
    expect(deep.outcome).toEqual(
      failed("error", expect.stringMatching(/^TypeError: .*fn\.inner line 3.*fn\.outer line 2/), at(3, "inner"))
    )
    expect(deep.calls.map(({ status, error }) => [status, error !== null])).toEqual([
      ["failed", true],
      ["failed", true]
    ])
    const refused = await run(define("\nawait fn.picky()"), { others })
    expect(refused.outcome).toEqual(failed("error", 'fn.picky: args["x"] is required', at(2)))
    // Its own name and place in the story of calls: a call back to it is a cycle.
    const cycle = await run(define("await fn.back()"), { others: { back: "return await fn.main()" } })
    expect(cycle.outcome).toEqual(
      failed(
        "error",
        expect.stringContaining("Functions can't call themselves: fn.main → fn.back → fn.main"),
        at(1, "back")
      )
    )
    expect(cycle.calls[1]).toMatchObject({ name: "main", parent: 0, revisionId: null, status: "failed" })
    const gone = await outcomeOf(define("await fn.outer()"), {
      others,
      load: () => Promise.reject(new Error("private"))
    })
    expect(gone).toEqual(failed("error", "fn.outer isn't available", at(1)))
  })

  it("ends at the runtime's limits, which nested functions share", async () => {
    const limit = async (body: string, options?: Parameters<typeof run>[1]) => {
      const result = await run(define(body), options)
      expect(result.outcome).toMatchObject({ _tag: "Failed", kind: "limit" })
      return result
    }
    const short = { config: { ...config, activeSeconds: 1 } }
    const [time, calls, uses] = await Promise.all([
      limit("await fn.spin()", { ...short, others: { spin: "for (;;);" } }),
      limit("for (;;) await tools.look()", { tools: [{ ...tool("look", returns("")), repeatLast: true }] }),
      limit("for (;;) await fn.none()", { others: { none: "" } }),
      limit("return 'x'.repeat(5e6)")
    ])
    expect(time.calls).toMatchObject([{ name: "spin", status: "unfinished" }])
    expect([calls.callCount, calls.calls.length]).toEqual([257, 256])
    expect(uses.callCount).toBe(512)
    expect((await limit("const all = []; for (;;) all.push(new Array(1e5).fill(1.5))")).callCount).toBe(0)
  })
})

it("shows the start of what is long, and how long it was", async () => {
  const result = await run(
    define(
      "for (let i = 0; i < 9; i++) console.log('é'.repeat(1000)); const all = await fn.echo({ text: args.text }); return all.text + all.text"
    ),
    {
      input: { text: "😀".repeat(20_000) },
      others: { echo: "return args" }
    }
  )
  const value = (result.outcome as { value: { text: string } }).value
  expect(value).toMatchObject({ bytes: 160_002, cut: true })
  expect([value.text.length, value.text.isWellFormed()]).toEqual([65_535, true])
  const [call] = result.calls
  for (const shown of [call!.args, call!.result!]) {
    expect(shown).toMatchObject({ bytes: 80_011, cut: true })
    expect(shown.text.isWellFormed()).toBe(true)
    expect(shown.text.length).toBeGreaterThan(2046)
  }
  expect(result.logs).toMatchObject({ bytes: 18_008, cut: true })
  expect(result.logs.text).toHaveLength(8192)
})

it("stops when it's told to, and says that nothing was tested when it can't start", async () => {
  const stop = new AbortController()
  const test = {
    config,
    definition: define("for (;;);"),
    name: "main",
    functionId: "id",
    table: [],
    load: async () => "",
    input: {},
    tools: [],
    signal: stop.signal
  }
  const running = testFunction(test)
  setTimeout(() => stop.abort(), 500)
  expect(await running).toMatchObject({ _tag: "NotRun", reason: "stopped" })
  const small = { ...test, signal: new AbortController().signal, config: { ...config, totalMemoryMb: 64 } }
  expect(await testFunction(small)).toMatchObject({ _tag: "NotRun", reason: "unavailable" })
})

it("leaves a script without a trace as it was, and gives one with it the same answer", async () => {
  const seen: Array<string> = []
  const options: JavaScriptOptions = {
    config,
    code: `const out = [await fn.good({ a: 1 })]
      try { await fn.bad() } catch (e) { out.push(Object.keys(e), e.message) }
      return out`,
    names: ["echo"],
    signal: new AbortController().signal,
    call: async (_name, args) => args,
    functions: {
      table: ["good", "bad"].map((name) => ({
        name,
        functionId: name,
        revisionId: name,
        parameters: { type: "object" }
      })),
      load: async (fn) => ({
        function: fn,
        body: fn.name === "good" ? "return await tools.echo(args)" : "throw new Error('no')"
      }),
      begin: async () => ({ frame: 1 }),
      end: async (_frame, { status, error }) => void seen.push(`${status} ${error ? Object.keys(error).join() : ""}`)
    }
  }
  const plain = await runJavaScript(options)
  const traced = await runJavaScript({
    ...options,
    trace: { length: 10, made: () => undefined, ended: () => undefined }
  })
  expect(plain.value).toEqual([{ a: 1 }, ["code", "function"], "Error: no (fn.bad line 1, column 16)"])
  expect(traced).toEqual(plain)
  expect(seen).toEqual(["completed ", "failed code,message", "completed ", "failed code,message"])
})
