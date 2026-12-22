// What the script journal's operations share of a script's details (spec/JAVASCRIPT.md §§4, 7–9):
// saving them with its end, closing and copying its function calls, and reading them back. The
// details' own operations: scriptDetailOps.ts.
import {
  type ScratchReport,
  type ScratchReset,
  SCRIPT_DETAIL_LIMITS,
  type ScriptDetails,
  type ScriptEndDetails
} from "@dreamspan/shared/scriptDetails.ts"
import { ScriptRefused } from "@dreamspan/shared/scriptJournal.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"

type Sql = SqlClient.SqlClient

/** Console lines as kept: whole ones while they fit, then the start of one, never half a character. */
const boundedLogs = (lines: ReadonlyArray<string>) => {
  const logs: Array<string> = []
  let left: number = SCRIPT_DETAIL_LIMITS.logBytes
  for (const line of lines) {
    if (logs.length === SCRIPT_DETAIL_LIMITS.logLines) return { logs, truncated: true }
    const bytes = Buffer.from(line)
    if (bytes.length > left) {
      let end = left
      while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
      if (end > 0) logs.push(bytes.toString("utf8", 0, end))
      return { logs, truncated: true }
    }
    logs.push(line)
    left -= bytes.length
  }
  return { logs, truncated: false }
}

/**
 * Save what the host reports of an open script. Its scratch changes are published only after its
 * result is stored, so `committed` is refused here, and changes that waited are dropped with a
 * script that didn't succeed. What is left out keeps what an earlier save gave.
 */
export const saveDetails = Effect.fnUntraced(function* (
  sql: Sql,
  scriptId: string,
  details: ScriptEndDetails | undefined,
  succeeded: boolean
) {
  if (details?.scratch?.outcome === "committed")
    return yield* new ScriptRefused({
      reason: "unsettled",
      message: "Record the script's result before its scratch changes are kept."
    })
  if (details?.logs === undefined && details?.scratch === undefined) return
  const kept = details.logs === undefined ? undefined : boundedLogs(details.logs)
  const scratch: ScratchReport | undefined =
    details.scratch?.outcome === "pending" && !succeeded
      ? { ...details.scratch, outcome: "discarded", discarded: "failed" }
      : details.scratch
  yield* sql`INSERT INTO script_details (script_id) VALUES (${scriptId}) ON CONFLICT DO NOTHING`
  if (kept)
    yield* sql`UPDATE script_details SET logs_json = ${JSON.stringify(kept.logs)}, logs_truncated = ${kept.truncated ? 1 : 0}
      WHERE script_id = ${scriptId}`
  if (scratch)
    yield* sql`UPDATE script_details SET scratch_json = ${JSON.stringify(scratch)} WHERE script_id = ${scriptId}`
})

/** End the function calls a script left open, with the script. */
export const closeFunctionUses = (sql: Sql, scriptId: string, now: number) =>
  sql`UPDATE script_function_uses SET status = 'interrupted', ended_at = ${now}
    WHERE script_id = ${scriptId} AND ended_at IS NULL`

/** The depth of a function call that is still running, or a refusal. */
export const openFrame = Effect.fnUntraced(function* (sql: Sql, scriptId: string, frame: number) {
  const [use] = yield* sql<{ depth: number }>`SELECT depth FROM script_function_uses
    WHERE script_id = ${scriptId} AND ordinal = ${frame} AND ended_at IS NULL`
  return use?.depth ?? (yield* new ScriptRefused({ reason: "not_running", message: "This function has ended." }))
})

/** Record which function's code asked for a call, with the call itself, so its question can show it. */
export const linkCall = Effect.fnUntraced(function* (sql: Sql, scriptId: string, ordinal: number, frame: number) {
  yield* openFrame(sql, scriptId, frame)
  yield* sql`INSERT INTO script_call_functions ${sql.insert({ script_id: scriptId, call_ordinal: ordinal, use_ordinal: frame })}`
})

/** Copy an ended script's details with it. One that waits for its restart begins without any. */
export const cloneDetails = Effect.fnUntraced(function* (sql: Sql, sourceId: string, targetId: string) {
  const ended = sql`EXISTS (SELECT 1 FROM script_runs WHERE id = ${sourceId} AND status <> 'running')`
  yield* sql`INSERT INTO script_details (script_id, logs_json, logs_truncated, scratch_json, functions_truncated)
    SELECT ${targetId}, logs_json, logs_truncated, scratch_json, functions_truncated
    FROM script_details WHERE script_id = ${sourceId} AND ${ended}`
  yield* sql`INSERT INTO script_scratch_outcomes (script_id, outcome, discarded, created_at)
    SELECT ${targetId}, outcome, discarded, created_at FROM script_scratch_outcomes WHERE script_id = ${sourceId} AND ${ended}`
  yield* sql`INSERT INTO script_scratch_resets (script_id, seq, reason, keys, created_at)
    SELECT ${targetId}, seq, reason, keys, created_at FROM script_scratch_resets WHERE script_id = ${sourceId} AND ${ended}`
  yield* sql`INSERT INTO script_function_uses (script_id, ordinal, parent_ordinal, depth, name, function_id, revision_id,
      status, error_json, calls_before, started_at, ended_at)
    SELECT ${targetId}, ordinal, parent_ordinal, depth, name, function_id, revision_id,
      status, error_json, calls_before, started_at, ended_at
    FROM script_function_uses WHERE script_id = ${sourceId} AND ${ended} ORDER BY ordinal`
  yield* sql`INSERT INTO script_call_functions (script_id, call_ordinal, use_ordinal)
    SELECT ${targetId}, call_ordinal, use_ordinal FROM script_call_functions WHERE script_id = ${sourceId} AND ${ended}`
})

/** The details of the given scripts of one run. `live`: that run is still going. */
export const readDetails = Effect.fnUntraced(function* (sql: Sql, scriptIds: ReadonlyArray<string>, live: boolean) {
  const own = sql`script_id IN (SELECT value FROM json_each(${JSON.stringify(scriptIds)}))`
  const saved = yield* sql<{
    script_id: string
    logs_json: string
    logs_truncated: number
    scratch_json: string | null
    functions_truncated: number
  }>`SELECT * FROM script_details WHERE ${own}`
  const outcomes = yield* sql<{
    script_id: string
    outcome: "committed" | "discarded"
    discarded: ScratchReport["discarded"] | null
    created_at: number
  }>`SELECT * FROM script_scratch_outcomes WHERE ${own}`
  const resets = yield* sql<{
    script_id: string
    reason: ScratchReset["reason"]
    keys: number | null
    created_at: number
  }>`SELECT * FROM script_scratch_resets WHERE ${own} ORDER BY script_id, seq`
  const uses = yield* sql<{
    script_id: string
    ordinal: number
    parent_ordinal: number | null
    depth: number
    name: string
    function_id: string
    revision_id: string
    status: ScriptDetails["functions"][number]["status"]
    error_json: string | null
    calls_before: number
    started_at: number
    ended_at: number | null
    call_ids: string
  }>`SELECT u.*, (SELECT json_group_array(c.call_id ORDER BY c.ordinal) FROM script_call_functions l
      JOIN script_calls c ON c.script_id = l.script_id AND c.ordinal = l.call_ordinal
      WHERE l.script_id = u.script_id AND l.use_ordinal = u.ordinal) AS call_ids
    FROM script_function_uses u WHERE ${own} ORDER BY u.script_id, u.ordinal`

  const byScript = Map.groupBy(uses, (use) => use.script_id)
  return new Map(
    scriptIds.map((id): readonly [string, ScriptDetails] => {
      const row = saved.find((each) => each.script_id === id)
      const settled = outcomes.find((each) => each.script_id === id)
      const report = row?.scratch_json ? (JSON.parse(row.scratch_json) as ScratchReport) : null
      return [
        id,
        {
          logs: row ? (JSON.parse(row.logs_json) as ReadonlyArray<string>) : [],
          logsTruncated: row?.logs_truncated === 1,
          scratch:
            report && settled
              ? {
                  ...report,
                  outcome: settled.outcome,
                  ...(settled.discarded ? { discarded: settled.discarded } : {})
                }
              : report,
          scratchSettledAt: settled?.created_at ?? null,
          scratchResets: resets
            .filter((each) => each.script_id === id)
            .map(({ reason, keys, created_at }) => ({ reason, keys, at: created_at })),
          functions: (byScript.get(id) ?? []).map((use) => ({
            frame: use.ordinal,
            parent: use.parent_ordinal,
            depth: use.depth,
            name: use.name,
            functionId: use.function_id,
            revisionId: use.revision_id,
            status: use.status === "running" && !live ? "interrupted" : use.status,
            error: use.error_json === null ? null : (JSON.parse(use.error_json) as { code: string; message: string }),
            callsBefore: use.calls_before,
            callIds: JSON.parse(use.call_ids) as ReadonlyArray<string>,
            startedAt: use.started_at,
            endedAt: use.ended_at
          })),
          functionsTruncated: row?.functions_truncated === 1
        }
      ]
    })
  )
})
