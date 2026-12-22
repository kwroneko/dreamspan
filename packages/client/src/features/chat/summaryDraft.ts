// The text of a summary being edited (ARCHITECTURE §3.10, §16): typed into a server draft
// that keeps its undo history, and saved as a revision only when the user says so. The
// rules are the other fields': the draft a save names is the one this tab last saw
// (id, row version, session), it changes only together with the text shown or when the
// server answered a save with exactly the text sent, and a save never waits on another.
//
// As in the library's fields, text typed is copied into this browser (`editor/backup.ts`)
// until the server has it: a save that fails, a closed tab or panel, or a reload leaves the
// copy, which opening the edit again replays, with the base it was typed on.
import { type Draft, DraftHistoryPolicy, observeDeletion, summaryDraftField } from "@dreamspan/shared/drafts.ts"
import type { LcmSummary } from "@dreamspan/shared/lcm.ts"
import { stageParam } from "@dreamspan/shared/stageLcm.ts"
import type { Effect } from "effect"
import type { AppError } from "../../errors.ts"
import type { AppClient } from "../../rpc.ts"
import { copiesOf } from "../editor/backup.ts"
import { type DraftBase, draftBaseOf, notSavedError, ProtectedDraftCore } from "../editor/protectedDraftCore.ts"
import { useEffect, useState } from "react"
import type { ChatSession, Outcome } from "./session.ts"

/** What a draft needs of its chat: the server, and the branch it's read on. A chat's session is one. */
export interface SummaryDraftHost {
  readonly call: <A, E>(rpc: (client: AppClient["Service"]) => Effect.Effect<A, E>) => Promise<Outcome<A>>
  readonly snapshot: () => {
    readonly forkId: ReturnType<ChatSession["snapshot"]>["forkId"]
    /** Whose summaries it shows: "" or absent the Writer's, else a persistent agent's. */
    readonly lcmShown?: string
    readonly cast?: { readonly workflowBinding?: { readonly ref: string } } | null
  }
}
/** The branch and the agent a draft is of: an agent's edit of a shared summary is its own. */
export const draftTarget = (host: SummaryDraftHost) => {
  const { forkId, lcmShown, cast } = host.snapshot()
  const workflow = cast?.workflowBinding?.ref
  return { forkId, ...stageParam(lcmShown), ...(lcmShown && workflow ? { workflow } : {}) }
}
const targetKey = ({ forkId, stageId, workflow }: ReturnType<typeof draftTarget>) =>
  summaryDraftField(forkId, stageId, workflow)
/** What a draft needs of its summary. */
export type SummaryDraftSubject = Pick<LcmSummary, "id" | "revisionId" | "content" | "rowVersion">

/** How long typing pauses before the text is saved. */
const SAVE_DELAY_MS = 600

export interface SummaryDraftView {
  readonly loading: boolean
  /** What the box shows. */
  readonly text: string
  /** The text differs from the revision being edited. */
  readonly changed: boolean
  /** Typed text not on the server yet. */
  readonly unsaved: boolean
  /** How many copies kept in this browser opening the edit sent to the server. */
  readonly restored: number
  readonly error: AppError | null
  /** Another tab's text this tab's save went over: kept one step back in the history. */
  readonly displaced: string | null
  /** The draft started from an older revision than the one now selected. */
  readonly outdated: boolean
  /** How many earlier texts committing or discarding sent to the recovered texts. */
  readonly recovered: number
}

interface SummaryBaseExtra {
  /** The revision the text started from; null: the one being edited now. */
  readonly revisionId: LcmSummary["revisionId"] | null
}

const baseOf = (draft: Draft | null): DraftBase & SummaryBaseExtra => ({
  ...draftBaseOf(draft),
  // A resting draft (saved, or cancelled) is typed on afresh from the revision shown.
  revisionId: draft?.status === "active" && draft.baseRevision ? (draft.baseRevision as LcmSummary["revisionId"]) : null
})

export class SummaryDraft {
  private readonly core: ProtectedDraftCore<SummaryDraftView, SummaryBaseExtra>
  private summary: SummaryDraftSubject
  private disposed = false
  private readonly session: SummaryDraftHost
  private readonly target: ReturnType<typeof draftTarget>
  private readonly backupId: string
  private readonly userId: string

  readonly subscribe: (listener: () => void) => () => void
  readonly snapshot: () => SummaryDraftView

  constructor(session: SummaryDraftHost, userId: string, summary: SummaryDraftSubject) {
    this.target = draftTarget(session)
    this.backupId = `${summary.id}:${targetKey(this.target)}`
    this.session = session
    this.userId = userId
    this.summary = summary
    this.core = new ProtectedDraftCore<SummaryDraftView, SummaryBaseExtra>(
      {
        loading: true,
        text: "",
        changed: false,
        unsaved: false,
        restored: 0,
        error: null,
        displaced: null,
        outdated: false,
        recovered: 0
      },
      null,
      baseOf(null)
    )
    this.subscribe = this.core.subscribe
    this.snapshot = this.core.snapshot
  }

  /** Revision named by the text shown, including a recovered or stale draft. */
  get comparisonRevisionId() {
    return this.core.base.revisionId ?? this.summary.revisionId
  }

  get saved() {
    return this.summary
  }

  /** The text shown: what's typed, else the draft, else the revision. */
  private shown() {
    return (
      this.core.local ?? (this.core.draft?.status === "active" ? this.core.draft.content : (this.summary.content ?? ""))
    )
  }

  private refresh(extra: Partial<SummaryDraftView> = {}) {
    const text = this.shown()
    this.core.set({
      text,
      changed: text !== (this.summary.content ?? ""),
      unsaved: this.core.local !== null,
      outdated:
        (this.core.local !== null || this.core.draft?.status === "active") &&
        this.comparisonRevisionId !== this.summary.revisionId,
      ...extra
    })
  }

  /** The summary moved on (another revision selected, another tab): the box keeps what the user has. */
  update(summary: SummaryDraftSubject) {
    if (summary.rowVersion < this.summary.rowVersion) return
    this.summary = summary
    this.refresh()
  }

  async open() {
    const edits = this.core.edits
    const hadLocal = this.core.local !== null
    const result = await this.session.call((client) =>
      client("GetSummaryDraft", { ...this.target, summaryId: this.summary.id })
    )
    if (this.disposed) return
    if (result.ok) {
      this.core.draft = result.value
      if (this.core.local === null) this.core.base = baseOf(result.value)
    }
    // Text that never reached the server, oldest first: each goes on top of the draft as it
    // was typed, and a newer one from another tab stays one step back in its history.
    const copies = await copiesOf(this.userId, this.backupId)
    await this.core.serial(async () => {
      const replayed = await this.core.replayCopies({
        copies,
        kind: "summary",
        editsAtStart: edits,
        hadLocal,
        preferNewerFailure: true,
        initialError: result.ok ? null : result.error,
        baseFromDraft: baseOf,
        baseFromPayload: (p) => ({
          draftId: p.draftId,
          rowVersion: p.expectedRowVersion,
          session: p.expectedSession,
          revisionId: p.baseRevisionId
        }),
        send: (payload) => this.session.call((client) => client("SaveSummaryDraft", payload))
      })
      if (this.disposed) return
      this.refresh({
        loading: false,
        error: replayed.error,
        restored: replayed.restored,
        displaced: replayed.displaced ?? this.core.view.displaced
      })
    })
  }

  /** The save of `content` as typed on the base of the text shown. */
  private payload(content: string) {
    const base = this.core.base
    return {
      ...this.target,
      summaryId: this.summary.id,
      ...(this.core.observedDeletion === null ? {} : { observedDeletion: this.core.observedDeletion }),
      draftId: base.draftId,
      content,
      expectedRowVersion: base.rowVersion,
      expectedSession: base.session,
      baseRevisionId: base.revisionId ?? this.summary.revisionId
    }
  }

  private keep(content: string) {
    void this.core.keep(this.userId, this.backupId, "summary", { kind: "summary", payload: this.payload(content) })
  }

  setText(text: string) {
    this.core.edits++
    // The first keystroke fixes the revision, before autosave or another tab's update.
    if (this.core.base.revisionId === null) this.core.base = { ...this.core.base, revisionId: this.summary.revisionId }
    this.core.local = text
    this.keep(text)
    this.refresh()
    this.core.scheduleSave(SAVE_DELAY_MS, () => void this.save())
  }

  /** Saves what was typed now. Saves run one at a time, after a replay. */
  save(): Promise<void> {
    return this.core.saveStandard({
      isDisposed: () => this.disposed,
      baseFromDraft: baseOf,
      send: (sent) => {
        const payload = this.payload(sent)
        return this.session.call((client) => client("SaveSummaryDraft", payload))
      },
      keepLocal: (text) => this.keep(text),
      onFailure: (error) => this.refresh({ error }),
      onSettled: (value, exact) =>
        this.refresh({
          error: exact ? null : deletedElsewhere,
          recovered: this.core.view.recovered + value.recovered,
          displaced: value.displaced?.content ?? this.core.view.displaced
        })
    })
  }

  /** Everything typed, on the server. */
  flush() {
    return this.core.flush(
      () => this.save(),
      () => this.core.view.error
    )
  }

  /** A page of the edit's states, newest first; `before` pages on past a seq. */
  async history(before?: number, limit = DraftHistoryPolicy.maxEntries + 1) {
    await this.flush()
    if (this.core.local !== null) return { ok: false as const, error: this.core.view.error ?? notSaved }
    if (this.core.draft === null) {
      // The edit's draft rests between saves: its states from before them are listed too.
      const read = await this.session.call((client) =>
        client("GetSummaryDraft", { ...this.target, summaryId: this.summary.id })
      )
      if (!read.ok) return read
      this.core.draft ??= read.value
      if (this.core.draft === null) return { ok: true as const, value: [] }
    }
    return this.session.call((client) =>
      client("SummaryDraftHistory", {
        ...this.target,
        summaryId: this.summary.id,
        limit,
        ...(before === undefined ? {} : { before })
      })
    )
  }

  /** One state's whole text, for the edit history to show. */
  stateText(seq: number) {
    return this.session.call((client) =>
      client("SummaryDraftState", { ...this.target, summaryId: this.summary.id, seq })
    )
  }

  async restoreState(seq: number): Promise<boolean> {
    const picked = this.core.view.text
    await this.flush()
    return this.core.serial(async () => {
      if (this.core.local !== null || this.core.draft === null || this.core.view.text !== picked) return false
      const result = await this.session.call((client) =>
        client("RestoreSummaryDraft", {
          ...this.target,
          summaryId: this.summary.id,
          draftId: this.core.draft!.id,
          seq,
          expectedRowVersion: this.core.draft!.rowVersion
        })
      )
      if (!result.ok) {
        this.refresh({ error: result.error })
        return false
      }
      this.core.draft = result.value
      this.core.base = baseOf(result.value)
      if (this.core.local !== null) this.keep(this.core.local)
      this.refresh({ error: null })
      return true
    })
  }

  /**
   * Saves the text as a revision of the summary, selected; ends the draft. Whether the edit
   * is done: text typed while the revision was being saved stays in the box, with its copy
   * and its pending save, typed on the new revision.
   */
  async commit(): Promise<Outcome<{ readonly done: boolean }>> {
    await this.flush()
    if (this.core.local !== null) return { ok: false, error: this.core.view.error ?? notSaved }
    const draft = this.core.draft
    const content = this.shown()
    const result = await this.session.call((client) =>
      client("EditSummary", {
        ...this.target,
        summaryId: this.summary.id,
        content,
        expectedRowVersion: this.summary.rowVersion,
        commitDraft: draft?.status === "active" ? { draftId: draft.id, session: draft.session } : null
      })
    )
    if (!result.ok) {
      this.refresh({ error: result.error })
      return result
    }
    const recovered = this.core.view.recovered + result.value.recovered
    const now = this.shown()
    if (result.value.summary.rowVersion >= this.summary.rowVersion) this.summary = result.value.summary
    // The draft holding the text committed is ended; one holding text typed since isn't.
    if (this.core.draft?.content === content) this.core.draft = null
    if (now !== content) {
      if (this.core.local !== null) {
        // Typed from the text the server now has as a revision: its copy names that revision.
        this.core.base = { ...this.core.base, revisionId: result.value.summary.revisionId }
        if (this.core.pending !== null && !this.core.sending.has(this.core.pending)) this.keep(this.core.local)
      }
      this.refresh({ error: null, recovered })
      return { ok: true, value: { done: false } }
    }
    this.core.draft = null
    this.core.cancelTimer()
    this.core.local = null
    this.core.forget()
    this.core.base = baseOf(null)
    this.refresh({ error: null, recovered })
    void this.rebase()
    return { ok: true, value: { done: true } }
  }

  /**
   * After a save, the draft rests (committed) on the server, and the store stays in use while
   * another place still shows the edit (the chat's and the Summaries tab's) or it's opened again
   * at once. Text typed next names that draft as the server has it, as an edit opened afresh does:
   * named as no draft, the server keeps the committed one and the text never reaches it. Read in
   * the save queue, so a save typed meanwhile waits for it and goes on the draft read.
   */
  private rebase() {
    return this.core.serial(async () => {
      const read = await this.session.call((client) =>
        client("GetSummaryDraft", { ...this.target, summaryId: this.summary.id })
      )
      if (this.disposed || !read.ok || this.core.draft !== null) return
      this.core.draft = read.value
      // Text typed since keeps the revision it was typed on; its copy now names the draft.
      this.core.base = {
        ...baseOf(read.value),
        revisionId: this.core.local === null ? null : this.core.base.revisionId
      }
      if (this.core.local !== null && this.core.pending !== null && !this.core.sending.has(this.core.pending)) {
        this.keep(this.core.local)
      }
    })
  }

  /**
   * Ends the edit unsaved: the draft goes back to the saved text, the text cancelled one step back in its history (owner, 2026-11-02). Text the server
   * doesn't have yet has nowhere to go: the edit stays open, with its copy.
   */
  async discard(): Promise<Outcome<unknown>> {
    await this.flush()
    if (this.core.local !== null) return { ok: false, error: this.core.view.error ?? notSaved }
    const draft = this.core.draft
    if (draft === null || draft.status !== "active") {
      this.core.forget()
      this.refresh({ error: null })
      return { ok: true, value: null }
    }
    const result = await this.session.call((client) =>
      client("DiscardSummaryDraft", {
        ...this.target,
        summaryId: this.summary.id,
        draftId: draft.id,
        expectedRowVersion: draft.rowVersion
      })
    )
    if (result.ok) {
      this.core.draft = result.value
      // Our own acknowledged Cancel precedes this later typing. Keep its comparison
      // revision and refile its copy on the acknowledged deletion before saving anew.
      if (this.core.local !== null) {
        this.core.observedDeletion = observeDeletion(result.value)
        this.keep(this.core.local)
        this.refresh({ error: typedDuringCancel, recovered: this.core.view.recovered + result.value.recovered })
        return { ok: false, error: typedDuringCancel }
      }
      this.core.base = baseOf(result.value)
      this.core.observedDeletion = null
      this.core.forget()
      this.refresh({ error: null, recovered: this.core.view.recovered + result.value.recovered })
    } else this.refresh({ error: result.error })
    return result
  }

  /** Sends a change not on the server yet on the way out; settled once that save has. */
  dispose(): Promise<void> {
    this.core.cancelTimer()
    const saved = this.save()
    this.disposed = true
    return saved
  }
}

const typedDuringCancel = notSavedError(
  "You typed more while the edit was being cancelled, so it stays open with that text."
)
const notSaved = notSavedError("A change isn't on the server yet. Wait for it to be kept, then try again.")
const deletedElsewhere = notSavedError("This text was deleted elsewhere. Find your copy in recovered texts.")

/**
 * One draft per summary and branch on the page (owner, 2026-11-23: a summary's text opened in its
 * own tab is the same draft as its edit in the panel, typing in one showing in the other): the
 * panel's edit and the tab take the same `SummaryDraft`, opened once, disposed (its typing sent)
 * once neither shows it.
 */
const shared = new Map<string, { readonly draft: SummaryDraft; users: number; opened: boolean }>()
/**
 * The save a disposed draft sends on its way out, while it's on its way: the edit opened again
 * meanwhile reads the draft after it, not the text from before (closed and opened again at once,
 * in the chat or the Summaries tab, it showed what was typed before the last change).
 */
const closing = new Map<string, Promise<void>>()
const sweep = (key: string) =>
  setTimeout(() => {
    const entry = shared.get(key)
    if (!entry || entry.users > 0) return
    shared.delete(key)
    const saved = entry.draft
      .dispose()
      .catch(() => undefined)
      .finally(() => {
        if (closing.get(key) === saved) closing.delete(key)
      })
    closing.set(key, saved)
  }, 1000)

export function useSharedSummaryDraft(host: SummaryDraftHost, userId: string, summary: SummaryDraftSubject) {
  const key = `${userId}\n${summary.id}\n${targetKey(draftTarget(host))}`
  const [draft] = useState(() => {
    const found = shared.get(key)
    if (found) return found.draft
    const made = new SummaryDraft(host, userId, summary)
    shared.set(key, { draft: made, users: 0, opened: false })
    sweep(key)
    return made
  })
  useEffect(() => {
    let entry = shared.get(key)
    if (entry?.draft !== draft) {
      // Swept before this effect ran (a render long unmounted): taken up again.
      entry = { draft, users: 0, opened: false }
      shared.set(key, entry)
    }
    const held = entry
    held.users++
    if (!held.opened) {
      held.opened = true
      const before = closing.get(key)
      void (before ? before.then(() => draft.open()) : draft.open())
    }
    return () => {
      held.users--
      if (held.users === 0) sweep(key)
    }
  }, [key, draft])
  return draft
}
