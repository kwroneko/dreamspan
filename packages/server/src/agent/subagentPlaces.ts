// Running subagents' places (spec/SUBAGENTS.md §6.3), by key: a reply's (its rollout id), an
// account's (its user id) and the detached tasks' own of each. More than a key's limit wait, in the
// order they came to that key, which needn't be the order they started: a run may come to the
// account's line only after waiting in its reply's.
import { Deferred, Effect } from "effect"
import type { WaitLink } from "./javascript/admission.ts"

/** One run at one key, holding a place there or in line for one. */
interface Place {
  /** What waits for the run, for its scripts' memory. */
  readonly scripts: WaitLink
}
interface Waiter extends Place {
  readonly limit: number
  readonly wake: Deferred.Deferred<void>
  /**
   * Each place ahead of it here, taken or in line, with what ends its wait for that one. Nobody
   * comes in ahead later, so these only go.
   */
  readonly ahead: Map<Place, () => void>
}
interface Gate {
  readonly holders: Set<Place>
  readonly waiting: Array<Waiter>
}
const gates = new Map<string, Gate>()

/** `waiter` no longer waits for `place`, or for anything here. */
const over = (waiter: Waiter, place?: Place) => {
  for (const at of place ? [place] : [...waiter.ahead.keys()]) {
    const end = waiter.ahead.get(at)
    waiter.ahead.delete(at)
    end?.()
  }
}

const pump = (key: string, gate: Gate) => {
  for (let next = gate.waiting[0]; next && gate.holders.size < next.limit; next = gate.waiting[0]) {
    gate.waiting.shift()
    gate.holders.add(next)
    over(next)
    Deferred.doneUnsafe(next.wake, Effect.void)
  }
  if (gate.holders.size === 0 && gate.waiting.length === 0) gates.delete(key)
}

/** `place` is done here, whether it held one or was still in line. */
const leave = (key: string, gate: Gate, place: Place) => {
  gate.holders.delete(place)
  const at = gate.waiting.findIndex((waiter) => waiter === place)
  if (at >= 0) over(gate.waiting.splice(at, 1)[0]!)
  for (const waiter of gate.waiting) over(waiter, place)
  pump(key, gate)
}

/**
 * Takes a place under `key` for the scope, waiting in line for one (`onWait` first) while all are
 * taken. Whatever waits for the run then waits for the runs ahead of it here, each until it leaves.
 */
export const enterPlace = (key: string, limit: number, scripts: WaitLink, onWait: () => void) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const gate = gates.get(key) ?? { holders: new Set(), waiting: [] }
      gates.set(key, gate)
      if (gate.waiting.length === 0 && gate.holders.size < limit) {
        const place: Place = { scripts }
        gate.holders.add(place)
        yield* Effect.addFinalizer(() => Effect.sync(() => leave(key, gate, place)))
        return
      }
      const waiter: Waiter = { scripts, limit, wake: Deferred.makeUnsafe<void>(), ahead: new Map() }
      const ahead = [...gate.holders, ...gate.waiting]
      gate.waiting.push(waiter)
      for (const place of ahead) waiter.ahead.set(place, place.scripts.waitedBy(scripts.holding))
      onWait()
      // Interrupted in line, or just as its place came free: either goes.
      yield* restore(Deferred.await(waiter.wake)).pipe(
        Effect.onInterrupt(() => Effect.sync(() => leave(key, gate, waiter)))
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => leave(key, gate, waiter)))
    })
  )
