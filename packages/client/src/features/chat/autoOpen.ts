// A streaming disclosure (a reply's Reasoning or steps) waits before opening to avoid flashing
// short content (DESIGN §7.4). Once open, it stays open for a minimum time if the reply finishes.
// Turning off the streaming preference folds it immediately. Callers keep manual choices separately.
import { useEffect, useEffectEvent, useRef, useState } from "react"

export const AUTO_OPEN = { afterMs: 600, minOpenMs: 800 } as const

/**
 * Whether the disclosure is open on its own account. `streaming`: the reply is being written;
 * `live`: this disclosure's content is still arriving (a thinking panel stops being live when
 * the text starts); `enabled`: the user prefers them open while streaming. `state` lets two
 * elements of one message (the steps element and its header badge) share one answer.
 */
export function useAutoOpen(
  streaming: boolean,
  live: boolean,
  enabled: boolean,
  state?: readonly [boolean, (open: boolean) => void],
  // Count time waiting for a provider summary toward the delay, but start the minimum
  // visible time only once there is something to read.
  ready = true
) {
  const own = useState(false)
  const [open, setOpen] = state ?? own
  const startedAt = useRef<number | null>(null)
  const openedAt = useRef<number | null>(null)
  const show = useEffectEvent((delayedSummary = false) => {
    if (!live && !delayedSummary) return
    openedAt.current = Date.now()
    setOpen(true)
  })
  const fold = useEffectEvent(() => {
    openedAt.current = null
    setOpen(false)
  })
  useEffect(() => {
    if (streaming) {
      if (!enabled) {
        startedAt.current = null
        fold()
        return undefined
      }
      startedAt.current ??= Date.now()
      if (!ready) return undefined
      const delay = startedAt.current + AUTO_OPEN.afterMs - Date.now()
      if (delay <= 0) {
        // The summary and the first body token can arrive in the same frame after a long wait.
        show(true)
        return undefined
      }
      const timer = setTimeout(() => show(), delay)
      return () => clearTimeout(timer)
    }
    startedAt.current = null
    if (openedAt.current === null) {
      // Done, and never opened here (or opened by an element since gone): folded.
      fold()
      return undefined
    }
    const wait = Math.max(0, openedAt.current + AUTO_OPEN.minOpenMs - Date.now())
    const timer = setTimeout(() => fold(), wait)
    return () => clearTimeout(timer)
  }, [streaming, enabled, ready])
  return open && (!streaming || enabled)
}
