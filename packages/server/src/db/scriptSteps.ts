// A version's scripts as its Steps show them (spec/JAVASCRIPT.md §7): the journal's records with
// what a step needs beside them, read through the version they belong to. The journal is read by
// `RolloutScripts` (scriptJournalOps.ts); nothing here writes, so opening Steps settles nothing.
import { ApprovalPrompt, type SubagentRow, type ToolStep } from "@dreamspan/shared/agent.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { FunctionRevisionId } from "@dreamspan/shared/functions.ts"
import { asksOf, type ScriptError, type ScriptOutcome, type ScriptRun } from "@dreamspan/shared/scriptJournal.ts"
import { SCRIPT_SHOWN_CHARS, type ScriptCallView, type ScriptCounts } from "@dreamspan/shared/scriptSteps.ts"
import type { RolloutEffect } from "@dreamspan/shared/workshopApi.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { createHash } from "node:crypto"
import { Effect, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { callStep } from "../agent/steps.ts"
import type { FrozenTool } from "../agent/tools.ts"
import { storedRollPresentation } from "../agent/tools/dicePresentation.ts"
import { withReversions } from "./changeReversals.ts"
import { makeFunctionQueries, toDefinition } from "./functions.ts"
import { NotFound, type ReadOps, type StoredScriptStep } from "./ops.ts"
import { sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"
import { asks, callEvidence, excerpt } from "./scriptJournal.ts"
import { live, makeScriptJournalReadHandlers } from "./scriptJournalOps.ts"
import { chainOf, replySubagents, withSubagents } from "./subagents.ts"
import { query } from "./tx.ts"
import { toRolloutEffect, withNoteChats, withSwipeState } from "./workshopEffects.ts"

type Sql = SqlClient.SqlClient
type Call = ScriptRun["calls"][number]

/** How much of a result a folded script gives. */
const PREVIEW_CHARS = 500

interface StepRun {
  readonly id: string
  /** A background stage's run has a stage; the reply's own names the stage on each script. */
  readonly stageId: string | null
  readonly subagent: boolean
}

/** Whether script `s` ran in its own run, and so used that run's scratch: a copy of `p` used another's. */
const ranHere = (sql: Sql) => sql`(s.started_at IS NOT NULL AND (s.source_script_id IS NULL OR s.starts > p.starts))`

/** The live run that ran a script itself, whose scratch it used. */
const scratchOwner = (sql: Sql, scriptId: string) =>
  Effect.map(
    sql<{ rolloutId: string; scope: string | null }>`SELECT s.rollout_id AS rolloutId, s.scope FROM script_runs s
      JOIN rollouts r ON r.id = s.rollout_id AND r.status IN ('created', 'running')
      LEFT JOIN script_runs p ON p.id = s.source_script_id
      WHERE s.id = ${scriptId} AND ${ranHere(sql)}`,
    ([owner]) => owner ?? null
  )

/** The runs whose scripts a version's steps show: its own, each background stage's latest, and their subagents'. */
const stepRuns = Effect.fnUntraced(function* (sql: Sql, userId: UserId, versionId: string) {
  const [version] = yield* sql<{ rollout_id: string | null }>`SELECT v.rollout_id
    FROM versions v JOIN slots s ON s.id = v.slot_id JOIN chats c ON c.id = s.chat_id
    WHERE v.id = ${versionId} AND c.owner_user_id = ${userId}
      AND v.deleted_at IS NULL AND s.deleted_at IS NULL AND c.deleted_at IS NULL`
  if (!version) return yield* new NotFound({ entity: "version", id: versionId })
  if (version.rollout_id === null) return []
  const background = new Map<string, StepRun>()
  for (const run of yield* sql<{ id: string; stage: string | null }>`SELECT r.id,
      coalesce(json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.sidecar.stageId'), r.agent_handle, 'sidecar') AS stage
    FROM rollouts r LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
    WHERE r.spawned_by_rollout_id = ${version.rollout_id} AND r.role = 'sidecar'
    ORDER BY r.started_at, r.id`)
    background.set(run.stage!, { id: run.id, stageId: run.stage, subagent: false })
  const runs: Array<StepRun> = [{ id: version.rollout_id, stageId: null, subagent: false }, ...background.values()]
  for (const run of [...runs]) {
    // Which subagents a resumed reply kept is read from its transcript: only where one has a script.
    const [scripted] = yield* sql`SELECT 1 FROM rollouts r JOIN script_runs s ON s.rollout_id = r.id
      WHERE r.role = 'subagent' AND r.spawned_by_rollout_id IN
        (SELECT value FROM json_each(${JSON.stringify(yield* chainOf(sql, run.id))})) LIMIT 1`
    if (!scripted) continue
    for (const child of yield* replySubagents(sql, run.id)) runs.push({ id: child.id, stageId: null, subagent: true })
  }
  return runs
})

const settled = (call: Pick<Call, "status">) => call.status !== "issued" && call.status !== "dispatched"

const between = (from: number | null, to: number | null) =>
  from === null || to === null ? null : Math.max(0, Math.round(to - from))

/**
 * A script that was stopped or cut off is closed when something next looks at its run: at once, at
 * the next start of the server, or when the reply is resumed days later. The record doesn't say
 * which, so neither its time nor that of the calls closed with it is one.
 */
const cutOff = (status: ScriptRun["status"]) => status === "stopped" || status === "interrupted"

interface ListedScript {
  readonly id: string
  readonly chat_id: string
  readonly rollout_id: string
  readonly rollout_status: string
  readonly outer_call_id: string
  readonly scope: string | null
  readonly status: ScriptRun["status"]
  readonly error_json: string | null
  readonly started_at: number | null
  readonly ended_at: number | null
  readonly ran_here: number
  readonly preview: string | null
}

type OpenCall = Parameters<typeof callEvidence>[2] & { readonly script_id: string }

/**
 * The runs' scripts at a glance, or one of them. Read again and again while one runs, so storage
 * does the counting: no code, argument, output or change is read, and of a result only its start.
 */
const summaries = Effect.fnUntraced(function* (sql: Sql, runs: ReadonlyArray<StepRun>, scriptId?: string) {
  const within = (ids: ReadonlyArray<string>) => sql`(SELECT value FROM json_each(${JSON.stringify(ids)}))`
  const scripts = yield* sql<ListedScript>`SELECT s.id, r.chat_id, s.rollout_id, r.status AS rollout_status,
      s.outer_call_id, s.scope, s.status, s.error_json, s.started_at, s.ended_at,
      ${ranHere(sql)} AS ran_here, substr(json_extract(b.json, '$'), 1, ${PREVIEW_CHARS}) AS preview
    FROM script_runs s JOIN rollouts r ON r.id = s.rollout_id
    LEFT JOIN script_runs p ON p.id = s.source_script_id
    LEFT JOIN script_payloads b ON b.chat_id = r.chat_id AND b.hash = s.result_hash
    WHERE s.rollout_id IN ${within(runs.map((run) => run.id))}
      ${scriptId === undefined ? sql`` : sql`AND s.id = ${scriptId}`} ORDER BY s.id`
  if (scripts.length === 0) return []
  const listed = within(scripts.map((script) => script.id))
  const counted = new Map<string, { -readonly [K in keyof ScriptCounts]: number }>()
  const countsOf = (id: string) => {
    let counts = counted.get(id)
    if (!counts)
      counted.set(
        id,
        (counts = { total: 0, completed: 0, failed: 0, refused: 0, cancelled: 0, unknown: 0, open: 0, waiting: 0 })
      )
    return counts
  }
  for (const row of yield* sql<{ script_id: string; status: Call["status"]; n: number }>`SELECT script_id, status,
      count(*) AS n FROM script_calls WHERE script_id IN ${listed} GROUP BY script_id, status`) {
    const counts = countsOf(row.script_id)
    counts.total += row.n
    counts[row.status === "issued" || row.status === "dispatched" ? "open" : row.status] += row.n
  }
  const ended = new Map(
    scripts.flatMap((script) =>
      script.status === "running" && !live(script.rollout_status) ? [[script.id, script] as const] : []
    )
  )
  // Its run ended before it was closed: its open calls stand as storage proves them.
  if (ended.size > 0)
    for (const call of yield* sql<OpenCall>`SELECT script_id, call_id, receipt_id, status, recovery
        FROM script_calls WHERE script_id IN ${within([...ended.keys()])} AND ended_at IS NULL`) {
      const counts = countsOf(call.script_id)
      counts.open -= 1
      counts[(yield* callEvidence(sql, ended.get(call.script_id)!.rollout_id, call)).status] += 1
    }
  const asking = new Set<string>()
  const wait = (row: { readonly script_id: string; readonly call_id: string }) => {
    const key = `${row.script_id} ${row.call_id}`
    if (asking.has(key)) return
    asking.add(key)
    countsOf(row.script_id).waiting += 1
  }
  if (scripts.some((script) => script.status === "running" && live(script.rollout_status)))
    for (const row of yield* sql<{ script_id: string; call_id: string }>`SELECT c.script_id, c.call_id
        FROM script_runs s JOIN rollouts r ON r.id = s.rollout_id AND r.status IN ('created', 'running')
        JOIN tool_approvals a ON a.rollout_id = s.rollout_id AND a.status = 'pending'
        JOIN script_calls c ON c.script_id = s.id AND c.ended_at IS NULL
          AND ${asks(sql, "a.tool_call_id", "c.call_id")}
        WHERE s.id IN ${listed} AND s.status = 'running'`)
      wait(row)
  // A detached subagent works and asks on after its script has ended.
  const working = new Map<string, Set<string>>()
  for (const row of yield* sql<{ script_id: string; call_id: string; asks: number }>`SELECT c.script_id, c.call_id,
      EXISTS (SELECT 1 FROM tool_approvals a WHERE a.rollout_id = k.id AND a.status = 'pending') AS asks
      FROM rollouts k CROSS JOIN script_calls c ON c.call_id = k.spawned_by_call_id
      WHERE k.status IN ('created', 'running') AND k.role = 'subagent' AND k.chat_id = ${scripts[0]!.chat_id}
        AND c.script_id IN ${listed}`) {
    const calls = working.get(row.script_id) ?? new Set()
    working.set(row.script_id, calls.add(row.call_id))
    if (row.asks === 1) wait(row)
  }
  const changes = new Map(
    (yield* sql<{ id: string; n: number }>`SELECT s.id, count(*) AS n FROM script_runs s
      JOIN script_calls c ON c.script_id = s.id
      JOIN rollout_effects e ON e.rollout_id = s.rollout_id AND e.tool_call_id = c.receipt_id
      WHERE s.id IN ${listed} GROUP BY s.id`).map((row) => [row.id, row.n])
  )
  // What is kept beside the calls. An ended script's output and report are fixed; a running one's
  // are few enough to read each time.
  const saved = new Map(
    (yield* sql<{ script_id: string; scratch: number; text: string | null; settled: number; resets: number }>`
      SELECT s.id AS script_id, d.scratch_json IS NOT NULL AS scratch,
        CASE WHEN s.status = 'running' THEN d.logs_truncated || d.logs_json || coalesce(d.scratch_json, '') END AS text,
        EXISTS (SELECT 1 FROM script_scratch_outcomes o WHERE o.script_id = s.id) AS settled,
        (SELECT count(*) FROM script_scratch_resets x WHERE x.script_id = s.id) AS resets
      FROM script_runs s LEFT JOIN script_details d ON d.script_id = s.id WHERE s.id IN ${listed}`).map(
      (row) => [row.script_id, row] as const
    )
  )
  const uses = new Map(
    (yield* sql<{ script_id: string; n: number; ended: number }>`SELECT script_id, count(*) AS n,
        count(ended_at) AS ended FROM script_function_uses WHERE script_id IN ${listed} GROUP BY script_id`).map(
      (row) => [row.script_id, row] as const
    )
  )
  const noted = (id: string) => {
    const { text, settled, resets } = saved.get(id)!
    const used = uses.get(id)
    const digest = text ? createHash("sha256").update(text).digest("base64url").slice(0, 12) : ""
    return [used?.n ?? 0, used?.ended ?? 0, settled, resets, digest].join("/")
  }
  const position = new Map(runs.map((run, i) => [run.id, i]))
  return scripts
    .toSorted((a, b) => position.get(a.rollout_id)! - position.get(b.rollout_id)!)
    .map((script): StoredScriptStep => {
      const run = runs[position.get(script.rollout_id)!]!
      const status = ended.has(script.id) ? "interrupted" : script.status
      return {
        id: script.id,
        callId: script.outer_call_id,
        rolloutId: script.rollout_id,
        subagent: run.subagent,
        stageId: run.stageId ?? script.scope,
        status,
        runLive: live(script.rollout_status),
        scratch: saved.get(script.id)!.scratch === 1,
        scratchOwner:
          script.ran_here === 1 && live(script.rollout_status)
            ? { rolloutId: script.rollout_id, scope: script.scope }
            : null,
        noted: noted(script.id),
        counts: countsOf(script.id),
        working: working.get(script.id)?.size ?? 0,
        changes: changes.get(script.id) ?? 0,
        ms: cutOff(status) ? null : between(script.started_at, script.ended_at),
        preview: script.preview === null ? null : excerpt(script.preview, PREVIEW_CHARS),
        error: script.error_json === null ? null : (JSON.parse(script.error_json) as ScriptError)
      }
    })
})

/** Arguments with long texts cut; a value that is itself long shows as the start of its JSON. */
const cutArgs = (args: unknown) => {
  if (args === undefined || JSON.stringify(args).length <= SCRIPT_SHOWN_CHARS) return { args, clipped: false }
  if (args === null || typeof args !== "object" || Array.isArray(args))
    return { args: { value: excerpt(JSON.stringify(args), SCRIPT_SHOWN_CHARS) }, clipped: true }
  let left: number = SCRIPT_SHOWN_CHARS
  const kept: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (left <= 0) break
    const text = typeof value === "string" ? value : JSON.stringify(value)
    kept[key] = text.length <= left ? value : `${excerpt(text, left)}…`
    left -= key.length + text.length
  }
  return { args: kept, clipped: true }
}

/** A run ended without its script being closed yet: what storage proves about its open calls. */
const withEvidence = Effect.fnUntraced(function* (sql: Sql, script: ScriptRun) {
  if (script.status !== "interrupted" || script.calls.every(settled)) return script
  const calls = yield* Effect.forEach(script.calls, (call) =>
    settled(call)
      ? Effect.succeed(call)
      : Effect.map(
          callEvidence(sql, script.rolloutId, {
            call_id: call.callId,
            receipt_id: call.receiptId,
            status: call.status,
            recovery: call.recovery
          }),
          (found): Call => ({
            ...call,
            status: found.status,
            ...(found.output ? { output: found.output } : {}),
            error: found.error ?? null
          })
        )
  )
  return { ...script, calls }
})

interface Questions {
  /** What it asks now, as the server described it. */
  readonly prompt?: ApprovalPrompt
  readonly answered: ReadonlyArray<string>
}

const promptOf = (json: string) => Option.getOrUndefined(Schema.decodeUnknownOption(ApprovalPrompt)(JSON.parse(json)))

/** The questions each call of a script asked in this run: a permit first, and any its work then needed. */
const questionsOf = Effect.fnUntraced(function* (sql: Sql, script: ScriptRun) {
  const rows = yield* sql<{ call: string; question: string; prompt: string | null }>`SELECT c.call_id AS call,
      a.tool_call_id AS question, CASE WHEN a.status = 'pending' THEN a.prompt_json END AS prompt
    FROM tool_approvals a JOIN script_calls c ON c.script_id = ${script.id}
      AND ${asks(sql, "a.tool_call_id", "c.call_id")}
    WHERE a.rollout_id = ${script.rolloutId} ORDER BY a.created_at, a.tool_call_id`
  return new Map<string, Questions>(
    [...Map.groupBy(rows, (row) => row.call)].map(([call, asked]) => {
      const prompt = asked.flatMap((row) => (row.prompt === null ? [] : [promptOf(row.prompt)])).at(-1)
      return [
        call,
        {
          ...(prompt ? { prompt } : {}),
          answered: asked.flatMap((row) => (row.prompt === null ? [row.question] : []))
        }
      ]
    })
  )
})

const atWork = (row: SubagentRow) => ["queued", "running", "waiting"].includes(row.status)

/**
 * A subagent's row is read from what it stored, which has no question: those it waits on now, each
 * on its own step. One a script of the subagent's asks is on that script's step, as it is live.
 */
const withSubagentQuestions = Effect.fnUntraced(function* (sql: Sql, steps: ReadonlyArray<ToolStep>) {
  const ids = steps.flatMap((step) => (step.subagent && atWork(step.subagent) ? [step.subagent.rolloutId] : []))
  if (ids.length === 0) return steps
  const rows = yield* sql<{ run: string; question: string; outer: string | null; prompt: string }>`
    SELECT a.rollout_id AS run, a.tool_call_id AS question, a.prompt_json AS prompt,
      (SELECT s.outer_call_id FROM script_runs s JOIN script_calls c ON c.script_id = s.id
        WHERE s.rollout_id = a.rollout_id AND ${asks(sql, "a.tool_call_id", "c.call_id")} LIMIT 1) AS outer
    FROM tool_approvals a WHERE a.status = 'pending'
      AND a.rollout_id IN (SELECT value FROM json_each(${JSON.stringify(ids)})) ORDER BY a.created_at, a.tool_call_id`
  if (rows.length === 0) return steps
  const byRun = Map.groupBy(rows, (row) => row.run)
  return steps.map((step) => {
    const asked = step.subagent && byRun.get(step.subagent.rolloutId)
    if (!step.subagent || !asked) return step
    const inside = [...(step.subagent.steps ?? [])]
    for (const { question, outer, prompt: json } of asked) {
      const prompt = promptOf(json)
      const at = inside.findLastIndex(
        (one) => one.kind === "tool" && one.status === "running" && (one.id === outer || asksOf(one.id, question))
      )
      const child = inside[at]
      if (prompt && child?.kind === "tool")
        inside[at] = { ...child, ...prompt.presentation, status: "waiting", approval: prompt }
    }
    return { ...step, subagent: { ...step.subagent, status: "waiting" as const, steps: inside } }
  })
})

/** The calls' changes, whichever run made them (a copied call's stay with its first), as Changes lists them. */
const effectsOf = Effect.fnUntraced(function* (sql: Sql, userId: UserId, script: ScriptRun) {
  if (script.calls.every((call) => call.effects.length === 0)) return new Map<string, Array<RolloutEffect>>()
  const rows = yield* sql<Parameters<typeof toRolloutEffect>[0]>`SELECT e.* FROM rollout_effects e
    JOIN rollouts r ON r.id = e.rollout_id JOIN rollouts own ON own.id = ${script.rolloutId} AND own.chat_id = r.chat_id
    WHERE e.tool_call_id IN (SELECT value FROM json_each(${JSON.stringify(script.calls.map((call) => call.receiptId))}))
    ORDER BY e.created_at, e.rollout_id, e.seq`
  const listed = yield* withSwipeState(
    sql,
    userId,
    yield* withNoteChats(
      sql,
      yield* withReversions(
        sql,
        rows.map((row) => ({ ...toRolloutEffect(row), outerCallId: script.outerCallId }))
      )
    )
  )
  return Map.groupBy(listed, (effect) => effect.toolCallId)
})

/** The transcript a script's calls would have: only what finds the subagents they started. */
const asTranscript = (calls: ReadonlyArray<Call>) =>
  [
    {
      role: "assistant",
      timestamp: 0,
      content: calls.map((call) => ({ type: "toolCall", id: call.callId, name: call.tool, arguments: {} }))
    }
  ] as unknown as ReadonlyArray<AgentMessage>

const stepStatus = (outcome: ScriptOutcome | null, waiting: boolean): ToolStep["status"] =>
  outcome === null ? (waiting ? "waiting" : "running") : outcome === "completed" ? "done" : "error"

export const makeScriptStepReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const journal = yield* makeScriptJournalReadHandlers
  const functions = makeFunctionQueries(sql)

  /** That the script is among those the version's steps show. */
  const shownScript = Effect.fnUntraced(function* (userId: UserId, versionId: string, scriptId: string) {
    const runs = yield* stepRuns(sql, userId, versionId)
    const [found] = yield* sql<{ chat_id: string }>`SELECT r.chat_id FROM script_runs s
      JOIN rollouts r ON r.id = s.rollout_id WHERE s.id = ${scriptId}
        AND s.rollout_id IN (SELECT value FROM json_each(${JSON.stringify(runs.map((run) => run.id))}))`
    return found ?? (yield* new NotFound({ entity: "script", id: scriptId }))
  })

  const callView = (
    script: ScriptRun,
    call: Call,
    tool: FrozenTool | undefined,
    questions: Questions | undefined,
    effects: ReadonlyArray<RolloutEffect>,
    whole: boolean
  ): ScriptCallView => {
    const outcome = settled(call) ? (call.status as ScriptOutcome) : null
    // Once the run has ended, nobody waits for an answer.
    const prompt = script.status === "running" && outcome === null ? questions?.prompt : undefined
    const args = whole ? { args: call.args, clipped: false } : cutArgs(call.args)
    const text = call.output?.text ?? call.error?.message
    const data = call.output?.data === undefined ? undefined : JSON.stringify(call.output.data, null, 2)
    const cut = (value: string) => (whole ? value : excerpt(value, SCRIPT_SHOWN_CHARS))
    const hidden = call.tool === "roll_dice" && (call.args as { hidden?: unknown } | undefined)?.hidden === true
    const presentation =
      prompt?.presentation ??
      call.output?.presentation ??
      (call.tool === "roll_dice" && outcome === "completed"
        ? storedRollPresentation(call.output?.data, call.args)
        : undefined)
    return {
      step: {
        // The line is made from the arguments as kept, before any cut.
        ...callStep({ id: call.callId, name: call.tool, args: call.args ?? {} }, tool),
        args: args.args ?? {},
        ...(hidden ? { subtitle: "Hidden" } : {}),
        ...presentation,
        ...(prompt ? { approval: prompt } : {}),
        status: stepStatus(outcome, prompt !== undefined),
        ...(text === undefined ? {} : { result: cut(text) })
      },
      outcome,
      // Closed with its script, whenever that was, and not when it ended.
      ms: cutOff(script.status) && call.endedAt === script.endedAt ? null : between(call.dispatchedAt, call.endedAt),
      ...(data === undefined ? {} : { data: cut(data) }),
      clipped:
        args.clipped ||
        (!whole && ((text?.length ?? 0) > SCRIPT_SHOWN_CHARS || (data?.length ?? 0) > SCRIPT_SHOWN_CHARS)),
      truncated: call.truncated,
      ...(call.args === undefined ? { droppedArgsBytes: call.argsBytes } : {}),
      error: call.error,
      approval: call.approval,
      answered: questions?.answered ?? [],
      media: call.media,
      loads: call.loads,
      effects
    }
  }

  return {
    StepScripts: ({ userId, versionId }) =>
      Effect.gen(function* () {
        return yield* summaries(sql, yield* stepRuns(sql, userId, versionId))
      }).pipe(query("StepScripts")),

    StepScript: ({ userId, versionId, scriptId, callId }) =>
      Effect.gen(function* () {
        const missing = new NotFound({ entity: "script", id: scriptId })
        const runs = yield* stepRuns(sql, userId, versionId)
        const [summary] = yield* summaries(sql, runs, scriptId)
        if (!summary) return yield* missing
        const run = { id: summary.rolloutId }
        const [stored] = yield* journal.RolloutScripts({
          userId,
          rolloutId: run.id,
          scriptIds: [scriptId],
          ...(callId === undefined ? { steps: true } : { callIds: [callId] }),
          detail: true
        })
        if (!stored) return yield* missing
        const script = yield* withEvidence(sql, stored)
        const calls = callId === undefined ? script.calls : script.calls.filter((call) => call.callId === callId)
        if (callId !== undefined && calls.length === 0)
          return yield* new NotFound({ entity: "script call", id: callId })
        const [frozen] = yield* sql<{ tools: string | null }>`
          SELECT json_extract(${sql.literal(sqlSnapshotMeta("p"))}, '$.agent.tools') AS tools
          FROM rollout_payloads p WHERE p.rollout_id = ${run.id}`
        const tools = new Map(
          (frozen?.tools ? (JSON.parse(frozen.tools) as ReadonlyArray<FrozenTool>) : []).map((t) => [t.name, t])
        )
        const questions = yield* questionsOf(sql, script)
        const effects = yield* effectsOf(sql, userId, { ...script, calls })
        const views = calls.map((call) =>
          callView(
            script,
            call,
            tools.get(call.tool),
            questions.get(call.callId),
            effects.get(call.receiptId) ?? [],
            callId !== undefined
          )
        )
        const steps = yield* withSubagentQuestions(
          sql,
          yield* withSubagents(
            sql,
            run.id,
            views.map((view) => view.step),
            asTranscript(calls)
          )
        )
        return {
          ...summary,
          source: script.source ?? "",
          result: script.result,
          media: script.media,
          calls: views.map((view, i) => ({ ...view, step: steps[i]! })),
          ...(script.details ? { details: script.details } : {}),
          scratchOwner: callId === undefined ? summary.scratchOwner : null
        }
      }).pipe(query("StepScript")),

    StepScriptScratch: ({ userId, versionId, scriptId }) =>
      Effect.andThen(shownScript(userId, versionId, scriptId), scratchOwner(sql, scriptId)).pipe(
        query("StepScriptScratch")
      ),

    StepScriptFunction: ({ userId, versionId, scriptId, frame }) =>
      Effect.gen(function* () {
        const { chat_id } = yield* shownScript(userId, versionId, scriptId)
        const [use] = yield* sql<{ function_id: string; revision_id: string }>`SELECT function_id, revision_id
          FROM script_function_uses WHERE script_id = ${scriptId} AND ordinal = ${frame}`
        if (!use) return yield* new NotFound({ entity: "script function", id: `${scriptId}:${frame}` })
        // The record is only names: the function must still be this user's, of this chat or the library.
        const [owned] = yield* sql`SELECT 1 FROM js_functions WHERE id = ${use.function_id}
          AND owner_user_id = ${userId} AND (chat_id IS NULL OR chat_id = ${chat_id})`
        if (!owned) return null
        const row = yield* functions
          .revisionOf(use.function_id, use.revision_id)
          .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
        return (
          row && {
            revisionId: row.id as FunctionRevisionId,
            definition: toDefinition(row, row.body),
            createdAt: row.created_at
          }
        )
      }).pipe(query("StepScriptFunction"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
