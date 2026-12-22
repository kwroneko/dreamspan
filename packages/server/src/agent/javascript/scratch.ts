// Temporary JSON an agent keeps between its scripts (spec/JAVASCRIPT.md §8). One store belongs to
// one actor in one live stage run or Workshop rollout, and whoever runs that creates it, clears
// it and never shares it. It exists only in memory. A script works on a copy: what it changed
// waits here until the caller publishes it, and a store cleared since then refuses it.
import { DATA_SHAPE, withinShape } from "./data.ts"
import {
  SCRATCH_BYTES,
  SCRATCH_KEY_LENGTH,
  SCRATCH_KEYS,
  SCRATCH_LISTED,
  type ScratchActivity,
  scratchEntryBytes
} from "./scratchData.ts"

const RESETS = {
  ended: "the run ended",
  stopped: "the run was stopped",
  resumed: "the run was resumed",
  edited: "an earlier step was edited",
  permissions: "what this agent may use was reduced",
  restarted: "the server restarted"
} as const
export type ScratchResetReason = keyof typeof RESETS

export interface ScratchReset {
  readonly reason: ScratchResetReason
  /** What was lost, or null when that went with the process. */
  readonly keys: number | null
}

interface ScratchChange {
  readonly key: string
  readonly action: "added" | "replaced" | "deleted"
  /** With its key: the size now, or for a deleted one the size it had. */
  readonly bytes: number
}

/** What one script did, for its step and for the model. Keys and sizes only, at most 50 in each list. */
export interface ScratchReport {
  /** `none`: it changed nothing. `pending`: the caller hasn't published or discarded it yet. */
  readonly outcome: "none" | "pending" | "committed" | "discarded"
  /** Why its changes were discarded. `superseded`: another script's were published first. */
  readonly discarded?: "failed" | "cleared" | "superseded"
  readonly read: ReadonlyArray<{ readonly key: string; readonly bytes: number }>
  /** Keys it asked for that weren't there. */
  readonly missing: ReadonlyArray<string>
  readonly changes: ReadonlyArray<ScratchChange>
  /** A list left some keys out. */
  readonly truncated?: true
  /** The script was ended from outside, so this is what it had done when it last waited for a tool. */
  readonly partial?: true
  /** Set on the first script after a reset. */
  readonly reset?: ScratchReset
}

type Entries = ReadonlyMap<string, string>

/** One script's use of a store, for the runtime. What the helper sends is checked here. */
export interface ScratchSession {
  readonly entries: Entries
  readonly maxBytes: number
  /** Each returns false when the helper broke the protocol, and may throw then too. */
  readonly observe: (activity: string, final: boolean) => boolean
  readonly write: (key: string, text: string | undefined) => boolean
  /** Whether all of it is in and the store could hold the result. For a script that succeeded. */
  readonly settled: () => boolean
  readonly finish: (succeeded: boolean) => ScratchReport
}

const validKey = (key: unknown): key is string =>
  typeof key === "string" && key.length > 0 && key.length <= SCRATCH_KEY_LENGTH

const listOf = <A>(value: unknown, valid: (item: unknown) => item is A): value is ReadonlyArray<A> =>
  Array.isArray(value) && value.length <= SCRATCH_LISTED && value.every(valid)

export class ScratchStore {
  readonly maxBytes: number
  /** Never changed in place, so a script's session keeps what it began with. */
  #entries: Entries = new Map()
  #clears = 0
  #pending: { readonly report: ScratchReport; readonly base: Entries; readonly next: Entries } | undefined
  /** How often the store had been cleared when a report's script began. */
  readonly #begun = new WeakMap<ScratchReport, number>()
  #reset: ScratchReset | undefined
  /** No script has begun since the reset, so the model may not know of it. */
  #unseen = false

  /** `after`: this store replaces one that went with the process or with an earlier run. */
  constructor(options: { readonly maxBytes?: number; readonly after?: "resumed" | "restarted" } = {}) {
    this.maxBytes = options.maxBytes ?? SCRATCH_BYTES
    if (options.after) {
      this.#reset = { reason: options.after, keys: null }
      this.#unseen = true
    }
  }

  /** The latest reset. */
  get reset(): ScratchReset | undefined {
    return this.#reset
  }

  /** Empties the store. A script still running can't bring anything back, but keeps its copy: stop it too. */
  clear(reason: ScratchResetReason): ScratchReset {
    // Two resets before the model hears of the first, such as Stop and then an edit.
    const before = this.#unseen ? this.#reset!.keys : 0
    this.#reset = { reason, keys: before === null ? null : before + this.#entries.size }
    this.#unseen = true
    this.#entries = new Map()
    this.#pending = undefined
    this.#clears++
    return this.#reset
  }

  /** Keeps a successful script's changes. Call it once the script's own step is done and recorded. */
  publish(report: ScratchReport): ScratchReport {
    if (report.outcome !== "pending") return report
    const pending = this.#pending
    const own = pending?.report === report
    if (own) this.#pending = undefined
    if (this.#begun.get(report) !== this.#clears) return this.#discard(report, "cleared")
    if (!own || pending.base !== this.#entries) return this.#discard(report, "superseded")
    this.#entries = pending.next
    return { ...report, outcome: "committed" }
  }

  /** Drops a successful script's changes, when its step failed after it. */
  discard(report: ScratchReport): ScratchReport {
    if (report.outcome !== "pending") return report
    if (this.#pending?.report === report) this.#pending = undefined
    return this.#discard(report, "failed")
  }

  /** What is kept now, by key: sizes only. */
  inspect(): {
    readonly bytes: number
    readonly maxBytes: number
    readonly entries: ReadonlyArray<{ readonly key: string; readonly bytes: number }>
    readonly reset?: ScratchReset
  } {
    const entries = Array.from(this.#entries, ([key, text]) => ({ key, bytes: scratchEntryBytes(key, text) }))
    return {
      bytes: entries.reduce((sum, { bytes }) => sum + bytes, 0),
      maxBytes: this.maxBytes,
      entries: entries.sort((a, b) => (a.key < b.key ? -1 : 1)),
      ...(this.#reset && { reset: this.#reset })
    }
  }

  /** One kept value's JSON text, cut to `length` UTF-16 units. Undefined when it isn't there. */
  inspectValue(key: string, length = 16_384): { readonly text: string; readonly truncated: boolean } | undefined {
    const text = this.#entries.get(key)
    if (text === undefined) return undefined
    return { text: text.slice(0, length).toWellFormed(), truncated: text.length > length }
  }

  /** For the runtime, when a script starts. */
  begin(): ScratchSession {
    const base = this.#entries
    const clears = this.#clears
    const reset = this.#unseen ? this.#reset : undefined
    this.#unseen = false
    const written = new Map<string, string | undefined>()
    let activity: ScratchActivity = { read: [], missing: [], changed: [], truncated: false }
    let complete = false
    let writtenBytes = 0
    const merged = () => {
      const next = new Map(base)
      for (const [key, text] of written) {
        if (text === undefined) next.delete(key)
        else next.set(key, text)
      }
      return next
    }

    const sizeOf = (key: string) => scratchEntryBytes(key, base.get(key)!)
    const changeOf = (key: string, bytes: number | null): ScratchChange => ({
      key,
      action: bytes === null ? "deleted" : base.has(key) ? "replaced" : "added",
      bytes: bytes ?? sizeOf(key)
    })
    return {
      entries: base,
      maxBytes: this.maxBytes,
      observe: (text, final) => {
        if (complete || !withinShape(text, { depth: 3, nodes: 10 * SCRATCH_LISTED })) return false
        const { read, missing, changed, truncated } = JSON.parse(text) as Record<string, unknown>
        const kept = (key: unknown): key is string => validKey(key) && base.has(key)
        const absent = (key: unknown): key is string => validKey(key) && !base.has(key)
        const change = (item: unknown): item is ScratchActivity["changed"][number] => {
          if (!Array.isArray(item) || item.length !== 2) return false
          const [key, bytes] = item as Array<unknown>
          if (bytes === null) return kept(key)
          return (
            validKey(key) && Number.isSafeInteger(bytes) && (bytes as number) > 0 && (bytes as number) <= this.maxBytes
          )
        }
        if (!listOf(read, kept) || !listOf(missing, absent) || !listOf(changed, change)) return false
        activity = { read, missing, changed, truncated: truncated === true }
        complete = final
        return true
      },
      write: (key, text) => {
        if (!validKey(key) || written.has(key) || written.size >= 2 * SCRATCH_KEYS) return false
        if (text === undefined) {
          if (!base.has(key)) return false
        } else {
          writtenBytes += scratchEntryBytes(key, text)
          if (writtenBytes > this.maxBytes || !withinShape(text, DATA_SHAPE)) return false
          // Only to know that it is JSON: a later script parses it, never this process.
          JSON.parse(text)
        }
        written.set(key, text)
        return true
      },
      settled: () => {
        if (!complete) return false
        const next = merged()
        let bytes = 0
        for (const [key, text] of next) bytes += scratchEntryBytes(key, text)
        return next.size <= SCRATCH_KEYS && bytes <= this.maxBytes
      },
      finish: (succeeded) => {
        const changes = succeeded
          ? Array.from(written, ([key, text]) =>
              changeOf(key, text === undefined ? null : scratchEntryBytes(key, text))
            )
          : activity.changed.map(([key, bytes]) => changeOf(key, bytes))
        const truncated = activity.truncated || changes.length > SCRATCH_LISTED
        const report: ScratchReport = {
          outcome: changes.length === 0 ? "none" : "pending",
          read: activity.read.map((key) => ({ key, bytes: sizeOf(key) })),
          missing: activity.missing,
          changes: changes.slice(0, SCRATCH_LISTED),
          ...(truncated && { truncated }),
          ...(!complete && { partial: true }),
          ...(reset && { reset })
        }
        if (report.outcome === "none") return report
        if (!succeeded) return this.#discard(report, "failed")
        if (clears !== this.#clears) return this.#discard(report, "cleared")
        this.#pending = { report, base, next: merged() }
        this.#begun.set(report, clears)
        return report
      }
    }
  }

  #discard(report: ScratchReport, discarded: NonNullable<ScratchReport["discarded"]>): ScratchReport {
    return { ...report, outcome: "discarded", discarded }
  }
}

const NOTED = 5
const named = (keys: ReadonlyArray<string>) =>
  keys
    .slice(0, NOTED)
    .map((key) => JSON.stringify(key.length > 60 ? `${key.slice(0, 60)}…` : key))
    .join(", ") + (keys.length > NOTED ? ` and ${keys.length - NOTED} more` : "")

/** Tells the model of a reset, or undefined when it lost nothing. */
export const scratchResetNote = ({ reason, keys }: ScratchReset): string | undefined => {
  if (keys === 0) return undefined
  const lost =
    keys === null ? "Anything kept before is gone" : `${keys} kept ${keys === 1 ? "key is" : "keys are"} gone`
  return `scratch was cleared because ${RESETS[reason]}. ${lost}.`
}

const DISCARDED = {
  failed: "This script's changes to scratch weren't kept, because it failed.",
  cleared: "This script's changes to scratch weren't kept, because it was cleared meanwhile.",
  superseded: "This script's changes to scratch weren't kept, because another script changed it meanwhile."
} as const

/** What the model must know beside the script's result, once published. Undefined when nothing went missing. */
export const scratchNote = (report: ScratchReport): string | undefined => {
  const lines = [
    report.reset && scratchResetNote(report.reset),
    report.missing.length > 0 ? `Not in scratch: ${named(report.missing)}.` : undefined,
    report.discarded && DISCARDED[report.discarded]
  ].filter((line) => line !== undefined)
  return lines.length > 0 ? lines.join("\n") : undefined
}
