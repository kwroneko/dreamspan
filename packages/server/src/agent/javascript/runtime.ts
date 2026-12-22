// Runs one agent script in a process of its own and carries its tool calls (spec/JAVASCRIPT.md
// §§4–5). This side decides everything: what may be called, how much crosses, and when it ends.
// Whatever the helper sends is checked as if the script had written it.
import { readFile } from "node:fs/promises"
import type { ChildProcess } from "node:child_process"
import { DATA_SHAPE, makeEncoder, withinShape } from "./data.ts"
import { launchHelper } from "./launch.ts"
import { type JavaScriptLimits, resolveLimits } from "./limits.ts"
import { encodeFrame, FrameReader, fromHelper, type Start, WASM_HEADROOM_BYTES } from "./protocol.ts"
import type { ScratchReport, ScratchStore } from "./scratch.ts"
import { SCRATCH_ACTIVITY_BYTES } from "./scratchData.ts"
import { scratchMemory } from "./scratchMemory.ts"

export interface JavaScriptOptions {
  /** The body of a strict async function. */
  readonly code: string
  readonly signal: AbortSignal
  /** The exact names under `tools`. */
  readonly names: ReadonlyArray<string>
  /**
   * Performs one call. Its result must be plain JSON data; image handles in `images[].handle`
   * become usable by `showImage`. Reject with a JavaScriptCallError to tell the script why: any
   * other rejection reaches it as a general failure. `signal` ends with the invocation.
   */
  readonly call: (name: string, args: Record<string, unknown>, context: { signal: AbortSignal }) => Promise<unknown>
  /**
   * Trusted, synchronous guest code run first, for globals such as `lib`, `catalog` and `fn`. It
   * can still compile strings (stored function bodies), can't call tools yet, and must freeze
   * what it defines.
   */
  readonly bootstrap?: string
  /** The running actor's own store: gives the script `scratch`. */
  readonly scratch?: ScratchStore
  readonly limits?: Partial<JavaScriptLimits>
}

export interface JavaScriptResult {
  /** Absent when the script returned nothing. */
  value?: unknown
  logs: Array<string>
  /** Handles the script chose with `showImage`, in order, each from a result of this invocation. */
  images: Array<string>
  /**
   * With `scratch`, unless the script never started. Pass it to the store's `publish` once the
   * script's step is done and recorded: until then nothing it changed is kept.
   */
  scratch?: ScratchReport
  error?: string
}

/** A failed call as the script sees it. `fatal` ends the whole invocation instead. */
export class JavaScriptCallError extends Error {
  readonly code: string
  readonly callId: string | undefined
  readonly fatal: boolean

  constructor(code: string, message: string, options: { callId?: string; fatal?: boolean } = {}) {
    super(message)
    this.name = "JavaScriptCallError"
    this.code = code
    this.callId = options.callId
    this.fatal = options.fatal ?? false
  }
}

const STOPPED = "The script was stopped"
const CLEARED = "The script wasn't started, because scratch was cleared while it waited"
const CRASHED = "The JavaScript runtime stopped unexpectedly"
const encode = makeEncoder()

/** A helper with an empty guest: measured at about 82 MiB resident, WebAssembly's first 16 included. */
const PROCESS_BYTES = 80 * 2 ** 20
/**
 * What `scratch` adds, in store sizes. Rewriting a full 16 MiB store in a full guest came to 483 MiB,
 * 147 more than counted without one, and the server's own copies on the way to 90.
 */
const SCRATCH_COPIES = 15
/** What a script's helper counts for beside the guest. */
const helperBytes = ({ scratch }: JavaScriptOptions) =>
  PROCESS_BYTES + (scratch ? SCRATCH_COPIES * scratch.maxBytes : 0)
/** A helper's resident memory above its guest's limit before it's ended (Linux). */
const RESIDENT_HEADROOM_BYTES = 320 * 2 ** 20
const TICK_MS = 250

interface Permit {
  /** Changes what this helper counts for. Growing never waits, so a resumed script can't deadlock. */
  readonly resize: (bytes: number) => void
}
interface Waiter {
  readonly bytes: number
  readonly budget: number
  readonly admit: () => void
}
let reserved = 0
const waiters: Array<Waiter> = []
const admitWaiters = () => {
  while (waiters[0] && (reserved === 0 || reserved + scratchMemory.bytes + waiters[0].bytes <= waiters[0].budget)) {
    reserved += waiters[0].bytes
    waiters.shift()!.admit()
  }
}

scratchMemory.onFreed(admitWaiters)

/** Waits, first come first served, until the helper's largest size fits the server's budget. */
const admission = (limits: JavaScriptLimits, size: number, signal: AbortSignal): Promise<Permit | string> =>
  new Promise((resolve) => {
    let bytes = size
    const settle = (result: Permit | string) => {
      clearTimeout(timer)
      signal.removeEventListener("abort", stop)
      resolve(result)
    }
    const leave = (reason: string) => {
      waiters.splice(waiters.indexOf(waiter), 1)
      settle(reason)
      admitWaiters()
    }
    const stop = () => leave(STOPPED)
    const waiter: Waiter = {
      bytes,
      budget: limits.totalMemoryBytes,
      admit: () =>
        settle({
          resize: (next) => {
            reserved += next - bytes
            bytes = next
            admitWaiters()
          }
        })
    }
    const timer = setTimeout(
      () => leave("The server is running too many scripts; try again in a moment"),
      limits.queueMs
    )
    signal.addEventListener("abort", stop, { once: true })
    waiters.push(waiter)
    admitWaiters()
  })

const residentBytes = async (child: ChildProcess): Promise<number> => {
  const status = await readFile(`/proc/${child.pid}/status`, "utf8")
  return Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0) * 1024
}

/** Never rejects: a stop, a limit or a failed script is an `error`, beside what was logged by then. */
export const runJavaScript = async (options: JavaScriptOptions): Promise<JavaScriptResult> => {
  const refused = (error: string): JavaScriptResult => ({ logs: [], images: [], error })
  // As of the call: whoever clears the store means the scripts asked for by then, also those still waiting.
  const generation = options.scratch?.generation
  const stale = () => options.scratch?.generation !== generation
  const limits = resolveLimits(options.limits)
  if (Buffer.byteLength(options.code) > limits.sourceBytes)
    return refused(`The script is larger than ${limits.sourceBytes} bytes`)
  if (Buffer.byteLength(options.bootstrap ?? "") > limits.bootstrapBytes)
    return refused(`The tool catalog is larger than ${limits.bootstrapBytes} bytes; turn off some tools or servers`)
  if (new Set(options.names).size !== options.names.length) return refused("Two tools have the same name")
  if (options.signal.aborted) return refused(STOPPED)
  const permit = await admission(limits, limits.memoryBytes + helperBytes(options), options.signal)
  if (typeof permit === "string") return refused(permit)
  try {
    if (stale()) return refused(CLEARED)
    const child = await launchHelper()
    return await converse(child, options, limits, permit, stale())
  } catch {
    return refused("JavaScript isn't available on this server: its process couldn't start")
  } finally {
    permit.resize(0)
  }
}

const converse = (
  child: ChildProcess,
  options: JavaScriptOptions,
  limits: JavaScriptLimits,
  permit: Permit,
  stale: boolean
): Promise<JavaScriptResult> =>
  new Promise((resolve) => {
    const result: JavaScriptResult = { logs: [], images: [] }
    const scratch = stale ? undefined : options.scratch?.begin()
    const names = new Set(options.names)
    const handles = new Set<string>()
    const calls = new AbortController()
    const queue: Array<{ id: number; name: string; args: Record<string, unknown> }> = []
    let over = false
    let heard = false
    let issued = 0
    let running = 0
    let sent = 0
    let logged = 0
    let bridged = 0
    /** The helper's own time: from here on, unless it's waiting for results. */
    let since: number | undefined = performance.now()
    let elapsedMs = 0

    const finish = (outcome: { value?: unknown; error?: string }) => {
      if (over) return
      over = true
      Object.assign(result, outcome)
      queue.length = 0
      calls.abort()
      child.kill("SIGKILL")
    }
    const fail = (error: string) => finish({ error })
    /** The helper broke the protocol, which guest code alone can't do. */
    const distrust = () => fail(CRASHED)

    const stop = () => fail(STOPPED)
    const timer = setInterval(() => {
      if (elapsedMs + (since === undefined ? 0 : performance.now() - since) > limits.elapsedMs)
        return fail(`The script ran longer than its limit of ${limits.elapsedMs / 1000} s`)
      if (process.platform !== "linux" || over) return
      residentBytes(child).then(
        (bytes) => {
          if (bytes > limits.memoryBytes + RESIDENT_HEADROOM_BYTES) fail("The script used too much memory")
        },
        () => undefined
      )
    }, TICK_MS)

    const bridge = (bytes: number): boolean => {
      bridged += bytes
      if (bridged <= limits.bridgeBytes) return true
      fail(`The script's tool calls and results are larger than ${limits.bridgeBytes} bytes together`)
      return false
    }
    const reply = (id: number, ok: boolean, payload: string) => {
      if (over || !bridge(Buffer.byteLength(payload))) return
      sent++
      if (since === undefined) {
        since = performance.now()
        permit.resize(limits.memoryBytes + helperBytes(options))
      }
      child.stdin!.write(encodeFrame({ type: "result", id, ok }, payload))
    }
    const replyError = (id: number, error: unknown) => {
      const known = error instanceof JavaScriptCallError
      if (known && error.fatal) return fail(error.message.slice(0, 2000))
      const failure = known
        ? { code: error.code.slice(0, 100), message: error.message.slice(0, 2000), callId: error.callId?.slice(0, 200) }
        : { code: "tool_failed", message: "The tool failed" }
      reply(id, false, JSON.stringify(failure))
    }
    const perform = async ({ id, name, args }: (typeof queue)[number]) => {
      running++
      try {
        const value = await options.call(name, args, { signal: calls.signal })
        if (over) return
        let payload: string
        try {
          payload = encode(value === undefined ? null : value, "The tool's result", {
            length: limits.bridgeBytes,
            ...DATA_SHAPE
          })
        } catch (error) {
          return replyError(id, new JavaScriptCallError("invalid_result", (error as Error).message))
        }
        const images = (value as { images?: unknown } | null | undefined)?.images
        if (Array.isArray(images))
          for (const image of images) if (typeof image?.handle === "string") handles.add(image.handle)
        reply(id, true, payload)
      } catch (error) {
        if (!over) replyError(id, error)
      } finally {
        running--
        dispatch()
      }
    }
    /** In the order the script made them, a few at a time. */
    const dispatch = () => {
      while (!over && running < limits.concurrentCalls && queue.length > 0) void perform(queue.shift()!)
    }

    const receive = (header: unknown, payload: string) => {
      const message = fromHelper(header)
      if (!message) return distrust()
      switch (message.type) {
        case "call": {
          if (message.id !== ++issued || !names.has(message.name) || !withinShape(payload, DATA_SHAPE))
            return distrust()
          if (issued > limits.calls) return fail(`The script made more than ${limits.calls} tool calls`)
          if (!bridge(Buffer.byteLength(payload))) return
          const args = JSON.parse(payload) as unknown
          if (typeof args !== "object" || args === null || Array.isArray(args)) return distrust()
          queue.push({ id: message.id, name: message.name, args: args as Record<string, unknown> })
          return dispatch()
        }
        case "log":
          logged += payload.length
          if (logged > limits.logBytes + 100 || result.logs.length >= 1000) return distrust()
          return void result.logs.push(payload)
        case "image":
          if (!handles.has(payload) || result.images.includes(payload) || result.images.length >= limits.images)
            return distrust()
          return void result.images.push(payload)
        case "idle":
          if (message.results > sent) return distrust()
          // Results sent since then have it running again already.
          if (message.results < sent || since === undefined) return
          elapsedMs += performance.now() - since
          since = undefined
          return permit.resize(
            Math.min(message.memoryBytes, limits.memoryBytes + WASM_HEADROOM_BYTES) + helperBytes(options)
          )
        case "scratchActivity":
          return scratch?.observe(payload, message.final) ? undefined : distrust()
        case "scratchWrite":
          return scratch?.write(message.key, message.deleted ? undefined : payload) ? undefined : distrust()
        case "done":
          if (scratch && message.outcome !== "error" && !scratch.settled()) return distrust()
          if (message.outcome === "empty") return finish({})
          if (message.outcome === "error") return fail(payload.slice(0, 4000))
          if (Buffer.byteLength(payload) > limits.returnBytes || !withinShape(payload, DATA_SHAPE)) return distrust()
          return finish({ value: JSON.parse(payload) })
      }
    }

    const reader = new FrameReader(
      Math.max(
        limits.argumentBytes,
        limits.returnBytes,
        limits.logBytes + 100,
        16_384,
        scratch ? Math.max(scratch.maxBytes, SCRATCH_ACTIVITY_BYTES) : 0
      )
    )
    child.stdout!.on("data", (chunk: Buffer) => {
      if (over) return
      heard = true
      try {
        for (const { header, payload } of reader.push(chunk)) {
          receive(header, payload)
          if (over) return
        }
      } catch {
        distrust()
      }
    })
    // A helper that ended says so through "close"; a write that crossed with it doesn't matter.
    child.stdin!.on("error", () => undefined)
    const end = () => {
      fail(heard ? CRASHED : "JavaScript isn't available on this server: its process couldn't start")
      clearInterval(timer)
      options.signal.removeEventListener("abort", stop)
      if (scratch && !result.scratch) result.scratch = scratch.finish(result.error === undefined)
      resolve(result)
    }
    child.once("error", end)
    child.once("close", end)
    options.signal.addEventListener("abort", stop, { once: true })
    if (options.signal.aborted) return stop()
    if (stale) return fail(CLEARED)
    for (const [key, value] of scratch?.entries() ?? [])
      child.stdin!.write(encodeFrame({ type: "scratch", key }, value))
    const { code, bootstrap = "" } = options
    const start: Start = {
      code,
      bootstrap,
      names: options.names,
      limits,
      ...(scratch && { scratchBytes: scratch.maxBytes })
    }
    child.stdin!.write(encodeFrame({ type: "start" }, JSON.stringify(start)))
  })
