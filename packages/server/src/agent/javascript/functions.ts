// The server's side of `fn` (spec/JAVASCRIPT.md §9): which saved functions a script may use, whose
// use each call belongs to, and that every use is allowed and recorded before its code runs. The
// helper (helper.ts) runs the code and checks values; nothing it says is taken on trust here.
import type { JavaScriptLimits } from "./limits.ts"
import type { FunctionSource, TracedFailure, TracedText } from "./protocol.ts"

/** One callable name: an exact revision and its signature, frozen for the script. */
export interface JavaScriptFunction {
  readonly name: string
  readonly functionId: string
  readonly revisionId: string
  readonly parameters: Readonly<Record<string, unknown>>
  /** Null or absent: the result isn't declared, and isn't checked. */
  readonly result?: Readonly<Record<string, unknown>> | null
}

/** What gives a script `fn`. */
export interface JavaScriptFunctions {
  /** Every function this actor may use. Their sources stay here until one is used. */
  readonly table: ReadonlyArray<JavaScriptFunction>
  /**
   * Checks, before each use, that this exact revision may still be used, and gives its source.
   * The first argument is an entry of `table`. Reject with a JavaScriptCallError to tell the script why
   * not; any other rejection reads as unavailable.
   */
  readonly load: (
    fn: JavaScriptFunction,
    signal: AbortSignal
  ) => Promise<{ readonly function: Pick<JavaScriptFunction, "functionId" | "revisionId">; readonly body: string }>
  /**
   * Records a use before its code runs. By then every call the script made earlier was handed to
   * `call`, or refused because its code had ended; those may still be running. `parent` is the frame
   * that called it, null for the script itself. The frame it answers comes with every call the code
   * makes. A null frame, or a rejection, ends the script: nothing runs unrecorded. The script's
   * error is a general one, unless the rejection is a JavaScriptCallError that is `fatal`. The same
   * goes for `end`.
   */
  readonly begin: (
    fn: JavaScriptFunction,
    parent: number | null,
    signal: AbortSignal
  ) => Promise<{ readonly frame: number | null }>
  /**
   * Records its end before the caller goes on. All its calls have ended by then. It doesn't wait for
   * the `begin` of a use that is still behind calls that can't start yet. Uses still open when the
   * script's result is there were cut off with it, and get no `end`.
   */
  readonly end: (
    frame: number,
    outcome: {
      readonly status: "completed" | "failed"
      readonly error?: { readonly code: string; readonly message: string }
    },
    signal: AbortSignal
  ) => Promise<unknown>
}

/**
 * What a script asked for, for a test to show (functions/functionTest.ts): the runtime works the same
 * without one. Called as it happens, so a hook must neither throw nor wait.
 */
export interface JavaScriptTrace {
  /** The most characters of one call's arguments or result it's given. */
  readonly length: number
  /**
   * A tool or function call, in the order the code made them. `caller`: the `id` of the function
   * use whose code made it, null for the script's own.
   */
  readonly made: (call: {
    readonly kind: "tool" | "function"
    readonly id: number
    readonly caller: number | null
    readonly name: string
    readonly args: TracedText
  }) => void
  /**
   * What a function use came to; one still open when the script ends has no end. A tool call reports
   * through `call`, and here only when it's refused before `call` hears of it: its code was over.
   */
  readonly ended: (
    id: number,
    outcome:
      | { readonly ok: true; readonly result: TracedText | undefined }
      | { readonly ok: false; readonly message: string; readonly failure: TracedFailure }
  ) => void
}

const isText = (value: unknown, length: number): value is TracedText => {
  const { text, bytes } = (value ?? {}) as { readonly text?: unknown; readonly bytes?: unknown }
  return typeof text === "string" && text.length <= length && Number.isSafeInteger(bytes) && (bytes as number) >= 0
}

/** Safe as a member of `fn`, and in the file names errors are located by. */
const isName = (name: string) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) && name !== "then"

/** Why the table can't be offered, or undefined. */
export const tableProblem = (table: ReadonlyArray<JavaScriptFunction>): string | undefined => {
  const seen = new Set<string>()
  for (const { name } of table) {
    if (!isName(name)) return `A saved function can't be called ${JSON.stringify(name.slice(0, 80))}`
    if (seen.has(name)) return `Two saved functions are called ${JSON.stringify(name)}`
    seen.add(name)
  }
  return undefined
}

interface Use {
  readonly fn: JavaScriptFunction
  readonly parent: Use | undefined
  /** What `begin` answered. Undefined until it has. */
  frame: number | undefined
  /** Whether its turn to be loaded came. Until then the end of its caller's code refuses it at once. */
  reached: boolean
  /** Calls and uses its code began that haven't been answered. */
  running: number
  /** Its code is over, though what it began may still be running. */
  closed: boolean
}

/** What serving functions needs of the conversation with the helper (runtime.ts). */
interface Conversation {
  readonly signal: AbortSignal
  readonly over: () => boolean
  /** The id of the earliest call that still waits to start. `advance` is to be called when it changes. */
  readonly firstQueued: () => number | undefined
  readonly source: (name: string, source: FunctionSource) => void
  readonly grant: (id: number) => void
  /** The script's own error, where that's what it is, or `otherwise`. */
  readonly refuse: (id: number, error: unknown, otherwise: { readonly code: string; readonly message: string }) => void
  /** Ends the script, with the error's own words if it's a fatal one of ours. */
  readonly fail: (error: unknown, otherwise: string) => void
  readonly trace: JavaScriptTrace | undefined
}

/** Whose code a call is. */
export interface CallingCode {
  /** What `begin` answered for its use. Undefined for the script's own code. */
  readonly frame: number | undefined
  /** The code that is over, its own or a caller's, so that the call mustn't start any more. */
  readonly ended: () => string | undefined
  /** Once, when the call is done or refused. */
  readonly settled: () => void
}

export const CALLER_ENDED = "ended before this could begin"
const UNRECORDED = "The script was ended because the use of a saved function couldn't be recorded"

export const serveFunctions = (
  functions: JavaScriptFunctions | undefined,
  limits: JavaScriptLimits,
  { signal, over, firstQueued, source, grant, refuse, fail, trace }: Conversation
) => {
  const table = new Map(functions?.table.map((fn) => [fn.name, fn]))
  /** By the id of the request that began it, until it ends. */
  const uses = new Map<number, Use>()
  const sent = new Set<string>()
  let count = 0
  let scriptClosed = false
  /** Uses that wait for the calls made before them to start, in the script's order. */
  const waiting: Array<{ readonly id: number; readonly use: Use }> = []
  /**
   * One record at a time. Ends join when they're asked for, uses once the calls before them have
   * started: that can take as long as an approval, and no other function's end may wait for it.
   */
  let records: Promise<void> = Promise.resolve()
  const record = (step: () => Promise<void>) => {
    records = records.then(async () => {
      if (over()) return
      try {
        await step()
      } catch (error) {
        if (!over()) fail(error, UNRECORDED)
      }
    })
  }

  /** The use whose code is calling, undefined for the script's own. Null: no such code is running. */
  const caller = (id: number): Use | undefined | null => {
    if (id === 0) return undefined
    const use = uses.get(id)
    return use?.frame === undefined ? null : use
  }

  /** The nearest of this code and all it runs for that is over: then none of it may start anything. */
  const endedOf = (use: Use | undefined): string | undefined => {
    for (let next = use; next; next = next.parent) if (next.closed) return `fn.${next.fn.name}`
    return scriptClosed ? "the script" : undefined
  }

  const callProblem = (fn: JavaScriptFunction, parent: Use | undefined) => {
    const stack: Array<JavaScriptFunction> = [fn]
    for (let use = parent; use; use = use.parent) stack.unshift(use.fn)
    const path = stack.map(({ name }) => `fn.${name}`).join(" → ")
    if (stack.slice(0, -1).some(({ functionId }) => functionId === fn.functionId))
      return { code: "function_cycle", message: `Functions can't call themselves: ${path}` }
    return stack.length > limits.functionDepth
      ? {
          code: "function_depth",
          message: `Functions can call each other at most ${limits.functionDepth} deep: ${path}`
        }
      : undefined
  }

  /** Answers a use that never began. */
  const drop = (id: number, error: unknown, otherwise: { readonly code: string; readonly message: string }) => {
    const { parent } = uses.get(id)!
    uses.delete(id)
    if (parent) parent.running--
    // The words `refuse` answers with. A fatal error ends the script instead.
    const { message } = error instanceof Error && "code" in error && "fatal" in error ? error : otherwise
    trace?.ended(id, { ok: false, message, failure: { why: "refused", cause: message, passed: false } })
    refuse(id, error, otherwise)
  }
  /** Drops it if its caller's code is over. */
  const abandoned = (id: number, { fn, parent }: Use) => {
    const ended = endedOf(parent)
    if (ended) drop(id, undefined, { code: "caller_ended", message: `fn.${fn.name}: ${ended} ${CALLER_ENDED}` })
    return ended !== undefined
  }

  const open = async (id: number, use: Use) => {
    // Refused while it waited its turn.
    if (!uses.has(id)) return
    use.reached = true
    const { fn, parent } = use
    const refused = (error: unknown, message: string) =>
      drop(id, error, { code: "function_unavailable", message: `fn.${fn.name} ${message}` })
    const problem = callProblem(fn, parent)
    if (problem) return drop(id, undefined, problem)
    let loaded: Awaited<ReturnType<JavaScriptFunctions["load"]>>
    try {
      loaded = await functions!.load(fn, signal)
    } catch (error) {
      return over() ? undefined : refused(error, "isn't available")
    }
    if (over() || abandoned(id, use)) return
    // Whatever it answered, only a body of this very revision is one.
    const { body, function: found } = (loaded ?? {}) as Partial<typeof loaded>
    if (typeof body !== "string" || !found) return refused(undefined, "isn't available")
    if (found.functionId !== fn.functionId || found.revisionId !== fn.revisionId)
      return refused(undefined, "isn't available in the revision this script has")
    if (Buffer.byteLength(body) > limits.sourceBytes)
      return refused(undefined, `is larger than ${limits.sourceBytes} bytes`)
    const frame = (await functions!.begin(fn, parent?.frame ?? null, signal))?.frame
    if (over()) return
    if (typeof frame !== "number") return fail(undefined, UNRECORDED)
    use.frame = frame
    if (!sent.has(fn.name)) {
      sent.add(fn.name)
      source(fn.name, { body, parameters: fn.parameters, result: fn.result ?? null })
    }
    grant(id)
  }

  /** Gives their turn, in order, to the uses with no call before them left to start. */
  const advance = () => {
    while (waiting.length > 0 && waiting[0]!.id < (firstQueued() ?? Infinity)) {
      const { id, use } = waiting.shift()!
      record(() => open(id, use))
    }
  }

  return {
    advance,
    /** False when no such code is running, which only a helper that lies can say. */
    called: (frame: number): CallingCode | false => {
      const use = caller(frame)
      if (use === null || endedOf(use) !== undefined) return false
      if (use) use.running++
      return { frame: use?.frame, ended: () => endedOf(use), settled: () => void (use && use.running--) }
    },
    /**
     * This code is over: nothing it or its callees asked for may start any more. Refuses their uses
     * whose turn hasn't come, whatever those wait behind. False as for `called`, or twice.
     */
    close: (id: number): boolean => {
      const use = caller(id)
      if (use === null || (use ? use.closed : scriptClosed)) return false
      if (use) use.closed = true
      else scriptClosed = true
      for (const [waitingId, waitingUse] of uses) if (!waitingUse.reached) abandoned(waitingId, waitingUse)
      return true
    },
    begin: (id: number, name: string, from: number, payload: string): boolean => {
      const fn = table.get(name)
      const parent = caller(from)
      if (!fn || parent === null || endedOf(parent) !== undefined) return false
      if (trace) {
        const args = payload === "" ? undefined : (JSON.parse(payload) as unknown)
        if (!isText(args, trace.length)) return false
        trace.made({ kind: "function", id, caller: from === 0 ? null : from, name, args })
      }
      if (++count > limits.functionCalls) {
        fail(undefined, `The script used saved functions more than ${limits.functionCalls} times`)
        return true
      }
      const use: Use = { fn, parent, frame: undefined, reached: false, running: 0, closed: false }
      uses.set(id, use)
      if (parent) parent.running++
      waiting.push({ id, use })
      advance()
      return true
    },
    end: (id: number, from: number, ok: boolean, payload: string): boolean => {
      const use = caller(from)
      if (!use || use.running > 0) return false
      const error = ok
        ? undefined
        : (JSON.parse(payload) as {
            readonly code?: unknown
            readonly message?: unknown
            readonly traced?: TracedFailure
          })
      if (trace && error)
        trace.ended(from, {
          ok: false,
          message: String(error.message),
          failure: error.traced ?? { why: "thrown", cause: String(error.message), passed: false }
        })
      else if (trace) {
        const result = payload === "" ? undefined : (JSON.parse(payload) as unknown)
        if (result !== undefined && !isText(result, trace.length)) return false
        trace.ended(from, { ok: true, result })
      }
      uses.delete(from)
      use.closed = true
      record(async () => {
        await functions!.end(
          use.frame!,
          error
            ? {
                status: "failed",
                error: { code: String(error.code).slice(0, 200), message: String(error.message).slice(0, 4000) }
              }
            : { status: "completed" },
          signal
        )
        if (over()) return
        if (use.parent) use.parent.running--
        grant(id)
      })
      return true
    },
    /** Uses that haven't ended. */
    open: () => uses.size
  }
}
