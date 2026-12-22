// The server's memory for script processes (spec/JAVASCRIPT.md §5). A script holds its largest
// size from before its process starts until that process has ended, so what's held is never more
// than the total, whatever scripts do after waiting for a tool. Because nothing is lent out in
// between, a script that a tool runs for another script needs room beside it: such scripts go
// first, and one that could only wait for itself is refused at once.

/** One script's memory. A script run by one of its calls names it as `parent`. */
export interface Holding {
  readonly parent: Holding | undefined
  /** 0 once its process has ended. */
  bytes: number
  /** A `waitLink`'s: what waits for its run now. */
  readonly waiting?: ReadonlySet<Holding>
}

/**
 * `stopped`: the signal. `busy`: no room within `queueMs`. `too_large`: more than the total by
 * itself. `nested`: its memory can't come free, since the scripts holding it wait for this one.
 */
export type Refusal = "stopped" | "busy" | "too_large" | "nested"

interface Request {
  readonly bytes: number
  readonly total: number
  readonly queueMs: number
  readonly parent: Holding | undefined
  readonly signal: AbortSignal
}

interface Waiter extends Request {
  readonly settle: (result: Granted | Refusal) => void
}

interface Granted {
  readonly holding: Holding
  /** Only once the process has ended. */
  readonly release: () => void
}

/** All of it: running scripts and what's kept between them. */
let held = 0
let retained = 0
const waiters: Array<Waiter> = []

const ancestors = ({ parent }: Pick<Holding, "parent">): Array<Holding> => {
  const seen = new Set<Holding>()
  const next = parent ? [parent] : []
  for (let at = next.pop(); at; at = next.pop()) {
    if (seen.has(at)) continue
    seen.add(at)
    if (at.parent) next.push(at.parent)
    if (at.waiting) next.push(...at.waiting)
  }
  return [...seen].filter((holding) => holding.bytes > 0)
}
const sum = (holdings: Iterable<Holding>) => {
  let bytes = 0
  for (const holding of holdings) bytes += holding.bytes
  return bytes
}
const nestedWaiters = () => waiters.filter((waiter) => ancestors(waiter).length > 0)

const grant = (waiter: Waiter) => {
  const holding: Holding = { parent: waiter.parent, bytes: waiter.bytes }
  held += waiter.bytes
  waiter.settle({
    holding,
    release: () => {
      held -= holding.bytes
      holding.bytes = 0
      review()
    }
  })
}

const review = () => {
  // Scripts with a waiting descendant end only after it. When everything else has ended and still
  // none of the waiting ones fits, they wait for each other: the newest gives way.
  for (let nested = nestedWaiters(); nested.length > 0; nested = nestedWaiters()) {
    const kept = retained + sum(new Set(nested.flatMap(ancestors)))
    if (nested.some((waiter) => kept + waiter.bytes <= waiter.total)) break
    nested.at(-1)!.settle("nested")
  }
  const fits = (waiter: Waiter) => held + waiter.bytes <= waiter.total
  for (const waiter of nestedWaiters()) if (fits(waiter)) grant(waiter)
  // First come, first served, and never into room a nested script waits for.
  while (waiters[0] && nestedWaiters().length === 0 && fits(waiters[0])) grant(waiters[0])
}

/** Waits until the script's largest size fits beside everything held. Never rejects. */
export const admit = (request: Request): Promise<Granted | Refusal> =>
  new Promise((resolve) => {
    if (request.signal.aborted) return resolve("stopped")
    if (request.bytes > request.total) return resolve("too_large")
    const kept = sum(ancestors(request))
    if (kept > 0 && retained + kept + request.bytes > request.total) return resolve("nested")
    const waiter: Waiter = {
      ...request,
      settle: (result) => {
        waiters.splice(waiters.indexOf(waiter), 1)
        clearTimeout(timer)
        request.signal.removeEventListener("abort", stop)
        resolve(result)
      }
    }
    const leave = (reason: Refusal) => {
      waiter.settle(reason)
      review()
    }
    const stop = () => leave("stopped")
    const timer = setTimeout(() => leave("busy"), request.queueMs)
    request.signal.addEventListener("abort", stop, { once: true })
    waiters.push(waiter)
    review()
  })

/**
 * Stands for a run that scripts, or runs queued behind it, may start and stop waiting for while it
 * goes on (a background subagent). `holding`, the `parent` of the run's own scripts, has no memory
 * itself. A script already in line counts as nested from when its run is first waited for.
 */
export interface WaitLink {
  readonly holding: Holding
  /** `holding` waits for this run, until what's returned is called. */
  readonly waitedBy: (holding: Holding) => () => void
}

export const waitLink = (): WaitLink => {
  // Each wait has an entry of its own: two calls of one script can wait for the same run.
  const waiting = new Set<Holding>()
  return {
    holding: { parent: undefined, bytes: 0, waiting },
    waitedBy: (holding) => {
      const wait: Holding = { parent: holding, bytes: 0 }
      waiting.add(wait)
      review()
      return () => {
        if (waiting.delete(wait)) review()
      }
    }
  }
}

/** Memory kept on the server between scripts. */
export interface Retained {
  /**
   * Changes how much this counts for, at once: false, and unchanged, when there's no room to grow.
   * Call it before making the copy it pays for, and after dropping one. `ended`: the script whose
   * data this keeps. Its process has ended, so its room is free already, though not yet given back.
   */
  readonly resize: (bytes: number, ended?: Holding) => boolean
  /** Gives all of it back, for good. */
  readonly release: () => void
}

/** `script`: one script's largest size, for which there's always room left. */
export const retain = (total: number, script: number): Retained => {
  let bytes = 0
  let open = true
  const change = (next: number) => {
    held += next - bytes
    retained += next - bytes
    bytes = next
    review()
  }
  return {
    resize: (next, ended) => {
      const more = next - bytes
      if (!open || !(next >= 0)) return false
      if (more > 0 && (held - (ended?.bytes ?? 0) + more > total || retained + more + script > total)) return false
      change(next)
      return true
    },
    release: () => {
      open = false
      change(0)
    }
  }
}
