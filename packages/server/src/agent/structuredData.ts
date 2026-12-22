// A tool result's structured data (`ToolOutput.data`), checked and copied where it crosses a trust
// boundary: an MCP server's `structuredContent`, a plugin's return, and the script bridge
// (agent/javascript/results.ts). The copy is whole or refused, never cut.

export type JsonValue =
  string | number | boolean | null | ReadonlyArray<JsonValue> | { readonly [key: string]: JsonValue }

/**
 * Why structured data was left out: over a size, depth or node limit; two keys that read the same
 * once secrets are removed; or something JSON can't hold (a function, a cycle, NaN, an accessor).
 */
export type DataOmission = "too_large" | "ambiguous_keys" | "unsupported"

/** Serialized UTF-8 bytes, nesting and values one result's data may hold. */
export const MAX_DATA_BYTES = 4 * 1024 * 1024
const MAX_DATA_DEPTH = 64
const MAX_DATA_NODES = 250_000

class Refused extends Error {
  readonly reason: DataOmission
  constructor(reason: DataOmission) {
    super(reason)
    this.reason = reason
  }
}

const checked = new WeakSet<object>()

/**
 * Whether `boundedJson` gave this value out: the script bridge passes such a one on as `parsed`
 * instead of copying it again. Not for what a plugin returns, which it could have changed since.
 */
export const isCheckedJson = (value: unknown): boolean =>
  typeof value === "object" && value !== null && checked.has(value)

/**
 * The size of plain JSON that fits and that `scrub` leaves alone, so that it can be passed on as it
 * is; undefined where only the careful copy can tell. Reads properties directly: never for a value
 * that could hold an accessor.
 */
const cleanSize = (value: unknown, maxBytes: number, scrub: ((text: string) => string) | undefined) => {
  const texts: Array<string> = []
  let nodes = 0
  let length = 0
  const text = (item: string) => {
    texts.push(item)
    return (length += item.length) <= maxBytes
  }
  const fits = (item: unknown, depth: number): boolean => {
    if (++nodes > MAX_DATA_NODES) return false
    if (typeof item === "string") return text(item)
    if (typeof item === "number") return Number.isFinite(item)
    if (item === null || typeof item === "boolean") return true
    if (typeof item !== "object" || depth >= MAX_DATA_DEPTH) return false
    if (Array.isArray(item)) {
      if (nodes + item.length > MAX_DATA_NODES) return false
      for (let i = 0; i < item.length; i++) if (!fits(item[i], depth + 1)) return false
      return true
    }
    for (const key of Object.keys(item))
      if (!text(key) || !fits((item as Record<string, unknown>)[key], depth + 1)) return false
    return true
  }
  if (!fits(value, 0)) return undefined
  const json = JSON.stringify(value)
  const bytes = Buffer.byteLength(json)
  if (bytes > maxBytes) return undefined
  // Unescaped, every key, string and number stands in the JSON as it reads. With an escape, the
  // strings are looked at as they are too. A match across two of them only costs the copy.
  if (scrub) {
    if (scrub(json) !== json) return undefined
    const raw = json.includes("\\") ? texts.join("\n") : ""
    if (scrub(raw) !== raw) return undefined
  }
  return bytes
}

/**
 * A plain, bounded copy of `value` with its serialized size, or why there is none. `scrub` runs on
 * every key and value, numbers included, since a secret made of digits can come back as one.
 * Properties set to undefined are left out, as `JSON.stringify` leaves them.
 *
 * `parsed`: the caller knows that `value` came out of `JSON.parse` and is its alone. It is then
 * given back itself, uncopied, where nothing in it needs scrubbing: several times faster on the
 * main thread. Never for a value from a plugin or other code, which may hold accessors.
 */
export const boundedJson = (
  value: unknown,
  options: { readonly maxBytes?: number; readonly scrub?: (text: string) => string; readonly parsed?: boolean } = {}
):
  | { readonly ok: true; readonly value: JsonValue; readonly bytes: number }
  | { readonly ok: false; readonly reason: DataOmission } => {
  const maxBytes = options.maxBytes ?? MAX_DATA_BYTES
  if (options.parsed) {
    const size = cleanSize(value, maxBytes, options.scrub)
    if (size !== undefined) {
      if (typeof value === "object" && value !== null) checked.add(value)
      return { ok: true, value: value as JsonValue, bytes: size }
    }
  }
  const scrub = options.scrub ?? ((text: string) => text)
  const ancestors = new Set<object>()
  let bytes = 0
  let nodes = 0
  const charge = (count: number) => {
    bytes += count
    if (bytes > maxBytes) throw new Refused("too_large")
  }
  const string = (text: string) => {
    // Every character takes at least a byte: refuse a huge string before serializing it.
    if (bytes + text.length > maxBytes) throw new Refused("too_large")
    charge(Buffer.byteLength(JSON.stringify(text)))
    return text
  }
  const copy = (item: unknown, depth: number): JsonValue => {
    if (++nodes > MAX_DATA_NODES) throw new Refused("too_large")
    if (typeof item === "string") return string(scrub(item))
    if (item === null || typeof item === "boolean" || typeof item === "number") {
      if (typeof item === "number" && !Number.isFinite(item)) throw new Refused("unsupported")
      const text = String(item)
      const clean = scrub(text)
      if (clean !== text) return string(clean)
      charge(text.length)
      return item
    }
    if (typeof item !== "object" || ancestors.has(item)) throw new Refused("unsupported")
    if (depth >= MAX_DATA_DEPTH) throw new Refused("too_large")
    ancestors.add(item)
    const copied = Array.isArray(item) ? copyArray(item, depth) : copyObject(item, depth)
    ancestors.delete(item)
    return copied
  }
  const copyArray = (item: ReadonlyArray<unknown>, depth: number) => {
    if (nodes + item.length > MAX_DATA_NODES) throw new Refused("too_large")
    charge(2 + Math.max(0, item.length - 1))
    const out: Array<JsonValue> = []
    for (let i = 0; i < item.length; i++) out.push(copy(ownValue(item, String(i)), depth + 1))
    return out
  }
  const copyObject = (item: object, depth: number) => {
    const prototype: unknown = Object.getPrototypeOf(item)
    if (prototype !== Object.prototype && prototype !== null) throw new Refused("unsupported")
    charge(2)
    const out: Record<string, JsonValue> = {}
    let first = true
    for (const key of Object.keys(item)) {
      const field = ownValue(item, key)
      if (field === undefined) continue
      const name = scrub(key)
      if (Object.hasOwn(out, name)) throw new Refused("ambiguous_keys")
      charge(first ? 1 : 2)
      first = false
      string(name)
      // Defined, not assigned: a "__proto__" key stays an ordinary property.
      Object.defineProperty(out, name, {
        value: copy(field, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true
      })
    }
    return out
  }
  try {
    const copied = copy(value, 0)
    if (typeof copied === "object" && copied !== null) checked.add(copied)
    return { ok: true, value: copied, bytes }
  } catch (error) {
    return { ok: false, reason: error instanceof Refused ? error.reason : "unsupported" }
  }
}

/** A property's own value, without running an accessor; a hole in an array reads as undefined. */
const ownValue = (item: object, key: string): unknown => {
  const property = Object.getOwnPropertyDescriptor(item, key)
  if (property && !("value" in property)) throw new Refused("unsupported")
  return property?.value
}

/**
 * `value` (parsed JSON) as JSON text for reading, `JSON.stringify`'s own where nothing is secret:
 * for a value `boundedJson` refused, or one never offered as data. `scrub` runs on each key, string
 * and number before it is escaped, since an escaped secret no longer reads as itself, so the text
 * may be cut anywhere. Keys that read the same afterwards all stay. It stops soon after `maxChars`
 * (`cut`), and nesting is no limit.
 */
export const scrubbedJsonText = (
  value: unknown,
  options: { readonly scrub: (text: string) => string; readonly maxChars: number }
): { readonly text: string; readonly cut: boolean } => {
  const { scrub, maxChars } = options
  const parts: Array<string> = []
  let length = 0
  const write = (text: string) => {
    parts.push(text)
    length += text.length
  }
  const open: Array<{
    readonly item: object
    readonly keys: ReadonlyArray<string> | null
    at: number
    first: boolean
  }> = []
  const begin = (item: unknown) => {
    if (typeof item === "string") write(JSON.stringify(scrub(item)))
    else if (typeof item === "object" && item !== null) {
      const keys = Array.isArray(item) ? null : Object.keys(item)
      write(keys ? "{" : "[")
      open.push({ item, keys, at: 0, first: true })
    } else {
      const text = JSON.stringify(item) ?? "null"
      const clean = scrub(text)
      write(clean === text ? text : JSON.stringify(clean))
    }
  }
  begin(value)
  while (open.length > 0) {
    if (length > maxChars) return { text: parts.join(""), cut: true }
    const top = open.at(-1)!
    if (top.at >= (top.keys ?? (top.item as ReadonlyArray<unknown>)).length) {
      write(top.keys ? "}" : "]")
      open.pop()
      continue
    }
    const at = top.at++
    const key = top.keys?.[at]
    const field = key === undefined ? (top.item as ReadonlyArray<unknown>)[at] : ownValue(top.item, key)
    if (key !== undefined && field === undefined) continue
    if (!top.first) write(",")
    top.first = false
    if (key !== undefined) write(`${JSON.stringify(scrub(key))}:`)
    begin(field)
  }
  return { text: parts.join(""), cut: false }
}
