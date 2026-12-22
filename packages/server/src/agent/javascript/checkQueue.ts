// Whose turn it is to have a function checked before it's saved (runtime.ts). One check at a time,
// since each has a process beside the memory for scripts. Owners take turns, so one with many
// waiting delays another by one check at most, and nobody waits without end.

interface Waiter {
  readonly settle: (turn: (() => void) | "stopped" | "busy") => void
}

export interface CheckQueue {
  /** The function that ends the turn, or why there's none. Never rejects. */
  readonly turn: (owner: string, signal: AbortSignal) => Promise<(() => void) | "stopped" | "busy">
}

/** `perOwner`: how many of one owner's may wait. */
export const checkQueue = ({
  waitMs,
  perOwner
}: {
  readonly waitMs: number
  readonly perOwner: number
}): CheckQueue => {
  /** Never an empty list. The first owner is next. */
  const waiting = new Map<string, Array<Waiter>>()
  let running = false

  const next = () => {
    const first = waiting.entries().next().value
    if (running || !first) return
    const [owner, waiters] = first
    running = true
    // To the end of the line with the rest of theirs.
    waiting.delete(owner)
    const waiter = waiters.shift()!
    if (waiters.length > 0) waiting.set(owner, waiters)
    let ended = false
    waiter.settle(() => {
      if (ended) return
      ended = true
      running = false
      next()
    })
  }

  return {
    turn: (owner, signal) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve("stopped")
        const waiters = waiting.get(owner) ?? []
        if (waiters.length >= perOwner) return resolve("busy")
        const waiter: Waiter = {
          settle: (turn) => {
            clearTimeout(timer)
            signal.removeEventListener("abort", stop)
            resolve(turn)
          }
        }
        const leave = (reason: "stopped" | "busy") => {
          waiters.splice(waiters.indexOf(waiter), 1)
          if (waiters.length === 0) waiting.delete(owner)
          waiter.settle(reason)
        }
        const stop = () => leave("stopped")
        const timer = setTimeout(() => leave("busy"), waitMs)
        signal.addEventListener("abort", stop, { once: true })
        waiters.push(waiter)
        waiting.set(owner, waiters)
        next()
      })
  }
}
