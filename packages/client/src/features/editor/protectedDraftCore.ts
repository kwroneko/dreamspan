// Shared causal-base, browser-backup replay, and serialized save-settlement state machine
// composed by `SummaryDraft`, `FileDraft`, and `MessageDraft` (ARCHITECTURE §3.10).
import { type Draft, deletedSince, type ObservedDeletion } from "@dreamspan/shared/drafts.ts"
import type { ActionResult } from "../../actions.tsx"
import type { AppError } from "../../errors.ts"
import { type Copy, dropCopy, keepCopy, makeCopy, pendingOf } from "./backup.ts"

type PendingSave = NonNullable<ReturnType<typeof pendingOf>>
type ReplaySave = Extract<PendingSave, { readonly kind: "summary" | "file" | "message" }>
type PayloadByKind = { readonly [S in ReplaySave as S["kind"]]: S["payload"] }

/** Causal tuple naming the server draft a save or browser copy was typed on. */
export interface DraftBase {
  readonly draftId: string | null
  readonly rowVersion: number | null
  readonly session: number | null
}

export const draftBaseOf = (draft: Draft | null): DraftBase => ({
  draftId: draft?.id ?? null,
  rowVersion: draft?.rowVersion ?? null,
  session: draft?.session ?? null
})

export const notSavedError = (message: string): AppError => ({
  tag: "NotSaved",
  message,
  problems: [],
  reason: null
})

/**
 * Core state & queue for a protected server-backed text draft with browser backup copies.
 * Domain classes (`SummaryDraft`, `FileDraft`, `MessageDraft`) compose this core and supply
 * their own RPC calls, base-revision metadata, and commit/discard semantics.
 */
export class ProtectedDraftCore<TView extends object, TExtra extends object = object> {
  view: TView
  draft: Draft | null
  base: DraftBase & TExtra
  observedDeletion: ObservedDeletion | null = null
  /** Typed here and not kept on the server yet. */
  local: string | null = null
  edits = 0
  /** The browser copy of `local`. */
  pending: Copy | null = null
  /** Copies currently in flight to the server, which a newer copy must not replace. */
  readonly sending = new Set<Copy>()

  private readonly listeners = new Set<() => void>()
  private timer: ReturnType<typeof setTimeout> | null = null
  /** Replays and saves run one at a time, in order. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(initialView: TView, initialDraft: Draft | null, initialBase: DraftBase & TExtra) {
    this.view = initialView
    this.draft = initialDraft
    this.base = initialBase
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  readonly snapshot = () => this.view

  set(change: Partial<TView>) {
    this.view = { ...this.view, ...change }
    for (const listener of this.listeners) listener()
  }

  serial<A>(task: () => Promise<A>): Promise<A> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  cancelTimer() {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }

  scheduleSave(delayMs: number, task: () => void) {
    this.cancelTimer()
    this.timer = setTimeout(task, delayMs)
  }

  /** Copies `save` into this browser, replacing the last copy unless that one is being sent. */
  keep(userId: string, backupId: string, field: string, save: PendingSave): Promise<void> {
    const previous = this.pending
    const replaces = previous !== null && !this.sending.has(previous)
    const copy = makeCopy(userId, backupId, field, save, Date.now(), previous === null ? [] : [previous])
    this.pending = copy
    return keepCopy(copy, replaces ? previous : null)
  }

  /** Drops the current browser copy once its text is on the server or intentionally discarded. */
  forget() {
    if (this.pending !== null) void dropCopy(this.pending)
    this.pending = null
  }

  /** A newer copy typed from a failed in-flight copy already holds all of its text. */
  dropSuperseded(copy: Copy | null) {
    if (copy !== null && this.pending !== copy && this.pending?.ancestors.includes(copy.key)) {
      void dropCopy(copy)
    }
  }

  /**
   * Replays browser recovery copies in chronological order inside the serial queue.
   * Preserves each copy's original causal tuple and skips copies superseded by a later deletion.
   */
  async replayCopies<K extends keyof PayloadByKind>(options: {
    readonly copies: ReadonlyArray<Copy>
    readonly kind: K
    readonly editsAtStart: number
    readonly hadLocal: boolean
    readonly preferNewerFailure?: boolean
    readonly baseFromDraft: (draft: Draft | null) => DraftBase & TExtra
    readonly baseFromPayload: (payload: PayloadByKind[K]) => DraftBase & TExtra
    readonly send: (payload: PayloadByKind[K]) => Promise<ActionResult<Draft>>
    readonly beforeSend?: (copy: Copy, payload: PayloadByKind[K], unchanged: boolean) => void
    readonly onReplayed?: (copy: Copy, payload: PayloadByKind[K], value: Draft) => void
    readonly onAdoptedFailure?: (copy: Copy, payload: PayloadByKind[K]) => void
    readonly initialError?: AppError | null
  }): Promise<{ readonly error: AppError | null; readonly restored: number; readonly displaced: string | null }> {
    let error: AppError | null = options.initialError ?? null
    let restored = 0
    let displaced: string | null = null
    for (const copy of [...options.copies].sort((a, b) => a.at - b.at)) {
      const save = pendingOf(copy)
      if (save?.kind !== options.kind) continue
      const payload = save.payload as PayloadByKind[K]
      if (deletedSince(this.draft, payload)) continue
      const unchangedBefore = this.edits === options.editsAtStart && !options.hadLocal
      options.beforeSend?.(copy, payload, unchangedBefore)
      this.sending.add(copy)
      const replayed = await options.send(payload)
      this.sending.delete(copy)
      restored++
      if (replayed.ok) {
        this.draft = replayed.value
        options.onReplayed?.(copy, payload, replayed.value)
        if (this.local === null) {
          this.base = options.baseFromDraft(replayed.value)
          this.observedDeletion = null
        }
        displaced = replayed.value.displaced?.content ?? displaced
        void dropCopy(copy)
      } else {
        // Still not on the server: the box shows it, on the base it was typed on, and the
        // copy stays until the server has it. Re-check `this.edits` after await so edits
        // typed while replay was in flight are never rolled back.
        const unchanged = this.edits === options.editsAtStart && !options.hadLocal
        if (options.preferNewerFailure && unchanged && this.pending !== null && this.pending.at < copy.at) {
          this.pending = null
        }
        if (this.pending === null && unchanged) {
          this.local = copy.content
          this.pending = copy
          this.observedDeletion = payload.observedDeletion ?? null
          this.base = options.baseFromPayload(payload)
          options.onAdoptedFailure?.(copy, payload)
        }
        error = replayed.error
      }
    }
    return { error, restored, displaced }
  }

  /**
   * Standard serialized draft save settlement for `SummaryDraft` and `FileDraft`.
   * Sends `this.local`, drops superseded or acknowledged browser copies, advances causal base
   * only when the server accepted the exact text or nothing newer was typed, and re-files
   * any typing that happened while the save was in flight.
   */
  saveStandard(options: {
    readonly isDisposed: () => boolean
    readonly baseFromDraft: (draft: Draft | null) => DraftBase & TExtra
    readonly send: (content: string) => Promise<ActionResult<Draft>>
    readonly keepLocal: (content: string) => void
    readonly onFailure: (error: AppError) => void
    readonly onSettled: (value: Draft, exact: boolean) => void
  }): Promise<void> {
    this.cancelTimer()
    return this.serial(async () => {
      const sent = this.local
      if (sent === null) return
      const copy = this.pending
      if (copy !== null) this.sending.add(copy)
      const result = await options.send(sent)
      if (copy !== null) this.sending.delete(copy)
      // Copies are settled even once the edit is closed: that's when they matter most.
      if (!result.ok) {
        this.dropSuperseded(copy)
        if (!options.isDisposed()) options.onFailure(result.error)
        return
      }
      this.draft = result.value
      const exact = result.value.status === "active" && result.value.content === sent
      if (exact || this.local === sent) {
        this.base = options.baseFromDraft(result.value)
        this.observedDeletion = null
      }
      if (copy !== null) void dropCopy(copy)
      if (this.local === sent) {
        this.local = null
        if (this.pending === copy) this.pending = null
      } else if (exact && this.local !== null && this.pending !== null && !this.sending.has(this.pending)) {
        // More typed since: its copy now names the draft as the server has it.
        options.keepLocal(this.local)
      }
      if (options.isDisposed()) return
      options.onSettled(result.value, exact)
    })
  }

  /** Drains pending saves until `local` is empty or an error stops saving. */
  async flush(save: () => Promise<void>, getError: () => AppError | null) {
    await save()
    while (this.local !== null && getError() === null) await save()
  }
}
