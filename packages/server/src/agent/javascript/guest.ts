// The fixed code that runs inside the guest before anything else. Never called here: the
// helper installs its source text (`toString()`), so it may name nothing outside itself but
// the guest's own globals. It keeps the built-ins it uses, since the script can replace them.
import type { DataLimits, makeEncoder } from "./data.ts"
import type { GuestFrame, makeFunctions, MakeBody } from "./functionsGuest.ts"
import type { makeSchemas } from "./schemaGuest.ts"

export interface GuestConfig {
  readonly names: ReadonlyArray<string>
  readonly images: number
  readonly argumentLimits: DataLimits
  readonly returnLimits: DataLimits
  readonly logLimits: DataLimits
  /** The names under `fn`, where there is one. */
  readonly functions?: { readonly names: ReadonlyArray<string>; readonly limits: DataLimits } | undefined
}

/** A request the server hasn't answered. `reject` comes after `error` has the reason. */
export interface Pending {
  readonly error: Error
  readonly resolve: (value: unknown) => void
  readonly reject: () => void
}

export interface ThrownText {
  readonly name: string
  readonly message: string
  readonly stack: string
}

/** The helper's side of the guest. Each takes strings and numbers only. */
export interface GuestHost {
  /** Throws, in the guest, when the arguments are too large. `frame`: the function use whose code called, or 0. */
  readonly call: (id: number, name: string, args: string, frame: number) => void
  /** Asks to use a saved function: its use is named by this `id` from then on. */
  readonly begin: (id: number, name: string, caller: number) => void
  /** Reports the use's end. `error`: `{code, message}` as JSON, when it failed. */
  readonly end: (id: number, frame: number, error: string | undefined) => void
  readonly log: (text: string) => void
  readonly image: (handle: string) => void
  readonly value: (text: string | undefined) => void
  readonly error: (name: string, message: string, stack: string) => void
}

/** What the helper calls in the guest. */
export interface Guest {
  /** Removes every way to compile a string. Called once the bootstrap has run. */
  readonly lock: () => void
  readonly run: (body: () => Promise<unknown>, source: string) => void
  readonly settle: (id: number, ok: boolean, text: string) => void
  /** A saved function's compiled body and its schemas as JSON, or why it can't be used. */
  readonly define: (name: string, make: MakeBody | undefined, schemas: string, problem: string) => void
}

/** Installed only for a script that has `fn`. */
interface FunctionParts {
  readonly functions: typeof makeFunctions
  readonly schemas: typeof makeSchemas
}

export const guestPrelude = (
  host: GuestHost,
  configText: string,
  encoderFactory: typeof makeEncoder,
  parts?: FunctionParts
): Guest => {
  const { parse, stringify } = JSON
  const { apply } = Reflect
  const { create, defineProperty, freeze, getPrototypeOf } = Object
  const { isArray } = Array
  const { then } = Promise.prototype
  const { slice, toString } = { slice: String.prototype.slice, toString: Function.prototype.toString }
  const PromiseOf = Promise
  const ErrorOf = Error
  const TypeErrorOf = TypeError
  const StringOf = String
  const encode = encoderFactory()
  const config = parse(configText) as GuestConfig

  /** The script itself. Calls run only between its first statement and its end. */
  const script: GuestFrame = { id: 0, name: "", open: false, waiting: 0, drained: undefined }
  let issued = 0
  /** Calls whose promise isn't settled, in the script and every function. */
  let waiting = 0
  let shown = 0
  const pending = create(null) as Record<number, Pending>
  const handles = create(null) as Record<string, true | "shown">
  const define = (target: object, name: string, value: unknown, enumerable = false) =>
    defineProperty(target, name, { value, enumerable, writable: false, configurable: false })
  const cut = (text: string, length: number): string => apply(slice, text, [0, length])

  const checkOpen = (frame: GuestFrame, what: string) => {
    if (!script.open || !frame.open)
      throw new ErrorOf(`${what} can only be called while ${frame.id === 0 ? "the script" : `fn.${frame.name}`} runs`)
  }
  const hold = (frame: GuestFrame) => {
    waiting++
    frame.waiting++
  }
  const release = (frame: GuestFrame) => {
    waiting--
    frame.waiting--
    const { drained } = frame
    if (frame.waiting > 0 || !drained) return
    frame.drained = undefined
    drained()
  }
  const request = (send: (id: number) => void, entry: Pending) => {
    const id = issued + 1
    send(id)
    // Only now: a call the helper refused was never made, and the server counts those made.
    issued = id
    pending[id] = entry
  }

  const makeTool = (name: string, frame: GuestFrame) => {
    const tool = (...input: Array<unknown>) =>
      new PromiseOf((resolve, reject) => {
        // Made here, so its stack says where the script called.
        const error = new ErrorOf()
        define(error, "name", "ToolError")
        checkOpen(frame, "Tools")
        const args = input[0] === undefined ? {} : input[0]
        if (input.length > 1 || typeof args !== "object" || args === null || isArray(args))
          throw new TypeErrorOf(`tools[${stringify(name)}] takes one object of named arguments`)
        const text = encode(args, "arguments", config.argumentLimits)
        request((id) => host.call(id, name, text, frame.id), {
          error,
          resolve: (value) => {
            release(frame)
            resolve(value)
          },
          reject: () => {
            release(frame)
            reject(error)
          }
        })
        hold(frame)
      })
    define(tool, "name", name)
    return freeze(tool)
  }
  const tools = create(null) as Record<string, unknown>
  for (let i = 0; i < config.names.length; i++)
    define(tools, config.names[i]!, makeTool(config.names[i]!, script), true)

  const describe = (value: unknown): string => {
    if (typeof value === "string") return value
    try {
      if (value instanceof ErrorOf) return `${value.name}: ${value.message}`
      return encode(value, "value", config.logLimits)
    } catch {
      try {
        return StringOf(value)
      } catch {
        return "[value]"
      }
    }
  }
  const log = (...values: Array<unknown>) => {
    let line = ""
    for (let i = 0; i < values.length; i++) {
      line += (i === 0 ? "" : " ") + cut(describe(values[i]), config.logLimits.length)
      if (line.length > config.logLimits.length) break
    }
    host.log(cut(line, config.logLimits.length))
  }
  const console = create(null) as Record<string, unknown>
  define(console, "log", log, true)
  define(console, "info", log, true)
  define(console, "debug", log, true)
  define(console, "warn", log, true)
  define(console, "error", log, true)

  const showImage = (handle: unknown) => {
    const known = typeof handle === "string" ? handles[handle] : undefined
    if (known === undefined) throw new ErrorOf("showImage needs the handle of an image a tool returned in this script")
    if (known === "shown") return
    if (shown >= config.images) throw new ErrorOf(`A script can show at most ${config.images} images`)
    shown++
    handles[handle as string] = "shown"
    host.image(handle as string)
  }

  define(globalThis, "tools", freeze(tools), true)
  define(globalThis, "console", freeze(console))
  define(globalThis, "showImage", freeze(showImage))

  /** Whatever code threw, as text. `thrower` is named when it isn't an error. */
  const readError = (error: unknown, thrower: string): ThrownText => {
    let name = "Error"
    let message = ""
    let stack = ""
    try {
      if (typeof error === "object" && error !== null && "message" in error) {
        const thrown = error as Error
        name = cut(StringOf(thrown.name), 100)
        message = cut(StringOf(thrown.message), 2000)
        stack = cut(StringOf(thrown.stack), 8000)
      } else message = `${thrower} threw ${cut(describe(error), 2000)}`
    } catch {
      message = `${thrower} threw a value that can't be shown`
    }
    return { name, message, stack }
  }

  const functions =
    config.functions &&
    parts!.functions(
      {
        begin: host.begin,
        end: host.end,
        tools: config.names,
        names: config.functions.names,
        limits: config.functions.limits,
        encode,
        makeTool,
        readError,
        checkOpen,
        hold,
        release,
        request
      },
      parts!.schemas()
    )
  if (functions) define(globalThis, "fn", functions.namespace(script), true)
  const calls = functions ? "calls" : "tool calls"

  const fail = (error: unknown) => {
    script.open = false
    const { name, message, stack } = readError(error, "The script")
    host.error(name, waiting > 0 ? `${message}. ${waiting} unfinished ${calls} were cancelled` : message, stack)
  }

  return {
    lock: () => {
      const refuse = function () {
        throw new ErrorOf("Code can't be compiled from strings here")
      }
      define(refuse, "name", "Function")
      define(refuse, "prototype", getPrototypeOf(refuse))
      const kinds = [refuse, async () => {}, function* () {}, async function* () {}]
      for (let i = 0; i < kinds.length; i++) define(getPrototypeOf(kinds[i]!) as object, "constructor", refuse)
      define(globalThis, "Function", refuse)
      delete (globalThis as Record<string, unknown>)["eval"]
    },
    run: (body, source) => {
      // A body that closes its own function early would run outside it.
      if (typeof body !== "function" || apply(toString, body, []) !== source)
        return host.error("SyntaxError", "The script has an unmatched closing bracket", "")
      script.open = true
      const finish = (value: unknown) => {
        if (waiting > 0) return fail(new ErrorOf(`The script ended before all its ${calls} did; await every call`))
        script.open = false
        try {
          host.value(value === undefined ? undefined : encode(value, "The returned value", config.returnLimits))
        } catch (error) {
          fail(error)
        }
      }
      apply(then, body(), [finish, fail])
    },
    settle: (id, ok, text) => {
      const call = pending[id]!
      delete pending[id]
      const value = parse(text) as unknown
      if (ok) {
        const images = typeof value === "object" && value !== null ? (value as { images?: unknown }).images : undefined
        if (isArray(images))
          for (let i = 0; i < images.length; i++) {
            const handle = (images[i] as { handle?: unknown } | null)?.handle
            if (typeof handle === "string") handles[handle] ??= true
          }
        call.resolve(value)
      } else {
        const failure = value as { code: string; message: string; callId?: string }
        define(call.error, "message", failure.message)
        define(call.error, "code", failure.code, true)
        if (failure.callId !== undefined) define(call.error, "callId", failure.callId, true)
        call.reject()
      }
    },
    define: (name, make, schemas, problem) => functions!.define(name, make, schemas, problem)
  }
}
