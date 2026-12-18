// Shared lifecycle hook for pending draft chats (top-level DraftChatPage and side-tab PendingSideDraft):
// single-flight OpenDraftChat, sweep replacement with leftover carry-over, and LeaveDraftChat cleanup.
import type { Chat, ChatId } from "@dreamspan/shared/chat.ts"
import type { DraftFor } from "@dreamspan/shared/draftChatApi.ts"
import { Effect } from "effect"
import { useCallback, useEffect, useRef, useState } from "react"
import { type ActionResult, useAction } from "../../actions.tsx"
import { useCaller } from "../editor/caller.ts"
import { rememberDraftFor, reopenSweptDraft } from "./chatStarted.ts"
import { carryLeftover, fileLeftover } from "./composerDraft.ts"

/** One open per target and attempt, even when React runs the effect twice. */
const opening = new Map<string, Promise<ActionResult<Chat>>>()

export function usePendingDraftChat({
  draftFor,
  initialReopen,
  beforeOpen,
  onAlreadyStarted,
  onPendingOpened
}: {
  readonly draftFor: DraftFor
  readonly initialReopen: ChatId | null
  readonly beforeOpen?: (() => Promise<unknown>) | undefined
  readonly onAlreadyStarted: (chat: Chat, reopen: ChatId | null) => void
  readonly onPendingOpened: (
    chat: Chat,
    info: { readonly reopened: boolean; readonly replaced: ChatId | null }
  ) => void
}) {
  const action = useAction()
  const call = useCaller()
  const [chat, setChat] = useState<Chat | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [reopen, setReopen] = useState<ChatId | null>(initialReopen)
  const started = useRef(false)
  // Opening another after the shown one was deleted.
  const replacing = useRef(false)
  // The chat shown, for what its composer has left when another replaces it.
  const shownId = useRef<ChatId | null>(null)

  const callbacksRef = useRef({ beforeOpen, onAlreadyStarted, onPendingOpened })
  useEffect(() => {
    callbacksRef.current = { beforeOpen, onAlreadyStarted, onPendingOpened }
  })

  useEffect(() => {
    shownId.current = chat?.id ?? null
  }, [chat])

  useEffect(() => {
    let live = true
    const key = `${draftFor}:${reopen ?? ""}:${attempt}`
    const run =
      opening.get(key) ??
      action.run((client) => {
        const openEffect = client("OpenDraftChat", { draftFor, ...(reopen === null ? {} : { reopen }) })
        const hook = callbacksRef.current.beforeOpen
        return hook ? Effect.promise(hook).pipe(Effect.andThen(openEffect)) : openEffect
      })
    opening.set(key, run)
    void run.then((opened) => {
      opening.delete(key)
      if (!live) return
      // The old chat is gone. If opening its replacement fails, show the error and Try again.
      if (!opened.ok) {
        if (replacing.current) setChat(null)
        return
      }
      const value = opened.value
      // What was typed in the swept chat after its saving stopped goes on in this one.
      if (replacing.current && shownId.current !== null) carryLeftover(shownId.current, value.id)
      // The chat this one takes the place of: swept while shown, or before a reload.
      const replaced = replacing.current ? shownId.current : reopen !== null && value.id !== reopen ? reopen : null
      replacing.current = false
      // The chat the URL names was started meanwhile (in another tab, say): it's that chat now.
      if (value.status !== "pending") {
        started.current = true
        callbacksRef.current.onAlreadyStarted(value, reopen)
        return
      }
      rememberDraftFor(value.id, draftFor)
      setChat(value)
      callbacksRef.current.onPendingOpened(value, { reopened: value.id === reopen, replaced })
    })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per entry and attempt
  }, [draftFor, reopen, attempt])

  // Leaving the page/tab leaves its chat: the server sweeps it unless another tab has it open.
  const chatId = chat?.id ?? null
  useEffect(() => {
    if (chatId === null) return
    return () => {
      if (!started.current) void call((client) => client("LeaveDraftChat", { chatId }))
      // Typed after the chat was swept and not carried into another: filed to the recovered
      // texts once, as the sweep filed the rest.
      fileLeftover(chatId, (save) => call((client) => client("SaveComposer", save)))
    }
  }, [chatId, call])

  const markStarted = useCallback(() => {
    if (started.current) return false
    started.current = true
    return true
  }, [])

  const onDeleted = useCallback(() => {
    if (started.current) return
    // Swept while open (no tab had it for a while; a reconnect after a long sleep, say): a
    // fresh one for the same entry, with no notice. The chat shown stays until it's here.
    replacing.current = true
    setReopen(reopenSweptDraft(draftFor, shownId.current))
    setAttempt((n) => n + 1)
  }, [draftFor])

  const switchTo = useCallback((nextReopen: ChatId) => {
    setChat(null)
    setReopen(nextReopen)
  }, [])

  const retry = useCallback(() => {
    action.clearError()
    setAttempt((n) => n + 1)
  }, [action])

  const retryQuiet = useCallback(() => {
    setAttempt((n) => n + 1)
  }, [])

  return { chat, error: action.error, markStarted, onDeleted, switchTo, retry, retryQuiet }
}
