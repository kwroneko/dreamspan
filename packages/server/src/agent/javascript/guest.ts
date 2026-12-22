// The fixed code that runs in a realm before anything else: the script's own, and the fresh one
// each use of a saved function gets (helper.ts). Never called here: the helper installs its source
// text (`toString()`), so it may name nothing outside itself but the realm's own globals. It keeps
// the built-ins it uses, since the code that follows can replace them.
//
// Realms share no object. What one gives another crosses as text through the helper, which also
// knows each call by the realm it came from, so nothing here says whose it is.
import type { DataLimits, makeEncoder } from "./data.ts"

export interface GuestConfig {
  /** Set in a saved function's realm: its name. */
  readonly fn?: string
  readonly names: ReadonlyArray<string>
  /**
   * For a test with fixtures alone (`JavaScriptOptions.anyTool`): every other name of `tools` is
   * callable too. One longer than this crosses as its start, a character longer than any listed.
   */
  readonly anyTool?: number
  readonly argumentLimits: DataLimits
  readonly returnLimits: DataLimits
  readonly logLimits: DataLimits
  /** The script's alone. */
  readonly scratch?: { readonly value: DataLimits; readonly keyLength: number }
  /** The names under `fn`, where there is one. */
  readonly functions?: { readonly names: ReadonlyArray<string>; readonly limits: DataLimits }
  /** The bootstrap's globals, which a function's realm gets when it first asks for one. */
  readonly globals: ReadonlyArray<string>
}

/**
 * The helper's side of one realm. Each takes strings and numbers only. Where one can refuse, it
 * answers with the problem as text.
 */
export interface GuestHost {
  /** Undefined while this code may still act, else what had to be running: "the script", "fn.check". */
  readonly closed: () => string | undefined
  /** From here on nothing this realm does counts any more. Returns how many of its calls aren't settled. */
  readonly close: () => number
  /** Each answers with the request's id. A tool's name crosses as JSON text: it can be any string. */
  readonly call: (name: string, args: string) => number | string
  readonly use: (name: string, args: string) => number | string
  readonly log: (text: string) => void
  /** A tool's result in this realm had this image. */
  readonly imageSeen: (handle: string) => void
  readonly image: (handle: string) => string | undefined
  /** Keys and values cross as JSON text. */
  readonly scratchGet: (key: string) => string | undefined
  readonly scratchSet: (key: string, value: string) => string | undefined
  readonly scratchDelete: (key: string) => boolean
  readonly scratchKeys: () => string
  /** Runs the bootstrap in this realm. */
  readonly bootstrap: () => void
  /** How the code ended, once. */
  readonly value: (text: string | undefined) => void
  readonly unfinished: () => void
  /** A function's result can't cross. The script's own is an `error`. */
  readonly badValue: (problem: string) => void
  readonly error: (name: string, message: string, stack: string, code?: string, callId?: string) => void
}

/** What the helper calls in the guest. */
export interface Guest {
  /** The names of all globals there are, as JSON. */
  readonly globals: () => string
  /** Removes every way to compile a string. Called once the bootstrap has run. */
  readonly lock: () => void
  /** `source`: a script's own text. `args`: a function's, as JSON. */
  readonly run: (body: (args?: unknown) => Promise<unknown>, source: string | undefined, args?: string) => void
  /** Answers a request. `text`: its result, or `{code, message, callId?, function?}`, as JSON. */
  readonly settle: (id: number, ok: boolean, text: string | undefined) => void
}

export const guestPrelude = (host: GuestHost, configText: string, encoderFactory: typeof makeEncoder): Guest => {
  const { parse, stringify } = JSON
  const { apply, ownKeys } = Reflect
  const { create, defineProperty, freeze, getOwnPropertyDescriptor, getOwnPropertyNames, getPrototypeOf } = Object
  const { isArray } = Array
  const { then } = Promise.prototype
  const { slice, toString } = { slice: String.prototype.slice, toString: Function.prototype.toString }
  const PromiseOf = Promise
  const ProxyOf = Proxy
  const ErrorOf = Error
  const TypeErrorOf = TypeError
  const RangeErrorOf = RangeError
  const StringOf = String
  const global = globalThis as unknown as Record<string, unknown>
  const encode = encoderFactory()
  const config = parse(configText) as GuestConfig

  /** Requests the server hasn't answered. `reject` comes after `error` has the reason. */
  interface Pending {
    readonly error: Error
    readonly resolve: (value: unknown) => void
    readonly reject: (error: Error) => void
  }
  const pending = create(null) as Record<number, Pending>
  /** Inherits nothing: a `get` or `value` on Object.prototype would count as the descriptor's own. */
  const descriptor = (fields: PropertyDescriptor): PropertyDescriptor => {
    const bare = create(null) as Record<string, unknown>
    const names = ownKeys(fields) as Array<keyof PropertyDescriptor>
    for (let i = 0; i < names.length; i++) bare[names[i]!] = fields[names[i]!]
    return bare
  }
  const define = (target: object, name: string, value: unknown, enumerable = false) =>
    defineProperty(target, name, descriptor({ value, enumerable, writable: false, configurable: false }))
  const cut = (text: string, length: number): string => apply(slice, text, [0, length])
  /** Of plain data, whatever was done to the prototypes. */
  const own = (value: unknown, key: string): unknown =>
    typeof value === "object" && value !== null ? getOwnPropertyDescriptor(value, key)?.value : undefined
  /** This function's name. Undefined in the script's realm, whatever Object.prototype has. */
  const self = own(config, "fn") as string | undefined

  const checkOpen = (what: string) => {
    const runner = host.closed()
    if (runner !== undefined) throw new ErrorOf(`${what} while ${runner} runs`)
  }
  /** Takes one object of named arguments and makes one request of it. */
  const caller = (
    name: string,
    kind: {
      readonly plural: string
      readonly error: string
      readonly what: string
      readonly label: string
      readonly limits: DataLimits
      readonly send: GuestHost["call"]
    }
  ) => {
    const { plural, what, label, limits, send } = kind
    const run = (...input: Array<unknown>) =>
      new PromiseOf((resolve, reject) => {
        // Made here, so its stack says where the code called.
        const error = new ErrorOf()
        define(error, "name", kind.error)
        checkOpen(`${plural} can only be called`)
        const args = input[0] === undefined ? {} : input[0]
        if (input.length > 1 || typeof args !== "object" || args === null || isArray(args))
          throw new TypeErrorOf(`${what} takes one object of named arguments`)
        // A copy of now: what the caller changes later isn't seen.
        const id = send(name, encode(args, label, limits))
        if (typeof id === "string") throw new TypeErrorOf(id)
        pending[id] = { error, resolve, reject }
      })
    define(run, "name", name)
    return freeze(run)
  }
  const makeTool = (name: string) =>
    caller(name, {
      plural: "Tools",
      error: "ToolError",
      what: `tools[${stringify(name)}]`,
      label: "arguments",
      limits: config.argumentLimits,
      send: (tool, args) => host.call(stringify(tool), args)
    })
  const makeUse = (name: string) =>
    caller(name, {
      plural: "Functions",
      error: "FunctionError",
      what: `fn.${name}`,
      label: `The arguments of fn.${name}`,
      limits: config.functions!.limits,
      send: host.use
    })

  /**
   * A fixed set of names whose values are made when they're first asked for: every use of a
   * function has its own, and most touch one or two of what may be hundreds.
   *
   * With `others`, every other string has a value too, found by any lookup of it but never listed.
   * Except those the language looks up by itself, as when the object is awaited or made into text.
   */
  const lazy = (
    names: ReadonlyArray<string>,
    make: (name: string) => unknown,
    others?: (name: string) => unknown
  ): object => {
    const known = create(null) as Record<string, true>
    for (let i = 0; i < names.length; i++) known[names[i]!] = true
    const made = create(null) as Record<string, unknown>
    const find = (key: string | symbol) => {
      if (typeof key === "string" && known[key] && !getOwnPropertyDescriptor(made, key))
        define(made, key, make(key), true)
    }
    const unlisted = create(null) as Record<string, unknown>
    const implicit = create(null) as Record<string, true>
    for (const name of ["then", "toJSON", "toString", "valueOf"]) implicit[name] = true
    const other = (key: string | symbol): unknown =>
      others && typeof key === "string" && !known[key] && !implicit[key] ? (unlisted[key] ??= others(key)) : undefined
    const never = () => false
    const handler = create(null) as ProxyHandler<object>
    handler.get = (_target, key) => {
      find(key)
      return made[key as string] ?? other(key)
    }
    handler.has = (_target, key) => typeof key === "string" && (known[key] === true || other(key) !== undefined)
    handler.getOwnPropertyDescriptor = (_target, key) => {
      find(key)
      const value = other(key)
      // Configurable, as a proxy must say of what its target doesn't have.
      if (value !== undefined) return descriptor({ value, enumerable: true, writable: false, configurable: true })
      const found = getOwnPropertyDescriptor(made, key)
      return found && descriptor(found)
    }
    handler.ownKeys = () => {
      for (let i = 0; i < names.length; i++) find(names[i]!)
      return ownKeys(made)
    }
    handler.set = never
    handler.defineProperty = never
    handler.deleteProperty = never
    handler.setPrototypeOf = never
    handler.preventExtensions = never
    return new ProxyOf(made, handler)
  }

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
    checkOpen("showImage can only be called")
    const problem = host.image(typeof handle === "string" ? handle : "")
    if (problem !== undefined) throw new ErrorOf(problem)
  }

  const { anyTool } = config
  if (anyTool !== undefined)
    define(
      global,
      "tools",
      lazy(config.names, makeTool, (name) => makeTool(cut(name, anyTool + 1))),
      true
    )
  else if (self === undefined) {
    const tools = create(null) as Record<string, unknown>
    for (let i = 0; i < config.names.length; i++) define(tools, config.names[i]!, makeTool(config.names[i]!), true)
    define(global, "tools", freeze(tools), true)
  } else define(global, "tools", lazy(config.names, makeTool), true)
  if (config.functions) define(global, "fn", lazy(config.functions.names, makeUse), true)
  define(global, "console", freeze(console))
  define(global, "showImage", freeze(showImage))

  if (config.scratch) {
    const { value: valueLimits, keyLength } = config.scratch
    const usable = () => checkOpen("scratch can only be used")
    const keyText = (key: unknown): string => {
      usable()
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
      usable()
      return parse(host.scratchKeys())
    })
    method("delete", (key) => host.scratchDelete(keyText(key)))
    define(global, "scratch", freeze(scratch))
  }

  for (let i = 0; i < config.globals.length; i++) {
    const name = config.globals[i]!
    const get = () => {
      // The bootstrap defines them all, so its own definitions must find none in the way.
      for (let j = 0; j < config.globals.length; j++) delete global[config.globals[j]!]
      host.bootstrap()
      return global[name]
    }
    defineProperty(global, name, descriptor({ get, enumerable: true, configurable: true }))
  }

  /** Whatever the code threw, as text. Reading it can run code, so the realm is closed by now. */
  const fail = (error: unknown, encoding = false) => {
    host.close()
    const thrower = self === undefined ? "The script" : `fn.${self}`
    const text = (key: string): string | undefined => {
      try {
        const value = (error as Record<string, unknown>)[key]
        return typeof value === "string" ? cut(value, 200) : undefined
      } catch {
        return undefined
      }
    }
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
    if (encoding && self !== undefined) host.badValue(message)
    else host.error(name, message, stack, text("code"), text("callId"))
  }

  return {
    globals: () => stringify(getOwnPropertyNames(global)),
    lock: () => {
      const refuse = function () {
        throw new ErrorOf("Code can't be compiled from strings here")
      }
      define(refuse, "name", "Function")
      define(refuse, "prototype", getPrototypeOf(refuse))
      const kinds = [refuse, async () => {}, function* () {}, async function* () {}]
      for (let i = 0; i < kinds.length; i++) define(getPrototypeOf(kinds[i]!) as object, "constructor", refuse)
      define(global, "Function", refuse)
      delete global["eval"]
    },
    run: (body, source, args) => {
      // A body that closes its own function early would run outside it.
      if (source !== undefined && (typeof body !== "function" || apply(toString, body, []) !== source))
        return host.error("SyntaxError", "The script has an unmatched closing bracket", "")
      const finish = (value: unknown) => {
        // First, so nothing that encoding the value sets off, as a proxy can, may call any more.
        if (host.close() > 0) return host.unfinished()
        try {
          const what = self === undefined ? "The returned value" : "result"
          host.value(value === undefined ? undefined : encode(value, what, config.returnLimits))
        } catch (error) {
          fail(error, true)
        }
      }
      let running: Promise<unknown>
      try {
        running = args === undefined ? body() : body(parse(args))
      } catch (error) {
        return fail(error)
      }
      apply(then, running, [finish, (error: unknown) => fail(error)])
    },
    settle: (id, ok, text) => {
      const { error, resolve, reject } = pending[id]!
      delete pending[id]
      const value = text === undefined ? undefined : (parse(text) as unknown)
      if (ok) {
        const images = own(value, "images")
        if (isArray(images))
          for (let i = 0; i < images.length; i++) {
            const handle = own(images[i], "handle")
            if (typeof handle === "string") host.imageSeen(handle)
          }
        resolve(value)
      } else {
        define(error, "message", own(value, "message"))
        const details = ["code", "function", "callId"]
        for (let i = 0; i < details.length; i++) {
          const detail = own(value, details[i]!)
          if (detail !== undefined) define(error, details[i]!, detail, true)
        }
        reject(error)
      }
    }
  }
}
