// One script's process: QuickJS compiled to WebAssembly, holding one fresh context, and the
// pipe to the server. runtime.ts starts it with no permissions and ends it when the script is
// done, so little here is reused or cleaned up. It holds nothing worth protecting: names,
// limits and what the tools returned.
//
// The script runs in one realm (QuickJS calls it a context) and each use of a saved function in a
// fresh one. They share the interpreter's memory, clock and stack, but no object: this side takes
// text from one and gives it to another, and knows whose every request is by the realm it came from.
import { writeSync } from "node:fs"
import variant from "@jitl/quickjs-wasmfile-release-sync"
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSSyncVariant
} from "quickjs-emscripten-core"
import { DATA_SHAPE, makeEncoder } from "./data.ts"
import { type Guest, guestPrelude, type GuestConfig, type GuestHost } from "./guest.ts"
import { SCRATCH_KEY_LENGTH, ScratchDraft } from "./scratchData.ts"
import {
  encodeFrame,
  FrameReader,
  type FromHelper,
  type FunctionSource,
  GUEST_STACK_BYTES,
  INTERPRETER_BYTES,
  type Start,
  startOf,
  type ToHelper,
  type TracedFailure
} from "./protocol.ts"
import { type Checker, makeChecker, makeSchemas } from "./schemaGuest.ts"

/** Node's own global, which its types leave to the browser's. */
declare const WebAssembly: {
  readonly Memory: new (pages: { initial: number; maximum: number }) => { readonly buffer: ArrayBuffer }
}

const PAGE = 65_536
/** The interpreter's memory grows by a twentieth at least: with less than that left, it's full. */
const LEAST_GROWTH = 1.05
/** So a loop of empty lines ends too. */
const MAX_LOGS = 1000
const SCRIPT = "script.js"
/** The body starts on the line after this, so its columns are its own and its lines one off. */
const BEFORE = "async function () {\n"

/** Synchronous, so what a script did reaches the server even if it never yields again. */
const send = (header: FromHelper, payload?: string | Buffer) => {
  const frame = encodeFrame(header, payload)
  for (let sent = 0; sent < frame.length;) {
    try {
      sent += writeSync(1, frame, sent)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") process.exit(1)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
    }
  }
}

/** Free guest memory that must remain for this side's small allocations each time it acts in the guest. */
const HOST_ROOM = 64 * 1024
/** For a new realm with the prelude in it, which takes a quarter of this. */
const REALM_ROOM = 512 * 1024
const COLLECT_BYTES = 8 * 2 ** 20

/** One realm: the script's, or one use of a saved function's. */
interface Realm {
  readonly context: QuickJSContext
  readonly guest: Record<keyof Guest, QuickJSHandle>
}

/** Whose code is acting: the script (id 0), or one use of a function, by the id of its `begin`. */
interface Actor {
  readonly id: number
  /** The function's name. Undefined for the script. */
  readonly name: string | undefined
  readonly caller: Actor | undefined
  realm: Realm | undefined
  /** Its code may still act. */
  open: boolean
  /** Its calls that aren't settled. */
  waiting: number
  /** What became of a use, from when its code is done until its own calls are settled too. */
  outcome: Outcome | undefined
}
interface Failure {
  readonly code: string
  readonly message: string
  readonly callId?: string | undefined
  /** For a trace. */
  readonly traced: TracedFailure
}
/** `value`: JSON text, or undefined when nothing was returned. */
type Outcome = { readonly value: QuickJSHandle | undefined } | Failure

const start = async (
  { code, bootstrap, names, limits, scratchBytes, functions, check, trace, anyTool }: Start,
  entries: Map<string, Buffer>
) => {
  // This maximum is the heap limit. QuickJS's own can't be: compiled to WebAssembly it counts a
  // few bytes for each allocation, whatever its size, and so refuses only single large ones.
  const maximum = Math.floor((limits.memoryBytes + INTERPRETER_BYTES) / PAGE)
  const memory = new WebAssembly.Memory({ initial: 256, maximum })
  const own = newVariant(variant, { wasmMemory: memory })
  let wasm!: { readonly _malloc: (size: number) => number; readonly _free: (at: never) => void }
  const kept: QuickJSSyncVariant = {
    ...own,
    importModuleLoader: async () => {
      const imported = await own.importModuleLoader()
      const inner = "default" in imported ? imported.default : imported
      const load = "default" in inner ? inner.default : inner
      return async (options) => {
        const loaded = await load(options)
        wasm = loaded
        return loaded
      }
    }
  }
  const quickjs = await newQuickJSWASMModuleFromVariant(kept)
  // All of it loaded: what fails from here on is the script's run, not the server's setup.
  send({ type: "ready" })
  const runtime = quickjs.newRuntime()
  runtime.setMemoryLimit(limits.memoryBytes)
  runtime.setMaxStackSize(GUEST_STACK_BYTES)
  /** For compiling bodies and checking data. No script or function ever runs here. */
  const trusted = runtime.newContext()

  let copied = 0
  for (const value of entries.values()) copied += value.length
  /**
   * Before `scratch` copies another text of this size. V8 lets the last copies pile up past what
   * this process may use beside a full guest.
   */
  const copying = (bytes: number) => {
    if (copied > COLLECT_BYTES) {
      copied = 0
      globalThis.gc?.()
    }
    copied += bytes
  }
  const scratch = new ScratchDraft(entries, scratchBytes ?? 0)
  let sentActivity = ""
  /** Before anything that may end the script from outside, and once at its own end. */
  const sendActivity = (final: boolean) => {
    if (scratchBytes === undefined || !(final || scratch.news)) return
    const activity = JSON.stringify(scratch.activity())
    if (!final && activity === sentActivity) return
    sentActivity = activity
    send({ type: "scratchActivity", final }, activity)
  }

  let done = false
  let activeMs = 0
  let enteredAt = 0
  let expired = false
  const parent = process.ppid
  runtime.setInterruptHandler(() => {
    // The server is gone: nothing else ends a script that never yields.
    if (process.ppid !== parent) process.exit(1)
    expired ||= activeMs + performance.now() - enteredAt > limits.activeMs
    return expired
  })

  const finish = (outcome: "value" | "empty" | "error", text?: string) => {
    if (done) return
    done = true
    sendActivity(true)
    if (outcome !== "error")
      for (const [key, value] of scratch.changes()) {
        copying(value?.length ?? 0)
        send({ type: "scratchWrite", key, deleted: value === undefined }, value)
      }
    send({ type: "done", outcome }, text)
  }
  const outOfMemory = () =>
    finish("error", `The script ran out of memory (limit ${Math.floor(limits.memoryBytes / 2 ** 20)} MiB)`)
  /**
   * Whether the guest has room for these at once. Asked before this side puts anything in it,
   * because the library doesn't check its allocations: it would write over the interpreter.
   */
  const room = (...sizes: Array<number>): boolean => {
    const places = [...sizes, HOST_ROOM].map((size) => wasm._malloc(size))
    for (const place of places) if (place !== 0) wasm._free(place as never)
    return !places.includes(0)
  }
  /** For text's copy as UTF-8, and as the guest's own string: a byte a character within Latin-1. */
  const roomForText = (value: string) =>
    room(Buffer.byteLength(value) + 1, value.length * (/[^\0-\xff]/.test(value) ? 2 : 1) + 64)
  /** Text for any realm. Undefined, with the script over, when there's no room for it. */
  const newText = (value: string) => (roomForText(value) ? trusted.newString(value) : outOfMemory())
  const scriptLines = code.split("\n").length
  const finishError = (name: string, message: string, stack: string) => {
    if (expired) return finish("error", `The script ran longer than its limit of ${limits.activeMs / 1000} s`)
    // Text that doesn't fit when it's read comes out empty.
    if (message.startsWith("out of memory") || (name === "" && message === "" && stack === "")) return outOfMemory()
    // What QuickJS throws when there's no room for an error either, though a script can too.
    if (message === "The script threw null")
      return finish(
        "error",
        `The script threw null, usually because it ran out of memory (limit ${Math.floor(limits.memoryBytes / 2 ** 20)} MiB)`
      )
    const at = /script\.js:(\d{1,9})(?::(\d{1,9}))?/.exec(stack)
    const line = at ? Math.min(scriptLines, Math.max(1, Number(at[1]) - 1)) : 0
    const place = at ? ` (line ${line}${at[2] ? `, column ${at[2]}` : ""})` : ""
    finish("error", `${name}: ${message}${place}`)
  }

  /** Runs guest code on the script's clock. False once the script is over, as an error makes it by default. */
  const enter = (run: () => { error?: QuickJSHandle | undefined }, failed = finishError): boolean => {
    if (!room()) {
      outOfMemory()
      return false
    }
    enteredAt = performance.now()
    let thrown: { name?: unknown; message?: unknown; stack?: unknown } | null | undefined
    try {
      const { error } = run()
      if (error) {
        thrown = trusted.dump(error) as typeof thrown
        error.dispose()
      }
    } catch (error) {
      // V8's own stack ran out inside the interpreter, or the interpreter trapped. Its state is
      // no longer sound, so the script can't go on. With all its memory taken, that's why: some
      // of its built-ins trap when an allocation fails, instead of throwing.
      // A definition that does this does it every time: the stacks are as large for every use.
      if (check && error instanceof RangeError)
        finish("value", JSON.stringify("SyntaxError: The body is nested too deeply"))
      if (!(error instanceof RangeError) && memory.buffer.byteLength * LEAST_GROWTH > maximum * PAGE) outOfMemory()
      finish(
        "error",
        error instanceof RangeError
          ? "RangeError: The script is nested or recurses too deeply"
          : "The JavaScript runtime stopped unexpectedly"
      )
    }
    activeMs += performance.now() - enteredAt
    // Compiling, and some built-ins, never ask whether to stop.
    expired ||= activeMs > limits.activeMs
    if (expired) finishError("", "", "")
    else if (thrown !== undefined)
      failed(String(thrown?.name ?? "Error"), String(thrown?.message ?? thrown), String(thrown?.stack ?? ""))
    return !done
  }

  /** The value of fixed or already checked source, or undefined when it failed. */
  const evaluate = (realm: QuickJSContext, source: string, file: string) => {
    let value: QuickJSHandle | undefined
    if (!roomForText(source)) return void outOfMemory()
    enter(() => {
      const result = realm.evalCode(source, file, { type: "global", strict: true })
      if (!result.error) value = result.value
      return result
    })
    return value
  }
  const call = (realm: QuickJSContext, target: QuickJSHandle, ...args: Array<QuickJSHandle>) =>
    enter(() => realm.callFunction(target, realm.undefined, ...args))

  /**
   * Why a function's body isn't one whole strict async body, or "". Compiles without running. Text
   * that closes the function early can go on as something else, but not as both of these: after the
   * closing bracket the first takes a new statement, and the second only a comma or a bracket.
   */
  const bodyProblem = (body: string, file: string): string => {
    const lines = body.split("\n").length
    const compile = (source: string): string => {
      let problem = ""
      if (!roomForText(source)) return (outOfMemory(), "")
      enter(
        () => {
          const compiled = trusted.evalCode(source, file, { type: "global", strict: true, compileOnly: true })
          if (!compiled.error) compiled.value.dispose()
          return compiled
        },
        (name, message, stack) => {
          if (message.startsWith("out of memory") || message === "null") return outOfMemory()
          // The interpreter's stack is the same for every use, so this one never works.
          if (message === "stack overflow") return void (problem = "SyntaxError: The body is nested too deeply")
          if (name !== "SyntaxError") return finishError(name, message, "")
          const at = /:(\d{1,9}):(\d{1,9})/.exec(stack)
          const line = at ? Math.min(lines, Math.max(1, Number(at[1]) - 1)) : 0
          problem = `${name}: ${message}${at ? ` (line ${line}, column ${at[2]})` : ""}`
        }
      )
      return problem
    }
    const problem = compile(`async function body(args) {\n${body}\n}`)
    if (done || problem) return problem
    return compile(`({async body(args) {\n${body}\n}})`) && "SyntaxError: The body has an unmatched closing bracket"
  }

  let checker: Record<keyof Checker, QuickJSHandle> | undefined
  /** What the checker answers: the problem, or "". `label` names what couldn't be checked. */
  const ask = (
    method: keyof Checker,
    args: ReadonlyArray<QuickJSHandle>,
    failed: (name: string, message: string) => string
  ): string => {
    if (!checker) {
      const made = evaluate(trusted, `(${makeChecker.toString()})((${makeSchemas.toString()})())`, "prelude.js")
      if (!made || done) return ""
      checker = { define: trusted.getProp(made, "define"), check: trusted.getProp(made, "check") }
    }
    let problem = ""
    enter(
      () => {
        const answer = trusted.callFunction(checker![method], trusted.undefined, ...args)
        if (!answer.error) {
          if (trusted.typeof(answer.value) === "string") problem = trusted.getString(answer.value) || "It has a problem"
          answer.value.dispose()
        }
        return answer
      },
      (name, message) => {
        if (message.startsWith("out of memory") || message === "null") return outOfMemory()
        problem = failed(name, message)
      }
    )
    return problem
  }
  /** Why this definition can't be used, or "". It's kept in the checker under its name. */
  const definitionProblem = (name: string, { body, ...schemas }: FunctionSource, file: string): string => {
    const problem = bodyProblem(body, file)
    if (done || problem) return problem
    const given = [newText(name), newText(JSON.stringify(schemas))]
    if (done) return ""
    const found = ask("define", given as Array<QuickJSHandle>, (kind, message) => {
      finishError(kind, message, "")
      return ""
    })
    for (const handle of given) handle!.dispose()
    return found
  }

  if (check) {
    const problem = definitionProblem("body", check, "fn.body")
    finish("value", JSON.stringify(problem || null))
    return { settle: () => undefined, source: () => undefined }
  }

  const newActor = (id: number, name?: string, caller?: Actor): Actor => ({
    id,
    name,
    caller,
    realm: undefined,
    open: false,
    waiting: 0,
    outcome: undefined
  })
  const whatOf = ({ name }: Actor) => (name === undefined ? "the script" : `fn.${name}`)
  const script = newActor(0)
  /** Calls and uses that code still waits for, whoever made them. */
  let waiting = 0
  /** Requests made, and those answered. */
  let issued = 0
  let settled = 0
  /** What each answer goes to. */
  const requests = new Map<number, (ok: boolean, payload: string) => void>()
  /** What's to do once no guest code is on the stack. */
  const tasks: Array<() => void> = []
  /** Realms of uses that are over. */
  const over: Array<Realm> = []
  /** Each function's body, as UTF-8: every use compiles it in a realm of its own. */
  const definitions = new Map<string, { readonly body: Buffer; readonly problem: string }>()
  /** Images of this script's results, and whether each was shown. */
  const images = new Map<string, boolean>()
  let shown = 0
  /** A tool's own result is being handed over. */
  let settling = false
  /** The bootstrap's globals. */
  let globals: ReadonlyArray<string> = []

  /** The nearest of this code and all it runs for that is over: then none of it may start anything. */
  const closedOf = (actor: Actor): Actor | undefined => {
    let closed: Actor | undefined
    for (let next: Actor | undefined = actor; next; next = next.caller) if (!next.open) closed ??= next
    return closed
  }
  /** Before every request: what the script did by now is known however it goes on. */
  const request = (answered: (ok: boolean, payload: string) => void): number => {
    sendActivity(false)
    requests.set(++issued, answered)
    return issued
  }
  const CALLS = functions ? "calls" : "tool calls"
  const withCancelled = (message: string) =>
    waiting > 0 ? `${message}. ${waiting} unfinished ${CALLS} were cancelled` : message
  /** Gives code the answer to one of its calls. */
  const answer = (actor: Actor, id: number, ok: boolean, text: QuickJSHandle | undefined) => {
    waiting--
    actor.waiting--
    const { context, guest } = actor.realm!
    call(context, guest.settle, context.newNumber(id), ok ? context.true : context.false, text ?? context.undefined)
    // What it left running is over now, so it is.
    if (!actor.open) tasks.push(() => conclude(actor))
  }
  const answerFailure = (
    actor: Actor,
    id: number,
    failure: Omit<Failure, "traced"> & { readonly function?: string }
  ) => {
    const text = newText(JSON.stringify(failure))
    if (!text) return
    answer(actor, id, false, text)
    text.dispose()
  }

  /** What a trace shows of data, or "" of none. The script is over when there was no room to read it. */
  const tracedJson = (data: QuickJSHandle | undefined): string => {
    if (data === undefined) return ""
    const json = jsonOf(data)
    return json === "" ? "" : JSON.stringify(startOf(json, trace!))
  }

  /** Reports a use's end once its own calls are settled. The caller goes on when that's recorded. */
  const conclude = (use: Actor) => {
    const { outcome, caller } = use
    if (done || !outcome || use.waiting > 0) return
    use.outcome = undefined
    const failure = "code" in outcome ? outcome : undefined
    const gave = failure || trace === undefined ? undefined : tracedJson((outcome as Exclude<Outcome, Failure>).value)
    if (done) return
    const id = request(() => {
      if (failure) {
        const { code, message, callId } = failure
        answerFailure(caller!, use.id, { code, message, callId, function: use.name! })
      } else {
        const { value } = outcome as Exclude<Outcome, Failure>
        answer(caller!, use.id, true, value)
        value?.dispose()
      }
      if (use.realm) over.push(use.realm)
    })
    const error =
      failure &&
      JSON.stringify({
        code: failure.code,
        message: failure.message,
        ...(trace !== undefined && { traced: { ...failure.traced, cause: failure.traced.cause.slice(0, 4000) } })
      })
    send({ type: "end", id, frame: use.id, ok: !failure }, error ?? gave)
  }
  const endUse = (use: Actor, outcome: Outcome) => {
    use.open = false
    use.outcome = outcome
    conclude(use)
  }
  const checked = (name: string, kind: "args" | "result", data: QuickJSHandle | undefined): string => {
    const given = [newText(name), newText(kind)]
    if (done) return ""
    const problem = ask(
      "check",
      [...(given as Array<QuickJSHandle>), data ?? trusted.undefined],
      (_kind, message) => `${kind} can't be checked: ${message === "stack overflow" ? "nested too deeply" : message}`
    )
    for (const handle of given) handle!.dispose()
    return problem
  }

  const text = (handle: QuickJSHandle) => trusted.getString(handle)
  const given = (handle: QuickJSHandle | undefined) =>
    handle && trusted.typeof(handle) === "string" ? text(handle) : undefined
  let logged = 0
  let logs = 0
  /** JSON is never empty, unless there was no room to read it. */
  const jsonOf = (handle: QuickJSHandle | undefined) => {
    const json = text(handle!)
    if (json === "") outOfMemory()
    return json
  }
  /** A string that crossed as JSON. Undefined, with the script over, when there was no room to read it. */
  const keyOf = (handle: QuickJSHandle | undefined) => {
    const json = jsonOf(handle)
    return json === "" ? undefined : (JSON.parse(json) as string)
  }

  type Answer = QuickJSHandle | { error: QuickJSHandle } | void
  /** `realm`: the one these are given to, whose code is this actor's. */
  const hostFor = (
    actor: Actor,
    realm: QuickJSContext
  ): { [Name in keyof GuestHost]: (...args: Array<QuickJSHandle>) => Answer } => ({
    closed: () => {
      const closed = closedOf(actor)
      return closed && realm.newString(whatOf(closed))
    },
    close: () => {
      // At once, not with its end: that waits for these calls, and most may not have started.
      if (actor.open && actor.waiting > 0) send({ type: "closed", frame: actor.id })
      actor.open = false
      return realm.newNumber(actor.waiting)
    },
    call: (name, args) => {
      const payload = text(args!)
      const tool = keyOf(name)
      // Never empty, unless there was no room to read it.
      if (payload === "" || tool === undefined) return outOfMemory()
      // Said before it's made: a call refused here never was, and the server counts those made.
      if (Buffer.byteLength(payload) > limits.argumentBytes)
        return realm.newString(`arguments is larger than ${limits.argumentBytes} bytes of JSON`)
      waiting++
      actor.waiting++
      const id = request((ok, result) => {
        const value = newText(result)
        if (!value) return
        settling = ok
        answer(actor, id, ok, value)
        settling = false
        value.dispose()
      })
      send({ type: "call", id, name: tool, frame: actor.id }, payload)
      return realm.newNumber(id)
    },
    use: (name, args) => {
      const chosen = text(name!)
      if (chosen === "") return outOfMemory()
      const shown = trace === undefined ? undefined : tracedJson(args)
      if (done) return
      waiting++
      actor.waiting++
      // Kept as the guest's own string, so it counts as the script's memory.
      const data = args!.dup()
      const id = request((ok, payload) => {
        if (ok) begin(newActor(id, chosen, actor), data)
        else answerFailure(actor, id, JSON.parse(payload) as Failure)
        data.dispose()
      })
      send({ type: "begin", id, name: chosen, caller: actor.id }, shown)
      return realm.newNumber(id)
    },
    log: (line) => {
      if (logs >= MAX_LOGS || logged >= limits.logBytes) return
      let payload = Buffer.from(text(line!))
      if (++logs === MAX_LOGS || logged + payload.length > limits.logBytes) {
        payload = Buffer.from(`${payload.toString("utf8", 0, limits.logBytes - logged)} [more output was dropped]`)
        logs = MAX_LOGS
      }
      logged += payload.length
      send({ type: "log" }, payload.toString())
    },
    // Only a tool's own result has images: a function can return anything in that shape.
    imageSeen: (handle) => {
      const seen = text(handle!)
      if (settling && !images.has(seen)) images.set(seen, false)
    },
    image: (handle) => {
      const chosen = text(handle!)
      const before = images.get(chosen)
      if (before === undefined)
        return realm.newString("showImage needs the handle of an image a tool returned in this script")
      if (before) return
      if (shown >= limits.images) return realm.newString(`A script can show at most ${limits.images} images`)
      shown++
      images.set(chosen, true)
      send({ type: "image" }, chosen)
    },
    scratchGet: (handle) => {
      const key = keyOf(handle)
      const value = key === undefined ? undefined : scratch.get(key)
      if (!value) return
      copying(value.length)
      return newText(value.toString())
    },
    scratchSet: (handle, value) => {
      const key = keyOf(handle)
      copying(0)
      const json = jsonOf(value)
      if (key === undefined || json === "") return
      const bytes = Buffer.from(json)
      copying(bytes.length)
      const problem = scratch.set(key, bytes)
      return problem === undefined ? undefined : newText(problem)
    },
    scratchDelete: (handle) => {
      const key = keyOf(handle)
      return key !== undefined && scratch.delete(key) ? realm.true : realm.false
    },
    scratchKeys: () => newText(JSON.stringify(scratch.keys())),
    bootstrap: () => {
      if (!roomForText(bootstrap)) return outOfMemory()
      const result = realm.evalCode(bootstrap, "bootstrap.js", { type: "global", strict: true })
      if (result.error) return { error: result.error }
      result.value.dispose()
    },
    badValue: (handle) => {
      const problem = text(handle!)
      const why = /^result is larger than \d/.test(problem) ? "size" : "result"
      endUse(actor, {
        code: "invalid_result",
        message: `${whatOf(actor)}: ${problem}`,
        traced: { why, cause: problem, passed: false }
      })
    },
    value: (value) => {
      const empty = realm.typeof(value!) === "undefined"
      if (actor.caller) {
        const kept = empty ? undefined : value!.dup()
        tasks.push(() => {
          const problem = checked(actor.name!, "result", kept)
          if (done) return
          if (problem) kept?.dispose()
          endUse(
            actor,
            problem
              ? {
                  code: "invalid_result",
                  message: `${whatOf(actor)}: ${problem}`,
                  traced: { why: "result", cause: problem, passed: false }
                }
              : { value: kept }
          )
        })
        return
      }
      if (empty) return finish("empty")
      const payload = text(value!)
      if (payload === "") return outOfMemory()
      if (Buffer.byteLength(payload) > limits.returnBytes)
        return finish("error", `TypeError: The returned value is larger than ${limits.returnBytes} bytes of JSON`)
      finish("value", payload)
    },
    unfinished: () => {
      if (!actor.caller)
        return finishError("Error", withCancelled(`The script ended before all its ${CALLS} did; await every call`), "")
      const cause = "it ended before all its calls did; await every call"
      endUse(actor, {
        code: "unfinished_calls",
        message: `${whatOf(actor)}: ${cause}`,
        traced: { why: "unfinished", cause, passed: false }
      })
    },
    error: (name, message, stack, code, callId) => {
      const [kind, cause, trace] = [text(name!), text(message!), text(stack!)]
      if (!actor.caller) return finishError(kind, withCancelled(cause), trace)
      // As in finishError: no room to read it, or for it to have been made.
      if (kind === "" && cause === "" && trace === "") return outOfMemory()
      const what = whatOf(actor)
      const nothing = cause === `${what} threw null` ? ", usually because the script ran out of memory" : ""
      const at = /fn\.\w{1,64}:(\d{1,9})(?::(\d{1,9}))?/.exec(trace)
      // The body starts on the second line of what was compiled.
      const line = at ? Math.max(1, Number(at[1]) - 1) : undefined
      const column = at?.[2] ? Number(at[2]) : undefined
      const place = line === undefined ? "" : ` line ${line}${column === undefined ? "" : `, column ${column}`}`
      const passed = kind === "FunctionError"
      const whole = `${passed ? "" : `${kind}: `}${cause}${nothing}`
      const why = kind === "InternalError" && cause.startsWith("out of memory") ? "memory" : "thrown"
      endUse(actor, {
        code: given(code) ?? "function_failed",
        // The cause first, then each function it passed through.
        message: `${whole} (${what}${place})`,
        callId: given(callId),
        traced: { why, cause: whole, passed, line, column }
      })
    }
  })

  /** Undefined, with the script over, when there's no room for it or its time is up. */
  const newRealm = (actor: Actor): Realm | undefined => {
    if (!room(REALM_ROOM)) return void outOfMemory()
    const context = runtime.newContext()
    const hostObject = context.newObject()
    const held = [hostObject]
    for (const [name, implementation] of Object.entries(hostFor(actor, context))) {
      const wrapper = context.newFunction(name, (...args) => {
        if (done) return
        if (room()) return implementation(...args)
        outOfMemory()
      })
      context.setProp(hostObject, name, wrapper)
      held.push(wrapper)
    }
    const config: GuestConfig = {
      names,
      argumentLimits: { length: limits.argumentBytes, ...DATA_SHAPE },
      returnLimits: { length: actor.caller ? limits.functionBytes : limits.returnBytes, ...DATA_SHAPE },
      logLimits: { length: limits.logBytes, ...DATA_SHAPE },
      globals: actor.caller ? globals : [],
      ...(anyTool !== undefined && { anyTool }),
      ...(actor.name !== undefined && { fn: actor.name }),
      ...(functions && { functions: { names: functions, limits: { length: limits.functionBytes, ...DATA_SHAPE } } }),
      // Never a function's: it works on its arguments.
      ...(!actor.caller &&
        scratchBytes !== undefined && {
          scratch: { value: { length: scratchBytes, ...DATA_SHAPE }, keyLength: SCRATCH_KEY_LENGTH }
        })
    }
    const prelude = evaluate(
      context,
      `((host, config) => (${guestPrelude.toString()})(host, config, ${makeEncoder.toString()}))`,
      "prelude.js"
    )
    const configText = newText(JSON.stringify(config))
    if (!prelude || !configText || done) return
    let made: QuickJSHandle | undefined
    enter(() => {
      const result = context.callFunction(prelude, context.undefined, hostObject, configText)
      if (!result.error) made = result.value
      return result
    })
    if (!made) return
    const member = (name: keyof Guest) => context.getProp(made!, name)
    const guest = {
      globals: member("globals"),
      lock: member("lock"),
      run: member("run"),
      settle: member("settle")
    }
    for (const handle of [...held, prelude, configText, made]) handle.dispose()
    return { context, guest }
  }
  const discard = ({ context, guest }: Realm) => {
    for (const handle of Object.values(guest)) handle.dispose()
    context.dispose()
  }

  /** Runs one use that the server granted. */
  const begin = (use: Actor, args: QuickJSHandle) => {
    const name = use.name!
    const what = whatOf(use)
    const refuse = (
      code: string,
      why: TracedFailure["why"],
      message: string,
      place: Pick<TracedFailure, "line" | "column"> = {}
    ) => endUse(use, { code, message: `${what}: ${message}`, traced: { why, cause: message, passed: false, ...place } })
    const closed = closedOf(use.caller!)
    if (closed) return refuse("caller_ended", "refused", `${whatOf(closed)} ended before this could begin`)
    const { body, problem } = definitions.get(name)!
    if (problem) {
      const at = / \(line (\d+), column (\d+)\)$/.exec(problem)
      const place = at ? { line: Number(at[1]), column: Number(at[2]) } : {}
      return refuse("invalid_function", problem.startsWith("SyntaxError") ? "syntax" : "schema", problem, place)
    }
    const wrong = checked(name, "args", args)
    if (done) return
    if (wrong) return refuse("invalid_arguments", "arguments", wrong)
    use.realm = newRealm(use)
    if (!use.realm) return
    const { context, guest } = use.realm
    if (!call(context, guest.lock)) return
    const compiled = evaluate(context, `(async function (args) {\n${body.toString()}\n})`, what)
    if (!compiled || done) return
    use.open = true
    call(context, guest.run, compiled, context.undefined, args)
    compiled.dispose()
  }

  /** Runs what can run, then says it's waiting, or ends a script nothing can wake. */
  const drain = () => {
    while (!done) {
      if (runtime.hasPendingJob()) enter(() => runtime.executePendingJobs(1))
      else if (tasks.length > 0) tasks.shift()!()
      // Only now can nothing of theirs still be about to run.
      else if (over.length > 0) discard(over.shift()!)
      else break
    }
    if (done) return
    if (!room()) return outOfMemory()
    if (issued === settled) return finish("error", "The script is waiting for a promise that nothing will settle")
    sendActivity(false)
    send({ type: "idle", results: settled })
  }

  const runScript = () => {
    script.realm = newRealm(script)
    if (!script.realm) return
    const { context, guest } = script.realm
    const namesNow = (): ReadonlyArray<string> => {
      let list = ""
      enter(() => {
        const answer = context.callFunction(guest.globals, context.undefined)
        if (!answer.error) list = text(answer.value)
        return answer
      })
      return list === "" ? [] : (JSON.parse(list) as ReadonlyArray<string>)
    }
    if (bootstrap !== "") {
      const before = new Set(functions && namesNow())
      evaluate(context, bootstrap, "bootstrap.js")
      if (functions && !done) globals = namesNow().filter((name) => !before.has(name))
    }
    if (done || !call(context, guest.lock)) return
    const source = `${BEFORE}${code}\n}`
    const body = evaluate(context, `(${source})`, SCRIPT)
    const sourceText = body && !done ? newText(source) : undefined
    if (!body || !sourceText) return
    script.open = true
    call(context, guest.run, body, sourceText)
    drain()
  }
  runScript()

  /** Compiled and checked from here, where no other code has a part in it, before its first use. */
  const source = (name: string, payload: string) => {
    if (done) return
    const definition = JSON.parse(payload) as FunctionSource
    const problem = definitionProblem(name, definition, `fn.${name}`)
    definitions.set(name, { body: Buffer.from(definition.body), problem })
  }

  const settle = (id: number, ok: boolean, payload: string) => {
    if (done) return
    settled++
    const answered = requests.get(id)!
    requests.delete(id)
    answered(ok, payload)
    drain()
  }
  return { settle, source }
}

const reader = new FrameReader(Number.MAX_SAFE_INTEGER)
const entries = new Map<string, Buffer>()
let running: Promise<Awaited<ReturnType<typeof start>>> | undefined
process.stdin.on("data", (chunk: Buffer) => {
  for (const { header, payload } of reader.push(chunk)) {
    const message = header as ToHelper
    if (message.type === "start") running = start(JSON.parse(payload) as Start, entries)
    else if (message.type === "scratch") entries.set(message.key, Buffer.from(payload))
    else if (message.type === "source") void running!.then((script) => script.source(message.name, payload))
    else void running!.then((script) => script.settle(message.id, message.ok, payload))
  }
})
process.stdin.on("end", () => process.exit(0))
