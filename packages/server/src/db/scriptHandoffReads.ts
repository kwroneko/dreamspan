// The script journal as workflow handoffs read it (spec/JAVASCRIPT.md §7). Only a stage's own rolls,
// its changes and the calls it chose are read, and of those only what a brief can say.
import type { ScriptError, ScriptOutput } from "@dreamspan/shared/scriptJournal.ts"
import { HANDOFF_RESULT_CHARS, type ScriptHandoff, type ScriptHandoffCall } from "@dreamspan/shared/scriptHandoffs.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { BOARD_TOOL_IDS } from "../agent/boardEdits.ts"
import { recoveredOperationText } from "./operationReceipts.ts"
import { NotFound, type ReadOps } from "./ops.ts"
import { readPayloads } from "./scriptJournal.ts"
import { query } from "./tx.ts"

const ROLL = "roll_dice"
const ATTACH = "attach_image"
/** Argument fields that name what a call was about, never a body. The first one present is its label. */
const LABEL_FIELDS = ["title", "name", "note", "character", "background", "media_id"] as const
const LABEL_CHARS = 200

interface CallRow {
  readonly script_id: string
  readonly call_id: string
  readonly receipt_id: string
  readonly tool: string
  readonly recovery: string
  readonly status: "completed" | "failed"
  readonly args_hash: string | null
  readonly hidden: number | null
  readonly output_hash: string | null
  readonly truncated: number
  readonly error_json: string | null
  readonly media_json: string
}

/** One character over the limit says there was more. */
const bounded = (text: string) => text.slice(0, HANDOFF_RESULT_CHARS + 1)

/** A result's data as JSON, where it says more than its text already does. */
const extraData = ({ text, data }: ScriptOutput): string | undefined => {
  const json = data === undefined ? undefined : JSON.stringify(data)
  if (json === undefined || ["null", "{}", "[]", '""'].includes(json) || json === text.trim()) return undefined
  if (typeof data === "string" && data.trim() === text.trim()) return undefined
  try {
    if (JSON.stringify(JSON.parse(text)) === json) return undefined
  } catch {
    // The text is prose, so the data adds to it.
  }
  return bounded(json)
}

export const makeScriptHandoffReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const within = (values: Iterable<string>) => sql`(SELECT value FROM json_each(${JSON.stringify([...values])}))`

  return {
    ScriptHandoffs: ({ userId, rolloutId, scope, outerCallIds, summary, callIds }) =>
      Effect.gen(function* () {
        const [run] = yield* sql<{ chat_id: string }>`SELECT r.chat_id FROM rollouts r JOIN chats c ON c.id = r.chat_id
          WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
        if (!run) return yield* new NotFound({ entity: "rollout", id: rolloutId })
        const scripts = yield* sql<{ id: string; outer_call_id: string }>`SELECT id, outer_call_id FROM script_runs
          WHERE rollout_id = ${rolloutId} AND scope IS ${scope} AND outer_call_id IN ${within(outerCallIds)} ORDER BY id`
        if (scripts.length === 0) return []
        const calls = yield* sql<CallRow>`SELECT c.script_id, c.call_id, c.receipt_id, c.tool, c.recovery, c.status,
            c.args_hash, c.output_hash, c.truncated, c.error_json, c.media_json,
            CASE WHEN c.tool = ${ROLL} THEN json_extract(a.json, '$.hidden') END AS hidden
          FROM script_calls c
          LEFT JOIN script_payloads a ON c.tool = ${ROLL} AND a.chat_id = ${run.chat_id} AND a.hash = c.args_hash
          WHERE c.script_id IN ${within(scripts.map((script) => script.id))} AND c.status IN ('completed', 'failed')
          ORDER BY c.script_id, c.ordinal`

        const prefix = `${rolloutId}:`
        const state = new Map<string, Set<string>>()
        if (summary && calls.length > 0)
          for (const row of yield* sql<{ key: string; origin_ref: string }>`SELECT e.key, e.origin_ref FROM rollouts r
              JOIN versions v ON v.rollout_id = coalesce(r.spawned_by_rollout_id, r.id)
              JOIN state_events e ON e.version_id = v.id
              WHERE r.id = ${rolloutId} AND e.origin_ref IN ${within(calls.map((call) => prefix + call.receipt_id))}
              ORDER BY e.seq`) {
            const id = row.origin_ref.slice(prefix.length)
            state.set(id, (state.get(id) ?? new Set()).add(row.key))
          }
        // A saved change leaves a receipt also where it wrote no state event. An edited copy keeps
        // none of its own, so the records it was copied from are asked too.
        const own = calls.filter((call) => call.recovery === "receipted" || state.has(call.receipt_id))
        const receipts = new Map<string, string>()
        if (summary && own.length > 0)
          for (const row of yield* sql<{
            id: string
            result_json: string
          }>`WITH RECURSIVE source(id, rollout_id, parent) AS (
                SELECT id, rollout_id, source_script_id FROM script_runs
                  WHERE id IN ${within(new Set(own.map((call) => call.script_id)))}
                UNION SELECT s.id, s.rollout_id, s.source_script_id FROM source JOIN script_runs s ON s.id = source.parent
              )
              SELECT DISTINCT t.tool_call_id AS id, t.result_json FROM source
              JOIN rollout_receipts t ON t.rollout_id = source.rollout_id
                AND t.tool_call_id IN ${within(own.map((call) => call.receipt_id))}
              WHERE t.is_error = 0`)
            receipts.set(row.id, row.result_json)

        const hiddenRoll = (call: CallRow) =>
          call.tool === ROLL && (call.args_hash === null || (call.hidden !== null && call.hidden !== 0))
        const changed = (call: CallRow) =>
          state.has(call.receipt_id) ||
          receipts.has(call.receipt_id) ||
          (call.tool === ATTACH && call.recovery === "receipted" && call.status === "completed")
        const chosen = new Set(callIds)
        const handed = calls.filter(
          (call) =>
            chosen.has(call.call_id) ||
            (summary && ((call.tool === ROLL && call.status === "completed") || changed(call)))
        )
        const labels = new Map(
          (handed.length === 0
            ? []
            : yield* sql<{ hash: string; field: string; value: string }>`SELECT p.hash, f.key AS field,
                substr(f.value, 1, ${LABEL_CHARS}) AS value
              FROM script_payloads p, json_each(p.json) f
              WHERE p.chat_id = ${run.chat_id} AND json_type(p.json) = 'object'
                AND p.hash IN ${within(handed.flatMap((call) => (call.args_hash === null ? [] : [call.args_hash])))}
                AND f.key IN ${within(LABEL_FIELDS)} AND f.type IN ('text', 'integer', 'real')`
          ).map((row) => [`${row.hash}:${row.field}`, String(row.value)])
        )
        const outputs = yield* readPayloads(
          sql,
          run.chat_id,
          handed.flatMap((call) => (call.output_hash === null ? [] : [call.output_hash]))
        )

        const callOf = (call: CallRow): ScriptHandoffCall => {
          const output = call.output_hash === null ? undefined : (outputs.get(call.output_hash) as ScriptOutput)
          const data = output && chosen.has(call.call_id) ? extraData(output) : undefined
          const receipt = receipts.get(call.receipt_id)
          const named = LABEL_FIELDS.flatMap((field) => {
            const value = labels.get(`${call.args_hash}:${field}`)
            return value === undefined ? [] : [[field, value] as const]
          })
          const [media] = JSON.parse(call.media_json) as ReadonlyArray<string>
          return {
            callId: call.call_id,
            tool: call.tool,
            status: call.status,
            ...(call.args_hash === null
              ? {}
              : { args: { ...Object.fromEntries(named), ...(hiddenRoll(call) ? { hidden: true } : {}) } }),
            changed: changed(call),
            state: [...(state.get(call.receipt_id) ?? [])],
            attached: call.tool === ATTACH ? (media ?? labels.get(`${call.args_hash}:media_id`)?.trim() ?? null) : null,
            saved:
              call.status === "failed" && receipt !== undefined
                ? bounded(recoveredOperationText(JSON.parse(receipt)))
                : null,
            ...(output ? { output: { text: bounded(output.text), ...(data === undefined ? {} : { data }) } } : {}),
            truncated: call.truncated === 1,
            error: call.error_json === null ? null : { message: (JSON.parse(call.error_json) as ScriptError).message }
          }
        }
        return scripts.map((script): ScriptHandoff => {
          const inScript = (call: CallRow) => call.script_id === script.id
          return {
            outerCallId: script.outer_call_id,
            scope,
            hiddenRoll: calls.some((call) => inScript(call) && call.status === "completed" && hiddenRoll(call)),
            usedMap: calls.some((call) => inScript(call) && BOARD_TOOL_IDS.has(call.tool)),
            calls: handed.filter(inScript).map(callOf)
          }
        })
      }).pipe(query("ScriptHandoffs"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
