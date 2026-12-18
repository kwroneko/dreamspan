import type { VersionId } from "@dreamspan/shared/chat.ts"
import { MAX_METRICS_VERSIONS, type VersionMetrics } from "@dreamspan/shared/inspectorApi.ts"
import type { ChatSession } from "./session.ts"

/** One batched read per microtask for the messages that asked; again when a version's status changes. */
export class MetricsLoader {
  private static readonly MAX_LOADED = 1_000
  private readonly loaded = new Map<VersionId, { readonly key: string; readonly metrics: VersionMetrics | null }>()
  private readonly wanted = new Map<VersionId, string>()
  private readonly listeners = new Set<() => void>()
  private scheduled = false
  private disposed = false
  private readonly session: ChatSession
  private readonly unbindTrim: (() => void) | undefined
  private readonly unbindDispose: (() => void) | undefined
  constructor(session: ChatSession) {
    this.session = session
    this.unbindTrim = session.onWindowTrim?.((dropped) => this.prune(dropped))
    this.unbindDispose = session.onDispose?.(() => this.dispose())
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }
  /** Undefined until read for this key; null when the version has none. */
  peek(id: VersionId, key: string) {
    const entry = this.loaded.get(id)
    if (entry === undefined) return undefined
    // True LRU touch on read.
    this.loaded.delete(id)
    this.loaded.set(id, entry)
    return entry.key === key ? entry.metrics : undefined
  }
  want(id: VersionId, key: string) {
    if (this.disposed) return
    if (this.loaded.get(id)?.key === key || this.wanted.get(id) === key) return
    this.wanted.set(id, key)
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => void this.read())
  }
  /** Prunes off-window versions trimmed from the session window. */
  prune(ids: Iterable<VersionId>) {
    for (const id of ids) {
      this.loaded.delete(id)
      this.wanted.delete(id)
      const pending = this.rereads.get(id)
      if (pending) {
        if (pending.timer !== null) clearTimeout(pending.timer)
        this.rereads.delete(id)
      }
    }
  }
  /** Cancels pending retry timers and releases cached metrics when the session closes. */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.unbindTrim?.()
    this.unbindDispose?.()
    for (const pending of this.rereads.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer)
    }
    this.rereads.clear()
    this.wanted.clear()
    this.loaded.clear()
    this.listeners.clear()
  }
  /**
   * The version can finish a moment before its ledger row closes: a read that still found
   * the request running is read again, a few times, a second apart.
   */
  private readonly rereads = new Map<
    VersionId,
    { key: string; count: number; timer: ReturnType<typeof setTimeout> | null }
  >()
  private reread(id: VersionId, key: string) {
    if (this.disposed) return
    const before = this.rereads.get(id)
    const n = before?.key === key ? before.count : 0
    if (n >= 5) return
    if (before?.timer !== null && before?.timer !== undefined) clearTimeout(before.timer)
    const entry: { key: string; count: number; timer: ReturnType<typeof setTimeout> | null } = {
      key,
      count: n + 1,
      timer: setTimeout(() => {
        if (this.disposed) return
        entry.timer = null
        this.loaded.delete(id)
        this.want(id, key)
      }, 1000)
    }
    this.rereads.set(id, entry)
  }
  private async read() {
    this.scheduled = false
    if (this.disposed || this.wanted.size === 0) return
    const batch = [...this.wanted].slice(0, MAX_METRICS_VERSIONS)
    for (const [id] of batch) this.wanted.delete(id)
    if (this.wanted.size > 0) {
      this.scheduled = true
      queueMicrotask(() => void this.read())
    }
    const outcome = await this.session.call((client) =>
      client("GetVersionMetrics", { versionIds: batch.map(([id]) => id) })
    )
    if (this.disposed) return
    if (!outcome.ok) {
      for (const [id, key] of batch) this.reread(id, key)
      return
    }
    const found = new Map(outcome.value.map((metrics) => [metrics.versionId, metrics]))
    for (const [id, key] of batch) {
      const metrics = found.get(id) ?? null
      this.loaded.delete(id)
      this.loaded.set(id, { key, metrics })
      if (metrics?.running) this.reread(id, key)
    }
    while (this.loaded.size > MetricsLoader.MAX_LOADED) {
      this.loaded.delete(this.loaded.keys().next().value!)
    }
    for (const listener of this.listeners) listener()
  }
}
