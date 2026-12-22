// Saved functions inside agent scripts (agent/javascript/functions.ts): `fn.name(args)` against
// mock tools and an in-memory table, and the check that parses a body without running it.
import { describe, expect, it } from "vitest"
import type { JavaScriptFunction, JavaScriptFunctions } from "../src/agent/javascript/functions.ts"
import {
  checkJavaScriptFunction,
  JavaScriptCallError,
  type JavaScriptOptions,
  runJavaScript
} from "../src/agent/javascript/runtime.ts"
import { makeSchemas } from "../src/agent/javascript/schemaGuest.ts"

const config = { memoryMb: 64, totalMemoryMb: 4096, activeSeconds: 15 }
const object = { type: "object" }

interface Saved {
  readonly body: string
  readonly parameters?: Record<string, unknown>
  readonly result?: Record<string, unknown> | null
  /** Two names of one function. */
  readonly id?: string
}

/** A table with the uses and calls it saw, in order. */
const library = (saved: Record<string, Saved>, overrides: Partial<JavaScriptFunctions> = {}) => {
  const events: Array<string> = []
  const loaded: Array<string> = []
  let frames = 100
  const functions: JavaScriptFunctions = {
    table: Object.entries(saved).map(([name, { parameters = object, result = null, id = name }]) => ({
      name,
      functionId: `id-${id}`,
      revisionId: `rev-${name}`,
      parameters,
      result
    })),
    load: async (fn: JavaScriptFunction) => {
      loaded.push(fn.name)
      return { function: fn, body: saved[fn.name]!.body }
    },
    begin: async (fn, parent) => {
      events.push(`begin ${frames} ${fn.name} in ${parent}`)
      return { frame: frames++ }
    },
    end: async (frame, { status, error }) => {
      events.push(`end ${frame} ${status}${error ? ` ${error.code}` : ""}`)
    },
    ...overrides
  }
  const call: JavaScriptOptions["call"] = async (name, args, { frame }) => {
    events.push(`${name} ${JSON.stringify(args)} in ${frame}`)
    if (name === "fail") throw new JavaScriptCallError("not_found", "No such note", { callId: "call-7" })
    if (name === "wait") await new Promise((resolve) => setTimeout(resolve, args.ms as number))
    return { callId: "call-1", text: name, data: name === "roll_dice" ? { total: 17 } : args }
  }
  const run = (code: string, options: Partial<JavaScriptOptions> = {}) =>
    runJavaScript({
      config,
      code,
      names: ["echo", "fail", "roll_dice", "wait"],
      signal: new AbortController().signal,
      call,
      functions,
      ...options
    })
  return { run, events, loaded, functions }
}

const check: Saved = {
  parameters: {
    type: "object",
    properties: { target: { type: "integer" } },
    required: ["target"],
    additionalProperties: false
  },
  body: 'const roll = await tools.roll_dice({expression:"1d20"})\nreturn {margin:roll.data.total-args.target}'
}

describe("using a saved function", () => {
  it("runs the spec's example in a frame of its own (§9)", async () => {
    const { run, events } = library({ check })
    expect(await run("return await fn.check({ target: 14 })")).toEqual({ value: { margin: 3 }, logs: [], images: [] })
    expect(events).toEqual(["begin 100 check in null", 'roll_dice {"expression":"1d20"} in 100', "end 100 completed"])
  })

  it("is there only when given, and shows exactly its names", async () => {
    const { run, loaded } = library({ check, other: { body: "return 1" } })
    expect((await run("return typeof fn", { functions: undefined })).value).toBe("undefined")
    const seen = await run(`
      const attempt = (f) => { try { f(); return "allowed" } catch (e) { return e.name } }
      return [Object.keys(fn), "check" in fn, "then" in fn, typeof fn.missing, fn.check === fn.check,
        Object.getPrototypeOf(fn), attempt(() => { fn.check = 1 }), attempt(() => { delete fn.check }),
        attempt(() => { globalThis.fn = 1 }), attempt(() => { fn.check.x = 1 })]`)
    expect(seen.value).toEqual([
      ["check", "other"],
      true,
      false,
      "undefined",
      true,
      null,
      ...Array(4).fill("TypeError")
    ])
    expect(loaded).toEqual([])
    const named = (name: string) => ({ functions: { ...library({ [name]: check }).functions } })
    for (const name of ["then", "a-b", "x".repeat(65), "__proto__x"])
      expect((await run("return 1", named(name))).error).toMatch(/^A saved function can't be called/)
  })

  it("checks each use again but sends a source once", async () => {
    let allowed = 2
    const { run, events } = library(
      { check },
      {
        load: async (fn) => {
          if (allowed-- === 0) throw new JavaScriptCallError("unavailable", "fn.check was removed")
          return { function: fn, body: allowed === 1 ? check.body : "never sent" }
        }
      }
    )
    const result = await run(`
      const all = [await fn.check({ target: 1 }), await fn.check({ target: 2 })]
      try { await fn.check({ target: 3 }) } catch (e) { all.push([e.name, e.code, e.message]) }
      return all`)
    expect(result.value).toEqual([
      { margin: 16 },
      { margin: 15 },
      ["FunctionError", "unavailable", "fn.check was removed"]
    ])
    // The refused one never began.
    expect(events.filter((event) => event.startsWith("begin"))).toHaveLength(2)
  })

  it("runs nothing it can't load as frozen, and says no more than that", async () => {
    const attempt = "try { await fn.check({ target: 1 }) } catch (e) { return [e.code, e.message] }"
    const other = library(
      { check },
      { load: async (fn) => ({ function: { ...fn, revisionId: "rev-2" }, body: check.body }) }
    )
    expect((await other.run(attempt)).value).toEqual([
      "function_unavailable",
      "fn.check isn't available in the revision this script has"
    ])
    const broken = library({ check }, { load: () => Promise.reject(new Error("ENOENT /srv/private")) })
    expect((await broken.run(attempt)).value).toEqual(["function_unavailable", "fn.check isn't available"])
    const revoked = library(
      { check },
      { load: () => Promise.reject(new JavaScriptCallError("revoked", "Access was removed", { fatal: true })) }
    )
    expect(await revoked.run(attempt)).toEqual({ logs: [], images: [], error: "Access was removed" })
    for (const { events } of [other, broken, revoked]) expect(events).toEqual([])
  })

  it("runs nothing that isn't recorded", async () => {
    const unrecorded = {
      logs: [],
      images: [],
      error: "The script was ended because the use of a saved function couldn't be recorded"
    }
    const code = "try { await fn.check({ target: 1 }) } catch {} return 1"
    for (const overrides of [
      { begin: async () => ({ frame: null }) },
      { begin: () => Promise.reject(new Error("disk")) }
    ]) {
      const { run, events } = library({ check }, overrides)
      expect(await run(code)).toEqual(unrecorded)
      expect(events).toEqual([])
    }
    expect(await library({ check }, { end: () => Promise.reject(new Error("disk")) }).run(code)).toEqual(unrecorded)
  })
})

describe("values", () => {
  it("checks arguments and results against their schemas, converting nothing", async () => {
    const { run, events } = library({
      check,
      wrong: {
        body: "return { margin: '3' }",
        result: { type: "object", properties: { margin: { type: "integer" } } }
      },
      nothing: { body: "", result: object },
      free: { body: "return args.what === 1 ? undefined : { f() {} }" }
    })
    const result = await run(`
      const attempt = async (use) => { try { return await use() } catch (e) { return [e.code ?? e.name, e.message] } }
      return [
        await attempt(() => fn.check({ target: "14" })), await attempt(() => fn.check()),
        await attempt(() => fn.check({ target: 1, extra: 1 })), await attempt(() => fn.check(14)),
        await attempt(() => fn.check({ target: 1 }, 2)), await attempt(() => fn.check({ target: NaN })),
        await attempt(() => fn.wrong()), await attempt(() => fn.nothing()),
        (await attempt(() => fn.free({ what: 1 }))) === undefined, await attempt(() => fn.free())
      ]`)
    expect(result.value).toEqual([
      ["invalid_arguments", 'fn.check: args["target"] must be an integer'],
      ["invalid_arguments", 'fn.check: args["target"] is required'],
      ["invalid_arguments", `fn.check: args["extra"] isn't allowed`],
      ["TypeError", "fn.check takes one object of named arguments"],
      ["TypeError", "fn.check takes one object of named arguments"],
      ["TypeError", `The arguments of fn.check["target"] is NaN, which isn't valid data`],
      ["invalid_result", 'fn.wrong: result["margin"] must be an integer'],
      ["invalid_result", "fn.nothing: result is missing: nothing was returned"],
      true,
      ["invalid_result", `fn.free: result["f"] is a function, which isn't valid data`]
    ])
    expect(events.some((event) => event.startsWith("roll_dice"))).toBe(false)
  })

  it("passes copies, so neither side can change the other's", async () => {
    const { run } = library({
      keep: { body: "const all = args.list; all.push(1); await tools.echo(); return { all, seen: args.list.length }" }
    })
    const result = await run(`
      const list = [0]
      const using = fn.keep({ list })
      list.push(9, 9, 9)
      return [await using, list]`)
    expect(result.value).toEqual([{ all: [0, 1], seen: 2 }, [0, 9, 9, 9]])
  })

  it("bounds them", async () => {
    const { run } = library({ big: { body: "return 'x'.repeat(args.n)" } })
    const code = (use: string) => `try { return (await ${use}).length } catch (e) { return e.message }`
    const limits = { limits: { functionBytes: 1000 } }
    expect((await run(code("fn.big({ n: 900 })"), limits)).value).toBe(900)
    expect((await run(code("fn.big({ n: 1000 })"), limits)).value).toMatch(/result is larger than 1000 bytes/)
    expect((await run(code("fn.big({ a: 'x'.repeat(1000) })"), limits)).value).toMatch(/is larger than 1000 bytes/)
  })
})

describe("isolation", () => {
  it("gives a body args, tools and fn, and no way to the script's own", async () => {
    const { run, events } = library({
      look: {
        body: `
          const compile = (() => { try { return (async () => {}).constructor("return 1") } catch (e) { return e.message } })()
          let stolen = "none"
          try { await leaked.echo() } catch (e) { stolen = e.message }
          return {
            args, secret: typeof secret, self: this === undefined, global: Object.getOwnPropertyNames(globalThis),
            node: typeof process, compile, stolen, keys: Object.keys(tools)
          }`
      }
    })
    const result = await run("const secret = 1; await tools.echo(); return await fn.look({ a: 1 })")
    expect(result.value).toEqual({
      args: { a: 1 },
      secret: "undefined",
      self: true,
      global: [],
      node: "undefined",
      compile: "Code can't be compiled from strings here",
      stolen: "'leaked' is not defined",
      keys: ["echo", "fail", "roll_dice", "wait"]
    })
    expect(events[0]).toBe("echo {} in undefined")
  })

  it("won't run text that closes its own function", async () => {
    const { run, events } = library({
      out: { body: "}); tools.echo(); (async function () {" },
      comma: { body: "} }, tools.echo(), function () { return async function (args) {" }
    })
    const result = await run(`
      const all = []
      for (const name of ["out", "comma"]) try { await fn[name]() } catch (e) { all.push([e.code, e.message]) }
      return all`)
    expect(result.value).toEqual([
      ["invalid_function", expect.stringMatching(/^fn\.out: SyntaxError: /)],
      ["invalid_function", expect.stringMatching(/^fn\.comma: SyntaxError: /)]
    ])
    expect(events.filter((event) => event.startsWith("echo"))).toEqual([])
  })

  it("refuses calls through a use that's over", async () => {
    const { run, events } = library({
      lend: { body: "Math.lent = tools; return 1" }
    })
    const result = await run("await fn.lend(); try { await Math.lent.echo() } catch (e) { return e.message }")
    expect(result.value).toBe("Tools can only be called while fn.lend runs")
    expect(events.filter((event) => event.startsWith("echo"))).toEqual([])
  })

  it("keeps working when the script replaces built-ins", async () => {
    const { run } = library({ check })
    const result = await run(`
      JSON.stringify = JSON.parse = RegExp.prototype.exec = Object.keys = () => "forged"
      Array.prototype[Symbol.iterator] = Object.prototype.hasOwnProperty = Reflect.ownKeys = () => 0
      Object.prototype.toJSON = () => "forged"
      const value = await fn.check({ target: 14 })
      try { await fn.check({ target: "x" }) } catch (e) { value.message = e.message }
      delete Object.prototype.toJSON
      return value`)
    expect(result.value).toEqual({ margin: 3, message: 'fn.check: args["target"] must be an integer' })
  })
})

describe("functions calling functions", () => {
  it("ties every call to its own use, side by side and across awaits", async () => {
    const { run, events } = library({
      outer: {
        body: `
          await tools.wait({ ms: args.ms, by: args.by })
          const inner = await fn.inner({ by: args.by })
          await tools.echo({ after: args.by })
          return inner`
      },
      inner: {
        body: "await null; await tools.wait({ ms: 5 }); return (await tools.echo({ inner: args.by })).data.inner"
      }
    })
    const result = await run(
      "return await Promise.all([30, 1, 15].map((ms, i) => fn.outer({ ms, by: 'abc'[i] })).concat(tools.echo({ own: 1 }).then(() => 'own')))"
    )
    expect(result.value).toEqual(["a", "b", "c", "own"])
    const frameOf = Object.fromEntries(
      events
        .filter((event) => event.startsWith("wait") && event.includes('"by"'))
        .map((event) => {
          const [, by, frame] = /"by":"(\w)"\} in (\d+)$/.exec(event)!
          return [by, frame]
        })
    )
    expect(frameOf).toEqual({ a: "100", b: "101", c: "102" })
    for (const by of "abc") {
      const inner = events
        .map((event) => /^begin (\d+) inner in (\d+)$/.exec(event))
        .find((m) => m?.[2] === frameOf[by])
      expect(events).toContain(`echo {"inner":"${by}"} in ${inner![1]}`)
      expect(events).toContain(`echo {"after":"${by}"} in ${frameOf[by]}`)
      expect(events.indexOf(`end ${inner![1]} completed`)).toBeLessThan(events.indexOf(`end ${frameOf[by]} completed`))
    }
    expect(events).toContain('echo {"own":1} in undefined')
    expect(events.filter((event) => event.startsWith("begin"))).toHaveLength(6)
    expect(events.filter((event) => event.endsWith("completed"))).toHaveLength(6)
  })

  it("finds cycles by function, not by name, and stops at eight deep", async () => {
    const chain = Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [
        `f${i + 1}`,
        { body: i === 8 ? "return 0" : `return 1 + await fn.f${i + 2}()` }
      ])
    )
    const { run, events } = library({
      ...chain,
      self: { body: "return await fn.self()" },
      a: { body: "return await fn.b()" },
      b: { body: "return await fn.alias()" },
      alias: { body: "return 1", id: "a" }
    })
    const result = await run(`
      const attempt = async (name) => { try { return await fn[name]() } catch (e) { return [e.code, e.message] } }
      return [await attempt("f2"), await attempt("f1"), await attempt("self"), await attempt("a")]`)
    const [eight, nine, self, alias] = result.value as [number, [string, string], [string, string], [string, string]]
    expect(eight).toBe(7)
    expect(nine[0]).toBe("function_depth")
    expect(nine[1]).toMatch(/^Functions can call each other at most 8 deep: fn\.f1 → .* → fn\.f9 \(fn\.f8 line 1,/)
    expect(self).toEqual([
      "function_cycle",
      expect.stringMatching(/^Functions can't call themselves: fn\.self → fn\.self \(fn\.self line 1, column \d+\)$/)
    ])
    expect(alias[1]).toMatch(/^Functions can't call themselves: fn\.a → fn\.b → fn\.alias \(fn\.b .*\) \(fn\.a .*\)$/)
    // Neither the ninth nor any repeat was recorded as a use.
    expect(events.filter((event) => event.startsWith("begin"))).toHaveLength(8 + 8 + 1 + 2)
  })
})

describe("failures", () => {
  it("say where, in each source they passed through", async () => {
    const { run, events } = library({
      low: { body: "const a = null\n  return a.x" },
      through: { body: "await null\nreturn await fn.low()" },
      tool: { body: "await tools.fail()" },
      plain: { body: "throw 'no'" }
    })
    expect((await run("\nawait fn.through()")).error).toMatch(
      /^FunctionError: TypeError: cannot read property 'x' of null \(fn\.low line 2, column \d+\) \(fn\.through line 2, column \d+\) \(line 2, column \d+\)$/
    )
    const caught = await run(`
      const all = []
      for (const name of ["tool", "plain"]) try { await fn[name]() } catch (e) {
        all.push([e instanceof Error, e.name, e.function, e.code, e.callId ?? null, e.message])
      }
      return all`)
    expect(caught.value).toEqual([
      [
        true,
        "FunctionError",
        "tool",
        "not_found",
        "call-7",
        expect.stringMatching(/^ToolError: No such note \(fn\.tool line 1, /)
      ],
      [true, "FunctionError", "plain", "function_failed", null, "Error: fn.plain threw no (fn.plain)"]
    ])
    expect(events.filter((event) => event.includes("failed"))).toEqual([
      "end 101 failed function_failed",
      "end 100 failed function_failed",
      "end 102 failed not_found",
      "end 103 failed function_failed"
    ])
  })

  it("settles the calls a function left before the function itself", async () => {
    const { run, events } = library({
      floats: { body: "tools.wait({ ms: 40 }).then(() => tools.echo({ late: 1 })).catch(() => {}); return 1" },
      half: { body: "await Promise.all([tools.wait({ ms: 40 }), tools.fail()])" }
    })
    const result = await run(`
      const all = []
      for (const name of ["floats", "half"]) try { await fn[name]() } catch (e) { all.push(e.code) }
      return all`)
    expect(result.value).toEqual(["unfinished_calls", "not_found"])
    expect(events).toEqual([
      "begin 100 floats in null",
      'wait {"ms":40} in 100',
      "end 100 failed unfinished_calls",
      "begin 101 half in null",
      'wait {"ms":40} in 101',
      "fail {} in 101",
      "end 101 failed not_found"
    ])
  })

  it("cuts off a function the script didn't wait for, with its calls", async () => {
    let inner: AbortSignal | undefined
    const { run, events } = library({ slow: { body: "await tools.echo()" } })
    const result = await run("const using = fn.slow(); await tools.wait({ ms: 50 }); return 1", {
      call: (name, _args, { signal }) => {
        if (name === "wait") return new Promise((resolve) => setTimeout(() => resolve({}), 200))
        inner = signal
        return new Promise(() => undefined)
      }
    })
    expect(result.error).toBe(
      "Error: The script ended before all its calls did; await every call. 1 unfinished calls were cancelled".replace(
        "1 unfinished",
        "2 unfinished"
      )
    )
    expect(inner!.aborted).toBe(true)
    expect(events).toEqual(["begin 100 slow in null"])
  })

  it("stops inside a function, while loading one and while one loops", async () => {
    const stopped = { logs: [], images: [], error: "The script was stopped" }
    const stop = new AbortController()
    let seen: AbortSignal | undefined
    const loading = library(
      { check },
      {
        load: (_fn, signal) => {
          seen = signal
          setTimeout(() => stop.abort(), 10)
          return new Promise(() => undefined)
        }
      }
    )
    expect(await loading.run("await fn.check({ target: 1 })", { signal: stop.signal })).toEqual(stopped)
    expect(seen!.aborted).toBe(true)
    expect(loading.events).toEqual([])
    const loop = library({ loop: { body: "while (true) {}" } })
    expect((await loop.run("try { await fn.loop() } catch {}", { limits: { activeMs: 300 } })).error).toBe(
      "The script ran longer than its limit of 0.3 s"
    )
    expect((await library({ hang: { body: "await new Promise(() => {})" } }).run("await fn.hang()")).error).toBe(
      "The script is waiting for a promise that nothing will settle"
    )
  })
})

describe("shared budgets", () => {
  it("counts functions' calls, uses, bytes and memory as the script's own", async () => {
    const { run, events } = library({
      calls: { body: "for (let i = 0; i < args.n; i++) await tools.echo()" },
      hog: { body: "const all = []; while (true) all.push({ i: all.length })" },
      none: { body: "return 1" },
      long: { body: `//${"x".repeat(5000)}\nreturn 1` }
    })
    expect((await run("await fn.calls({ n: 3 }); await fn.calls({ n: 3 })", { limits: { calls: 5 } })).error).toBe(
      "The script made more than 5 tool calls"
    )
    expect(events.filter((event) => event.startsWith("echo"))).toHaveLength(5)
    const uses = "for (let i = 0; i < 6; i++) try { await fn.none() } catch {} return 1"
    expect((await run(uses, { limits: { functionCalls: 6 } })).value).toBe(1)
    expect((await run(uses, { limits: { functionCalls: 5 } })).error).toBe(
      "The script used saved functions more than 5 times"
    )
    expect((await run("await fn.long()", { limits: { bridgeBytes: 4000 } })).error).toMatch(/larger than 4000 bytes/)
    expect((await run("await fn.hog()", { limits: { memoryBytes: 32 * 2 ** 20 } })).error).toMatch(/ran out of memory/)
  })

  it("leaves a big table and its sources on the server", async () => {
    const saved = Object.fromEntries(
      Array.from({ length: 1200 }, (_, i) => [`f${i}`, { body: `/* ${"x".repeat(50_000)} */ return ${i}` }])
    )
    const { run, loaded } = library(saved)
    // Together they'd be larger than all that may cross.
    const result = await run("return [Object.keys(fn).length, ...await Promise.all([fn.f7(), fn.f1199(), fn.f7()])]")
    expect(result.value).toEqual([1200, 7, 1199, 7])
    expect(loaded).toEqual(["f7", "f1199", "f7"])
  })
})

describe("checking a function before it's saved", () => {
  const signal = new AbortController().signal
  const ask = (body: string, parameters: Record<string, unknown> = object, result?: Record<string, unknown>) =>
    checkJavaScriptFunction({ config, body, parameters, result, signal })

  it("accepts a whole strict async body, and never runs it", async () => {
    const bodies = [
      check.body,
      "",
      "return 1 // no newline after",
      "while (true) {}",
      "for await (const a of []) ;\nconst { b, ...c } = args; return `${b}}`",
      "throw new Error('ran')"
    ]
    for (const answer of await Promise.all(bodies.map((body) => ask(body)))) expect(answer).toEqual({ ok: true })
    expect(await ask(check.body, check.parameters, { $ref: "#/$defs/a", $defs: { a: { type: "object" } } })).toEqual({
      ok: true
    })
  })

  it("refuses a malformed body with its place, and every way out of its wrapper", async () => {
    const refused = async (body: string) => {
      const answer = await ask(body)
      return answer.ok || answer.reason !== "invalid" ? "taken" : answer.message
    }
    expect(await refused("const a = 1\nconst b = ;")).toMatch(/^SyntaxError: .* \(line 2, column 11\)$/)
    expect(await refused("return (")).toMatch(/^SyntaxError: .* \(line 1, column \d+\)$/)
    for (const body of [
      "with (args) {}",
      "const args = 1",
      "import a from 'b'",
      "super.x",
      "/*",
      "`",
      "return 1 }",
      "} {",
      "}\nwhile (true) {}\n{",
      "}); while (true) {} (async function () {",
      "}, async function (args) {",
      "} + async function (args) {",
      "}[x] = async function (args) {",
      "} async function b(args) {",
      "}}); ({ async b(args) {",
      "} }) + ({ async b(args) {"
    ])
      expect([body, await refused(body)]).toEqual([body, expect.stringMatching(/^SyntaxError: /)])
    expect(await refused("[".repeat(100_000))).toMatch(/nested|overflow/)
    expect(await refused("x".repeat(262_145))).toBe("The body is larger than 262144 bytes")
  })

  it("takes the largest body", async () => {
    expect(await ask("a;".repeat(131_072))).toEqual({ ok: true })
  })

  it("refuses schemas no use could be checked against", async () => {
    const parameters = (rest: Record<string, unknown>) => ask("return 1", { type: "object", ...rest })
    expect(await ask("return 1", { type: "string" })).toMatchObject({ reason: "invalid" })
    expect(await parameters({ requird: ["a"] })).toEqual({
      ok: false,
      reason: "invalid",
      message: `parameters["requird"] isn't a keyword that can be checked here`
    })
    expect(await parameters({ properties: { a: { pattern: "(" } } })).toMatchObject({
      message: 'parameters["properties"]["a"]["pattern"] has an invalid pattern: "("'
    })
    expect(await ask("return 1", object, { type: "text" })).toMatchObject({ message: /^result\["type"\] must be/ })
  })

  it("can be stopped, and doesn't wait for scripts' memory", async () => {
    const stopped = { ok: false, reason: "unavailable", message: "The script was stopped" }
    expect(
      await checkJavaScriptFunction({ config, body: "", parameters: object, signal: AbortSignal.abort() })
    ).toEqual(stopped)
    // The one script there's room for waits for the check it asked for.
    const small = { memoryMb: 64, totalMemoryMb: 256, activeSeconds: 15 }
    const { run } = library({})
    const result = await run("return (await tools.save_function({ body: 'return 1' })).data", {
      config: small,
      names: ["save_function"],
      call: async (_name, args, context) => ({
        data: await checkJavaScriptFunction({
          config: small,
          body: args.body as string,
          parameters: object,
          signal: context.signal
        })
      })
    })
    expect(result.value).toEqual({ ok: true })
  })
})

it("checks data against JSON Schema", () => {
  const { check: test, problem } = makeSchemas()
  const cases: Array<[unknown, Array<unknown>, Array<unknown>]> = [
    [{ type: "integer", minimum: 1, exclusiveMaximum: 5 }, [1, 4, 2.0], [0, 5, 1.5, "2", null, true]],
    [{ type: ["string", "null"] }, ["", null], [0, []]],
    [{ type: "number", multipleOf: 0.1 }, [0.3, 1], [0.35]],
    [{ enum: [1, "a", { b: [1] }] }, [1, "a", { b: [1] }], ["1", { b: [2] }, { b: [1], c: 1 }]],
    [{ const: null }, [null], [0, "null"]],
    [{ type: "string", minLength: 2, maxLength: 3 }, ["ab", "😀😀😀"], ["😀", "abcd"]],
    [{ pattern: "^a+$" }, ["aa", 5], ["ba"]],
    [
      { type: "array", prefixItems: [{ type: "string" }], items: { type: "number" }, maxItems: 3 },
      [[], ["a", 1]],
      [[1], ["a", "b"], ["a", 1, 2, 3]]
    ],
    [{ uniqueItems: true }, [[1, "1", [1]]], [[{ a: 1 }, { a: 1 }]]],
    [{ contains: { const: 1 }, maxContains: 1 }, [[1, 2]], [[2], [1, 1]]],
    [{ required: ["toString"] }, [{ toString: 1 }], [{}]],
    [
      {
        properties: { a: { type: "number" } },
        patternProperties: { "^x": true },
        additionalProperties: { type: "string" }
      },
      [{ a: 1, x1: [], b: "c" }],
      [{ a: "1" }, { b: 1 }]
    ],
    [{ minProperties: 1, propertyNames: { maxLength: 2 } }, [{ ab: 1 }], [{}, { abc: 1 }]],
    [{ dependentRequired: { a: ["b"] } }, [{ b: 1 }, { a: 1, b: 1 }], [{ a: 1 }]],
    [{ dependentSchemas: { a: { required: ["b"] } } }, [{}], [{ a: 1 }]],
    [{ allOf: [{ minimum: 1 }, { maximum: 2 }] }, [1], [0, 3]],
    [{ anyOf: [{ type: "string" }, { type: "null" }] }, ["a", null], [1]],
    [{ oneOf: [{ minimum: 1 }, { minimum: 5 }] }, [2], [0, 6]],
    [{ not: { type: "string" } }, [1], ["a"]],
    [
      { if: { required: ["a"] }, then: { required: ["b"] }, else: { required: ["c"] } },
      [{ a: 1, b: 1 }, { c: 1 }],
      [{ a: 1 }, {}]
    ],
    [
      {
        $ref: "#/$defs/a~1b",
        $defs: { "a/b": { type: "object", properties: { next: { $ref: "#" } }, additionalProperties: false } }
      },
      [{ next: { next: {} } }],
      [{ next: { other: 1 } }, 1]
    ],
    [false, [], [1]]
  ]
  for (const [schema, good, bad] of cases) {
    expect(problem(schema, "schema")).toBeUndefined()
    for (const value of good) expect([schema, value, test(schema, value, "v")]).toEqual([schema, value, undefined])
    for (const value of bad)
      expect([schema, value, test(schema, value, "v")]).toEqual([schema, value, expect.any(String)])
  }
  expect(test({ anyOf: [{ $ref: "#" }] }, 1, "v")).toContain("refers to itself without end")
  expect(test({ properties: { a: { items: { type: "string" } } } }, { a: ["b", 1] }, "args")).toBe(
    'args["a"][1] must be a string'
  )
  for (const bad of [
    { type: "text" },
    { type: [] },
    { minimum: "1" },
    { multipleOf: 0 },
    { required: "a" },
    { enum: [] },
    { items: [{}] },
    { anyOf: [] },
    { $ref: "#/$defs/none" },
    { $ref: "https://example.com/a" },
    { properties: { a: 1 } },
    { patternProperties: { "[": {} } },
    { unevaluatedProperties: false },
    { minLength: -1 }
  ])
    expect([bad, problem(bad, "schema")]).toEqual([bad, expect.stringMatching(/^schema/)])
  expect(problem({ title: "a", "x-order": 1, format: "date", default: {} }, "schema")).toBeUndefined()
})
