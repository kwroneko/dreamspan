// What the other storage operations share of the script journal (spec/JAVASCRIPT.md §7): closing
// a script whose run ended, copying scripts with the version that keeps them, and finding the calls
// a script made from its outer call id. The journal's own operations: scriptJournalOps.ts.
import {
  SCRIPT_CALL_PREFIX,
  SCRIPT_LIMITS,
  type ScriptError,
  type ScriptOutcome,
  type ScriptOutput,
  type ScriptPresentation,
  type ScriptRecovery,
  type ScriptResult
} from "@dreamspan/shared/scriptJournal.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { ANSWERED, REPEATING } from "../agent/javascript/notice.ts"
import { toolData } from "../agent/toolData.ts"
import { cloneDetails, closeFunctionUses, dropWaitingScratch } from "./scriptDetails.ts"
import { hasRedacted } from "../redacted.ts"
import { nextReceiptTime, recoveredOperationText } from "./operationReceipts.ts"
import { StorageError } from "./ops.ts"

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

/**
 * Before the digest of arguments that were too large to keep and had no secret taken out: another
 * call that hides nothing either is compared with them by the digest alone. Without the mark they had
 * one, or were recorded before there was a mark.
 */
const CLEAN = "clean:"

/** The digest a call is stored with. `kept`: its arguments are stored too, and say what they hide. */
export const storedDigest = (digest: string, args: unknown, kept: boolean) =>
  kept || hasRedacted(args) ? digest : `${CLEAN}${digest}`

/** Every form `digest` is stored in. */
export const storedDigests = (digest: string) => [digest, `${CLEAN}${digest}`] as const

/** A stored digest, as SQL, that says its arguments hid nothing. */
export const digestIsClean = (sql: Sql) => sql`substr(c.digest, 1, ${CLEAN.length}) = ${CLEAN}`

/** Attaches an image to the message, so a version that drops the call drops the image too. */
const ATTACH = "attach_image"

/** The image an `attach_image` call names, kept with the call whatever becomes of its arguments. */
export const attachedImage = (tool: string, args: unknown): ReadonlyArray<string> => {
  const id = tool === ATTACH ? (args as { readonly media_id?: unknown } | null | undefined)?.media_id : undefined
  return typeof id === "string" && id.trim() !== "" && id.length <= 200 ? [id.trim()] : []
}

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
export const excerpt = (text: string, max: number = SCRIPT_LIMITS.excerptChars) =>
  text.length <= max ? text : text.slice(0, max).replace(/[\ud800-\udbff]$/u, "")

export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "null")

/** What every call may keep whatever the others kept. Larger bodies share the rest. */
const CALL_RESERVE =
  SCRIPT_LIMITS.callArgsBytes +
  SCRIPT_LIMITS.callOutputBytes +
  SCRIPT_LIMITS.errorBytes +
  2 * SCRIPT_LIMITS.callListBytes
const SHARED_BYTES = SCRIPT_LIMITS.retainedBytes - SCRIPT_LIMITS.calls * CALL_RESERVE

/**
 * Whether a body is kept whole: always up to `reserved`, else up to `most` while the script's
 * shared room lasts. A script so never keeps more than `retainedBytes`.
 */
export const fits = (bytes: number, reserved: number, most: number, retained: number) =>
  bytes <= reserved || (bytes <= most && retained + bytes <= SHARED_BYTES)

const boundedPresentation = ({ title, subtitle }: ScriptPresentation): ScriptPresentation => ({
  title: excerpt(title, SCRIPT_LIMITS.presentationTitleChars),
  ...(subtitle === undefined ? {} : { subtitle: excerpt(subtitle, SCRIPT_LIMITS.presentationSubtitleChars) })
})

/** The start of a text, short enough that `value` made of it is stored within `max` bytes. */
const fitText = <A>(text: string, max: number, value: (text: string) => A): A => {
  let [low, high] = [0, text.length]
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (jsonBytes(value(excerpt(text, middle))) <= max) low = middle
    else high = middle - 1
  }
  return value(excerpt(text, low))
}

/** An output as the journal keeps it, within the call's own limit and what the script has left. */
const boundedOutput = (given: ScriptOutput, retained: number) => {
  // How its step is worded stays, also where its body is cut.
  const shown = given.presentation ? { presentation: boundedPresentation(given.presentation) } : {}
  const output = { ...given, ...shown }
  const whole = fits(jsonBytes(output), SCRIPT_LIMITS.callOutputBytes, SCRIPT_LIMITS.outputBytes, retained)
  const cut = (extra: Partial<ScriptOutput>) =>
    fitText<ScriptOutput>(excerpt(output.text), SCRIPT_LIMITS.callOutputBytes, (text) => ({ text, ...extra }))
  const worded = whole ? output : cut(shown)
  // Text that escapes to many bytes could fill the call's room by itself.
  const kept = whole || jsonBytes(worded) <= SCRIPT_LIMITS.callOutputBytes ? worded : cut({})
  return { output: kept, bytes: jsonBytes(kept), truncated: !whole }
}

/** An error as a row keeps it. */
const boundedError = (error: ScriptError): ScriptError =>
  jsonBytes(error) <= SCRIPT_LIMITS.errorBytes
    ? error
    : fitText(error.message, SCRIPT_LIMITS.errorBytes, (message) => ({ code: excerpt(error.code, 64), message }))

/** As many of the first ids or names as fit, each once. */
const boundedList = (values: ReadonlyArray<string>, retained: number) => {
  const all = [...new Set(values)]
  if (fits(jsonBytes(all), SCRIPT_LIMITS.callListBytes, SCRIPT_LIMITS.listBytes, retained))
    return { kept: all, truncated: false }
  const max = fits(SCRIPT_LIMITS.listBytes, 0, SCRIPT_LIMITS.listBytes, retained)
    ? SCRIPT_LIMITS.listBytes
    : SCRIPT_LIMITS.callListBytes
  const kept: Array<string> = []
  let bytes = 2
  for (const value of all) {
    bytes += jsonBytes(value) + 1
    if (bytes > max) break
    kept.push(value)
  }
  return { kept, truncated: true }
}

/** The host's numbers. Anything JSON can't hold is left out, so a record can always be read. */
const boundedCounters = (counters: Readonly<Record<string, number>>) =>
  Object.fromEntries(
    Object.entries(counters)
      .filter(([name, value]) => name.length <= 64 && Number.isFinite(value))
      .slice(0, SCRIPT_LIMITS.counters)
  )

interface CallEvidence {
  readonly status: ScriptOutcome
  readonly output?: ScriptOutput
  readonly error?: ScriptError
}

type EvidenceOf = Pick<ScriptCallRow, "call_id" | "receipt_id" | "status" | "recovery">

/** It was sent, and nothing says how it ended. `text`: what is known about it, or what the tool said. */
const mayHaveHappened = (text?: string): CallEvidence => ({
  status: "unknown",
  ...(text ? { output: { text } } : {}),
  error: { code: "uncertain", message: "It may already have happened. Check before doing it again." }
})

/**
 * How a call's request to an MCP server ended, by the ledger: null when none was sent. Only the
 * server's own answer is conclusive. A call is sent again under the same id only when the server
 * proved it hadn't processed it, so the last attempt decides.
 */
const mcpRequest = Effect.fnUntraced(function* (sql: Sql, rolloutId: string, call: EvidenceOf) {
  const [sent] = yield* sql<{ status: string }>`SELECT status FROM mcp_calls
    WHERE rollout_id = ${rolloutId} AND tool_call_id IN (${call.call_id}, ${call.receipt_id})
    ORDER BY attempt DESC, started_at DESC, id DESC LIMIT 1`
  if (!sent) return null
  return sent.status === "complete" || sent.status === "error" ? sent.status : "uncertain"
})

/** The subagent a call started, by its own run. */
const spawnedBy = Effect.fnUntraced(function* (sql: Sql, rolloutId: string, call: EvidenceOf) {
  const [child] = yield* sql<{ handle: string; status: string }>`SELECT agent_handle AS handle, status FROM rollouts
    WHERE spawned_by_rollout_id = ${rolloutId} AND spawned_by_call_id IN (${call.call_id}, ${call.receipt_id})
    ORDER BY created_at DESC, id DESC LIMIT 1`
  if (!child) return null
  const agent = `Subagent “${child.handle}”`
  if (child.status === "completed")
    return {
      status: "completed",
      output: { text: `${agent} finished, but the script didn't get its report. Don't start it again.` }
    } satisfies CallEvidence as CallEvidence
  return mayHaveHappened(
    child.status === "running" || child.status === "created"
      ? `${agent} was started and hasn't finished. Check it instead of starting another.`
      : `${agent} was started and stopped before it finished. What it changed remains. Check it before starting another.`
  )
})

/**
 * Whether a call the host saw fail may have happened all the same: its request left for an MCP
 * server and no answer came back. The tool's own error says only that the app stopped waiting.
 */
export const failedInDoubt = (sql: Sql, rolloutId: string, call: EvidenceOf) =>
  call.recovery === "mcp"
    ? Effect.map(mcpRequest(sql, rolloutId, call), (sent) => sent === "uncertain")
    : Effect.succeed(false)

/**
 * What storage proves about a call nobody settled. A receipt wins: the change it records was
 * made. The one exception is an MCP call's error receipt, saved for a timeout or a dropped
 * connection too, where the ledger decides. After that only a write that would have left a
 * receipt, or a ledger of what was sent, can show that nothing happened, and a subagent's own run
 * shows that it started; anything else that was dispatched may have happened.
 */
export const callEvidence = Effect.fnUntraced(function* (sql: Sql, rolloutId: string, call: EvidenceOf) {
  const [receipt] = yield* sql<{ result_json: string; is_error: number }>`SELECT result_json, is_error
    FROM rollout_receipts WHERE rollout_id = ${rolloutId} AND tool_call_id = ${call.receipt_id}`
  if (receipt) {
    const text = recoveredOperationText(JSON.parse(receipt.result_json))
    if (receipt.is_error === 1 && (yield* failedInDoubt(sql, rolloutId, call))) return mayHaveHappened(text)
    return (receipt.is_error === 1
      ? { status: "failed", output: { text }, error: { code: "tool_error", message: excerpt(text, 500) } }
      : { status: "completed", output: { text } }) satisfies CallEvidence as CallEvidence
  }
  const stopped = (code: string, message: string): CallEvidence => ({ status: "cancelled", error: { code, message } })
  if (call.status === "issued") return stopped("not_started", "It wasn't started.")
  if (call.recovery === "read") return stopped("no_result", "It was still reading. Nothing changed.")
  if (call.recovery === "receipted") return stopped("not_applied", "It didn't finish. Nothing changed.")
  if (call.recovery === "mcp") {
    const sent = yield* mcpRequest(sql, rolloutId, call)
    if (sent === null) return stopped("not_sent", "It wasn't sent.")
    if (sent === "complete")
      return {
        status: "completed",
        output: { text: "The server answered, but the answer wasn't saved." }
      } satisfies CallEvidence as CallEvidence
    if (sent === "error")
      return {
        status: "failed",
        error: { code: "server_error", message: "The server answered with an error." }
      } satisfies CallEvidence as CallEvidence
    return mayHaveHappened()
  }
  return (yield* spawnedBy(sql, rolloutId, call)) ?? mayHaveHappened()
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
  const [run] = yield* sql<{ retained_bytes: number }>`SELECT retained_bytes FROM script_runs WHERE id = ${script.id}`
  const [row] = yield* sql<{ media_json: string }>`SELECT media_json FROM script_calls
    WHERE script_id = ${script.id} AND ordinal = ${call.ordinal}`
  const before = run!.retained_bytes
  // The image an `attach_image` call named when it was issued stays its own unless nothing was attached.
  const named =
    outcome.status === "completed" || outcome.status === "unknown"
      ? (JSON.parse(row!.media_json) as ReadonlyArray<string>)
      : []
  let retained = before - jsonBytes(JSON.parse(row!.media_json))
  const error = outcome.error ? boundedError(outcome.error) : null
  if (error) retained += jsonBytes(error)
  const media = boundedList([...named, ...(outcome.media ?? [])], retained)
  retained += jsonBytes(media.kept)
  const loads = boundedList(outcome.loads ?? [], retained)
  retained += jsonBytes(loads.kept)
  const output = outcome.output ? boundedOutput(outcome.output, retained) : null
  if (output) retained += output.bytes
  const truncated = outcome.truncated === true || media.truncated || loads.truncated || output?.truncated === true
  yield* sql`UPDATE script_runs SET retained_bytes = ${retained} WHERE id = ${script.id}`
  yield* sql`UPDATE script_calls SET status = ${outcome.status},
      output_hash = ${output ? yield* putPayload(sql, script.chat_id, output.output) : null},
      truncated = ${truncated ? 1 : 0}, error_json = ${error ? JSON.stringify(error) : null},
      media_json = ${JSON.stringify(media.kept)}, loads_json = ${JSON.stringify(loads.kept)},
      dispatched_at = coalesce(dispatched_at, ${outcome.status === "completed" || outcome.status === "unknown" ? now : null}),
      ended_at = ${now}
    WHERE script_id = ${script.id} AND ordinal = ${call.ordinal}`
})

/** SQL for shared/scriptJournal.ts `asksOf`: whether an approval's id is a question a script's call asks. */
export const asks = (sql: Sql, question: string, call: string) => {
  const [q, c] = [sql.literal(question), sql.literal(call)]
  return sql`(${q} IN (${c}, ${c} || ':ask', ${c} || ':copy') OR substr(${q}, 1, length(${c}) + 7) = ${c} || ':class:')`
}

/** Settle every open call of a script from what storage proves, and withdraw its open questions. */
const reconcileCalls = Effect.fnUntraced(function* (sql: Sql, script: ScriptRow, now: number) {
  const open = yield* sql<ScriptCallRow>`SELECT * FROM script_calls
    WHERE script_id = ${script.id} AND ended_at IS NULL ORDER BY ordinal`
  for (const call of open) {
    // An answer given to a script that's gone is no permission for anything else.
    yield* sql`UPDATE tool_approvals SET status = 'cancelled'
      WHERE rollout_id = ${script.rollout_id} AND status = 'pending'
        AND EXISTS (SELECT 1 FROM script_calls c WHERE c.script_id = ${script.id} AND c.ordinal = ${call.ordinal}
          AND ${asks(sql, "tool_approvals.tool_call_id", "c.call_id")})`
    yield* writeOutcome(sql, script, call, yield* callEvidence(sql, script.rollout_id, call), now)
  }
})

const LISTED = 40
const ROLL = "roll_dice"

/** A call's text on one line. A cut roll keeps its last line, which says whether it was hidden. */
const lineText = (call: ScriptCallRow, text: string, max: number) => {
  const lines = text.split(/\s*\n\s*/).map((line) => line.trim())
  const whole = lines.join(" · ").trim()
  if (whole.length <= max) return whole
  const last = lines.at(-1)!
  return call.tool === ROLL && lines.length > 2
    ? `${excerpt(lines.slice(0, -1).join(" · "), Math.max(40, max - last.length))}… · ${last}`
    : `${excerpt(whole, max)}…`
}

/**
 * What the model is told instead of the script's own result: what it did, and what isn't known. In
 * the form of every script's result, the app's own words as the frame of one quoted body, so that
 * the run quotes it once and pages it like any other.
 */
const interruptionText = Effect.fnUntraced(function* (sql: Sql, script: ScriptRow, stopped: boolean) {
  const calls = yield* sql<ScriptCallRow>`SELECT * FROM script_calls WHERE script_id = ${script.id} ORDER BY ordinal`
  const notice = `The script ${stopped ? "was stopped" : "was interrupted"} before it returned. It won't run again by itself.`
  if (calls.length === 0) return toolData("It had not used any tool.", notice)
  const outputs = yield* readPayloads(
    sql,
    script.chat_id,
    calls.flatMap((call) => (call.output_hash === null ? [] : [call.output_hash]))
  )
  const line = (max: number) => (call: ScriptCallRow) => {
    const output = call.output_hash === null ? undefined : (outputs.get(call.output_hash) as ScriptOutput | undefined)
    const error = call.error_json === null ? undefined : (JSON.parse(call.error_json) as ScriptError)
    const text = lineText(call, output?.text ?? error?.message ?? "", max)
    return `- ${call.tool} (${call.call_id})${text ? `: ${text}` : ""}`
  }
  const group = (max: number, title: string, rows: ReadonlyArray<ScriptCallRow>) =>
    rows.length === 0
      ? []
      : [
          `${title}:`,
          ...rows.slice(0, LISTED).map(line(max)),
          ...(rows.length > LISTED ? [`- and ${rows.length - LISTED} more`] : [])
        ]
  const done = calls.filter((call) => call.status === "completed")
  const reads = done.filter((call) => call.recovery === "read" && call.tool !== ROLL)
  const count = (status: ScriptOutcome) => calls.filter((call) => call.status === status).length
  const cancelled = count("cancelled")
  const unknown = calls.filter((call) => call.status === "unknown")
  const body = (max: number) =>
    [
      ...group(max, "May have happened", unknown),
      ...group(
        max,
        "Done, and still in effect",
        done.filter((call) => call.recovery !== "read" && call.recovery !== "mcp")
      ),
      ...group(
        max,
        ANSWERED,
        done.filter((call) => call.recovery === "mcp")
      ),
      ...group(
        max,
        "Rolls",
        done.filter((call) => call.tool === ROLL && call.recovery === "read")
      ),
      ...group(
        max,
        "Failed or refused",
        calls.filter((call) => call.status === "failed" || call.status === "refused")
      ),
      ...(reads.length ? [`Lookups finished: ${reads.length}`] : []),
      ...(cancelled ? [`Not done: ${cancelled}`] : [])
    ].join("\n")
  const next = unknown.length ? `${REPEATING} Check what may have happened before doing it again.` : REPEATING
  const text = (max: number) => toolData(body(max), `${notice} ${next}`)
  const full = text(300)
  return Buffer.byteLength(full) <= SCRIPT_LIMITS.resultBytes ? full : text(60)
})

/** The outer call's receipt, if one was written: what the model was told, or will be. */
export const outerReceipt = Effect.fnUntraced(function* (sql: Sql, rolloutId: string, receiptId: string) {
  const [receipt] = yield* sql<{ result_json: string; is_error: number }>`SELECT result_json, is_error
    FROM rollout_receipts WHERE rollout_id = ${rolloutId} AND tool_call_id = ${receiptId}`
  return receipt
    ? ({
        text: recoveredOperationText(JSON.parse(receipt.result_json)),
        isError: receipt.is_error === 1
      } satisfies ScriptResult)
    : null
})

/**
 * Write the outer call's result and its receipt together, so a Resume replays exactly this text.
 * A receipt already there stays the call's one answer: the script takes its text, and `error`
 * keeps the fact that the two didn't agree. Answers the result that stands.
 */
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
  const recorded = yield* outerReceipt(sql, script.rollout_id, script.receipt_id)
  const agrees = recorded === null || (recorded.text === end.result.text && recorded.isError === end.result.isError)
  const result = recorded ?? end.result
  const status =
    agrees || end.status === "stopped" || end.status === "interrupted"
      ? end.status
      : result.isError
        ? "failed"
        : "completed"
  const error = agrees
    ? end.error
    : { code: "already_recorded", message: "This call already had a recorded result. That result was kept." }
  const media = boundedList(end.media ?? [], 0).kept
  yield* closeFunctionUses(sql, script.id, now)
  // Replays discard this attempt's changes even if the earlier receipt had exactly the same text.
  if (end.status !== "completed" || recorded !== null) yield* dropWaitingScratch(sql, script.id)
  yield* sql`UPDATE script_runs SET status = ${status}, ended_at = ${now},
      result_hash = ${yield* putPayload(sql, script.chat_id, result.text)}, is_error = ${result.isError ? 1 : 0},
      error_json = ${error ? JSON.stringify(boundedError(error)) : null}, media_json = ${JSON.stringify(media)},
      counters_json = ${JSON.stringify(boundedCounters(end.counters ?? {}))}
    WHERE id = ${script.id}`
  if (recorded !== null) return result
  yield* sql`INSERT INTO rollout_receipts ${sql.insert({
    rollout_id: script.rollout_id,
    tool_call_id: script.receipt_id,
    result_json: JSON.stringify(end.result.text),
    is_error: end.result.isError ? 1 : 0,
    created_at: yield* nextReceiptTime(sql, script.rollout_id)
  })}`
  return result
})

/** End a script without its own result: settle its calls and tell the model what they did. */
export const interruptScript = Effect.fnUntraced(function* (sql: Sql, script: ScriptRow, stopped: boolean) {
  const now = Date.now()
  yield* reconcileCalls(sql, script, now)
  const result = { text: yield* interruptionText(sql, script, stopped), isError: true }
  return yield* closeScript(sql, script, { status: stopped ? "stopped" : "interrupted", result }, now)
})

export const scriptColumns = (sql: Sql) => sql`SELECT s.id, r.chat_id, s.rollout_id, r.status AS rollout_status,
    s.outer_call_id, s.scope, s.receipt_id, s.source_hash, s.status, s.starts, s.started_at, s.retained_bytes
  FROM script_runs s JOIN rollouts r ON r.id = s.rollout_id`

interface OpenScript extends ScriptRow {
  readonly calls: number
  readonly answered: number
}

/** The scripts ended runs left open, in one run or in all of them. */
const openScripts = (sql: Sql, rolloutId?: string) =>
  sql<OpenScript>`SELECT t.*,
      (SELECT count(*) FROM script_calls c WHERE c.script_id = t.id) AS calls,
      EXISTS (SELECT 1 FROM rollout_receipts x WHERE x.rollout_id = t.rollout_id AND x.tool_call_id = t.receipt_id) AS answered
    FROM (${scriptColumns(sql)} WHERE s.status = 'running' AND r.status NOT IN ('created', 'running')
      ${rolloutId === undefined ? sql`` : sql`AND s.rollout_id = ${rolloutId}`}) t ORDER BY t.id`

/** Close one, unless it may start once more. Answers whether it was closed. */
const reconcileScript = Effect.fnUntraced(function* (sql: Sql, script: OpenScript) {
  if (script.answered === 0 && canRestart(script, script.calls)) return false
  yield* interruptScript(sql, script, script.rollout_status === "stopped").pipe(
    Effect.catchDefect((defect) =>
      Effect.fail(
        new StorageError({
          reason: "corrupt",
          operation: "ReconcileScript",
          message: `The records of script ${script.id} can't be read: ${defect instanceof Error ? defect.message : String(defect)}`
        })
      )
    )
  )
  return true
})

/**
 * Settle what an ended run left open. A script that lost its helper before any call stays open and
 * may start once more; every other one is closed with an interruption result. Nothing is run and
 * nothing is sent. A run still going is left alone.
 */
export const reconcileScripts = Effect.fnUntraced(function* (sql: Sql, rolloutId: string) {
  const open = yield* openScripts(sql, rolloutId)
  const restartable: Array<{ readonly outerCallId: string; readonly receiptId: string }> = []
  for (const script of open)
    if (!(yield* reconcileScript(sql, script)))
      restartable.push({ outerCallId: script.outer_call_id, receiptId: script.receipt_id })
  return { closed: open.length - restartable.length, restartable }
})

/**
 * The same for every ended run, at startup. Each script is settled on its own: one whose records
 * can't be read is left exactly as it was and named in the answer, and the others and their runs
 * go on. It stays open, so its run refuses to resume with the real error, it never starts again,
 * and its unsettled calls still count as ones that may have happened.
 */
export const reconcileEveryRun = Effect.fnUntraced(function* (sql: Sql) {
  const unsettled: Array<string> = []
  for (const script of yield* openScripts(sql))
    yield* sql.withTransaction(reconcileScript(sql, script)).pipe(
      Effect.catchCause(() => {
        // A parser failure may include private text from the journal.
        unsettled.push(script.id)
        return Effect.logError(`script ${script.id} of run ${script.rollout_id} couldn't be settled`)
      })
    )
  return unsettled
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
    // The images of its result stay with it. The run's own hold on one is copied with its age and
    // kind, so the copy keeps it no longer and shows it no wider than the hold it came from; nothing
    // else's is made one.
    yield* sql`INSERT INTO script_images (script_id, position, call_ordinal, media_id, source_json)
      SELECT ${id}, position, call_ordinal, media_id, source_json FROM script_images WHERE script_id = ${script.id}`
    yield* sql`INSERT OR IGNORE INTO rollout_media (rollout_id, media_id, owner_user_id, created_at, replay_only)
      SELECT ${input.targetRolloutId}, media_id, owner_user_id, created_at, replay_only FROM rollout_media
      WHERE rollout_id = ${input.sourceRolloutId}
        AND media_id IN (SELECT media_id FROM script_images WHERE script_id = ${script.id})`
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

/**
 * A subagent's tools save images under the run that started it (`ToolContext.media`), so its own run
 * holds none. One a script of its chose gets that run's hold here too, with its age: a Resume copies
 * the subagent's holds, and the other run may be over, and its images pruned, while this one goes on.
 * An image no such run holds (the user's own, say) gets none.
 */
export const holdStartersImage = (sql: Sql, userId: string, rolloutId: string, mediaId: string) =>
  sql`WITH RECURSIVE starter(id, depth) AS (
      SELECT spawned_by_rollout_id, 1 FROM rollouts WHERE id = ${rolloutId}
      UNION ALL SELECT r.spawned_by_rollout_id, s.depth + 1 FROM rollouts r JOIN starter s ON r.id = s.id
    )
    INSERT INTO rollout_media (rollout_id, media_id, owner_user_id, created_at)
    SELECT ${rolloutId}, h.media_id, h.owner_user_id, h.created_at
      FROM starter s JOIN rollout_media h ON h.rollout_id = s.id
      WHERE h.media_id = ${mediaId} AND h.owner_user_id = ${userId} AND h.replay_only = 0
      ORDER BY s.depth LIMIT 1
    ON CONFLICT (rollout_id, media_id) DO UPDATE
      SET replay_only = 0, created_at = max(rollout_media.created_at, excluded.created_at)
      WHERE rollout_media.replay_only = 1`

/** The calls the given scripts made, in the order they were issued. */
const scriptCallsOf = (sql: Sql, scriptIds: ReadonlyArray<string>) =>
  scriptIds.length === 0
    ? Effect.succeed([])
    : sql<{ call_id: string; receipt_id: string }>`SELECT call_id, receipt_id FROM script_calls
        WHERE script_id IN (SELECT value FROM json_each(${JSON.stringify(scriptIds)})) ORDER BY script_id, ordinal`

/**
 * What a version that drops outer calls drops with them: the calls each of their scripts made, the
 * subagent runs those calls started, and the images they attached to the message. A child's call id
 * is unique and stays the same in every copy of its script, while the subagent it started, and that
 * subagent's changes, stay under the run that first made the call. So subagents are found by the
 * call anywhere in the chat, also after a Resume or an edit made this run.
 */
export const droppedScriptWork = Effect.fnUntraced(function* (
  sql: Sql,
  drops: ReadonlyArray<{ readonly rolloutId: string; readonly receiptIds?: ReadonlyArray<string> }>
) {
  const receipts: Array<{ readonly rolloutId: string; readonly receiptId: string }> = []
  const subagents: Array<string> = []
  const media: Array<string> = []
  for (const drop of drops) {
    const rows = yield* sql<{
      call_id: string
      receipt_id: string
      media: string | null
    }>`SELECT c.call_id, c.receipt_id,
        CASE WHEN c.tool = ${ATTACH} AND c.status IN ('completed', 'unknown') THEN c.media_json END AS media
      FROM script_runs s JOIN script_calls c ON c.script_id = s.id
      WHERE s.rollout_id = ${drop.rolloutId}
        ${drop.receiptIds === undefined ? sql`` : sql`AND s.receipt_id IN (SELECT value FROM json_each(${JSON.stringify(drop.receiptIds)}))`}`
    if (rows.length === 0) continue
    for (const row of rows) {
      receipts.push({ rolloutId: drop.rolloutId, receiptId: row.receipt_id })
      if (row.media !== null) media.push(...(JSON.parse(row.media) as ReadonlyArray<string>))
    }
    const started = yield* sql<{ id: string }>`SELECT id FROM rollouts
      WHERE chat_id = (SELECT chat_id FROM rollouts WHERE id = ${drop.rolloutId}) AND spawned_by_rollout_id IS NOT NULL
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
