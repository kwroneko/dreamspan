import { Effect } from "effect"
import { checkCardNames } from "./checkCardNames.ts"
import { cardNames } from "@dreamspan/shared/cardNames.ts"
// One ref being edited (ARCHITECTURE.md §14): its saved document, and a draft per field the
// user changed, saved to the server as they type. Components subscribe to one field each,
// so typing in a 50 KB description re-renders that field only.
//
// The rules that keep it lossless are ARCHITECTURE §3.10's invariants, as in the composer
// (features/chat/composerDraft.ts): a field's base (its draft's id, row version and session)
// changes only together with its text, or when the server answers with exactly the text
// this tab sent; every save names that draft; a copy in this browser goes only once the
// server acknowledged it, or a newer copy of the field typed from it replaces it.
import {
  applyDrafts,
  canonicalJson,
  type FieldPath,
  getAt,
  HELD_FIELD,
  isHeldField,
  parseField,
  textField,
  valueField
} from "@dreamspan/shared/editing.ts"
import type { PresetLorebook, PresetPrompt, PromptOrderEntry } from "@dreamspan/shared/docs/preset.ts"
import { presetOrder } from "@dreamspan/shared/presetOrder.ts"
import {
  arrange,
  type HeldChanges,
  heldText,
  NO_HELD,
  parseHeld,
  splitOrder,
  withHeld
} from "@dreamspan/shared/presetHeld.ts"
import { stateChanges, trackClosingFlush, trackOpenEditor } from "./openEditors.ts"
import { onEntriesChanged } from "../../libraryChanges.ts"
import { type Draft, deletedSince, entityDraftTarget } from "@dreamspan/shared/drafts.ts"
import type { ChatNotePosition, EditorSnapshot } from "@dreamspan/shared/editorApi.ts"
import type { Doc, RefId, RevisionId } from "@dreamspan/shared/library.ts"
import { useEffect, useMemo, useSyncExternalStore } from "react"
import type { AppError } from "../../errors.ts"
import { browserEnv, type Copy, copiesOf, dropCopy, keepCopy, makeCopy, type PageEnv, pendingOf } from "./backup.ts"
import type { ReplayConflict } from "./backup.ts"
import type { Caller } from "./caller.ts"
import { changedFields, type FieldChange } from "./fields.ts"

/** How long typing pauses before the text is saved. */
const SAVE_DELAY_MS = 600

/** Retain equal snapshot nodes so unrelated field subscribers do not all render again.
 * Descriptors and key order come from the new snapshot; non-document objects stay untouched. */
const shareSnapshot = (previous: unknown, next: unknown): unknown => {
  if (Object.is(previous, next)) return previous
  if (previous === null || next === null || typeof previous !== "object" || typeof next !== "object") return next
  const array = Array.isArray(next)
  const prototype = Object.getPrototypeOf(next)
  if (
    Array.isArray(previous) !== array ||
    Object.getPrototypeOf(previous) !== prototype ||
    (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
  )
    return next
  if (array) {
    const prevArr = previous as ReadonlyArray<unknown>
    const nextArr = next as ReadonlyArray<unknown>
    const len = nextArr.length
    let equal = prevArr.length === len
    let out: Array<unknown> | null = null
    for (let i = 0; i < len; i++) {
      const nv = nextArr[i]
      if (i < prevArr.length && Object.is(prevArr[i], nv)) {
        if (out !== null) out[i] = nv
        continue
      }
      const shared = i < prevArr.length ? shareSnapshot(prevArr[i], nv) : nv
      if (equal && (i >= prevArr.length || !Object.is(shared, prevArr[i]))) equal = false
      if (!Object.is(shared, nv)) {
        out ??= nextArr.slice()
        out[i] = shared
      } else if (out !== null) {
        out[i] = shared
      }
    }
    if (equal) return previous
    return out ?? next
  }
  const keys = Reflect.ownKeys(next)
  const oldKeys = Reflect.ownKeys(previous)
  let equal = keys.length === oldKeys.length && keys.every((key, index) => key === oldKeys[index])
  const changes: Array<readonly [string | symbol, PropertyDescriptor]> = []
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(next, key)!
    if (!("value" in descriptor)) return next
    const old = Object.getOwnPropertyDescriptor(previous, key)
    const value = shareSnapshot(old && "value" in old ? old.value : undefined, descriptor.value)
    if (
      !old ||
      !("value" in old) ||
      old.enumerable !== descriptor.enumerable ||
      old.configurable !== descriptor.configurable ||
      old.writable !== descriptor.writable ||
      !Object.is(value, old.value)
    )
      equal = false
    if (!Object.is(value, descriptor.value)) changes.push([key, { ...descriptor, value }])
  }
  if (equal) return previous
  if (changes.length === 0) return next
  const descriptors = Object.getOwnPropertyDescriptors(next)
  for (const [key, descriptor] of changes)
    Object.defineProperty(descriptors, key, { value: descriptor, enumerable: true, configurable: true, writable: true })
  return array ? Object.defineProperties([], descriptors) : Object.create(prototype, descriptors)
}

/** A field's base and what's typed on it. */
interface FieldDraft {
  conflict: ReplayConflict | null
  replayedAt: number | null
  /** The draft's content as the server has it; null without an active draft. */
  saved: string | null
  draftId: string | null
  baseRevision: RevisionId | null
  /** This tab's copy of `local` not sent to the server yet. */
  pending: Copy | null
  /** The draft row's version, an ended draft's too: the next session starts from it. */
  rowVersion: number | null
  /** The draft's session, so the server knows which one the text was typed in. */
  session: number | null
  /** Changed here and not saved yet. */
  local: string | null
  timer: unknown
  inFlight: Promise<void> | null
}

export interface EditorState {
  readonly snapshot: EditorSnapshot | null
  readonly loadError: AppError | null
  readonly saveError: AppError | null
  /** How many fields have changes. */
  readonly dirty: number
  readonly saving: boolean
  /** Changes the last open brought back from this browser's copies. */
  readonly restored: number
  /** Earlier texts this page's saves sent to the bin's recovered texts, until dismissed. */
  readonly recovered: number
  /** The fields those texts were known to come from (a revision's save doesn't say). */
  readonly recoveredFields: ReadonlyArray<string>
}

/** The most a `keepalive` request may carry, in bytes, in the browsers that cap it. */
const KEEPALIVE_LIMIT = 64 * 1024

/** Channels besides each field's own: the documents changed, or which fields are dirty. */
export const STRUCTURE = "structure"
const DRAFTS = "drafts"

/**
 * The stores some unsaved marker observes (`unsavedSource`, ui/UnsavedChanges.tsx), each with how
 * many observe it. A marker keeps its sources after their editors close, so an entry deleted,
 * moved to the bin, restored, or saved or discarded elsewhere would leave a marker standing on
 * what it knew last: on any change that could be one of those, each store with changes, or whose
 * entry is gone, reads its entry again (`recheck`). An entry that no longer opens has no changes
 * here; its drafts went with it, and come back with it if it's restored.
 */
const watched = new Map<EditorStore, number>()
let stopWatching: (() => void) | null = null
const watchStore = (store: EditorStore) => {
  watched.set(store, (watched.get(store) ?? 0) + 1)
  stopWatching ??= onEntriesChanged(() => {
    for (const each of [...watched.keys()]) each.recheck()
  })
  let done = false
  return () => {
    if (done) return
    done = true
    const count = (watched.get(store) ?? 1) - 1
    if (count > 0) watched.set(store, count)
    else watched.delete(store)
    if (watched.size === 0) {
      stopWatching?.()
      stopWatching = null
    }
  }
}

let nextEditorStoreId = 0

export class EditorStore {
  readonly instanceId = ++nextEditorStoreId
  snapshot: EditorSnapshot | null = null
  loadError: AppError | null = null
  /** The last save that failed, until one succeeds. */
  saveError: AppError | null = null
  private readonly fields = new Map<string, FieldDraft>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly versions = new Map<string, number>()
  private readonly subscribers = new Map<string, (listener: () => void) => () => void>()
  /**
   * The head with the value drafts applied, and a preset's held changes shown
   * (@dreamspan/shared/presetHeld.ts): what fields read when they have no draft of their own.
   */
  private valueDoc: Doc = {}
  /** The same without the held changes: what the next reply uses. */
  private liveDoc: Doc = {}
  private static readonly MAX_REVISION_DOCS = 4
  private readonly revisionDocs = new Map<RevisionId, Doc>()
  private readonly revisionReads = new Map<RevisionId, Promise<Doc>>()

  private cacheRevisionDoc(id: RevisionId, doc: Doc) {
    this.revisionDocs.delete(id)
    this.revisionDocs.set(id, doc)
    if (this.revisionDocs.size <= EditorStore.MAX_REVISION_DOCS) return
    const headId = this.snapshot?.ref.headRevisionId
    for (const oldest of this.revisionDocs.keys()) {
      if (this.revisionDocs.size <= EditorStore.MAX_REVISION_DOCS) break
      if (oldest === headId) continue
      this.revisionDocs.delete(oldest)
    }
  }

  private getCachedRevisionDoc(id: RevisionId): Doc | undefined {
    const doc = this.revisionDocs.get(id)
    if (doc !== undefined) {
      this.revisionDocs.delete(id)
      this.revisionDocs.set(id, doc)
    }
    return doc
  }

  readonly refId: RefId
  /** The signed-in user, whose copies in this browser (backup.ts) are the only ones read. */
  private readonly userId: string
  private readonly call: Caller
  private readonly env: PageEnv
  /** A chat's own note: the position it's edited at (its branch, and the message shown). */
  readonly chatNote: ChatNotePosition | undefined
  /** A chat's own note's branch (`EditorSnapshot.chatNote`): its drafts are that branch's. */
  private get scope() {
    return this.snapshot?.chatNote?.scope
  }
  /** Where a draft call goes: the field's ref, and a chat's own note's branch. */
  private get target() {
    const scope = this.scope
    return { refId: this.refId, ...(scope === undefined ? {} : { scope }) }
  }
  /** This browser's copies are kept per draft target, so each branch's are its own. */
  private get copyTarget() {
    return entityDraftTarget(this.refId, this.scope)
  }

  constructor(refId: RefId, userId: string, call: Caller, env: PageEnv = browserEnv, chatNote?: ChatNotePosition) {
    this.userId = userId
    this.refId = refId
    this.call = call
    this.env = env
    this.chatNote = chatNote
  }

  /** A subscription to some channels, the same function each time, as React wants. */
  subscribe = (...channels: ReadonlyArray<string>) => {
    const name = channels.join("\n")
    let subscribe = this.subscribers.get(name)
    if (subscribe === undefined) {
      let active = 0
      subscribe = (listener) => {
        if (active++ === 0) this.subscribers.set(name, subscribe!)
        for (const channel of channels) {
          let set = this.listeners.get(channel)
          if (set === undefined) {
            set = new Set()
            this.listeners.set(channel, set)
          }
          set.add(listener)
        }
        let removed = false
        return () => {
          if (removed) return
          removed = true
          for (const channel of channels) {
            const set = this.listeners.get(channel)
            if (set !== undefined) {
              set.delete(listener)
              if (set.size === 0) this.listeners.delete(channel)
            }
          }
          if (--active === 0 && this.subscribers.get(name) === subscribe) this.subscribers.delete(name)
        }
      }
      this.subscribers.set(name, subscribe)
    }
    return subscribe
  }

  private cachedState: { readonly version: number; readonly state: EditorState } | null = null

  /**
   * The entry no longer opens (deleted, in the bin, its chat or branch gone): nothing here counts
   * as unsaved, since its drafts went with it. Set and cleared by each read of the entry.
   */
  gone = false

  /** Stable source for editor and ancestor tab indicators. */
  readonly unsavedSource = {
    subscribe: (listener: () => void) => {
      const stop = this.subscribe(DRAFTS, STRUCTURE)(listener)
      const unwatch = watchStore(this)
      return () => {
        stop()
        unwatch()
      }
    },
    changed: () => !this.gone && (this.dirtyFields().length > 0 || this.held() !== null),
    /** A chat's own note's changes are its branch's: a scope showing another branch doesn't count them. */
    branch: () => (this.chatNote ? { chatId: this.chatNote.chatId, forkId: this.chatNote.forkId ?? null } : null)
  }

  private rechecking: Promise<void> | null = null
  private recheckAgain = false
  private ownWrites = 0
  private ownWriteRecheck = false
  /**
   * Something may have changed this entry elsewhere: a store with changes, or whose entry is
   * gone, reads it again, so its markers follow. One read at a time; a change during it reads once more.
   */
  recheck() {
    if (this.readOnly || this.snapshot === null) return
    if (this.ownWrites > 0) {
      this.ownWriteRecheck = true
      return
    }
    if (!this.gone && !this.unsavedSource.changed()) return
    if (this.rechecking !== null) {
      this.recheckAgain = true
      return
    }
    this.rechecking = this.refresh().finally(() => {
      this.rechecking = null
      if (this.recheckAgain) {
        this.recheckAgain = false
        this.recheck()
      }
    })
  }

  /** Runs one of this store's own write RPCs without launching a duplicate self-recheck before its refresh. */
  private async ownCall<A>(call: () => Promise<A>, shouldRefresh: (result: A) => boolean): Promise<A> {
    this.ownWrites++
    let result: A
    let refresh = false
    try {
      result = await call()
      refresh = shouldRefresh(result)
    } finally {
      this.ownWrites--
      if (this.ownWrites === 0 && !refresh && this.ownWriteRecheck) {
        this.ownWriteRecheck = false
        this.recheck()
      } else if (this.ownWrites === 0 && refresh) {
        this.ownWriteRecheck = false
      }
    }
    if (refresh) await this.refresh()
    return result
  }

  /** The page's view of the store: a new object only when it changes. */
  state = (): EditorState => {
    const version = this.version(DRAFTS)
    if (this.cachedState?.version !== version) {
      this.cachedState = {
        version,
        state: {
          snapshot: this.snapshot,
          loadError: this.loadError,
          saveError: this.saveError,
          dirty: this.gone ? 0 : this.dirtyFields().length,
          saving: this.isSaving(),
          restored: this.restored,
          recovered: this.recovered,
          recoveredFields: [...this.recoveredFields]
        }
      }
    }
    return this.cachedState.state
  }

  version = (channel: string) => this.versions.get(channel) ?? 0

  private bump(...channels: ReadonlyArray<string>) {
    for (const channel of channels) {
      this.versions.set(channel, this.version(channel) + 1)
      this.listeners.get(channel)?.forEach((listener) => listener())
    }
    this.versions.set("working", this.version("working") + 1)
    this.listeners.get("working")?.forEach((listener) => listener())
  }

  private bumpAll() {
    this.bump(STRUCTURE, DRAFTS, ...this.fields.keys())
  }

  private field(key: string) {
    let field = this.fields.get(key)
    if (field === undefined) {
      field = {
        conflict: null,
        replayedAt: null,
        saved: null,
        draftId: null,
        baseRevision: null,
        pending: null,
        rowVersion: null,
        session: null,
        local: null,
        timer: null,
        inFlight: null
      }
      this.fields.set(key, field)
    }
    return field
  }

  private current(key: string) {
    const field = this.fields.get(key)
    return field ? (field.local ?? field.saved) : null
  }

  get head(): Doc {
    return this.snapshot?.doc ?? {}
  }

  /** The chats' state changes (openEditors.ts) this store's state was read after. */
  seenChanges = 0
  private refreshGeneration = 0
  private appliedGeneration = 0

  async load() {
    const generation = ++this.refreshGeneration
    this.seenChanges = stateChanges()
    const result = await this.call((client) =>
      client("OpenEditor", { refId: this.refId, ...(this.chatNote ? { chatNote: this.chatNote } : {}) })
    )
    if (generation < this.appliedGeneration) return result
    if (result.ok) {
      this.appliedGeneration = generation
      this.apply(result.value)
    } else this.loadError = result.error
    if (result.ok || result.error.tag === "NotFound") {
      this.appliedGeneration = generation
      this.gone = !result.ok
    }
    this.bumpAll()
    // An entry that can't be opened (in the bin, say) keeps its copies here until it can.
    if (result.ok) await this.restoreCopies()
    if (result.ok && this.seenChanges < stateChanges()) void this.refresh()
    return result
  }

  /** How many changes the last open brought back from this browser's copies. */
  restored = 0
  /** Earlier texts this page's saves sent to the recovered texts. */
  recovered = 0
  private readonly recoveredFields = new Set<string>()

  private noteRecovered(count: number, key?: string) {
    if (count <= 0) return
    this.recovered += count
    if (key !== undefined) this.recoveredFields.add(key)
  }

  /** The notice about recovered texts read: it goes until a save sends more. */
  dismissRecovered() {
    this.recovered = 0
    this.recoveredFields.clear()
    this.bump(DRAFTS)
  }

  /** Replay every copy with its original base: only the writer decides a stale save. */
  private async restoreCopies() {
    for (const copy of [...(await copiesOf(this.userId, this.copyTarget))].sort((a, b) => a.at - b.at)) {
      const pending = pendingOf(copy)
      if (pending?.kind !== "editor") continue
      const payload = pending.payload
      const serverDraft = this.snapshot?.drafts.find((draft) => draft.key.field === copy.field) ?? null
      if (deletedSince(serverDraft, payload)) continue
      const replay = copy
      const field = this.field(copy.field)
      const captured = {
        pending: field.pending,
        local: field.local,
        saved: field.saved,
        draftId: field.draftId,
        rowVersion: field.rowVersion,
        session: field.session,
        baseRevision: field.baseRevision
      }
      this.sendingCopies.add(replay)
      const result = await this.call((client) => client("SaveEditorDraft", payload))
      this.sendingCopies.delete(replay)
      const unchanged =
        field.pending === captured.pending &&
        field.local === captured.local &&
        field.rowVersion === captured.rowVersion &&
        field.draftId === captured.draftId &&
        field.session === captured.session &&
        field.baseRevision === captured.baseRevision &&
        field.saved === captured.saved &&
        (captured.local === null || captured.pending?.key === copy.key)
      field.replayedAt = copy.at
      if (result.ok) {
        if (result.value.displaced !== null) field.conflict = { ...result.value.displaced, typedAt: copy.at }
        if (unchanged) this.hold(field, result.value, copy.field)
        else this.noteRecovered(result.value.recovered, copy.field)
        field.replayedAt = null
        await dropCopy(copy)
      } else {
        if (unchanged) {
          field.local = payload.content
          field.pending = replay
          field.draftId = payload.draftId ?? null
          field.rowVersion = payload.expectedRowVersion
          field.session = payload.expectedSession ?? null
          field.baseRevision = payload.baseRevisionId
        }
        this.saveError = result.error
      }
      this.restored++
    }
    this.rebuild()
    this.bumpAll()
  }

  /**
   * The server's state, keeping what was typed here and not saved yet on the base it was
   * typed on: its save goes on top of any newer text, which stays one step back.
   */
  private apply(snapshot: EditorSnapshot) {
    this.snapshot = snapshot
    this.cacheRevisionDoc(snapshot.ref.headRevisionId, snapshot.doc)
    this.loadError = null
    for (const field of this.fields.values()) {
      if (field.local !== null) continue
      field.saved = null
      field.draftId = null
      field.baseRevision = null
      field.rowVersion = null
      field.session = null
    }
    for (const draft of snapshot.drafts) {
      const field = this.field(draft.key.field)
      if (field.local === null) this.hold(field, draft)
    }
    this.rebuild()
  }

  private rebuild() {
    const kind = this.snapshot?.ref.kind ?? "card"
    const values: Array<{ readonly field: string; readonly content: string }> = []
    for (const [key, field] of this.fields) {
      if (!key.startsWith("=")) continue
      const content = field.local ?? field.saved
      if (content !== null) values.push({ field: key, content })
    }
    const prevLive = this.liveDoc
    const prevValue = this.valueDoc
    const applied = values.length === 0 ? this.head : applyDrafts(kind, this.head, values).doc
    this.liveDoc = shareSnapshot(prevLive, applied) as Doc
    const held = this.held()
    if (held === null && prevValue === prevLive) {
      this.valueDoc = this.liveDoc
    } else {
      this.valueDoc = shareSnapshot(prevValue, withHeld(this.liveDoc, held)) as Doc
    }
  }

  /** A preset's structural changes waiting for the unsaved bar's Save; null when there are none. */
  held(): HeldChanges | null {
    return this.snapshot?.ref.kind === "preset" ? parseHeld(this.current(HELD_FIELD)) : null
  }

  private setHeld(next: HeldChanges) {
    this.change(HELD_FIELD, heldText(next))
    this.rebuild()
    this.bump(STRUCTURE)
  }

  private livePrompts() {
    return (getAt(this.liveDoc, ["prompts"]) as ReadonlyArray<PresetPrompt> | undefined) ?? []
  }

  private liveOrder() {
    return presetOrder(this.livePrompts(), (getAt(this.liveDoc, ["order"]) as PromptOrderEntry[] | undefined) ?? [])
  }

  /** The working document with the held changes shown, for the unsaved bar to describe. */
  arranged(): Doc {
    return withHeld(this.working().doc, this.held())
  }

  /** The working document as the live one is, without the definitions of prompts added behind the bar. */
  beforeHeld(): Doc {
    const held = this.held()
    const working = this.working().doc
    if (held === null || held.added.length === 0) return working
    const prompts = (getAt(working, ["prompts"]) as ReadonlyArray<PresetPrompt> | undefined) ?? []
    return { ...working, prompts: prompts.filter((p) => !held.added.some((a) => a.identifier === p.identifier)) }
  }

  /**
   * Deletes a preset's prompt behind the unsaved bar: it's gone from view, and sent until Save.
   * One added behind the bar has never been sent or saved: its definition goes at once.
   */
  deletePrompt(identifier: string) {
    const held = this.held() ?? NO_HELD
    if (held.added.some((entry) => entry.identifier === identifier)) {
      this.setHeld({
        ...held,
        added: held.added.filter((entry) => entry.identifier !== identifier),
        order: held.order.filter((id) => id !== identifier)
      })
      this.dropAdded(identifier)
      return
    }
    this.setHeld({ ...held, deleted: [...new Set([...held.deleted, identifier])] })
  }

  /**
   * Adds a prompt behind the unsaved bar (owner, 2026-11-02): its definition (`prompt`, or none
   * for one the preset already defines) is live so its text can be typed, and `order`, the
   * shown order with its entry in place, holds the entry until Save.
   */
  addPrompt(prompt: PresetPrompt, order: ReadonlyArray<PromptOrderEntry>) {
    const entry = order.find((e) => e.identifier === prompt.identifier)
    if (!entry) return
    const at = ["prompts", `identifier=${prompt.identifier}`]
    if (getAt(this.liveDoc, at) === undefined) this.setValue(at, prompt)
    const held = this.held() ?? NO_HELD
    // A prompt still in the live order (only marked deleted behind the bar) stays live instead of
    // joining `added`, which would strip it from the live order and create a bogus live draft.
    const live = ((getAt(this.liveDoc, ["order"]) as ReadonlyArray<PromptOrderEntry> | undefined) ?? []).some(
      (e) => e.identifier === entry.identifier
    )
    this.setHeld({
      ...held,
      deleted: held.deleted.filter((id) => id !== entry.identifier),
      added: live
        ? held.added.filter((e) => e.identifier !== entry.identifier)
        : [...held.added.filter((e) => e.identifier !== entry.identifier), entry]
    })
    this.setValue(["order"], order)
  }

  /** An added prompt's definition goes with it, unless the saved preset had it already. */
  private dropAdded(identifier: string) {
    const at = ["prompts", `identifier=${identifier}`]
    if (getAt(this.head, at) === undefined) void this.removeItem(at)
  }

  /** Attaches a lorebook to the preset behind the unsaved bar: sent once saved. */
  attachLorebook(entry: PresetLorebook) {
    const held = this.held() ?? NO_HELD
    const live = (getAt(this.liveDoc, ["lorebooks"]) as ReadonlyArray<PresetLorebook> | undefined) ?? []
    if (live.some((book) => book.id === entry.id))
      this.setHeld({ ...held, detached: held.detached.filter((id) => id !== entry.id) })
    else this.setHeld({ ...held, attached: [...held.attached.filter((b) => b.id !== entry.id), entry] })
  }

  /** Takes a lorebook off the preset behind the unsaved bar: still sent until Save. */
  detachLorebook(id: string) {
    const held = this.held() ?? NO_HELD
    if (held.attached.some((book) => book.id === id))
      this.setHeld({ ...held, attached: held.attached.filter((book) => book.id !== id) })
    else this.setHeld({ ...held, detached: [...new Set([...held.detached, id])] })
  }

  /** A preset lorebook's switch: live, as a prompt's is; one attached behind the bar switches there. */
  switchLorebook(id: string, enabled: boolean) {
    const held = this.held() ?? NO_HELD
    if (held.attached.some((book) => book.id === id))
      this.setHeld({ ...held, attached: held.attached.map((book) => (book.id === id ? { ...book, enabled } : book)) })
    else this.setValue(["lorebooks", `id=${id}`, "enabled"], enabled)
  }

  /** Throws the held changes away: the order, prompts and lorebooks are the live ones again. */
  revertHeld() {
    const held = this.held()
    if (held === null) return
    this.change(HELD_FIELD, "")
    this.rebuild()
    this.bump(STRUCTURE)
    // A prompt added behind the bar was never saved: its definition goes too.
    for (const entry of held.added) this.dropAdded(entry.identifier)
  }

  /**
   * Every field changed since the last revision back to it (Revert): the held changes go,
   * and the server puts each changed field's revision text back as its newest state, the
   * text there now one state back in its edit history. No revision is written.
   */
  async revert() {
    this.revertHeld()
    await this.flush()
    if (this.unsavedFields().length > 0) return this.notSaved()
    const chatNote = this.chatNote
    // Another store or tab on this entry hears of it (`recheck`), so its markers clear too.
    return this.ownCall(
      () =>
        this.call(
          (client) => client("RevertEditorDrafts", { refId: this.refId, ...(chatNote ? { chatNote } : {}) }),
          ["drafts"]
        ),
      (result) => result.ok
    )
  }

  /** An earlier revision as a new one (`RestoreRevision`): the fields changed since take it too. */
  async restoreRevision(revisionId: RevisionId) {
    return this.ownCall(
      () =>
        this.call(
          (client) =>
            client("RestoreRevision", {
              refId: this.refId,
              revisionId,
              expectedRowVersion: this.snapshot!.ref.rowVersion
            }),
          ["library"]
        ),
      (result) => result.ok || result.error.tag === "StaleWrite"
    )
  }

  /**
   * Applies the held changes to the live document, for a save: the order as arranged (the added
   * prompts in it), the prompts deleted, the lorebooks attached and taken off.
   */
  private async applyHeld() {
    const held = this.held()
    if (held === null) return
    const order = arrange(this.liveOrder(), held)
    this.change(valueField(["order"]), JSON.stringify(order))
    this.change(HELD_FIELD, "")
    for (const book of held.attached) {
      if (getAt(this.liveDoc, ["lorebooks"]) === undefined)
        this.change(valueField(["lorebooks"]), JSON.stringify([book]))
      else this.change(valueField(["lorebooks", `id=${book.id}`]), JSON.stringify(book))
      this.rebuild()
    }
    this.rebuild()
    this.bump(STRUCTURE)
    for (const identifier of held.deleted) await this.removeItem(["prompts", `identifier=${identifier}`])
    for (const id of held.detached) await this.removeItem(["lorebooks", `id=${id}`])
  }

  text(path: FieldPath): string {
    const own = this.current(textField(path))
    if (own !== null) return own
    const value = getAt(this.valueDoc, path)
    return typeof value === "string" ? value : ""
  }

  /** Active text draft override at `path` if present, else null (skips document lookup). */
  textDraft(path: FieldPath): string | null {
    return this.current(textField(path))
  }

  /** Whether any text field currently holds a local or saved draft. */
  hasTextDrafts(): boolean {
    for (const [key, field] of this.fields) {
      if (!key.startsWith("=") && !isHeldField(key) && (field.local !== null || field.saved !== null)) return true
    }
    return false
  }

  value(path: FieldPath, includeHeld = true): unknown {
    return getAt(includeHeld ? this.valueDoc : this.liveDoc, path)
  }

  /** The immutable revision the visible text was typed on, even after a stale refresh. */
  comparisonRevision(key: string): RevisionId | null {
    const field = this.fields.get(key)
    return (this.isDirty(key) ? field?.baseRevision : null) ?? this.snapshot?.ref.headRevisionId ?? null
  }

  async revisionDoc(id: RevisionId): Promise<Doc> {
    const cached = this.getCachedRevisionDoc(id)
    if (cached) return cached
    const pending = this.revisionReads.get(id)
    if (pending) return pending
    const reading = this.call((client) => client("GetRevision", { refId: this.refId, revisionId: id })).then(
      (result) => {
        this.revisionReads.delete(id)
        if (!result.ok) throw result.error
        this.cacheRevisionDoc(id, result.value)
        return result.value
      },
      (error) => {
        this.revisionReads.delete(id)
        throw error
      }
    )
    this.revisionReads.set(id, reading)
    return reading
  }

  /** Each draft can have its own revision base; a concurrent save doesn't rewrite it. */
  async comparisonChanges(): Promise<ReadonlyArray<FieldChange>> {
    const working = this.working().doc
    const keys = this.dirtyFields()
    const based = await Promise.all(
      keys.map(async (field) => {
        const parsed = parseField(field)!
        const id = this.comparisonRevision(field)
        const base = id === null ? this.head : await this.revisionDoc(id)
        return { path: parsed.path, before: getAt(base, parsed.path), after: getAt(working, parsed.path) }
      })
    )
    // Deep drafts override their enclosing value draft's comparison where both exist.
    const changes = new Map<string, FieldChange>()
    for (const field of based.sort((a, b) => a.path.length - b.path.length)) {
      const key = JSON.stringify(field.path)
      if (
        [...changes.values()].some(
          (change) =>
            change.path.length < field.path.length && change.path.every((part, index) => part === field.path[index])
        )
      )
        continue
      changes.delete(key)
      for (const change of changedFields(field.before, field.after, field.path))
        changes.set(JSON.stringify(change.path), change)
    }
    return [...changes.values()]
  }

  setText(path: FieldPath, text: string) {
    this.change(textField(path), text)
  }

  setValue(path: FieldPath, value: unknown) {
    // A preset's order as the user made it: switches live; moves and additions held (presetHeld.ts).
    if (this.snapshot?.ref.kind === "preset" && path.length === 1 && path[0] === "order" && Array.isArray(value)) {
      const held = this.held()
      // The order as stored: a prompt outside it, which the shown order lists at the end, off,
      // goes live where it's put when it's switched on; one added behind the bar waits there.
      const stored = new Set(
        ((getAt(this.liveDoc, ["order"]) as PromptOrderEntry[] | undefined) ?? []).map((e) => e.identifier)
      )
      const split = splitOrder(
        this.liveOrder().filter((e) => stored.has(e.identifier) || e.identifier === "main"),
        value as ReadonlyArray<PromptOrderEntry>,
        held ?? NO_HELD
      )
      const live = JSON.stringify(split.live)
      if (JSON.stringify(presetOrder(this.livePrompts(), split.live)) !== JSON.stringify(this.liveOrder()))
        this.change(valueField(path), live)
      const text = heldText(split.held)
      if (text !== heldText(held)) this.change(HELD_FIELD, text)
      this.rebuild()
      this.bump(STRUCTURE)
      return
    }
    this.change(valueField(path), JSON.stringify(value) ?? "undefined")
  }

  /**
   * For reading only (editor/readOnly.ts: a card on a card source in the full editor): no change
   * is kept, so nothing reaches a draft, this browser's copies or a save.
   */
  readOnly = false

  /** Typing re-renders the field; the page hears when a field's unsaved state changes. */
  private change(key: string, content: string) {
    if (this.readOnly) return
    const field = this.field(key)
    const wasDirty = this.isDirty(key)
    this.keep(key, field, content)
    const quiet = field.local !== null
    field.local = content
    if (key.startsWith("=")) {
      this.rebuild()
      this.bump(STRUCTURE)
    }
    this.bump(key)
    if (!quiet || wasDirty !== this.isDirty(key)) this.bump(DRAFTS)
    this.schedule(key)
  }

  /**
   * Keeps `content` in this browser as a save of the field, made as it was typed. The
   * previous copy goes only if it's not on its way to the server: this text was typed from
   * it, so it names the same base. Otherwise it names the field's base (`rebase`: the server
   * confirmed the text this was typed from at that base).
   */
  private keep(key: string, field: FieldDraft, content: string, rebase = false) {
    const previous = field.pending
    const replaces = previous !== null && !this.sendingCopies.has(previous)
    const before = replaces && !rebase ? pendingOf(previous) : null
    const payload =
      before?.kind === "editor"
        ? { ...before.payload, content }
        : {
            ...this.target,
            field: key,
            draftId: field.draftId,
            content,
            ...this.base(field),
            baseRevisionId:
              field.saved === null && field.local === null && previous === null
                ? (this.snapshot?.ref.headRevisionId ?? null)
                : field.baseRevision
          }
    if (previous === null && field.local === null) field.baseRevision = payload.baseRevisionId
    const copy = makeCopy(
      this.userId,
      this.copyTarget,
      key,
      { kind: "editor", payload },
      this.env.now(),
      previous === null ? [] : [previous]
    )
    field.pending = copy
    void keepCopy(copy, replaces ? previous : null)
  }

  private schedule(key: string) {
    const field = this.field(key)
    if (field.timer !== null) this.env.clearTimer(field.timer)
    field.timer = this.env.setTimer(() => void this.save(key), SAVE_DELAY_MS)
  }

  /** Saves what was typed in one field now. Saves of a field run one at a time. */
  async save(key: string): Promise<void> {
    const field = this.field(key)
    if (field.timer !== null) this.env.clearTimer(field.timer)
    field.timer = null
    while (field.inFlight) await field.inFlight
    if (field.local === null) return
    const copy = field.pending!
    const pending = pendingOf(copy)!
    if (pending.kind !== "editor") return
    const run = async () => {
      this.sendingCopies.add(copy)
      // Another tab saved this field meanwhile: the server puts this on top, theirs kept.
      const result = await this.call((client) => client("SaveEditorDraft", pending.payload))
      this.sendingCopies.delete(copy)
      if (result.ok) {
        if (field.replayedAt !== null && result.value.displaced !== null)
          field.conflict = { ...result.value.displaced, typedAt: field.replayedAt }
        field.replayedAt = null
        // The draft holds exactly this text: it's the field's base now.
        const descendant = field.pending?.ancestors.includes(copy.key) === true
        if (field.pending === copy || descendant) this.hold(field, result.value, key)
        else this.noteRecovered(result.value.recovered, key)
        if (field.pending === copy) {
          field.local = null
          field.pending = null
        } else if (descendant && field.pending !== null && !this.sendingCopies.has(field.pending)) {
          // What's typed since was typed from this text.
          this.keep(key, field, field.local!, true)
        }
        void dropCopy(copy)
        this.saveError = null
      } else {
        this.saveError = result.error
        // A newer copy typed from this one replaces it.
        if (field.pending?.ancestors.includes(copy.key)) void dropCopy(copy)
      }
      this.bump(key)
    }
    field.inFlight = run()
    await field.inFlight
    field.inFlight = null
    // Only now is the save over, as far as the page is concerned.
    this.bump(DRAFTS)
  }

  /** The draft as this tab last had it, for a save to name. */
  private base(field: FieldDraft) {
    return {
      expectedRowVersion: field.rowVersion,
      expectedSession: field.session
    }
  }

  /** The draft as the server returned it. */
  private hold(field: FieldDraft, draft: Draft, key?: string, migrated = false) {
    this.noteRecovered(migrated ? draft.recovered - 1 : draft.recovered, key)
    field.draftId = draft.id
    field.baseRevision = draft.baseRevision as RevisionId | null
    field.saved = draft.status === "active" ? draft.content : null
    field.rowVersion = draft.rowVersion
    field.session = draft.session
  }

  /** Everything typed, saved. */
  async flush() {
    await Promise.all([...this.fields.keys()].map((key) => this.save(key)))
    while (this.removals.size) await Promise.all(this.removals)
  }

  /** The server's drafts and head again, without losing what's typed here. */
  async refresh() {
    const generation = ++this.refreshGeneration
    this.seenChanges = stateChanges()
    const result = await this.call((client) =>
      client("OpenEditor", { refId: this.refId, ...(this.chatNote ? { chatNote: this.chatNote } : {}) })
    )
    if (generation < this.appliedGeneration) return
    if (result.ok) {
      this.appliedGeneration = generation
      this.gone = false
      this.apply(result.value)
      this.bumpAll()
    } else if (result.error.tag === "NotFound") {
      this.appliedGeneration = generation
      if (!this.gone) {
        this.gone = true
        this.bump(DRAFTS, STRUCTURE)
      }
    }
  }

  /** Changed since the last revision; the held moves and deletions are counted apart (`held`). */
  isDirty(key: string) {
    if (isHeldField(key)) return false
    const field = this.fields.get(key)
    if (field === undefined) return false
    const current = field.local ?? field.saved
    const parsed = parseField(key)
    if (current === null || parsed === null) return false
    const saved = getAt(this.head, parsed.path)
    if (parsed.kind === "text") return current !== (typeof saved === "string" ? saved : "")
    if (current === "undefined") return saved !== undefined
    try {
      return canonicalJson(JSON.parse(current)) !== canonicalJson(saved)
    } catch {
      return true
    }
  }

  /** Whether the field has an edit history on the server: it was ever typed into. */
  hasHistory(key: string) {
    const field = this.fields.get(key)
    return field !== undefined && (field.draftId !== null || field.local !== null)
  }

  /** Fields with changes, saved or not. */
  dirtyFields() {
    return [...this.fields.keys()].filter((key) => this.isDirty(key))
  }

  isSaving() {
    return (
      this.removals.size > 0 ||
      [...this.fields.values()].some((field) => field.local !== null || field.inFlight !== null)
    )
  }

  /** The head with every change applied, for the diff and the search. */
  working() {
    return applyDrafts(
      this.snapshot?.ref.kind ?? "card",
      this.head,
      this.dirtyFields().map((field) => ({ field, content: this.current(field)! }))
    )
  }

  /**
   * Commits every draft as one revision: each named by its id and the row version this tab
   * saved it at, so the revision holds exactly the text shown here. Nothing is committed while
   * a change isn't on the server. `only` commits those fields' drafts and leaves the others
   * as they are: an entry copied into another lorebook, without that book's own drafts.
   */
  async commit(message: string | null, only?: ReadonlyArray<string>) {
    if (this.readOnly) return this.notSaved()
    // An explicit save takes the held moves and deletions too.
    if (only === undefined) await this.applyHeld()
    await this.flush()
    if (this.unsavedFields().length > 0) return this.notSaved()
    const snapshot = this.snapshot!
    const fields = [...this.fields].flatMap(([field, draft]) =>
      (only && !only.includes(field)) ||
      isHeldField(field) ||
      draft.saved === null ||
      draft.rowVersion === null ||
      draft.draftId === null
        ? []
        : [{ field, draftId: draft.draftId, expectedRowVersion: draft.rowVersion }]
    )
    const workingDoc = this.working().doc
    const refId = this.refId
    const chatNote = this.chatNote
    return this.ownCall(
      () =>
        this.call(
          (client) =>
            Effect.gen(function* () {
              if (snapshot.ref.kind === "card") {
                const names = cardNames(workingDoc)
                yield* checkCardNames(client, names.displayName, names.version, snapshot.ref)
              }
              return yield* client("CommitEditorDrafts", {
                refId,
                expectedRowVersion: snapshot.ref.rowVersion,
                ...(chatNote ? { chatNote } : {}),
                fields,
                message
              })
            }),
          ["library"]
        ),
      (result) => {
        if (result.ok) {
          const recovered = result.value.recoveredFields ?? []
          this.noteRecovered(result.value.recovered - recovered.length)
          for (const field of recovered) this.noteRecovered(1, field)
        }
        return result.ok || result.error.tag === "StaleWrite" || result.error.tag === "EditConflict"
      }
    )
  }

  private unsavedFields() {
    return [...this.fields.keys()].filter((key) => this.fields.get(key)!.local !== null)
  }

  /** A change isn't on the server: what would replace or commit the field waits for it. */
  private notSaved() {
    const error = this.saveError ?? NOT_SAVED
    return { ok: false as const, error, cause: error }
  }

  /** Ends one field's draft unsaved; its text goes to the bin's recovered texts. */
  async discard(key: string, removal?: "remove" | "move") {
    const picked = this.current(key)
    await this.save(key)
    const field = this.field(key)
    if (field.local !== null) return this.notSaved()
    if (this.current(key) !== picked) return changed()
    if (field.saved === null || field.rowVersion === null || field.draftId === null) return
    const { draftId, rowVersion } = field
    const result = await this.call(
      (client) => client("DiscardEditorDraft", { ...this.target, field: key, draftId, expectedRowVersion: rowVersion }),
      ["drafts"]
    )
    if (result.ok) await this.settle(key, result.value, removal)
    return result
  }

  conflict(key: string) {
    return this.field(key).conflict
  }

  acknowledgeConflict(key: string) {
    this.field(key).conflict = null
    this.bump(key)
  }

  async switchConflict(key: string) {
    const field = this.field(key)
    const conflict = field.conflict
    if (conflict === null) return
    const result = await this.restore(key, 0, conflict.content)
    if (!result.ok) {
      this.saveError = result.error
      this.bump(DRAFTS)
    }
    if (result.ok && field.local === null && field.saved === conflict.content && field.conflict === conflict)
      this.acknowledgeConflict(key)
  }

  history(key: string, limit = 50, before?: number) {
    return this.call((client) =>
      client("EditorDraftHistory", {
        ...this.target,
        field: key,
        limit,
        ...(before === undefined ? {} : { before })
      })
    )
  }

  /** One state of a field's edit history, whole. */
  stateText(key: string, seq: number) {
    return this.call((client) => client("EditorDraftState", { ...this.target, field: key, seq }))
  }

  /** The head's revision number: "changed since revision N". */
  get revisionNumber(): number {
    return this.snapshot?.revisionNumber ?? 1
  }

  /** Restore one visible field, preserving siblings held in the same value draft. */
  revertField(key: string, path: FieldPath, saved: unknown) {
    const parsed = parseField(key)!
    // A copied entry can supply text through its enclosing value draft before this
    // particular field has ever been typed into. Keep that visible text first too.
    if (this.current(key) === null) {
      const visible = getAt(this.working().doc, parsed.path)
      this.change(key, parsed.kind === "text" ? (typeof visible === "string" ? visible : "") : canonicalJson(visible))
    }
    const content =
      parsed.kind === "text"
        ? typeof saved === "string"
          ? saved
          : ""
        : canonicalJson(
            getAt(
              applyDrafts(this.snapshot!.ref.kind, this.working().doc, [
                { field: valueField(path), content: canonicalJson(saved) }
              ]).doc,
              parsed.path
            )
          )
    return this.restore(key, 0, content)
  }

  async restore(key: string, seq: number, content?: string) {
    const picked = this.current(key)
    await this.save(key)
    const field = this.field(key)
    if (field.local !== null) return this.notSaved()
    if (this.current(key) !== picked) return changed()
    const { draftId, rowVersion } = field
    const result = await this.call((client) =>
      client("RestoreEditorDraft", {
        ...this.target,
        field: key,
        draftId: draftId ?? "",
        seq,
        ...(content === undefined ? {} : { content }),
        expectedRowVersion: rowVersion ?? 0
      })
    )
    if (result.ok) await this.settle(key, result.value)
    return result
  }

  /** One step back in a field's history. */
  async undo(key: string) {
    await this.save(key)
    const states = await this.history(key, 2)
    if (!states.ok) return states
    const previous = states.value[1]
    // The first save creates a draft at its typed value. A reopened session starts
    // from empty storage. In either case undoing that first edit means the revision's
    // value, not an empty string (which is invalid for a JSON value draft).
    if (previous === undefined || (previous.kind === "initial" && previous.length === 0)) {
      const picked = this.current(key)
      const parsed = parseField(key)!
      const revision = this.comparisonRevision(key)
      let doc = this.head
      if (revision !== null) {
        const cached = this.getCachedRevisionDoc(revision)
        if (cached) doc = cached
        else {
          const result = await this.call((client) => client("GetRevision", { refId: this.refId, revisionId: revision }))
          if (!result.ok) return result
          this.cacheRevisionDoc(revision, result.value)
          doc = result.value
        }
      }
      if (this.current(key) !== picked) return changed()
      const value = getAt(doc, parsed.path)
      return this.restore(
        key,
        previous?.seq ?? 0,
        parsed.kind === "value" ? canonicalJson(value) : typeof value === "string" ? value : ""
      )
    }
    return this.restore(key, previous.seq)
  }

  /**
   * After an edit conflict: keep `content` (mine, or an edit of it) against the saved version,
   * or take the saved version by ending the draft.
   */
  async rebase(key: string, content: string | null) {
    const field = this.field(key)
    if (content === null) return this.discard(key)
    const picked = this.current(key)
    await this.save(key)
    if (field.local !== null) return this.notSaved()
    if (this.current(key) !== picked) return changed()
    const result = await this.call((client) =>
      client("SaveEditorDraft", {
        ...this.target,
        field: key,
        draftId: field.draftId,
        content,
        ...this.base(field),
        baseRevisionId: this.snapshot!.ref.headRevisionId
      })
    )
    if (result.ok) await this.settle(key, result.value)
    return result
  }

  // A click can start a removal immediately before Save. Wait for the discards as
  // well as the field writes, so a commit never includes the item being discarded.
  private readonly removals = new Set<Promise<void>>()

  removeItem(path: FieldPath, options?: { migrated: boolean }) {
    return this.removePath(path, null, options?.migrated)
  }

  removeField(path: FieldPath) {
    return this.removePath(path, undefined)
  }

  /** Saved list elements use null and optional fields use undefined. For an
   * unsaved addition, ending its draft alone restores the original document. */
  private async removePath(path: FieldPath, deletion: null | undefined, migrated = false) {
    if (this.readOnly) return
    const keys = [...this.fields.entries()].flatMap(([key, field]) => {
      if (field.local === null && field.saved === null) return []
      const parsed = parseField(key)?.path
      return parsed !== undefined && parsed.length > path.length && path.every((segment, at) => parsed[at] === segment)
        ? [key]
        : []
    })
    if (getAt(this.head, path) !== undefined) this.setValue(path, deletion)
    else keys.push(valueField(path))
    const removal = Promise.all(keys.map((key) => this.discard(key, migrated ? "move" : "remove"))).then((results) => {
      for (const result of results) {
        if (result && !result.ok) {
          this.saveError = result.error
          break
        }
      }
    })
    this.removals.add(removal)
    this.bump(DRAFTS)
    try {
      await removal
    } finally {
      this.removals.delete(removal)
      this.bump(DRAFTS)
    }
  }

  /** What the server confirmed `beacon` sent, per field, so closing doesn't send it twice. */
  private readonly sent = new WeakSet<Copy>()
  private readonly sendingCopies = new WeakSet<Copy>()

  /**
   * As the page goes: what's typed and not saved yet, in a request that outlives the page.
   * Browsers cap such a request at 64 KB; past that only the copy in this browser keeps the
   * text (backup.ts), after `beforeunload` has asked. A send counts once the server answers.
   */
  beacon() {
    const copies = [...this.fields.values()].flatMap((field) =>
      field.pending === null || this.sent.has(field.pending) ? [] : [field.pending]
    )
    const drafts = copies.flatMap((copy) => {
      const save = pendingOf(copy)
      return save?.kind === "editor" ? [save.payload] : []
    })
    const body = JSON.stringify({ drafts })
    if (drafts.length === 0 || new Blob([body]).size > KEEPALIVE_LIMIT) return
    for (const copy of copies) this.sendingCopies.add(copy)
    void this.env.keepalive("/library/drafts", body).then((ok) => {
      if (!(typeof ok === "boolean" ? ok : ok.ok)) return
      if (typeof ok !== "boolean") {
        this.noteRecovered(ok.recovered)
        this.bump(DRAFTS)
      }
      for (const copy of copies) {
        this.sent.add(copy)
        void dropCopy(copy)
      }
    })
  }

  /**
   * The draft after a restore, discard or rebase, made over exactly the text the user picked
   * it with. What was typed while it was on its way stays, on the base it was typed on, and
   * its save goes on top.
   */
  private async settle(key: string, draft: Draft, removal?: "remove" | "move"): Promise<void> {
    if (this.field(key).local !== null) this.noteRecovered(draft.recovered, key)
    const field = this.field(key)
    // A renamed slot already carries the visible text at its new path.
    if (field.local === null)
      this.hold(field, draft, key, removal === "move" && this.isDirty(key) && !!field.saved?.trim())
    else this.schedule(key)
    if (key.startsWith("=")) this.rebuild()
    this.bump(key, STRUCTURE, DRAFTS)
    if (removal) return // removePath already ends all descendant drafts.
    // Undoing or reverting an added object can remove the home of its field drafts.
    // Recover those texts just as removing a list entry does; hidden orphan drafts
    // would otherwise block every later revision save. Keep descendants that still fit.
    const changed = parseField(key)
    if (changed?.kind !== "value") return
    const orphans = this.working().problems.filter(({ field, orphan }) => {
      const path = parseField(field)?.path
      return (
        orphan &&
        path !== undefined &&
        path.length > changed.path.length &&
        changed.path.every((segment, at) => path[at] === segment)
      )
    })
    for (const { field } of orphans) {
      const result = await this.discard(field)
      if (result && !result.ok) {
        this.saveError = result.error
        this.bump(DRAFTS)
      }
    }
  }
}

/** The field changed between the pick and the call: what would replace it isn't made. */
const changed = () => {
  const error: AppError = {
    tag: "Changed",
    message: "The field changed before this could be done, so it wasn't. Try again if you still want it.",
    problems: [],
    reason: null
  }
  return { ok: false as const, error, cause: error }
}

const NOT_SAVED: AppError = {
  tag: "NotSaved",
  message: "A change isn't on the server yet. Wait for it to be kept, then try again.",
  problems: [],
  reason: null
}

// Components read the store only through these hooks: each returns a value that changes
// when its channel does, so neither React nor its compiler can keep a stale one.

/** A text field's current text; re-renders when it, or the document under it, changes. */
export const useText = (store: EditorStore, path: FieldPath) =>
  useSyncExternalStore(store.subscribe(textField(path), STRUCTURE), () => store.text(path))

/** An optional field can have an empty draft even when it is absent from the saved document. */
export const useTextDraft = (store: EditorStore, path: FieldPath) =>
  useSyncExternalStore(store.subscribe(textField(path), STRUCTURE), () => store.textDraft(path))

/** A value from the document with the value drafts applied. */
export const useValue = <A>(store: EditorStore, path: FieldPath, includeHeld = true) =>
  useSyncExternalStore(store.subscribe(STRUCTURE), () => store.value(path, includeHeld)) as A

/** The last revision only: typing and draft saves do not invalidate every field's chrome. */
export const useRevisionDoc = (store: EditorStore) =>
  useSyncExternalStore(store.subscribe(STRUCTURE), () => store.snapshot?.doc ?? null)

export const useComparisonRevision = (store: EditorStore, field: string) =>
  useSyncExternalStore(store.subscribe(field, STRUCTURE), () => store.comparisonRevision(field))

export const useEditorKind = (store: EditorStore) =>
  useSyncExternalStore(store.subscribe(STRUCTURE), () => store.snapshot?.ref.kind)

export const useWorkingDoc = (store: EditorStore) => {
  const version = useSyncExternalStore(store.subscribe("working"), () => store.version("working"))
  // The version is the snapshot of all fields, including typing within a dirty field.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => store.working().doc, [store, version])
}

/** Whether a field has changes, saved as a draft or not yet. */
export const useDirty = (store: EditorStore, field: string) =>
  useSyncExternalStore(store.subscribe(field), () => store.isDirty(field))

/** A preset's held changes as JSON, "" when there are none (@dreamspan/shared/presetHeld.ts). */
export const useHeld = (store: EditorStore) =>
  useSyncExternalStore(store.subscribe(STRUCTURE, HELD_FIELD), () => heldText(store.held()))

/** Whether a field has an edit history to show (it was ever typed into). */
export const useHasHistory = (store: EditorStore, field: string) =>
  useSyncExternalStore(store.subscribe(field), () => store.hasHistory(field))

/** What the page shows: the documents, how many fields have changes, saving or not. */
export const useEditorState = (store: EditorStore) => useSyncExternalStore(store.subscribe(DRAFTS), store.state)

/**
 * Every store on a page guards its own changes: leaving the editor saves what's typed, closing
 * or reloading the tab with a change not on the server yet asks first, and sends it as it goes.
 */
export const useLeaveGuard = (store: EditorStore) =>
  useEffect(() => {
    // Flushed before a reply and read again after one (openEditors.ts).
    const untrack = trackOpenEditor({
      refId: store.refId,
      // A chat's own note is edited at a position of its own: only the plain stores are shared.
      ...(store.chatNote ? {} : { store }),
      flush: () => store.flush(),
      unsaved: () => store.dirtyFields().length > 0,
      refresh: () => (store.snapshot === null ? Promise.resolve() : store.refresh())
    })
    // Shown again after a reply cut revisions while it was hidden: read what changed.
    if (store.snapshot !== null && store.seenChanges < stateChanges()) void store.refresh()
    const warn = (event: BeforeUnloadEvent) => {
      if (!store.isSaving()) return
      event.preventDefault()
      // What older browsers need to ask.
      event.returnValue = ""
    }
    const leave = () => store.beacon()
    addEventListener("beforeunload", warn)
    addEventListener("pagehide", leave)
    return () => {
      untrack()
      removeEventListener("beforeunload", warn)
      removeEventListener("pagehide", leave)
      void trackClosingFlush(store.flush())
    }
  }, [store])
