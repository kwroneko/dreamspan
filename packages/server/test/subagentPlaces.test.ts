// Whose places a queued subagent waits for (spec/JAVASCRIPT.md §5): the runs that hold one of the
// key it waits at, and those before it in that line, however the runs started.
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Fiber } from "effect"
import { type Holding, type WaitLink, waitLink } from "../src/agent/javascript/admission.ts"
import { enterPlace } from "../src/agent/subagentPlaces.ts"

/** A run that takes a place at each key in turn, then works until it's ended. */
const start = (...keys: ReadonlyArray<readonly [key: string, limit: number]>) =>
  Effect.gen(function* () {
    const scripts = waitLink()
    const ended = yield* Deferred.make<void>()
    let working = false
    const fiber = yield* Effect.forkChild(
      Effect.gen(function* () {
        for (const [key, limit] of keys) yield* enterPlace(key, limit, scripts, () => {})
        working = true
        yield* Deferred.await(ended)
      }).pipe(Effect.scoped),
      { startImmediately: true }
    )
    return {
      scripts,
      works: () => working,
      end: Deferred.succeed(ended, undefined).pipe(Effect.andThen(Fiber.await(fiber)), Effect.andThen(settled)),
      stop: Fiber.interrupt(fiber).pipe(Effect.andThen(settled))
    }
  })
/** Lets the runs just given a place take it. */
const settled = Effect.forEach([1, 2, 3, 4, 5], () => Effect.yieldNow, { discard: true })
/** Which of `runs` wait for `run`, by position. */
const behind = (run: { readonly scripts: WaitLink }, runs: ReadonlyArray<{ readonly scripts: WaitLink }>) => {
  const waiting = [...run.scripts.holding.waiting!].map((wait: Holding) => wait.parent)
  return runs.flatMap((other, i) => (waiting.includes(other.scripts.holding) ? [i] : []))
}

describe("a queued run waits for", () => {
  it.effect("the runs ahead of it at the key it waits at, also one that started later", () =>
    Effect.gen(function* () {
      const account = ["account", 1] as const
      const a1 = yield* start(["reply-a", 1], account)
      const a2 = yield* start(["reply-a", 1], account)
      const b1 = yield* start(["reply-b", 1], account)
      const other = yield* start(["reply-c", 1], ["another account", 1])
      const all = [a1, a2, b1, other]
      assert.deepStrictEqual(
        all.map((run) => behind(run, all)),
        [[1, 2], [], [], []]
      )
      // The account's place goes to the later run: the earlier one was still in its reply's line.
      yield* a1.end
      assert.deepStrictEqual(
        all.map((run) => run.works()),
        [true, false, true, true]
      )
      assert.deepStrictEqual(
        all.map((run) => behind(run, all)),
        [[], [], [1], []]
      )
      yield* b1.end
      assert.isTrue(a2.works())
      yield* a2.end
      yield* other.end
      for (const run of all) assert.strictEqual(run.scripts.holding.waiting!.size, 0)
    })
  )

  it.effect("every holder and earlier waiter, each only until it leaves", () =>
    Effect.gen(function* () {
      const place = ["shared", 2] as const
      const all = [yield* start(place), yield* start(place), yield* start(place), yield* start(place)]
      const [first, second, third, fourth] = all
      const ahead = () => all.map((run) => behind(run, all))
      assert.deepStrictEqual(ahead(), [[2, 3], [2, 3], [3], []])
      // One that gives up in line is waited for no more, and waits for nobody.
      yield* third!.stop
      assert.deepStrictEqual(ahead(), [[3], [3], [], []])
      const fifth = yield* start(place)
      all.push(fifth)
      yield* first!.end
      assert.deepStrictEqual(ahead(), [[], [4], [], [4], []])
      assert.deepStrictEqual([fourth!.works(), fifth.works()], [true, false])
      yield* second!.end
      yield* fourth!.end
      yield* fifth.end
      assert.deepStrictEqual(ahead(), [[], [], [], [], []])
      // The key is as it was before anyone came.
      const next = yield* start(["shared", 1])
      assert.isTrue(next.works())
      yield* next.end
    })
  )

  it.effect("detached runs at their own keys, and never the joined runs there", () =>
    Effect.gen(function* () {
      const detached = [
        ["detached:reply", 1],
        ["reply", 2]
      ] as const
      const all = [yield* start(...detached), yield* start(["reply", 2]), yield* start(...detached)]
      const ahead = () => all.map((run) => behind(run, all))
      assert.deepStrictEqual(ahead(), [[2], [], []])
      const joined = yield* start(["reply", 2])
      all.push(joined)
      assert.deepStrictEqual(ahead(), [[2, 3], [3], [], []])
      // Its own line first, then behind whoever came to the shared one meanwhile.
      yield* all[0]!.end
      assert.deepStrictEqual(ahead(), [[], [2], [], [2]])
      yield* all[1]!.end
      assert.isTrue(all[2]!.works())
      yield* all[2]!.stop
      yield* joined.end
      assert.deepStrictEqual(ahead(), [[], [], [], []])
    })
  )
})
