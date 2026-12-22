// What the other storage operations share of the script journal (spec/JAVASCRIPT.md §7): closing
// a script whose run ended, copying scripts with the version that keeps them, and finding the calls
// a script made from its outer call id. The journal's own operations: scriptJournalOps.ts.
import {
  SCRIPT_CALL_PREFIX,
  SCRIPT_LIMITS,
  type ScriptError,
  type ScriptOutcome,
  type ScriptOutput,
  type ScriptRecovery,
  type ScriptResult
} from "@dreamspan/shared/scriptJournal.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { toolData } from "../agent/toolData.ts"
import { cloneDetails, closeFunctionUses, dropWaitingScratch } from "./scriptDetails.ts"
import { nextReceiptTime, recoveredOperationText } from "./operationReceipts.ts"

type Sql = SqlClient.SqlClient

export interface ScriptRow {
  readonly id: string
  readonly chat_id: string
  readonly rollout_id: string
  readonly rollout_status: string
  readonly outer_call_id: string
  readonly scope: string | null
  readonly receipt_id: string
  readonly source_hash: string
  readonly status: string
  readonly starts: number
  readonly started_at: number | null
  readonly retained_bytes: number
}

export interface ScriptCallRow {
  readonly script_id: string
  readonly ordinal: number
  readonly call_id: string
  readonly receipt_id: string
  readonly tool: string
  readonly recovery: ScriptRecovery
  readonly status: "issued" | "dispatched" | ScriptOutcome
  readonly output_hash: string | null
  readonly error_json: string | null
}

/** An id within its workflow stage, as receipts are kept. Applied once, where the row is written. */
export const scopedId = (scope: string | null, id: string) => (scope === null ? id : `${scope}:${id}`)

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, field]) => [key, sorted(field)])
        )
      : value

/** The same tool with the same arguments, whatever order their keys came in. */
export const callDigest = (tool: string, args: unknown) => sha256(JSON.stringify([tool, sorted(args ?? {})]))

/** Store a body once per chat, and answer the hash rows name it by. */
export const putPayload = Effect.fnUntraced(function* (sql: Sql, chatId: string, value: unknown) {
  const json = JSON.stringify(value) ?? "null"
  const hash = sha256(json)
  yield* sql`INSERT INTO script_payloads ${sql.insert({ chat_id: chatId, hash, json })} ON CONFLICT DO NOTHING`
  return hash
})

export const readPayloads = Effect.fnUntraced(function* (sql: Sql, chatId: string, hashes: ReadonlyArray<string>) {
  if (hashes.length === 0) return new Map<string, unknown>()
  const rows = yield* sql<{ hash: string; json: string }>`SELECT hash, json FROM script_payloads
    WHERE chat_id = ${chatId} AND hash IN (SELECT value FROM json_each(${JSON.stringify([...new Set(hashes)])}))`
  return new Map(rows.map((row) => [row.hash, JSON.parse(row.json) as unknown]))
})

/** The start of a text, never ending in half a character. */
const excerpt = (text: string, max: number = SCRIPT_LIMITS.excerptChars) =>
  text.length <= max ? text : text.slice(0, max).replace(/[\ud800-\udbff]$/u, "")

/** An output as the journal keeps it, within the call's own limit and what the script has left. */
const boundedOutput = (output: ScriptOutput, retained: number) => {
  const bytes = Buffer.byteLength(JSON.stringify(output))
  if (bytes <= SCRIPT_LIMITS.outputBytes && retained + bytes <= SCRIPT_LIMITS.retainedBytes)
    return { output, bytes, truncated: false }
  const kept = { text: excerpt(output.text) }
  return { output: kept, bytes: Buffer.byteLength(JSON.stringify(kept)), truncated: true }
}

interface CallEvidence {
  readonly status: ScriptOutcome
  readonly output?: ScriptOutput
  readonly error?: ScriptError
}

/**
 * What storage proves about a call nobody settled. A receipt always wins: the change it records
 * was made. After that only a write that would have left one, or a ledger of what was sent, can
 * show that nothing happened; anything else that was dispatched may have.
 */
export const callEvidence = Effect.fnUntraced(function* (
  sql: Sql,
  rolloutId: string,
  call: Pick<ScriptCallRow, "call_id" | "receipt_id" | "status" | "recovery">
) {
  const [receipt] = yield* sql<{ result_json: string; is_error: number }>`SELECT result_json, is_error
    FROM rollout_receipts WHERE rollout_id = ${rolloutId} AND tool_call_id = ${call.receipt_id}`
  if (receipt) {
    const text = recoveredOperationText(JSON.parse(receipt.result_json))
    return (receipt.is_error === 1
      ? { status: "failed", output: { text }, error: { code: "tool_error", message: excerpt(text, 500) } }
      : { status: "completed", output: { text } }) satisfies CallEvidence as CallEvidence
  }
  const stopped = (code: string, message: string): CallEvidence => ({ status: "cancelled", error: { code, message } })
  if (call.status === "issued") return stopped("not_started", "It wasn't started.")
  if (call.recovery === "read") return stopped("no_result", "It was still reading. Nothing changed.")
  if (call.recovery === "receipted") return stopped("not_applied", "It didn't finish. Nothing changed.")
  if (call.recovery === "mcp") {
    const [sent] = yield* sql<{ status: string }>`SELECT status FROM mcp_calls
      WHERE rollout_id = ${rolloutId} AND tool_call_id IN (${call.call_id}, ${call.receipt_id})
      ORDER BY started_at DESC, id DESC LIMIT 1`
    if (!sent) return stopped("not_sent", "It wasn't sent.")
    if (sent.status === "complete")
      return {
        status: "completed",
        output: { text: "The server answered, but the answer wasn't saved." }
      } satisfies CallEvidence as CallEvidence
    if (sent.status === "error")
      return {
        status: "failed",
        error: { code: "server_error", message: "The server answered with an error." }
      } satisfies CallEvidence as CallEvidence
  }
  return {
    status: "unknown",
    error: { code: "uncertain", message: "It may already have happened. Check before doing it again." }
  } satisfies CallEvidence as CallEvidence
})

/** Record one open call's outcome. The caller holds the transaction and checked that it is open. */
export const writeOutcome = Effect.fnUntraced(function* (
  sql: Sql,
  script: Pick<ScriptRow, "id" | "chat_id">,
  call: Pick<ScriptCallRow, "ordinal">,
  outcome: CallEvidence & {
    readonly truncated?: boolean
    readonly media?: ReadonlyArray<string>
    readonly loads?: ReadonlyArray<string>
  },
  now: number
) {
  let hash: string | null = null
  let truncated = outcome.truncated === true
  if (outcome.output) {
    const [run] = yield* sql<{ retained_bytes: number }>`SELECT retained_bytes FROM script_runs WHERE id = ${script.id}`
    const kept = boundedOutput(outcome.output, run!.retained_bytes)
    hash = yield* putPayload(sql, script.chat_id, kept.output)
    truncated ||= kept.truncated
    yield* sql`UPDATE script_runs SET retained_bytes = retained_bytes + ${kept.bytes} WHERE id = ${script.id}`
  }
  yield* sql`UPDATE script_calls SET status = ${outcome.status}, output_hash = ${hash}, truncated = ${truncated ? 1 : 0},
      error_json = ${outcome.error ? JSON.stringify(outcome.error) : null},
      media_json = ${JSON.stringify(outcome.media ?? [])}, loads_json = ${JSON.stringify(outcome.loads ?? [])},
      dispatched_at = coalesce(dispatched_at, ${outcome.status === "completed" || outcome.status === "unknown" ? now : null}),
      ended_at = ${now}
    WHERE script_id = ${script.id} AND ordinal = ${call.ordinal}`
})

/** Settle every open call of a script from what storage proves, and withdraw its open questions. */
const reconcileCalls = Effect.fnUntraced(function* (sql: Sql, script: ScriptRow, now: number) {
  const open = yield* sql<ScriptCallRow>`SELECT * FROM script_calls
    WHERE script_id = ${script.id} AND ended_at IS NULL ORDER BY ordinal`
  for (const call of open) {
    // An answer given to a script that's gone is no permission for anything else.
    yield* sql`UPDATE tool_approvals SET status = 'cancelled'
      WHERE rollout_id = ${script.rollout_id} AND tool_call_id = ${call.call_id} AND status = 'pending'`
    yield* writeOutcome(sql, script, call, yield* callEvidence(sql, script.rollout_id, call), now)
  }
})

const LISTED = 40
const ROLL = "roll_dice"

/** What the model is told instead of the script's own result: what it did, and what isn't known. */
const interruptionText = Effect.fnUntraced(function* (sql: Sql, script: ScriptRow, stopped: boolean) {
  const calls = yield* sql<ScriptCallRow>`SELECT * FROM script_calls WHERE script_id = ${script.id} ORDER BY ordinal`
  const notice = `The script ${stopped ? "was stopped" : "was interrupted"} before it returned. It won't run again by itself.`
  if (calls.length === 0) return `${notice} It had not used any tool.`
  const outputs = yield* readPayloads(
    sql,
    script.chat_id,
    calls.flatMap((call) => (call.output_hash === null ? [] : [call.output_hash]))
  )
  const line = (call: ScriptCallRow) => {
    const output = call.output_hash === null ? undefined : (outputs.get(call.output_hash) as ScriptOutput | undefined)
    const error = call.error_json === null ? undefined : (JSON.parse(call.error_json) as ScriptError)
    const text = (output?.text ?? error?.message ?? "").replace(/\s*\n\s*/g, " · ").trim()
    return `- ${call.tool} (${call.call_id})${text ? `: ${excerpt(text, 300)}` : ""}`
  }
  const group = (title: string, rows: ReadonlyArray<ScriptCallRow>) =>
    rows.length === 0
      ? []
      : [
          `${title}:`,
          ...rows.slice(0, LISTED).map(line),
          ...(rows.length > LISTED ? [`- and ${rows.length - LISTED} more`] : [])
        ]
  const done = calls.filter((call) => call.status === "completed")
  const reads = done.filter((call) => call.recovery === "read" && call.tool !== ROLL)
  const count = (status: ScriptOutcome) => calls.filter((call) => call.status === status).length
  const cancelled = count("cancelled")
  const unknown = calls.filter((call) => call.status === "unknown")
  const body = [
    ...group("May have happened", unknown),
    ...group(
      "Done, and still in effect",
      done.filter((call) => call.recovery !== "read")
    ),
    ...group(
      "Rolls",
      done.filter((call) => call.tool === ROLL)
    ),
    ...group(
      "Failed or refused",
      calls.filter((call) => call.status === "failed" || call.status === "refused")
    ),
    ...(reads.length ? [`Lookups finished: ${reads.length}`] : []),
    ...(cancelled ? [`Not done: ${cancelled}`] : [])
  ].join("\n")
  const next = unknown.length
    ? "Don't repeat what is done. Check what may have happened before doing it again."
    : "Don't repeat what is done."
  return `${notice} ${next}\n${toolData(body)}`
})

/** Write the outer call's result and its receipt together, so a Resume replays exactly this text. */
export const closeScript = Effect.fnUntraced(function* (
  sql: Sql,
  script: ScriptRow,
  end: {
    readonly status: "completed" | "failed" | "stopped" | "interrupted"
    readonly result: ScriptResult
    readonly error?: ScriptError
    readonly media?: ReadonlyArray<string>
    readonly counters?: Readonly<Record<string, number>>
  },
  now: number
) {
  yield* closeFunctionUses(sql, script.id, now)
  if (end.status !== "completed") yield* dropWaitingScratch(sql, script.id)
  yield* sql`UPDATE script_runs SET status = ${end.status}, ended_at = ${now},
      result_hash = ${yield* putPayload(sql, script.chat_id, end.result.text)}, is_error = ${end.result.isError ? 1 : 0},
      error_json = ${end.error ? JSON.stringify(end.error) : null}, media_json = ${JSON.stringify(end.media ?? [])},
      counters_json = ${JSON.stringify(end.counters ?? {})}
    WHERE id = ${script.id}`
  yield* sql`INSERT INTO rollout_receipts ${sql.insert({
    rollout_id: script.rollout_id,
    tool_call_id: script.receipt_id,
    result_json: JSON.stringify(end.result.text),
    is_error: end.result.isError ? 1 : 0,
    created_at: yield* nextReceiptTime(sql, script.rollout_id)
  })}`
})

/** End a script without its own result: settle its calls and tell the model what they did. */
export const interruptScript = Effect.fnUntraced(function* (sql: Sql, script: ScriptRow, stopped: boolean) {
  const now = Date.now()
  yield* reconcileCalls(sql, script, now)
  const result = { text: yield* interruptionText(sql, script, stopped), isError: true }
  yield* closeScript(sql, script, { status: stopped ? "stopped" : "interrupted", result }, now)
  return result
})

export const scriptColumns = (sql: Sql) => sql`SELECT s.id, r.chat_id, s.rollout_id, r.status AS rollout_status,
    s.outer_call_id, s.scope, s.receipt_id, s.source_hash, s.status, s.starts, s.started_at, s.retained_bytes
  FROM script_runs s JOIN rollouts r ON r.id = s.rollout_id`

/**
 * Settle what an ended run left open. A script that lost its helper before any call stays open and
 * may start once more; every other one is closed with an interruption result. Nothing is run and
 * nothing is sent. A run still going is left alone.
 */
export const reconcileScripts = Effect.fnUntraced(function* (sql: Sql, rolloutId: string) {
  const open = yield* sql<ScriptRow & { calls: number }>`SELECT t.*,
      (SELECT count(*) FROM script_calls c WHERE c.script_id = t.id) AS calls
    FROM (${scriptColumns(sql)} WHERE s.rollout_id = ${rolloutId} AND s.status = 'running'
      AND r.status NOT IN ('created', 'running')) t ORDER BY t.id`
  const restartable: Array<{ readonly outerCallId: string; readonly receiptId: string }> = []
  for (const script of open)
    if (canRestart(script, script.calls))
      restartable.push({ outerCallId: script.outer_call_id, receiptId: script.receipt_id })
    else yield* interruptScript(sql, script, script.rollout_status === "stopped")
  return { closed: open.length - restartable.length, restartable }
})

/** The frozen source may start again only when nothing it asked for can have happened. */
export const canRestart = (script: Pick<ScriptRow, "starts" | "started_at">, calls: number) =>
  calls === 0 && (script.started_at === null || script.starts < SCRIPT_LIMITS.starts)

/**
 * Copy the scripts a new version keeps, each whole: its record, its calls and, for `receipts`,
 * the receipts that answer the outer call and prove each child's change. Call ids stay the same, as a
 * kept receipt's does; `source_script_id` links the copy to its record. Answers the calls copied,
 * which count as kept wherever the outer call does.
 */
export const cloneScripts = Effect.fnUntraced(function* (
  sql: Sql,
  input: {
    readonly sourceRolloutId: string
    readonly targetRolloutId: string
    readonly keep: (receiptId: string) => boolean
    readonly receipts: boolean
  }
) {
  yield* reconcileScripts(sql, input.sourceRolloutId)
  // A script a live run is still running belongs to that run alone.
  const scripts = (yield* sql<{ id: string; receipt_id: string }>`SELECT s.id, s.receipt_id
    FROM script_runs s JOIN rollouts r ON r.id = s.rollout_id
    WHERE s.rollout_id = ${input.sourceRolloutId}
      AND NOT (s.status = 'running' AND r.status IN ('created', 'running'))
    ORDER BY s.id`).filter((script) => input.keep(script.receipt_id))
  for (const script of scripts) {
    const id = uuidv7()
    // An open copy waits for its one restart: it hasn't started in this run.
    yield* sql`INSERT INTO script_runs (id, rollout_id, source_script_id, outer_call_id, scope, receipt_id, api_version,
        source_hash, source_bytes, status, starts, result_hash, is_error, error_json, media_json, counters_json,
        retained_bytes, created_at, started_at, ended_at)
      SELECT ${id}, ${input.targetRolloutId}, id, outer_call_id, scope, receipt_id, api_version,
        source_hash, source_bytes, status, starts, result_hash, is_error, error_json, media_json, counters_json,
        retained_bytes, created_at, CASE WHEN status = 'running' THEN NULL ELSE started_at END, ended_at
      FROM script_runs WHERE id = ${script.id}`
    yield* sql`INSERT INTO script_calls (script_id, ordinal, call_id, receipt_id, tool, recovery, status, digest, args_hash,
        args_bytes, output_hash, truncated, error_json, media_json, loads_json, issued_at, dispatched_at, ended_at)
      SELECT ${id}, ordinal, call_id, receipt_id, tool, recovery, status, digest, args_hash,
        args_bytes, output_hash, truncated, error_json, media_json, loads_json, issued_at, dispatched_at, ended_at
      FROM script_calls WHERE script_id = ${script.id}`
    yield* cloneDetails(sql, script.id, id)
    if (input.receipts)
      yield* sql`INSERT OR IGNORE INTO rollout_receipts (rollout_id, tool_call_id, result_json, is_error, created_at)
        SELECT ${input.targetRolloutId}, t.tool_call_id, t.result_json, t.is_error, t.created_at FROM rollout_receipts t
        WHERE t.rollout_id = ${input.sourceRolloutId} AND (t.tool_call_id = ${script.receipt_id}
          OR t.tool_call_id IN (SELECT receipt_id FROM script_calls WHERE script_id = ${script.id}))`
  }
  return yield* scriptCallsOf(
    sql,
    scripts.map((script) => script.id)
  )
})

/** The calls the given scripts made, in the order they were issued. */
const scriptCallsOf = (sql: Sql, scriptIds: ReadonlyArray<string>) =>
  scriptIds.length === 0
    ? Effect.succeed([])
    : sql<{ call_id: string; receipt_id: string }>`SELECT call_id, receipt_id FROM script_calls
        WHERE script_id IN (SELECT value FROM json_each(${JSON.stringify(scriptIds)})) ORDER BY script_id, ordinal`

/**
 * What a version that drops outer calls drops with them: the calls each of their scripts made, the
 * subagent runs those calls started, and the images they attached to the message.
 */
export const droppedScriptWork = Effect.fnUntraced(function* (
  sql: Sql,
  drops: ReadonlyArray<{ readonly rolloutId: string; readonly receiptIds?: ReadonlyArray<string> }>
) {
  const receipts: Array<{ readonly rolloutId: string; readonly receiptId: string }> = []
  const subagents: Array<string> = []
  const media: Array<string> = []
  for (const drop of drops) {
    const rows = yield* sql<{ call_id: string; receipt_id: string; media: unknown }>`SELECT c.call_id, c.receipt_id,
        CASE WHEN c.tool = 'attach_image' AND c.status = 'completed' THEN json_extract(p.json, '$.media_id') END AS media
      FROM script_runs s JOIN rollouts r ON r.id = s.rollout_id JOIN script_calls c ON c.script_id = s.id
      LEFT JOIN script_payloads p ON p.chat_id = r.chat_id AND p.hash = c.args_hash
      WHERE s.rollout_id = ${drop.rolloutId}
        ${drop.receiptIds === undefined ? sql`` : sql`AND s.receipt_id IN (SELECT value FROM json_each(${JSON.stringify(drop.receiptIds)}))`}`
    if (rows.length === 0) continue
    for (const row of rows) {
      receipts.push({ rolloutId: drop.rolloutId, receiptId: row.receipt_id })
      if (typeof row.media === "string") media.push(row.media.trim())
    }
    const started = yield* sql<{ id: string }>`SELECT id FROM rollouts WHERE spawned_by_rollout_id = ${drop.rolloutId}
      AND spawned_by_call_id IN (SELECT value FROM json_each(${JSON.stringify(rows.map((row) => row.call_id))}))`
    subagents.push(...started.map((run) => run.id))
  }
  return { receipts, subagents, media }
})

/**
 * The calls made by the scripts behind `outerCalls` in a run, each with the outer call that holds
 * it. Child ids are read from the journal, never taken apart. Ids are the provider's own, so a
 * caller with several stages sharing a run passes the calls it means and gets those of every
 * stage that used the id.
 */
export const childCalls = Effect.fnUntraced(function* (sql: Sql, rolloutId: string, outerCalls: Iterable<string>) {
  const wanted = [...new Set(outerCalls)]
  if (wanted.length === 0) return []
  return yield* sql<{ outer: string; call: string; receipt: string }>`SELECT s.outer_call_id AS outer,
      c.call_id AS call, c.receipt_id AS receipt
    FROM script_runs s JOIN script_calls c ON c.script_id = s.id
    WHERE s.rollout_id = ${rolloutId} AND s.outer_call_id IN (SELECT value FROM json_each(${JSON.stringify(wanted)}))
    ORDER BY s.id, c.ordinal`
})

/** Which of `callIds` a script kept in this run made. */
export const keptScriptCalls = Effect.fnUntraced(function* (
  sql: Sql,
  rolloutId: string,
  callIds: ReadonlyArray<string>
) {
  const wanted = callIds.filter((id) => id.startsWith(SCRIPT_CALL_PREFIX))
  if (wanted.length === 0) return new Set<string>()
  const rows = yield* sql<{ call_id: string }>`SELECT c.call_id FROM script_calls c
    JOIN script_runs s ON s.id = c.script_id
    WHERE s.rollout_id = ${rolloutId} AND c.call_id IN (SELECT value FROM json_each(${JSON.stringify(wanted)}))`
  return new Set(rows.map((row) => row.call_id))
})
