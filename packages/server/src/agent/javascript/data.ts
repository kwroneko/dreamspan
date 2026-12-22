// Plain JSON data, the only thing that crosses between a script and the server.

export interface DataLimits {
  /** UTF-16 units of JSON text: never more than its UTF-8 bytes, which the receiver checks exactly. */
  readonly length: number
  readonly depth: number
  readonly nodes: number
}

/** Depth and size of any one value crossing between a script and the server. */
export const DATA_SHAPE = { depth: 64, nodes: 1_000_000 } as const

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
  const { push, pop, includes } = Array.prototype
  const { slice } = String.prototype
  const Failure = TypeError

  return (root: unknown, name: string, limits: DataLimits): string => {
    let out = ""
    let nodes = 0
    const path: Array<string | number> = []
    const parents: Array<object> = []
    const fail: (problem: string) => never = (problem) => {
      let place = name
      for (let i = 0; i < path.length; i++) {
        const key = path[i]!
        place += typeof key === "number" ? `[${key}]` : `[${stringify(apply(slice, key, [0, 80]))}]`
      }
      throw new Failure(`${apply(slice, place, [0, 400])} ${problem}`)
    }
    const write = (text: string) => {
      out += text
      if (out.length > limits.length) {
        path.length = 0
        fail(`is larger than ${limits.length} bytes of JSON`)
      }
    }
    const visit = (value: unknown): void => {
      if (++nodes > limits.nodes) fail(`has more than ${limits.nodes} values`)
      if (value === null) return write("null")
      switch (typeof value) {
        case "string":
          // Checked before quoting, which would first build a second copy of it.
          if (value.length > limits.length) fail(`is larger than ${limits.length} bytes of JSON`)
          return write(stringify(value))
        case "boolean":
          return write(value ? "true" : "false")
        case "number":
          if (!isFinite(value)) fail(`is ${value}, which isn't valid data`)
          return write(stringify(value))
        case "object":
          break
        default:
          fail(typeof value === "undefined" ? "is undefined; use null" : `is a ${typeof value}, which isn't valid data`)
      }
      const object = value as object
      if (apply(includes, parents, [object])) fail("refers back to an object that contains it")
      if (parents.length >= limits.depth) fail(`is nested more than ${limits.depth} levels deep`)
      apply(push, parents, [object])
      if (isArray(object)) {
        write("[")
        const { length } = object
        for (let i = 0; i < length; i++) {
          apply(push, path, [i])
          if (i > 0) write(",")
          const property = getOwnPropertyDescriptor(object, i)
          if (property && !("value" in property)) fail("is a getter, which isn't valid data")
          visit(property?.value)
          apply(pop, path, [])
        }
        write("]")
      } else {
        const prototype = getPrototypeOf(object) as object | null
        // A plain object of any realm: its prototype is null, or has none itself.
        if (prototype !== null && getPrototypeOf(prototype) !== null)
          fail(`is not plain data (${apply(tagOf, object, [])}); convert it to an object, array or string first`)
        write("{")
        let first = true
        const keys = ownKeys(object)
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i]!
          const property = getOwnPropertyDescriptor(object, key)
          if (!property?.enumerable) continue
          if (typeof key === "symbol") fail("has a symbol key, which isn't valid data")
          apply(push, path, [key])
          if (key === "__proto__") fail("isn't an allowed key")
          if (!("value" in property)) fail("is a getter, which isn't valid data")
          if (property.value !== undefined) {
            write((first ? "" : ",") + stringify(key) + ":")
            first = false
            visit(property.value)
          }
          apply(pop, path, [])
        }
        write("}")
      }
      apply(pop, parents, [])
    }
    visit(root)
    return out
  }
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
