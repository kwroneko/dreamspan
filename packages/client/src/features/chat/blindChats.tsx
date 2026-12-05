// Client state and shared UI for blind roleplay chats (@dreamspan/shared/blind.ts): reactive
// map of unrevealed blind chats, context for pre-chat & saved blind views, veiled side-panel
// placeholder, and confirmation dialog for revealing a started blind chat.
import { useAtomValue } from "@effect/atom-react"
import type { BlindChatRecord, BlindChatsMap } from "@dreamspan/shared/blind.ts"
import type { ChatId, EntityId } from "@dreamspan/shared/chat.ts"
import { AsyncResult, Atom } from "effect/reactivity"
import { createContext, useContext, useState, useSyncExternalStore } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { AppClient } from "../../rpc.ts"
import { Button } from "../../ui/Button.tsx"
import { Dialog, DialogActions } from "../../ui/Dialog.tsx"
import { Icon } from "../../ui/Icon.tsx"

export const BLIND_CHARACTER_NAME = "Mystery character"
export const BLIND_CHAT_TITLE = "Blind chat"

const BLIND_KEYS = ["blind", "chats", "library"]

/** Unrevealed blind chats for this account, kept live so reloads & sidebar rows never flash spoilers. */
export const blindChatsAtom = Atom.keepAlive(
  AppClient.query("GetBlindChats", undefined, { reactivityKeys: BLIND_KEYS })
)

const EMPTY: BlindChatsMap = {}

// Local optimistic overrides so starting a blind chat never flashes real identity before
// `GetBlindChats` finishes refreshing, and revealing clears immediately upon server ack.
const seeded = new Map<string, BlindChatRecord>()
const revealedLocally = new Set<string>()
const listeners = new Set<() => void>()
let overlayVersion = 0
const notifyOverlay = () => {
  overlayVersion++
  for (const listener of listeners) listener()
}
const subscribeOverlay = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function seedBlindChat(chatId: ChatId, record: BlindChatRecord) {
  revealedLocally.delete(chatId)
  seeded.set(chatId, record)
  notifyOverlay()
}

export function unseedBlindChat(chatId: ChatId) {
  seeded.delete(chatId)
  revealedLocally.add(chatId)
  notifyOverlay()
}

export function useBlindChats(): BlindChatsMap {
  const result = useAtomValue(blindChatsAtom)
  useSyncExternalStore(
    subscribeOverlay,
    () => overlayVersion,
    () => 0
  )
  const server = AsyncResult.isSuccess(result) ? result.value : EMPTY
  if (seeded.size === 0 && revealedLocally.size === 0) return server
  const merged: Record<string, BlindChatRecord> = { ...server }
  for (const [id, rec] of seeded) {
    if (server[id]) seeded.delete(id)
    else merged[id] = rec
  }
  for (const id of revealedLocally) {
    if (!server[id]) revealedLocally.delete(id)
    else delete merged[id]
  }
  return merged
}

export function useBlindChat(chatId: ChatId | string | null | undefined): BlindChatRecord | null {
  const all = useBlindChats()
  if (!chatId) return null
  return all[chatId] ?? null
}

export interface BlindViewState {
  /** Entity id of the hidden character (real entity id for saved chats, placeholder id pre-chat). */
  readonly entityId: EntityId
  /** True when portrait and name are hidden alongside definitions. */
  readonly hideIdentity: boolean
  /** True when the chat is already saved (Reveal asks confirmation). */
  readonly saved: boolean
  /** Opens confirmation (saved chat) or reveals immediately (pre-chat roulette). */
  readonly requestReveal: () => void
}

export const BlindChatContext = createContext<BlindViewState | null>(null)

export const useActiveBlind = () => useContext(BlindChatContext)

/** Confirmation dialog for permanently revealing a character in an already-started blind chat. */
export function RevealBlindDialog({
  chatId,
  open,
  onOpenChange,
  onRevealed
}: {
  chatId: ChatId
  open: boolean
  onOpenChange: (open: boolean) => void
  onRevealed?: () => void
}) {
  const action = useAction()
  const confirm = async () => {
    const result = await action.run((client) => client("RevealBlindChat", { chatId }), BLIND_KEYS)
    if (!result.ok) return
    unseedBlindChat(chatId)
    onOpenChange(false)
    onRevealed?.()
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!action.pending) onOpenChange(next)
      }}
      title="Reveal this character?"
      description="Their name, portrait, and definitions will be shown in this chat, and the card will appear in your library. This can’t be undone."
    >
      <ErrorAlert error={action.error} />
      <DialogActions>
        <Button hint="Keep playing blind" disabled={action.pending} onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button
          variant="primary"
          disabled={action.pending}
          hint="Permanently reveals this character and adds them to your visible library."
          onClick={() => void confirm()}
        >
          {action.pending ? "Revealing…" : "Reveal character"}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

/** Veiled body shown inside Character, Lorebooks, or Request Inspector tabs while blind mode is active. */
export function BlindPanelVeil({
  subject = "definitions",
  onReveal
}: {
  subject?: "definitions" | "lorebooks" | "request"
  onReveal?: (() => void) | undefined
}) {
  const copy =
    subject === "lorebooks"
      ? "Embedded lorebooks are hidden while blind mode is active so they don’t spoil the character."
      : subject === "request"
        ? "Prompt details are hidden while blind mode is active. Token counts and cost estimates stay visible in the composer."
        : "This character’s definitions, tags, and card details are hidden while blind mode is active."
  return (
    <div
      data-blind-veil
      className="flex flex-col items-center gap-3 rounded-lg border border-border bg-surface-raised/60 p-6 text-center"
    >
      <span
        aria-hidden="true"
        className="flex size-12 items-center justify-center rounded-full border border-border bg-surface text-xl font-bold text-text"
      >
        ?
      </span>
      <div className="flex max-w-sm flex-col gap-1">
        <p className="text-sm font-medium text-text">Hidden in blind mode</p>
        <p className="text-sm text-muted">{copy}</p>
      </div>
      {onReveal && (
        <Button variant="primary" hint="Shows this character’s name, portrait, and definitions." onClick={onReveal}>
          <Icon name="eye" size={16} />
          Reveal character
        </Button>
      )}
    </div>
  )
}

/** Manages the reveal dialog state for a saved blind chat. */
export function useSavedBlindState(chatId: ChatId | null | undefined) {
  const record = useBlindChat(chatId)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const state: BlindViewState | null =
    record === null
      ? null
      : {
          entityId: record.entityId,
          hideIdentity: record.hideIdentity,
          saved: true,
          requestReveal: () => setConfirmOpen(true)
        }
  return { state, confirmOpen, setConfirmOpen }
}
