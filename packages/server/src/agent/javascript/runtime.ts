// Runs one agent script in a process of its own and carries its tool calls (spec/JAVASCRIPT.md
// §§4–5). This side decides everything: what may be called, how much crosses, and when it ends.
// Whatever the helper sends is checked as if the script had written it.
import { readFile } from "node:fs/promises"
import type { ChildProcess } from "node:child_process"
import { admit, type Holding, type Refusal, retain, type Retained } from "./admission.ts"
import { checkQueue } from "./checkQueue.ts"
import { DATA_SHAPE, type DataLimits, makeEncoder, withinShape } from "./data.ts"
import {
  CALLER_ENDED,
  type CallingCode,
  type JavaScriptFunctions,
  type JavaScriptTrace,
  serveFunctions,
  tableProblem
} from "./functions.ts"
import { errorCode, findProtection, type JavaScriptProtection, launchHelper, report } from "./launch.ts"
import { HELPER_OVERHEAD_BYTES, type JavaScriptConfig, type JavaScriptLimits, resolveLimits } from "./limits.ts"
import { encodeFrame, FrameReader, fromHelper, type FunctionSource, type Start, startOf } from "./protocol.ts"
import type { ScratchReport, ScratchStore } from "./scratch.ts"
import { SCRATCH_ACTIVITY_BYTES } from "./scratchData.ts"

/** One running script, as its calls know it. */
export type JavaScriptInvocation = Holding

export interface JavaScriptOptions {
  /** `AppConfig.javaScript`. */
  readonly config: JavaScriptConfig
  /** The body of a strict async function. */
  readonly code: string
  readonly signal: AbortSignal
  /** The exact names under `tools`. */
  readonly names: ReadonlyArray<string>
  /**
   * Only for a test whose `call` can answer from fixtures alone (functions/functionTest.ts). Every
   * other name under `tools` is callable too, so a call of a tool the test says nothing of comes to
   * `trace` and `call`, however the code found it, instead of being an error it can catch. The most
   * characters of a listed name: a longer one comes cut to one more than this.
   */
  readonly anyTool?: number
  /**
   * Performs one call. Its result must be plain JSON data; image handles in `images[].handle`
   * become usable by `showImage`. Reject with a JavaScriptCallError to tell the script why: any
   * other rejection reaches it as a general failure. `signal` ends with the invocation.
   */
  readonly call: (
    name: string,
    args: Record<string, unknown>,
    context: {
      readonly signal: AbortSignal
      readonly invocation: JavaScriptInvocation
      /** The saved function whose code made it, as `functions.begin` answered. Absent: the script's own code. */
      readonly frame?: number
      /**
       * Why this call must not start any more, or undefined while it may: the code that made it, or
       * a caller of that, is over. Never throws, and never goes back to undefined. For whoever makes
       * the call wait again: ask just before it takes effect, and if it answers, do nothing and
       * reject with `new JavaScriptCallError("caller_ended", answer)`. A call that has started goes
       * on, and the function's end waits for it.
       */
      readonly ended: () => string | undefined
    }
  ) => Promise<unknown>
  /** Gives the script `fn`. Absent: there is none. */
  readonly functions?: JavaScriptFunctions | undefined
  /** Told of every call as it's made, for a test to show. Changes nothing else. */
  readonly trace?: JavaScriptTrace | undefined
  /**
   * The `invocation` of the call this script runs for, however far down, when that call waits for
   * it. Without it a script inside another can wait for memory only its own end would free, until
   * `queueMs`. Leave it out for work the outer script doesn't wait for.
   */
  readonly parent?: JavaScriptInvocation | undefined
  /**
   * Trusted, synchronous guest code run first, for globals such as `lib` and `catalog`. It can
   * still compile strings, can't call tools yet, and must freeze what it defines.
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
const UNAVAILABLE = "JavaScript isn't available on this server: its process couldn't start"
const REFUSALS: Record<Refusal, string> = {
  stopped: STOPPED,
  busy: "The server is running too many scripts; try again in a moment",
  too_large: "JavaScript isn't available on this server: its memory limit has no room for one script",
  nested:
    "This script can't run while the script that started this work waits for it: the server's memory for scripts has no room for both. Do this step without a script"
}

/**
 * What ended a script by the runtime's own words: `limit` is time, memory, calls or size. Undefined
 * for a failure of the script's code, whose words are its own: it could write any of these.
 */
export const runtimeFailure = (error: string): "stopped" | "busy" | "unavailable" | "crashed" | "limit" | undefined => {
  if (error === STOPPED || error === CLEARED) return "stopped"
  if (error === REFUSALS.busy || error === REFUSALS.nested) return "busy"
  if (error === UNAVAILABLE || error === REFUSALS.too_large) return "unavailable"
  if (error === CRASHED) return "crashed"
  return /^The script(?: (?:ran longer than its limit|ran out of memory|used too much memory|used saved functions more than|made more than)|'s tool calls and results are larger than| threw null, usually because it ran out of memory)/.test(
    error
  )
    ? "limit"
    : undefined
}

const TICK_MS = 100
/** How long encoding a result may hold the event loop at a time: first at once, then in turns. */
const FIRST_SLICE_MS = 2
const SLICE_MS = 8
/** Values between two looks at the clock. */
const SLICE_VALUES = 1000
/** How long a failed readiness check holds. */
const RECHECK_MS = 30_000
/** The most a readiness check takes, and so the longest a run waits for the first. */
const CHECK_MS = 10_000

const residentBytes = async (child: ChildProcess): Promise<number> => {
  const status = await readFile(`/proc/${child.pid}/status`, "utf8")
  return Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0) * 1024
}

const encoder = makeEncoder()
let turn: Promise<void> = Promise.resolve()
/** One at a time, so many large results don't add up between two turns of the event loop. */
const nextTurn = () => (turn = turn.then(() => new Promise((resolve) => setImmediate(resolve))))

/** A tool's result as JSON, made in slices. Undefined once `over`; "oversized" past the length limit. */
const encodeResult = async (
  value: unknown,
  limits: DataLimits,
  over: () => boolean
): Promise<Buffer | "oversized" | undefined> => {
  const encoding = encoder.start(value, "The tool's result", limits)
  const parts: Array<Buffer> = []
  try {
    for (;;) {
      const until = performance.now() + (parts.length === 0 ? FIRST_SLICE_MS : SLICE_MS)
      let text = ""
      while (!encoding.done && performance.now() < until) text += encoding.next(SLICE_VALUES)
      parts.push(Buffer.from(text))
      if (encoding.done) return parts.length === 1 ? parts[0] : Buffer.concat(parts)
      await nextTurn()
      if (over()) return undefined
    }
  } catch (error) {
    if (encoding.oversized) return "oversized"
    throw error
  }
}

/** Settles with the promise, or with undefined as soon as the signal ends. */
const untilStopped = async <A>(promise: Promise<A>, signal: AbortSignal): Promise<A | undefined> => {
  let stop!: () => void
  const stopped = new Promise<undefined>((resolve) => (stop = () => resolve(undefined)))
  signal.addEventListener("abort", stop, { once: true })
  try {
    return signal.aborted ? undefined : await Promise.race([promise, stopped])
  } finally {
    signal.removeEventListener("abort", stop)
  }
}

export type JavaScriptReadiness =
  | { readonly available: true; readonly protection: JavaScriptProtection }
  | { readonly available: false; readonly reason: string }

interface Known {
  /** Undefined until the first check ends. */
  answer: JavaScriptReadiness | undefined
  /** From when a failed answer is checked again, once somebody asks. */
  recheckAt: number
  check: { readonly stop: AbortController; readonly result: Promise<JavaScriptReadiness> } | undefined
  /** Its server is closing: no check starts any more. */
  stopped: boolean
}
/** By `AppConfig.javaScript`, so each server in a process has its own. */
const readiness = new WeakMap<JavaScriptConfig, Known>()
const FAILED: JavaScriptReadiness = { available: false, reason: UNAVAILABLE }

const knownFor = (config: JavaScriptConfig): Known => {
  const known = readiness.get(config) ?? { answer: undefined, recheckAt: 0, check: undefined, stopped: false }
  readiness.set(config, known)
  return known
}

const tryOne = async (config: JavaScriptConfig, signal: AbortSignal): Promise<JavaScriptReadiness> => {
  try {
    const protection = await untilStopped(findProtection(), signal)
    if (protection === undefined) return FAILED
    const script = runJavaScript({
      config,
      code: "return 1",
      names: [],
      call: () => Promise.reject(new Error("No tools")),
      signal,
      limits: { memoryBytes: 16 * 2 ** 20, queueMs: 1000 }
    })
    // Without waiting for the process to end: a stop has killed it.
    const ran = await untilStopped(script, signal)
    // Without room to try, there are scripts running.
    if (ran?.value === 1 || ran?.error === REFUSALS.busy) return { available: true, protection }
  } catch (error) {
    startFailed(config, errorCode(error))
  }
  return FAILED
}

const startCheck = (config: JavaScriptConfig, known: Known): Promise<JavaScriptReadiness> => {
  const stop = new AbortController()
  const timer = setTimeout(() => {
    report("warning", `Agent JavaScript didn't finish its check within ${CHECK_MS / 1000} s`)
    stop.abort()
  }, CHECK_MS)
  const result = tryOne(config, stop.signal).then((answer) => {
    clearTimeout(timer)
    known.check = undefined
    // Ended with its server, it says nothing about the runtime.
    if (known.stopped) return known.answer ?? answer
    known.recheckAt = performance.now() + RECHECK_MS
    return (known.answer = answer)
  })
  known.check = { stop, result }
  return result
}

/**
 * Whether scripts can run here, to decide what a model is offered. Runs one the first time, which
 * callers wait for, `CHECK_MS` at most. Then it answers from memory: a failure stands until a check
 * in the background or a script that ran says otherwise, and a process that fails to start makes
 * one. Never rejects.
 */
export const javaScriptReadiness = async (config: JavaScriptConfig): Promise<JavaScriptReadiness> => {
  const { memoryBytes, totalMemoryBytes } = resolveLimits(config)
  if (memoryBytes + HELPER_OVERHEAD_BYTES > totalMemoryBytes) return { available: false, reason: REFUSALS.too_large }
  const known = knownFor(config)
  const { answer } = known
  if (known.stopped) return answer ?? FAILED
  if (answer === undefined) return known.check?.result ?? startCheck(config, known)
  if (!answer.available && !known.check && performance.now() > known.recheckAt) void startCheck(config, known)
  return answer
}

/** When its server closes: ends a check that's running, its process included, and lets no other start. */
export const stopJavaScriptReadiness = (config: JavaScriptConfig): void => {
  const known = knownFor(config)
  known.stopped = true
  known.check?.stop.abort()
}

/**
 * Charges data kept on the server between scripts, such as a run's scratch, to the memory scripts
 * share. Take one for each owner and `release` it when the data goes. It never waits: `resize`
 * says no when running scripts leave no room, or when one script would no longer fit beside all
 * that's kept.
 */
export const retainJavaScriptMemory = (config: JavaScriptConfig): Retained => {
  const { memoryBytes, totalMemoryBytes } = resolveLimits(config)
  return retain(totalMemoryBytes, memoryBytes + HELPER_OVERHEAD_BYTES)
}

const startFailed = (config: JavaScriptConfig, cause: string) => {
  const known = readiness.get(config)
  if (known?.answer) Object.assign(known, { answer: FAILED, recheckAt: -Infinity })
  report("warning", `The agent JavaScript process couldn't start: ${cause}`)
}

/** A script ran to its end, so whatever kept processes from starting has passed. */
const startWorked = (config: JavaScriptConfig, protection: JavaScriptProtection) => {
  const known = readiness.get(config)
  if (known?.answer?.available === false) known.answer = { available: true, protection }
}

/** Never rejects: a stop, a limit or a failed script is an `error`, beside what was logged by then. */
export const runJavaScript = async (options: JavaScriptOptions): Promise<JavaScriptResult> => {
  try {
    return await attempt(options)
  } catch (error) {
    report("warning", `Agent JavaScript failed on the server's side: ${errorCode(error)}`)
    return { logs: [], images: [], error: CRASHED }
  }
}

const attempt = async (options: JavaScriptOptions): Promise<JavaScriptResult> => {
  const refused = (error: string): JavaScriptResult => ({ logs: [], images: [], error })
  const { code, bootstrap = "", names, signal, scratch } = options
  // As of the call: whoever clears the store means the scripts asked for by then, also those still waiting.
  const generation = scratch?.generation
  const stale = () => scratch?.generation !== generation
  const limits = resolveLimits(options.config, options.limits)
  if (Buffer.byteLength(code) > limits.sourceBytes)
    return refused(`The script is larger than ${limits.sourceBytes} bytes`)
  if (Buffer.byteLength(bootstrap) > limits.bootstrapBytes)
    return refused(`The tool catalog is larger than ${limits.bootstrapBytes} bytes; turn off some tools or servers`)
  if (new Set(names).size !== names.length) return refused("Two tools have the same name")
  const badTable = options.functions && tableProblem(options.functions.table)
  if (badTable) return refused(badTable)
  const protection = await protectionNow(options.config, signal)
  if (typeof protection === "object") return refused(protection.error)
  const admission = await admit({
    bytes: limits.memoryBytes + HELPER_OVERHEAD_BYTES,
    total: limits.totalMemoryBytes,
    queueMs: limits.queueMs,
    parent: options.parent,
    signal
  })
  if (typeof admission === "string") return refused(REFUSALS[admission])
  try {
    if (stale()) return refused(CLEARED)
    const functions = options.functions?.table.map(({ name }) => name)
    const start: Start = {
      code,
      bootstrap,
      names,
      anyTool: options.anyTool,
      limits,
      functions,
      trace: options.trace?.length,
      ...(scratch && { scratchBytes: scratch.maxBytes })
    }
    const result = await launch(start, options, admission.holding, stale)
    if (result.error === undefined) startWorked(options.config, protection)
    return result
  } finally {
    admission.release()
  }
}

/** How a process started now is kept in, or why none may start. */
const protectionNow = async (
  config: JavaScriptConfig,
  signal: AbortSignal
): Promise<JavaScriptProtection | { readonly error: string }> => {
  if (signal.aborted) return { error: STOPPED }
  try {
    return (await untilStopped(findProtection(), signal)) ?? { error: STOPPED }
  } catch (error) {
    startFailed(config, errorCode(error))
    return { error: UNAVAILABLE }
  }
}

/** What one process's conversation needs of a script's options. */
type Conversation = Pick<
  JavaScriptOptions,
  "config" | "names" | "anyTool" | "call" | "signal" | "functions" | "scratch" | "trace"
>

/** `stale`: whether the script's scratch was cleared since it was asked for. */
const launch = async (
  start: Start,
  options: Conversation,
  invocation: JavaScriptInvocation,
  stale: () => boolean
): Promise<JavaScriptResult> => {
  const first = encodeFrame({ type: "start" }, JSON.stringify(start))
  let child: ChildProcess
  try {
    child = await launchHelper()
  } catch (error) {
    startFailed(options.config, errorCode(error))
    return { logs: [], images: [], error: UNAVAILABLE }
  }
  return converse(child, first, options, start.limits, invocation, stale())
}

export type JavaScriptFunctionCheck =
  | { readonly ok: true }
  /** `invalid`: this function never works. `unavailable`: it couldn't be checked now. */
  | { readonly ok: false; readonly reason: "invalid" | "unavailable"; readonly message: string }

/**
 * Enough to compile the largest body twice. The interpreter can't be interrupted while it compiles,
 * so what ends a body made to be slow is `elapsedMs`, and that long a turn can last.
 */
const CHECK_LIMITS = { memoryBytes: 64 * 2 ** 20, activeMs: 2000, elapsedMs: 5000, launchMs: 10_000 }
/** As many of one owner's may wait as one script's calls run at once. */
const checks = checkQueue({ waitMs: 20_000, perOwner: 8 })
const CHECKS_BUSY = "The server is checking too many functions; try again in a moment"

/**
 * Whether a function can be saved: its body is one whole strict async body, and its schemas hold
 * only what a use can check. Compiles it in a helper process and runs none of it. Never rejects.
 *
 * Checks go one at a time beside the scripts' own memory, not out of it: a script may be waiting
 * for this one, and on a small server its room is all there is.
 */
export const checkJavaScriptFunction = async (options: {
  readonly config: JavaScriptConfig
  /** Whose function it is: owners take turns, and checks without one share a place in line. */
  readonly owner?: string
  readonly body: string
  readonly parameters: Readonly<Record<string, unknown>>
  readonly result?: Readonly<Record<string, unknown>> | null | undefined
  readonly signal: AbortSignal
}): Promise<JavaScriptFunctionCheck> => {
  const invalid = (message: string) => ({ ok: false, reason: "invalid", message }) as const
  const unavailable = (message: string) => ({ ok: false, reason: "unavailable", message }) as const
  const { owner = "", body, parameters, result = null, signal } = options
  const limits = resolveLimits(options.config, CHECK_LIMITS)
  if (Buffer.byteLength(body) > limits.sourceBytes)
    return invalid(`The body is larger than ${limits.sourceBytes} bytes`)
  if (parameters.type !== "object") return invalid('The input schema needs type "object"')
  const check: FunctionSource = { body, parameters, result }
  try {
    if (Buffer.byteLength(JSON.stringify([parameters, result])) > limits.sourceBytes)
      return invalid(`The schemas are larger than ${limits.sourceBytes} bytes`)
  } catch {
    return invalid("The schemas can't be written as JSON")
  }
  const turn = await checks.turn(owner, signal)
  if (typeof turn === "string") return unavailable(turn === "stopped" ? STOPPED : CHECKS_BUSY)
  try {
    const protection = await protectionNow(options.config, signal)
    if (typeof protection === "object") return unavailable(protection.error)
    const { value, error } = await launch(
      { code: "", bootstrap: "", names: [], limits, check },
      { config: options.config, names: [], call: () => Promise.reject(new Error("No tools")), signal },
      { parent: undefined, bytes: 0 },
      () => false
    )
    // The checker says what's wrong with a function as its value. An error is the check's own.
    if (error === undefined) return typeof value === "string" ? invalid(value) : { ok: true }
    if ([STOPPED, UNAVAILABLE].includes(error)) return unavailable(error)
    return unavailable(`The function couldn't be checked: ${error.replace(/^The script /, "its check ")}`)
  } catch (error) {
    report("warning", `A saved function couldn't be checked: ${errorCode(error)}`)
    return unavailable(CRASHED)
  } finally {
    turn()
  }
}

/** What Node or setpriv says on its way out, as one of a few known causes. Its own words may quote data. */
const CAUSES: ReadonlyArray<readonly [RegExp, string]> = [
  [/heap out of memory|heap limit/i, "out of memory outside the guest"],
  [/ERR_ACCESS_DENIED/, "Node's permissions refused a file"],
  [/MODULE_NOT_FOUND|ENOENT/, "a file or package is missing"],
  [/bad option/, "this Node lacks an option"],
  [/WebAssembly/, "WebAssembly failed"],
  [/^setpriv:/, "setpriv failed"]
]
const STDERR_LENGTH = 8192

/** Resolves once the process has ended. */
const converse = (
  child: ChildProcess,
  start: Buffer,
  options: Conversation,
  limits: JavaScriptLimits,
  invocation: JavaScriptInvocation,
  stale: boolean
): Promise<JavaScriptResult> =>
  new Promise((resolve) => {
    const result: JavaScriptResult = { logs: [], images: [] }
    const scratch = stale ? undefined : options.scratch?.begin()
    const names = new Set(options.names)
    const isTool = (name: string) =>
      names.has(name) || (options.anyTool !== undefined && name.length <= options.anyTool + 1)
    const handles = new Set<string>()
    const calls = new AbortController()
    const queue: Array<{
      id: number
      name: string
      args: Record<string, unknown>
      by: CallingCode
    }> = []
    /** The use that waits for the calls before it to start. */
    let waiting: { readonly id: number; readonly ended: () => string | undefined; readonly go: () => void } | undefined
    const launchedAt = performance.now()
    let over = false
    let ready = false
    let stderr = ""
    /** Requests of any kind that the script made, and the tool calls among them. */
    let issued = 0
    let made = 0
    let running = 0
    let sent = 0
    let logged = 0
    let bridged = 0
    /** The helper's own time: from when it's ready, unless it's waiting for results. */
    let since: number | undefined
    let elapsedMs = 0

    const finish = (outcome: { value?: unknown; error?: string }) => {
      if (over) return
      over = true
      Object.assign(result, outcome)
      queue.length = 0
      wake()
      calls.abort()
      child.kill("SIGKILL")
    }
    const fail = (error: string) => finish({ error })
    /** The helper broke the protocol, which guest code alone can't do. */
    const distrust = () => {
      report("warning", "An agent JavaScript process was ended: it broke its protocol")
      fail(CRASHED)
    }
    const notStarted = (cause: string) => {
      startFailed(options.config, cause)
      fail(UNAVAILABLE)
    }

    const stop = () => fail(STOPPED)
    let sampling = false
    const timer = setInterval(() => {
      if (over) return
      if (!ready && performance.now() - launchedAt > limits.launchMs) return notStarted("it took too long")
      if (elapsedMs + (since === undefined ? 0 : performance.now() - since) > limits.elapsedMs)
        return fail(`The script ran longer than its limit of ${limits.elapsedMs / 1000} s`)
      if (process.platform !== "linux" || sampling) return
      sampling = true
      residentBytes(child)
        .then(
          (bytes) => {
            if (bytes > limits.memoryBytes + HELPER_OVERHEAD_BYTES) fail("The script used too much memory")
          },
          () => undefined
        )
        .finally(() => (sampling = false))
    }, TICK_MS)

    const bridge = (bytes: number): boolean => {
      bridged += bytes
      if (bridged <= limits.bridgeBytes) return true
      fail(`The script's tool calls and results are larger than ${limits.bridgeBytes} bytes together`)
      return false
    }
    const write = (header: Parameters<typeof encodeFrame>[0], payload: string | Buffer) => {
      since ??= performance.now()
      child.stdin!.write(encodeFrame(header, payload))
    }
    const reply = (id: number, ok: boolean, payload: string | Buffer) => {
      if (over || !bridge(Buffer.byteLength(payload))) return
      sent++
      write({ type: "result", id, ok }, payload)
    }
    const replyError = (
      id: number,
      error: unknown,
      otherwise = { code: "tool_failed", message: "The tool failed" }
    ) => {
      const known = error instanceof JavaScriptCallError
      if (known && error.fatal) return fail(error.message.slice(0, 2000))
      const failure = known
        ? { code: error.code.slice(0, 100), message: error.message.slice(0, 2000), callId: error.callId?.slice(0, 200) }
        : otherwise
      reply(id, false, JSON.stringify(failure))
    }
    const wake = () => {
      // In the order they were made, so the first is the earliest.
      const next = queue[0]
      if (!waiting || (next && next.id < waiting.id && waiting.ended() === undefined)) return
      waiting.go()
      waiting = undefined
    }
    const functions = serveFunctions(options.functions, limits, {
      signal: calls.signal,
      over: () => over,
      earlierStarted: (id, ended) =>
        new Promise((go) => {
          waiting = { id, ended, go }
          wake()
        }),
      source: (name, source) => {
        const payload = JSON.stringify(source)
        if (bridge(Buffer.byteLength(payload))) write({ type: "source", name }, payload)
      },
      grant: (id) => reply(id, true, String(id)),
      refuse: replyError,
      fail: (error, otherwise) =>
        fail(error instanceof JavaScriptCallError && error.fatal ? error.message.slice(0, 2000) : otherwise),
      trace: options.trace
    })
    const endedText = (name: string, by: CallingCode) => {
      const ended = over ? "the script" : by.ended()
      return ended && `${name}: ${ended} ${CALLER_ENDED}`
    }
    const perform = async ({ id, name, args, by }: (typeof queue)[number]) => {
      running++
      try {
        const { frame } = by
        const ended = () => endedText(name, by)
        const context = { signal: calls.signal, invocation, ended, ...(frame === undefined ? {} : { frame }) }
        let value: unknown
        try {
          value = await options.call(name, args, context)
        } finally {
          by.settled()
        }
        if (over) return
        let payload: Awaited<ReturnType<typeof encodeResult>>
        const left = limits.bridgeBytes - bridged
        try {
          payload = await encodeResult(value === undefined ? null : value, { length: left, ...DATA_SHAPE }, () => over)
        } catch (error) {
          if (over) return
          return replyError(id, new JavaScriptCallError("invalid_result", (error as Error).message))
        }
        if (over || payload === undefined) return
        if (payload === "oversized") return void bridge(left + 1)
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
    /** Answers the queued calls whose code is over. They were never made, so nobody else hears of them. */
    const refuseEnded = () => {
      const refused = queue.filter(({ by }) => by.ended() !== undefined)
      if (refused.length === 0) return
      queue.splice(0, queue.length, ...queue.filter((call) => !refused.includes(call)))
      for (const { id, name, by } of refused) {
        by.settled()
        const cause = endedText(name, by)!
        options.trace?.ended(id, { ok: false, message: cause, failure: { why: "refused", cause, passed: false } })
        replyError(id, new JavaScriptCallError("caller_ended", cause))
      }
    }
    /** In the order the script made them, a few at a time. */
    const dispatch = () => {
      while (!over && running < limits.concurrentCalls && queue.length > 0) void perform(queue.shift()!)
      wake()
    }

    const receive = (header: unknown, payload: string) => {
      const message = fromHelper(header)
      if (!message || (message.type === "ready") === ready) return distrust()
      switch (message.type) {
        case "ready":
          ready = true
          since = performance.now()
          return
        case "call": {
          if (message.id !== ++issued || !isTool(message.name) || !withinShape(payload, DATA_SHAPE)) return distrust()
          const by = functions.called(message.frame ?? 0)
          if (!by) return distrust()
          if (options.trace) {
            const args = startOf(payload, options.trace.length)
            options.trace.made({
              kind: "tool",
              id: message.id,
              caller: message.frame || null,
              name: message.name,
              args
            })
          }
          if (++made > limits.calls) return fail(`The script made more than ${limits.calls} tool calls`)
          if (!bridge(Buffer.byteLength(payload))) return
          const args = JSON.parse(payload) as unknown
          if (typeof args !== "object" || args === null || Array.isArray(args)) return distrust()
          queue.push({ id: message.id, name: message.name, args: args as Record<string, unknown>, by })
          return dispatch()
        }
        case "begin":
          if (message.id !== ++issued || !functions.begin(message.id, message.name, message.caller, payload)) distrust()
          return
        case "end":
          if (message.id !== ++issued || !functions.end(message.id, message.frame, message.ok, payload)) distrust()
          return
        case "closed":
          if (!functions.close(message.frame)) return distrust()
          refuseEnded()
          return wake()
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
          // Its clock stops only for a call the server still owes a result.
          if (issued === sent) return distrust()
          elapsedMs += performance.now() - since
          since = undefined
          return
        case "scratchActivity":
          return scratch?.observe(payload, message.final) ? undefined : distrust()
        case "scratchWrite":
          return scratch?.write(message.key, message.deleted ? undefined : payload) ? undefined : distrust()
        case "done":
          if (scratch && message.outcome !== "error" && !scratch.settled()) return distrust()
          if (message.outcome === "error") return fail(payload.slice(0, 4000))
          if (functions.open() > 0) return distrust()
          if (message.outcome === "empty") return finish({})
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
      try {
        for (const { header, payload } of reader.push(chunk)) {
          receive(header, payload)
          if (over) return
        }
      } catch {
        distrust()
      }
    })
    child.stderr!.on("data", (chunk: Buffer) => {
      if (stderr.length < STDERR_LENGTH) stderr += chunk.toString("latin1", 0, STDERR_LENGTH)
    })
    // A helper that ended says so through "close"; a write that crossed with it doesn't matter.
    child.stdin!.on("error", () => undefined)
    child.once("close", (code, signal) => {
      if (!over) {
        const cause = CAUSES.find(([pattern]) => pattern.test(stderr))?.[1]
        const ending = `${signal === null ? `exit code ${code}` : signal}${cause ? `, ${cause}` : ""}`
        if (ready) {
          const during = since === undefined ? "waiting for a tool" : "running a script"
          report("warning", `An agent JavaScript process ended by itself while ${during}: ${ending}`)
          fail(CRASHED)
        } else notStarted(ending)
      }
      clearInterval(timer)
      options.signal.removeEventListener("abort", stop)
      if (scratch) result.scratch = scratch.finish(result.error === undefined, invocation)
      resolve(result)
    })
    options.signal.addEventListener("abort", stop, { once: true })
    if (options.signal.aborted) return stop()
    if (stale) return fail(CLEARED)
    for (const [key, value] of scratch?.entries() ?? [])
      child.stdin!.write(encodeFrame({ type: "scratch", key }, value))
    child.stdin!.write(start)
  })
