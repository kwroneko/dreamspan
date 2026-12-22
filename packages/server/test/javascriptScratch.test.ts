// `scratch`, the JSON an agent keeps between its scripts (agent/javascript/scratch.ts): what a
// script can keep, when it's kept, what the caller and the model are told, and that no failed,
// cleared or other actor's script changes or sees it.
import { describe, expect, it } from "vitest"
import { DATA_SHAPE } from "../src/agent/javascript/data.ts"
import { isCompactJson } from "../src/agent/javascript/jsonCheck.ts"
import { fromHelper } from "../src/agent/javascript/protocol.ts"
import { JavaScriptCallError, type JavaScriptOptions, runJavaScript } from "../src/agent/javascript/runtime.ts"
import {
  scratchNote,
  type ScratchReport,
  type ScratchResetReason,
  scratchResetNote,
  ScratchStore
} from "../src/agent/javascript/scratch.ts"
import { SCRATCH_KEYS, ScratchDraft } from "../src/agent/javascript/scratchData.ts"
import { scratchMemory } from "../src/agent/javascript/scratchMemory.ts"

const MiB = 2 ** 20

const run = (scratch: ScratchStore | undefined, code: string, options: Partial<JavaScriptOptions> = {}) =>
  runJavaScript({
    code,
    signal: new AbortController().signal,
    names: ["echo"],
    call: async (_name, args) => ({ data: args }),
    ...(scratch && { scratch }),
    ...options
  })

/** As a caller whose step went well. */
const step = async (store: ScratchStore, code: string, options: Partial<JavaScriptOptions> = {}) => {
  const result = await run(store, code, options)
  return { ...result, scratch: store.publish(result.scratch!) }
}

const kept = (store: ScratchStore) =>
  Object.fromEntries(store.inspect().entries.map(({ key }) => [key, JSON.parse(store.inspectValue(key)!.text)]))

const nothing = { outcome: "none", read: [], missing: [], changes: [] }

describe("in a script", () => {
  it("keeps copies between fresh scripts, without waiting", async () => {
    const store = new ScratchStore()
    const first = await step(
      store,
      `const rows = [{ id: 1 }]
       const set = scratch.set("rows", rows)
       rows[0].id = 2
       const copy = scratch.get("rows")
       copy.push(3)
       scratch.set("nothing", null)
       globalThis.left = 1
       return [set === undefined, scratch.get("rows"), scratch.get("nothing"), scratch.keys()]`
    )
    expect(first.value).toEqual([true, [{ id: 1 }], null, ["nothing", "rows"]])
    expect(first.scratch).toEqual({
      outcome: "committed",
      read: [],
      missing: [],
      changes: [
        { key: "rows", action: "added", bytes: 14 },
        { key: "nothing", action: "added", bytes: 11 }
      ]
    })
    const second = await step(
      store,
      `const had = [scratch.delete("nothing"), scratch.delete("nothing"), scratch.keys(), typeof left]
       scratch.set("rows", scratch.get("rows").length)
       return had`
    )
    expect(second.value).toEqual([true, false, ["rows"], "undefined"])
    expect(second.scratch).toEqual({
      outcome: "committed",
      read: [{ key: "rows", bytes: 14 }],
      missing: [],
      changes: [
        { key: "nothing", action: "deleted", bytes: 11 },
        { key: "rows", action: "replaced", bytes: 5 }
      ]
    })
    expect(kept(store)).toEqual({ rows: 1 })
  })

  it("tells a missing key from a kept null, and reports it", async () => {
    const store = new ScratchStore()
    await step(store, "scratch.set('empty', null)")
    const result = await step(store, "return [scratch.get('empty') === null, scratch.get('rows') === undefined]")
    expect(result.value).toEqual([true, true])
    expect(result.scratch).toEqual({ ...nothing, read: [{ key: "empty", bytes: 9 }], missing: ["rows"] })
    expect(scratchNote(result.scratch)).toBe('Not in scratch when this script asked: "rows".')
  })

  it("doesn't call a key missing that the script then kept", async () => {
    const store = new ScratchStore()
    const { scratch } = await step(store, "scratch.get('other'); if (!scratch.get('rows')) scratch.set('rows', [1])")
    // Steps still tells that it was missing.
    expect(scratch).toMatchObject({ outcome: "committed", missing: ["other", "rows"] })
    expect(scratchNote(scratch)).toBe('Not in scratch when this script asked: "other".')
    store.clear("edited")
    const { scratch: dropped } = await run(store, "if (!scratch.get('rows')) scratch.set('rows', [1])")
    const { reset: _, ...unreset } = store.discard(dropped!)
    expect(scratchNote(unreset)).toBe(
      "Not in scratch when this script asked: \"rows\".\nThis script's changes to scratch weren't kept, because it failed."
    )
  })

  it("takes any key as plain text", async () => {
    const store = new ScratchStore()
    const keys = ["__proto__", "constructor", "a\u0000b", "\ud800", "\ud801", 'é猫\n"', "k".repeat(200)]
    const list = JSON.stringify(keys)
    await step(store, `for (const key of ${list}) scratch.set(key, [key])`)
    const result = await step(store, `return ${list}.map((key) => scratch.get(key)[0] === key)`)
    expect(result.value).toEqual(keys.map(() => true))
    expect(store.inspect().entries.map(({ key }) => key)).toEqual([...keys].sort())
  })

  it("refuses what isn't plain JSON, leaving the old value", async () => {
    const store = new ScratchStore()
    const result = await step(
      store,
      `scratch.set("a", 1)
       const problem = (f) => { try { f() } catch (e) { return e.name + ": " + e.message } }
       const loop = {}; loop.loop = loop
       return [problem(() => scratch.set("a", { f() {} })), problem(() => scratch.set("a", Promise.resolve(1))),
         problem(() => scratch.set("a", loop)), problem(() => scratch.set("a")), problem(() => scratch.set("a", NaN)),
         problem(() => scratch.set({ a: 1 })), problem(() => scratch.set("", 1)), problem(() => scratch.get("k".repeat(201))),
         scratch.get("a"), Object.isFrozen(scratch) && Object.isFrozen(scratch.set)]`
    )
    const badKey = "TypeError: A scratch key is a string of 1 to 200 characters"
    expect(result.value).toEqual([
      `TypeError: scratch["a"]["f"] is a function, which isn't valid data`,
      expect.stringContaining('scratch["a"] is not plain data ([object Promise])'),
      `TypeError: scratch["a"]["loop"] refers back to an object that contains it`,
      `TypeError: scratch["a"] is undefined; use null`,
      `TypeError: scratch["a"] is NaN, which isn't valid data`,
      badKey,
      badKey,
      badKey,
      1,
      true
    ])
  })

  it("is absent without a store, and closed before and after the script", async () => {
    const without = await run(undefined, "return typeof scratch")
    expect(without).toEqual({ value: "undefined", logs: [], images: [] })
    const store = new ScratchStore()
    const early = await step(store, "return problem", {
      bootstrap: "globalThis.problem = ''; try { scratch.set('a', 1) } catch (e) { problem = e.message }"
    })
    expect(early.value).toBe("scratch can only be used while the script runs")
    // A trap that runs while the returned value is encoded.
    const late = await run(store, "return new Proxy({}, { ownKeys() { scratch.set('late', 1); return [] } })")
    expect(late.error).toMatch(/^Error: scratch can only be used while the script runs/)
    expect(kept(store)).toEqual({})
  })

  it("keeps working when a script replaces built-ins", async () => {
    const store = new ScratchStore()
    const result = await step(
      store,
      `JSON.stringify = JSON.parse = () => "forged"
       Object.prototype.toJSON = String.prototype.toJSON = () => "forged"
       scratch.set("a", { b: "c" })
       delete Object.prototype.toJSON
       return scratch.get("a")`
    )
    expect(result.value).toEqual({ b: "c" })
    expect(kept(store)).toEqual({ a: { b: "c" } })
  })
})

describe("limits", () => {
  it("bounds keys and values together, as UTF-8, without losing what fits", async () => {
    const store = new ScratchStore({ maxBytes: 1000 })
    const result = await step(
      store,
      `const problem = (f) => { try { f() } catch (e) { return e.name + ": " + e.message } }
       scratch.set("a", "x".repeat(500))
       const over = [problem(() => scratch.set("b", "x".repeat(496))), problem(() => scratch.set("é", "猫".repeat(200)))]
       scratch.set("b", "x".repeat(494)) // 503 + 497 bytes
       over.push(problem(() => scratch.set("c", 1)))
       scratch.set("a", 1)
       return [over, scratch.keys()]`
    )
    const over = (bytes: number) =>
      `RangeError: scratch holds at most 1000 bytes with its keys, and this would make ${bytes}; delete keys or keep less`
    expect(result.value).toEqual([
      [over(1002), over(1107), over(1002)],
      ["a", "b"]
    ])
    expect(store.inspect()).toEqual({
      bytes: 499,
      maxBytes: 1000,
      entries: [
        { key: "a", bytes: 2 },
        { key: "b", bytes: 497 }
      ]
    })
  })

  it("bounds the number of keys, and names at most 50 of each kind", async () => {
    const store = new ScratchStore()
    const many = await step(
      store,
      `let problem
       try { for (let i = 0; ; i++) { scratch.get("no" + i); scratch.set("k" + i, i) } } catch (e) { problem = e.message }
       return [problem, scratch.keys().length]`
    )
    expect(many.value).toEqual([`scratch holds at most ${SCRATCH_KEYS} keys`, SCRATCH_KEYS])
    expect([many.scratch.changes.length, many.scratch.missing.length, many.scratch.truncated]).toEqual([50, 50, true])
    expect(store.inspect().entries).toHaveLength(SCRATCH_KEYS)
    // A failed script's list is cut the same way.
    const failed = await step(store, "for (const key of scratch.keys()) scratch.delete(key); throw new Error('no')")
    expect([failed.scratch.outcome, failed.scratch.changes.length, failed.scratch.truncated]).toEqual([
      "discarded",
      50,
      true
    ])
    expect(store.inspect().entries).toHaveLength(SCRATCH_KEYS)
  })

  it("carries 16 MiB both ways, and charges reading it to the script's memory", async () => {
    const store = new ScratchStore()
    const written = await step(
      store,
      `const row = { id: 1, name: "x".repeat(1000) }
       for (let i = 0; i < 4; i++) scratch.set("rows" + i, Array.from({ length: 4000 }, () => row))`
    )
    expect(written.error).toBeUndefined()
    expect(store.inspect().bytes).toBeGreaterThan(15 * MiB)
    const read = await step(store, "return scratch.keys().map((key) => scratch.get(key).length)")
    expect(read.value).toEqual([4000, 4000, 4000, 4000])
    const small = await step(store, "const all = []; for (;;) all.push(scratch.get('rows0'))", {
      limits: { memoryBytes: 32 * MiB }
    })
    expect(small.error).toMatch(/ran out of memory \(limit 32 MiB\)$/)
  })

  it("counts what stores hold between scripts in the memory budget", async () => {
    const before = scratchMemory.bytes
    const store = new ScratchStore({ maxBytes: 2 * MiB })
    const { scratch } = await run(store, `scratch.set("a", "x".repeat(${MiB}))`)
    const held = scratchMemory.bytes - before
    expect(held).toBeGreaterThan(MiB)
    expect(held).toBeLessThan(MiB + 2048)
    store.publish(scratch!)
    expect(scratchMemory.bytes - before).toBe(held)

    // Room for two helpers, but not beside this store too.
    const limits = { memoryBytes: 64 * MiB, totalMemoryBytes: 288 * MiB + before, queueMs: 20_000 }
    const busy = new AbortController()
    let started!: () => void
    const running = new Promise<void>((resolve) => (started = resolve))
    const first = run(undefined, "await tools.echo(); while (true) {}", {
      limits,
      signal: busy.signal,
      call: async () => started()
    })
    await running
    const refused = await run(undefined, "return 1", { limits: { ...limits, queueMs: 100 } })
    expect(refused.error).toMatch(/too many scripts/)
    const second = run(undefined, "return 1", { limits })
    store.clear("ended")
    expect(scratchMemory.bytes).toBe(before)
    expect((await second).value).toBe(1)
    busy.abort()
    await first
  })

  it("counts in the memory budget", async () => {
    // Room for one helper of this size, but not with two times 16 MiB more.
    const limits = { memoryBytes: 64 * MiB, totalMemoryBytes: 300 * MiB + scratchMemory.bytes, queueMs: 100 }
    const busy = new AbortController()
    const first = run(undefined, "while (true) {}", { limits, signal: busy.signal })
    expect((await run(undefined, "return 1", { limits })).value).toBe(1)
    const refused = await run(new ScratchStore(), "return 1", { limits })
    expect(refused).toEqual({ logs: [], images: [], error: expect.stringMatching(/too many scripts/) })
    busy.abort()
    await first
  })
})

describe("keeping changes", () => {
  it("keeps nothing of a script that failed, however it ended", async () => {
    const store = new ScratchStore()
    await step(store, "scratch.set('rows', 'old')")
    const change = "scratch.get('rows'); scratch.set('rows', 'new'); scratch.set('more', 1); "
    const endings = [
      "throw new Error('no')",
      "while (true) {}",
      "return () => {}",
      "await new Promise(() => {})",
      "const a = []; while (true) a.push({ i: a.length })"
    ]
    const results = await Promise.all(
      endings.map((ending) => step(store, change + ending, { limits: { activeMs: 1000, memoryBytes: 32 * MiB } }))
    )
    for (const { error, scratch } of results) {
      expect(error).toBeDefined()
      expect(scratch).toEqual({
        outcome: "discarded",
        discarded: "failed",
        read: [{ key: "rows", bytes: 9 }],
        missing: [],
        changes: [
          { key: "rows", action: "replaced", bytes: 9 },
          { key: "more", action: "added", bytes: 5 }
        ]
      })
    }
    expect(scratchNote(results[0]!.scratch)).toBe("This script's changes to scratch weren't kept, because it failed.")
    expect(kept(store)).toEqual({ rows: "old" })
  })

  it("says what a stopped script had done when it last waited", async () => {
    const store = new ScratchStore()
    const stop = new AbortController()
    const { scratch } = await step(store, "scratch.set('a', 1); await tools.echo(); return 1", {
      signal: stop.signal,
      call: () => {
        setTimeout(() => stop.abort(), 200)
        return new Promise(() => undefined)
      }
    })
    expect(scratch).toEqual({
      ...nothing,
      outcome: "discarded",
      discarded: "failed",
      changes: [{ key: "a", action: "added", bytes: 2 }],
      partial: true
    })
    expect(kept(store)).toEqual({})
  })

  it("tells what a script did before a call that ends it at once, and says so once", async () => {
    const seen: Array<boolean> = []
    class Watched extends ScratchStore {
      override begin() {
        const session = super.begin()
        const observe = (text: string, final: boolean) => {
          seen.push(final)
          return session.observe(text, final)
        }
        return { ...session, observe }
      }
    }
    const fatal = async () => {
      throw new JavaScriptCallError("stopped", "Refused", { fatal: true })
    }
    const { error, scratch } = await step(new Watched(), "scratch.set('a', 1); await tools.echo()", { call: fatal })
    expect(error).toBe("Refused")
    expect(scratch).toMatchObject({
      outcome: "discarded",
      partial: true,
      changes: [{ key: "a", action: "added", bytes: 2 }]
    })

    seen.length = 0
    await step(
      new Watched(),
      "scratch.set('a', 1); for (let i = 0; i < 3; i++) { await tools.echo(); scratch.set('a', 2) }"
    )
    expect(seen).toEqual([false, true])
  })

  it("doesn't claim that a script ended from outside changed nothing", async () => {
    const stop = new AbortController()
    const { scratch } = await step(new ScratchStore(), "await tools.echo(); scratch.set('a', 1); while (true) {}", {
      signal: stop.signal,
      call: async () => void setTimeout(() => stop.abort(), 200)
    })
    expect(scratch).toEqual({ ...nothing, outcome: "discarded", discarded: "failed", partial: true })
    expect(scratchNote(scratch)).toBe("Any changes this script made to scratch weren't kept, because it failed.")
  })

  it("waits for the caller to publish or discard", async () => {
    const store = new ScratchStore()
    const { scratch: report } = await run(store, "scratch.set('a', 1)")
    expect(report!.outcome).toBe("pending")
    expect(kept(store)).toEqual({})
    expect(store.publish(report!).outcome).toBe("committed")
    expect(kept(store)).toEqual({ a: 1 })

    const { scratch: dropped } = await run(store, "scratch.set('a', 2)")
    expect(store.discard(dropped!)).toMatchObject({ outcome: "discarded", discarded: "failed" })
    expect(store.publish(dropped!).outcome).toBe("discarded")
    expect(kept(store)).toEqual({ a: 1 })
    // No values anywhere in what a step would record.
    await step(store, "scratch.set('secret', 'the vault code')")
    const { scratch: read } = await step(store, "scratch.get('secret'); scratch.delete('secret')")
    expect(JSON.stringify(read)).not.toContain("vault")
  })

  it("never writes over a reset or another script's changes", async () => {
    const store = new ScratchStore()
    await step(store, "scratch.set('a', 1)")
    // Cleared while the script runs, and between its end and publishing.
    const during = await run(store, "await tools.echo(); scratch.set('a', scratch.get('a') + 1)", {
      call: async () => void store.clear("permissions")
    })
    expect(during.scratch).toMatchObject({ outcome: "discarded", discarded: "cleared" })
    expect(scratchNote(store.publish(during.scratch!))).toBe(
      "This script's changes to scratch weren't kept, because it was cleared meanwhile."
    )
    const before = await run(store, "scratch.set('b', 1)")
    store.clear("stopped")
    expect(store.publish(before.scratch!)).toMatchObject({ outcome: "discarded", discarded: "cleared" })
    expect(kept(store)).toEqual({})

    const [one, two] = await Promise.all([run(store, "scratch.set('c', 1)"), run(store, "scratch.set('d', 1)")])
    const outcomes = [store.publish(one.scratch!), store.publish(two.scratch!)].map(({ outcome }) => outcome)
    expect(outcomes.sort()).toEqual(["committed", "discarded"])
    expect(Object.keys(kept(store))).toHaveLength(1)
  })

  it("doesn't start a script whose store was cleared while it waited for its turn", async () => {
    const store = new ScratchStore()
    await step(store, "scratch.set('a', 1)")
    const limits = { memoryBytes: 64 * MiB, totalMemoryBytes: 64 * MiB }
    const busy = new AbortController()
    const first = run(undefined, "while (true) {}", { limits, signal: busy.signal })
    let called = false
    const waiting = run(store, "await tools.echo(); scratch.set('a', 2)", { limits, call: async () => (called = true) })
    store.clear("permissions")
    busy.abort()
    await first
    expect(await waiting).toEqual({ logs: [], images: [], error: expect.stringMatching(/cleared while it waited$/) })
    expect([called, kept(store)]).toEqual([false, {}])
    expect((await step(store, "return 1")).scratch.reset).toEqual({ reason: "permissions", keys: 1 })
  })

  it("doesn't start one whose store was cleared while its process started", async () => {
    let looks = 0
    class Cleared extends ScratchStore {
      override get generation() {
        const now = super.generation
        // The second look is the last before the process starts.
        if (++looks === 2) queueMicrotask(() => this.clear("edited"))
        return now
      }
    }
    const store = new Cleared()
    let called = false
    const result = await run(store, "await tools.echo()", { call: async () => (called = true) })
    expect(result).toEqual({ logs: [], images: [], error: expect.stringMatching(/cleared while it waited$/) })
    expect([looks, called]).toEqual([3, false])
    expect((await step(store, "return 1")).scratch.reset).toEqual({ reason: "edited", keys: 0 })
  })

  const draft = (store: ScratchStore, key: string) => {
    const session = store.begin()
    expect(session.write(key, "1")).toBe(true)
    expect(session.observe(JSON.stringify({ read: [], missing: [], changed: [[key, key.length + 1]] }), true)).toBe(
      true
    )
    return session.finish(true)
  }

  it("answers for each report, whatever others did and however often it's asked", () => {
    const store = new ScratchStore()
    const [a, b, c] = [draft(store, "a"), draft(store, "b"), draft(store, "c")]
    const late = store.begin()
    late.write("d", "1")
    late.observe('{"read":[],"missing":[],"changed":[["d",2]]}', true)
    // The first published wins, not the last that ended.
    expect(store.discard(c)).toMatchObject({ outcome: "discarded", discarded: "failed" })
    expect(store.publish(a).outcome).toBe("committed")
    expect(late.finish(true)).toMatchObject({ outcome: "discarded", discarded: "superseded" })
    for (let i = 0; i < 2; i++) {
      expect(store.publish(a).outcome).toBe("committed")
      expect(store.discard(a).outcome).toBe("committed")
      expect(store.publish(b)).toMatchObject({ outcome: "discarded", discarded: "superseded" })
      expect(store.publish(c)).toMatchObject({ outcome: "discarded", discarded: "failed" })
    }
    expect(kept(store)).toEqual({ a: 1 })

    const other = new ScratchStore()
    const mine = draft(store, "e")
    expect(other.publish(mine)).toMatchObject({ outcome: "discarded", discarded: "foreign" })
    expect(store.publish(mine).outcome).toBe("committed")
    const cleared = draft(store, "f")
    store.clear("edited")
    expect(store.publish(cleared)).toMatchObject({ outcome: "discarded", discarded: "cleared" })
    expect(store.publish(a).outcome).toBe("committed")
    expect(kept(store)).toEqual({})
  })

  it("holds on to only a few changes nobody publishes", () => {
    const before = scratchMemory.bytes
    const store = new ScratchStore()
    const reports = Array.from({ length: 6 }, () => draft(store, "a"))
    const four = scratchMemory.bytes - before
    reports.push(draft(store, "a"))
    expect(scratchMemory.bytes - before).toBe(four)
    expect(store.publish(reports[2]!)).toMatchObject({ outcome: "discarded", discarded: "expired" })
    expect(store.publish(reports[3]!).outcome).toBe("committed")
    expect(store.publish(reports[4]!)).toMatchObject({ discarded: "superseded" })
    expect(scratchMemory.bytes - before).toBe(four / 4)
    store.clear("ended")
    expect(scratchMemory.bytes).toBe(before)
  })

  it("keeps each store to itself", async () => {
    const [writer, dm] = [new ScratchStore(), new ScratchStore()]
    await Promise.all([step(writer, "scratch.set('who', 'writer')"), step(dm, "scratch.set('who', 'dm')")])
    const read = "return [scratch.keys(), scratch.get('who') ?? null]"
    expect((await step(writer, read)).value).toEqual([["who"], "writer"])
    // A child agent's script, run by its parent's.
    const child = new ScratchStore()
    const parent = await step(dm, "return [(await tools.echo()).data, scratch.get('who')]", {
      call: async () => ({ data: (await step(child, `scratch.set('mine', 1); ${read}`)).value ?? null })
    })
    expect(parent.value).toEqual([[["mine"], null], "dm"])
    // One store's report means nothing to another.
    const { scratch } = await run(writer, "scratch.set('who', 'nobody')")
    expect(dm.publish(scratch!)).toMatchObject({ outcome: "discarded", discarded: "foreign" })
    writer.clear("ended")
    expect(kept(dm)).toEqual({ who: "dm" })
  })
})

describe("resets", () => {
  it("tells what was lost until the model has heard it", async () => {
    const store = new ScratchStore()
    expect(store.reset).toBeUndefined()
    await step(store, "scratch.set('a', 1); scratch.set('b', 2)")
    expect(store.clear("stopped")).toEqual({ reason: "stopped", keys: 2 })
    // A second reset before any script still counts what the first one lost.
    expect(store.clear("edited")).toEqual({ reason: "edited", keys: 2 })
    expect(store.inspect()).toEqual({ bytes: 0, maxBytes: 16 * MiB, entries: [], reset: store.reset })
    expect(store.inspectValue("a")).toBeUndefined()

    const next = await step(store, "return scratch.get('a') ?? null")
    expect(next.scratch).toEqual({ ...nothing, missing: ["a"], reset: { reason: "edited", keys: 2 } })
    expect(scratchNote(next.scratch)).toBe(
      'scratch was cleared because an earlier step was edited. 2 kept keys are gone.\nNot in scratch when this script asked: "a".'
    )
    // That script's step was stopped, so the model never saw it; then another reset.
    expect((await step(store, "scratch.set('c', 1)")).scratch.reset).toEqual({ reason: "edited", keys: 2 })
    expect(store.clear("edited")).toEqual({ reason: "edited", keys: 3 })
    store.acknowledge(next.scratch)
    const told = await step(store, "return 1")
    expect(told.scratch.reset).toEqual({ reason: "edited", keys: 3 })
    store.acknowledge(told.scratch)
    expect((await step(store, "return 1")).scratch).toEqual(nothing)
    expect(store.reset).toEqual({ reason: "edited", keys: 3 })
    expect(store.clear("stopped")).toEqual({ reason: "stopped", keys: 0 })
  })

  it("knows a store that replaces a lost one, and is quiet when nothing was", async () => {
    const store = new ScratchStore({ after: "restarted" })
    const { scratch } = await step(store, "scratch.set('a', 1)")
    expect(scratch.reset).toEqual({ reason: "restarted", keys: null })
    expect(scratchNote(scratch)).toBe("scratch was cleared because the server restarted. Anything kept before is gone.")
    const reasons: Array<ScratchResetReason> = ["ended", "stopped", "resumed", "edited", "permissions", "restarted"]
    for (const reason of reasons) {
      expect(scratchResetNote({ reason, keys: 1 })).toMatch(/^scratch was cleared because .+\. 1 kept key is gone\.$/)
      expect(scratchResetNote(new ScratchStore().clear(reason))).toBeUndefined()
    }
  })

  it("names only a few keys to the model", () => {
    const report: ScratchReport = { ...nothing, outcome: "none", missing: ["k".repeat(200), "b", "c", "d", "e", "f"] }
    expect(scratchNote(report)).toBe(
      `Not in scratch when this script asked: "${"k".repeat(60)}…", "b", "c", "d", "e" and 1 more.`
    )
  })
})

it("cuts a value shown on demand", async () => {
  const store = new ScratchStore()
  await step(store, "scratch.set('rows', [1, 2, 3])")
  expect(store.inspectValue("rows")).toEqual({ text: "[1,2,3]", truncated: false })
  expect(store.inspectValue("rows", 3)).toEqual({ text: "[1,", truncated: true })
})

describe("what the helper claims", () => {
  it("is checked before it counts", () => {
    const store = new ScratchStore({ maxBytes: 20 })
    const seed = store.begin()
    expect(seed.write("kept", "12345")).toBe(true)
    expect(seed.observe('{"read":[],"missing":[],"changed":[["kept",9]]}', true)).toBe(true)
    expect(seed.settled()).toBe(true)
    store.publish(seed.finish(true))
    expect(kept(store)).toEqual({ kept: 12345 })

    const activity = (read: Array<unknown>, missing: Array<unknown>, changed: Array<unknown>) =>
      store.begin().observe(JSON.stringify({ read, missing, changed }), false)
    expect(activity(["kept"], ["other"], [["kept", null]])).toBe(true)
    expect(activity(["other"], [], [])).toBe(false)
    expect(activity([], ["kept"], [])).toBe(false)
    expect(activity([], [], [["other", null]])).toBe(false)
    expect(activity([], [], [["kept", 21]])).toBe(false)
    expect(activity([], ["k".repeat(201)], [])).toBe(false)
    expect(activity([], Array(51).fill("a"), [])).toBe(false)
    expect(store.begin().observe("[[[[]]]]", false)).toBe(false)

    const session = store.begin()
    expect(session.write("", "1")).toBe(false)
    expect(session.write("other", undefined)).toBe(false)
    expect(session.write("a", "x".repeat(20))).toBe(false)
    expect(store.begin().write("b", "{")).toBe(false)
    expect(store.begin().write("b", "")).toBe(false)
    // Each fits, but not beside what is kept; and nothing is settled without the last activity.
    const full = store.begin()
    expect(full.write("a", "1".repeat(15))).toBe(true)
    expect(full.write("a", "1")).toBe(false)
    expect(full.settled()).toBe(false)
    expect(full.observe('{"read":[],"missing":[],"changed":[]}', true)).toBe(true)
    expect(full.settled()).toBe(false)
    for (const bad of [
      { type: "scratchWrite", key: 1, deleted: false },
      { type: "scratchWrite", key: "a" },
      { type: "scratchActivity" }
    ])
      expect(fromHelper(bad)).toBeUndefined()
  })

  it("tells JSON from anything else without parsing it", () => {
    const check = (text: string, shape: { depth: number; nodes: number } = DATA_SHAPE) =>
      isCompactJson(Buffer.from(text), shape)
    const parses = (text: string) => {
      try {
        JSON.parse(text)
        return true
      } catch {
        return false
      }
    }
    // Every way to change, drop or add one character, against JSON.parse.
    const sample = '{"a":[-0.5e+7,10,[],{}],"\\u00e9\\n猫":{"b":null},"":[true,false,"x"]}'
    let valid = 0
    for (let i = 0; i <= sample.length; i++)
      for (const char of ["", ...'{}[]:,"\\-+.0195eEuntfalsr/猫\u0000\u007f']) {
        for (const text of [
          sample.slice(0, i) + char + sample.slice(i),
          sample.slice(0, i) + char + sample.slice(i + 1)
        ]) {
          if (check(text) !== parses(text)) expect.fail(`${JSON.stringify(text)} is ${parses(text) ? "" : "not "}JSON`)
          if (check(text)) valid++
        }
      }
    expect(valid).toBeGreaterThan(100)
    for (const text of [
      "",
      "1",
      "-",
      "01",
      "1.",
      "nul",
      "tru",
      '"',
      '"\\',
      '"\\u12',
      "[",
      "[1,]",
      "1 ",
      "1,2",
      '{"a"}'
    ])
      expect([text, check(text)]).toEqual([text, text === "1"])
    expect([check("[[1]]", { depth: 2, nodes: 3 }), check("[[[]]]", { depth: 2, nodes: 9 })]).toEqual([true, false])
    expect([check("[1,2]", { depth: 1, nodes: 3 }), check("[1,2,3]", { depth: 1, nodes: 3 })]).toEqual([true, false])
  })

  it("leaves out a key the script added and deleted again", () => {
    const draft = new ScratchDraft(new Map([["old", "1"]]), 100)
    draft.set("new", "1")
    draft.delete("new")
    draft.delete("old")
    draft.set("old", "2")
    expect([...draft.changes()]).toEqual([["old", "2"]])
    expect(draft.get("new")).toBeUndefined()
  })
})

// spec §8: the same two scripts with and without `scratch`.
it("saves the second of two scripts a repeated search", async () => {
  const records = Array.from({ length: 200 }, (_, i) => ({
    id: `r${i}`,
    title: `Relic ${i}`,
    notes: "worn ".repeat(40)
  }))
  const play = async (store: ScratchStore | undefined, keep: string, load: string) => {
    let searches = 0
    let fetched = 0
    const call = async () => {
      searches++
      fetched += JSON.stringify(records).length
      return { data: { records } }
    }
    const script = async (code: string) => {
      const result = await run(store, code, { call })
      if (result.scratch) store!.publish(result.scratch)
      return result.value
    }
    const search = "(await tools.echo({ query: 'relic' })).data.records"
    const titles = await script(`const rows = ${search}; ${keep}; return rows.slice(0, 3).map((row) => row.title)`)
    // The model picks one of the three.
    const picked = await script(`const rows = ${load.replace("SEARCH", search)}
      return rows.find((row) => row.title === ${JSON.stringify((titles as Array<string>)[1])})`)
    return { titles, picked, searches, fetched }
  }
  const without = await play(undefined, "", "SEARCH")
  const load = "scratch.get('rows') ?? SEARCH"
  const store = new ScratchStore()
  const kept = await play(store, "scratch.set('rows', rows)", load)
  expect(kept.titles).toEqual(["Relic 0", "Relic 1", "Relic 2"])
  expect(kept.picked).toEqual(records[1])
  expect([without.titles, without.picked]).toEqual([kept.titles, kept.picked])
  expect([without.searches, kept.searches]).toEqual([2, 1])
  expect(kept.fetched * 2).toBe(without.fetched)
  // Lost in between: the same script searches again.
  store.clear("resumed")
  const again = await play(store, "0", load)
  expect([again.searches, again.picked]).toEqual([2, records[1]])
})
