// Called only by the writer's startup migrations, before readers or write handlers start.
import { randomUUID } from "node:crypto"
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Predicate, Schedule } from "effect"
import { DatabaseStartupError, safeSystemCode, SnapshotVerificationError } from "./startupError.ts"

const WINDOWS_LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"])
const SQLITE_BUSY_CODES = new Set([5, 6])

/** Default number of completed pre-migration backups kept on disk when free space allows. */
export const DEFAULT_RETAINED_BACKUPS = 2

const COMPLETED_BACKUP_PATTERN = /^pre-migration-\d+-to-\d+-(\d{8}T\d{6}\.\d{3}Z)-[0-9a-f-]+\.db$/
const STAGING_DIR_PREFIX = ".pre-migration-"
const MIN_BACKUP_HEADROOM_BYTES = 16 * 1024 * 1024
const BACKUP_HEADROOM_RATIO = 0.05

interface BackupMaintenanceOptions {
  readonly retain?: number
  readonly getFreeBytes?: (dir: string) => number | undefined
}

interface CompletedBackupEntry {
  readonly name: string
  readonly timestamp: string
  readonly path: string
}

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

const formatBytes = (bytes: number): string => {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

const backupPaths = (filename: string) => {
  const dataDir = dirname(resolve(filename))
  return { dataDir, backupDir: join(dataDir, "backups") }
}

const isExistingDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const safeFileSize = (path: string): number => {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

const availableDiskBytes = (path: string): number | undefined => {
  try {
    const stats = statfsSync(path)
    if (stats.bsize <= 0 || stats.blocks <= 0) return undefined
    const free = Number(stats.bavail) * Number(stats.bsize)
    return Number.isFinite(free) && free >= 0 ? free : undefined
  } catch {
    return undefined
  }
}

const listCompletedBackups = (backupDir: string): ReadonlyArray<CompletedBackupEntry> => {
  try {
    const entries = readdirSync(backupDir, { withFileTypes: true })
    const matched: Array<CompletedBackupEntry> = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const match = COMPLETED_BACKUP_PATTERN.exec(entry.name)
      if (match === null) continue
      matched.push({ name: entry.name, timestamp: match[1]!, path: join(backupDir, entry.name) })
    }
    return matched.sort((a, b) =>
      a.timestamp === b.timestamp ? b.name.localeCompare(a.name) : b.timestamp.localeCompare(a.timestamp)
    )
  } catch {
    return []
  }
}

const estimateBackupBytes = Effect.fnUntraced(function* (sqlite: SqliteClient.SqliteClient) {
  const dbFile = resolve(sqlite.config.filename)
  const fileBytes = safeFileSize(dbFile)
  const logicalBytes = yield* Effect.all([
    sqlite<{ page_count: number }>`PRAGMA page_count`,
    sqlite<{ page_size: number }>`PRAGMA page_size`
  ]).pipe(
    Effect.map(([counts, sizes]) => {
      const pages = counts[0]?.page_count ?? 0
      const pageSize = sizes[0]?.page_size ?? 0
      return pages > 0 && pageSize > 0 ? pages * pageSize : undefined
    }),
    Effect.catch(() => Effect.succeed(undefined))
  )
  const baseBytes =
    logicalBytes !== undefined ? Math.max(logicalBytes, fileBytes) : fileBytes + safeFileSize(`${dbFile}-wal`)
  const headroomBytes = Math.max(MIN_BACKUP_HEADROOM_BYTES, Math.ceil(baseBytes * BACKUP_HEADROOM_RATIO))
  return { baseBytes, neededBytes: baseBytes + headroomBytes }
})

const sweepStaleStagingDirs = Effect.fnUntraced(function* (backupDir: string) {
  let entries
  try {
    entries = readdirSync(backupDir, { withFileTypes: true })
  } catch (cause) {
    yield* Effect.logWarning(`Could not inspect backup directory ${backupDir} for stale staging directories`, cause)
    return 0
  }
  let removed = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(STAGING_DIR_PREFIX)) continue
    const dirPath = join(backupDir, entry.name)
    const ok = yield* retryWindowsLock(
      Effect.try({
        try: () => rmSync(dirPath, { recursive: true, force: true }),
        catch: (cause) => cause
      }),
      { times: 3 }
    ).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.logWarning(`Could not remove stale pre-migration backup staging directory ${dirPath}`, cause).pipe(
          Effect.as(false)
        )
      )
    )
    if (ok) removed++
  }
  if (removed > 0) {
    yield* Effect.logInfo(
      `Removed ${removed} stale pre-migration backup staging ${removed === 1 ? "directory" : "directories"} in ${backupDir}.`
    )
  }
  return removed
})

const pruneCompletedBackups = Effect.fnUntraced(function* (
  backupDir: string,
  options: {
    readonly retain: number
    readonly protectName?: string
    readonly targetFreeBytes?: number
    readonly getFreeBytes: (dir: string) => number | undefined
  }
) {
  const backups = listCompletedBackups(backupDir)
  if (backups.length === 0) return 0

  const ordered =
    options.protectName !== undefined
      ? [
          ...backups.filter((entry) => entry.name === options.protectName),
          ...backups.filter((entry) => entry.name !== options.protectName)
        ]
      : [...backups]
  const keep = Number.isFinite(options.retain) ? Math.max(1, Math.floor(options.retain)) : ordered.length
  const remaining = [...ordered]
  const failed = new Set<string>()
  let pruned = 0

  const removeFile = (path: string) =>
    retryWindowsLock(
      Effect.try({
        try: () => rmSync(path, { force: true }),
        catch: (cause) => cause
      }),
      { times: 3 }
    ).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.logWarning(`Could not prune old pre-migration database backup ${path}`, cause).pipe(Effect.as(false))
      )
    )

  // Always prune oldest backups first so newest snapshots survive partial cleanup errors.
  for (let i = remaining.length - 1; i >= keep; i--) {
    const entry = remaining[i]!
    if (entry.name === options.protectName) continue
    if (yield* removeFile(entry.path)) {
      remaining.splice(i, 1)
      pruned++
    } else {
      failed.add(entry.path)
    }
  }

  // If disk headroom is tight, prune older backups down to keeping at least the newest one.
  if (options.targetFreeBytes !== undefined) {
    for (let i = remaining.length - 1; i >= 1; i--) {
      const freeBytes = options.getFreeBytes(backupDir)
      if (freeBytes === undefined || freeBytes >= options.targetFreeBytes) break
      const entry = remaining[i]!
      if (entry.name === options.protectName || failed.has(entry.path)) continue
      if (yield* removeFile(entry.path)) {
        remaining.splice(i, 1)
        pruned++
      } else {
        failed.add(entry.path)
      }
    }
  }

  if (pruned > 0) {
    yield* Effect.logInfo(
      `Pruned ${pruned} old pre-migration database ${pruned === 1 ? "backup" : "backups"} in ${backupDir} (${remaining.length} kept).`
    )
  }
  return pruned
})

/**
 * Cleans up orphaned `.pre-migration-*` staging directories left by interrupted runs and enforces
 * bounded backup retention on up-to-date startups. Never creates `backups/` or touches unrelated files.
 */
export const maintainPreMigrationBackups = Effect.fnUntraced(function* (
  sqlite: SqliteClient.SqliteClient,
  options?: BackupMaintenanceOptions
) {
  if (sqlite.config.filename === ":memory:") return
  const { backupDir } = backupPaths(sqlite.config.filename)
  if (!isExistingDirectory(backupDir)) return
  yield* sweepStaleStagingDirs(backupDir)
  const { neededBytes } = yield* estimateBackupBytes(sqlite)
  yield* pruneCompletedBackups(backupDir, {
    retain: options?.retain ?? DEFAULT_RETAINED_BACKUPS,
    targetFreeBytes: neededBytes,
    getFreeBytes: options?.getFreeBytes ?? availableDiskBytes
  })
})

export const preMigrationBackup = Effect.fnUntraced(function* (
  sqlite: SqliteClient.SqliteClient,
  from: string,
  to: string,
  options?: BackupMaintenanceOptions
) {
  if (sqlite.config.filename === ":memory:") return

  const { dataDir, backupDir } = backupPaths(sqlite.config.filename)
  const getFreeBytes = options?.getFreeBytes ?? availableDiskBytes
  const retain = options?.retain ?? DEFAULT_RETAINED_BACKUPS
  const backupDirExists = existsSync(backupDir)
  const backupDirIsDir = backupDirExists && isExistingDirectory(backupDir)
  const { baseBytes, neededBytes } = yield* estimateBackupBytes(sqlite)

  if (backupDirIsDir) {
    yield* sweepStaleStagingDirs(backupDir)
    const beforePruneFree = getFreeBytes(backupDir)
    if (beforePruneFree !== undefined && beforePruneFree < neededBytes) {
      // Only delete older backups before taking the new one if free space is actually short,
      // and never delete the sole newest existing backup before the new snapshot is durable.
      yield* pruneCompletedBackups(backupDir, {
        retain: Number.POSITIVE_INFINITY,
        targetFreeBytes: neededBytes,
        getFreeBytes
      })
    }
  }

  // If `backups` exists as a non-directory (e.g. an obstructing file), let `mkdirSync` below
  // surface its normal EEXIST error rather than masking it with a space check.
  if (!backupDirExists || backupDirIsDir) {
    const probeDir = backupDirIsDir ? backupDir : dataDir
    const freeBytes = getFreeBytes(probeDir)
    if (freeBytes !== undefined && freeBytes < neededBytes) {
      return yield* Effect.die(
        new DatabaseStartupError(
          `Could not create the pre-migration database backup in ${backupDir} (${from} to ${to}): not enough free disk space (need ~${formatBytes(neededBytes)} for the ${formatBytes(baseBytes)} database, but only ${formatBytes(freeBytes)} is available). No migrations ran. Free up disk space or move older backups off this drive before restarting.`
        )
      )
    }
  }

  const timestamp = new Date().toISOString().replace(/[-:]/g, "")
  const fileName = `pre-migration-${from}-to-${to}-${timestamp}-${randomUUID()}.db`
  const destination = join(backupDir, fileName)

  yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        mkdirSync(backupDir, { recursive: true, mode: 0o700 })
        return mkdtempSync(join(backupDir, STAGING_DIR_PREFIX))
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

  yield* pruneCompletedBackups(backupDir, {
    retain,
    protectName: fileName,
    targetFreeBytes: neededBytes,
    getFreeBytes
  })
})
