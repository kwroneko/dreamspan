// Called only by the writer's startup migrations, before readers or write handlers start.
import { randomUUID } from "node:crypto"
import { chmodSync, closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Predicate, Schedule } from "effect"
import { DatabaseStartupError, safeSystemCode, SnapshotVerificationError } from "./startupError.ts"

const WINDOWS_LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"])
const SQLITE_BUSY_CODES = new Set([5, 6])

/** Whether `cause` looks like a transient Windows sharing/AV lock error worth retrying briefly. */
export const isTransientWindowsLock = (cause: unknown, depth = 0): boolean => {
  if (depth > 8 || !Predicate.isObject(cause)) return false
  const record = cause as Record<string, unknown>
  if (typeof record.code === "string" && WINDOWS_LOCK_CODES.has(record.code)) return true
  if (typeof record.errcode === "number" && SQLITE_BUSY_CODES.has(record.errcode & 0xff)) return true
  if (record._tag === "SqlError" && Predicate.isObject(record.reason)) {
    const reason = record.reason as Record<string, unknown>
    if (reason._tag === "LockTimeoutError") return true
    return isTransientWindowsLock(reason.cause, depth + 1)
  }
  if ("cause" in record && record.cause !== undefined && record.cause !== cause) {
    return isTransientWindowsLock(record.cause, depth + 1)
  }
  return false
}

/** Retries transient Windows file/AV lock errors with short exponential backoff. */
export const retryWindowsLock = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options?: { readonly enabled?: boolean; readonly times?: number; readonly baseDelayMs?: number }
) =>
  (options?.enabled ?? process.platform === "win32")
    ? effect.pipe(
        Effect.retry({
          times: options?.times ?? 5,
          while: isTransientWindowsLock,
          schedule: Schedule.exponential(`${options?.baseDelayMs ?? 50} millis`)
        })
      )
    : effect

const syncPath = (path: string, flags: "r" | "r+") => {
  const fd = openSync(path, flags)
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export const preMigrationBackup = Effect.fnUntraced(function* (
  sqlite: SqliteClient.SqliteClient,
  from: string,
  to: string
) {
  if (sqlite.config.filename === ":memory:") return

  const dataDir = dirname(resolve(sqlite.config.filename))
  const backupDir = join(dataDir, "backups")
  const timestamp = new Date().toISOString().replace(/[-:]/g, "")
  const destination = join(backupDir, `pre-migration-${from}-to-${to}-${timestamp}-${randomUUID()}.db`)

  yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        mkdirSync(backupDir, { recursive: true, mode: 0o700 })
        return mkdtempSync(join(backupDir, ".pre-migration-"))
      },
      catch: (cause) => cause
    }),
    (staging) =>
      Effect.gen(function* () {
        const snapshot = join(staging, "snapshot.db")
        yield* retryWindowsLock(sqlite.backup(snapshot))
        yield* retryWindowsLock(
          Effect.try({
            try: () => {
              if (process.platform !== "win32") chmodSync(snapshot, 0o600)
              const copy = new DatabaseSync(snapshot)
              try {
                copy.exec("PRAGMA busy_timeout = 5000")
                // The backup API copies the WAL journal mode as well. Restore this as one file.
                if (copy.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete")
                  throw new SnapshotVerificationError(
                    "Could not make the snapshot independent of SQLite sidecar files."
                  )
                const integrity = copy.prepare("PRAGMA integrity_check").all()
                if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok")
                  throw new SnapshotVerificationError(
                    `The snapshot failed SQLite's integrity check (${integrity.length} ${integrity.length === 1 ? "issue" : "issues"}).`
                  )
              } finally {
                copy.close()
              }
            },
            catch: (cause) => cause
          })
        )
        yield* retryWindowsLock(
          Effect.try({
            try: () => syncPath(snapshot, "r+"),
            catch: (cause) => cause
          })
        )
        yield* retryWindowsLock(
          Effect.try({
            try: () => renameSync(snapshot, destination),
            catch: (cause) => cause
          })
        )
        // Make the backup durable before allowing the live database to change.
        if (process.platform !== "win32") {
          yield* Effect.try({
            try: () => {
              syncPath(backupDir, "r")
              syncPath(dataDir, "r")
            },
            catch: (cause) => cause
          })
        }
      }),
    (staging) =>
      retryWindowsLock(
        Effect.try({
          try: () => rmSync(staging, { recursive: true, force: true }),
          catch: (cause) => cause
        }),
        { times: 3 }
      ).pipe(
        Effect.catch((cause) => Effect.logWarning(`Could not clean up backup staging directory ${staging}`, cause))
      )
  ).pipe(
    // The native SQLite copy does not support cancellation. Wait for it before cleaning up.
    Effect.uninterruptible,
    Effect.catch((cause) => {
      const detail = safeSystemCode(cause, false)
      return Effect.die(
        new DatabaseStartupError(
          `Could not create the pre-migration database backup in ${backupDir} (${from} to ${to})${detail ? `: ${detail}` : ""}. No migrations ran. Check free disk space and directory permissions before restarting.`,
          { cause }
        )
      )
    })
  )
  yield* Effect.logInfo(`Created pre-migration database backup ${destination} (${from} to ${to}).`)
})
