// One script's process: QuickJS compiled to WebAssembly, holding one fresh context, and the
// pipe to the server. runtime.ts starts it with no permissions and ends it when the script is
// done, so nothing here is reused or cleaned up. It holds nothing worth protecting: names,
// limits and what the tools returned.
import { writeSync } from "node:fs"
import variant from "@jitl/quickjs-wasmfile-release-sync"
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSHandle,
  type QuickJSSyncVariant
} from "quickjs-emscripten-core"
import { DATA_SHAPE, makeEncoder } from "./data.ts"
import { makeFunctions } from "./functionsGuest.ts"
import { guestPrelude, type GuestConfig, type GuestHost } from "./guest.ts"
import {
  encodeFrame,
  FrameReader,
  type FromHelper,
  type FunctionSource,
  GUEST_STACK_BYTES,
  INTERPRETER_BYTES,
  type Start,
  type ToHelper
} from "./protocol.ts"
import { makeSchemas } from "./schemaGuest.ts"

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
const send = (header: FromHelper, payload?: string) => {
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

const start = async ({ code, bootstrap, names, limits, functions, check }: Start) => {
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
  const context = runtime.newContext()

  let done = false
  let issued = 0
  let settled = 0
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
    try {
      const { error } = run()
      if (error) {
        const thrown = context.dump(error) as { name?: unknown; message?: unknown; stack?: unknown } | null
        failed(String(thrown?.name ?? "Error"), String(thrown?.message ?? thrown), String(thrown?.stack ?? ""))
      }
    } catch (error) {
      // V8's own stack ran out inside the interpreter, or the interpreter trapped. Its state is
      // no longer sound, so the script can't go on. With all its memory taken, that's why: some
      // of its built-ins trap when an allocation fails, instead of throwing.
      if (!(error instanceof RangeError) && memory.buffer.byteLength * LEAST_GROWTH > maximum * PAGE) outOfMemory()
      finish(
        "error",
        error instanceof RangeError
          ? "RangeError: The script is nested or recurses too deeply"
          : "The JavaScript runtime stopped unexpectedly"
      )
    }
    activeMs += performance.now() - enteredAt
    if (expired) finishError("", "", "")
    return !done
  }

  const text = (handle: QuickJSHandle) => context.getString(handle)
  let logged = 0
  let logs = 0
  const host: { [Name in keyof GuestHost]: (...args: Array<QuickJSHandle>) => void } = {
    call: (id, name, args, frame) => {
      const payload = text(args!)
      const tool = text(name!)
      // Neither is ever empty, unless there was no room to read it.
      if (payload === "" || tool === "") return outOfMemory()
      if (Buffer.byteLength(payload) > limits.argumentBytes)
        throw new TypeError(`arguments is larger than ${limits.argumentBytes} bytes of JSON`)
      issued++
      send({ type: "call", id: context.getNumber(id!), name: tool, frame: context.getNumber(frame!) }, payload)
    },
    begin: (id, name, caller) => {
      const chosen = text(name!)
      if (chosen === "") return outOfMemory()
      issued++
      send({ type: "begin", id: context.getNumber(id!), name: chosen, caller: context.getNumber(caller!) })
    },
    end: (id, frame, error) => {
      const ok = context.typeof(error!) === "undefined"
      const payload = ok ? "" : text(error!)
      if (!ok && payload === "") return outOfMemory()
      issued++
      send({ type: "end", id: context.getNumber(id!), frame: context.getNumber(frame!), ok }, payload)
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
    image: (handle) => {
      const chosen = text(handle!)
      if (chosen === "") return outOfMemory()
      send({ type: "image" }, chosen)
    },
    value: (value) => {
      if (context.typeof(value!) === "undefined") return finish("empty")
      const payload = text(value!)
      if (payload === "") return outOfMemory()
      if (Buffer.byteLength(payload) > limits.returnBytes)
        return finish("error", `TypeError: The returned value is larger than ${limits.returnBytes} bytes of JSON`)
      finish("value", payload)
    },
    error: (name, message, stack) => finishError(text(name!), text(message!), text(stack!))
  }

  const hostObject = context.newObject()
  for (const [name, implementation] of Object.entries(host))
    context.setProp(
      hostObject,
      name,
      context.newFunction(name, (...args) => {
        if (done) return
        if (room()) implementation(...args)
        else outOfMemory()
      })
    )
  const config: GuestConfig = {
    names,
    images: limits.images,
    argumentLimits: { length: limits.argumentBytes, ...DATA_SHAPE },
    returnLimits: { length: limits.returnBytes, ...DATA_SHAPE },
    logLimits: { length: limits.logBytes, ...DATA_SHAPE },
    functions: functions && { names: functions, limits: { length: limits.functionBytes, ...DATA_SHAPE } }
  }

  /** The value of fixed or already checked source, or undefined when it failed. */
  const evaluate = (source: string, file: string) => {
    let value: QuickJSHandle | undefined
    if (!roomForText(source)) return void outOfMemory()
    enter(() => {
      const result = context.evalCode(source, file, { type: "global", strict: true })
      if (!result.error) value = result.value
      return result
    })
    return value
  }
  const call = (target: QuickJSHandle, ...args: Array<QuickJSHandle>) =>
    enter(() => context.callFunction(target, context.undefined, ...args))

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
          const compiled = context.evalCode(source, file, { type: "global", strict: true, compileOnly: true })
          if (!compiled.error) compiled.value.dispose()
          return compiled
        },
        (name, message, stack) => {
          if (message.startsWith("out of memory") || message === "null") return outOfMemory()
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

  if (check) {
    const schemaProblem = evaluate(
      `((schemas) => (name, text) => schemas.problem(JSON.parse(text), name))((${makeSchemas.toString()})())`,
      "prelude.js"
    )
    let problem = done ? "" : bodyProblem(check.body, "fn.body")
    for (const name of ["parameters", "result"] as const) {
      if (done || problem || check[name] === null) continue
      const json = JSON.stringify(check[name])
      if (!roomForText(json)) outOfMemory()
      else
        enter(() => {
          const found = context.callFunction(
            schemaProblem!,
            context.undefined,
            context.newString(name),
            context.newString(json)
          )
          if (!found.error && context.typeof(found.value) === "string") problem = text(found.value)
          return found
        })
    }
    finish("value", JSON.stringify(problem || null))
    return { settle: () => undefined, source: () => undefined }
  }

  /** Runs what can run, then says it's waiting, or ends a script nothing can wake. */
  const drain = () => {
    while (!done && runtime.hasPendingJob()) enter(() => runtime.executePendingJobs(1))
    if (done) return
    if (!room()) return outOfMemory()
    if (issued === settled) return finish("error", "The script is waiting for a promise that nothing will settle")
    send({ type: "idle", results: settled })
  }

  const prelude = evaluate(`(${guestPrelude.toString()})`, "prelude.js")!
  const encoder = evaluate(`(${makeEncoder.toString()})`, "prelude.js")!
  const parts = functions
    ? evaluate(`({functions: ${makeFunctions.toString()}, schemas: ${makeSchemas.toString()}})`, "prelude.js")!
    : context.undefined
  const guest = context.unwrapResult(
    context.callFunction(
      prelude,
      context.undefined,
      hostObject,
      context.newString(JSON.stringify(config)),
      encoder,
      parts
    )
  )
  const [lock, run, settle, define] = ["lock", "run", "settle", "define"].map((name) =>
    context.getProp(guest, name)
  ) as [QuickJSHandle, QuickJSHandle, QuickJSHandle, QuickJSHandle]
  if (bootstrap !== "") evaluate(bootstrap, "bootstrap.js")
  if (!done) call(lock)
  if (!done) {
    const source = `${BEFORE}${code}\n}`
    const body = evaluate(`(${source})`, SCRIPT)
    if (body && !done) {
      if (roomForText(source)) call(run, body, context.newString(source))
      else outOfMemory()
    }
    drain()
  }

  /**
   * Compiles a function's body from here, where the script has no part in it. Checked again, since
   * it may have been stored before there was a check: evaluated, it must be one function and no more.
   */
  const source = (name: string, payload: string) => {
    if (done) return
    const { body, parameters, result } = JSON.parse(payload) as FunctionSource
    const problem = bodyProblem(body, `fn.${name}`)
    if (done) return
    const make = problem
      ? undefined
      : evaluate(`(function (tools, fn, globalThis) { return async function (args) {\n${body}\n} })`, `fn.${name}`)
    const schemas = JSON.stringify({ parameters, result })
    if (done) return
    if (!roomForText(schemas) || !roomForText(problem)) return outOfMemory()
    const given = [name, schemas, problem].map((value) => context.newString(value)) as [
      QuickJSHandle,
      QuickJSHandle,
      QuickJSHandle
    ]
    call(define, given[0], make ?? context.undefined, given[1], given[2])
    for (const handle of given) handle.dispose()
    make?.dispose()
  }

  const settleCall = (id: number, ok: boolean, payload: string) => {
    if (done) return
    settled++
    if (!roomForText(payload)) return outOfMemory()
    let value: QuickJSHandle | undefined
    enter(() => {
      value = context.newString(payload)
      return context.callFunction(
        settle,
        context.undefined,
        context.newNumber(id),
        ok ? context.true : context.false,
        value
      )
    })
    value?.dispose()
    drain()
  }
  return { settle: settleCall, source }
}

const reader = new FrameReader(Number.MAX_SAFE_INTEGER)
let running: Promise<Awaited<ReturnType<typeof start>>> | undefined
process.stdin.on("data", (chunk: Buffer) => {
  for (const { header, payload } of reader.push(chunk)) {
    const message = header as ToHelper
    if (message.type === "start") running = start(JSON.parse(payload) as Start)
    else if (message.type === "source") void running!.then((script) => script.source(message.name, payload))
    else void running!.then((script) => script.settle(message.id, message.ok, payload))
  }
})
process.stdin.on("end", () => process.exit(0))
