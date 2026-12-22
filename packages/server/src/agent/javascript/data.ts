// Plain JSON data, the only thing that crosses between a script and the server.

export interface DataLimits {
  /** UTF-16 units of JSON text: never more than its UTF-8 bytes, which the receiver checks exactly. */
  readonly length: number
  readonly depth: number
  readonly nodes: number
}

/** Depth and size of any one value crossing between a script and the server. */
export const DATA_SHAPE = { depth: 64, nodes: 1_000_000 } as const

/** An encoding under way. Its text comes in parts, so a large one needn't be made all at once. */
export interface Encoding {
  /** Handles up to `count` more values and returns their text. Throws on the first that isn't plain data. */
  readonly next: (count: number) => string
  done: boolean
  /** What made `next` throw was the length limit. */
  oversized: boolean
}

/**
 * Makes the encoder both sides use. Self-contained: the helper also installs its source text
 * (`toString()`) in the guest, so it may name nothing outside itself. It writes JSON itself,
 * because JSON.stringify would run `toJSON` and getters, turn NaN into null and drop functions
 * silently. `undefined` properties are left out, as in JSON.
 */
export const makeEncoder = () => {
  const { stringify } = JSON
  const { isArray } = Array
  const { isFinite } = Number
  const { getOwnPropertyDescriptor, getPrototypeOf } = Object
  const { ownKeys, apply } = Reflect
  const tagOf = Object.prototype.toString
  const { slice } = String.prototype
  const Failure = TypeError

  /** An array or object being written: its member at `index - 1`, up to `size` of them. */
  interface Open {
    readonly object: object
    /** Undefined for an array. */
    readonly keys: ReadonlyArray<string | symbol> | undefined
    readonly size: number
    readonly depth: number
    readonly up: Open | undefined
    index: number
    filled: boolean
  }

  const start = (root: unknown, name: string, limits: DataLimits): Encoding => {
    let out = ""
    let length = 0
    let nodes = 0
    let begun = false
    let top: Open | undefined
    const fail: (problem: string, at?: Open) => never = (problem, at) => {
      let place = ""
      for (let open = at; open; open = open.up) {
        const key = open.keys ? open.keys[open.index - 1]! : open.index - 1
        place = `[${typeof key === "number" ? key : stringify(apply(slice, key, [0, 80]))}]${place}`
      }
      throw new Failure(`${apply(slice, name + place, [0, 400])} ${problem}`)
    }
    const tooLarge = (at?: Open) => {
      encoding.oversized = true
      fail(`is larger than ${limits.length} bytes of JSON`, at)
    }
    const write = (text: string) => {
      out += text
      length += text.length
      if (length > limits.length) tooLarge()
    }
    const visit = (value: unknown): void => {
      if (++nodes > limits.nodes) fail(`has more than ${limits.nodes} values`, top)
      if (value === null) return write("null")
      switch (typeof value) {
        case "string":
          // Checked before quoting, which would first build a second copy of it.
          if (value.length > limits.length) tooLarge(top)
          return write(stringify(value))
        case "boolean":
          return write(value ? "true" : "false")
        case "number":
          if (!isFinite(value)) fail(`is ${value}, which isn't valid data`, top)
          return write(stringify(value))
        case "object":
          break
        default:
          fail(
            typeof value === "undefined" ? "is undefined; use null" : `is a ${typeof value}, which isn't valid data`,
            top
          )
      }
      const object = value as object
      for (let open = top; open; open = open.up)
        if (open.object === object) fail("refers back to an object that contains it", top)
      const depth = top ? top.depth + 1 : 1
      if (depth > limits.depth) fail(`is nested more than ${limits.depth} levels deep`, top)
      let keys: Open["keys"]
      if (!isArray(object)) {
        const prototype = getPrototypeOf(object) as object | null
        // A plain object of any realm: its prototype is null, or has none itself.
        if (prototype !== null && getPrototypeOf(prototype) !== null)
          fail(`is not plain data (${apply(tagOf, object, [])}); convert it to an object, array or string first`, top)
        keys = ownKeys(object)
      }
      write(keys ? "{" : "[")
      const size = keys ? keys.length : (object as ReadonlyArray<unknown>).length
      top = { object, keys, size, depth, up: top, index: 0, filled: false }
    }
    /** One member of the open array or object, or its end. */
    const advance = (open: Open): void => {
      const { object, keys, index } = open
      if (index >= open.size) {
        write(keys ? "}" : "]")
        top = open.up
        return
      }
      open.index++
      const key = keys ? keys[index]! : index
      const property = getOwnPropertyDescriptor(object, key)
      if (keys) {
        if (!property?.enumerable) return
        if (typeof key === "symbol") fail("has a symbol key, which isn't valid data", open.up)
        if (key === "__proto__") fail("isn't an allowed key", open)
      }
      if (property && !("value" in property)) fail("is a getter, which isn't valid data", open)
      const value: unknown = property?.value
      if (keys) {
        if (value === undefined) return
        write((open.filled ? "," : "") + stringify(key) + ":")
        open.filled = true
      } else if (index > 0) write(",")
      visit(value)
    }
    const encoding: Encoding = {
      next: (count) => {
        if (!begun) {
          begun = true
          visit(root)
        }
        for (; top && count > 0; count--) advance(top)
        encoding.done = top === undefined
        const text = out
        out = ""
        return text
      },
      done: false,
      oversized: false
    }
    return encoding
  }
  const encode = (root: unknown, name: string, limits: DataLimits): string => start(root, name, limits).next(Infinity)
  encode.start = start
  return encode
}

/**
 * Whether JSON text stays within the depth and node limits, without building anything from it.
 * Checked on text from the helper before JSON.parse, which would allocate for all of it.
 */
export const withinShape = (text: string, limits: Pick<DataLimits, "depth" | "nodes">): boolean => {
  let depth = 0
  let nodes = 1
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x22) {
      for (i++; i < text.length && text.charCodeAt(i) !== 0x22; i++) if (text.charCodeAt(i) === 0x5c) i++
    } else if (code === 0x5b || code === 0x7b) {
      nodes++
      if (++depth > limits.depth) return false
    } else if (code === 0x5d || code === 0x7d) depth--
    else if (code === 0x2c) nodes++
    if (nodes > limits.nodes) return false
  }
  return true
}
