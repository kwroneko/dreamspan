// A version's scripts as its Steps show them (spec/JAVASCRIPT.md §7): the journal's records with
// what a step needs beside them, read through the version they belong to. The journal is read by
// `RolloutScripts` (scriptJournalOps.ts); nothing here writes, so opening Steps settles nothing.
import { ApprovalPrompt, type ToolStep } from "@dreamspan/shared/agent.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { ScriptOutcome, ScriptRun } from "@dreamspan/shared/scriptJournal.ts"
import {
  SCRIPT_SHOWN_CHARS,
  type ScriptCallView,
  type ScriptCounts,
  type ScriptStep
} from "@dreamspan/shared/scriptSteps.ts"
import type { RolloutEffect } from "@dreamspan/shared/workshopApi.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Effect, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { callStep } from "../agent/steps.ts"
import type { FrozenTool } from "../agent/tools.ts"
import { withReversions } from "./changeReversals.ts"
import { NotFound, type ReadOps } from "./ops.ts"
import { sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"
import { callEvidence, excerpt } from "./scriptJournal.ts"
import { makeScriptJournalReadHandlers } from "./scriptJournalOps.ts"
import { replySubagents, withSubagents } from "./subagents.ts"
import { query } from "./tx.ts"
import { toRolloutEffect, withSwipeState } from "./workshopEffects.ts"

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

/** The runs whose steps a version shows: its own, each background stage's latest, and their subagents'. */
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
  for (const run of [...runs])
    for (const child of yield* replySubagents(sql, run.id)) runs.push({ id: child.id, stageId: null, subagent: true })
  return runs
})

const countsOf = (script: ScriptRun): ScriptCounts => {
  const n = (status: Call["status"]) => script.calls.filter((call) => call.status === status).length
  return {
    total: script.calls.length,
    completed: n("completed"),
    failed: n("failed"),
    refused: n("refused"),
    cancelled: n("cancelled"),
    unknown: n("unknown"),
    open: n("issued") + n("dispatched"),
    waiting: script.calls.filter((call) => asking(script, call)).length
  }
}

const settled = (call: Call) => call.status !== "issued" && call.status !== "dispatched"
/** Its question is still the user's to answer: once the run has ended, nobody waits for it. */
const asking = (script: ScriptRun, call: Call) =>
  script.status === "running" && !settled(call) && call.approval === "pending"

const between = (from: number | null, to: number | null) =>
  from === null || to === null ? null : Math.max(0, Math.round(to - from))

const summary = (script: ScriptRun, run: StepRun): ScriptStep => ({
  id: script.id,
  callId: script.outerCallId,
  rolloutId: script.rolloutId,
  subagent: run.subagent,
  stageId: run.stageId ?? script.scope,
  status: script.status,
  counts: countsOf(script),
  ms: between(script.startedAt, script.endedAt),
  preview: script.result === null ? null : excerpt(script.result.text, PREVIEW_CHARS),
  error: script.error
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

/** The questions a script's calls ask the user now, as the server described them. */
const openPrompts = Effect.fnUntraced(function* (sql: Sql, script: ScriptRun) {
  const ids = script.calls.filter((call) => asking(script, call)).map((call) => call.callId)
  if (ids.length === 0) return new Map<string, ApprovalPrompt>()
  const rows = yield* sql<{ call: string; prompt: string }>`SELECT tool_call_id AS call, prompt_json AS prompt
    FROM tool_approvals WHERE rollout_id = ${script.rolloutId} AND status = 'pending'
      AND tool_call_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`
  return new Map(
    rows.flatMap((row) => {
      const prompt = Schema.decodeUnknownOption(ApprovalPrompt)(JSON.parse(row.prompt))
      return Option.isSome(prompt) ? [[row.call, prompt.value] as const] : []
    })
  )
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
    yield* withReversions(
      sql,
      rows.map((row) => ({ ...toRolloutEffect(row), outerCallId: script.outerCallId }))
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

  const callView = (
    script: ScriptRun,
    call: Call,
    tool: FrozenTool | undefined,
    prompt: ApprovalPrompt | undefined,
    effects: ReadonlyArray<RolloutEffect>,
    whole: boolean
  ): ScriptCallView => {
    const outcome = settled(call) ? (call.status as ScriptOutcome) : null
    const waiting = asking(script, call) && prompt !== undefined
    const args = whole ? { args: call.args, clipped: false } : cutArgs(call.args)
    const text = call.output?.text ?? call.error?.message
    const data = call.output?.data === undefined ? undefined : JSON.stringify(call.output.data, null, 2)
    const cut = (value: string) => (whole ? value : excerpt(value, SCRIPT_SHOWN_CHARS))
    const hidden = call.tool === "roll_dice" && (call.args as { hidden?: unknown } | undefined)?.hidden === true
    return {
      step: {
        // The line is made from the arguments as kept, before any cut.
        ...callStep({ id: call.callId, name: call.tool, args: call.args ?? {} }, tool),
        args: args.args ?? {},
        ...(hidden ? { subtitle: "Hidden" } : {}),
        ...(waiting ? { ...prompt.presentation, approval: prompt } : {}),
        status: stepStatus(outcome, waiting),
        ...(text === undefined ? {} : { result: cut(text) })
      },
      outcome,
      ms: between(call.dispatchedAt, call.endedAt),
      ...(data === undefined ? {} : { data: cut(data) }),
      clipped:
        args.clipped ||
        (!whole && ((text?.length ?? 0) > SCRIPT_SHOWN_CHARS || (data?.length ?? 0) > SCRIPT_SHOWN_CHARS)),
      truncated: call.truncated,
      ...(call.args === undefined ? { droppedArgsBytes: call.argsBytes } : {}),
      error: call.error,
      approval: call.approval,
      media: call.media,
      loads: call.loads,
      effects
    }
  }

  return {
    StepScripts: ({ userId, versionId }) =>
      Effect.gen(function* () {
        const runs = yield* stepRuns(sql, userId, versionId)
        const used = new Set(
          (yield* sql<{ id: string }>`SELECT DISTINCT rollout_id AS id FROM script_runs
            WHERE rollout_id IN (SELECT value FROM json_each(${JSON.stringify(runs.map((run) => run.id))}))`).map(
            (row) => row.id
          )
        )
        const listed: Array<ScriptStep> = []
        for (const run of runs) {
          if (!used.has(run.id)) continue
          for (const script of yield* journal.RolloutScripts({ userId, rolloutId: run.id }))
            listed.push(summary(yield* withEvidence(sql, script), run))
        }
        return listed
      }).pipe(query("StepScripts")),

    StepScript: ({ userId, versionId, scriptId, callId }) =>
      Effect.gen(function* () {
        const missing = new NotFound({ entity: "script", id: scriptId })
        const runs = yield* stepRuns(sql, userId, versionId)
        const [row] = yield* sql<{ rollout_id: string }>`SELECT rollout_id FROM script_runs WHERE id = ${scriptId}`
        const run = runs.find((one) => one.id === row?.rollout_id)
        if (!run) return yield* missing
        const [stored] = yield* journal.RolloutScripts({
          userId,
          rolloutId: run.id,
          scriptIds: [scriptId],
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
        const prompts = yield* openPrompts(sql, script)
        const effects = yield* effectsOf(sql, userId, { ...script, calls })
        const views = calls.map((call) =>
          callView(
            script,
            call,
            tools.get(call.tool),
            prompts.get(call.callId),
            effects.get(call.receiptId) ?? [],
            callId !== undefined
          )
        )
        const steps = yield* withSubagents(
          sql,
          run.id,
          views.map((view) => view.step),
          asTranscript(calls)
        )
        return {
          ...summary(script, run),
          source: script.source ?? "",
          result: script.result,
          media: script.media,
          calls: views.map((view, i) => ({ ...view, step: steps[i]! }))
        }
      }).pipe(query("StepScript"))
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
