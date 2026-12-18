// The text of a message editor (DESIGN §6.2): an edit of a version, or a version of a
// message the user is writing. Typed into a server draft like a summary's (summaryDraft.ts),
// keyed by the version edited or the slot written to, so it outlives the row (the message
// list unmounts rows scrolled away) and a reload, which opens the editor again with it.
// Saving names the draft, which the server commits with the version only if it holds
// exactly the text and images saved; cancelling an edit puts the saved text back as a state of its history, which outlives saves.
//
// As for summaries, text typed is copied into this browser (`editor/backup.ts`) until the
// server has it: a save that fails, a closed tab or a reload leaves the copy, filed under
// the chat, which opening the chat again replays, with the draft it was typed on.
import type { ChatId, ForkId, MessageImages, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import { EDIT_THINKING_FIELD, type MessageDraftSave, type MessageDraftTarget } from "@dreamspan/shared/chatApi.ts"
import { type Draft, DraftHistoryPolicy, observeDeletion } from "@dreamspan/shared/drafts.ts"
import type { AppError } from "../../errors.ts"
import { type Copy, dropCopy, type ReplayConflict } from "../editor/backup.ts"
import { draftBaseOf, notSavedError, ProtectedDraftCore } from "../editor/protectedDraftCore.ts"
import type { ChatSession, Outcome } from "./session.ts"
import { appended } from "./composition.ts"

/** How long typing pauses before the text is saved. */
const SAVE_DELAY_MS = 400

export type MessageEditorKey =
  `edit:${string}` | `think:${string}` | `write:${string}` | `queue:${string}` | `insert:${string}`

export const editorKey = (target: MessageDraftTarget): MessageEditorKey =>
  target._tag === "Edit"
    ? `edit:${target.versionId}${target.field ? `:${target.field}` : ""}`
    : target._tag === "EditThinking"
      ? `think:${target.versionId}`
      : target._tag === "Write"
        ? `write:${target.slotId}`
        : target._tag === "Queue"
          ? `queue:${target.queuedId}`
          : `insert:${target.forkId}:${target.anchor ?? ""}`

/** What this browser's copies (backup.ts) file a chat's message editors under. */
export const messageCopies = (chatId: string) => `messages:${chatId}`

/** Which message editor a server draft is the text of, if it's one's. */
export const targetOf = (draft: Draft): MessageDraftTarget | null =>
  draft.key.targetKind === "version_edit"
    ? draft.key.field === EDIT_THINKING_FIELD
      ? { _tag: "EditThinking", versionId: draft.key.targetId as VersionId }
      : {
          _tag: "Edit",
          versionId: draft.key.targetId as VersionId,
          ...(draft.key.field ? { field: draft.key.field } : {})
        }
    : draft.key.targetKind === "scratchpad"
      ? { _tag: "Write", slotId: draft.key.targetId as SlotId }
      : draft.key.targetKind === "queue_edit"
        ? {
            _tag: "Queue",
            chatId: draft.key.targetId as ChatId,
            queuedId: draft.key.field,
            rowVersion: Number(draft.baseRevision ?? 0)
          }
        : draft.key.targetKind === "insert"
          ? {
              _tag: "Insert",
              chatId: draft.key.targetId as ChatId,
              forkId: draft.key.field.split(":")[0] as ForkId,
              anchor: (draft.key.field.split(":")[1] || null) as SlotId | null
            }
          : null

export interface MessageDraftView {
  /** What the box shows. */
  readonly text: string
  /** A fresh editor loads its causal base before taking keystrokes. */
  readonly loading: boolean
  /** Typed text not on the server yet. */
  readonly unsaved: boolean
  readonly error: AppError | null
  /** A replay of this browser's text went over text saved elsewhere: kept until acknowledged or switched. */
  readonly conflict: ReplayConflict | null
  /**
   * The images the saved version will have, once the editor changed them; absent: its
   * source's. Saved with the text in the server draft and browser recovery copy.
   */
  readonly images?: MessageImages | undefined
  readonly imagesBusy?: boolean
  readonly committing?: boolean
  /** Text just added to the end (`append`): the box marks it briefly and scrolls to it. */
  readonly added?: { readonly at: number; readonly length: number } | undefined
}

/** The text a commit took, from `ready()`. */
export interface Submission {
  readonly text: string
  readonly images?: MessageImages | undefined
  readonly draft: { readonly draftId: string; readonly session: number } | null
}

export class MessageDraft {
  readonly target: MessageDraftTarget
  private readonly core: ProtectedDraftCore<MessageDraftView>
  private readonly initialText: string
  private opened: boolean
  private opening: Promise<void> | null = null
  private imageUploads: Promise<void> = Promise.resolve()
  private uploads = 0
  /** When the copy shown was typed, while its replay hasn't reached the server. */
  private replayedAt: number | null = null
  private readonly session: ChatSession
  private readonly userId: string

  readonly subscribe: (listener: () => void) => () => void
  readonly snapshot: () => MessageDraftView

  constructor(session: ChatSession, userId: string, target: MessageDraftTarget, initial: string, draft: Draft | null) {
    this.session = session
    this.userId = userId
    this.target = target
    this.opened = draft !== null
    const initialView: MessageDraftView = {
      loading: draft === null,
      text: draft?.status === "active" ? draft.content : initial,
      images: draft?.status === "active" ? draft.images : undefined,
      unsaved: false,
      error: null,
      conflict: null
    }
    this.core = new ProtectedDraftCore(initialView, draft, draftBaseOf(draft))
    this.subscribe = this.core.subscribe
    this.snapshot = this.core.snapshot
    this.initialText = initialView.text
  }

  // Save buttons, keyboard shortcuts and remounted views share this draft.
  // Keep accepting later typing, but never start two writes from the same revision.
  async commitOnce(work: () => Promise<void>) {
    if (this.core.view.committing) return
    this.core.set({ committing: true })
    try {
      await work()
    } finally {
      this.core.set({ committing: false })
    }
  }

  /** Opening a fresh field establishes its base before the UI permits its first key. */
  open(): Promise<void> {
    if (this.opened) return Promise.resolve()
    if (this.opening !== null) return this.opening
    this.opening = this.core
      .serial(async () => {
        if (this.opened) return
        const read = await this.session.call((client) => client("GetMessageDraft", { target: this.target }))
        if (!read.ok && read.error.tag !== "NotFound") {
          this.core.set({ error: read.error })
          return
        }
        this.opened = true
        this.core.draft = read.ok ? read.value : null
        if (this.core.local === null) {
          this.core.base = draftBaseOf(this.core.draft)
          this.core.set({
            text: this.core.draft?.status === "active" ? this.core.draft.content : this.initialText,
            images: this.core.draft?.status === "active" ? this.core.draft.images : this.core.view.images
          })
        } else if (this.core.draft?.status !== "active" && this.core.draft?.content === this.initialText) {
          // A programmatic edit begun during opening is kept too; UI input waits for this read.
          this.core.observedDeletion = observeDeletion(this.core.draft)
          void this.keep(this.core.local)
        }
        this.core.set({ loading: false, error: null })
      })
      .finally(() => {
        this.opening = null
      })
    return this.opening
  }

  /**
   * Sends this browser's copies of the editor's text that never reached the server, oldest
   * first, each onto the draft it was typed on (another tab's newer text stays one step back
   * in the draft's history, and the editor says so). One the server still doesn't take is
   * shown, and kept, on the base it was typed on.
   */
  restore(copies: ReadonlyArray<Copy>) {
    return this.core.serial(async () => {
      const edits = this.core.edits
      const hadLocal = this.core.local !== null
      // Active-only lists omit Cancel tombstones. Read the resting row before replay.
      if (this.core.draft === null) {
        const read = await this.session.call((client) => client("GetMessageDraft", { target: this.target }))
        if (read.ok) {
          this.core.draft = read.value
          this.opened = true
          if (this.core.local === null) this.core.base = draftBaseOf(read.value)
        }
      }
      let conflict = this.core.view.conflict
      const replayed = await this.core.replayCopies({
        copies,
        kind: "message",
        editsAtStart: edits,
        hadLocal,
        preferNewerFailure: true,
        baseFromDraft: draftBaseOf,
        baseFromPayload: (p) => ({
          draftId: p.draftId,
          rowVersion: p.expectedRowVersion,
          session: p.expectedSession
        }),
        beforeSend: (copy, payload, unchanged) => {
          // A safe local copy is the editor's text before its network replay finishes.
          // Keep its own causal tuple; the opening read never authorizes an old copy.
          if (unchanged) {
            this.core.local = copy.content
            this.core.pending = copy
            this.core.base = {
              draftId: payload.draftId,
              rowVersion: payload.expectedRowVersion,
              session: payload.expectedSession
            }
            this.core.observedDeletion = payload.observedDeletion ?? null
            this.replayedAt = copy.at
            this.core.set({ text: copy.content, images: payload.images, loading: false, unsaved: true })
          }
        },
        send: (payload) => this.session.call((client) => client("SaveMessageDraft", payload)),
        onReplayed: (copy, payload, value) => {
          this.share(value)
          this.opened = true
          this.acknowledgeBase(copy, payload, value)
          if (this.core.pending === copy && this.core.local === copy.content) {
            this.core.local = null
            this.core.pending = null
            this.replayedAt = null
            this.core.set({ text: value.content, images: value.images, unsaved: false })
          }
          if (value.displaced !== null) conflict = { ...value.displaced, typedAt: copy.at }
        },
        onAdoptedFailure: (copy, payload) => {
          this.core.set({ images: payload.images })
          this.replayedAt = copy.at
        }
      })
      const draft = this.core.draft
      this.core.set({
        loading: false,
        text: this.core.local ?? (draft?.status === "active" ? draft.content : this.core.view.text),
        images: this.core.local === null ? draft?.images : this.core.view.images,
        unsaved: this.core.local !== null,
        error: replayed.error,
        conflict
      })
    })
  }

  /** The save of `content` as typed on the base of the text shown. */
  private payload(content: string) {
    const base = this.core.base
    return {
      target: this.target,
      ...(this.core.observedDeletion === null ? {} : { observedDeletion: this.core.observedDeletion }),
      draftId: base.draftId,
      content,
      ...(this.core.view.images === undefined ? {} : { images: this.core.view.images }),
      expectedRowVersion: base.rowVersion,
      expectedSession: base.session
    }
  }

  /** Only an exact save can advance copies actually typed from its displayed text. */
  private acknowledgeBase(copy: Copy | null, sent: typeof MessageDraftSave.Type, draft: Draft) {
    const images = draft.images ?? []
    const exact =
      draft.status === "active" &&
      draft.content === sent.content &&
      (sent.images === undefined ||
        (images.length === sent.images.length &&
          sent.images.every(
            (image, index) => image.mediaId === images[index]?.mediaId && image.altText === images[index]?.altText
          )))
    const descended =
      copy !== null &&
      this.core.pending !== null &&
      (this.core.pending === copy || this.core.pending.ancestors.includes(copy.key)) &&
      this.core.base.draftId === sent.draftId &&
      this.core.base.rowVersion === sent.expectedRowVersion &&
      this.core.base.session === sent.expectedSession
    if (exact && descended) {
      this.core.base = draftBaseOf(draft)
      this.core.observedDeletion = null
      // keep updates the in-memory base immediately. IndexedDB orders this
      // replacement before later writes, so a busy disk needn't stall Save.
      if (this.core.pending !== copy && this.core.local !== null) void this.keep(this.core.local)
    }
    return exact
  }

  private keep(content: string) {
    return this.core.keep(this.userId, messageCopies(this.session.id), editorKey(this.target), {
      kind: "message",
      payload: this.payload(content)
    })
  }

  /** An upload belongs to this editor even while its Save/Cancel waits for it. */
  uploadImages(task: () => Promise<void>): Promise<void> {
    this.uploads++
    this.core.set({ imagesBusy: true })
    const run = this.imageUploads.then(task, task)
    this.imageUploads = run.catch(() => undefined)
    return run.finally(() => {
      this.uploads--
      this.core.set({ imagesBusy: this.uploads > 0 })
    })
  }

  /** The images the saved version will have (the editor's attachment controls). */
  setImages(images: MessageImages) {
    this.core.set({ images })
    this.setText(this.core.view.text)
  }

  setText(text: string) {
    this.core.edits++
    this.core.local = text
    void this.keep(text)
    this.core.set({ text, unsaved: true })
    this.core.scheduleSave(SAVE_DELAY_MS, () => void this.save())
  }

  /**
   * Adds text to the end, after a blank line (the composition, composition.ts): once the saved
   * text is read, so it's added to what's there. Saved as typing is.
   */
  async append(text: string) {
    await this.open()
    if (!this.opened) return
    const { next, at, length } = appended(this.core.view.text, text)
    this.setText(next)
    this.core.set({ added: { at, length } })
  }

  /**
   * The draft as another view of the same chat in this tab saved it (the workbench's two
   * frames, session.ts `shareDraft`): shown here unless text typed here isn't saved yet,
   * whose own save then meets it as any other tab's text.
   */
  adopt(draft: Draft) {
    if (this.core.local !== null || this.core.pending !== null) return
    if (this.core.draft !== null && this.core.draft.id === draft.id && this.core.draft.rowVersion >= draft.rowVersion) {
      return
    }
    this.core.draft = draft
    this.opened = true
    this.core.base = draftBaseOf(draft)
    this.core.observedDeletion = null
    this.core.set({
      loading: false,
      text: draft.status === "active" ? draft.content : this.core.view.text,
      images: draft.status === "active" ? draft.images : this.core.view.images
    })
  }

  /** The server's answer, for the chat's other views (a session without them: none to tell). */
  private share(draft: Draft) {
    this.session.shareDraft?.(this.target, draft)
  }

  /** Opened because another view of the chat opened it: it doesn't take focus here. */
  mirror = false

  /** Nothing typed here waits for the server. */
  get settled() {
    return this.core.local === null && this.core.pending === null
  }

  /** Saves what was typed now. Saves run one at a time, after a replay. */
  async save(): Promise<void> {
    this.core.cancelTimer()
    if (!this.opened) {
      await this.open()
      if (!this.opened) return
    }
    return this.core.serial(async () => {
      const sent = this.core.local
      if (sent === null) return
      // Take the text and its copy together after the read: typing during it is newer.
      const sentImages = this.core.view.images
      const payload = this.payload(sent)
      const copy = this.core.pending
      if (copy !== null) this.core.sending.add(copy)
      const result = await this.session.call((client) => client("SaveMessageDraft", payload))
      if (copy !== null) this.core.sending.delete(copy)
      if (!result.ok) {
        this.core.dropSuperseded(copy)
        return this.core.set({ error: result.error })
      }
      // The server has exactly the text sent: what's typed from it is on the draft as it is now.
      this.core.draft = result.value
      this.share(result.value)
      const exact = this.acknowledgeBase(copy, payload, result.value)
      if (this.core.local === sent && this.core.view.images === sentImages) {
        this.core.base = draftBaseOf(result.value)
        this.core.observedDeletion = null
      }
      if (copy !== null) void dropCopy(copy)
      if (this.core.local === sent && this.core.view.images === sentImages) {
        this.core.local = null
        if (this.core.pending === copy) this.core.pending = null
        if (!exact) this.core.set({ text: result.value.content, images: result.value.images })
      }
      // The first save of text replayed from this browser can go over text saved elsewhere too.
      const conflict =
        this.replayedAt !== null && result.value.displaced !== null
          ? { ...result.value.displaced, typedAt: this.replayedAt }
          : this.core.view.conflict
      this.replayedAt = null
      this.core.set({ error: exact ? null : deletedElsewhere, unsaved: this.core.local !== null, conflict })
    })
  }

  /**
   * Everything typed, on the server; then the text to commit, the text shown, and the draft
   * to commit with it if it holds exactly that text (otherwise the text is saved without
   * naming it).
   */
  async ready(): Promise<Submission> {
    await this.imageUploads
    await this.save()
    const text = this.core.view.text
    const draft = this.core.draft
    return {
      text,
      ...(this.core.view.images === undefined ? {} : { images: this.core.view.images }),
      draft:
        this.core.local === null && draft?.status === "active" && draft.content === text
          ? { draftId: draft.id, session: draft.session }
          : null
    }
  }

  /**
   * The submitted text is saved as a version: no copy of it is needed any more. Whether the
   * edit is done: text typed while the version was being saved stays in the box, with its
   * copy, its pending save and its base, and the editor stays open with it.
   */
  committed(submitted: Submission): boolean {
    if (this.core.view.text !== submitted.text || this.core.view.images !== submitted.images) return false
    this.core.cancelTimer()
    this.core.local = null
    this.core.forget()
    return true
  }

  /** A page of the edit's states, newest first; `before` pages on past a seq. */
  async history(before?: number, limit = DraftHistoryPolicy.maxEntries + 1) {
    await this.save()
    if (this.core.local !== null) return { ok: false as const, error: this.core.view.error ?? notSaved }
    if (this.core.draft === null && this.opened) return { ok: true as const, value: [] }
    if (this.core.draft === null) {
      // A reopened edit has a resting draft from its earlier saves: its states are listed too.
      const read = await this.session.call((client) => client("GetMessageDraft", { target: this.target }))
      if (!read.ok) return read.error.tag === "NotFound" ? { ok: true as const, value: [] } : read
      this.core.draft ??= read.value
      if (this.core.draft === null) return { ok: true as const, value: [] }
    }
    return this.session.call((client) =>
      client("MessageDraftHistory", { target: this.target, limit, ...(before === undefined ? {} : { before }) })
    )
  }

  async restoreState(seq: number, content?: string, images?: MessageImages): Promise<boolean> {
    const picked = this.core.view.text
    await this.save()
    return this.core.serial(async () => {
      if (this.core.local !== null || this.core.draft === null || this.core.view.text !== picked) return false
      const result = await this.session.call((client) =>
        client("RestoreMessageDraft", {
          target: this.target,
          draftId: this.core.draft!.id,
          seq,
          expectedRowVersion: this.core.draft!.rowVersion,
          ...(content === undefined ? {} : { content, ...(images === undefined ? {} : { images }) })
        })
      )
      if (!result.ok) {
        this.core.set({ error: result.error })
        return false
      }
      this.core.draft = result.value
      this.share(result.value)
      this.core.base = draftBaseOf(result.value)
      // Typing during the restore stays in the box, with its browser copy on the new base.
      if (this.core.local !== null) void this.keep(this.core.local)
      this.core.set({
        text: this.core.local ?? result.value.content,
        images: this.core.local === null ? result.value.images : this.core.view.images,
        unsaved: this.core.local !== null,
        error: null
      })
      return true
    })
  }

  async switchConflict() {
    const conflict = this.core.view.conflict
    if (
      conflict &&
      (await this.restoreState(0, conflict.content, conflict.images)) &&
      !this.core.view.unsaved &&
      this.core.view.text === conflict.content &&
      this.core.view.conflict === conflict
    )
      this.acknowledgeConflict()
  }

  acknowledgeConflict() {
    this.core.set({ conflict: null })
  }

  /**
   * Ends the edit unsaved: an edit goes back to the saved text, the text cancelled one step back in its history (owner, 2026-11-02); a written version's text goes to the bin. Text the server
   * doesn't have yet has nowhere to go: the edit stays open, with its copy.
   */
  async discard(): Promise<Outcome<unknown>> {
    await this.imageUploads
    // Nothing was typed or shown yet: closing a pending read cannot discard unseen text.
    if (this.core.view.loading && this.core.local === null) return { ok: true, value: null }
    await this.save()
    if (this.core.local !== null) return { ok: false, error: this.core.view.error ?? notSaved }
    this.core.forget()
    const draft = this.core.draft
    if (draft === null || draft.status !== "active") return { ok: true, value: null }
    const result = await this.session.call((client) =>
      client("DiscardMessageDraft", { target: this.target, draftId: draft.id, expectedRowVersion: draft.rowVersion })
    )
    if (result.ok) {
      this.core.draft = result.value
      this.share(result.value)
      // Our own acknowledged Cancel precedes this later typing. Refile it on that
      // acknowledged deletion, so recovery never confuses it with the cancelled text.
      if (this.core.local !== null) {
        this.core.observedDeletion = observeDeletion(result.value)
        void this.keep(this.core.local)
        this.core.set({ error: typedDuringCancel })
        return { ok: false, error: typedDuringCancel }
      }
      this.core.base = draftBaseOf(result.value)
    } else this.core.set({ error: result.error })
    return result
  }
}

const typedDuringCancel = notSavedError(
  "You typed more while this was being cancelled, so it stays open with that text."
)
const notSaved = notSavedError("The text isn't on the server yet. Wait for it to be kept, then try again.")
const deletedElsewhere = notSavedError("This text was deleted elsewhere. Find your copy in recovered texts.")
