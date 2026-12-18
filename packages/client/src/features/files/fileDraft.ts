// The text of a file being edited (spec/FILES-AND-ENVIRONMENT.md §8.2; ARCHITECTURE §3.10): typed
// into a server draft (`file`, by path) whose base is the hash of the file's bytes it was typed
// on, and written to the file only when the user saves. The rules are the other editors': a save
// names the draft this tab last saw (id, row version, session); the base changes only with the
// text shown, or when the server answers a save with exactly the text sent; text not on the server
// yet is copied into this browser (`editor/backup.ts`) and replayed when the file opens again.
//
// Saving to the file names the hash the text was typed on; when the file changed since (a command,
// the assistant, another tab), nothing is written and the edit shows the conflict instead.
import type { Draft } from "@dreamspan/shared/drafts.ts"
import type { FileDraftSave } from "@dreamspan/shared/filesApi.ts"
import { encodeText, type TextFile } from "@dreamspan/shared/files.ts"
import type { Effect } from "effect"
import type { ActionResult } from "../../actions.tsx"
import type { AppError } from "../../errors.ts"
import type { AppClient } from "../../rpc.ts"
import { copiesOf } from "../editor/backup.ts"
import { type DraftBase, draftBaseOf, notSavedError, ProtectedDraftCore } from "../editor/protectedDraftCore.ts"
import { FileChanged, type FilesSource } from "./source.ts"

/** How long typing pauses before the text is saved as a draft. */
const SAVE_DELAY_MS = 600

export type Run = <A, E>(call: (client: AppClient["Service"]) => Effect.Effect<A, E>) => Promise<ActionResult<A>>

export interface FileDraftView {
  readonly loading: boolean
  /** What the box shows. */
  readonly text: string
  /** The text differs from the file. */
  readonly changed: boolean
  /** Typed text not kept on the server yet. */
  readonly unsaved: boolean
  /** The text was typed on content the file no longer has (changed on disk since). */
  readonly conflict: boolean
  readonly error: AppError | null
  /** Another tab's text this tab's draft save went over: kept one step back in its history. */
  readonly displaced: string | null
  /** How many earlier texts ending the edit sent to the recovered texts. */
  readonly recovered: number
}

interface FileBaseExtra {
  /** The file's hash the text was typed on; null: the file as shown now. */
  readonly sha256: string | null
}

const baseOf = (draft: Draft | null): DraftBase & FileBaseExtra => ({
  ...draftBaseOf(draft),
  sha256: draft?.status === "active" ? draft.baseRevision : null
})

/** The browser copies of a file's edit. */
const fileCopyId = (path: string) => `file:${path}`

export class FileDraft {
  private readonly core: ProtectedDraftCore<FileDraftView, FileBaseExtra>
  private disposed = false
  private readonly backupId: string
  private readonly run: Run
  private readonly source: FilesSource
  private readonly userId: string
  readonly path: string
  private file: TextFile

  readonly subscribe: (listener: () => void) => () => void
  readonly snapshot: () => FileDraftView

  constructor(run: Run, source: FilesSource, userId: string, path: string, file: TextFile) {
    this.run = run
    this.source = source
    this.userId = userId
    this.path = path
    this.file = file
    this.backupId = fileCopyId(path)
    this.core = new ProtectedDraftCore<FileDraftView, FileBaseExtra>(
      {
        loading: true,
        text: "",
        changed: false,
        unsaved: false,
        conflict: false,
        error: null,
        displaced: null,
        recovered: 0
      },
      null,
      baseOf(null)
    )
    this.subscribe = this.core.subscribe
    this.snapshot = this.core.snapshot
  }

  /** The file as last read. */
  get current() {
    return this.file
  }

  private shown() {
    return this.core.local ?? (this.core.draft?.status === "active" ? this.core.draft.content : this.file.text)
  }

  /** The hash the text shown was typed on: the edit's base, else the file as it is. */
  private typedOn() {
    return this.core.base.sha256 ?? this.file.sha256
  }

  private refresh(extra: Partial<FileDraftView> = {}) {
    const text = this.shown()
    const editing = this.core.local !== null || this.core.draft?.status === "active"
    this.core.set({
      text,
      changed: text !== this.file.text,
      unsaved: this.core.local !== null,
      // Typed on older content, and not already the same text: a conflict to resolve.
      conflict: editing && this.typedOn() !== this.file.sha256 && text !== this.file.text,
      ...extra
    })
  }

  /** The file was read again (live refresh, after a save): the box keeps what the user typed. */
  update(file: TextFile) {
    this.file = file
    this.refresh()
  }

  async open() {
    const edits = this.core.edits
    const hadLocal = this.core.local !== null
    const result = await this.run((client) => client("GetFileDraft", { path: this.path }))
    if (this.disposed) return
    if (result.ok) {
      this.core.draft = result.value
      if (this.core.local === null) this.core.base = baseOf(result.value)
    }
    const copies = await copiesOf(this.userId, this.backupId)
    await this.core.serial(async () => {
      const replayed = await this.core.replayCopies({
        copies,
        kind: "file",
        editsAtStart: edits,
        hadLocal,
        initialError: result.ok ? null : result.error,
        baseFromDraft: baseOf,
        baseFromPayload: (p) => ({
          draftId: p.draftId,
          rowVersion: p.expectedRowVersion,
          session: p.expectedSession,
          sha256: p.baseSha256
        }),
        send: (payload) => this.run((client) => client("SaveFileDraft", payload))
      })
      if (this.disposed) return
      this.refresh({
        loading: false,
        error: replayed.error,
        displaced: replayed.displaced ?? this.core.view.displaced
      })
    })
  }

  private payload(content: string): FileDraftSave {
    const base = this.core.base
    return {
      path: this.path,
      ...(this.core.observedDeletion === null ? {} : { observedDeletion: this.core.observedDeletion }),
      draftId: base.draftId,
      content,
      expectedRowVersion: base.rowVersion,
      expectedSession: base.session,
      baseSha256: this.typedOn()
    }
  }

  private keep(content: string) {
    void this.core.keep(this.userId, this.backupId, "", { kind: "file", payload: this.payload(content) })
  }

  setText(text: string) {
    this.core.edits++
    // The first keystroke fixes what it was typed on, before another tab or a command changes the file.
    if (this.core.base.sha256 === null) this.core.base = { ...this.core.base, sha256: this.file.sha256 }
    this.core.local = text
    this.keep(text)
    this.refresh()
    this.core.scheduleSave(SAVE_DELAY_MS, () => void this.saveDraft())
  }

  /** Keeps what was typed as the draft now. Saves run one at a time, after a replay. */
  saveDraft(): Promise<void> {
    return this.core.saveStandard({
      isDisposed: () => this.disposed,
      baseFromDraft: baseOf,
      send: (sent) => {
        const payload = this.payload(sent)
        return this.run((client) => client("SaveFileDraft", payload))
      },
      keepLocal: (text) => this.keep(text),
      onFailure: (error) => this.refresh({ error }),
      onSettled: (value, exact) =>
        this.refresh({
          error: exact ? null : notSavedError("This text was ended elsewhere. Find your copy in recovered texts."),
          recovered: this.core.view.recovered + value.recovered,
          displaced: value.displaced?.content ?? this.core.view.displaced
        })
    })
  }

  /** Everything typed, on the server as the draft. */
  flush() {
    return this.core.flush(
      () => this.saveDraft(),
      () => this.core.view.error
    )
  }

  /** Ends the draft once its text is the file's (saved, or the same text). */
  private async end(outcome: "committed" | "discarded") {
    const draft = this.core.draft
    if (draft === null || draft.status !== "active") return true
    const result = await this.run((client) =>
      client("EndFileDraft", { path: this.path, draftId: draft.id, expectedRowVersion: draft.rowVersion, outcome })
    )
    if (!result.ok) {
      this.refresh({ error: result.error })
      return false
    }
    this.core.draft = result.value
    this.core.set({ recovered: this.core.view.recovered + result.value.recovered })
    return true
  }

  /**
   * Writes the text to the file, if the file is still what it was typed on. Returns what it held
   * before (for Undo), `changed` when the file changed since (the edit stays, as a conflict), or
   * null when it failed (the error shows).
   */
  async save(): Promise<{ readonly before: TextFile; readonly after: TextFile } | "changed" | null> {
    await this.flush()
    if (this.core.local !== null) return null
    const before = this.file
    const content = this.shown()
    const base = this.typedOn()
    let outcome
    try {
      outcome = await this.source.saveText(this.path, content, base, this.file)
    } catch (error) {
      if (error instanceof FileChanged) {
        this.refresh({ conflict: true, error: null })
        return "changed"
      }
      this.refresh({ error: notSavedError(error instanceof Error ? error.message : String(error)) })
      return null
    }
    const size = encodeText(content, this.file.lineEnding, this.file.bom).byteLength
    this.file = { ...this.file, text: content, sha256: outcome.sha256 ?? base, size, mtimeMs: Date.now() }
    if (this.core.local === null) {
      // The draft's text is the file's now: its session ends as committed.
      if (this.core.draft?.status === "active" && this.core.draft.content === content) await this.end("committed")
      this.core.base = baseOf(this.core.draft?.status === "active" ? this.core.draft : null)
      this.core.forget()
    }
    this.refresh({ error: null })
    return { before, after: this.file }
  }

  /**
   * Throws the edit away: the text goes one step back to the recovered texts, and the box shows
   * the file (`latest`, when it was read again for Load the latest).
   */
  async discard(latest?: TextFile): Promise<boolean> {
    await this.flush()
    if (this.core.local !== null) return false
    if (!(await this.end("discarded"))) return false
    if (latest) this.file = latest
    this.core.base = baseOf(null)
    this.core.observedDeletion = null
    this.core.forget()
    this.refresh({ error: null, conflict: false })
    return true
  }

  /** Uploads the text shown now and commits that edit if it is still current. */
  async saveCopy<A>(upload: (text: string) => Promise<A>): Promise<A> {
    const edits = this.core.edits
    const text = this.shown()
    const uploaded = await upload(text)
    if (this.core.edits !== edits) return uploaded
    await this.flush()
    await this.core.serial(async () => {
      if (this.core.edits !== edits || this.core.local !== null || this.shown() !== text) return
      if (!(await this.end("committed"))) return
      this.core.observedDeletion = null
      if (this.core.local !== null) {
        // Text typed while the end was on its way starts a new session on the same file hash.
        this.core.base = { ...baseOf(this.core.draft), sha256: this.typedOn() }
        this.keep(this.core.local)
      } else {
        this.core.base = baseOf(this.core.draft)
        this.core.forget()
      }
      this.refresh({ error: null })
    })
    return uploaded
  }

  dispose() {
    this.core.cancelTimer()
    void this.saveDraft()
    this.disposed = true
  }
}
