// The guest side of saved functions (spec/JAVASCRIPT.md §9): `fn.name(args)`. Like guest.ts, the
// helper installs `makeFunctions` by its source text, so it names nothing outside itself.
//
// Each use of a function is a frame: its code gets `tools` and `fn` of its own, which is how every
// call is known to belong to it, however many uses run side by side. The server is asked before
// each use, and told of its end before the caller gets the result.
import type { DataLimits, makeEncoder } from "./data.ts"
import type { Pending, ThrownText } from "./guest.ts"
import type { Schemas } from "./schemaGuest.ts"

/** Whose code is calling: the script (id 0) or one use of a function. */
export interface GuestFrame {
  readonly id: number
  readonly name: string
  /** Its code may call. */
  open: boolean
  /** Calls it made that aren't settled. */
  waiting: number
  /** Run once they are. */
  drained: (() => void) | undefined
}

/** A body the helper compiled (helper.ts), for one use. The third hides the real `globalThis`. */
export type MakeBody = (tools: object, fn: object, globals: object) => (args: unknown) => Promise<unknown>

interface FunctionKit {
  readonly begin: (id: number, name: string, caller: number) => void
  readonly end: (id: number, frame: number, error: string | undefined) => void
  readonly tools: ReadonlyArray<string>
  readonly names: ReadonlyArray<string>
  /** Of a use's arguments, and of its result. */
  readonly limits: DataLimits
  readonly encode: ReturnType<typeof makeEncoder>
  readonly makeTool: (name: string, frame: GuestFrame) => unknown
  readonly readError: (error: unknown, thrower: string) => ThrownText
  readonly checkOpen: (frame: GuestFrame, what: string) => void
  readonly hold: (frame: GuestFrame) => void
  readonly release: (frame: GuestFrame) => void
  readonly request: (send: (id: number) => void, entry: Pending) => void
}

interface Failure {
  readonly code: string
  readonly message: string
  readonly callId?: string | undefined
}

export const makeFunctions = (kit: FunctionKit, schemas: Schemas) => {
  const { encode, hold, release, request } = kit
  const { parse } = JSON
  const { apply, ownKeys } = Reflect
  const { create, defineProperty, freeze, getOwnPropertyDescriptor } = Object
  const { isArray } = Array
  const { then } = Promise.prototype
  const { exec } = RegExp.prototype
  const { slice } = String.prototype
  const PromiseOf = Promise
  const ProxyOf = Proxy
  const ErrorOf = Error
  const TypeErrorOf = TypeError

  interface Defined {
    readonly make: MakeBody | undefined
    readonly parameters: unknown
    /** Null: not declared. */
    readonly result: unknown
    readonly problem: string
  }
  type Set = Record<string, true>
  const defined = create(null) as Record<string, Defined>
  const noGlobals = freeze(create(null) as object)
  const define = (target: object, name: string, value: unknown, enumerable = false) =>
    defineProperty(target, name, { value, enumerable, writable: false, configurable: false })

  /**
   * A fixed set of names whose values are made when they're first asked for: every use of a
   * function has its own, and most touch one or two of what may be hundreds.
   */
  const lazy = (names: ReadonlyArray<string>, known: Set, make: (name: string) => unknown): object => {
    const made = create(null) as Record<string, unknown>
    const find = (key: string | symbol) => {
      if (typeof key === "string" && known[key] && !getOwnPropertyDescriptor(made, key))
        define(made, key, make(key), true)
    }
    const never = () => false
    const handler = create(null) as ProxyHandler<object>
    handler.get = (_target, key) => {
      find(key)
      return made[key as string]
    }
    handler.has = (_target, key) => typeof key === "string" && known[key] === true
    handler.getOwnPropertyDescriptor = (_target, key) => {
      find(key)
      return getOwnPropertyDescriptor(made, key)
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
  const setOf = (names: ReadonlyArray<string>) => {
    const set = create(null) as Set
    for (let i = 0; i < names.length; i++) set[names[i]!] = true
    return set
  }
  const toolNames = setOf(kit.tools)
  const functionNames = setOf(kit.names)

  /** What a function's code threw, with the place in its own source. */
  const failureOf = (error: unknown, name: string): Failure => {
    const { name: kind, message, stack } = kit.readError(error, `fn.${name}`)
    const at = apply(exec, /fn\.\w{1,64}:(\d{1,9})(?::(\d{1,9}))?/, [stack]) as RegExpExecArray | null
    // The body starts on the second line of what was compiled.
    const place = at ? ` line ${+at[1]! - 1}${at[2] ? `, column ${at[2]}` : ""}` : ""
    const text = (key: "code" | "callId"): string | undefined => {
      try {
        const value = (error as Record<string, unknown>)[key]
        return typeof value === "string" ? apply(slice, value, [0, 200]) : undefined
      } catch {
        return undefined
      }
    }
    return {
      code: text("code") ?? "function_failed",
      // The cause first, then each function it passed through.
      message: `${kind === "FunctionError" ? "" : `${kind}: `}${message}${
        // What the interpreter throws when there's no room for an error.
        error === null ? ", usually because the script ran out of memory" : ""
      } (fn.${name}${place})`,
      callId: text("callId")
    }
  }

  const makeFunction = (name: string, caller: GuestFrame) => {
    const what = `fn.${name}`
    const use = (...input: Array<unknown>) =>
      new PromiseOf((resolve, reject) => {
        // Made here, so its stack says where it was called.
        const error = new ErrorOf()
        define(error, "name", "FunctionError")
        kit.checkOpen(caller, "Functions")
        const given = input[0] === undefined ? {} : input[0]
        if (input.length > 1 || typeof given !== "object" || given === null || isArray(given))
          throw new TypeErrorOf(`${what} takes one object of named arguments`)
        // A copy of now: what the caller changes later isn't seen.
        const args = encode(given, `The arguments of ${what}`, kit.limits)

        const run = (id: number) => {
          const frame: GuestFrame = { id, name, open: true, waiting: 0, drained: undefined }
          const end = (failure: Failure | undefined, value?: unknown) => {
            frame.open = false
            const report = () => {
              const text = failure && encode({ code: failure.code, message: failure.message }, "The error", kit.limits)
              request((end) => kit.end(end, id, text), {
                error,
                resolve: () => {
                  release(caller)
                  if (!failure) return resolve(value)
                  define(error, "message", failure.message)
                  define(error, "code", failure.code, true)
                  define(error, "function", name, true)
                  if (failure.callId !== undefined) define(error, "callId", failure.callId, true)
                  reject(error)
                },
                // The server ends the script instead.
                reject: () => undefined
              })
            }
            // Its calls are its own to the end: what they did is known before it's over.
            if (frame.waiting > 0) frame.drained = report
            else report()
          }
          const refuse = (code: string, message: string) => end({ code, message: `${what}: ${message}` })
          const failed = (thrown: unknown) => end(failureOf(thrown, name))
          const checked = (schema: unknown, data: unknown, label: string) => {
            try {
              return schemas.check(schema, data, label)
            } catch (thrown) {
              return `${label} can't be checked: ${kit.readError(thrown, what).message}`
            }
          }

          const { make, parameters, result, problem } = defined[name]!
          if (!make) return refuse("invalid_function", problem)
          const data = parse(args) as unknown
          const wrong = checked(parameters, data, "args")
          if (wrong) return refuse("invalid_arguments", wrong)
          let running: Promise<unknown>
          try {
            running = make(
              lazy(kit.tools, toolNames, (tool) => kit.makeTool(tool, frame)),
              namespace(frame),
              noGlobals
            )(data)
          } catch (thrown) {
            return failed(thrown)
          }
          const finish = (value: unknown) => {
            if (frame.waiting > 0)
              return refuse("unfinished_calls", "it ended before all its calls did; await every call")
            if (value === undefined)
              return result === null
                ? end(undefined)
                : refuse("invalid_result", "result is missing: nothing was returned")
            let copy: unknown
            try {
              copy = parse(encode(value, "result", kit.limits))
            } catch (thrown) {
              return refuse("invalid_result", kit.readError(thrown, what).message)
            }
            const bad = result === null ? undefined : checked(result, copy, "result")
            if (bad) refuse("invalid_result", bad)
            else end(undefined, copy)
          }
          apply(then, running, [finish, failed])
        }

        request((id) => kit.begin(id, name, caller.id), {
          error,
          resolve: (id) => run(id as number),
          reject: () => {
            release(caller)
            reject(error)
          }
        })
        hold(caller)
      })
    define(use, "name", name)
    return freeze(use)
  }

  /** `fn` for one frame. */
  const namespace = (frame: GuestFrame): object => lazy(kit.names, functionNames, (name) => makeFunction(name, frame))

  return {
    namespace,
    define: (name: string, make: MakeBody | undefined, schemaText: string, problem: string) => {
      const { parameters, result } = parse(schemaText) as { parameters: unknown; result: unknown }
      const bad =
        problem || schemas.problem(parameters, "parameters") || (result !== null && schemas.problem(result, "result"))
      defined[name] = { make: bad ? undefined : make, parameters, result, problem: bad || "" }
    }
  }
}
