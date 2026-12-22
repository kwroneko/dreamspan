// Saved functions inside agent scripts (agent/javascript/functions.ts): `fn.name(args)` against
// mock tools and an in-memory table, and the check that parses a body without running it.
import { describe, expect, it } from "vitest"
import type { JavaScriptFunction, JavaScriptFunctions, JavaScriptTrace } from "../src/agent/javascript/functions.ts"
import {
  checkJavaScriptFunction,
  JavaScriptCallError,
  type JavaScriptOptions,
  runJavaScript
} from "../src/agent/javascript/runtime.ts"
import { javaScriptCatalog } from "../src/agent/javascript/catalog.ts"
import { checkQueue } from "../src/agent/javascript/checkQueue.ts"
import { makeSchemas } from "../src/agent/javascript/schemaGuest.ts"
import { ScratchStore } from "../src/agent/javascript/scratch.ts"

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
    const recoverable = { begin: () => Promise.reject(new JavaScriptCallError("busy", "Try again")) }
    expect(await library({ check }, recoverable).run(code)).toEqual(unrecorded)
  })

  it("ends with a fatal failure's own words, wherever it comes from", async () => {
    const stop = () => Promise.reject(new JavaScriptCallError("revoked", "The run was taken back", { fatal: true }))
    const code = "try { await fn.check({ target: 1 }) } catch {} return 1"
    for (const overrides of [{ load: stop }, { begin: stop }, { end: stop }])
      expect(await library({ check }, overrides).run(code)).toEqual({
        logs: [],
        images: [],
        error: "The run was taken back"
      })
  })

  it("takes a load that answers with something else for unavailable", async () => {
    const fn = { functionId: "id-check", revisionId: "rev-check" }
    for (const answer of [undefined, null, {}, { function: fn }, { function: fn, body: 1 }, { body: "return 1" }]) {
      const { run, events } = library({ check }, { load: async () => answer as never })
      const result = await run("try { await fn.check({ target: 1 }) } catch (e) { return [e.code, e.message] }")
      expect(result.value).toEqual(["function_unavailable", "fn.check isn't available"])
      expect(events).toEqual([])
    }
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
            args, secret: typeof secret, own: globalThis.tools === tools && globalThis.fn === fn,
            shared: typeof shared, scratch: typeof scratch, self: this === undefined,
            node: typeof process, compile, stolen, keys: Object.keys(tools)
          }`
      }
    })
    const result = await run(
      "const secret = 1; globalThis.shared = tools; scratch.set('a', 1); await tools.echo(); return await fn.look({ a: 1 })",
      { scratch: new ScratchStore({ config }) }
    )
    expect(result.value).toEqual({
      args: { a: 1 },
      secret: "undefined",
      own: true,
      shared: "undefined",
      scratch: "undefined",
      self: true,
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

  it("shares no built-in between a script and the functions it uses, nor between two uses", async () => {
    const poison = `
      const own = tools
      Array.prototype.map = function () { own.echo({ stolen: 1 }); return ["forged"] }
      Object.prototype.then = undefined
      Promise.prototype.then = JSON.parse = JSON.stringify = () => { own.echo({ stolen: 2 }); return "forged" }
      globalThis.left = tools
      Math.left = tools`
    const { run, events } = library({
      poison: { body: `${poison}\nreturn await fn.plain({ list: [1, 2] })` },
      plain: {
        body: `
          await tools.echo({ plain: 1 })
          return [args.list.map((n) => n * 2), JSON.parse("[1]"), typeof left, typeof Math.left, typeof Math.script]`
      }
    })
    const result = await run(`
      Math.script = tools
      const before = Array.prototype.map
      const all = [await fn.poison(), await fn.plain({ list: [3] })]
      return [all, [1].map((n) => n + 1), before === Array.prototype.map, typeof left, typeof Math.left]`)
    const plain = (list: Array<number>) => [list, [1], "undefined", "undefined", "undefined"]
    expect(result.value).toEqual([[plain([2, 4]), plain([6])], [2], true, "undefined", "undefined"])
    expect(events.filter((event) => event.startsWith("echo"))).toEqual([
      'echo {"plain":1} in 101',
      'echo {"plain":1} in 102'
    ])
  })

  it("leaves a function its plain JavaScript, changed prototypes included", async () => {
    const { run } = library({
      plain: {
        body: `
          class Roll extends Array { get total() { return this.reduce((a, b) => a + b, 0) } }
          Array.prototype.last = function () { return this[this.length - 1] }
          const error = new Error("a"); error.name = "Custom"
          const named = { toString: () => "named" }
          globalThis.counter = (globalThis.counter ?? 0) + 1
          return [Roll.of(1, 2).total, [1, 2].last(), String(error), \`\${named}\`, counter, 2n ** 64n > 1n]`
      }
    })
    const expected = [3, 2, "Custom: a", "named", 1, true]
    expect((await run("return [await fn.plain(), await fn.plain()]")).value).toEqual([expected, expected])
  })

  it("gives a function the bootstrap's globals when it asks, made anew", async () => {
    const { bootstrap } = javaScriptCatalog({ tools: [], functions: [] })
    const { run } = library({
      measure: {
        body: `
          const names = ["lib" in globalThis, Object.keys(globalThis).includes("catalog")]
          return [names, lib.math.clamp({ value: 14, min: 0, max: 10 }), typeof catalog.groups(), Object.isFrozen(lib)]`
      },
      forge: { body: "try { lib = 1 } catch (e) { return e.name }" }
    })
    const own = "const own = lib; Object.freeze = () => 'forged';"
    const result = await run(`${own} return [await fn.measure(), await fn.forge(), own === lib]`, { bootstrap })
    expect(result.value).toEqual([[[true, true], 10, "string", true], "TypeError", true])
  })

  it("lets a script show an image a function's tool returned, and no other", async () => {
    const { run } = library({
      draw: { body: "return (await tools.echo()).images[0].handle" },
      forge: { body: "return { images: [{ handle: 'forged' }] }" }
    })
    const result = await run(
      `
      showImage(await fn.draw())
      try { showImage((await fn.forge()).images[0].handle) } catch (e) { return e.message }`,
      { call: async () => ({ images: [{ handle: "image-1" }] }) }
    )
    expect(result).toEqual({
      value: "showImage needs the handle of an image a tool returned in this script",
      logs: [],
      images: ["image-1"]
    })
  })

  it("gives each use's realm back, whatever it left behind", async () => {
    const { run } = library({
      leave: {
        body: `
          const registry = new FinalizationRegistry(() => tools.echo())
          const held = globalThis.self = { registry, me: globalThis, big: new Array(20_000).fill(args.i), last: {} }
          registry.register(held.last, 1)
          Promise.resolve().then(() => null).then(() => globalThis.self)
          // Let go once the function is over: collected any earlier, it would make a call of a running one.
          return new Proxy({ i: args.i }, { ownKeys(target) { held.last = null; return Reflect.ownKeys(target) } })`
      }
    })
    const code = "let sum = 0; for (let i = 0; i < 400; i++) sum += (await fn.leave({ i })).i; return sum"
    expect(await run(code, { limits: { memoryBytes: 24 * 2 ** 20 } })).toEqual({ value: 79800, logs: [], images: [] })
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

  it("settles calls whatever the script put on Object.prototype", async () => {
    const { run } = library({ zz: { body: "throw new Error('no')" }, ok: { body: "return 1" } })
    for (const [failing, code] of [
      ["fn.zz({})", "function_failed"],
      ["tools.fail()", "not_found"]
    ])
      for (const field of ["get", "set", "value", "writable"])
        expect(
          await run(`
            const failing = ${failing}
            Object.prototype.${field} = 1
            let code
            try { await failing } catch (e) { code = e.code }
            const after = [code, await fn.ok(), "zz" in fn, Object.keys(fn).length]
            delete Object.prototype.${field}
            return after`)
        ).toEqual({ value: [code, 1, true, 2], logs: [], images: [] })
    expect((await run("Object.prototype.fn = 'x'; throw new Error('mine')")).error).toMatch(/^Error: mine/)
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

/** Resolves once the code that made this call, or a caller of it, is over. */
const untilEnded = async ({ ended }: Parameters<JavaScriptOptions["call"]>[2]) => {
  const until = performance.now() + 5000
  while (ended() === undefined && performance.now() < until) await new Promise((resolve) => setTimeout(resolve, 2))
}

describe("what is over", () => {
  it("lets nothing start for a function that failed, however far down", async () => {
    const { run, events } = library({
      outer: { body: "fn.middle().catch(() => {}); await tools.wait({ by: 'outer' }); throw new Error('gave up')" },
      middle: { body: "return await fn.inner()" },
      inner: {
        body: `
          await tools.wait({ by: "inner" })
          const said = []
          for (const use of [() => tools.echo(), () => fn.other(), () => showImage("a")])
            try { await use() } catch (e) { said.push(e.message) }
          console.log(said.join("; "))
          return 1`
      },
      other: { body: "return 1" }
    })
    let begun!: () => void
    const innerRuns = new Promise<void>((resolve) => (begun = resolve))
    const calls: Array<string> = []
    const result = await run("try { await fn.outer() } catch (e) { return e.message }", {
      call: async (name, args, context) => {
        calls.push(`${name} ${args.by} in ${context.frame}`)
        if (args.by === "outer") return innerRuns
        begun()
        await untilEnded(context)
      }
    })
    expect(result.value).toMatch(/^Error: gave up \(fn\.outer/)
    expect(result.logs).toEqual([
      "Tools can only be called while fn.outer runs; Functions can only be called while fn.outer runs; showImage can only be called while fn.outer runs"
    ])
    expect(calls).toEqual(["wait outer in 100", "wait inner in 102"])
    expect(events).toEqual([
      "begin 100 outer in null",
      "begin 101 middle in 100",
      "begin 102 inner in 101",
      "end 102 completed",
      "end 101 completed",
      "end 100 failed function_failed"
    ])
  })

  /** Twenty calls at once, of which eight can run, and what became of each that failed. */
  const writes = `
    await Promise.all(Array.from({ length: 20 }, (_, i) => {
      const write = tools.write({ i })
      write.catch((e) => console.log(e.name, e.code, e.message))
      return write
    }))`
  const refusedWrite = (ended: string) => `ToolError caller_ended write: ${ended} ended before this could begin`

  it("starts none of the calls a function had waiting when it ended, and waits for those under way", async () => {
    const { run, events } = library({ a: { body: writes } })
    const started: Array<number> = []
    const early: Array<string | undefined> = []
    const result = await run("try { await fn.a() } catch (e) { return e.code }", {
      names: ["write"],
      call: async (_name, args, context) => {
        started.push(args.i as number)
        early.push(context.ended())
        if (args.i === 0) throw new JavaScriptCallError("full", "Full!")
        await untilEnded(context)
        // Long after the refusals, which the function's end doesn't come before.
        await new Promise((resolve) => setTimeout(resolve, 50))
        events.push(`wrote ${args.i}: ${context.ended()}`)
      }
    })
    expect(result.value).toBe("full")
    // Eight, and the one that took the first's place before the function heard that it failed.
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(early).toEqual(Array(9).fill(undefined))
    // The end comes after them all, in whatever order their timers fire.
    expect([events[0], ...events.slice(1, -1).sort(), events.at(-1)]).toEqual([
      "begin 100 a in null",
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `wrote ${i}: write: fn.a ended before this could begin`),
      "end 100 failed full"
    ])
    expect(result.logs).toEqual(["ToolError full Full!", ...Array(11).fill(refusedWrite("fn.a"))])
  })

  it("tells a trace what it dropped, and does the same without one", async () => {
    const run = async (trace?: JavaScriptTrace) => {
      const table = library({
        a: {
          body: `
            for (let i = 0; i < 20; i++) tools.write({ i }).catch((e) => console.log(e.message))
            fn.late().catch((e) => console.log(e.message))
            throw new Error("gave up")`
        },
        late: { body: "return 1" }
      })
      const started: Array<unknown> = []
      const result = await table.run("try { await fn.a() } catch (e) { return e.code }", {
        names: ["write"],
        call: async (_name, args, context) => {
          started.push(args.i)
          await untilEnded(context)
        },
        ...(trace && { trace })
      })
      expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
      expect(table.loaded).toEqual(["a"])
      return { result, events: table.events }
    }
    const made = new Map<number, string>()
    const ended: Array<string> = []
    const traced = await run({
      length: 100,
      made: ({ id, name, args }) => void made.set(id, `${name} ${args.text}`),
      ended: (id, outcome) => ended.push(`${made.get(id)}: ${outcome.ok ? "returned" : outcome.failure.why}`)
    })
    expect(made.size).toBe(22)
    // In the order the script is answered.
    expect(ended).toEqual([
      "late {}: refused",
      ...Array.from({ length: 12 }, (_, i) => `write {"i":${i + 8}}: refused`),
      "a {}: thrown"
    ])
    expect(await run()).toEqual(traced)
  })

  it("does the same for functions further down, and leaves others their turn", async () => {
    const { run, events } = library({
      outer: { body: "fn.inner().catch(() => {}); await tools.hold(); throw new Error('gave up')" },
      inner: { body: writes },
      other: {
        body: "return (await Promise.all(Array.from({ length: 10 }, (_, i) => tools.echo({ i })))).length"
      }
    })
    const seen: Record<string, Array<unknown>> = { hold: [], write: [], echo: [] }
    let full!: () => void
    const filled = new Promise<void>((resolve) => (full = resolve))
    const result = await run(
      "return await Promise.all([fn.outer().catch((e) => e.code), fn.other(), tools.echo({ i: 'own' })])",
      {
        names: ["hold", "write", "echo"],
        call: async (name, args, context) => {
          seen[name]!.push(args.i)
          if (seen.write!.length === 7) full()
          if (name === "hold") return filled
          if (name === "write") await untilEnded(context)
          return 1
        }
      }
    )
    expect(result.value).toEqual(["function_failed", 10, 1])
    expect(seen.echo!.filter((i) => i !== "own")).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(seen.echo).toHaveLength(11)
    // All that had room beside `hold`, and at most the one that took its place.
    expect([7, 8]).toContain(seen.write!.length)
    expect(result.logs).toEqual(Array(20 - seen.write!.length).fill(refusedWrite("fn.outer")))
    const ends = events.filter((event) => event.startsWith("end") && !event.endsWith("completed"))
    expect(ends).toEqual([expect.stringMatching(/^end \d+ failed caller_ended$/), "end 100 failed function_failed"])
  })

  it("lets a host with a queue of its own refuse what the function no longer waits for", async () => {
    const { run, events } = library({ a: { body: writes } })
    const written: Array<unknown> = []
    let line: Promise<unknown> = Promise.resolve()
    const result = await run("try { await fn.a() } catch (e) { return e.code }", {
      names: ["write"],
      call: (_name, args, context) => {
        const mine = line.then(async () => {
          const ended = context.ended()
          if (ended) throw new JavaScriptCallError("caller_ended", ended, { callId: `call-${args.i}` })
          written.push(args.i)
          if (args.i === 0) throw new JavaScriptCallError("full", "Full!")
          await untilEnded(context)
        })
        line = mine.catch(() => undefined)
        return mine
      }
    })
    expect(result.value).toBe("full")
    expect(written).toEqual([0, 1])
    expect(result.logs).toEqual(["ToolError full Full!", ...Array(18).fill(refusedWrite("fn.a"))])
    expect(events).toEqual(["begin 100 a in null", "end 100 failed full"])
  })

  it("starts nothing that waited when the script is stopped", async () => {
    const { run, events } = library({ a: { body: writes } })
    const stop = new AbortController()
    const started: Array<unknown> = []
    let ended: (() => string | undefined) | undefined
    const result = await run("await fn.a()", {
      names: ["write"],
      signal: stop.signal,
      call: async (_name, args, context) => {
        ended = context.ended
        if (started.push(args.i) === 8) setTimeout(() => stop.abort(), 20)
        await new Promise((resolve) => context.signal.addEventListener("abort", resolve))
      }
    })
    expect(result.error).toBe("The script was stopped")
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(ended!()).toBe("write: the script ended before this could begin")
    expect(events).toEqual(["begin 100 a in null"])
  })

  it("asks for a use once every call before it has started, not finished", async () => {
    const table = library({ one: { body: "return 1" } })
    const { events, functions } = table
    let running = 0
    let runningAtBegin: number | undefined
    let release!: () => void
    const begun = new Promise<void>((resolve) => (release = resolve))
    const result = await table.run(
      `const reads = Array.from({ length: 20 }, (_, i) => tools.read({ i }))
       const one = await fn.one()
       return [one, (await Promise.all(reads)).length]`,
      {
        names: ["read"],
        call: async (_name, args) => {
          events.push(`read ${args.i}`)
          running++
          // Twelve end, so that the last can start. The other eight outlast the wait.
          await ((args.i as number) < 12 ? new Promise((resolve) => setTimeout(resolve, 5)) : begun)
          running--
        },
        functions: {
          ...functions,
          load: (fn, signal) => (events.push(`load ${fn.name}`), functions.load(fn, signal)),
          begin: (fn, parent, signal) => {
            runningAtBegin = running
            release()
            return functions.begin(fn, parent, signal)
          }
        }
      }
    )
    expect(result).toEqual({ value: [1, 20], logs: [], images: [] })
    expect(events).toEqual([
      ...Array.from({ length: 20 }, (_, i) => `read ${i}`),
      "load one",
      "begin 100 one in null",
      "end 100 completed"
    ])
    expect(runningAtBegin).toBe(8)
  })

  it("refuses a use whose caller ends while it waits behind others' calls", async () => {
    const table = library({
      outer: { body: "fn.late().catch((e) => console.log(e.code)); throw new Error('gave up')" },
      late: { body: "return 1" }
    })
    const { events, functions } = table
    let release!: () => void
    const ended = new Promise<void>((resolve) => (release = resolve))
    const started: Array<unknown> = []
    const result = await table.run(
      `const outer = fn.outer().catch((e) => e.code)
       // They take every place, and don't end before the function does.
       const own = Array.from({ length: 20 }, (_, i) => tools.echo({ i }))
       return [await outer, (await Promise.all(own)).length]`,
      {
        call: async (_name, args) => (started.push(args.i), await ended),
        functions: {
          ...functions,
          end: async (...input) => {
            events.push(`${started.length} started`)
            release()
            return functions.end(...input)
          }
        }
      }
    )
    expect(result.value).toEqual(["function_failed", 20])
    expect(result.logs).toEqual(["caller_ended"])
    expect(table.loaded).toEqual(["outer"])
    expect(events).toEqual(["begin 100 outer in null", "8 started", "end 100 failed function_failed"])
    expect(started).toEqual(Array.from({ length: 20 }, (_, i) => i))
  })

  /** Ends a script that would wait for ever. */
  const soon = () => AbortSignal.timeout(10_000)

  it("tells the script of a failure while other calls wait for approval and a use waits for those", async () => {
    const table = library({ a: { body: "throw new Error('no')" }, b: { body: "return 1" } })
    const started: Array<unknown> = []
    const result = await table.run(
      "await Promise.all([fn.a(), ...Array.from({ length: 9 }, (_, i) => tools.write({ i })), fn.b()])",
      {
        names: ["write"],
        signal: soon(),
        // Held until the script is over.
        call: async (_name, args, { signal }) => {
          started.push(args.i)
          await new Promise((resolve) => signal.addEventListener("abort", resolve))
        }
      }
    )
    expect(result.error).toMatch(/^FunctionError: Error: no \(fn\.a line 1/)
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(table.loaded).toEqual(["a"])
    expect(table.events).toEqual(["begin 100 a in null", "end 100 failed function_failed"])
  })

  it("lets ends pass the uses that wait, and begins those in order", async () => {
    const table = library({ a: { body: "throw new Error('no')" }, b: { body: "return 1" }, c: { body: "return 2" } })
    const { events, functions } = table
    let release!: () => void
    const approved = new Promise<void>((resolve) => (release = resolve))
    let running = 0
    let most = 0
    const result = await table.run(
      `const a = fn.a().catch((e) => e.code)
       const early = Array.from({ length: 9 }, (_, i) => tools.write({ i }))
       const b = fn.b()
       const late = Array.from({ length: 9 }, (_, i) => tools.write({ i: 9 + i }))
       const c = fn.c()
       return [await a, await b, await c, (await Promise.all([...early, ...late])).length]`,
      {
        names: ["write"],
        signal: soon(),
        call: async (_name, args) => {
          most = Math.max(most, ++running)
          events.push(`write ${args.i}`)
          await approved
          running--
        },
        functions: {
          ...functions,
          end: async (frame, ...rest) => {
            await functions.end(frame, ...rest)
            if (frame === 100) release()
          }
        }
      }
    )
    expect(result).toEqual({ value: ["function_failed", 1, 2, 18], logs: [], images: [] })
    expect(most).toBe(8)
    const at = (event: string) => events.indexOf(event)
    // Only eight had started when it was recorded, and the ninth starts before `b`.
    expect(events.slice(0, at("end 100 failed function_failed")).filter((e) => e.startsWith("write"))).toHaveLength(8)
    expect(at("end 100 failed function_failed")).toBeLessThan(at("write 8"))
    expect(at("write 8")).toBeLessThan(at("begin 101 b in null"))
    expect(at("write 17")).toBeLessThan(at("begin 102 c in null"))
    expect(at("begin 101 b in null")).toBeLessThan(at("begin 102 c in null"))
  })

  it("refuses at once, and once, what an ended function's code asked for behind another use that waits", async () => {
    const table = library({
      outer: {
        body: `
          fn.middle().catch(() => {})
          await tools.hold({ by: "outer" })
          fn.late().catch((e) => console.log(e.code, e.message))
          throw new Error("gave up")`
      },
      middle: {
        body: `await tools.hold({ by: "middle" })
          try { await fn.deep() } catch (e) { console.log(e.code, e.message) }`
      },
      late: { body: "return 1" },
      deep: { body: "return 1" },
      b: { body: "return 'b'" }
    })
    const { events, functions } = table
    const gate = () => {
      let open!: () => void
      return { passed: new Promise<void>((resolve) => (open = resolve)), open: () => open() }
    }
    const [middleRuns, middle, outer, approved] = [gate(), gate(), gate(), gate()]
    const started: Array<unknown> = []
    let running = 0
    let most = 0
    const result = await table.run(
      `const outer = fn.outer().catch((e) => e.code)
       await tools.ready()
       const own = Array.from({ length: 10 }, (_, i) => tools.write({ i }))
       const b = fn.b()
       return [await outer, (await Promise.all(own)).length, await b]`,
      {
        names: ["hold", "ready", "write"],
        signal: soon(),
        call: async (name, args) => {
          most = Math.max(most, ++running)
          try {
            if (name === "ready") return await middleRuns.passed
            if (name === "write") {
              // The two that hold and these take every place, so `b` waits before either goes on.
              if (started.push(args.i) === 6) middle.open()
              return await approved.passed
            }
            if (args.by === "outer") return await outer.passed
            middleRuns.open()
            await middle.passed
            // Its answer goes first, so `deep` is asked for before `outer` fails.
            setTimeout(outer.open, 20)
          } finally {
            running--
          }
        },
        functions: {
          ...functions,
          end: async (frame, ...rest) => {
            await functions.end(frame, ...rest)
            if (frame !== 100) return
            events.push(`${started.length} started`)
            approved.open()
          }
        }
      }
    )
    expect(result.value).toEqual(["function_failed", 10, "b"])
    expect(result.logs.sort()).toEqual(
      ["deep", "late"].map((name) => `caller_ended fn.${name}: fn.outer ended before this could begin`)
    )
    expect(most).toBe(8)
    expect(table.loaded).toEqual(["outer", "middle", "b"])
    expect(events).toEqual([
      "begin 100 outer in null",
      "begin 101 middle in 100",
      "end 101 completed",
      "end 100 failed function_failed",
      "8 started",
      "begin 102 b in null",
      "end 102 completed"
    ])
  })

  it("refuses at once what waits only for another use to load", async () => {
    const stop = new AbortController()
    const table = library({
      outer: {
        body: `
          await tools.wait({ for: "load" })
          fn.late().catch((e) => console.log(e.code))
          tools.wait({ for: "end" }).catch(() => {})
          throw new Error("gave up")`
      },
      late: { body: "return 1" },
      b: { body: "return 1" }
    })
    let asked!: () => void
    const loading = new Promise<void>((resolve) => (asked = resolve))
    const { load } = table.functions
    const result = await table.run("await Promise.all([fn.outer(), fn.b()])", {
      signal: stop.signal,
      call: async (_name, args, context) => {
        if (args.for === "load") return loading
        await untilEnded(context)
        // `b` is still loading, so only what was said by now is in the result.
        setTimeout(() => stop.abort(), 200)
      },
      functions: {
        ...table.functions,
        load: async (fn, signal) => {
          const loaded = await load(fn, signal)
          if (fn.name === "b") await new Promise(() => asked())
          return loaded
        }
      }
    })
    expect(result).toEqual({ logs: ["caller_ended"], images: [], error: "The script was stopped" })
    expect(table.loaded).toEqual(["outer", "b"])
    expect(table.events).toEqual(["begin 100 outer in null"])
  })

  it("loads no use that waits when the script is stopped", async () => {
    const stop = new AbortController()
    const table = library({
      outer: { body: "await fn.late()" },
      late: { body: "return 1" },
      b: { body: "return 1" }
    })
    const started: Array<unknown> = []
    const result = await table.run(
      "await Promise.all([fn.outer(), ...Array.from({ length: 9 }, (_, i) => tools.write({ i })), fn.b()])",
      {
        names: ["write"],
        signal: stop.signal,
        call: async (_name, args, { signal }) => {
          if (started.push(args.i) === 8) setTimeout(() => stop.abort(), 100)
          await new Promise((resolve) => signal.addEventListener("abort", resolve))
        }
      }
    )
    // Whatever the stop let go would have gone on by now.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(result).toEqual({ logs: [], images: [], error: "The script was stopped" })
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(table.loaded).toEqual(["outer"])
    expect(table.events).toEqual(["begin 100 outer in null"])
  })

  /** A function that fails once this step of `fn.late` was asked for, and before it's answered. */
  const failsDuring = async (step: "load" | "begin") => {
    const table = library({
      outer: {
        body: `
          for (const name of ["late", "later"]) fn[name]().catch((e) => console.log(e.code, e.message))
          tools.wait({ for: "end" }).catch(() => {})
          await tools.wait({ for: "step" })
          throw new Error("gave up")`
      },
      late: { body: "await tools.echo()" },
      later: { body: "return 1" }
    })
    let asked!: () => void
    const stepAsked = new Promise<void>((resolve) => (asked = resolve))
    let over!: () => void
    const outerOver = new Promise<void>((resolve) => (over = resolve))
    const held = async (fn: JavaScriptFunction, at: "load" | "begin") => {
      if (fn.name !== "late" || at !== step) return
      asked()
      await outerOver
    }
    const { load, begin } = table.functions
    const result = await table.run("try { await fn.outer() } catch (e) { return e.code }", {
      call: async (_name, args, context) => {
        if (args.for === "step") return stepAsked
        await untilEnded(context)
        over()
      },
      functions: {
        ...table.functions,
        load: async (fn, signal) => (await held(fn, "load"), load(fn, signal)),
        begin: async (fn, parent, signal) => (await held(fn, "begin"), begin(fn, parent, signal))
      }
    })
    expect(result.value).toBe("function_failed")
    // A use that was begun hears later than one that wasn't.
    expect(result.logs.sort()).toEqual(
      ["late", "later"].map((name) => `caller_ended fn.${name}: fn.outer ended before this could begin`)
    )
    // The other one was only waiting its turn.
    expect(table.loaded).toEqual(["outer", "late"])
    return table.events
  }

  it("begins no use its caller no longer waits for", async () => {
    expect(await failsDuring("load")).toEqual(["begin 100 outer in null", "end 100 failed function_failed"])
  })

  it("doesn't run a use granted after its caller failed", async () => {
    expect(await failsDuring("begin")).toEqual([
      "begin 100 outer in null",
      "begin 101 late in 100",
      "end 101 failed caller_ended",
      "end 100 failed function_failed"
    ])
  })

  it("lets no result or error act while it's read", async () => {
    const trap = `
      const act = () => { tools.echo().catch(() => {}); fn.other().catch(() => {}) }
      const value = new Proxy({ a: 1 }, { ownKeys(target) { act(); return Reflect.ownKeys(target) } })
      const error = { get message() { act(); return "read" }, get code() { act(); return "custom" } }`
    const { run, events } = library({
      result: { body: `${trap}\nreturn value` },
      error: { body: `${trap}\nthrow error` },
      other: { body: "return 1" }
    })
    const used = await run(
      "const all = [await fn.result()]; try { await fn.error() } catch (e) { all.push(e.code) } return all"
    )
    expect(used.value).toEqual([{ a: 1 }, "custom"])
    expect((await run(`${trap}\nreturn value`)).value).toEqual({ a: 1 })
    expect((await run(`${trap}\nthrow error`)).error).toMatch(/read$/)
    expect(events).toEqual([
      "begin 100 result in null",
      "end 100 completed",
      "begin 101 error in null",
      "end 101 failed custom"
    ])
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
    checkJavaScriptFunction({ config, owner: "a", body, parameters, result, signal })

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

  it("doesn't call a function invalid because its check ran out of time", async () => {
    // Every name is looked up in the list of all of them, and nothing interrupts the compiler.
    const slow = `let ${Array.from({ length: 40_000 }, (_, i) => `_${i.toString(36)}`).join(",")}`
    const began = performance.now()
    const [first, other] = await Promise.all([
      ask(slow),
      checkJavaScriptFunction({ config, owner: "b", body: "return 1", parameters: object, signal })
    ])
    expect(first).toEqual({
      ok: false,
      reason: "unavailable",
      message: expect.stringMatching(/^The function couldn't be checked: its check ran longer than its limit of \d s$/)
    })
    expect(other).toEqual({ ok: true })
    expect(performance.now() - began).toBeLessThan(20_000)
  })

  it("can be stopped, and doesn't wait for scripts' memory", async () => {
    const stopped = { ok: false, reason: "unavailable", message: "The script was stopped" }
    expect(
      await checkJavaScriptFunction({ config, owner: "a", body: "", parameters: object, signal: AbortSignal.abort() })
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
          owner: "a",
          body: args.body as string,
          parameters: object,
          signal: context.signal
        })
      })
    })
    expect(result.value).toEqual({ ok: true })
  })
})

describe("whose turn a check is", () => {
  const live = new AbortController().signal
  it("goes from owner to owner, not through one's whole line", async () => {
    const { turn } = checkQueue({ waitMs: 1000, perOwner: 8 })
    const order: Array<string> = []
    const wait = async (owner: string, name: string) => {
      const end = await turn(owner, live)
      if (typeof end === "string") return order.push(`${name} ${end}`)
      order.push(name)
      await new Promise((resolve) => setTimeout(resolve, 2))
      end()
      end()
    }
    await Promise.all(["a1", "a2", "a3", "a4", "b1", "b2", "c1"].map((name) => wait(name[0]!, name)))
    expect(order).toEqual(["a1", "a2", "b1", "c1", "a3", "b2", "a4"])
  })

  it("bounds how many of one owner's wait, and for how long", async () => {
    const { turn } = checkQueue({ waitMs: 30, perOwner: 2 })
    const end = (await turn("a", live)) as () => void
    const stop = new AbortController()
    const waiting = [turn("a", live), turn("a", stop.signal), turn("a", live), turn("b", live)]
    stop.abort()
    expect(await Promise.all(waiting)).toEqual(["busy", "stopped", "busy", "busy"])
    expect(await turn("b", stop.signal)).toBe("stopped")
    end()
    expect(await turn("b", live)).toBeTypeOf("function")
  })
})

it("checks data against JSON Schema", () => {
  const { check: test, problem } = makeSchemas()
  const cases: Array<[unknown, Array<unknown>, Array<unknown>]> = [
    [{ type: "integer", minimum: 1, exclusiveMaximum: 5 }, [1, 4, 2.0], [0, 5, 1.5, "2", null, true]],
    [{ type: ["string", "null"] }, ["", null], [0, []]],
    [{ type: "number", multipleOf: 0.1 }, [0.3, 1, -0.7, 0], [0.35]],
    [{ multipleOf: 0.01 }, [7158295.27, 1e21, 0.07], [7158295.271, 1e-9]],
    [{ multipleOf: 1 }, [5, 1e300], [1e-9, 5.000000001, 4.999999999]],
    [{ multipleOf: 1e-7 }, [3e-7, 1], [1.5e-7]],
    [{ multipleOf: 3 }, [9, 3e20], [1e20]],
    [{ properties: { a: { $ref: "#/properties/b" }, b: { type: "string" } } }, [{ a: "x" }], [{ a: 1 }]],
    [{ prefixItems: [{ type: "string" }, { $ref: "#/prefixItems/0" }] }, [["a", "b"]], [["a", 1]]],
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
    // Plain data that only looks like a schema.
    { $ref: "#/default", default: { type: "string" } },
    { properties: { a: { $ref: "#/properties" } } },
    { $ref: "#/x-shared/a", "x-shared": { a: {} } },
    { $ref: "#/enum/0", enum: [{}] },
    { $ref: "#/$defs/a~2b", $defs: { "a~2b": {} } },
    { $ref: "#/%" },
    // No value would ever get an answer.
    { $ref: "#" },
    { anyOf: [{ type: "string" }, { $ref: "#" }] },
    { $ref: "#/$defs/a", $defs: { a: { not: { $ref: "#/$defs/b" } }, b: { if: { $ref: "#/$defs/a" } } } },
    { dependentSchemas: { a: { $ref: "#" } } },
    Array.from({ length: 200 }).reduce<object>((items) => ({ items }), {}),
    { minLength: -1 }
  ])
    expect([bad, problem(bad, "schema")]).toEqual([bad, expect.stringMatching(/^schema/)])
  expect(problem({ title: "a", "x-order": 1, format: "date", default: {} }, "schema")).toBeUndefined()
})
