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

/**
 * A plain, bounded copy of `value` with its serialized size, or why there is none. `scrub` runs on
 * every key and value, numbers included, since a secret made of digits can come back as one.
 * Properties set to undefined are left out, as `JSON.stringify` leaves them.
 */
export const boundedJson = (
  value: unknown,
  options: { readonly maxBytes?: number; readonly scrub?: (text: string) => string } = {}
):
  | { readonly ok: true; readonly value: JsonValue; readonly bytes: number }
  | { readonly ok: false; readonly reason: DataOmission } => {
  const maxBytes = options.maxBytes ?? MAX_DATA_BYTES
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
    return { ok: true, value: copy(value, 0), bytes }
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
