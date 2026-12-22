// Temporary JSON an agent keeps between its scripts (spec/JAVASCRIPT.md §8). One store belongs to
// one actor in one live stage run or Workshop rollout, and whoever runs that creates it, clears
// it and never shares it. It exists only in memory. A script works on a copy: what it changed
// waits here until the caller publishes it, and a store cleared since then refuses it.
import type { Holding, Retained } from "./admission.ts"
import { DATA_SHAPE, withinShape } from "./data.ts"
import { isCompactJson } from "./jsonCheck.ts"
import type { JavaScriptConfig } from "./limits.ts"
import { retainJavaScriptMemory } from "./runtime.ts"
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
  restarted: "the server restarted",
  forked: "a subagent starts with its own"
} as const
export type ScratchResetReason = keyof typeof RESETS

/** What a store that starts empty comes after: scripts its agent can see, whose scratch it hasn't. */
export type ScratchLost = Extract<ScratchResetReason, "resumed" | "restarted" | "ended" | "forked">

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

/**
 * `superseded`: another script's changes were published first. `expired`: nobody published them
 * while several later scripts ended. `memory`: the server had no room to keep them. `foreign`: the
 * report isn't one of this store's.
 */
type ScratchDiscardReason = "failed" | "cleared" | "superseded" | "expired" | "memory" | "foreign"

/** What one script did, for its step and for the model. Keys and sizes only, at most 50 in each list. */
export interface ScratchReport {
  /** `none`: it changed nothing. `pending`: the caller hasn't published or discarded it yet. */
  readonly outcome: "none" | "pending" | "committed" | "discarded"
  readonly discarded?: ScratchDiscardReason
  readonly read: ReadonlyArray<{ readonly key: string; readonly bytes: number }>
  /** Keys it asked for that weren't there. */
  readonly missing: ReadonlyArray<string>
  readonly changes: ReadonlyArray<ScratchChange>
  /** A list left some keys out. */
  readonly truncated?: true
  /** The script was ended from outside while it ran, so this is what it had done by its last tool call or wait, and maybe not all. */
  readonly partial?: true
  /** Set after a reset, also one while the script ran, until a report with it is acknowledged. */
  readonly reset?: ScratchReset
}

/** Each value as the bytes of its JSON. */
type Entries = ReadonlyMap<string, Buffer>
/** Undefined for a deleted key. */
type Written = ReadonlyMap<string, Buffer | undefined>

/** One script's use of a store, for the runtime. What the helper sends is checked here. */
export interface ScratchSession {
  /** What the script begins with. Only right after `begin`. */
  readonly entries: () => Entries
  readonly maxBytes: number
  /** Each returns false when the helper broke the protocol, and may throw then too. */
  readonly observe: (activity: string, final: boolean) => boolean
  readonly write: (key: string, text: string | undefined) => boolean
  /** Whether all of it is in and the store could hold the result. For a script that succeeded. */
  readonly settled: () => boolean
  /**
   * Once the script's process has ended. `script`: what that held. `seen`: it ran nothing after what
   * `observe` was last given, so that is all it did.
   */
  readonly finish: (succeeded: boolean, ended?: { readonly script?: Holding; readonly seen?: boolean }) => ScratchReport
}

/** Reports waiting to be published at once. One actor's scripts take turns, so this many means some were forgotten. */
const PENDING = 4
/** What one kept key takes beside its bytes: the key's own string, a Buffer and their places. */
const ENTRY_BYTES = 1024

const heldBytes = (entries: Entries | Written) => {
  let bytes = entries.size * ENTRY_BYTES
  for (const [key, value] of entries) if (value) bytes += scratchEntryBytes(key, value)
  return bytes
}
/** In memory of its own: a small one from Node's shared pool would keep 8 KiB alive. */
const toBuffer = (text: string) => {
  const buffer = Buffer.allocUnsafeSlow(Buffer.byteLength(text))
  buffer.write(text)
  return buffer
}

const validKey = (key: unknown): key is string =>
  typeof key === "string" && key.length > 0 && key.length <= SCRATCH_KEY_LENGTH

const listOf = <A>(value: unknown, valid: (item: unknown) => item is A): value is ReadonlyArray<A> =>
  Array.isArray(value) && value.length <= SCRATCH_LISTED && value.every(valid)

/** A store its run forgot to clear must not keep others from the memory for good. */
const forgotten = new FinalizationRegistry<Retained>((memory) => memory.release())

export class ScratchStore {
  readonly maxBytes: number
  #entries: Entries = new Map()
  #clears = 0
  #commits = 0
  /** Unsettled changes by report. All began with the current entries: publishing one or clearing settles the rest. */
  readonly #pending = new Map<ScratchReport, { readonly written: Written; readonly bytes: number }>()
  /** What became of each report that was pending, for a caller that asks again. */
  readonly #settled = new WeakMap<ScratchReport, ScratchReport>()
  /** Counts all of it in the memory for scripts: what's kept and what waits to be published. */
  readonly #memory: Retained
  #reset: ScratchReset | undefined
  /** The model hasn't been told of the reset yet. */
  #untold = false

  /** `after`: scripts before this store's kept what they did in another one, which went or isn't shared. */
  constructor(options: {
    readonly config: JavaScriptConfig
    readonly maxBytes?: number
    readonly after?: ScratchLost
  }) {
    this.maxBytes = options.maxBytes ?? SCRATCH_BYTES
    this.#memory = retainJavaScriptMemory(options.config)
    forgotten.register(this, this.#memory)
    if (options.after) {
      this.#reset = { reason: options.after, keys: null }
      this.#untold = true
    }
  }

  /** The latest reset. */
  get reset(): ScratchReset | undefined {
    return this.#reset
  }

  /** Whether a `clear` would drop anything: kept keys, or changes waiting to be published. */
  get holding(): boolean {
    return this.#entries.size > 0 || this.#pending.size > 0
  }

  /** Changes with each `clear`: a script asked for before one must not start after it. */
  get generation(): number {
    return this.#clears
  }

  /**
   * Empties the store, also of changes waiting to be published. A script still running can't bring
   * anything back, but keeps its copy: stop it too.
   */
  clear(reason: ScratchResetReason): ScratchReset {
    // Several resets before the model hears of the first, such as Stop and then an edit.
    const before = this.#untold ? this.#reset!.keys : 0
    this.#reset = { reason, keys: before === null ? null : before + this.#entries.size }
    this.#untold = true
    this.#entries = new Map()
    this.#clears++
    for (const report of this.#pending.keys())
      this.#settle(report, { ...discarded(report, "cleared"), reset: this.#reset })
    this.#shrink()
    return this.#reset
  }

  /**
   * Call it once the model has been given this report's note. Until then every script's report
   * carries the reset, in case one never reaches the model. Later resets stay untold.
   */
  acknowledge(report: ScratchReport): void {
    // The reset itself, not an equal one: it may have been cleared again for the same reason.
    if (report.reset && report.reset === this.#reset) this.#untold = false
  }

  /**
   * Keeps a successful script's changes. Call it with the report as `runJavaScript` gave it, once
   * the script's own step is done and recorded. Of several scripts that began with the same
   * contents, the first published wins. Asking again gives the first answer.
   */
  publish(report: ScratchReport): ScratchReport {
    const pending = this.#pending.get(report)
    if (!pending) return this.#answer(report)
    const next = new Map(this.#entries)
    for (const [key, value] of pending.written) {
      if (value) next.set(key, value)
      else next.delete(key)
    }
    this.#entries = next
    this.#commits++
    const committed = this.#settle(report, { ...report, outcome: "committed" })
    for (const other of this.#pending.keys()) this.#discard(other, "superseded")
    this.#shrink()
    return committed
  }

  /** Drops a successful script's changes, when its step failed after it. Too late once published. */
  discard(report: ScratchReport): ScratchReport {
    if (!this.#pending.has(report)) return this.#answer(report)
    const answer = this.#discard(report, "failed")
    this.#shrink()
    return answer
  }

  /** What is kept now, by key: sizes only. */
  inspect(): {
    readonly bytes: number
    readonly maxBytes: number
    readonly entries: ReadonlyArray<{ readonly key: string; readonly bytes: number }>
    readonly reset?: ScratchReset
  } {
    const entries = Array.from(this.#entries, ([key, value]) => ({ key, bytes: scratchEntryBytes(key, value) }))
    return {
      bytes: entries.reduce((sum, { bytes }) => sum + bytes, 0),
      maxBytes: this.maxBytes,
      entries: entries.sort((a, b) => (a.key < b.key ? -1 : 1)),
      ...(this.#reset && { reset: this.#reset })
    }
  }

  /** One kept value's JSON text, cut to `length` UTF-16 units. Undefined when it isn't there. */
  inspectValue(key: string, length = 16_384): { readonly text: string; readonly truncated: boolean } | undefined {
    const value = this.#entries.get(key)
    if (!value) return undefined
    // At most three bytes to a unit, so this holds more than `length` of them if there are more.
    const text = value.toString("utf8", 0, 3 * (length + 1))
    return { text: text.slice(0, length).toWellFormed(), truncated: text.length > length }
  }

  /** For the runtime, when a script starts. */
  begin(): ScratchSession {
    // Sizes only, so a store cleared or changed meanwhile frees its values.
    const kept: ReadonlyMap<string, number> = new Map(
      Array.from(this.#entries, ([key, value]) => [key, scratchEntryBytes(key, value)])
    )
    const clears = this.#clears
    const commits = this.#commits
    const written = new Map<string, Buffer | undefined>()
    let activity: ScratchActivity = { read: [], missing: [], changed: [], truncated: false }
    let complete = false
    let writtenBytes = 0

    const changeOf = (key: string, bytes: number | null): ScratchChange => ({
      key,
      action: bytes === null ? "deleted" : kept.has(key) ? "replaced" : "added",
      bytes: bytes ?? kept.get(key)!
    })
    return {
      entries: () => this.#entries,
      maxBytes: this.maxBytes,
      observe: (text, final) => {
        if (complete || !withinShape(text, { depth: 3, nodes: 10 * SCRATCH_LISTED })) return false
        const { read, missing, changed, truncated } = JSON.parse(text) as Record<string, unknown>
        const present = (key: unknown): key is string => validKey(key) && kept.has(key)
        const absent = (key: unknown): key is string => validKey(key) && !kept.has(key)
        const change = (item: unknown): item is ScratchActivity["changed"][number] => {
          if (!Array.isArray(item) || item.length !== 2) return false
          const [key, bytes] = item as Array<unknown>
          if (bytes === null) return present(key)
          return (
            validKey(key) && Number.isSafeInteger(bytes) && (bytes as number) > 0 && (bytes as number) <= this.maxBytes
          )
        }
        if (!listOf(read, present) || !listOf(missing, absent) || !listOf(changed, change)) return false
        activity = { read, missing, changed, truncated: truncated === true }
        complete = final
        return true
      },
      write: (key, text) => {
        if (!validKey(key) || written.has(key) || written.size >= 2 * SCRATCH_KEYS) return false
        if (text === undefined) {
          if (!kept.has(key)) return false
          written.set(key, undefined)
          return true
        }
        const value = toBuffer(text)
        writtenBytes += scratchEntryBytes(key, value)
        if (writtenBytes > this.maxBytes) return false
        // Never parsed in this process: a later script does that, in its own.
        if (!isCompactJson(value, DATA_SHAPE)) return false
        written.set(key, value)
        return true
      },
      settled: () => {
        if (!complete) return false
        const next = new Map(kept)
        for (const [key, value] of written) {
          if (value) next.set(key, scratchEntryBytes(key, value))
          else next.delete(key)
        }
        let bytes = 0
        for (const size of next.values()) bytes += size
        return next.size <= SCRATCH_KEYS && bytes <= this.maxBytes
      },
      finish: (succeeded, { script, seen = false } = {}) => {
        const all = complete || seen
        const changes = succeeded
          ? Array.from(written, ([key, value]) => changeOf(key, value ? scratchEntryBytes(key, value) : null))
          : activity.changed.map(([key, bytes]) => changeOf(key, bytes))
        const truncated = activity.truncated || changes.length > SCRATCH_LISTED
        const report: ScratchReport = {
          // Ended while it ran, whether it changed nothing isn't known.
          outcome: changes.length === 0 && all ? "none" : "pending",
          read: activity.read.map((key) => ({ key, bytes: kept.get(key)! })),
          missing: activity.missing,
          changes: changes.slice(0, SCRATCH_LISTED),
          ...(truncated && { truncated }),
          ...(!all && { partial: true }),
          // As of now: one that came while the script ran is why its changes went.
          ...(this.#untold && { reset: this.#reset! })
        }
        if (report.outcome === "none") return report
        if (!succeeded) return discarded(report, "failed")
        if (clears !== this.#clears) return discarded(report, "cleared")
        if (commits !== this.#commits) return discarded(report, "superseded")
        if (this.#pending.size >= PENDING) this.#discard(this.#pending.keys().next().value!, "expired")
        const bytes = heldBytes(written)
        if (!this.#memory.resize(this.#held() + bytes, script)) return discarded(report, "memory")
        this.#pending.set(report, { written, bytes })
        return report
      }
    }
  }

  /** For a report that isn't pending here (any more). */
  #answer(report: ScratchReport): ScratchReport {
    if (report.outcome !== "pending") return report
    return this.#settled.get(report) ?? discarded(report, "foreign")
  }

  #settle(report: ScratchReport, answer: ScratchReport): ScratchReport {
    this.#pending.delete(report)
    this.#settled.set(report, answer)
    return answer
  }

  #discard(report: ScratchReport, reason: ScratchDiscardReason): ScratchReport {
    return this.#settle(report, discarded(report, reason))
  }

  #held(): number {
    let bytes = heldBytes(this.#entries)
    for (const pending of this.#pending.values()) bytes += pending.bytes
    return bytes
  }

  #shrink(): void {
    this.#memory.resize(this.#held())
  }
}

const discarded = (report: ScratchReport, reason: ScratchDiscardReason): ScratchReport => ({
  ...report,
  outcome: "discarded",
  discarded: reason
})

const NOTED = 5
const named = (keys: ReadonlyArray<string>, nameable: (key: string) => boolean) => {
  const shown = keys.filter(nameable).slice(0, NOTED)
  const rest = keys.length - shown.length
  if (shown.length === 0) return `${rest} ${rest === 1 ? "key" : "keys"}`
  const names = shown.map((key) => JSON.stringify(key.length > 60 ? `${key.slice(0, 60)}…` : key)).join(", ")
  return rest > 0 ? `${names} and ${rest} more` : names
}

/** Tells the model of a reset, or undefined when it lost nothing. */
export const scratchResetNote = ({ reason, keys }: ScratchReset): string | undefined => {
  if (keys === 0) return undefined
  // Nothing went: its parent still has it, or had when it ended.
  if (reason === "forked") return "scratch starts empty. What scripts kept before your task isn't shared with you."
  const lost =
    keys === null ? "Anything kept before is gone" : `${keys} kept ${keys === 1 ? "key is" : "keys are"} gone`
  return `scratch was cleared because ${RESETS[reason]}. ${lost}.`
}

const DISCARDED: Record<ScratchDiscardReason, string> = {
  failed: "because it failed",
  cleared: "because it was cleared meanwhile",
  superseded: "because another script changed it meanwhile",
  expired: "because later scripts ended before they were saved",
  memory: "because the server has no memory left for it; keep less",
  foreign: "because it isn't the scratch this script used"
}

/** Of a script that was ended while it ran, no known change doesn't mean that there was none. */
const notKept = (whose: "This" | "An earlier", { changes }: ScratchReport, why: string) =>
  changes.length > 0
    ? `${whose} script's changes to scratch weren't kept, ${why}.`
    : `If ${whose === "This" ? "this" : "an earlier"} script changed scratch, that wasn't kept, ${why}.`

/**
 * What the model must know beside the script's result. Undefined when nothing went missing. A
 * `pending` report's note says nothing of its changes: they aren't kept yet.
 */
export const scratchNote = (
  report: ScratchReport,
  options: {
    /** A script before this one whose own result couldn't say that its changes were dropped. */
    readonly earlier?: ScratchReport | undefined
    /** Whether a missing key may be named; the others are only counted. */
    readonly nameable?: (key: string) => boolean
  } = {}
): string | undefined => {
  const { earlier, nameable = () => true } = options
  // One the script then set isn't news. A cut list may leave that out, so the wording is of the past.
  const now = new Set(report.outcome === "discarded" ? [] : report.changes.map(({ key }) => key))
  const missing = report.missing.filter((key) => !now.has(key))
  const lines = [
    report.reset &&
      (scratchResetNote(report.reset) ??
        // Nothing kept was lost, but a script's changes were.
        ([report, earlier].some((each) => each?.discarded === "cleared")
          ? `scratch was cleared because ${RESETS[report.reset.reason]}.`
          : undefined)),
    earlier?.discarded &&
      notKept(
        "An earlier",
        earlier,
        // It may have failed, been cut off or finished with its result lost: this is what holds for all.
        earlier.discarded === "failed" ? "because it wasn't confirmed to have completed" : DISCARDED[earlier.discarded]
      ),
    missing.length > 0 ? `Not in scratch when this script asked: ${named(missing, nameable)}.` : undefined,
    report.discarded && notKept("This", report, DISCARDED[report.discarded])
  ].filter((line) => line !== undefined)
  return lines.length > 0 ? lines.join("\n") : undefined
}
