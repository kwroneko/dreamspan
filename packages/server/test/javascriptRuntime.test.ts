// Agent scripts in their helper process (agent/javascript/): what a script can do, what it
// can't reach, and that every way of ending one ends its process and its calls.
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs"
import { ConfigProvider, Effect } from "effect"
import { afterEach, describe, expect, it } from "vitest"
import { makeEncoder, withinShape } from "../src/agent/javascript/data.ts"
import { admit, type Holding, retain } from "../src/agent/javascript/admission.ts"
import { fitMemory, javaScriptConfig, serverMemoryBytes } from "../src/agent/javascript/limits.ts"
import { encodeFrame, FrameReader, fromHelper } from "../src/agent/javascript/protocol.ts"
import {
  JavaScriptCallError,
  javaScriptReadiness,
  type JavaScriptOptions,
  runJavaScript
} from "../src/agent/javascript/runtime.ts"

const linux = process.platform === "linux"
const MiB = 2 ** 20

const config = { memoryMb: 256, totalMemoryMb: 4096, activeSeconds: 15 }

const run = (code: string, options: Partial<JavaScriptOptions> = {}) =>
  runJavaScript({
    config,
    code,
    signal: new AbortController().signal,
    names: ["echo", "fail", "odd-name.x"],
    call: async (name, args) => {
      if (name === "fail") throw new JavaScriptCallError("not_found", "No such note", { callId: "call-7" })
      return { callId: "call-1", text: name, data: args }
    },
    ...options
  })

const never = () => new Promise<never>(() => undefined)

/** This process's running helpers, by pid. */
const helpers = () =>
  readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        const parent = /^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]
        return (
          Number(parent) === process.pid && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("javascript/helper")
        )
      } catch {
        return false
      }
    })
    .map(Number)

afterEach(() => {
  if (linux) expect(helpers()).toEqual([])
})

describe("a script's body", () => {
  it("runs a strict async body and returns its value", async () => {
    expect(
      await run(`
        const { a, ...rest } = { a: 1, b: 2 }
        const all = await Promise.all([1, 2, 3].map(async (n) => n * a))
        for await (const n of all) rest.last = n
        console.log("sum", { n: 6 }, undefined, new Map())
        return { all, rest, strict: this === undefined, text: "é\\u2028\\"" } // no newline after`)
    ).toEqual({
      value: { all: [1, 2, 3], rest: { b: 2, last: 3 }, strict: true, text: 'é\u2028"' },
      logs: ['sum {"n":6} undefined [object Map]'],
      images: []
    })
    // No implicit result: the last expression's value isn't returned.
    expect(await run("1 + 1")).toEqual({ logs: [], images: [] })
    expect(await run("return null")).toEqual({ value: null, logs: [], images: [] })
  })

  it("starts fresh each time", async () => {
    expect((await run("globalThis.kept = 1; Array.prototype.kept = 1; return kept")).value).toBe(1)
    expect((await run("return [typeof kept, typeof [].kept]")).value).toEqual(["undefined", "undefined"])
  })

  it("uses one call's result to decide the next (spec §2)", async () => {
    const example = `
      const hits = await tools.compendium_search({ query: "chapel guard" })
      const guard = hits.data.matches.find(m => m.room === "chapel")
      if (!guard) return { found: false }
      const stat = (await tools.compendium_get({ id: guard.id })).data
      const hit = (await tools.roll_dice({ expression: "1d20+4", reason: "Guard attack" })).data
      if (hit.total < stat.targetAC) return { hit: false }
      const damage = (await tools.roll_dice({ expression: stat.damage, reason: "Guard damage" })).data
      return { hit: true, damage: damage.total }`
    const play = async (total: number) => {
      const calls: Array<unknown> = []
      const result = await run(example, {
        names: ["compendium_search", "compendium_get", "roll_dice"],
        call: async (name, args) => {
          calls.push([name, args])
          if (name === "compendium_search") return { data: { matches: [{ id: "g1", room: "chapel" }] } }
          if (name === "compendium_get") return { data: { targetAC: 12, damage: "1d6+2" } }
          return { data: { total: args.expression === "1d20+4" ? total : 5 } }
        }
      })
      return { value: result.value, calls }
    }
    const hit = await play(17)
    expect(hit.value).toEqual({ hit: true, damage: 5 })
    expect(hit.calls).toEqual([
      ["compendium_search", { query: "chapel guard" }],
      ["compendium_get", { id: "g1" }],
      ["roll_dice", { expression: "1d20+4", reason: "Guard attack" }],
      ["roll_dice", { expression: "1d6+2", reason: "Guard damage" }]
    ])
    const miss = await play(3)
    expect(miss.value).toEqual({ hit: false })
    expect(miss.calls).toHaveLength(3)
  })

  it("says where a script failed, without anything of the server's", async () => {
    const errors = await Promise.all(
      [
        "const a = 1\n  null.x",
        "const a = ;",
        "return (",
        "const f = () => { throw new RangeError('low') }\n\nf()",
        "throw 'plain'",
        "throw { a: 1 }",
        "await tools.fail()",
        "return 1 }); globalThis.x = 1; (async function () {"
      ].map(async (code) => (await run(code)).error)
    )
    expect(errors).toEqual([
      "TypeError: cannot read property 'x' of null (line 2, column 7)",
      "SyntaxError: unexpected token in expression: ';' (line 1, column 11)",
      expect.stringMatching(/^SyntaxError: .* \(line 1, column \d+\)$/),
      expect.stringMatching(/^RangeError: low \(line 1, column \d+\)$/),
      "Error: The script threw plain",
      'Error: The script threw {"a":1}',
      expect.stringMatching(/^ToolError: No such note \(line 1, column \d+\)$/),
      "SyntaxError: The script has an unmatched closing bracket"
    ])
  })
})

describe("values", () => {
  it("returns only plain data, naming what isn't", async () => {
    const cases: Array<[string, string]> = [
      ["const a = {}; a.b = [a]; return a", 'The returned value["b"][0] refers back to an object that contains it'],
      ["return { f() {} }", 'The returned value["f"] is a function'],
      ["return [1, NaN]", "The returned value[1] is NaN"],
      ["return [1, undefined]", "The returned value[1] is undefined; use null"],
      ["return 3n", "The returned value is a bigint"],
      ["return { get secret() { return 1 } }", 'The returned value["secret"] is a getter'],
      ["return { when: new Date() }", 'The returned value["when"] is not plain data ([object Date])'],
      ["return new Map()", "[object Map]"],
      ["return JSON.parse('{\"__proto__\":1}')", "isn't an allowed key"],
      ["let a = 1; for (let i = 0; i < 70; i++) a = [a]; return a", "nested more than 64 levels"],
      ["return 'x'.repeat(70000)", "larger than 65536 bytes"],
      // Three bytes each: within the limit by length, over it as UTF-8.
      ["return '猫'.repeat(30000)", "larger than 65536 bytes"]
    ]
    const errors = await Promise.all(cases.map(async ([code]) => (await run(code)).error))
    cases.forEach(([, expected], i) => expect(errors[i]).toContain(expected))
    expect((await run("return { a: undefined, b: Object.create(null) }")).value).toEqual({ b: {} })
  })

  it("checks a tool's result the same way", async () => {
    const result = await run("try { await tools.echo() } catch (e) { return [e.code, e.message] }", {
      call: async () => ({ data: { load: () => 1 } })
    })
    expect(result.value).toEqual([
      "invalid_result",
      `The tool's result["data"]["load"] is a function, which isn't valid data`
    ])
  })

  it("encodes in parts, the same as at once", () => {
    const encode = makeEncoder()
    const limits = { length: 1e6, depth: 5, nodes: 1e5 }
    const value = { a: [1, [], {}, "é\n"], skipped: undefined, b: { c: null, d: [[true]] }, "": 0 }
    const parts = (count: number) => {
      const encoding = encode.start(value, "x", limits)
      const texts: Array<string> = []
      while (!encoding.done) texts.push(encoding.next(count))
      return texts
    }
    for (const count of [1, 3, Infinity]) expect(parts(count).join("")).toBe(JSON.stringify(value))
    expect(parts(1).length).toBeGreaterThan(15)
    const large = encode.start(["x".repeat(50), "y"], "x", { ...limits, length: 40 })
    expect(() => large.next(9)).toThrow("x[0] is larger than 40 bytes of JSON")
    expect(large.oversized).toBe(true)
  })

  it("lets the server do other work while it encodes a large result", async () => {
    let turn = 0
    const seen = new Set<number>()
    let count = setImmediate(function next() {
      turn++
      count = setImmediate(next)
    })
    const rows = new Proxy(
      Array.from({ length: 200_000 }, (_, i) => ({ i })),
      {
        getOwnPropertyDescriptor: (target, key) => {
          seen.add(turn)
          return Reflect.getOwnPropertyDescriptor(target, key)
        }
      }
    )
    const result = await run("return (await tools.echo()).length", { call: async () => rows })
    clearImmediate(count)
    expect(result.value).toBe(200_000)
    expect(seen.size).toBeGreaterThan(5)
  })

  it("bounds text from the helper before parsing it", () => {
    const encode = makeEncoder()
    expect(encode({ a: [1, '],}\\"', null] }, "x", { length: 100, depth: 3, nodes: 10 })).toBe(
      '{"a":[1,"],}\\\\\\"",null]}'
    )
    expect(withinShape('{"a":["],}[[[[\\"[[["]}', { depth: 2, nodes: 5 })).toBe(true)
    expect(withinShape("[[[]]]", { depth: 2, nodes: 50 })).toBe(false)
    expect(withinShape("[1,2,3,4]", { depth: 2, nodes: 4 })).toBe(false)

    const frame = encodeFrame({ type: "call", id: 1, name: "é" }, "日本")
    const reader = new FrameReader(100)
    const bytes = Buffer.concat([frame, frame])
    const seen = [...bytes].flatMap((_, i) => [...reader.push(bytes.subarray(i, i + 1))])
    expect(seen).toEqual(Array(2).fill({ header: { type: "call", id: 1, name: "é" }, payload: "日本" }))
    // Refused from the length alone, before any of it arrives.
    expect(() => [...new FrameReader(100).push(Buffer.from([0, 0, 0, 2, 0xff, 0, 0, 0]))]).toThrow("Oversized")
    for (const bad of [null, [], "done", { type: "call", id: -1, name: "a" }, { type: "done" }, { type: "exec" }])
      expect(fromHelper(bad)).toBeUndefined()
  })
})

describe("tool calls", () => {
  it("offers exact names and passes one object", async () => {
    const result = await run(`
      const refused = async (...args) => { try { await tools.echo(...args) } catch (e) { return e.name } }
      return {
        keys: Object.keys(tools), proto: Object.getPrototypeOf(tools), frozen: Object.isFrozen(tools) && Object.isFrozen(tools.echo),
        bare: (await tools.echo()).data, odd: (await tools["odd-name.x"]({ a: 1 })).text,
        refused: [await refused("x"), await refused([1]), await refused(null), await refused({}, {}), await refused({ f() {} })],
        unknown: typeof tools.missing
      }`)
    expect(result.value).toEqual({
      keys: ["echo", "fail", "odd-name.x"],
      proto: null,
      frozen: true,
      bare: {},
      odd: "odd-name.x",
      refused: Array(5).fill("TypeError"),
      unknown: "undefined"
    })
  })

  it("lets a script handle a failure, and hides one the tool didn't describe", async () => {
    const known = await run(
      "try { await tools.fail() } catch (e) { return [e instanceof Error, e.code, e.message, e.callId] }"
    )
    expect(known.value).toEqual([true, "not_found", "No such note", "call-7"])
    const unknown = await run("try { await tools.fail() } catch (e) { return [e.code, e.message] }", {
      call: () => {
        throw new Error("ENOENT /srv/private")
      }
    })
    expect(unknown.value).toEqual(["tool_failed", "The tool failed"])
  })

  it("counts only calls that were made", async () => {
    // Refused by size in the helper alone: it's within the limit by length, but not as UTF-8.
    const result = await run(`
      const refused = []
      for (let i = 0; i < 2; i++)
        try { await tools.echo({ a: "é".repeat(600_000) }) } catch (e) { refused.push(e.message) }
      return [refused, (await tools.echo({ n: 1 })).data, (await tools.echo({ n: 2 })).data]`)
    expect(result).toEqual({
      value: [Array(2).fill("arguments is larger than 1048576 bytes of JSON"), { n: 1 }, { n: 2 }],
      logs: [],
      images: []
    })
  })

  it("ends the script on a fatal failure, whatever it catches", async () => {
    let calls = 0
    const result = await run(
      "console.log('before'); try { await tools.echo() } catch {} await tools.echo(); return 1",
      {
        call: async () => {
          calls++
          throw new JavaScriptCallError("revoked", "Access was removed", { fatal: true })
        }
      }
    )
    expect(result).toEqual({ logs: ["before"], images: [], error: "Access was removed" })
    expect(calls).toBe(1)
  })

  it("starts calls in order, at most eight at once", async () => {
    const started: Array<unknown> = []
    let now = 0
    let most = 0
    const result = await run(
      "return (await Promise.all(Array.from({ length: 30 }, (_, i) => tools.echo({ i })))).length",
      {
        call: async (_name, args) => {
          started.push(args.i)
          most = Math.max(most, ++now)
          await new Promise((resolve) => setTimeout(resolve, 5))
          now--
          return {}
        }
      }
    )
    expect(result.value).toBe(30)
    expect(started).toEqual(Array.from({ length: 30 }, (_, i) => i))
    expect(most).toBe(8)
  })

  it("refuses to end with calls still running, and cancels them", async () => {
    const signals: Array<AbortSignal> = []
    const call: JavaScriptOptions["call"] = (_name, _args, { signal }) => {
      signals.push(signal)
      return never()
    }
    expect((await run("tools.echo(); await null; return 1", { call })).error).toBe(
      "Error: The script ended before all its tool calls did; await every call. 1 unfinished tool calls were cancelled"
    )
    expect((await run("tools.echo(); throw new Error('no')", { call })).error).toMatch(/^Error: no\. 1 unfinished/)
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
  })

  it("does nothing the script left for after its end", async () => {
    let calls = 0
    const result = await run("Promise.resolve().then(() => {}).then(() => {}).then(() => tools.echo()); return 1", {
      call: async () => ++calls
    })
    expect(result.value).toBe(1)
    expect(calls).toBe(0)
  })

  it("shows only images a tool returned in this script, once each", async () => {
    const call = async () => ({ images: [{ handle: "img-1" }, { handle: "img-2" }, { handle: "img-3" }] })
    const result = await run(
      `const bad = (h) => { try { showImage(h) } catch (e) { return e.message } }
       const early = bad("img-1")
       const { images } = await tools.echo()
       showImage(images[1].handle); showImage("img-2"); showImage("img-1")
       return [early, bad("img-9"), bad(1), bad("img-3")]`,
      { call, limits: { images: 2 } }
    )
    expect(result.images).toEqual(["img-2", "img-1"])
    expect(result.value).toEqual([
      ...Array(3).fill("showImage needs the handle of an image a tool returned in this script"),
      "A script can show at most 2 images"
    ])
  })
})

describe("isolation", () => {
  it("has nothing of Node's, no modules and no timers", async () => {
    const result = await run(`
      const imported = await import("node:fs").then(() => "loaded", () => "refused")
      const names = ["process", "require", "module", "Buffer", "global", "fetch", "WebAssembly", "Worker", "setTimeout",
        "setInterval", "queueMicrotask", "XMLHttpRequest", "WebSocket", "Deno", "std", "os", "print", "eval"]
      return { imported, present: names.filter((name) => name in globalThis), zone: new Date().getTimezoneOffset() }`)
    expect(result.value).toEqual({ imported: "refused", present: [], zone: 0 })
  })

  it("can't compile strings, by any constructor", async () => {
    const result = await run(`
      const kinds = [Function, (() => {}).constructor, (async () => {}).constructor, (function* () {}).constructor,
        (async function* () {}).constructor, Map.constructor, tools.echo.constructor, console.log.constructor,
        Object.getPrototypeOf((async () => {}).constructor).constructor, Reflect.get(class {}, "constructor")]
      const attempt = (f) => { try { return typeof f() } catch (e) { return e.message } }
      const restore = () => { Object.defineProperty(Function.prototype, "constructor", { value: 1 }) }
      return [...new Set(kinds.flatMap((K) => [
        attempt(() => K("return 1")), attempt(() => new K("return 1")), attempt(() => Reflect.construct(K, ["return 1"]))
      ])), attempt(() => eval("1")), attempt(restore).includes("not configurable"), (() => {}) instanceof Function]`)
    expect(result.value).toEqual(["Code can't be compiled from strings here", "'eval' is not defined", true, true])
  })

  it("keeps working when a script replaces built-ins", async () => {
    const result = await run(`
      JSON.stringify = JSON.parse = () => "forged"
      Array.prototype.push = Array.prototype.includes = Object.getPrototypeOf = Reflect.apply = () => 0
      Object.prototype.toJSON = () => "forged"
      String.prototype.slice = Function.prototype.toString = () => "forged"
      const { data } = await tools.echo({ a: [1, "b"] })
      delete Object.prototype.toJSON
      return data`)
    expect(result).toEqual({ value: { a: [1, "b"] }, logs: [], images: [] })
  })

  it("runs the bootstrap first, with strings still compiling but no calls", async () => {
    const bootstrap = `
      const AsyncFunction = (async () => {}).constructor
      let problem
      tools.echo().catch((e) => { problem = e.message })
      const body = new AsyncFunction("args", "const r = await tools.echo({ n: args.n }); return r.data.n + 1")
      globalThis.fn = Object.freeze({ __proto__: null, next: body })
      globalThis.early = () => problem`
    let calls = 0
    const result = await run("return [await fn.next({ n: 4 }), early(), typeof Function('')]", {
      bootstrap,
      call: async (_name, data) => (calls++, { data })
    })
    expect(result.error).toMatch(/^Error: Code can't be compiled from strings here/)
    const ok = await run("return [await fn.next({ n: 4 }), early()]", { bootstrap })
    expect(ok.value).toEqual([5, "Tools can only be called while the script runs"])
    expect(calls).toBe(1)
    expect((await run("return 1", { bootstrap: "throw new Error('bad lib')" })).error).toBe("Error: bad lib")
  })

  it("takes a bootstrap of several MiB, apart from the script's own limit, and refuses more plainly", async () => {
    const data = JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ name: `tool_${i}`, help: "é".repeat(5000) })))
    const bootstrap = `globalThis.catalog = JSON.parse(${JSON.stringify(data)})`
    expect(Buffer.byteLength(bootstrap)).toBeGreaterThan(9 * MiB)
    expect((await run("return [catalog.length, catalog[999].name]", { bootstrap })).value).toEqual([1000, "tool_999"])
    expect((await run("return 1", { bootstrap: "//" + "x".repeat(16 * MiB) })).error).toBe(
      "The tool catalog is larger than 16777216 bytes; turn off some tools or servers"
    )
  })

  it.runIf(linux)("starts its process without environment, permissions, descriptors or network", async () => {
    let seen: { env: string; command: string; status: string; open: Array<string> } | undefined
    await run("await tools.echo()", {
      call: async () => {
        const [pid] = helpers()
        const read = (name: string) => readFileSync(`/proc/${pid}/${name}`, "utf8")
        const open = readdirSync(`/proc/${pid}/fd`).map((fd) => readlinkSync(`/proc/${pid}/fd/${fd}`))
        seen = { env: read("environ"), command: read("cmdline"), status: read("status"), open }
      }
    })
    expect(seen!.env.split("\0").filter(Boolean).sort()).toEqual(["LANG=C", "TZ=UTC"])
    expect(seen!.command.split("\0")).toContain("--permission")
    expect(seen!.command).not.toMatch(/allow-(child|worker|addons|wasi|fs-write)/)
    expect(
      seen!.open.filter((path) => path.startsWith("/") && !/^\/dev\/|network\.bpf \(deleted\)$/.test(path))
    ).toEqual([])
    if (existsSync("/usr/bin/setpriv")) {
      expect(seen!.status).toMatch(/^NoNewPrivs:\s+1$/m)
      if (["x64", "arm64"].includes(process.arch)) expect(seen!.status).toMatch(/^Seccomp:\s+2$/m)
    }
  })
})

describe("limits", () => {
  const quick = { limits: { activeMs: 300 } }

  it("stops a script that never yields, even if it catches everything", async () => {
    const codes = [
      "while (true) {}",
      "for (;;) { try { while (true) {} } catch {} }",
      "const again = () => Promise.resolve().then(again); await again()",
      "/^(a+)+$/.test('a'.repeat(40) + 'b')",
      "try { while (true) {} } finally { while (true) {} }"
    ]
    for (const { error } of await Promise.all(codes.map((code) => run(code, quick))))
      expect(error).toBe("The script ran longer than its limit of 0.3 s")
  })

  it("ends one the interpreter itself can't interrupt", async () => {
    // One native call over 2^53 missing elements.
    const result = await run("console.log('in'); return [].indexOf.call({ length: 2 ** 53 - 1 }, 1)", {
      limits: { activeMs: 300, elapsedMs: 1500 }
    })
    expect(result).toEqual({ logs: ["in"], images: [], error: "The script ran longer than its limit of 1.5 s" })
  })

  it("doesn't count time spent waiting for tools", async () => {
    const result = await run("await tools.echo(); return 1", {
      limits: { activeMs: 400, elapsedMs: 900 },
      call: () => new Promise((resolve) => setTimeout(resolve, 1500))
    })
    expect(result.value).toBe(1)
  })

  it("bounds memory and recursion", async () => {
    const small = { limits: { memoryBytes: 32 * MiB } }
    const outOfMemory = /ran out of memory \(limit 32 MiB\)$/
    expect((await run("const a = []; while (true) a.push({ i: a.length })", small)).error).toMatch(outOfMemory)
    expect((await run("return new Uint8ClampedArray(4096 ** 2 * 4).length", small)).error).toMatch(outOfMemory)
    const recursion = await run(
      "let d = 0; const f = () => { d++; f() }; try { f() } catch (e) { return [d > 1000, e.message] }"
    )
    expect(recursion.value).toEqual([true, "stack overflow"])
    expect((await run("(".repeat(100_000))).error).toMatch(
      /^(RangeError: The script is nested|SyntaxError: stack overflow)/
    )
  })

  it("holds typed arrays and objects to the limit too, however small", async () => {
    // Emptied before returning, or there'd be no room to.
    const kept = async (item: string, memory: number) => {
      const result = await run(
        `let all = [], n = 0; try { for (;;) { all.push(${item}); n++ } } catch {} all = null; return n`,
        { limits: { memoryBytes: memory * MiB } }
      )
      return (result.value ?? result.error) as number
    }
    const [small, large, pieces] = await Promise.all([
      kept("new Uint8Array(2 ** 20).fill(1)", 32),
      kept("new Uint8Array(2 ** 20).fill(1)", 64),
      kept("new Uint8Array(2 ** 10).fill(1)", 32)
    ])
    expect(small).toBeGreaterThan(24)
    expect(small).toBeLessThanOrEqual(32)
    expect(large).toBeGreaterThan(50)
    expect(large).toBeLessThanOrEqual(64)
    // Which allocation comes last depends on the heap's layout, and the interpreter can't survive
    // every one failing: then the script ends, saying why.
    if (typeof pieces === "number") expect(pieces).toBeLessThanOrEqual(32 * 1024)
    else expect(pieces).toBe("The script ran out of memory (limit 32 MiB)")
  })

  it("never calls or returns with text it had no room to read", async () => {
    const text = "é".repeat(200_000)
    // How much is free decides which step fails: building the text, reading it, or none.
    const outcomes = await Promise.all(
      [2, 3, 4, 5, 6, 12, 60].flatMap((free) =>
        ["return (await tools.echo({ text })).data.text.length", "return text.length > 0 && text.slice(0, 30000)"].map(
          async (end) => {
            const seen: Array<unknown> = []
            const { value, error } = await run(
              `const text = "é".repeat(200_000), all = []
               for (const size of [2 ** 20, 2 ** 16]) try { for (;;) all.push(new Uint8Array(size)) } catch {}
               all.length = Math.max(0, all.length - ${free})
               ${end}`,
              {
                limits: { memoryBytes: 32 * MiB },
                call: async (_name, args) => (seen.push(args.text), { data: args })
              }
            )
            expect(seen.every((sent) => sent === text)).toBe(true)
            return error ?? value
          }
        )
      )
    )
    const memory = "The script ran out of memory (limit 32 MiB)"
    expect(new Set(outcomes)).toEqual(new Set([memory, 200_000, text.slice(0, 30_000)]))
  })

  it("has room for the sizes maps need (spec §5)", async () => {
    const result = await run(`
      const tiles = Array.from({ length: 512 ** 2 }, (_, i) => ({ x: i % 512, y: i >> 9, terrain: "grass", cost: 1, blocked: false }))
      const image = new Uint8ClampedArray(4096 ** 2 * 4).fill(7)
      return [tiles.length, image.slice().length]`)
    expect(result.value).toEqual([262_144, 67_108_864])
  })

  it("bounds source, calls, arguments, results and output", async () => {
    expect((await run("//" + "x".repeat(262_144))).error).toBe("The script is larger than 262144 bytes")
    let calls = 0
    const many = await run("for (let i = 0; i < 9; i++) await tools.echo()", {
      limits: { calls: 5 },
      call: async () => ++calls
    })
    expect(many.error).toBe("The script made more than 5 tool calls")
    expect(calls).toBe(5)
    expect((await run("await tools.echo({ a: 'x'.repeat(2 ** 20) })")).error).toMatch(
      /^TypeError: arguments.* is larger than/
    )
    const big = await run("for (;;) await tools.echo()", {
      call: async () => "x".repeat(MiB),
      limits: { bridgeBytes: 4 * MiB }
    })
    expect(big.error).toBe("The script's tool calls and results are larger than 4194304 bytes together")
    const noisy = await run("console.log('é'.repeat(3000)); for (let i = 0; i < 5000; i++) console.log('é'); return 1")
    expect(noisy.value).toBe(1)
    const bytes = Buffer.byteLength(noisy.logs.join(""))
    expect(bytes).toBeGreaterThan(8000)
    expect(bytes).toBeLessThan(8300)
    expect(noisy.logs.at(-1)).toBe("[more output was dropped]")
    // Whole lines or nothing, wherever the limit falls, and none after the first that didn't fit.
    for (const cut of ["'é'.repeat(4096)", "'x' + '\u{1f319}'.repeat(3000)", "'x'.repeat(8192)", "'x'.repeat(8180)"])
      expect((await run(`console.log('one'); console.log(${cut}); console.log('two')`)).logs).toEqual([
        "one",
        "[more output was dropped]"
      ])
    expect((await run("for (let i = 0; i < 5000; i++) console.log(''); return 1")).logs).toHaveLength(1000)
  })

  it("carries a large result whole", async () => {
    const rows = Array.from({ length: 100_000 }, (_, i) => ({ id: i, name: `row é ${i}` }))
    const result = await run("const { data } = await tools.echo(); return [data.length, data.at(-1)]", {
      call: async () => ({ data: rows })
    })
    expect(result.value).toEqual([100_000, { id: 99_999, name: "row é 99999" }])
  })

  it("ends a script waiting for nothing", async () => {
    expect((await run("await new Promise(() => {})")).error).toBe(
      "The script is waiting for a promise that nothing will settle"
    )
  })
})

describe("stopping", () => {
  const stopped = { logs: [], images: [], error: "The script was stopped" }

  it("stops a loop and a waiting call at once", async () => {
    const loop = new AbortController()
    setTimeout(() => loop.abort(), 400)
    const began = performance.now()
    expect(await run("while (true) {}", { signal: loop.signal })).toEqual(stopped)
    expect(performance.now() - began).toBeLessThan(5000)

    const wait = new AbortController()
    let inner: AbortSignal | undefined
    const result = await run("await tools.echo()", {
      signal: wait.signal,
      call: (_name, _args, { signal }) => {
        inner = signal
        setTimeout(() => wait.abort(), 10)
        return never()
      }
    })
    expect(result).toEqual(stopped)
    expect(inner!.aborted).toBe(true)
    expect(await run("return 1", { signal: AbortSignal.abort() })).toEqual(stopped)
  })

  it.runIf(linux)("reports a helper that died, and runs the next script", async () => {
    const result = await run("await tools.echo()", {
      call: () => {
        process.kill(helpers()[0]!, "SIGKILL")
        return never()
      }
    })
    expect(result.error).toBe("The JavaScript runtime stopped unexpectedly")
    expect((await run("return 1")).value).toBe(1)
  })

  it("resolves whatever it's given", async () => {
    const crashed = { ...stopped, error: "The JavaScript runtime stopped unexpectedly" }
    expect(await run(null as never)).toEqual(crashed)
    expect(await run("return 1", { config: undefined as never })).toEqual(crashed)
  })
})

describe("memory for all scripts", () => {
  const signal = new AbortController().signal
  const ask = (bytes: number, options: Partial<Parameters<typeof admit>[0]> = {}) =>
    admit({ bytes, total: 100, queueMs: 60_000, parent: undefined, signal, ...options })
  const granted = async (request: ReturnType<typeof admit>) => {
    const result = await request
    if (typeof result === "string") throw new Error(result)
    return result
  }
  /** Whether it's settled once everything that can happen now has. */
  const waits = (request: Promise<unknown>) =>
    Promise.race([request.then(() => false), new Promise<boolean>((resolve) => setImmediate(() => resolve(true)))])

  it("never grants more than the total, first come first served", async () => {
    expect(await ask(101)).toBe("too_large")
    const first = await granted(ask(60))
    const large = ask(50)
    const small = ask(10)
    expect([await waits(large), await waits(small)]).toEqual([true, true])
    expect(await ask(50, { queueMs: 5 })).toBe("busy")
    first.release()
    first.release()
    const [second, third] = [await granted(large), await granted(small)]
    const last = ask(50)
    expect(await waits(last)).toBe(true)
    second.release()
    third.release()
    ;(await granted(last)).release()
    ;(await granted(ask(100))).release()
  })

  it("lets nested scripts go first, and passes over one that left", async () => {
    const outer = await granted(ask(40))
    const other = await granted(ask(40))
    const top = ask(20 + 1)
    const leaver = new AbortController()
    const left = ask(50, { signal: leaver.signal })
    const nested = ask(50, { parent: outer.holding })
    leaver.abort()
    expect(await left).toBe("stopped")
    expect([await waits(top), await waits(nested)]).toEqual([true, true])
    other.release()
    const inner = await granted(nested)
    expect(await waits(top)).toBe(true)
    inner.release()
    outer.release()
    ;(await granted(top)).release()
  })

  it("refuses at once what could only wait for itself", async () => {
    const chain = async (sizes: Array<number>) => {
      const all: Array<{ holding: Holding; release: () => void }> = []
      for (const bytes of sizes) all.push(await granted(ask(bytes, { parent: all.at(-1)?.holding })))
      return all
    }
    const [a, b] = await chain([40, 40])
    expect(await ask(30, { parent: b!.holding })).toBe("nested")
    // Its parent over, it's a script like any other.
    b!.release()
    a!.release()
    ;(await granted(ask(100, { parent: b!.holding }))).release()

    // Two that each fit beside their own parent, but not beside both.
    const [one, two] = [await granted(ask(40)), await granted(ask(40))]
    const first = ask(30, { parent: one.holding })
    expect(await waits(first)).toBe(true)
    expect(await ask(30, { parent: two.holding })).toBe("nested")
    expect(await waits(first)).toBe(true)
    two.release()
    ;(await granted(first)).release()
    one.release()
  })

  it("counts what's kept between scripts, leaving room for one", async () => {
    const scratch = retain(100, 60)
    const other = retain(100, 60)
    expect([scratch.resize(30), other.resize(20), other.resize(10)]).toEqual([true, false, true])
    expect(scratch.resize(NaN)).toBe(false)
    const script = await granted(ask(60))
    expect(other.resize(11)).toBe(false)
    // Kept data doesn't come free by waiting, so it counts against a script inside another.
    expect(await ask(20, { parent: script.holding })).toBe("nested")
    // What the script itself leaves behind may take its room, once its process has ended.
    expect(other.resize(41, script.holding)).toBe(false)
    expect([other.resize(11, script.holding), other.resize(10)]).toEqual([false, true])
    const next = ask(60)
    script.release()
    ;(await granted(next)).release()
    const large = ask(80)
    expect(await waits(large)).toBe(true)
    scratch.release()
    expect(scratch.resize(1)).toBe(false)
    ;(await granted(large)).release()
    other.release()
    ;(await granted(ask(100))).release()
  })

  it.runIf(linux)("holds for the processes themselves, when scripts grow after waiting", async () => {
    // Two of 128 MiB and their overhead at a time.
    const limits = { memoryBytes: 128 * MiB, totalMemoryBytes: 700 * MiB }
    let most = { helpers: 0, bytes: 0 }
    const timer = setInterval(() => {
      const sizes = helpers().map((pid) => {
        try {
          return Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) * 1024
        } catch {
          return 0
        }
      })
      most = {
        helpers: Math.max(most.helpers, sizes.length),
        bytes: Math.max(
          most.bytes,
          sizes.reduce((a, b) => a + b, 0)
        )
      }
    }, 20)
    const code = `
      await tools.echo()
      const all = []
      try { for (;;) all.push(new Uint8Array(2 ** 20).fill(1)) } catch {}
      await tools.echo()
      return all.length > 100`
    const stop = new AbortController()
    const results = await Promise.all([
      ...Array.from({ length: 4 }, () =>
        run(code, { limits, call: () => new Promise((resolve) => setTimeout(() => resolve(1), 100)) })
      ),
      run("await tools.echo()", { limits, signal: stop.signal, call: async () => (stop.abort(), never()) })
    ])
    clearInterval(timer)
    expect(results.slice(0, 4).map(({ value }) => value)).toEqual(Array(4).fill(true))
    expect(results[4]).toEqual({ logs: [], images: [], error: "The script was stopped" })
    expect(most.helpers).toBe(2)
    expect(most.bytes).toBeGreaterThan(300 * MiB)
    expect(most.bytes).toBeLessThan(700 * MiB)
  })

  it("runs a script inside another, or says at once that there's no room", async () => {
    const outer = (totalMemoryMb: number) => {
      const small = { memoryMb: 64, totalMemoryMb, activeSeconds: 15 }
      return run("try { return (await tools.echo()).data } catch (e) { return e.message }", {
        config: small,
        call: async (_name, _args, { signal, invocation }) => {
          const inner = await run("return 'inner'", { config: small, signal, parent: invocation })
          return { data: inner.value ?? inner.error }
        }
      })
    }
    expect((await outer(512)).value).toBe("inner")
    const began = performance.now()
    expect((await outer(500)).value).toMatch(/^This script can't run while the script that started this work waits/)
    expect(performance.now() - began).toBeLessThan(15_000)
    // Side by side, each inner one short of room while both outer ones wait: one gives way.
    const both = (await Promise.all([outer(600), outer(600)])).map(({ value }) => value as string)
    expect(both).toContain("inner")
    expect((await run("return 1", { config: { ...config, totalMemoryMb: 300 } })).error).toMatch(
      /has no room for one script$/
    )
  })
})

describe("starting", () => {
  it("answers whether scripts can run, from memory after the first time", async () => {
    const [first, again] = await Promise.all([javaScriptReadiness(config), javaScriptReadiness(config)])
    expect(first.available).toBe(true)
    expect(again).toBe(first)
    expect(await javaScriptReadiness({ ...config, totalMemoryMb: 300 })).toMatchObject({ available: false })
  })

  it.runIf(linux)("survives having no descriptors to spare, and recovers", () => {
    const runtime = new URL("../src/agent/javascript/runtime.ts", import.meta.url).href
    // In a process of its own, whose limit it reaches.
    const code = `
      import { closeSync, openSync, readdirSync } from "node:fs"
      const { javaScriptReadiness, runJavaScript } = await import(${JSON.stringify(runtime)})
      const config = { memoryMb: 64, totalMemoryMb: 1024, activeSeconds: 15 }
      const run = async () => {
        const { value, error } = await runJavaScript({
          config, code: "return 1", names: [], call: async () => 1, signal: new AbortController().signal
        })
        return value ?? error
      }
      const taken = []
      const take = () => { try { for (;;) taken.push(openSync("/dev/null", "r")) } catch {} }
      const free = (count) => { for (const fd of taken.splice(0, count)) closeSync(fd) }
      const seen = {}
      take()
      seen.probe = await run()
      free(Infinity)
      seen.ready = await javaScriptReadiness(config)
      const open = readdirSync("/proc/self/fd").length
      take()
      seen.launch = await run()
      seen.few = []
      for (let i = 0; i < 24; i++) { free(1); seen.few.push(await run()) }
      free(Infinity)
      seen.again = [await run(), await javaScriptReadiness(config)]
      seen.leaked = readdirSync("/proc/self/fd").length - open
      console.log("RESULT " + JSON.stringify(seen))`
    const child = spawnSync(
      "/bin/sh",
      ["-c", 'ulimit -n 128 && exec "$0" --input-type=module -e "$1"', process.execPath, code],
      { encoding: "utf8", timeout: 25_000 }
    )
    expect(child.stderr).toBe("")
    expect(child.status).toBe(0)
    const seen = JSON.parse(/^RESULT (.*)$/m.exec(child.stdout)![1]!)
    const unavailable = "JavaScript isn't available on this server: its process couldn't start"
    expect(seen).toMatchObject({ probe: unavailable, launch: unavailable, leaked: 0 })
    expect(new Set(seen.few)).toEqual(new Set([unavailable, 1]))
    // The shortage said nothing about what the system supports.
    expect(seen.ready.available).toBe(true)
    if (existsSync("/usr/bin/setpriv")) expect(seen.ready.protection).not.toBe("node-permissions")
    expect(seen.again).toEqual([1, seen.ready])
    expect(child.stdout).toContain("couldn't start: EMFILE")
  })
})

it("reads the operator's limits", () => {
  const read = (env: Record<string, string>) =>
    Effect.runSyncExit(javaScriptConfig.parse(ConfigProvider.fromEnv({ env })))
  expect(
    read({ JAVASCRIPT_MEMORY_MB: "64", JAVASCRIPT_ACTIVE_SECONDS: "5", JAVASCRIPT_TOTAL_MEMORY_MB: "900" })
  ).toMatchObject({
    _tag: "Success",
    value: { memoryMb: 64, activeSeconds: 5, totalMemoryMb: 900 }
  })
  expect(read({})).toMatchObject({ _tag: "Success", value: { activeSeconds: 15 } })
  expect(read({ JAVASCRIPT_TOTAL_MEMORY_MB: "400" })).toMatchObject({ value: { memoryMb: 208, totalMemoryMb: 400 } })
  expect(read({ JAVASCRIPT_MEMORY_MB: "9000" })._tag).toBe("Failure")
  expect(read({ JAVASCRIPT_TOTAL_MEMORY_MB: "200" })._tag).toBe("Failure")
  const impossible = read({ JAVASCRIPT_MEMORY_MB: "256", JAVASCRIPT_TOTAL_MEMORY_MB: "400" })
  expect(JSON.stringify(impossible)).toContain("JAVASCRIPT_MEMORY_MB=256 needs 448")
})

it("sizes memory by what the server has, container limits included", () => {
  const GiB = 1024 * MiB
  expect(serverMemoryBytes(0, 8 * GiB)).toBe(8 * GiB)
  expect(serverMemoryBytes(2 ** 64, 8 * GiB)).toBe(8 * GiB)
  expect(serverMemoryBytes(GiB, 8 * GiB)).toBe(GiB)
  expect([64, 4, 1, 0.75, 0.25].map((size) => fitMemory({}, size * GiB))).toEqual([
    { memoryMb: 256, totalMemoryMb: 2048 },
    { memoryMb: 256, totalMemoryMb: 1024 },
    { memoryMb: 256, totalMemoryMb: 512 },
    { memoryMb: 192, totalMemoryMb: 384 },
    { memoryMb: 16, totalMemoryMb: 208 }
  ])
  expect(fitMemory({ memoryMb: 1024 }, GiB)).toEqual({ memoryMb: 1024, totalMemoryMb: 1216 })
  expect(fitMemory({ memoryMb: 256, totalMemoryMb: 447 }, 64 * GiB)).toBeUndefined()
})
