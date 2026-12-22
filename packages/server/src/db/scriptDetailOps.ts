// Operations on a script's details (spec/JAVASCRIPT.md §§7–9), beside the journal's own
// (scriptJournalOps.ts): its stored-function calls as they happen, and its scratch once its result
// is stored. Each is one transaction and checks that the run is the user's.
import { SCRIPT_DETAIL_LIMITS } from "@dreamspan/shared/scriptDetails.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { NotFound, type WriteOps } from "./ops.ts"
import { closeFunctionUses, keptCopies, openFrame, saveDetails } from "./scriptDetails.ts"
import { callCount, live, ownedRun, ownedScript, refuse } from "./scriptJournalOps.ts"
import { transaction } from "./tx.ts"

export const makeScriptDetailWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    StartScriptFunction: ({ userId, scriptId, parent, name, functionId, revisionId }) =>
      Effect.gen(function* () {
        const script = yield* ownedScript(sql, userId, scriptId)
        if (script.status !== "running" || script.started_at === null || !live(script.rollout_status))
          return yield* refuse("not_running", "This script has ended.")
        const depth = parent === null ? 1 : (yield* openFrame(sql, scriptId, parent)) + 1
        if (depth > SCRIPT_DETAIL_LIMITS.functionDepth)
          return yield* refuse(
            "limit",
            `Functions can call each other at most ${SCRIPT_DETAIL_LIMITS.functionDepth} deep.`
          )
        const [{ n: ordinal }] = (yield* sql<{ n: number }>`SELECT count(*) AS n FROM script_function_uses
          WHERE script_id = ${scriptId}`) as [{ n: number }]
        // Refused rather than run unrecorded: its calls would lose their revision, depth and origin.
        if (ordinal >= SCRIPT_DETAIL_LIMITS.functions)
          return yield* refuse(
            "limit",
            `A script can call stored functions at most ${SCRIPT_DETAIL_LIMITS.functions} times.`
          )
        yield* sql`INSERT INTO script_function_uses ${sql.insert({
          script_id: scriptId,
          ordinal,
          parent_ordinal: parent,
          depth,
          name,
          function_id: functionId,
          revision_id: revisionId,
          status: "running",
          calls_before: yield* callCount(sql, scriptId),
          started_at: Date.now()
        })}`
        return { frame: ordinal }
      }).pipe(transaction(sql, "StartScriptFunction")),

    SettleScriptFunction: ({ userId, scriptId, frame, status, error }) =>
      Effect.gen(function* () {
        yield* ownedScript(sql, userId, scriptId)
        const [use] = yield* sql<{ ended_at: number | null }>`SELECT ended_at FROM script_function_uses
          WHERE script_id = ${scriptId} AND ordinal = ${frame}`
        if (!use) return yield* new NotFound({ entity: "script function", id: `${scriptId}:${frame}` })
        // The first end stands, the one its script gave it included.
        if (use.ended_at !== null) return { recorded: false }
        const kept = error && {
          code: error.code.slice(0, 100).toWellFormed(),
          message: error.message.slice(0, 500).toWellFormed()
        }
        const now = Date.now()
        yield* sql`UPDATE script_function_uses SET status = ${status}, ended_at = ${now},
            error_json = ${kept ? JSON.stringify(kept) : null}
          WHERE script_id = ${scriptId} AND ordinal = ${frame}`
        // What it called and didn't wait for ends with it, and can ask for nothing more.
        yield* closeFunctionUses(sql, scriptId, now, frame)
        return { recorded: true }
      }).pipe(transaction(sql, "SettleScriptFunction")),

    RecordScriptDetails: ({ userId, scriptId, details }) =>
      Effect.gen(function* () {
        const script = yield* ownedScript(sql, userId, scriptId)
        // Not of a copy that waits for its restart: it hasn't run here.
        if (script.status !== "running" || script.started_at === null) return { recorded: false }
        yield* saveDetails(sql, scriptId, details)
        return { recorded: true }
      }).pipe(transaction(sql, "RecordScriptDetails")),

    SettleScriptScratch: ({ userId, scriptId, report }) =>
      Effect.gen(function* () {
        const script = yield* ownedScript(sql, userId, scriptId)
        if (script.status === "running")
          return yield* refuse("unsettled", "Record the script's result before its scratch changes are kept.")
        if (report.outcome !== "committed" && report.outcome !== "discarded") return { recorded: false }
        // Only changes that waited get an outcome, and only once. Copies kept meanwhile get it too.
        const added = yield* sql<{ script_id: string }>`${keptCopies(sql, scriptId)}
          INSERT INTO script_scratch_outcomes (script_id, outcome, discarded, created_at)
          SELECT script_id, ${report.outcome}, ${report.outcome === "discarded" ? (report.discarded ?? null) : null},
            ${Date.now()}
          FROM script_details WHERE script_id IN (SELECT id FROM kept) AND scratch_json ->> '$.outcome' = 'pending'
          ON CONFLICT DO NOTHING RETURNING script_id`
        return { recorded: added.some((row) => row.script_id === scriptId) }
      }).pipe(transaction(sql, "SettleScriptScratch")),

    RecordScratchReset: ({ userId, rolloutId, scope, reset }) =>
      Effect.gen(function* () {
        yield* ownedRun(sql, userId, rolloutId)
        // The last script that ran here with this store. One only copied here used an earlier one.
        const [last] = yield* sql<{ id: string }>`SELECT s.id FROM script_runs s
          LEFT JOIN script_runs p ON p.id = s.source_script_id
          WHERE s.rollout_id = ${rolloutId} AND s.scope IS ${scope} AND s.started_at IS NOT NULL
            AND (s.source_script_id IS NULL OR s.starts > p.starts)
          ORDER BY s.started_at DESC, s.id DESC LIMIT 1`
        if (!last) return { scriptId: null }
        // Copies kept before the store was cleared show it too, each after the resets it has.
        yield* sql`${keptCopies(sql, last.id)}
          INSERT INTO script_scratch_resets (script_id, seq, reason, keys, created_at)
          SELECT k.id, count(r.seq), ${reset.reason}, ${reset.keys}, ${Date.now()}
          FROM kept k LEFT JOIN script_scratch_resets r ON r.script_id = k.id
          GROUP BY k.id HAVING count(r.seq) < ${SCRIPT_DETAIL_LIMITS.scratchResets}`
        return { scriptId: last.id }
      }).pipe(transaction(sql, "RecordScratchReset"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
})
