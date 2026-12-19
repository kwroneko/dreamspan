// Safe, operator-facing diagnostics for database writer startup failures.
// serverLogs.ts strips Cause values so runtime errors can never leak user content or secrets.
// Startup refusals written by Dreamspan itself (migration ledger mismatches, pre-migration
// backup failures, schema breakage checks, missing RPC handlers) contain only server-authored
// copy, migration IDs, backup paths, and OS/SQLite error codes.
import { Cause, Predicate } from "effect"

/** An intentional, server-authored startup refusal safe to print verbatim in server logs. */
export class DatabaseStartupError extends Error {
  readonly _tag = "DatabaseStartupError" as const
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "DatabaseStartupError"
  }
}

const isDatabaseStartupError = (value: unknown): value is DatabaseStartupError =>
  value instanceof DatabaseStartupError ||
  (Predicate.isObject(value) &&
    "_tag" in value &&
    value._tag === "DatabaseStartupError" &&
    "message" in value &&
    typeof value.message === "string")

/** Snapshot integrity/journal verification failure written by preMigrationBackup. */
export class SnapshotVerificationError extends Error {
  readonly _tag = "SnapshotVerificationError" as const
  constructor(message: string) {
    super(message)
    this.name = "SnapshotVerificationError"
  }
}

const isSnapshotVerificationError = (value: unknown): value is SnapshotVerificationError =>
  value instanceof SnapshotVerificationError ||
  (Predicate.isObject(value) &&
    "_tag" in value &&
    value._tag === "SnapshotVerificationError" &&
    "message" in value &&
    typeof value.message === "string")

const stringProp = (value: unknown, key: string): string | undefined =>
  Predicate.isObject(value) && key in value && typeof (value as Record<string, unknown>)[key] === "string"
    ? ((value as Record<string, unknown>)[key] as string)
    : undefined

const numberProp = (value: unknown, key: string): number | undefined =>
  Predicate.isObject(value) && key in value && typeof (value as Record<string, unknown>)[key] === "number"
    ? ((value as Record<string, unknown>)[key] as number)
    : undefined

const objectProp = (value: unknown, key: string): Record<string, unknown> | undefined =>
  Predicate.isObject(value) && key in value && Predicate.isObject((value as Record<string, unknown>)[key])
    ? ((value as Record<string, unknown>)[key] as Record<string, unknown>)
    : undefined

/** Safe OS / SQLite error metadata (codes, syscalls, SQLite errstr) — never arbitrary message text. */
export const safeSystemCode = (value: unknown, includeSqliteMessage = false, depth = 0): string | undefined => {
  if (depth > 8 || !Predicate.isObject(value)) return undefined
  if (isSnapshotVerificationError(value)) return value.message

  // Unwrap Effect SqlError -> reason -> native node:sqlite error
  if (stringProp(value, "_tag") === "SqlError") {
    const reason = objectProp(value, "reason")
    const op = stringProp(reason, "operation")
    const reasonTag = stringProp(reason, "_tag")
    const inner = reason ? safeSystemCode(reason.cause, includeSqliteMessage, depth + 1) : undefined
    const head = op ? `SQLite ${op}` : "SQLite"
    const parts = [reasonTag, inner].filter((part): part is string => part !== undefined && part !== "")
    return parts.length > 0 ? `${head}: ${parts.join(", ")}` : head
  }

  const errcode = numberProp(value, "errcode")
  const errstr = stringProp(value, "errstr")
  const code = stringProp(value, "code")
  const syscall = stringProp(value, "syscall")
  if (errcode !== undefined) {
    const msg = includeSqliteMessage ? stringProp(value, "message") : undefined
    const base = `${code ?? "SQLITE"} ${errcode}${errstr ? ` (${errstr})` : ""}`
    return msg && msg !== errstr ? `${base}: ${msg.slice(0, 240)}` : base
  }
  if (code !== undefined) {
    return syscall ? `${code} on ${syscall}` : code
  }
  if ("cause" in value && value.cause !== undefined && value.cause !== value) {
    return safeSystemCode(value.cause, includeSqliteMessage, depth + 1)
  }
  return undefined
}

const isMigrationError = (value: unknown): value is { readonly message: string; readonly cause?: unknown } =>
  Predicate.isObject(value) &&
  stringProp(value, "_tag") === "MigrationError" &&
  typeof (value as { message?: unknown }).message === "string"

/**
 * Produces a safe first-argument log description when a database worker stops.
 * - Server-authored `DatabaseStartupError` and `MigrationError` messages are surfaced verbatim
 *   alongside safe OS/SQLite codes.
 * - Typed `SqlError` failures surface only SQLite operation/reason/errcode metadata.
 * - Any unknown defect surfaces only its error `name` and OS/SQLite code — NEVER `error.message`
 *   or stack frames — so user content or secrets can never leak into server logs.
 */
export const describeWorkerStop = (prefix: string, cause: Cause.Cause<unknown>): string => {
  for (const reason of cause.reasons) {
    if (Cause.isDieReason(reason)) {
      const { defect } = reason
      if (isDatabaseStartupError(defect)) return `${prefix}: ${defect.message}`
      if (isMigrationError(defect)) {
        const detail = safeSystemCode(defect.cause, true)
        return detail ? `${prefix}: ${defect.message} (${detail})` : `${prefix}: ${defect.message}`
      }
      const sys = safeSystemCode(defect, false)
      const name = defect instanceof Error ? defect.name : undefined
      if (name && sys) return `${prefix} (${name}: ${sys})`
      if (sys) return `${prefix} (${sys})`
      if (name) return `${prefix} (${name})`
    }
  }
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason)) {
      const sys = safeSystemCode(reason.error, false)
      if (sys) return `${prefix}: ${sys}`
    }
  }
  return prefix
}

export const describeWriterStop = (cause: Cause.Cause<unknown>): string =>
  describeWorkerStop("Database writer stopped", cause)
