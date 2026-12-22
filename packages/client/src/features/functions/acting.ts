// What a button here starts takes a while: the draft is kept first, then the server answers. Until
// then it can't be started again, and an answer that comes after the user has left moves nobody.
import { useCallback, useEffect, useRef, useState } from "react"
import { focusFirstInvalid } from "../../ui/Field.tsx"

/**
 * One piece of work at a time, from the press until it's all done: another press meanwhile, in the
 * same tick even, starts nothing and gets undefined.
 */
export function useOnce() {
  const running = useRef(false)
  const [busy, setBusy] = useState(false)
  const once = useCallback(async <A>(work: () => Promise<A>): Promise<A | undefined> => {
    if (running.current) return undefined
    running.current = true
    setBusy(true)
    try {
      return await work()
    } finally {
      running.current = false
      setBusy(false)
    }
  }, [])
  return [busy, once] as const
}

/** `act` while this is still shown, as it is by then; nothing once it's gone (closed, or another function picked). */
export function useWhileHere<A>(act: (value: A) => void) {
  const latest = useRef<((value: A) => void) | null>(null)
  useEffect(() => {
    latest.current = act
    return () => {
      latest.current = null
    }
  }, [act])
  return useCallback((value: A) => latest.current?.(value), [])
}

/**
 * To what a refused Save marked, unless the user has gone on to something else since they pressed
 * it (`from`: what had the focus then).
 */
export const focusRefused = (form: HTMLElement | null, from: Element | null) => {
  const now = document.activeElement
  if (form && (now === from || now === document.body)) focusFirstInvalid(form)
}
