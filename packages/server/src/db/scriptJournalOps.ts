// The script journal's operations (spec/JAVASCRIPT.md §7). Each write is one transaction, and the
// host runs the script and its tools between them: start, then for every call issue, dispatch and
// settle, then finish. Every one checks that the run is the user's.
import {
  SCRIPT_CALL_PREFIX,
  SCRIPT_LIMITS,
  type ScriptError,
  type ScriptOutput,
  type ScriptResult,
  ScriptRefused,
  type ScriptRun
} from "@dreamspan/shared/scriptJournal.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { sliceTranscriptStages } from "../agent/workflowEngine.ts"
import { mediaHeldBy, rolloutMediaHeldBy, toolMediaHeldBy } from "./media.ts"
import { NotFound, type ReadOps, type WriteOps } from "./ops.ts"
import { callerEnded, linkCall, readDetails, saveDetails } from "./scriptDetails.ts"
import {
  asks,
  attachedImage,
  callDigest,
  callEvidence,
  canRestart,
  closeScript,
  digestIsClean,
  failedInDoubt,
  fits,
  holdStartersImage,
  interruptScript,
  jsonBytes,
  outerReceipt,
  putPayload,
  readPayloads,
  reconcileScripts,
  scopedId,
  type ScriptCallRow,
  scriptColumns,
  type ScriptRow,
  storedDigest,
  storedDigests,
  writeOutcome
} from "./scriptJournal.ts"
import { hasRedacted, mayBeSame, REDACTED } from "../redacted.ts"
import { resumeLineage } from "./subagentEffects.ts"
import { query, transaction } from "./tx.ts"

type Sql = SqlClient.SqlClient

export const refuse = (reason: ScriptRefused["reason"], message: string) => new ScriptRefused({ reason, message })
export const live = (status: string) => status === "running" || status === "created"

export const ownedRun = Effect.fnUntraced(function* (sql: Sql, userId: string, rolloutId: string) {
  const [run] = yield* sql<{ chat_id: string; status: string }>`SELECT r.chat_id, r.status
    FROM rollouts r JOIN chats c ON c.id = r.chat_id
    WHERE r.id = ${rolloutId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
  return run ?? (yield* new NotFound({ entity: "rollout", id: rolloutId }))
})

export const ownedScript = Effect.fnUntraced(function* (sql: Sql, userId: string, scriptId: string) {
  const [script] = yield* sql<ScriptRow>`${scriptColumns(sql)} JOIN chats c ON c.id = r.chat_id
    WHERE s.id = ${scriptId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
  return script ?? (yield* new NotFound({ entity: "script", id: scriptId }))
})

const ownedCall = Effect.fnUntraced(function* (sql: Sql, script: ScriptRow, callId: string) {
  const [call] = yield* sql<ScriptCallRow>`SELECT * FROM script_calls
    WHERE script_id = ${script.id} AND call_id = ${callId}`
  return call ?? (yield* new NotFound({ entity: "script call", id: callId }))
})

/** The outer call's recorded result: its receipt, or the script's own copy where no receipt travelled. */
const recordedResult = Effect.fnUntraced(function* (sql: Sql, chatId: string, rolloutId: string, receiptId: string) {
  const receipt = yield* outerReceipt(sql, rolloutId, receiptId)
  if (receipt) return receipt
  const [script] = yield* sql<{ result_hash: string | null; is_error: number }>`SELECT result_hash, is_error
    FROM script_runs WHERE rollout_id = ${rolloutId} AND receipt_id = ${receiptId}`
  if (!script?.result_hash) return null
  const text = (yield* readPayloads(sql, chatId, [script.result_hash])).get(script.result_hash)
  return { text: String(text ?? ""), isError: script.is_error === 1 }
})

export const callCount = (sql: Sql, scriptId: string) =>
  Effect.map(
    sql<{ n: number }>`SELECT count(*) AS n FROM script_calls WHERE script_id = ${scriptId}`,
    ([row]) => row!.n
  )

/**
 * The run and those it carries on, nearest first. A subagent or a background stage has no version,
 * so its earlier runs are those of the same name it was carried on from.
 */
const carriedRuns = Effect.fnUntraced(function* (sql: Sql, rolloutId: string) {
  const carried = yield* sql<{ id: string; depth: number }>`WITH RECURSIVE up(id, depth) AS (
      SELECT ${rolloutId}, 0
      UNION SELECT earlier.id, up.depth + 1 FROM up
        JOIN rollouts r ON r.id = up.id AND r.agent_handle IS NOT NULL
        JOIN rollouts earlier ON earlier.id = r.parent_rollout_id AND earlier.agent_handle = r.agent_handle
        WHERE up.depth < 64
    ) SELECT id, depth FROM up`
  const runs = [...(yield* resumeLineage(sql, rolloutId)), ...carried].sort((a, b) => a.depth - b.depth)
  return [...new Set(runs.map((run) => run.id))]
})

/** A call `c`, of script `s` in run `r`, that may have done something nobody knows of. */
const inDoubt = (sql: Sql, runs: ReadonlyArray<string>, tool: string) =>
  sql`s.rollout_id IN (SELECT value FROM json_each(${JSON.stringify(runs)})) AND c.tool = ${tool}
      AND (c.status = 'unknown'
        OR (c.status = 'dispatched' AND c.recovery <> 'read' AND r.status NOT IN ('created', 'running')))`

/** The latest script call of a tool in doubt, whatever its arguments: for one that can't be compared. */
const uncertainOfTool = Effect.fnUntraced(function* (sql: Sql, rolloutId: string, tool: string) {
  const [found] = yield* sql<{ call_id: string }>`SELECT c.call_id FROM script_runs s
    JOIN rollouts r ON r.id = s.rollout_id JOIN script_calls c ON c.script_id = s.id
    WHERE ${inDoubt(sql, yield* carriedRuns(sql, rolloutId), tool)}
    ORDER BY c.issued_at DESC, c.call_id DESC LIMIT 1`
  return found?.call_id ?? null
})

/**
 * The script call that may already have done this, in the run or in one it carries on: a Resume
 * from an earlier step leaves the later scripts of the turn, with what they may have done, in the
 * run it came from and then makes their outer calls again. A call left open by a run that ended
 * counts too.
 */
const uncertainCall = Effect.fnUntraced(function* (sql: Sql, rolloutId: string, tool: string, args: unknown) {
  const runs = yield* carriedRuns(sql, rolloutId)
  const [digest, clean] = storedDigests(callDigest(tool, args))
  const hidden = hasRedacted(args)
  // The secrets taken out can have changed in between, and then the same action has another digest.
  // Only a call that hides something, here or there, is compared by its arguments.
  const found = yield* sql<{ call_id: string; same: number; json: string | null; args_bytes: number }>`SELECT
      c.call_id, c.digest IN (${digest}, ${clean}) AS same, p.json, c.args_bytes FROM script_runs s
    JOIN rollouts r ON r.id = s.rollout_id JOIN script_calls c ON c.script_id = s.id
    LEFT JOIN script_payloads p ON p.chat_id = r.chat_id AND p.hash = c.args_hash
    WHERE ${inDoubt(sql, runs, tool)}
      AND (c.digest IN (${digest}, ${clean}) OR (p.json IS NULL AND NOT ${digestIsClean(sql)})
        OR ${hidden ? 1 : 0} = 1 OR instr(p.json, ${REDACTED}) > 0)
    ORDER BY same DESC, c.issued_at DESC, c.call_id DESC`
  const match = found.find(({ same, json, args_bytes }) =>
    same === 1
      ? true
      : json !== null
        ? mayBeSame(JSON.parse(json), args ?? {})
        : // Too large to have been kept, and one of the two hides something, or may. A much smaller
          // one isn't it: the mark is at most 2.5 times as long as the secret it stands for.
          hidden || jsonBytes(args ?? {}) * 2.5 >= args_bytes
  )
  return match?.call_id ?? null
})

interface DirectCall {
  readonly id: string
  readonly name: string
  readonly args: unknown
  result?: { readonly interrupted: boolean; readonly digest: string | null }
}

/** The model's own calls in a transcript, each with what its result says of it. A refused envelope never ran. */
const directCalls = (transcript: ReadonlyArray<AgentMessage>) => {
  const calls: Array<DirectCall> = []
  const open = new Map<string, DirectCall>()
  for (const message of transcript) {
    if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted")
      for (const part of message.content) {
        if (part.type !== "toolCall" || "dispatchRefusal" in part) continue
        const call: DirectCall = { id: part.id, name: part.name, args: part.arguments }
        calls.push(call)
        open.set(part.id, call)
      }
    if (message.role !== "toolResult") continue
    const call = open.get(message.toolCallId)
    if (!call) continue
    open.delete(message.toolCallId)
    const details = message.details as { interrupted?: unknown; uncertain?: unknown } | null | undefined
    call.result = {
      interrupted: details?.interrupted === true,
      digest: typeof details?.uncertain === "string" ? details.uncertain : null
    }
  }
  return calls
}

interface StagedCall extends DirectCall {
  readonly stage: string | null
  /** Another stage of the run used the same provider id, so a record under the bare id may be its. */
  readonly shared: boolean
}

/** `directCalls` of every workflow stage of a run's transcript. */
const stagedCalls = (transcript: ReadonlyArray<AgentMessage>): ReadonlyArray<StagedCall> => {
  const segments = sliceTranscriptStages(transcript)
  const parts =
    segments.length === 0
      ? [{ stage: null, calls: directCalls(transcript) }]
      : segments.map(({ stageId, messages }) => ({ stage: stageId, calls: directCalls(messages) }))
  const stages = new Map<string, Set<string | null>>()
  for (const { stage, calls } of parts)
    for (const { id } of calls) stages.set(id, (stages.get(id) ?? new Set()).add(stage))
  return parts.flatMap(({ stage, calls }) =>
    calls.map((call) => ({ ...call, stage, shared: stages.get(call.id)!.size > 1 }))
  )
}

/**
 * What storage says of a direct call without a result, in the run that made it: it was `done`, it
 * may have been (`open`), or it was only asked about there (`waited`), which tells nothing of an
 * earlier run's try. Records are kept under the stage's id for the call. Older ones, and those of a
 * background stage's own run, have the provider's bare id. They count for this call only while no
 * other stage used that id, except that an unanswered request may always have been its.
 */
const directEvidence = Effect.fnUntraced(function* (sql: Sql, rolloutId: string, call: StagedCall) {
  const { id: callId, stage, shared } = call
  const own = scopedId(stage, callId)
  const requests = yield* sql<{ id: string; status: string }>`SELECT tool_call_id AS id, status FROM mcp_calls
    WHERE rollout_id = ${rolloutId} AND tool_call_id IN (${own}, ${callId}) AND method = 'tools/call'
    ORDER BY attempt DESC, started_at DESC, id DESC`
  const answered = ({ status }: { readonly status: string }) => status === "complete" || status === "error"
  const scoped = requests.find((sent) => sent.id === own)
  const sent = scoped ?? (shared ? requests.find((request) => !answered(request)) : undefined) ?? requests[0]
  const server = !sent ? null : answered(sent) ? "answered" : "open"
  // A server's error receipt can stand for a lost answer, so there the ledger decides.
  if (server !== null) return { server, state: server === "answered" ? "done" : "open" } as const
  const bare = shared ? own : callId
  // A subagent's receipts have the scope of the stage that started it, which its transcript doesn't name.
  const [receipt] = yield* sql`SELECT 1 FROM rollout_receipts WHERE rollout_id = ${rolloutId}
    AND (tool_call_id IN (${own}, ${bare})
      OR (${stage === null ? 1 : 0} = 1 AND substr(tool_call_id, -length(${callId}) - 1) = ':' || ${callId})) LIMIT 1`
  if (receipt) return { server, state: "done" } as const
  const [asked] = yield* sql<{ status: string }>`SELECT status FROM tool_approvals
    WHERE rollout_id = ${rolloutId} AND tool_call_id IN (${own}, ${bare}) ORDER BY tool_call_id = ${own} DESC LIMIT 1`
  return { server, state: asked !== undefined && asked.status !== "used" ? "waited" : "open" } as const
})

export const makeScriptJournalWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    StartScript: ({ userId, rolloutId, outerCallId, scope, source, apiVersion }) =>
      Effect.gen(function* () {
        const run = yield* ownedRun(sql, userId, rolloutId)
        if (outerCallId === "" || outerCallId.startsWith(SCRIPT_CALL_PREFIX))
          return yield* refuse("reserved_id", "The model used a tool call ID this app keeps for itself.")
        const receiptId = scopedId(scope, outerCallId)
        const [prior] = yield* sql<ScriptRow>`${scriptColumns(sql)}
          WHERE s.rollout_id = ${rolloutId} AND s.receipt_id = ${receiptId}`
        // Also for a script still open: once its outer call has an answer, its code never runs again.
        const result = yield* recordedResult(sql, run.chat_id, rolloutId, receiptId)
        if (result) return { state: "replay" as const, scriptId: prior?.id ?? null, result }
        if (!live(run.status)) return yield* refuse("not_running", "This run has ended.")
        const now = Date.now()
        if (prior) {
          if (prior.source_hash !== (yield* putPayload(sql, run.chat_id, source)))
            return yield* refuse("changed", "This call was recorded with other code. Make a new call.")
          // Started here already: only a copy waiting for its restart may start.
          if (prior.started_at !== null || !canRestart(prior, yield* callCount(sql, prior.id)))
            return yield* refuse("busy", "This script is already running.")
          yield* sql`UPDATE script_runs SET starts = starts + 1, started_at = ${now} WHERE id = ${prior.id}`
          return { state: "restarted" as const, scriptId: prior.id }
        }
        const bytes = Buffer.byteLength(source)
        if (bytes > SCRIPT_LIMITS.sourceBytes)
          return yield* refuse("limit", `The code is larger than ${SCRIPT_LIMITS.sourceBytes / 1024} KiB.`)
        const id = uuidv7()
        yield* sql`INSERT INTO script_runs ${sql.insert({
          id,
          rollout_id: rolloutId,
          outer_call_id: outerCallId,
          scope,
          receipt_id: receiptId,
          api_version: apiVersion,
          source_hash: yield* putPayload(sql, run.chat_id, source),
          source_bytes: bytes,
          status: "running",
          created_at: now,
          started_at: now
        })}`
        return { state: "started" as const, scriptId: id }
      }).pipe(transaction(sql, "StartScript")),

    IssueScriptCall: ({ userId, scriptId, tool, recovery, args, repeatUncertain, frame }) =>
      Effect.gen(function* () {
        const script = yield* ownedScript(sql, userId, scriptId)
        if (script.status !== "running" || script.started_at === null || !live(script.rollout_status))
          return yield* refuse("not_running", "This script has ended.")
        const ordinal = yield* callCount(sql, scriptId)
        if (ordinal >= SCRIPT_LIMITS.calls)
          return yield* refuse("limit", `A script can use tools at most ${SCRIPT_LIMITS.calls} times.`)
        if (tool.length > SCRIPT_LIMITS.toolChars) return yield* refuse("limit", "The tool's name is too long.")
        const digest = callDigest(tool, args)
        if (repeatUncertain !== true && (yield* uncertainCall(sql, script.rollout_id, tool, args)) !== null)
          return yield* refuse(
            "uncertain",
            "This same action was interrupted earlier and may already have happened. It wasn't done again."
          )
        const bytes = jsonBytes(args ?? {})
        const kept = fits(bytes, SCRIPT_LIMITS.callArgsBytes, SCRIPT_LIMITS.argsBytes, script.retained_bytes)
        const media = attachedImage(tool, args)
        const callId = `${SCRIPT_CALL_PREFIX}${uuidv7()}`
        const receiptId = scopedId(script.scope, callId)
        yield* sql`INSERT INTO script_calls ${sql.insert({
          script_id: scriptId,
          ordinal,
          call_id: callId,
          receipt_id: receiptId,
          tool,
          recovery,
          status: "issued",
          digest: storedDigest(digest, args, kept),
          args_hash: kept ? yield* putPayload(sql, script.chat_id, args ?? {}) : null,
          args_bytes: bytes,
          media_json: JSON.stringify(media),
          issued_at: Date.now()
        })}`
        yield* sql`UPDATE script_runs SET retained_bytes = retained_bytes + ${(kept ? bytes : 0) + jsonBytes(media)}
          WHERE id = ${scriptId}`
        if (frame !== undefined) yield* linkCall(sql, scriptId, ordinal, frame)
        return { callId, receiptId, ordinal }
      }).pipe(transaction(sql, "IssueScriptCall")),

    DispatchScriptCall: ({ userId, scriptId, callId }) =>
      Effect.gen(function* () {
        const script = yield* ownedScript(sql, userId, scriptId)
        const call = yield* ownedCall(sql, script, callId)
        if (script.status !== "running" || !live(script.rollout_status) || call.status !== "issued")
          return yield* refuse("not_running", "This call can't start now.")
        if (yield* callerEnded(sql, scriptId, call.ordinal))
          return yield* refuse("not_running", "The function that asked for this call has ended.")
        const [approval] = yield* sql<{ status: string }>`SELECT status FROM tool_approvals
          WHERE rollout_id = ${script.rollout_id} AND tool_call_id = ${callId}`
        if (approval && approval.status !== "used")
          return yield* refuse("approval", "This call wasn't allowed, so it wasn't done.")
        yield* sql`UPDATE script_calls SET status = 'dispatched', dispatched_at = ${Date.now()}
          WHERE script_id = ${scriptId} AND ordinal = ${call.ordinal}`
      }).pipe(transaction(sql, "DispatchScriptCall")),

    SettleScriptCall: ({ userId, scriptId, callId, status, output, truncated, error, media, loads }) =>
      Effect.gen(function* () {
        const script = yield* ownedScript(sql, userId, scriptId)
        const call = yield* ownedCall(sql, script, callId)
        // The first answer stands: a late one from a stopped tool changes nothing.
        if (call.status !== "issued" && call.status !== "dispatched") return { status: call.status, recorded: false }
        if (status === "completed" && call.status === "issued")
          return yield* refuse("not_running", "This call never started.")
        // A cancelled call may have finished its work first, so storage decides what became of it.
        // So may a failed one that left for an MCP server and got no answer: a timeout proves nothing.
        const evidence =
          status === "cancelled" ||
          status === "unknown" ||
          (status !== "completed" && (yield* failedInDoubt(sql, script.rollout_id, call)))
            ? yield* callEvidence(sql, script.rollout_id, call)
            : null
        const said = {
          ...(output === undefined ? {} : { output }),
          ...(error === undefined ? {} : { error })
        }
        const outcome =
          evidence === null
            ? { status, ...said }
            : {
                ...evidence,
                // What the tool said is the best account of an action nobody can settle, unless it
                // started a subagent: only its own run has the handle that a follow-up takes.
                ...(evidence.status === "unknown"
                  ? { ...said, ...(call.recovery === "external" && evidence.output ? { output: evidence.output } : {}) }
                  : evidence.status === "cancelled" && error !== undefined
                    ? { error }
                    : {})
              }
        yield* writeOutcome(
          sql,
          script,
          call,
          {
            ...outcome,
            ...(truncated === undefined ? {} : { truncated }),
            ...(media === undefined ? {} : { media }),
            ...(loads === undefined ? {} : { loads })
          },
          Date.now()
        )
        return { status: outcome.status, recorded: true }
      }).pipe(transaction(sql, "SettleScriptCall")),

    FinishScript: ({ userId, scriptId, status, result, error, media, images, counters, details }) =>
      Effect.gen(function* () {
        const script = yield* ownedScript(sql, userId, scriptId)
        if (script.status !== "running") {
          const recorded = yield* recordedResult(sql, script.chat_id, script.rollout_id, script.receipt_id)
          return { ...(recorded ?? { text: "", isError: true }), replayed: true }
        }
        const [open] = yield* sql`SELECT 1 FROM script_calls WHERE script_id = ${scriptId} AND ended_at IS NULL LIMIT 1`
        if (open) return yield* refuse("unsettled", "Settle the script's open calls first, or interrupt it.")
        if (Buffer.byteLength(result.text) > SCRIPT_LIMITS.resultBytes)
          return yield* refuse("limit", `The result is larger than ${SCRIPT_LIMITS.resultBytes / 1024} KiB.`)
        yield* saveDetails(sql, scriptId, details)
        const stands = yield* closeScript(
          sql,
          script,
          {
            status,
            result,
            ...(error === undefined ? {} : { error }),
            ...(media === undefined ? {} : { media }),
            ...(counters === undefined ? {} : { counters })
          },
          Date.now()
        )
        const replayed = stands !== result
        // They belong to this result alone: not to a failure, nor to a receipt that stood before it.
        if (!replayed && status === "completed")
          for (const [position, image] of (images ?? []).entries()) {
            const call = yield* ownedCall(sql, script, image.callId)
            const [held] = yield* sql<{ id: string }>`SELECT m.id FROM media_assets m
              WHERE m.id = ${image.mediaId} AND m.sha256 = ${image.sha256}
                AND (${toolMediaHeldBy(sql, "m.id", userId)} OR EXISTS (SELECT 1 FROM rollout_media rm
                  WHERE rm.rollout_id = ${script.rollout_id} AND rm.media_id = m.id AND rm.owner_user_id = ${userId}))`
            if (held) yield* holdStartersImage(sql, userId, script.rollout_id, held.id)
            yield* sql`INSERT INTO script_images ${sql.insert({
              script_id: scriptId,
              position,
              call_ordinal: call.ordinal,
              media_id: held?.id ?? null,
              source_json: image.source === undefined ? null : JSON.stringify(image.source)
            })}`
          }
        return { ...stands, replayed }
      }).pipe(transaction(sql, "FinishScript")),

    InterruptScript: ({ userId, scriptId, stopped, details }) =>
      Effect.gen(function* () {
        const script = yield* ownedScript(sql, userId, scriptId)
        if (script.status !== "running") {
          const recorded = yield* recordedResult(sql, script.chat_id, script.rollout_id, script.receipt_id)
          return { ...(recorded ?? { text: "", isError: true }), replayed: true }
        }
        yield* saveDetails(sql, scriptId, details)
        return { ...(yield* interruptScript(sql, script, stopped)), replayed: false }
      }).pipe(transaction(sql, "InterruptScript")),

    ReconcileRolloutScripts: ({ userId, rolloutId }) =>
      Effect.gen(function* () {
        yield* ownedRun(sql, userId, rolloutId)
        return yield* reconcileScripts(sql, rolloutId)
      }).pipe(transaction(sql, "ReconcileRolloutScripts"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>
})

interface RunRow extends ScriptRow {
  readonly source_script_id: string | null
  readonly api_version: string
  readonly source_bytes: number
  readonly result_hash: string | null
  readonly is_error: number
  readonly error_json: string | null
  readonly media_json: string
  readonly counters_json: string
  readonly created_at: number
  readonly ended_at: number | null
}
interface CallRow extends ScriptCallRow {
  readonly args_hash: string | null
  readonly args_bytes: number
  readonly truncated: number
  readonly media_json: string
  readonly loads_json: string
  readonly issued_at: number
  readonly dispatched_at: number | null
  readonly ended_at: number | null
}

const grouped = <Row, Key>(rows: ReadonlyArray<Row>, key: (row: Row) => Key) => {
  const groups = new Map<Key, Array<Row>>()
  for (const row of rows) {
    const group = groups.get(key(row))
    if (group) group.push(row)
    else groups.set(key(row), [row])
  }
  return groups
}

type ApprovalStatus = "pending" | "allowed" | "denied" | "cancelled" | "used"

/** A call that asked more than once stands by the question that decides it. */
const APPROVAL_ORDER: ReadonlyArray<ApprovalStatus> = ["pending", "denied", "cancelled", "allowed", "used"]

export const standing = (statuses: ReadonlyArray<ApprovalStatus>): ApprovalStatus | null =>
  APPROVAL_ORDER.find((status) => statuses.includes(status)) ?? null

export const makeScriptJournalReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const within = (values: Iterable<string>) => sql`(SELECT value FROM json_each(${JSON.stringify([...values])}))`

  return {
    RolloutScripts: ({ userId, rolloutId, scriptIds, callIds: bodiesOf, detail, steps }) =>
      Effect.gen(function* () {
        const run = yield* ownedRun(sql, userId, rolloutId)
        const scripts = yield* sql<RunRow>`SELECT s.*, r.chat_id, r.status AS rollout_status
          FROM script_runs s JOIN rollouts r ON r.id = s.rollout_id
          WHERE s.rollout_id = ${rolloutId} ${scriptIds ? sql`AND s.id IN ${within(scriptIds)}` : sql``} ORDER BY s.id`
        if (scripts.length === 0) return []
        const calls = yield* sql<CallRow>`SELECT * FROM script_calls
          WHERE script_id IN ${within(scripts.map((script) => script.id))} ORDER BY script_id, ordinal`
        const callIds = calls.map((call) => call.call_id)
        const receiptIds = calls.map((call) => call.receipt_id)
        const withBody = (call: CallRow) => detail === true && bodiesOf?.includes(call.call_id) !== false
        const payloads = yield* readPayloads(sql, run.chat_id, [
          ...scripts.flatMap((script) => [
            ...(script.result_hash === null ? [] : [script.result_hash]),
            ...(detail ? [script.source_hash] : [])
          ]),
          ...calls.flatMap((call) =>
            withBody(call) ? [call.args_hash, call.output_hash].filter((hash) => hash !== null) : []
          )
        ])
        // A copied call's question and changes stay with the run that made them, under the same id.
        const answered = new Set(
          (yield* sql<{ id: string }>`SELECT tool_call_id AS id FROM rollout_receipts WHERE rollout_id = ${rolloutId}
            AND tool_call_id IN ${within(scripts.map((script) => script.receipt_id))}`).map((row) => row.id)
        )
        const approvals = grouped(
          // The range finds a call's questions by index; `asks` then keeps the ones the app asks.
          yield* sql<{ call: string; status: ApprovalStatus }>`
            SELECT i.value AS call, a.status FROM json_each(${JSON.stringify(callIds)}) i
            CROSS JOIN tool_approvals a ON a.tool_call_id >= i.value AND a.tool_call_id < i.value || ';'
              AND ${asks(sql, "a.tool_call_id", "i.value")}
            JOIN rollouts r ON r.id = a.rollout_id AND r.chat_id = ${run.chat_id}`,
          (row) => row.call
        )
        const effects = grouped(
          yield* sql<{
            rollout_id: string
            tool_call_id: string
            seq: number
            kind: string
            target_kind: string
            target_id: string
            title: string
            undone_at: number | null
          }>`SELECT e.rollout_id, e.tool_call_id, e.seq, e.kind, e.target_kind, e.target_id, e.title, e.undone_at
            FROM rollout_effects e JOIN rollouts r ON r.id = e.rollout_id
            WHERE e.tool_call_id IN ${within(receiptIds)} AND r.chat_id = ${run.chat_id}
            ORDER BY e.tool_call_id, e.seq`,
          (row) => row.tool_call_id
        )
        const prefix = `${rolloutId}:`
        const state = grouped(
          yield* sql<{ key: string; origin_ref: string }>`SELECT e.key, e.origin_ref FROM rollouts r
            JOIN versions v ON v.rollout_id = coalesce(r.spawned_by_rollout_id, r.id)
            JOIN state_events e ON e.version_id = v.id
            WHERE r.id = ${rolloutId} AND e.origin_ref IN ${within(receiptIds.map((id) => `${prefix}${id}`))}
            ORDER BY e.seq`,
          (row) => row.origin_ref.slice(prefix.length)
        )
        const subagents = new Map(
          (yield* sql<{ call: string; id: string }>`SELECT spawned_by_call_id AS call, id FROM rollouts
            WHERE chat_id = ${run.chat_id} AND role = 'subagent' AND spawned_by_call_id IN ${within(callIds)}
            ORDER BY created_at, id`).map((row) => [row.call, row.id])
        )
        const ids = (json: string) => JSON.parse(json) as ReadonlyArray<string>
        const mediaIds = [...scripts, ...calls].flatMap((row) => ids(row.media_json))
        const available = new Set(
          (mediaIds.length === 0
            ? []
            : yield* sql<{ id: string }>`SELECT m.id FROM media_assets m WHERE m.id IN ${within(mediaIds)}
                AND (${mediaHeldBy(sql, "m.id", userId)} OR ${rolloutMediaHeldBy(sql, "m.id", userId)})`
          ).map((row) => row.id)
        )
        const media = (json: string) => ids(json).map((id) => ({ id, available: available.has(id) }))
        const error = (json: string | null) => (json === null ? null : (JSON.parse(json) as ScriptError))
        const details = steps
          ? yield* readDetails(
              sql,
              scripts.map((script) => script.id),
              live(run.status)
            )
          : undefined
        const byScript = grouped(calls, (call) => call.script_id)

        return scripts.map((script): ScriptRun => {
          const own = byScript.get(script.id) ?? []
          const open = script.status === "running"
          return {
            id: script.id,
            rolloutId,
            sourceScriptId: script.source_script_id,
            outerCallId: script.outer_call_id,
            scope: script.scope,
            receiptId: script.receipt_id,
            apiVersion: script.api_version,
            status: open && !live(script.rollout_status) ? "interrupted" : (script.status as ScriptRun["status"]),
            restartable:
              open &&
              !answered.has(script.receipt_id) &&
              (script.started_at === null || !live(script.rollout_status)) &&
              canRestart(script, own.length),
            starts: script.starts,
            sourceBytes: script.source_bytes,
            ...(detail ? { source: String(payloads.get(script.source_hash) ?? "") } : {}),
            result:
              script.result_hash === null
                ? null
                : ({
                    text: String(payloads.get(script.result_hash) ?? ""),
                    isError: script.is_error === 1
                  } satisfies ScriptResult),
            error: error(script.error_json),
            media: media(script.media_json),
            counters: JSON.parse(script.counters_json) as Record<string, number>,
            createdAt: script.created_at,
            startedAt: script.started_at,
            endedAt: script.ended_at,
            calls: own.map((call) => ({
              callId: call.call_id,
              receiptId: call.receipt_id,
              ordinal: call.ordinal,
              tool: call.tool,
              recovery: call.recovery,
              status: call.status,
              argsBytes: call.args_bytes,
              ...(withBody(call) && call.args_hash !== null ? { args: payloads.get(call.args_hash) } : {}),
              ...(withBody(call) && call.output_hash !== null
                ? { output: payloads.get(call.output_hash) as ScriptOutput }
                : {}),
              truncated: call.truncated === 1,
              error: error(call.error_json),
              media: media(call.media_json),
              loads: ids(call.loads_json),
              approval: standing((approvals.get(call.call_id) ?? []).map((row) => row.status)),
              effects: (effects.get(call.receipt_id) ?? []).map((row) => ({
                rolloutId: row.rollout_id,
                seq: row.seq,
                kind: row.kind,
                targetKind: row.target_kind,
                targetId: row.target_id,
                title: row.title,
                undone: row.undone_at !== null
              })),
              state: (state.get(call.receipt_id) ?? []).map((row) => row.key),
              subagent: subagents.get(call.call_id) ?? null,
              issuedAt: call.issued_at,
              dispatchedAt: call.dispatched_at,
              endedAt: call.ended_at
            })),
            ...(details ? { details: details.get(script.id)! } : {})
          }
        })
      }).pipe(query("RolloutScripts")),

    ScriptImages: ({ userId, rolloutId, scope, outerCallId }) =>
      Effect.gen(function* () {
        yield* ownedRun(sql, userId, rolloutId)
        const rows = yield* sql<{
          callId: string
          tool: string
          mediaId: string | null
          mimeType: string | null
          width: number | null
          height: number | null
          source: string | null
        }>`SELECT c.call_id AS callId, c.tool, m.id AS mediaId, m.mime AS mimeType, m.width, m.height,
            i.source_json AS source
          FROM script_runs s JOIN script_images i ON i.script_id = s.id
          JOIN script_calls c ON c.script_id = i.script_id AND c.ordinal = i.call_ordinal
          LEFT JOIN media_assets m ON m.id = i.media_id
          WHERE s.rollout_id = ${rolloutId} AND s.receipt_id = ${scopedId(scope, outerCallId)} AND s.status = 'completed'
          ORDER BY i.position`
        return rows.map((row) => ({ ...row, source: row.source === null ? null : (JSON.parse(row.source) as unknown) }))
      }).pipe(query("ScriptImages")),

    UncertainDirectCalls: ({ userId, rolloutId }) =>
      Effect.gen(function* () {
        yield* ownedRun(sql, userId, rolloutId)
        const known = new Set<string>()
        const open: Array<{
          readonly stage: string | null
          readonly toolCallId: string
          readonly tool: string
          readonly args: unknown
          readonly digest: string | null
          readonly server: "answered" | "open" | null
        }> = []
        // Nearest first: what a later run says of a call stands over what an earlier one left.
        for (const id of yield* carriedRuns(sql, rolloutId)) {
          const [row] = yield* sql<{ transcript_json: string | null }>`SELECT transcript_json
            FROM rollout_payloads WHERE rollout_id = ${id}`
          for (const made of stagedCalls(JSON.parse(row?.transcript_json ?? "[]"))) {
            const { id: toolCallId, name: tool, args, result, stage } = made
            // One this run still has without a result is the run's own to settle.
            if (id === rolloutId && result === undefined) continue
            const digest = result?.digest ?? null
            // Cut off before its tool ran.
            if (result?.interrupted && digest === null) continue
            const key = JSON.stringify([stage, toolCallId, tool, args])
            if (known.has(key)) continue
            const call = { stage, toolCallId, tool, args, digest }
            if (result && !result.interrupted) {
              known.add(key)
              if (digest !== null) open.push({ ...call, server: "open" })
              continue
            }
            const { server, state } = yield* directEvidence(sql, id, made)
            if (state === "done") known.add(key)
            if (state === "open") open.push({ ...call, server })
          }
        }
        return open
      }).pipe(query("UncertainDirectCalls")),

    UncertainScriptCall: ({ userId, rolloutId, tool, ...call }) =>
      Effect.gen(function* () {
        yield* ownedRun(sql, userId, rolloutId)
        return yield* "args" in call
          ? uncertainCall(sql, rolloutId, tool, call.args)
          : uncertainOfTool(sql, rolloutId, tool)
      }).pipe(query("UncertainScriptCall"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
