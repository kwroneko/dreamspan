import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { ConnectionPausedError, makeConnectionLimiter } from "../src/providers/connectionLimiter.ts"

describe("ConnectionLimiter", () => {
  it.live("enforces maxConcurrent = 1 in strict FIFO arrival order", () =>
    Effect.gen(function* () {
      const limiter = makeConnectionLimiter()
      try {
        const limits = { maxConcurrent: 1, rateLimit: null }
        let active = 0
        let maxActive = 0
        const started: Array<number> = []
        const gates = [yield* Deferred.make<void>(), yield* Deferred.make<void>(), yield* Deferred.make<void>()]

        const run = (n: number) =>
          limiter.withSlot("c1", limits, () =>
            Effect.gen(function* () {
              active++
              maxActive = Math.max(maxActive, active)
              started.push(n)
              yield* Deferred.await(gates[n]!)
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  active--
                })
              )
            )
          )

        const f0 = yield* Effect.forkChild(run(0))
        yield* Effect.yieldNow
        const f1 = yield* Effect.forkChild(run(1))
        yield* Effect.yieldNow
        const f2 = yield* Effect.forkChild(run(2))
        yield* Effect.yieldNow

        assert.deepStrictEqual(started, [0])
        assert.strictEqual(active, 1)

        yield* Deferred.succeed(gates[0]!, undefined)
        yield* Fiber.join(f0)
        yield* Effect.yieldNow
        assert.deepStrictEqual(started, [0, 1])

        yield* Deferred.succeed(gates[1]!, undefined)
        yield* Fiber.join(f1)
        yield* Effect.yieldNow
        assert.deepStrictEqual(started, [0, 1, 2])

        yield* Deferred.succeed(gates[2]!, undefined)
        yield* Fiber.join(f2)
        assert.strictEqual(maxActive, 1)
        assert.strictEqual(active, 0)
      } finally {
        limiter.dispose()
      }
    })
  )

  it.live("tracks active requests even when uncapped so enabling maxConcurrent waits for them", () =>
    Effect.gen(function* () {
      const limiter = makeConnectionLimiter()
      try {
        const uncapped = { maxConcurrent: null, rateLimit: null }
        const capped = { maxConcurrent: 1, rateLimit: null }
        const gate1 = yield* Deferred.make<void>()
        const gate2 = yield* Deferred.make<void>()
        let thirdStarted = false

        const f1 = yield* Effect.forkChild(limiter.withSlot("c1", uncapped, () => Deferred.await(gate1)))
        const f2 = yield* Effect.forkChild(limiter.withSlot("c1", uncapped, () => Deferred.await(gate2)))
        yield* Effect.yieldNow

        const f3 = yield* Effect.forkChild(
          limiter.withSlot("c1", capped, () =>
            Effect.sync(() => {
              thirdStarted = true
            })
          )
        )
        yield* Effect.yieldNow
        assert.isFalse(thirdStarted, "must wait while 2 previously-uncapped requests are still active")

        yield* Deferred.succeed(gate1, undefined)
        yield* Fiber.join(f1)
        yield* Effect.yieldNow
        assert.isFalse(thirdStarted, "still 1 active request, so maxConcurrent = 1 must wait")

        yield* Deferred.succeed(gate2, undefined)
        yield* Fiber.join(f2)
        yield* Fiber.join(f3)
        assert.isTrue(thirdStarted)
      } finally {
        limiter.dispose()
      }
    })
  )

  it.live("configure wakes queued waiters immediately when maxConcurrent is raised or cleared", () =>
    Effect.gen(function* () {
      const limiter = makeConnectionLimiter()
      try {
        const cap1 = { maxConcurrent: 1, rateLimit: null }
        const gate = yield* Deferred.make<void>()
        const started: Array<number> = []

        const f1 = yield* Effect.forkChild(
          limiter.withSlot("c1", cap1, () =>
            Effect.sync(() => started.push(1)).pipe(Effect.andThen(Deferred.await(gate)))
          )
        )
        yield* Effect.yieldNow
        const f2 = yield* Effect.forkChild(limiter.withSlot("c1", cap1, () => Effect.sync(() => started.push(2))))
        const f3 = yield* Effect.forkChild(limiter.withSlot("c1", cap1, () => Effect.sync(() => started.push(3))))
        yield* Effect.yieldNow
        assert.deepStrictEqual(started, [1])

        // Clearing maxConcurrent wakes both queued requests immediately without waiting for f1.
        limiter.configure("c1", { maxConcurrent: null, rateLimit: null })
        yield* Fiber.join(f2)
        yield* Fiber.join(f3)
        assert.deepStrictEqual(started, [1, 2, 3])

        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(f1)
      } finally {
        limiter.dispose()
      }
    })
  )

  it.live("queues excess requests under a sliding-window rate limit instead of failing", () =>
    Effect.gen(function* () {
      const limiter = makeConnectionLimiter()
      try {
        const limits = { maxConcurrent: null, rateLimit: { requests: 2, windowS: 1 } }
        const starts: Array<number> = []
        const t0 = Date.now()
        const run = () =>
          limiter.withSlot(
            "c1",
            limits,
            () =>
              Effect.sync(() => {
                starts.push(Date.now() - t0)
              }),
            // Even with a tiny maxPauseMs (for provider 429s), user rate limits must queue, never fail.
            { maxPauseMs: 50 }
          )

        yield* Effect.all([run(), run(), run()], { concurrency: "unbounded" })
        assert.strictEqual(starts.length, 3)
        assert.isBelow(starts[0]!, 250)
        assert.isBelow(starts[1]!, 250)
        assert.isAtLeast(starts[2]!, 900, `3rd request should wait ~1s for sliding window, waited ${starts[2]}ms`)
      } finally {
        limiter.dispose()
      }
    })
  )

  it.live("interruption while queued removes the waiter without leaking permits or rate-limit slots", () =>
    Effect.gen(function* () {
      const limiter = makeConnectionLimiter()
      try {
        const limits = { maxConcurrent: 1, rateLimit: { requests: 2, windowS: 60 } }
        const gate = yield* Deferred.make<void>()
        const started: Array<string> = []

        const f1 = yield* Effect.forkChild(
          limiter.withSlot("c1", limits, () =>
            Effect.sync(() => started.push("first")).pipe(Effect.andThen(Deferred.await(gate)))
          )
        )
        yield* Effect.yieldNow
        const f2 = yield* Effect.forkChild(
          limiter.withSlot("c1", limits, () => Effect.sync(() => started.push("cancelled")))
        )
        const f3 = yield* Effect.forkChild(
          limiter.withSlot("c1", limits, () => Effect.sync(() => started.push("third")))
        )
        yield* Effect.yieldNow

        yield* Fiber.interrupt(f2)
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(f1)
        // Third should start immediately using the 2nd rate-limit slot (the cancelled 2nd never took one).
        yield* Fiber.join(f3)
        assert.deepStrictEqual(started, ["first", "third"])
      } finally {
        limiter.dispose()
      }
    })
  )

  it.live(
    "honors Retry-After pauses: short pause notifies and waits, long pause fails fast without spending rate limit",
    () =>
      Effect.gen(function* () {
        let nowMs = 10_000
        const limiter = makeConnectionLimiter(() => nowMs)
        try {
          const limits = { maxConcurrent: 1, rateLimit: { requests: 1, windowS: 60 } }
          limiter.pause("c1", 5_000)

          // Long pause beyond maxPauseMs fails fast without spending the 1/60s rate limit.
          const exit = yield* Effect.exit(
            limiter.withSlot("c1", limits, () => Effect.succeed("nope"), { maxPauseMs: 1_000 })
          )
          assert.isTrue(Exit.isFailure(exit))
          const err = exit._tag === "Failure" ? exit.cause : null
          assert.isNotNull(err)

          // Once the pause expires, the rate-limit slot is still available immediately!
          nowMs += 5_000
          const value = yield* limiter.withSlot("c1", limits, () => Effect.succeed("ok"), { maxPauseMs: 1_000 })
          assert.strictEqual(value, "ok")
        } finally {
          limiter.dispose()
        }
      })
  )

  it.live("acquireAsync honors AbortSignal while queued and releases properly", () =>
    Effect.gen(function* () {
      const limiter = makeConnectionLimiter()
      try {
        const limits = { maxConcurrent: 1, rateLimit: null }
        const first = yield* Effect.promise(() => limiter.acquireAsync("c1", limits))
        const abort = new AbortController()
        const queued = limiter.acquireAsync("c1", limits, { signal: abort.signal })
        abort.abort()
        const rejected = yield* Effect.promise(() =>
          queued.then(
            () => false,
            () => true
          )
        )
        assert.isTrue(rejected)
        first.release()

        // Next acquisition should succeed immediately after releasing first.
        const next = yield* Effect.promise(() => limiter.acquireAsync("c1", limits))
        next.release()
      } finally {
        limiter.dispose()
      }
    })
  )

  it.live("ConnectionPausedError carries retryAfterMs and message", () =>
    Effect.gen(function* () {
      const limiter = makeConnectionLimiter()
      try {
        limiter.pause("c1", 30_000)
        const error = yield* limiter
          .withSlot("c1", { maxConcurrent: null, rateLimit: null }, () => Effect.void, { maxPauseMs: 5_000 })
          .pipe(Effect.flip)
        assert.instanceOf(error, ConnectionPausedError)
        assert.isAbove(error.retryAfterMs, 0)
        assert.include(error.message, "the provider asked to wait")
      } finally {
        limiter.dispose()
      }
    })
  )

  it.live(
    "inference-only maxConcurrent lets auxiliary requests bypass queued inference without head-of-line blocking",
    () =>
      Effect.gen(function* () {
        const limiter = makeConnectionLimiter()
        try {
          const limits = { maxConcurrent: 1, maxConcurrentScope: "inference" as const, rateLimit: null }
          const gate1 = yield* Deferred.make<void>()
          const started: Array<string> = []

          const inf1 = yield* Effect.forkChild(
            limiter.withSlot(
              "c1",
              limits,
              () => Effect.sync(() => started.push("inf1")).pipe(Effect.andThen(Deferred.await(gate1))),
              { kind: "inference" }
            )
          )
          yield* Effect.yieldNow
          const inf2 = yield* Effect.forkChild(
            limiter.withSlot("c1", limits, () => Effect.sync(() => started.push("inf2")), { kind: "inference" })
          )
          yield* Effect.yieldNow
          assert.deepStrictEqual(started, ["inf1"])

          // Auxiliary request arrives while inf2 is queued behind inf1: runs immediately!
          yield* limiter.withSlot("c1", limits, () => Effect.sync(() => started.push("aux")), { kind: "auxiliary" })
          assert.deepStrictEqual(started, ["inf1", "aux"])

          yield* Deferred.succeed(gate1, undefined)
          yield* Fiber.join(inf1)
          yield* Fiber.join(inf2)
          assert.deepStrictEqual(started, ["inf1", "aux", "inf2"])
        } finally {
          limiter.dispose()
        }
      })
  )

  it.live(
    "inference-only rateLimit does not throttle or count auxiliary requests, while all-endpoints rateLimit does",
    () =>
      Effect.gen(function* () {
        let nowMs = 1_000
        const limiter = makeConnectionLimiter(() => nowMs)
        try {
          const infOnly = {
            maxConcurrent: null,
            rateLimit: { requests: 1, windowS: 60, scope: "inference" as const }
          }
          // 1st inference takes the single 1/60s slot.
          yield* limiter.withSlot("c1", infOnly, () => Effect.void, { kind: "inference" })
          // Auxiliary requests still proceed immediately without blocking.
          yield* limiter.withSlot("c1", infOnly, () => Effect.void, { kind: "auxiliary" })
          yield* limiter.withSlot("c1", infOnly, () => Effect.void, { kind: "auxiliary" })

          // Switching scope to "all" immediately accounts for the auxiliary timestamps in the window.
          let auxRan = false
          const queued = yield* Effect.forkChild(
            limiter.withSlot(
              "c1",
              { maxConcurrent: null, rateLimit: { requests: 1, windowS: 60, scope: "all" } },
              () =>
                Effect.sync(() => {
                  auxRan = true
                }),
              { kind: "auxiliary" }
            )
          )
          yield* Effect.yieldNow
          assert.isFalse(auxRan, "auxiliary request must wait when rateLimit scope is all")

          // Switching back to inference-only via configure immediately wakes the queued auxiliary request!
          limiter.configure("c1", infOnly)
          yield* Fiber.join(queued)
          assert.isTrue(auxRan)
          nowMs += 60_000
        } finally {
          limiter.dispose()
        }
      })
  )
})
