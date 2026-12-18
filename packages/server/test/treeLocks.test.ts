import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber } from "effect"
import { lockFileTrees, withFileTree } from "../src/files/treeLocks.ts"

describe("treeLocks", () => {
  it.effect("serializes contended callers and releases the lock for subsequent callers", () =>
    Effect.gen(function* () {
      const enteredFirst = yield* Deferred.make<void>()
      const releaseFirst = yield* Deferred.make<void>()
      const order: Array<string> = []

      const first = yield* Effect.forkChild(
        withFileTree(
          "user-contention",
          Effect.gen(function* () {
            order.push("first:start")
            yield* Deferred.succeed(enteredFirst, undefined)
            yield* Deferred.await(releaseFirst)
            order.push("first:end")
          })
        )
      )

      yield* Deferred.await(enteredFirst)

      const second = yield* Effect.forkChild(
        withFileTree(
          "user-contention",
          Effect.sync(() => {
            order.push("second:run")
          })
        )
      )

      yield* Effect.yieldNow
      expect(order).toEqual(["first:start"])

      yield* Deferred.succeed(releaseFirst, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)

      expect(order).toEqual(["first:start", "first:end", "second:run"])
    })
  )

  it.effect("allows interrupting a waiting caller without wedging subsequent callers", () =>
    Effect.gen(function* () {
      const enteredFirst = yield* Deferred.make<void>()
      const releaseFirst = yield* Deferred.make<void>()
      const thirdRan = yield* Deferred.make<void>()

      const first = yield* Effect.forkChild(
        withFileTree(
          "user-interrupt",
          Effect.gen(function* () {
            yield* Deferred.succeed(enteredFirst, undefined)
            yield* Deferred.await(releaseFirst)
          })
        )
      )

      yield* Deferred.await(enteredFirst)

      const waiter = yield* Effect.forkChild(withFileTree("user-interrupt", Effect.void))
      yield* Effect.yieldNow
      yield* Fiber.interrupt(waiter)

      yield* Deferred.succeed(releaseFirst, undefined)
      yield* Fiber.join(first)

      yield* Effect.scoped(
        Effect.andThen(lockFileTrees(["user-interrupt", "user-other"]), Deferred.succeed(thirdRan, undefined))
      )
      yield* Deferred.await(thirdRan)
    })
  )
})
