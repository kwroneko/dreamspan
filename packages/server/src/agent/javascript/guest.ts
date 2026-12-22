// The fixed code that runs inside the guest before anything else. Never called here: the
// helper installs its source text (`toString()`), so it may name nothing outside itself but
// the guest's own globals. It keeps the built-ins it uses, since the script can replace them.
import type { DataLimits, makeEncoder } from "./data.ts"

export interface GuestConfig {
  readonly names: ReadonlyArray<string>
  readonly images: number
  readonly argumentLimits: DataLimits
  readonly returnLimits: DataLimits
  readonly logLimits: DataLimits
  readonly scratch?: { readonly value: DataLimits; readonly keyLength: number }
}

/** The helper's side of the guest. Each takes strings and numbers only. */
export interface GuestHost {
  /** Throws, in the guest, when the arguments are too large. */
  readonly call: (id: number, name: string, args: string) => void
  readonly log: (text: string) => void
  readonly image: (handle: string) => void
  /** Keys and values cross as JSON text. */
  readonly scratchGet: (key: string) => string | undefined
  /** The problem, when it doesn't fit. */
  readonly scratchSet: (key: string, value: string) => string | undefined
  readonly scratchDelete: (key: string) => boolean
  readonly scratchKeys: () => string
  readonly value: (text: string | undefined) => void
  readonly error: (name: string, message: string, stack: string) => void
}

/** What the helper calls in the guest. */
export interface Guest {
  /** Removes every way to compile a string. Called once the bootstrap has run. */
  readonly lock: () => void
  readonly run: (body: () => Promise<unknown>, source: string) => void
  readonly settle: (id: number, ok: boolean, text: string) => void
}

export const guestPrelude = (host: GuestHost, configText: string, encoderFactory: typeof makeEncoder): Guest => {
  const { parse, stringify } = JSON
  const { apply } = Reflect
  const { create, defineProperty, freeze, getPrototypeOf } = Object
  const { isArray } = Array
  const { then } = Promise.prototype
  const { slice, toString } = { slice: String.prototype.slice, toString: Function.prototype.toString }
  const PromiseOf = Promise
  const ErrorOf = Error
  const TypeErrorOf = TypeError
  const RangeErrorOf = RangeError
  const StringOf = String
  const encode = encoderFactory()
  const config = parse(configText) as GuestConfig

  /** Calls run only between the script's first statement and its end. */
  let open = false
  let issued = 0
  let waiting = 0
  let shown = 0
  const pending = create(null) as Record<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; error: Error }
  >
  const handles = create(null) as Record<string, true | "shown">
  const define = (target: object, name: string, value: unknown, enumerable = false) =>
    defineProperty(target, name, { value, enumerable, writable: false, configurable: false })
  const cut = (text: string, length: number): string => apply(slice, text, [0, length])

  const makeTool = (name: string) => {
    const tool = (...input: Array<unknown>) =>
      new PromiseOf((resolve, reject) => {
        // Made here, so its stack says where the script called.
        const error = new ErrorOf()
        define(error, "name", "ToolError")
        if (!open) throw new ErrorOf("Tools can only be called while the script runs")
        const args = input[0] === undefined ? {} : input[0]
        if (input.length > 1 || typeof args !== "object" || args === null || isArray(args))
          throw new TypeErrorOf(`tools[${stringify(name)}] takes one object of named arguments`)
        const text = encode(args, "arguments", config.argumentLimits)
        const id = issued + 1
        host.call(id, name, text)
        // Only now: a call the helper refused was never made, and the server counts those made.
        issued = id
        pending[id] = { resolve, reject, error }
        waiting++
      })
    define(tool, "name", name)
    return freeze(tool)
  }
  const tools = create(null) as Record<string, unknown>
  for (let i = 0; i < config.names.length; i++) define(tools, config.names[i]!, makeTool(config.names[i]!), true)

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

  if (config.scratch) {
    const { value: valueLimits, keyLength } = config.scratch
    const checkOpen = () => {
      if (!open) throw new ErrorOf("scratch can only be used while the script runs")
    }
    const keyText = (key: unknown): string => {
      checkOpen()
      if (typeof key !== "string" || key === "" || key.length > keyLength)
        throw new TypeErrorOf(`A scratch key is a string of 1 to ${keyLength} characters`)
      return stringify(key)
    }
    const scratch = create(null) as Record<string, unknown>
    const method = (name: string, run: (...args: Array<unknown>) => unknown) => {
      define(run, "name", name)
      define(scratch, name, freeze(run), true)
    }
    method("set", (key, value) => {
      const name = keyText(key)
      const problem = host.scratchSet(name, encode(value, `scratch[${name}]`, valueLimits))
      if (problem !== undefined) throw new RangeErrorOf(problem)
    })
    method("get", (key) => {
      const text = host.scratchGet(keyText(key))
      return text === undefined ? undefined : parse(text)
    })
    method("keys", () => {
      checkOpen()
      return parse(host.scratchKeys())
    })
    method("delete", (key) => host.scratchDelete(keyText(key)))
    define(globalThis, "scratch", freeze(scratch))
  }

  const fail = (error: unknown) => {
    open = false
    let name = "Error"
    let message = ""
    let stack = ""
    try {
      if (typeof error === "object" && error !== null && "message" in error) {
        const thrown = error as Error
        name = cut(StringOf(thrown.name), 100)
        message = cut(StringOf(thrown.message), 2000)
        stack = cut(StringOf(thrown.stack), 8000)
      } else message = `The script threw ${cut(describe(error), 2000)}`
    } catch {
      message = "The script threw a value that can't be shown"
    }
    if (waiting > 0) message += `. ${waiting} unfinished tool calls were cancelled`
    host.error(name, message, stack)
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
      open = true
      const finish = (value: unknown) => {
        if (waiting > 0) return fail(new ErrorOf("The script ended before all its tool calls did; await every call"))
        open = false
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
      waiting--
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
        call.reject(call.error)
      }
    }
  }
}
