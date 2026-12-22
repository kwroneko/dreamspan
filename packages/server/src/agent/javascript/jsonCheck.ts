import type { DataLimits } from "./data.ts"

const QUOTE = 0x22
const COMMA = 0x2c
const MINUS = 0x2d
const DOT = 0x2e
const ZERO = 0x30
const COLON = 0x3a
const BACKSLASH = 0x5c
const [ARRAY, ARRAY_END, OBJECT, OBJECT_END] = [0x5b, 0x5d, 0x7b, 0x7d]
/** What may follow a backslash, besides `u`. */
const ESCAPES = new Set(Buffer.from('"\\/bfnrt'))
const WORDS = ["true", "false", "null"].map((word) => Buffer.from(word))

const isDigit = (code: number | undefined) => code !== undefined && code >= ZERO && code <= 0x39
const isHex = (code: number | undefined) =>
  isDigit(code) || (code !== undefined && (code | 0x20) >= 0x61 && (code | 0x20) <= 0x66)

/**
 * Whether these bytes are one JSON value without spaces, as makeEncoder writes it, within the
 * limits. Builds nothing: JSON.parse takes about a second for a value of 900,000 different keys.
 */
export const isCompactJson = (json: Uint8Array, limits: Pick<DataLimits, "depth" | "nodes">): boolean => {
  const { length } = json
  /** The arrays (false) and objects (true) around `at`. */
  const open: Array<boolean> = []
  let at = 0
  let nodes = 0

  const string = (): boolean => {
    if (json[at++] !== QUOTE) return false
    while (at < length) {
      const code = json[at++]!
      if (code === QUOTE) return true
      if (code < 0x20) return false
      if (code !== BACKSLASH) continue
      const escaped = json[at++]
      if (escaped === 0x75) {
        for (const end = at + 4; at < end; at++) if (!isHex(json[at])) return false
      } else if (escaped === undefined || !ESCAPES.has(escaped)) return false
    }
    return false
  }
  const digits = (): boolean => {
    const from = at
    while (isDigit(json[at])) at++
    return at > from
  }
  const number = (): boolean => {
    if (json[at] === MINUS) at++
    if (json[at] === ZERO) at++
    else if (!digits()) return false
    if (json[at] === DOT) {
      at++
      if (!digits()) return false
    }
    if (json[at] === 0x65 || json[at] === 0x45) {
      at++
      if (json[at] === 0x2b || json[at] === MINUS) at++
      return digits()
    }
    return true
  }
  const scalar = (first: number | undefined): boolean => {
    if (first === QUOTE) return string()
    if (first === MINUS || isDigit(first)) return number()
    const word = WORDS.find((candidate) => candidate[0] === first)
    if (!word?.every((code, i) => json[at + i] === code)) return false
    at += word.length
    return true
  }
  const name = () => string() && json[at++] === COLON

  for (;;) {
    if (++nodes > limits.nodes) return false
    const first = json[at]
    if (first === ARRAY || first === OBJECT) {
      if (open.length >= limits.depth) return false
      const object = first === OBJECT
      at++
      if (json[at] !== (object ? OBJECT_END : ARRAY_END)) {
        if (object && !name()) return false
        open.push(object)
        continue
      }
      at++
    } else if (!scalar(first)) return false
    // That value has ended, and with it perhaps some it was the last in.
    for (;;) {
      const object = open.at(-1)
      if (object === undefined) return at === length
      const code = json[at++]
      if (code === COMMA) {
        if (object && !name()) return false
        break
      }
      if (code !== (object ? OBJECT_END : ARRAY_END)) return false
      open.pop()
    }
  }
}
