// A summary asked to be shown in the Summaries tab from the chat (a summary's "Show in the
// Summaries tab" in the timeline): the tab's row for it scrolls into view and flashes, once, as a
// message jumped to does (jumpFlash.ts, `ui/reveal.ts`). Asking again flashes it again, also when
// the tab already had it in focus. Per chat session, so another pane's tab isn't the one that flashes.
import { type RefObject, useEffect, useSyncExternalStore } from "react"
import { revealAdded } from "../../ui/reveal.ts"
import type { ChatSession } from "./session.ts"

interface Request {
  readonly summaryId: string
}
const asked = new WeakMap<ChatSession, Request>()
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Asks the Summaries tab of `session` to show this summary: scrolled to and flashed. */
export function revealSummary(session: ChatSession, summaryId: string) {
  asked.set(session, { summaryId })
  for (const listener of listeners) listener()
}

/** The Summaries tab's row: shown and flashed when asked, now or as it mounts (the tab opening). */
export function useSummaryReveal(session: ChatSession, summaryId: string, row: RefObject<HTMLElement | null>) {
  const request = useSyncExternalStore(subscribe, () => asked.get(session))
  useEffect(() => {
    if (request?.summaryId !== summaryId) return
    let frame = requestAnimationFrame(() => {
      // Once the tab has placed it: two frames, as a message jump waits (jumpFlash.ts).
      frame = requestAnimationFrame(() => {
        const element = row.current
        if (!element?.isConnected || asked.get(session) !== request) return
        asked.delete(session)
        revealAdded(element)
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [request, summaryId, session, row])
}
