// What `scratch` holds and how much, for both sides, and the helper's working copy of it. The
// copy lives in the helper, not the guest, so reading and writing need no wait and a value takes
// up the script's own memory only once it asks for it.

/** Everything one store holds: keys and JSON text, as UTF-8. */
export const SCRATCH_BYTES = 16 * 2 ** 20
export const SCRATCH_KEYS = 1000
/** UTF-16 units in one key, so it always fits a frame's header. */
export const SCRATCH_KEY_LENGTH = 200
/** Keys named in each list of what a script did. */
export const SCRATCH_LISTED = 50
/** The largest `ScratchActivity` as JSON: three lists of keys, each character escaped in six. */
export const SCRATCH_ACTIVITY_BYTES = 3 * SCRATCH_LISTED * (6 * SCRATCH_KEY_LENGTH + 32) + 256

/** `value` is JSON as UTF-8. */
export const scratchEntryBytes = (key: string, value: Buffer) => Buffer.byteLength(key) + value.length

/** What a script did so far, as the helper reports it: keys and sizes, never values. */
export interface ScratchActivity {
  /** Kept keys it read, and keys it asked for that weren't there. */
  readonly read: ReadonlyArray<string>
  readonly missing: ReadonlyArray<string>
  /** Each changed key's new size, or null when deleted. */
  readonly changed: ReadonlyArray<readonly [key: string, bytes: number | null]>
  /** A list left some keys out. */
  readonly truncated: boolean
}

export class ScratchDraft {
  readonly #kept: ReadonlySet<string>
  readonly #entries: Map<string, Buffer>
  readonly #maxBytes: number
  #bytes = 0
  readonly #changed = new Set<string>()
  readonly #read = new Set<string>()
  readonly #missing = new Set<string>()
  #truncated = false
  #news = false

  /** Takes over `entries`. */
  constructor(entries: Map<string, Buffer>, maxBytes: number) {
    this.#entries = entries
    this.#kept = new Set(entries.keys())
    this.#maxBytes = maxBytes
    for (const [key, value] of entries) this.#bytes += scratchEntryBytes(key, value)
  }

  get(key: string): Buffer | undefined {
    const value = this.#entries.get(key)
    // The script's own changes tell nothing about what was kept.
    if (!this.#changed.has(key)) this.#note(value ? this.#read : this.#missing, key)
    return value
  }

  /** The problem, when it doesn't fit. Nothing changed then. */
  set(key: string, value: Buffer): string | undefined {
    const old = this.#entries.get(key)
    if (old === undefined && this.#entries.size >= SCRATCH_KEYS) return `scratch holds at most ${SCRATCH_KEYS} keys`
    const bytes = this.#bytes + scratchEntryBytes(key, value) - (old === undefined ? 0 : scratchEntryBytes(key, old))
    if (bytes > this.#maxBytes)
      return `scratch holds at most ${this.#maxBytes} bytes with its keys, and this would make ${bytes}; delete keys or keep less`
    this.#entries.set(key, value)
    this.#bytes = bytes
    this.#changed.add(key)
    this.#news = true
    return undefined
  }

  delete(key: string): boolean {
    const old = this.#entries.get(key)
    if (old === undefined) return false
    this.#entries.delete(key)
    this.#bytes -= scratchEntryBytes(key, old)
    // One the script added itself leaves nothing to report.
    if (this.#kept.has(key)) this.#changed.add(key)
    else this.#changed.delete(key)
    this.#news = true
    return true
  }

  keys(): Array<string> {
    return [...this.#entries.keys()].sort()
  }

  /** Every changed key with its new value, or undefined when deleted. */
  *changes(): Generator<[key: string, value: Buffer | undefined]> {
    for (const key of this.#changed) yield [key, this.#entries.get(key)]
  }

  /** Whether `activity` would say something new. */
  get news(): boolean {
    return this.#news
  }

  activity(): ScratchActivity {
    this.#news = false
    const changed: Array<[string, number | null]> = []
    for (const [key, value] of this.changes()) {
      if (changed.length === SCRATCH_LISTED) break
      changed.push([key, value ? scratchEntryBytes(key, value) : null])
    }
    const truncated = this.#truncated || this.#changed.size > SCRATCH_LISTED
    return { read: [...this.#read], missing: [...this.#missing], changed, truncated }
  }

  #note(list: Set<string>, key: string) {
    if (list.has(key)) return
    if (list.size === SCRATCH_LISTED) {
      this.#news ||= !this.#truncated
      this.#truncated = true
      return
    }
    list.add(key)
    this.#news = true
  }
}
