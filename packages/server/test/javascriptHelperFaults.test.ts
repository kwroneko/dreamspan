// What the server makes of a helper process that fails or lies (agent/javascript/runtime.ts). The
// real one can't be made to, so launch.ts hands over a process that writes what a test says.
import { type ChildProcess, spawn } from "node:child_process"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { encodeFrame, type FromHelper } from "../src/agent/javascript/protocol.ts"
import {
  javaScriptReadiness,
  type JavaScriptOptions,
  runJavaScript,
  stopJavaScriptReadiness
} from "../src/agent/javascript/runtime.ts"

/** What the process does, in order. `result`: waits for the server's next frame after the first. */
type Step =
  { readonly send: string } | { readonly stderr: string } | { readonly exit: number } | "result" | "kill" | "hang"
let steps: ReadonlyArray<Step> = []
let launched: Array<ChildProcess> = []

const HELPER = `
  const steps = JSON.parse(process.argv[1])
  let frames = 0, wake = () => {}
  let input = Buffer.alloc(0)
  process.stdin.on("data", (chunk) => {
    input = Buffer.concat([input, chunk])
    while (input.length >= 8 && input.length >= 8 + input.readUInt32BE(0) + input.readUInt32BE(4)) {
      input = input.subarray(8 + input.readUInt32BE(0) + input.readUInt32BE(4))
      frames++
      wake()
    }
  })
  let wanted = 1
  for (const step of steps) {
    if (step === "result") { wanted++; while (frames < wanted) await new Promise((resolve) => (wake = resolve)) }
    else if (step === "kill") process.kill(process.pid, "SIGKILL")
    else if (step === "hang") await new Promise(() => setInterval(() => {}, 1000))
    else if ("exit" in step) process.exit(step.exit)
    else if ("stderr" in step) await new Promise((resolve) => process.stderr.write(step.stderr, resolve))
    else await new Promise((resolve) => process.stdout.write(Buffer.from(step.send, "base64"), resolve))
  }`

vi.mock("../src/agent/javascript/launch.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/javascript/launch.ts")>()),
  launchHelper: async () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", HELPER, JSON.stringify(steps)], {
      stdio: ["pipe", "pipe", "pipe"]
    })
    launched.push(child)
    return child
  }
}))

const send = (header: FromHelper, payload?: string) => ({
  send: encodeFrame(header, payload).toString("base64")
})
const ready = send({ type: "ready" })
const call = (id: number) => send({ type: "call", id, name: "echo" }, "{}")
const idle = (results: number) => send({ type: "idle", results })
const done = send({ type: "done", outcome: "empty" })

const run = (script: ReadonlyArray<Step>, options: Partial<JavaScriptOptions> = {}) => {
  steps = script
  return runJavaScript({
    config: { memoryMb: 64, totalMemoryMb: 1024, activeSeconds: 15 },
    code: "SECRET-CODE",
    names: ["echo"],
    call: async () => "SECRET-RESULT",
    signal: new AbortController().signal,
    ...options
  })
}

const CRASHED = "The JavaScript runtime stopped unexpectedly"
const UNAVAILABLE = "JavaScript isn't available on this server: its process couldn't start"
let logged = ""
beforeEach(() => {
  logged = ""
  vi.spyOn(console, "log").mockImplementation((...parts: Array<unknown>) => void (logged += `${parts.join(" ")}\n`))
})
afterEach(() => {
  vi.restoreAllMocks()
  expect(logged).not.toContain("SECRET")
})

it("tells a process that never started from one that ended during a script", async () => {
  expect((await run([{ stderr: "SECRET ERR_ACCESS_DENIED" }, { exit: 3 }])).error).toBe(UNAVAILABLE)
  expect(logged).toContain("couldn't start: exit code 3, Node's permissions refused a file")
  // Before it wrote anything of the script's.
  expect((await run([ready, { stderr: "SECRET JavaScript heap out of memory" }, "kill"])).error).toBe(CRASHED)
  expect(logged).toContain("ended by itself while running a script: SIGKILL, out of memory outside the guest")
  expect((await run([ready, call(1), idle(0), "result", { exit: 1 }])).error).toBe(CRASHED)
  expect((await run(["hang"], { limits: { launchMs: 300 } })).error).toBe(UNAVAILABLE)
  expect(logged).toContain("couldn't start: it took too long")
})

it("takes nothing out of order", async () => {
  for (const script of [
    [call(1), "hang"],
    [ready, ready, "hang"],
    [ready, call(2), "hang"],
    [ready, idle(1), "hang"]
  ] as const)
    expect((await run(script)).error).toBe(CRASHED)
  expect(logged).toContain("it broke its protocol")
})

it("stops the clock only for a call it still owes a result", async () => {
  const limits = { elapsedMs: 600 }
  // Nothing was asked for, or everything was answered: that would wait without a limit.
  expect((await run([ready, idle(0), "hang"], { limits })).error).toBe(CRASHED)
  expect((await run([ready, call(1), idle(0), "result", idle(1), "hang"], { limits })).error).toBe(CRASHED)

  // Written before a result it hadn't read yet: neither a violation nor a stop.
  let calls = 0
  const second = (ms: number) => () =>
    ++calls % 2 === 1 ? Promise.resolve(1) : new Promise((resolve) => setTimeout(() => resolve(2), ms))
  const crossed = await run([ready, call(1), call(2), "result", idle(0), "hang"], { limits, call: second(60_000) })
  expect(crossed.error).toBe("The script ran longer than its limit of 0.6 s")
  const waited = await run([ready, call(1), call(2), "result", idle(0), idle(1), "result", done], {
    limits,
    call: second(1500)
  })
  expect(waited).toEqual({ logs: [], images: [] })
})

describe("readiness", () => {
  const config = () => ({ memoryMb: 64, totalMemoryMb: 1024, activeSeconds: 15 })
  const works: ReadonlyArray<Step> = [ready, send({ type: "done", outcome: "value" }, "1")]
  const broken: ReadonlyArray<Step> = [{ stderr: "Error: Cannot find module ERR MODULE_NOT_FOUND" }, { exit: 1 }]
  const failed = { available: false, reason: UNAVAILABLE }
  /** Answers at once: long before a hung helper could be given up on. */
  const atOnce = async (from: ReturnType<typeof config>) => {
    const began = process.hrtime.bigint()
    const answer = await javaScriptReadiness(from)
    expect(Number(process.hrtime.bigint() - began) / 1e6).toBeLessThan(100)
    return answer
  }
  const later = (ms: number) => vi.spyOn(performance, "now").mockReturnValue(performance.now() + ms)
  const ended = () =>
    vi.waitFor(() => expect(launched.every((child) => child.signalCode !== null || child.exitCode !== null)).toBe(true))
  beforeEach(() => void (launched = []))

  it("keeps a failed answer while it checks again in the background", async () => {
    const server = config()
    steps = broken
    expect(await javaScriptReadiness(server)).toEqual(failed)
    expect(logged).toContain("a file or package is missing")
    steps = works
    // Held for a while, so a broken install isn't tried for every reply.
    expect(await atOnce(server)).toEqual(failed)
    expect(launched).toHaveLength(1)
    const clock = later(60_000)
    // However many runs ask, one check, and nobody waits for it.
    for (const answer of await Promise.all([atOnce(server), atOnce(server), atOnce(server)]))
      expect(answer).toEqual(failed)
    clock.mockRestore()
    await vi.waitFor(async () => expect(await javaScriptReadiness(server)).toMatchObject({ available: true }))
    expect(launched).toHaveLength(2)
  })

  it("gives up on a helper that hangs, and never makes a later run wait for it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      // One that never starts, and one that starts and never ends its script.
      for (const hung of [["hang"], [ready, "hang"]] as const) {
        launched = []
        const server = config()
        steps = hung
        const first = [javaScriptReadiness(server), javaScriptReadiness(server)]
        await vi.waitFor(() => expect(launched).toHaveLength(1))
        await vi.advanceTimersByTimeAsync(10_000)
        expect(await Promise.all(first)).toEqual([failed, failed])
        expect(logged).toContain("didn't finish its check within 10 s")
        await ended()

        const clock = later(60_000)
        expect(await atOnce(server)).toEqual(failed)
        await vi.waitFor(() => expect(launched).toHaveLength(2))
        expect(await atOnce(server)).toEqual(failed)
        clock.mockRestore()
        await vi.advanceTimersByTimeAsync(10_000)
        await ended()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("follows the scripts themselves: one that can't start, and one that ran", async () => {
    const server = config()
    steps = works
    expect(await javaScriptReadiness(server)).toMatchObject({ available: true })
    expect((await run(broken, { config: server })).error).toBe(UNAVAILABLE)
    expect((await run(works, { config: server })).value).toBe(1)
    expect(await atOnce(server)).toMatchObject({ available: true })
    expect(launched).toHaveLength(3)
    // A failure is checked at the next question, not after the wait.
    expect((await run(broken, { config: server })).error).toBe(UNAVAILABLE)
    steps = works
    expect(await atOnce(server)).toEqual(failed)
    await vi.waitFor(async () => expect(await javaScriptReadiness(server)).toMatchObject({ available: true }))
    // Another server's config has its own answer.
    steps = broken
    expect(await javaScriptReadiness(config())).toEqual(failed)
    expect(await atOnce(server)).toMatchObject({ available: true })
  })

  it("ends its helper with the server and starts no other", async () => {
    const server = config()
    steps = ["hang"]
    const first = javaScriptReadiness(server)
    await vi.waitFor(() => expect(launched).toHaveLength(1))
    stopJavaScriptReadiness(server)
    expect(await first).toEqual(failed)
    await ended()
    expect(await atOnce(server)).toEqual(failed)
    expect(launched).toHaveLength(1)
    expect(logged).not.toContain("didn't finish")
  })
})

it("believes nothing about saved functions that it didn't grant", async () => {
  const ran: Array<string> = []
  const functions: JavaScriptOptions["functions"] = {
    table: [{ name: "check", functionId: "f1", revisionId: "r1", parameters: { type: "object" } }],
    load: async (fn) => ({ function: fn, body: "SECRET-BODY" }),
    begin: async () => (ran.push("begin"), { frame: 7 }),
    end: async () => ran.push("end")
  }
  const begin = (id: number, caller = 0, name = "check") => send({ type: "begin", id, name, caller })
  const callIn = (id: number, frame: number) => send({ type: "call", id, name: "echo", frame }, "{}")
  const end = (id: number, frame: number) => send({ type: "end", id, frame, ok: true })
  const closed = (frame: number) => send({ type: "closed", frame })
  const together = (...all: ReadonlyArray<ReturnType<typeof send>>) => ({
    send: Buffer.concat(all.map((step) => Buffer.from(step.send, "base64"))).toString("base64")
  })
  // What the server sends for a use it grants: the source, then the answer.
  const granted = [ready, begin(1), "result", "result"] as const
  const lies: Record<string, ReadonlyArray<Step>> = {
    "a name that isn't offered": [ready, begin(1, 0, "other")],
    "a call by no use": [ready, callIn(1, 1)],
    // In one write, so the server can't have granted it in between.
    "a call by a use not granted yet": [ready, together(begin(1), callIn(2, 1))],
    "a use begun by no use": [ready, begin(1, 5)],
    "an end of no use": [ready, end(1, 1)],
    "an end with a call still running": [...granted, callIn(2, 1), end(3, 1)],
    "a call after the end": [...granted, end(2, 1), "result", callIn(3, 1)],
    "a call after its code closed": [...granted, callIn(2, 1), closed(1), callIn(3, 1)],
    "a use begun after its code closed": [...granted, callIn(2, 1), closed(1), begin(3, 1)],
    "a call by a use after the script closed": [...granted, callIn(2, 1), closed(0), callIn(3, 1)],
    "a close of no use": [ready, closed(1)],
    "a second close": [...granted, closed(1), closed(1)],
    "a second close of the script": [ready, closed(0), closed(0)],
    "a second end": [...granted, end(2, 1), "result", end(3, 1)],
    "a result while a use is open": [...granted, done]
  }
  for (const [lie, script] of Object.entries(lies)) {
    const result = await run([...script, "hang"], { functions, call: () => new Promise(() => undefined) })
    expect([lie, result.error]).toEqual([lie, CRASHED])
  }
  expect((await run([ready, begin(1), "hang"])).error).toBe(CRASHED)
  ran.length = 0
  const frames: Array<number | undefined> = []
  const honest = await run([...granted, callIn(2, 1), "result", end(3, 1), "result", done], {
    functions,
    call: async (_name, _args, { frame }) => frames.push(frame)
  })
  expect(honest).toEqual({ logs: [], images: [] })
  expect([ran, frames]).toEqual([["begin", "end"], [7]])
})
