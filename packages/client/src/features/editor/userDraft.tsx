import { Tooltip } from "../../ui/Tooltip.tsx"
import { mapEditingOrigin, editingOrigin, reconcileDeletedFields } from "@dreamspan/shared/draftDeletions.ts"
// Private non-secret text drafts. Explicit Save stays separate from saving the draft.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import type { UserId } from "@dreamspan/shared/domain.ts"
import {
  type EditingOrigin,
  observeDeletion,
  type ObservedDeletion,
  deletedSince,
  Draft,
  type DraftDisplacement,
  type DraftState,
  isUserDraftForm
} from "@dreamspan/shared/drafts.ts"
import type { UserDraftSave } from "@dreamspan/shared/editorApi.ts"
import { useAction } from "../../actions.tsx"
import { useSession } from "../../session.ts"
import { userNoticeReceivers } from "../noticeContributions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Popover } from "../../ui/Popover.tsx"
import { iconButtonClass } from "../../ui/Tooltip.tsx"
import { chromeButton } from "../../ui/FieldFrame.tsx"
import { copiesOf, dropCopy, keepCopy, makeCopy, pendingOf, type Copy } from "./backup.ts"
import { clearRefusedDraft, keepRefusedDraft, readRefusedDraft } from "./refusedDraft.ts"

import { readTypedBackup, keepTypedBackup, dropTypedBackup } from "./typedBackup.ts"

const openStores = new Set<UserDraftStore>()
export const registerUserDraftNotices = () =>
  userNoticeReceivers.register({
    id: "editor.user-drafts",
    receive: (notice) => {
      for (const store of openStores) {
        if (notice._tag === "UserDraftSync") store.refresh()
        else if (notice._tag === "UserDraftChanged") store.receive(notice.draft)
      }
    }
  })

type Run = ReturnType<typeof useAction>["run"]
type Base = Pick<typeof UserDraftSave.Type, "draftId" | "expectedRowVersion" | "expectedSession">
const baseOf = (draft: Draft | null): Base => ({
  draftId: draft?.id ?? null,
  expectedRowVersion: draft?.rowVersion ?? null,
  expectedSession: draft?.session ?? null
})
type Save = typeof UserDraftSave.Type
type Unanswered = {
  readonly sent: Save
  readonly content: string
  readonly seed: boolean
  readonly edit: number
  readonly copy: Copy
}
/** A failure that doesn't say whether the server wrote the save: its answer never came. */
const answerLost = (tag: string) => ["RpcClientError", "Interrupted", "Unknown", "ServerError"].includes(tag)
/**
 * Whether a save whose answer was lost was written: the draft it named holds exactly its text,
 * on a version past its base. The same text, whoever saved it, is no other version to refuse.
 */
const savedBy = (draft: Draft | null, sent: Save): draft is Draft =>
  draft !== null &&
  draft.status === "active" &&
  draft.content === sent.content &&
  (sent.draftId === null || draft.id === sent.draftId) &&
  (sent.expectedRowVersion === null || draft.rowVersion > sent.expectedRowVersion)

/**
 * Which text a page opens with when the server's draft and a copy kept in this browser differ:
 * the one written last. A reload right after typing can read the server before the last
 * keystrokes' saves reach it; the browser's copy has them. Equal times keep the server's.
 */
export const newerText = (serverAt: number | null, localAt: number | null): "server" | "local" =>
  localAt !== null && (serverAt === null || localAt > serverAt) ? "local" : "server"

export class UserDraftStore {
  private draft: Draft | null = null
  // The base of the displayed text, independent of reads/restores the user hasn't seen.
  private observedDeletion: ObservedDeletion | null = null
  private base = baseOf(null)
  private editingFrom: EditingOrigin | null = null
  private lastPersistAcknowledged = false
  /** The last save was a form's, refused as out of date (`Draft.refused`). */
  private lastPersistRefused = false
  private refusedEdit: { edit: number; content: string } | null = null
  private edits = 0
  private acknowledgedEdit = -1
  private pendingTypes = new Set<{
    initial: string
    content: string
    editingFrom: EditingOrigin | null
    edit: number
  }>()
  private copy: Copy | null = null
  /**
   * Saves sent without an answer (the connection dropped), oldest first: any of them may have
   * been written. The server's draft holding one's text is this tab's own version, never another
   * tab's: it's adopted as that save's acknowledgement, whichever read or answer shows it.
   */
  private unanswered: Array<Unanswered> = []
  private queue: Promise<unknown> = Promise.resolve()
  private listeners = new Set<() => void>()
  private state = {
    text: null as string | null,
    /** An acknowledged saved value shared by editors of this draft, when its host publishes one. */
    saved: null as string | null,
    ready: false,
    error: null as string | null,
    history: null as ReadonlyArray<DraftState> | null,
    displaced: null as DraftDisplacement | null,
    /**
     * This tab's version of a form, refused as out of date: the field shows the current one,
     * and this one is in the field's history; `restoreTabVersion` brings it back.
     */
    refused: null as DraftDisplacement | null,
    recovered: 0,
    remote: null as Draft | null,
    /** When the server's draft, as opened, was last written: its text against a newer browser copy. */
    savedAt: null as number | null
  }
  private userId: UserId
  private targetId: string
  private field: string
  private readonly isForm: boolean
  private run: Run
  constructor(userId: UserId, targetId: string, field: string, run: Run) {
    this.userId = userId
    this.targetId = targetId
    this.field = field
    this.isForm = isUserDraftForm(targetId, field)
    this.run = run
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  snapshot = () => this.state
  private update(change: Partial<typeof this.state>) {
    this.state = { ...this.state, ...change }
    this.listeners.forEach((listener) => listener())
  }
  setSaved = (saved: string) => {
    if (this.state.saved !== saved) this.update({ saved })
  }
  private address = () => ({ ownerId: this.userId, targetId: this.targetId, field: this.field })
  private refusalKey = () => `dreamspan.refusedDraft:${JSON.stringify(this.address())}`
  private payload = (content: string, seed = false, editingFrom = this.editingFrom) => ({
    ...this.address(),
    content,
    ...(seed ? { seed: true } : {}),
    ...(editingFrom === null ? {} : { editingFrom }),
    ...(this.observedDeletion === null ? {} : { observedDeletion: this.observedDeletion }),
    ...this.base
  })
  // Model settings are flushed before a reply. Once open, their server save
  // queue must not wait on browser storage. Backup transactions still start
  // in order, and only an acknowledged copy is removed. Recovery reads wait.
  private backupWrite(write: Promise<void>) {
    return this.field === "Custom settings" && this.targetId.startsWith("model:") ? Promise.resolve() : write
  }
  private remember(content: string, current: boolean, seed = false, editingFrom = this.editingFrom) {
    const previous = current ? this.copy : null
    const copy = makeCopy(
      this.userId,
      this.targetId,
      this.field,
      { kind: "userDraft", payload: this.payload(content, seed, editingFrom) },
      current ? Date.now() : (this.copy?.at ?? Date.now()) - 1,
      previous ? [previous] : []
    )
    if (current) {
      this.copy = copy
      keepTypedBackup(copy)
    }
    return { copy, kept: this.backupWrite(keepCopy(copy, previous)) }
  }
  /** The latest unanswered save of this tab's whose text `draft` holds, past its base. */
  private ownSave(draft: Draft | null) {
    for (let i = this.unanswered.length - 1; i >= 0; i--) {
      const own = this.unanswered[i]!
      if (savedBy(draft, own.sent)) return own
    }
    return null
  }
  /**
   * Takes the server's draft as the acknowledgement of this tab's own unanswered save (owner,
   * 2026-11-24: never a version to refuse the next save for, or to offer as another device's).
   * The saves before it are superseded, the ones after it weren't written.
   */
  private async adopt(draft: Draft, own: Unanswered) {
    this.unanswered = []
    const { refused: _refused, ...fields } = draft
    const accepted = await this.answered(new Draft(fields), own.content, own.seed, own.edit, own.copy)
    if (this.state.remote?.id === draft.id && this.state.remote.rowVersion <= draft.rowVersion)
      this.update({ remote: null })
    return accepted
  }
  /**
   * Settles the unanswered saves before another goes on their base, by reading the draft back:
   * the one it holds is adopted; none written, the base stays. Unreadable, they're all kept.
   */
  private async settleUnanswered(): Promise<{ own: Unanswered; accepted: boolean } | null> {
    if (this.unanswered.length === 0) return null
    const read = await this.run((client) => client("GetUserDraft", this.address()))
    if (!read.ok) return null
    const own = this.ownSave(read.value)
    this.unanswered = []
    return own === null ? null : { own, accepted: await this.adopt(read.value!, own) }
  }
  /** An edit's origin, moved onto an acknowledgement by `answered`'s replay of the pending typing. */
  private originOf(edit: number, content: string, fallback: EditingOrigin | null) {
    return [...this.pendingTypes].find((p) => p.edit === edit && p.content === content)?.editingFrom ?? fallback
  }
  private async persist(
    content: string,
    seed = false,
    editingFrom = this.editingFrom,
    edit = this.edits
  ): Promise<boolean> {
    if ((await this.settleUnanswered()) !== null) {
      // A starting snapshot is only for a field with no draft: this tab's own text is there now.
      if (seed) return true
      editingFrom = this.originOf(edit, content, editingFrom)
    }
    // A repeated Save of an acknowledged edit is not a new clear of remote typing.
    if (!seed && edit <= this.acknowledgedEdit) editingFrom = content
    this.lastPersistAcknowledged = false
    this.lastPersistRefused = false
    // Refile on our own preceding acknowledgement, never a fresh read of another tab's base.
    const { copy, kept } = this.remember(
      content,
      !seed && edit === this.edits && content === this.state.text,
      seed,
      editingFrom
    )
    await kept
    const sent = copy.save.kind === "userDraft" ? copy.save.payload : this.payload(content, seed)
    const result = await this.run((client) => client("SaveUserDraft", sent))
    if (!result.ok && answerLost(result.error.tag)) {
      // Written with its answer lost, it's acknowledged: the next save goes on the version it made.
      this.unanswered.push({ sent, content, seed, edit, copy })
      const settled = await this.settleUnanswered()
      if (settled?.own.sent === sent) return settled.accepted
      // An earlier one was written, this one not: it goes again, on that version.
      if (settled !== null) return seed || this.persist(content, seed, this.originOf(edit, content, editingFrom), edit)
    }
    if (!result.ok) {
      this.update({ error: result.error.message })
      return false
    }
    // Refused for a version that is this tab's own unanswered save: adopted, and this one goes again on it.
    const own = result.value.refused === undefined ? null : this.ownSave(result.value)
    if (own !== null) {
      await this.adopt(result.value, own)
      return seed || this.persist(content, seed, this.originOf(edit, content, editingFrom), edit)
    }
    // Text this one went over that is this tab's own unanswered save is no other edit to show.
    const displaced = result.value.displaced
    const value =
      displaced !== null && this.unanswered.some((lost) => lost.content === displaced.content)
        ? new Draft({ ...result.value, displaced: null })
        : result.value
    this.unanswered = []
    return this.answered(value, content, seed, edit, copy)
  }
  /** The server's answer to a save of `content`, or, the answer lost, the draft as the save wrote it. */
  private async answered(value: Draft, content: string, seed: boolean, edit: number, copy: Copy) {
    const result = { value }
    this.lastPersistAcknowledged = true
    this.lastPersistRefused = result.value.refused !== undefined
    if (this.lastPersistRefused && !seed) this.refusedEdit = { edit, content }
    this.draft = result.value
    // A deletion may have won while this request was in flight. Recovery acknowledges
    // the copy into the bin, not as new field text; never rebase later typing onto it unseen.
    const accepted = result.value.status === "active" && result.value.content === content
    const showing = edit === this.edits && this.state.text === content
    if (accepted || showing) {
      this.base = baseOf(result.value)
      this.editingFrom = result.value.status === "active" ? result.value.content : null
      if (accepted) {
        if (!seed) this.acknowledgedEdit = Math.max(this.acknowledgedEdit, edit)
        // Replay actual later transitions onto this exact acknowledgement. An earlier
        // response cannot erase a later clear, or carry an acknowledged clear forward.
        for (const pending of this.pendingTypes) {
          if (pending.edit < edit || (!seed && pending.edit === edit)) continue
          this.editingFrom = editingOrigin(this.editingFrom, pending.initial, pending.content, pending.editingFrom)
          pending.editingFrom = this.editingFrom
        }
      }
      this.observedDeletion = null
    }
    if (!accepted && showing) this.update({ text: result.value.status === "active" ? result.value.content : null })
    if (this.copy === copy) this.copy = null
    dropTypedBackup(copy)
    await this.backupWrite(dropCopy(copy))
    // Later typing is descended from this acknowledged text. Refile its browser copy
    // now, even if another queued operation delays its own save or the page closes.
    if (accepted && this.copy !== null && this.state.text !== null) await this.remember(this.state.text, true).kept
    // A form refused as out of date (owner, 2026-11-24): the field now shows the current version,
    // and this tab's one is offered back. Another tab's draft seen meanwhile is the one shown.
    const refused = !seed && showing && this.edits === edit ? (result.value.refused ?? null) : null
    if (refused !== null) keepRefusedDraft(this.refusalKey(), result.value, refused)
    if (
      refused !== null &&
      this.state.remote?.id === result.value.id &&
      this.state.remote.rowVersion <= result.value.rowVersion
    )
      this.update({ remote: null })
    this.update({
      ...(refused === null ? {} : { refused }),
      error:
        accepted || result.value.refused !== undefined
          ? null
          : deletedSince(result.value, copy.save.kind === "userDraft" ? copy.save.payload : null) ||
              (this.isForm &&
                reconcileDeletedFields(result.value, copy.save.kind === "userDraft" ? copy.save.payload : null, content)
                  .changed)
            ? "This text was deleted elsewhere. Find your copy in recovered texts."
            : "This text changed elsewhere. Review the updated text.",
      displaced: result.value.displaced ?? this.state.displaced,
      recovered: this.state.recovered + result.value.recovered
    })
    return accepted
  }
  open = () => {
    this.queue = this.queue.then(async () => {
      const [result, copies] = await Promise.all([
        this.run((client) => client("GetUserDraft", this.address())),
        copiesOf(this.userId, this.targetId)
      ])
      if (result.ok) {
        this.draft = result.value
        if (this.edits === 0) {
          this.base = baseOf(result.value)
          this.editingFrom = result.value?.status === "active" ? result.value.content : null
        } else if (
          result.value !== null &&
          this.base.draftId === null &&
          this.pendingTypes.size > 0 &&
          (result.value.status !== "active" || [...this.pendingTypes][0]?.initial === result.value.content)
        ) {
          // Typing began in the host's empty/saved field before its draft read finished.
          // The read confirms that starting text; this is new typing, not an offline replay.
          this.observedDeletion = observeDeletion(result.value)
          if (this.copy !== null && this.state.text !== null) await this.remember(this.state.text, true).kept
        }
      } else this.update({ error: result.error.message })
      const sync = readTypedBackup(this.userId, this.targetId)
      const allCopies = sync === null || copies.some((copy) => copy.key === sync.key) ? copies : [...copies, sync]
      for (const copy of allCopies
        .filter((c) => !this.copy?.ancestors.includes(c.key))
        .filter((c) => c.field === this.field || (this.field === "First message" && c.field === "first message"))
        .sort((a, b) => a.at - b.at)) {
        const save = pendingOf(copy)
        // A deletion is a causal barrier, even if the server now holds subsequent text.
        // Leave the asynchronous copy in Browser recovery for explicit inspection.
        if (deletedSince(this.draft, save?.kind === "userDraft" ? save.payload : null)) {
          await keepCopy(copy)
          dropTypedBackup(copy)
          continue
        }
        const safeCopy =
          this.draft === null || !this.isForm
            ? { content: copy.content, changed: false, rejected: false }
            : reconcileDeletedFields(
                this.draft,
                save?.kind === "userDraft" && (save.payload.seed !== true || this.draft.status !== "active")
                  ? save.payload
                  : null,
                copy.content
              )
        const copiedFormChanged = safeCopy.changed
        if (safeCopy.rejected) {
          await keepCopy(copy)
          dropTypedBackup(copy)
          continue
        }
        if (save?.kind === "setting" || save?.kind === "pendingChat") {
          // The pending composer keeps its own copy of each keystroke too. An existing server
          // draft takes precedence unless that copy is newer: the server can lag the last
          // keystrokes when the page reloads right after them (newerText above).
          if (
            save.kind === "pendingChat" &&
            this.draft !== null &&
            newerText(this.draft.updatedAt, copy.at) === "server"
          )
            continue
          const replay = await this.run((client) =>
            client("SaveUserDraft", {
              ...this.address(),
              content: save.payload.content,
              draftId: null,
              expectedRowVersion: null,
              expectedSession: null
            })
          )
          if (replay.ok) {
            this.draft = replay.value
            if (this.edits === 0) {
              this.base = baseOf(replay.value)
              this.editingFrom = replay.value.status === "active" ? replay.value.content : null
              this.copy = null
              this.update({ text: replay.value.status === "active" ? replay.value.content : null })
            }
            this.update({
              displaced: replay.value.displaced ?? this.state.displaced,
              recovered: this.state.recovered + replay.value.recovered
            })
            dropTypedBackup(copy)
            await dropCopy(copy)
          } else {
            if (this.edits === 0) {
              // Legacy copies have no draft identity: their replay and any continuation
              // must keep the null base, rather than adopting the opening read unseen.
              this.base = baseOf(null)
              this.copy = copiedFormChanged ? null : copy
              this.editingFrom = safeCopy.content
              if (safeCopy.changed) this.observedDeletion = observeDeletion(this.draft)
              this.update({ text: safeCopy.content })
            }
            this.update({ error: replay.error.message })
          }
          continue
        }
        if (save?.kind !== "userDraft") continue
        if (copy.key.startsWith("legacy:") && newerText(this.draft?.updatedAt ?? null, copy.at) === "server") continue
        const replay = await this.run((client) => client("SaveUserDraft", save.payload))
        if (replay.ok) {
          this.draft = replay.value
          const refused = this.edits === 0 && save.payload.seed !== true ? replay.value.refused : undefined
          if (refused !== undefined) keepRefusedDraft(this.refusalKey(), replay.value, refused)
          if (this.edits === 0) {
            this.base = baseOf(replay.value)
            this.editingFrom = replay.value.status === "active" ? replay.value.content : null
            this.copy = null
            this.update({ text: replay.value.status === "active" ? replay.value.content : null })
          }
          this.update({
            // A form copy typed on an older version is refused: offered back, the field showing the current one.
            ...(refused === undefined ? {} : { refused }),
            displaced: replay.value.displaced ?? this.state.displaced,
            recovered: this.state.recovered + replay.value.recovered
          })
          dropTypedBackup(copy)
          await dropCopy(copy)
        } else {
          // Its answer lost, it may have been written: settled before the next save on its base.
          if (this.edits === 0 && !copiedFormChanged && answerLost(replay.error.tag))
            this.unanswered.push({
              sent: save.payload,
              content: save.payload.content,
              seed: save.payload.seed === true,
              edit: 0,
              copy
            })
          if (this.edits === 0) {
            this.observedDeletion = save.payload.observedDeletion ?? null
            this.base = {
              draftId: save.payload.draftId,
              expectedRowVersion: save.payload.expectedRowVersion,
              expectedSession: save.payload.expectedSession
            }
            this.copy = copiedFormChanged ? null : copy
            const exact =
              this.draft !== null &&
              save.payload.seed !== true &&
              save.payload.draftId === this.draft.id &&
              save.payload.expectedRowVersion === this.draft.rowVersion
            this.editingFrom = save.payload.editingFrom ?? (exact ? this.draft!.content : safeCopy.content)
            if (safeCopy.changed && this.draft !== null) {
              this.editingFrom = mapEditingOrigin(
                this.editingFrom,
                (content) => reconcileDeletedFields(this.draft!, save.payload, content).content
              )
              this.observedDeletion = observeDeletion(this.draft)
            }
            this.update({ text: safeCopy.content })
          }
          this.update({ error: replay.error.message })
        }
      }
      this.update({
        ready: true,
        savedAt: this.draft?.updatedAt ?? null,
        text: this.state.text ?? (this.draft?.status === "active" ? this.draft.content : null),
        refused:
          this.state.refused ??
          (this.edits === 0 && (this.state.text === null || this.state.text === this.draft?.content)
            ? readRefusedDraft(this.refusalKey(), this.draft)
            : null)
      })
    })
  }
  connect = () => {
    openStores.add(this)
    return () => {
      openStores.delete(this)
    }
  }
  private async applyRemote(draft: Draft | null) {
    if (draft === null) return
    if (draft.key.targetId !== this.targetId || draft.key.field !== this.field) return
    // This tab's own save whose answer was lost (a reconnect's refresh reads it): adopted, not offered.
    const own = this.ownSave(draft)
    if (own !== null) {
      const error = this.state.error
      await this.adopt(draft, own)
      // Text typed after it that never reached the server goes now, on the adopted version, unless
      // queued typing will save it. Its failed save's error stays until this one is answered.
      const text = this.state.text
      if (text !== null && text !== own.content && this.pendingTypes.size === 0) {
        this.update({ error })
        await this.persist(text)
      }
      return
    }
    if (draft.id === this.base.draftId && draft.rowVersion <= (this.base.expectedRowVersion ?? 0)) return
    if (this.state.remote?.id === draft.id && draft.rowVersion <= this.state.remote.rowVersion) return
    // A queued or refused write still belongs to the text the user actually saw.
    // Ended rows contain empty storage, not the saved setting/form. The host's
    // saved value may be stale too, so offer a reload instead of showing either.
    if (draft.status !== "active" || this.copy !== null || this.pendingTypes.size > 0) {
      this.update({ remote: draft, history: null })
      return
    }
    this.draft = draft
    this.base = baseOf(draft)
    this.editingFrom = draft.status === "active" ? draft.content : null
    this.update({ text: draft.status === "active" ? draft.content : null, remote: null, history: null })
  }
  receive = (draft: Draft) => {
    this.queue = this.queue.then(() => this.applyRemote(draft))
  }
  refresh = () => {
    this.queue = this.queue.then(async () => {
      const result = await this.run((client) => client("GetUserDraft", this.address()))
      if (result.ok) await this.applyRemote(result.value)
      else this.update({ error: result.error.message })
    })
  }
  resolveRemote = (load: boolean) => {
    const operation = this.queue.then(async () => {
      const remote = this.state.remote
      if (!remote) return false
      const edits = this.edits
      // Keeping text is an explicit choice after observing the remote deletion. The
      // observation never replaces the original text base. Loading may acknowledge
      // local text into recovered texts instead of reopening a deleted field.
      if (!load) this.observedDeletion = observeDeletion(remote)
      // A form on its old version would be refused: keeping it is choosing it over the remote one.
      if (!load && this.isForm && remote.status === "active" && this.state.text !== null) {
        this.base = baseOf(remote)
        this.editingFrom = remote.content
      }
      if (this.state.text !== null && !(await this.persist(this.state.text)) && !this.lastPersistAcknowledged)
        return false
      if (this.edits !== edits) return false
      if (load) {
        if (remote.status !== "active") {
          // Reloading alone would reopen the local text just persisted. Discard that
          // exact version into recovered texts first; never pass empty storage to a
          // JSON form or use its stale saved-value prop as a new active draft.
          if (this.state.text === null) {
            this.draft = remote
            this.base = baseOf(remote)
          }
          if (this.draft?.status === "active") {
            const ended = await this.run((client) =>
              client("EndUserDraft", {
                ...this.address(),
                draftId: this.draft!.id,
                expectedRowVersion: this.draft!.rowVersion,
                outcome: "discarded"
              })
            )
            if (!ended.ok) {
              this.update({ error: ended.error.message })
              return false
            }
            this.draft = ended.value
            this.base = baseOf(ended.value)
            this.update({ recovered: this.state.recovered + ended.value.recovered })
            if (this.copy !== null && this.state.text !== null) await this.remember(this.state.text, true).kept
          }
          if (this.edits !== edits) return false
          this.update({ text: null, remote: null })
          return true
        }
        this.update({ text: remote.content })
        // This is an explicit choice of the observed remote version. Saving on that base
        // keeps the local text as a displaced history step, even for similar prose.
        this.base = baseOf(remote)
        this.editingFrom = remote.content
        await this.remember(remote.content, true).kept
        if (!(await this.persist(remote.content))) return false
      }
      this.update({ remote: null })
      return false
    })
    this.queue = operation
    return operation
  }
  leave = () => {
    const copy = this.copy
    if (copy?.save.kind === "userDraft")
      void fetch("/library/drafts", {
        method: "POST",
        keepalive: true,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ drafts: [], userDrafts: [copy.save.payload] })
      }).catch(() => {})
  }
  type = (content: string, saved: string) => {
    const initial = this.state.text ?? saved
    this.editingFrom = editingOrigin(this.editingFrom, initial, content)
    this.edits++
    // Editing the version shown is going on from it: a refused one stays in the field's history.
    clearRefusedDraft(this.refusalKey())
    this.update({ text: content, history: null, refused: null })
    void this.remember(content, true).kept
    const pending = { initial, content, editingFrom: this.editingFrom, edit: this.edits }
    this.pendingTypes.add(pending)
    this.queue = this.queue.then(async () => {
      try {
        if (pending.edit <= this.acknowledgedEdit) return
        // The map editor keeps its own undo stack. Its first write must already
        // contain the edit. Otherwise a reload between seed and acknowledgement
        // replays the edit against an unrecognised active form and refuses it.
        const map = this.field === "Story map" && this.targetId.startsWith("map:")
        if (!map && (this.draft === null || this.draft.status !== "active")) {
          // A starting snapshot refused (another tab's form is there now): the typed edit is
          // still sent on the old base, so it is refused too, filed to history and offered back.
          if (!(await this.persist(pending.initial, true, pending.initial, pending.edit)) && !this.lastPersistRefused)
            return
        }
        await this.persist(pending.content, false, pending.editingFrom, pending.edit)
      } finally {
        this.pendingTypes.delete(pending)
      }
    })
  }
  /** The save takes only its submitted text. Later keystrokes stay queued and backed up. */
  commit = (
    content: string,
    save: () => Promise<boolean>,
    outcome: "committed" | "discarded" = "committed",
    rebase?: (text: string) => string
  ) => {
    const edit = this.edits
    const editingFrom = this.editingFrom
    const operation = this.queue.then(async () => {
      // An autosave can replace the displayed form and base while this Save is queued.
      if (this.refusedEdit?.edit === edit && this.refusedEdit.content === content) return false
      if (!(await this.persist(content, false, editingFrom, edit))) return false
      const draft = this.draft!
      if (!(await save())) return false
      // Only this form's acknowledged Save can advance the settings version in later
      // snapshots. Keep it in the durable text too, so a reload can save the next edit.
      if (rebase) {
        for (const pending of this.pendingTypes) {
          pending.initial = rebase(pending.initial)
          pending.content = rebase(pending.content)
          if (pending.editingFrom !== null) pending.editingFrom = mapEditingOrigin(pending.editingFrom, rebase)
        }
        if (this.editingFrom !== null) this.editingFrom = mapEditingOrigin(this.editingFrom, rebase)
        if (this.state.text !== null && this.state.text !== content) {
          this.update({ text: rebase(this.state.text) })
          await this.remember(this.state.text!, true).kept
        }
      }
      const ended = await this.run((client) =>
        client("EndUserDraft", {
          ...this.address(),
          draftId: draft.id,
          expectedRowVersion: draft.rowVersion,
          outcome
        })
      )
      if (ended.ok) {
        this.draft = ended.value
        this.base = baseOf(ended.value)
        if (this.copy !== null && this.state.text !== null) await this.remember(this.state.text, true).kept
      }
      if (this.state.text === content) this.editingFrom = null
      clearRefusedDraft(this.refusalKey())
      this.update({
        text: this.state.text === content ? null : this.state.text,
        error: ended.ok ? null : ended.error.message,
        recovered: this.state.recovered + (ended.ok ? ended.value.recovered : 0),
        history: null,
        refused: null
      })
      return true
    })
    this.queue = operation
    return operation
  }
  history = () => {
    this.queue = this.queue.then(async () => {
      if (!this.draft) {
        this.update({ history: [] })
        return
      }
      const result = await this.run((client) => client("UserDraftHistory", this.address()))
      if (result.ok) this.update({ history: result.value })
      else this.update({ error: result.error.message })
    })
  }
  restore = (seq: number) => {
    const edits = this.edits
    this.queue = this.queue.then(async () => {
      if (this.copy !== null && this.state.text !== null && !(await this.persist(this.state.text))) return
      if (!this.draft) return
      const result = await this.run((client) =>
        client("RestoreUserDraft", {
          ...this.address(),
          draftId: this.draft!.id,
          expectedRowVersion: this.draft!.rowVersion,
          seq
        })
      )
      if (result.ok) {
        this.draft = result.value
        this.update({ error: null, recovered: this.state.recovered + result.value.recovered })
        if (this.edits === edits) {
          this.base = baseOf(result.value)
          this.editingFrom = result.value.content
          this.update({ text: result.value.content, history: null })
        }
      } else this.update({ error: result.error.message })
    })
  }
  undo = () => {
    const edits = this.edits
    this.queue = this.queue.then(async () => {
      if (this.copy !== null && this.state.text !== null && !(await this.persist(this.state.text))) return
      if (!this.draft) return
      const history = await this.run((client) => client("UserDraftHistory", this.address()))
      if (!history.ok) {
        this.update({ error: history.error.message })
        return
      }
      const previous = history.value[1]
      if (!previous) return
      const result = await this.run((client) =>
        client("RestoreUserDraft", {
          ...this.address(),
          draftId: this.draft!.id,
          expectedRowVersion: this.draft!.rowVersion,
          seq: previous.seq
        })
      )
      if (result.ok) {
        this.draft = result.value
        this.update({ error: null, recovered: this.state.recovered + result.value.recovered })
        if (this.edits === edits) {
          this.base = baseOf(result.value)
          this.editingFrom = result.value.content
          this.update({ text: result.value.content })
        }
      } else this.update({ error: result.error.message })
    })
  }
  acknowledge = () => this.update({ displaced: null })
  /** The server's draft once everything typed so far was answered; undefined when some is kept only in this browser. */
  settled = () => this.queue.then(() => (this.copy === null ? this.draft : undefined))
}

/**
 * One store per draft on the page (owner, 2026-11-23: a text opened in its own tab is the same
 * draft as the box it came from, typing in one showing in the other): every box of the same
 * target and field takes the same store, opened by the first, left by the last.
 */
const sharedDrafts = new Map<string, { readonly store: UserDraftStore; users: number; close?: () => void }>()

export function useUserDraft(targetId: string, field: string, initialSaved: string) {
  const { run } = useAction()
  const userId = useSession().user.id
  const key = `${userId}\n${targetId}\n${field}`
  // The transport and queued writes outlive this editor; identity changes make a new store.
  const store = useMemo(() => {
    const found = sharedDrafts.get(key)
    if (found) return found.store
    const made = new UserDraftStore(userId, targetId, field, run)
    sharedDrafts.set(key, { store: made, users: 0 })
    return made
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const state = useSyncExternalStore(store.subscribe, store.snapshot)
  useEffect(() => {
    let entry = sharedDrafts.get(key)
    if (entry?.store !== store) {
      entry = { store, users: 0 }
      sharedDrafts.set(key, entry)
    }
    const held = entry
    if (held.users++ === 0) {
      const disconnect = store.connect()
      store.open()
      window.addEventListener("pagehide", store.leave)
      held.close = () => {
        disconnect()
        window.removeEventListener("pagehide", store.leave)
        store.leave()
      }
    }
    return () => {
      if (--held.users > 0) return
      held.close?.()
      if (sharedDrafts.get(key) === held) sharedDrafts.delete(key)
    }
  }, [key, store])
  const saved = state.saved ?? initialSaved
  return {
    ...state,
    saved,
    setSaved: store.setSaved,
    text: state.text ?? saved,
    setText: (text: string) => store.type(text, saved),
    commit: (content: string, save: () => Promise<boolean>, rebase?: (text: string) => string) =>
      store.commit(content, save, "committed", rebase),
    discard: (save: () => Promise<boolean> = async () => true) => store.commit(state.text ?? saved, save, "discarded"),
    undo: store.undo,
    showHistory: store.history,
    restore: store.restore,
    acknowledge: store.acknowledge,
    settled: store.settled,
    /** Brings back this tab's refused version: it becomes the draft, the one it replaces one step back. */
    restoreTabVersion: () => {
      if (state.refused) store.type(state.refused.content, saved)
    },
    loadRemote: async () => {
      if (await store.resolveRemote(true)) window.location.reload()
    },
    keepLocal: () => store.resolveRemote(false)
  }
}

type UserDraft = ReturnType<typeof useUserDraft>

/**
 * A form's undo: one small button for its header, opening the field's server-kept history. The
 * history is read when it opens; picking a version restores it. `place` sizes it like its
 * neighbours: a composer's buttons, or the small ones in a text box's strip.
 */
export function UserDraftUndo({ draft, place }: { draft: UserDraft; place?: "composer" | "strip" }) {
  const [open, setOpen] = useState(false)
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) draft.showHistory()
      }}
      trigger={<Icon name="undo" />}
      triggerLabel="Undo / history"
      hint="Undo / history"
      triggerClassName={`${iconButtonClass()} ${place === "composer" ? "size-9!" : place === "strip" ? chromeButton : ""}`}
      title="Undo / history"
      side="bottom"
      align="end"
    >
      <Button
        hint="Reverts the latest field change."
        disabled={!draft.ready}
        onClick={() => {
          draft.undo()
          draft.showHistory()
        }}
      >
        Undo field change
      </Button>
      {draft.history === null ? (
        draft.error ? (
          <p role="alert" className="text-sm text-danger">
            {draft.error}
          </p>
        ) : (
          <p className="text-sm text-muted">Reading the history…</p>
        )
      ) : draft.history.length === 0 ? (
        <p className="text-sm text-muted">No earlier versions yet.</p>
      ) : (
        <ul aria-label="Field undo history" className="-mx-1 flex min-h-0 flex-col overflow-auto">
          {draft.history.map((entry) => (
            <li key={entry.seq}>
              <Tooltip label="Loads this earlier field text.">
                <button
                  type="button"
                  className="flex w-full flex-col items-start rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus"
                  onClick={() => {
                    draft.restore(entry.seq)
                    setOpen(false)
                  }}
                >
                  <span>
                    {entry.kind === "initial" ? "Starting text" : new Date(entry.at).toLocaleString()}{" "}
                    <span className="text-muted">· {entry.length} characters</span>
                  </span>
                  {entry.inserted && <span className="line-clamp-1 text-xs text-muted">{entry.inserted}</span>}
                </button>
              </Tooltip>
            </li>
          ))}
        </ul>
      )}
    </Popover>
  )
}

/**
 * A form's own version, refused because another tab had saved a newer one (owner, 2026-11-24):
 * the form shows that one, and this action brings this tab's back. Shown only while there is one,
 * beside the form's other draft actions (its notices, or the dialog's Save row).
 */
export function UserDraftRefused({ draft }: { draft: Pick<UserDraft, "refused" | "restoreTabVersion"> }) {
  if (!draft.refused) return null
  return (
    <Button
      variant="ghost"
      hint="Another tab saved newer changes, so they're shown here. Brings back this tab's changes instead; the newer ones stay in the undo history."
      onClick={draft.restoreTabVersion}
    >
      Use this tab's version
    </Button>
  )
}

/** What a draft needs to tell the user: a failed save, recovered text, another device's edit. */
export function UserDraftNotices({ draft }: { draft: UserDraft }) {
  if (!draft.error && draft.recovered === 0 && !draft.remote && !draft.displaced && !draft.refused) return null
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
      <UserDraftRefused draft={draft} />
      {draft.error && (
        <span role="alert" className="text-danger">
          {draft.error}
        </span>
      )}
      {draft.recovered > 0 && (
        <span>
          Earlier text from this draft is kept in{" "}
          <a className="underline" href="/bin?section=recovered">
            the bin, under Recovered text
          </a>
          .
        </span>
      )}
      {draft.remote && (
        <div role="status" className="flex w-full flex-col gap-2 text-text">
          {draft.remote.status === "active" ? (
            <>
              <span>Another device saved a different draft. Your unsaved text is still here.</span>
              <details>
                <Tooltip label="Previews the other saved edit.">
                  <summary>Preview the other device's text</summary>
                </Tooltip>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{draft.remote.content}</pre>
              </details>
            </>
          ) : (
            <span>
              Another device finished this draft. Reload to read the saved value. Your text will be kept in the bin,
              under Recovered text.
            </span>
          )}
          <div className="flex flex-wrap gap-2">
            <Button hint="Loads the latest text saved on the server." variant="ghost" onClick={draft.loadRemote}>
              {draft.remote.status === "active" ? "Load the other device's text" : "Reload saved value"}
            </Button>
            <Button hint="Keeps the text currently in this field." variant="ghost" onClick={draft.keepLocal}>
              Keep my text
            </Button>
          </div>
        </div>
      )}
      {draft.displaced && (
        <div role="status" className="flex w-full flex-col gap-2">
          <span>Another edit from {new Date(draft.displaced.at).toLocaleString()} is kept in field undo history.</span>
          <details>
            <Tooltip label="Previews the other saved edit.">
              <summary>Preview the other edit</summary>
            </Tooltip>
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{draft.displaced.content}</pre>
          </details>
          <div className="flex flex-wrap gap-2">
            <Button
              hint="Loads the other edit into this field."
              variant="ghost"
              onClick={() => {
                draft.setText(draft.displaced!.content)
                draft.acknowledge()
              }}
            >
              Use the other edit
            </Button>
            <Button hint="Keeps the edit currently in this field." variant="ghost" onClick={draft.acknowledge}>
              Keep this edit
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Draft notices, with history explicitly enabled by editors that need it. */
export function UserDraftStatus({ draft, history = false }: { draft: UserDraft; history?: boolean }) {
  if (!history) return <UserDraftNotices draft={draft} />
  return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-end">
        <UserDraftUndo draft={draft} />
      </div>
      <UserDraftNotices draft={draft} />
    </div>
  )
}
