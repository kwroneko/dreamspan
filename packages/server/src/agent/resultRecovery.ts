import { randomBytes } from "node:crypto"

// A provider can reuse (or choose hostile) call ids. Stamp each completed result once.
// A kept result carries its reference through Resume, even when its step number changes.
const reference = /^result:([a-f0-9-]{36}):([a-f0-9]{24})$/
const page = /^page:v3:([a-f0-9-]{36}):([a-f0-9]{24}):(\d+):([a-f0-9]{24})$/

export const newResultRef = (rolloutId: string) => `result:${rolloutId}:${randomBytes(12).toString("hex")}`

export const resultRefOf = (details: unknown) => {
  const ref = (details as { resultRef?: unknown } | null)?.resultRef
  return typeof ref === "string" && reference.test(ref) ? ref : undefined
}

export const resultRecovery = (ref: string) =>
  `[Result shortened. read_run with message 0 and call "${ref}" recovers it, including in later replies. Follow its page cursors for the rest.]`

export const recoveryTarget = (call: string) => {
  const match = call.match(reference) ?? call.match(page)
  return (
    match && {
      rolloutId: match[1]!,
      ref: `result:${match[1]}:${match[2]}`,
      offset: Number(match[3] ?? 0),
      stamp: match[4]
    }
  )
}

export const resultCursor = (ref: string, offset: number, stamp: string) =>
  `page:v3:${ref.slice("result:".length)}:${offset}:${stamp}`
