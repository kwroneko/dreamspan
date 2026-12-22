// What stands where a secret was, and comparing two records that may have had secrets taken out of
// them at different times. Free of other modules, for the main thread and the database workers.

/** What `makeScrub` leaves in a secret's place. */
export const REDACTED = "[redacted]"

/** Takes one server's stored secrets out of a text. */
export interface SecretScrubber {
  readonly scrub: (text: string) => string
  /** Another one once any of the secrets changed. It says nothing about them. */
  readonly version: string
}

/** A scrubbed key, string or number reads as text. */
const textOf = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value))
const hides = (value: unknown): value is string => typeof value === "string" && value.includes(REDACTED)

/** Whether anything in a value has a secret taken out. */
export const hasRedacted = (value: unknown): boolean => (JSON.stringify(value) ?? "").includes(REDACTED)

const mayBeText = (a: string, b: string): boolean => {
  if (!hides(a)) return hides(b) ? mayBeText(b, a) : a === b
  const [start, end] = [a.slice(0, a.indexOf(REDACTED)), a.slice(a.lastIndexOf(REDACTED) + REDACTED.length)]
  if (!hides(b)) return b.startsWith(start) && b.endsWith(end)
  const [from, to] = [b.slice(0, b.indexOf(REDACTED)), b.slice(b.lastIndexOf(REDACTED) + REDACTED.length)]
  return (start.startsWith(from) || from.startsWith(start)) && (end.endsWith(to) || to.endsWith(end))
}

/**
 * Whether two JSON values may have been one before secrets were taken out of either: `[redacted]`
 * stands for any text. Errs towards yes, since what was taken out isn't known.
 */
export const mayBeSame = (a: unknown, b: unknown): boolean => {
  const [left, right] = [typeof a === "object" && a !== null, typeof b === "object" && b !== null]
  if (left !== right) return false
  if (!left) return hides(a) || hides(b) ? mayBeText(textOf(a), textOf(b)) : a === b
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, at) => mayBeSame(item, b[at]))
    )
  const [one, other] = [a as Record<string, unknown>, b as Record<string, unknown>]
  const [mine, theirs] = [Object.keys(one), Object.keys(other)]
  // A hidden key can be any of the other's.
  const open = [...mine, ...theirs].some(hides)
  return (
    (open || mine.length === theirs.length) &&
    mine.every((key) => (Object.hasOwn(other, key) ? mayBeSame(one[key], other[key]) : open))
  )
}
