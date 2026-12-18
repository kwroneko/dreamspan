import { Effect, Semaphore } from "effect"

interface LockEntry {
  readonly lock: Semaphore.Semaphore
  refs: number
}

const locks = new Map<string, LockEntry>()

const acquireTreeLock = (userId: string) =>
  Effect.acquireRelease(
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        let entry = locks.get(userId)
        if (!entry) {
          entry = { lock: Semaphore.makeUnsafe(1), refs: 0 }
          locks.set(userId, entry)
        }
        entry.refs++
        const current = entry
        return restore(current.lock.take(1)).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              current.refs--
              if (current.refs === 0 && locks.get(userId) === current) locks.delete(userId)
            })
          ),
          Effect.as(current)
        )
      })
    ),
    (entry) =>
      Effect.andThen(
        entry.lock.release(1),
        Effect.sync(() => {
          entry.refs--
          if (entry.refs === 0 && locks.get(userId) === entry) locks.delete(userId)
        })
      ),
    { interruptible: true }
  )

/** A command may write into other accounts' shared folders. Acquire all owners in one order. */
export const lockFileTrees = (userIds: ReadonlyArray<string>) =>
  Effect.forEach([...new Set(userIds)].sort(), acquireTreeLock, { discard: true })

export const withFileTree = <A, E, R>(userId: string, effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.andThen(acquireTreeLock(userId), effect))
