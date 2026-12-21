import { Effect, Semaphore } from "effect"
import { FilePathRefused } from "./safePath.ts"

interface Caller {
  readonly userId: string
  readonly chatId?: string
  readonly rolloutId?: string
}

interface Background extends Caller {
  readonly id: string
  readonly interactive: boolean
  deadline: number | null
}

const background = new Map<string, Background>()
export class FileTreeBusy extends FilePathRefused {
  readonly _tag = "FileTreeBusy"
}

const conflict = (userId: string, caller: Caller) => {
  const job = background.get(userId)
  if (!job) return
  const deadline = job.deadline ? ` Its timeout is at ${new Date(job.deadline).toISOString()}.` : ""
  if (job.userId !== caller.userId)
    return new FileTreeBusy(
      `Another account's command is using a shared file tree. Try again after it finishes.${deadline}`
    )
  const sameReply = job.chatId === caller.chatId && job.rolloutId === caller.rolloutId
  const where = sameReply
    ? "this reply"
    : !caller.chatId
      ? "a workshop"
      : caller.chatId === job.chatId
        ? "another reply"
        : "another workshop"
  const action = !job.deadline
    ? "Wait for it to start."
    : job.interactive
      ? sameReply
        ? "Finish it with bash_input or bash_stop first."
        : "Finish it in its original reply or wait for it to end."
      : "Wait for it to finish or use bash_stop."
  return new FileTreeBusy(
    `${job.interactive ? "An interactive" : "A background"} command${sameReply || (!job.interactive && caller.chatId) ? " " + job.id : ""} in ${where} is using these files. ${action}${deadline}`
  )
}

interface LockEntry {
  readonly lock: Semaphore.Semaphore
  refs: number
}

const locks = new Map<string, LockEntry>()

const acquireTreeLock = (userId: string, caller: Caller) =>
  Effect.acquireRelease(
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        const busy = conflict(userId, caller)
        if (busy) return Effect.fail(busy)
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

/** Reserve every writable tree together before scanning. A background job never queues
 * behind a foreground waiter or holds a subset of its trees while waiting for the rest. */
export const lockFileTrees = (
  userIds: ReadonlyArray<string>,
  caller: Caller = { userId: userIds[0] ?? "" },
  job?: Background
) => {
  const ids = [...new Set(userIds)].sort()
  if (job)
    return Effect.acquireRelease(
      Effect.suspend(() => {
        for (const id of ids) {
          const busy = conflict(id, caller)
          if (busy) return Effect.fail(busy)
          if (locks.has(id))
            return Effect.fail(
              new FileTreeBusy("A file operation is in progress. Try starting the background command again shortly.")
            )
        }
        for (const id of ids) background.set(id, job)
        return Effect.void
      }),
      () =>
        Effect.sync(() => {
          for (const id of ids) background.delete(id)
        })
    )
  return Effect.forEach(ids, (id) => acquireTreeLock(id, caller), { discard: true })
}

export const withFileTree = <A, E, R>(userId: string, effect: Effect.Effect<A, E, R>, caller: Caller = { userId }) =>
  Effect.scoped(Effect.andThen(acquireTreeLock(userId, caller), effect))
