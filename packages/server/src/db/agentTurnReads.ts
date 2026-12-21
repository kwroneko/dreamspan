// The history browser's reads (ARCHITECTURE.md, "Agent history"): one agent's turns along a branch,
// projected from what its runs already stored. A page reads the transcripts of its own turns only;
// swipes and other turns are known by their compact metadata.
import type {
  HistoryAgent,
  HistoryAttempt,
  HistoryEvent,
  HistoryEventDetail,
  HistoryRange,
  HistoryRun,
  HistoryRunStatus,
  HistoryTurn
} from "@dreamspan/shared/agentHistoryApi.ts"
import {agentToken} from "@dreamspan/shared/agentAudience.ts"
import {stageView} from "./stageAudience.ts"
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { TurnReminder } from "@dreamspan/shared/thinkingPreservation.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { placedSteps } from "../agent/steps.ts"
import type { FrozenTool } from "../agent/tools.ts"
import {
  FINISH_STAGE,
  sliceTranscriptStages,
  stageBoundaryMessage,
  type StageInspectionMeta
} from "../agent/workflowEngine.ts"
import type { CapturedRequestTools } from "../providers/requestTools.ts"
import { inFork, shownJoin, thinkingHiddenIn, versionDeletedIn, viewAt } from "./forkState.ts"
import { contextExcludedIn } from "./lcmVisibility.ts"
import { NotFound, type ReadOps } from "./ops.ts"
import { hydratePayloadValue, sqlSentMeta, sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"
import {
  activePathSlots,
  type PathSlotInfo,
  readPathTurnReminders,
  validCompactionsOnPath
} from "./thinkingPreservation.ts"
import { query } from "./tx.ts"

/** Turns a page asks for, and the events after which it stops early. */
const PAGE_TURNS = 12
const PAGE_EVENTS = 400
/** The most turns a reader's loaded span reads again at once. */
const SPAN_TURNS = 60
const EXCERPT = 400

/** An event before its text is cut to an excerpt. */
type FullEvent = Omit<HistoryEvent, "text" | "truncated"> & {
  readonly text: string
  readonly args?: string
}

const parse = <A>(json: string | null): A | null => {
  if (json === null) return null
  try {
    return JSON.parse(json) as A
  } catch {
    return null
  }
}

const runStatus = (status: string): HistoryRunStatus =>
  status === "completed"
    ? "finished"
    : status === "pending" || status === "created" || status === "running"
      ? "running"
      : status === "failed"
        ? "failed"
        : "stopped"

type StageMetas = Readonly<Record<string, StageInspectionMeta>>

/** Stages by id as a run's metadata names them; a run from before stages had ids gets its phases' names. */
const stagesOf = (stages: string | null, phases: string | null): StageMetas => {
  const recorded = parse<Record<string, StageInspectionMeta>>(stages)
  if (recorded !== null && Object.keys(recorded).length > 0) return recorded
  const legacy = parse<Record<string, unknown>>(phases)
  if (legacy === null) return {}
  return {
    ...("prep" in legacy ? { prep: { stageId: "prep", stageName: "Prep", stageKind: "stage", phase: "prep" } } : {}),
    ...("write" in legacy
      ? { reply: { stageId: "reply", stageName: "Reply", stageKind: "reply", phase: "write" } }
      : {}),
    ...("post" in legacy
      ? { post: { stageId: "post", stageName: "Post-sync", stageKind: "stage", phase: "post" } }
      : {})
  }
}

/** The recorded stage an agent is: `""` is whichever stage wrote the reply. */
const metaOf = (stages: StageMetas, stageId: string): StageInspectionMeta | null =>
  stageId === ""
    ? (Object.values(stages).find((s) => s.stageKind === "reply") ?? null)
    : stages[stageId]?.stageKind === "stage"
      ? stages[stageId]
      : null

interface Segment {
  readonly stageId: string
  readonly stageName: string
  readonly kind: "reply" | "stage"
  readonly messages: ReadonlyArray<AgentMessage>
  /** Whether another stage's work follows it: it had finished, however the run ended. */
  readonly followed: boolean
}

const segmentsOf = (messages: ReadonlyArray<AgentMessage>): ReadonlyArray<Segment> => {
  if (messages.length === 0) return []
  const slices = sliceTranscriptStages(messages)
  if (slices.length === 0) return [{ stageId: "reply", stageName: "Reply", kind: "reply", messages, followed: false }]
  return slices.map((s, i) => ({ ...s, followed: i < slices.length - 1 }))
}

interface Handoff {
  readonly callId: string
  readonly from: string
  readonly fromName: string
  /** The recipient's stage id (Reply's own included); null when the record doesn't say. */
  readonly to: string | null
  readonly text: string
}

/** The one recipient a finishing call's definition names (`finishStageDefinition`). */
const recipientIn = (description: string) => /hand off to ".*" \(([^()]+)\)\./.exec(description)?.[1] ?? null

/** The same, from the definitions a stage's saved request declared (`CapturedRequestTools`). */
const recipientInRequest = (stage: unknown): string | null => {
  const definitions = (stage as { toolDeclarations?: CapturedRequestTools } | null)?.toolDeclarations?.definitions ?? {}
  for (const json of Object.values(definitions)) {
    const definition = parse<{ name?: string; description?: string }>(json)
    if (definition?.name === FINISH_STAGE) return recipientIn(definition.description ?? "")
  }
  return null
}

/** What a stage's finishing calls handed on, and to whom where the call or its frozen definition says. */
const handoffsFrom = (segment: Segment, tools: ReadonlyArray<FrozenTool>): ReadonlyArray<Handoff> => {
  // One definition stands for every stage of a combined run, so it names this stage's recipient
  // only when it is this stage's.
  const definition = tools.find((t) => t.name === FINISH_STAGE && t.label === `Finished ${segment.stageName}`)
  const single = recipientIn(definition?.description ?? "")
  const rejected = new Set(
    segment.messages.flatMap((m) => (m.role === "toolResult" && m.isError ? [m.toolCallId] : []))
  )
  return segment.messages.flatMap((m) =>
    m.role !== "assistant"
      ? []
      : m.content.flatMap((part): ReadonlyArray<Handoff> => {
          if (part.type !== "toolCall" || rejected.has(part.id)) return []
          if (part.name !== FINISH_STAGE && part.name !== "finish_prep") return []
          const args = (part.arguments ?? {}) as { handoffs?: unknown; brief?: unknown; pass?: unknown }
          if (args.pass === true) return []
          const base = { callId: part.id, from: segment.stageId, fromName: segment.stageName }
          if (args.handoffs !== null && typeof args.handoffs === "object")
            return Object.entries(args.handoffs).flatMap(([to, text]) =>
              typeof text === "string" && text.trim() ? [{ ...base, to, text }] : []
            )
          return typeof args.brief === "string" && args.brief.trim()
            ? [{ ...base, to: part.name === "finish_prep" ? "reply" : single, text: args.brief }]
            : []
        })
  )
}

const stepEvent = (step: RolloutStep, ordinal: number, reasoningHidden: boolean): FullEvent => {
  if (step.kind === "tool")
    return {
      id: `call:${step.id}`,
      kind: "tool",
      title: [step.label, step.title].filter(Boolean).join(" "),
      text: step.result ?? "",
      args: JSON.stringify(step.args, null, 2),
      status: step.status
    }
  if (step.kind === "refusal_branch")
    return {
      id: `s${ordinal}`,
      kind: "refusal",
      title: `Refused by ${step.fromModel}, retried on ${step.toModel}`,
      text: step.discardedSteps
        .filter((s) => !reasoningHidden || s.kind !== "thinking")
        .map((s) => (s.kind === "tool" ? [s.label, s.title].join(" ") : s.text))
        .join("\n\n")
    }
  return step.humanInput
    ? {
        id: `s${ordinal}`,
        kind: "user_input",
        title: step.humanInput === "steer" ? "You steered this run" : "You answered",
        text: step.text
      }
    : { id: `s${ordinal}`, kind: step.kind, title: step.kind === "thinking" ? "Thought" : "Wrote", text: step.text }
}

/** An agent's own work in one run, in order, with compactions where they happened. */
const workOf = (
  segment: Segment,
  tools: ReadonlyArray<FrozenTool>,
  final: boolean,
  versionId: string,
  reasoningHidden: boolean
): ReadonlyArray<FullEvent> => {
  const boundary = stageBoundaryMessage({ stageId: segment.stageId, stageName: segment.stageName, kind: segment.kind })
  const placed = placedSteps([boundary, ...segment.messages], tools, final, versionId)
  // withoutRunRequests already reindexes each span into the stored stage segment.
  const compactions = segment.messages.flatMap((m, index) =>
    m.role === "rpCompaction" ? [{ m, index, from: m.from, through: Math.min(m.through, index) }] : []
  )
  const events = placed.map((p, ordinal) => {
    const at = p.message - 1
    const compacted = compactions.some((c) => at >= c.from && at < c.through)
    return { at, event: { ...stepEvent(p.step, ordinal, reasoningHidden), ...(compacted ? { compacted } : {}) } }
  })
  for (const { m, index } of compactions) {
    const opaque = !m.content.trim()
    events.push({
      at: index,
      event: {
        id: `run:${m.id}`,
        kind: "compaction",
        title: "Earlier work in this run was compacted",
        text: m.content,
        compaction: { scope: "run", opaque, model: m.model ?? null }
      }
    })
  }
  // The sort is stable, so one message's steps keep their order.
  return events
    .filter((e) => !reasoningHidden || e.event.kind !== "thinking")
    .sort((a, b) => a.at - b.at)
    .map((e) => e.event)
}

const modelOf = (messages: ReadonlyArray<AgentMessage>) => {
  const last = messages.findLast((m) => m.role === "assistant")
  return last?.role === "assistant" && last.model ? last.model : null
}

const excerpted = ({ args: _args, text, ...event }: FullEvent): HistoryEvent => ({
  ...event,
  text: text.length > EXCERPT ? text.slice(0, EXCERPT) : text,
  truncated: text.length > EXCERPT
})

interface VersionRow {
  readonly id: string
  readonly slot_id: string
  readonly status: string
  readonly writer: "human" | "model"
  readonly speaker_entity_id: string | null
  readonly hidden_thinking: number
  readonly rollout_id: string | null
  readonly recorded_id: string | null
  readonly rollout_status: string | null
  readonly started_at: number | null
  readonly has_sent: number
  readonly stages: string | null
  readonly phases: string | null
}

interface SidecarRow {
  readonly id: string
  readonly parent: string
  readonly status: string
  readonly agent_handle: string | null
  readonly started_at: number | null
  readonly meta: string | null
}

interface Sidecar {
  readonly id: string
  readonly parent: string
  readonly status: string
  readonly startedAt: number | null
  readonly stageId: string
  readonly stageName: string
  readonly after: ReadonlyArray<string>
}

const toSidecar = (row: SidecarRow): Sidecar => {
  const meta = parse<{ stageId?: string; stageName?: string; after?: ReadonlyArray<string> }>(row.meta)
  return {
    id: row.id,
    parent: row.parent,
    status: row.status,
    startedAt: row.started_at,
    stageId: meta?.stageId ?? row.agent_handle ?? "sidecar",
    stageName: meta?.stageName ?? row.agent_handle ?? "Sidecar",
    after: meta?.after ?? []
  }
}

interface Attempt extends HistoryAttempt {
  readonly sidecar: Sidecar | null
}

export const makeAgentTurnReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const sentMeta = sqlSentMeta("p")
  const snapshotMeta = sqlSnapshotMeta("p")

  const branch = (userId: UserId, chatId: string) =>
    Effect.gen(function* () {
      const [chat] = yield* sql`
        SELECT id FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
      if (!chat) return yield* new NotFound({ entity: "chat", id: chatId })
      return (yield* activePathSlots(sql, chatId, null)).filter((p) => p.shownVersionId !== null)
    })

  const sidecarsOf = (rolloutIds: ReadonlyArray<string>) =>
    sql<SidecarRow>`
      SELECT r.id, r.spawned_by_rollout_id AS parent, r.status, r.agent_handle, r.started_at,
        json_extract(${sql.literal(snapshotMeta)}, '$.sidecar') AS meta
      FROM json_each(${JSON.stringify([...new Set(rolloutIds)])}) wanted
      JOIN rollouts r ON r.spawned_by_rollout_id = wanted.value AND r.role = 'sidecar'
      LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
      ORDER BY r.started_at, r.id`.pipe(Effect.map((rows) => rows.map(toSidecar)))

  /** The messages' live swipes, a branch's edited copy standing in for the swipe it replaced. */
  const swipesOf = (chatId: string, stageId: string, slots: ReadonlyArray<PathSlotInfo>) =>
    Effect.gen(function* () {
      const fork = yield* viewAt(sql, chatId, null)
      const rows = yield* sql<VersionRow>`
        SELECT v.id, v.slot_id, v.status, v.writer, v.speaker_entity_id,
          ${thinkingHiddenIn(sql, fork, "o.id")} AS hidden_thinking,
          r.id AS rollout_id, recorded.id AS recorded_id, r.status AS rollout_status, r.started_at,
          (r.id=v.rollout_id AND (p.sent_context_blob IS NOT NULL OR p.sent_context_json IS NOT NULL)) AS has_sent,
          json_extract(${sql.literal(sentMeta)}, '$.stages') AS stages,
          json_extract(${sql.literal(sentMeta)}, '$.phases') AS phases
        FROM json_each(${JSON.stringify(slots.map((s) => s.slotId))}) wanted
        JOIN versions o ON o.slot_id = wanted.value AND o.fork_id IS NULL
        ${shownJoin(sql, fork)}
        -- Continue carries earlier stage records onto the new version. Its own
        -- plain continuation transcript has neither their events nor their children.
        LEFT JOIN stage_rollouts sr ON sr.stage_id=${stageId} AND sr.version_id=CASE
          WHEN v.id<>o.id AND NOT EXISTS (
            SELECT 1 FROM stage_rollouts own WHERE own.version_id=v.id AND own.stage_id=${stageId}
          ) THEN o.id ELSE v.id END
        LEFT JOIN rollouts recorded ON recorded.id=sr.rollout_id AND recorded.chat_id=${chatId}
        LEFT JOIN rollouts r ON r.id=coalesce(
          CASE WHEN recorded.role='sidecar' THEN recorded.spawned_by_rollout_id ELSE recorded.id END,
          v.rollout_id)
        LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
        WHERE NOT ${versionDeletedIn(sql, fork, "o")}
        ORDER BY o.ordinal, o.seq`
      return Map.groupBy(rows, (r) => r.slot_id)
    })

  const payload = (rolloutId: string) =>
    sql<{ transcript: string | null; tools: string | null }>`
      SELECT p.transcript_json AS transcript, json_extract(${sql.literal(snapshotMeta)}, '$.agent.tools') AS tools
      FROM rollout_payloads p WHERE p.rollout_id = ${rolloutId}`.pipe(
      Effect.map(([row]) => ({
        messages: parse<ReadonlyArray<AgentMessage>>(row?.transcript ?? null) ?? [],
        tools: parse<ReadonlyArray<FrozenTool>>(row?.tools ?? null) ?? []
      }))
    )

  /** Whom each stage's saved request had it hand its brief to; read only where nothing lighter says. */
  const savedRecipients = (rolloutId: string, stageIds: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{ json: string | null; blob: Uint8Array | null }>`
        SELECT sent_context_json AS json, sent_context_blob AS blob FROM rollout_payloads WHERE rollout_id = ${rolloutId}`
      const sent = yield* hydratePayloadValue<{ stages?: Record<string, unknown> }>(sql, row?.json, row?.blob)
      return new Map(stageIds.map((id) => [id, recipientInRequest(sent?.stages?.[id] ?? null)]))
    })

  /** Resolve coverage once for the whole read, even when Around reads in two directions. */
  const coverage = (userId:UserId,chatId: string, stageId: string, path: ReadonlyArray<PathSlotInfo>) =>
    Effect.gen(function* () {
      const scope=yield* stageView(sql,userId,chatId,path.at(-1)?.slotId??null,stageId)
      const rows = yield* validCompactionsOnPath(sql, chatId, path, { stageId:agentToken(scope?.identities)??stageId, activeOnly: true })
      const positions = new Map(path.map((slot) => [slot.slotId, slot.position]))
      const spans = rows.map((row) => [positions.get(row.first_slot_id)!, positions.get(row.last_slot_id)!] as const)
      return {
        ends: Map.groupBy(rows, (row) => row.last_slot_id),
        covers: (position: number) => spans.some(([start, end]) => position >= start && position <= end)
      }
    })

  /** The agent's turns at `slots`, each as its shown swipe ran it, or as `chosen` did. */
  const turnsAt = (
    chatId: string,
    stageId: string,
    native: Effect.Success<ReturnType<typeof coverage>> | null,
    slots: ReadonlyArray<PathSlotInfo>,
    options: {
      readonly chosen?: { readonly versionId: string; readonly rolloutId?: string }
      readonly cap?: number
      readonly eventId?: string | undefined
    }
  ) =>
    Effect.gen(function* () {
      const fork = yield* viewAt(sql, chatId, null)
      const swipes = yield* swipesOf(chatId, stageId, slots)
      const sidecars = Map.groupBy(
        yield* sidecarsOf([...swipes.values()].flat().flatMap((v) => (v.rollout_id === null ? [] : [v.rollout_id]))),
        (s) => s.parent
      )
      const records = yield* sql<{
        version_id: string
        stage_id: string
        rollout_id: string
        continuity: "persistent" | "per_turn"
      }>`
        SELECT sr.version_id, sr.stage_id, sr.rollout_id, sr.continuity
        FROM json_each(${JSON.stringify([...swipes.values()].flat().map((v) => v.id))}) wanted
        JOIN stage_rollouts sr ON sr.version_id = wanted.value`
      const byVersion = Map.groupBy(records, (r) => r.version_id)
      const selectedChild = (version: string, id: string, children: ReadonlyArray<Sidecar>) => {
        const recorded = byVersion.get(version)?.find((r) => r.stage_id === id)
        return recorded?.rollout_id ?? children.findLast((s) => s.stageId === id && s.status === "completed")?.id
      }
      const excluded = new Set(
        (yield* sql<{ id: string }>`
          SELECT s.id FROM json_each(${JSON.stringify(slots.map((s) => s.slotId))}) wanted
          JOIN slots s ON s.id = wanted.value WHERE ${contextExcludedIn(sql, fork, "s")}`).map((r) => r.id)
      )
      const turns: Array<{ readonly turn: Omit<HistoryTurn, "events">; readonly events: ReadonlyArray<FullEvent> }> = []
      let events = 0
      for (const slot of slots) {
        const list = swipes.get(slot.slotId) ?? []
        const wanted = options.chosen?.versionId ?? slot.shownVersionId
        const shown = list.find((v) => v.id === wanted)
        if (shown === undefined) return yield* new NotFound({ entity: "version", id: wanted ?? slot.slotId })

        const reasoningHidden = (shown.hidden_thinking & 1) !== 0
        const attempts = list.flatMap((v, at): ReadonlyArray<Attempt> => {
          if (v.writer !== "model" || v.rollout_id === null || v.rollout_status === null) return []
          const base = { versionId: v.id as VersionId, swipe: at + 1 }
          const background = (sidecars.get(v.rollout_id) ?? []).filter((s) => stageId !== "" && s.stageId === stageId)
          if (background.length > 0) {
            const selected = selectedChild(v.id, stageId, background)
            return background.map((s) => ({
              ...base,
              rolloutId: s.id,
              status: runStatus(s.status),
              startedAt: s.startedAt,
              selected: v.id === slot.shownVersionId && s.id === selected,
              sidecar: s
            }))
          }
          const stages = stagesOf(v.stages, v.phases)
          const ran = stageId === "" || v.recorded_id === v.rollout_id || metaOf(stages, stageId) !== null
          return ran
            ? [
                {
                  ...base,
                  rolloutId: v.rollout_id,
                  status: runStatus(v.rollout_status),
                  startedAt: v.started_at,
                  selected: v.id === slot.shownVersionId,
                  sidecar: null
                }
              ]
            : []
        })
        const own = attempts.filter((a) => a.versionId === shown.id)
        const chosenRollout = options.chosen?.rolloutId
        // Follow a running rerun live, even before it replaces the previous completed attempt.
        const latest = own.at(-1)
        const attempt =
          chosenRollout !== undefined
            ? (own.find((a) => a.rolloutId === chosenRollout) ?? null)
            : latest?.status === "running"
              ? latest
              : (own.find((a) => a.selected) ?? latest ?? null)
        if (chosenRollout !== undefined && attempt === null)
          return yield* new NotFound({ entity: "rollout", id: chosenRollout })

        const stages = stagesOf(shown.stages, shown.phases)
        const reply = metaOf(stages, "")
        /** The recipient's own scope: Reply is `""` whatever its stage is called. */
        const scope = (id: string) => (id === reply?.stageId || (reply === null && id === "reply") ? "" : id)
        // An expanded story or provider marker needs no transcript. A child step needs only
        // its own transcript. Recover other stages' briefs only when displaying handoffs.
        const detail = options.eventId
        const workNeeded = detail !== "story" && !detail?.startsWith("native:")
        const briefsNeeded = detail === undefined || detail.startsWith("in:") || detail.startsWith("out:")
        const parent =
          shown.rollout_id !== null && workNeeded && (!attempt?.sidecar || briefsNeeded)
            ? yield* payload(shown.rollout_id)
            : { messages: [], tools: [] }
        const segments = segmentsOf(parent.messages)
        const work: Array<FullEvent> = []
        let run: HistoryRun | null = null
        let segment: Segment | null = null
        let tools = parent.tools
        /** The story message was there for it to read, so it comes first. */
        let afterStory = false
        // A combined run records a stage only once it ends, so its transcript speaks for it too.
        if (attempt?.sidecar && workNeeded) {
          const child = yield* payload(attempt.sidecar.id)
          segment = {
            stageId,
            stageName: attempt.sidecar.stageName,
            kind: "stage",
            messages: child.messages,
            followed: false
          }
          tools = child.tools
          // Its own dependencies say whether it could read the reply; without a record it ran after it.
          const reaches = (id: string, seen: ReadonlySet<string>): boolean => {
            if (scope(id) === "") return true
            if (seen.has(id)) return false
            const after =
              stages[id]?.after ??
              (sidecars.get(attempt.sidecar!.parent) ?? []).find((s) => s.stageId === id)?.after ??
              []
            return after.some((next) => reaches(next, new Set([...seen, id])))
          }
          afterStory = attempt.sidecar.after.length === 0 || attempt.sidecar.after.some((id) => reaches(id, new Set()))
        } else {
          const at = segments.findIndex((s) =>
            stageId === "" ? s.kind === "reply" : s.kind === "stage" && s.stageId === stageId
          )
          segment = segments[at] ?? null
          const replyAt = segments.findIndex((s) => s.kind === "reply")
          const phase = metaOf(stages, stageId)?.phase
          afterStory =
            stageId !== "" && (phase === "post" || (phase !== "prep" && at >= 0 && replyAt >= 0 && at > replyAt))
        }
        const ranAs =
          attempt ??
          (segment !== null && shown.rollout_id !== null && shown.rollout_status !== null
            ? {
                rolloutId: shown.rollout_id,
                versionId: shown.id as VersionId,
                status: runStatus(shown.rollout_status),
                sidecar: null
              }
            : null)
        if (ranAs !== null) {
          const record = byVersion.get(ranAs.versionId)?.find(
            (r) =>
              r.rollout_id === ranAs.rolloutId &&
              (r.stage_id === stageId || (stageId === "" && r.stage_id === reply?.stageId))
          )
          const meta = metaOf(stages, stageId)
          run = {
            rolloutId: ranAs.rolloutId,
            versionId: ranAs.versionId,
            status: segment?.followed === true ? "finished" : ranAs.status,
            model: segment === null ? null : modelOf(segment.messages),
            continuity:
              record?.continuity ??
              (stageId !== "" && ranAs.sidecar === null && ranAs.status !== "running" ? "per_turn" : null),
            requestStageId: stageId === "" ? (reply?.stageId ?? null) : stageId,
            background: ranAs.sidecar !== null,
            // The inspector shows a background agent's latest run only.
            hasRequest:
              ranAs.sidecar !== null
                ? own.at(-1)?.rolloutId === ranAs.rolloutId
                : shown.has_sent === 1 && (stageId === "" || meta !== null)
          }
          if (segment !== null)
            work.push(...workOf(segment, tools, run.status !== "running", shown.id, reasoningHidden))
        }

        const [message] = yield* sql<{ content: string; reasoning: string | null }>`
          SELECT content, ${stageId === "" && !reasoningHidden ? sql`reasoning` : sql`NULL`} AS reasoning
          FROM version_records WHERE id = ${shown.id}`
        const story: FullEvent = {
          id: "story",
          kind: "story",
          title: shown.writer === "human" ? "Your message" : "Story reply",
          text: message?.content ?? ""
        }
        if (stageId === "" && run !== null && message?.reasoning?.trim())
          work.push({ id: "reasoning", kind: "thinking", title: "Thought", text: message.reasoning })

        const children = shown.rollout_id === null ? [] : (sidecars.get(shown.rollout_id) ?? [])
        const recorded = new Map<string, { readonly name: string; readonly after: ReadonlyArray<string> }>([
          ...children.map((c) => [c.stageId, { name: c.stageName, after: c.after }] as const),
          ...Object.values(stages).map((m) => [m.stageId, { name: m.stageName, after: m.after ?? [] }] as const)
        ])
        const waitsFor = (id: string, source: string, seen: ReadonlySet<string> = new Set()): boolean =>
          !seen.has(id) &&
          (recorded.get(id)?.after ?? []).some((a) => a === source || waitsFor(a, source, new Set([...seen, id])))
        /** A brief goes to an agent that waits for its writer, so a lone one is its recipient. */
        const loneRecipient = (h: Handoff) => {
          const waiting = [...recorded.keys()].filter((id) => waitsFor(id, h.from))
          return waiting.length === 1 ? waiting[0]! : null
        }
        const handed = !briefsNeeded || run === null ? [] : segments.flatMap((s) => handoffsFrom(s, parent.tools))
        const unnamed = handed.filter((h) => h.to === null && loneRecipient(h) === null)
        const saved =
          unnamed.length === 0 || shown.rollout_id === null
            ? new Map<string, string | null>()
            : yield* savedRecipients(
                shown.rollout_id,
                unnamed.map((h) => h.from)
              )
        const recipientOf = (h: Handoff) => h.to ?? loneRecipient(h) ?? saved.get(h.from) ?? null
        // The current recipient's reminders do not describe an earlier or discarded attempt.
        const ownsReminders = !attempt?.sidecar || selectedChild(shown.id, stageId, children) === attempt.rolloutId
        const reminders: ReadonlyArray<TurnReminder> =
          ownsReminders && (briefsNeeded || detail?.startsWith("cue:"))
            ? yield* readPathTurnReminders(sql, chatId, [{ ...slot, shownVersionId: shown.id }], {})
            : []
        const incoming: Array<FullEvent> = []
        for (const cue of reminders)
          if (cue.stageId === stageId && cue.kind !== "stage_handoff")
            incoming.push({ id: `cue:${cue.id}`, kind: "cue", title: cue.title ?? "Cue", text: cue.content })
        const delivered = reminders.filter((r) => r.stageId === stageId && r.kind === "stage_handoff")
        for (const r of delivered) {
          const from = /^handoff:(.+)->/.exec(r.dedupeKey ?? "")?.[1]
          incoming.push({
            id: `in:${from ?? r.id}`,
            kind: "handoff_in",
            title: r.title ?? "Handoff",
            text: r.content,
            ...(from === undefined ? {} : { stageId: scope(from) })
          })
        }
        const background: Array<Handoff> = []
        if (ownsReminders && briefsNeeded && run !== null && run.continuity !== "persistent" && shown.rollout_id !== null) {
          for (const s of children) {
            if (selectedChild(shown.id, s.stageId, children) !== s.id) continue
            const recipient = stageId || reply?.stageId || "reply"
            if (s.stageId === recipient || !waitsFor(recipient, s.stageId)) continue
            if (delivered.some((r) => r.dedupeKey?.startsWith(`handoff:${s.stageId}->`))) continue
            const child = yield* payload(s.id)
            background.push(
              ...handoffsFrom(
                {
                  stageId: s.stageId,
                  stageName: s.stageName,
                  kind: "stage",
                  messages: child.messages,
                  followed: false
                },
                child.tools
              )
            )
          }
          for (const h of [...handed, ...background]) {
            if (scope(h.from) === stageId || delivered.some((r) => r.dedupeKey?.startsWith(`handoff:${h.from}->`)))
              continue
            const to = recipientOf(h)
            if (to === null || scope(to) !== stageId) continue
            incoming.push({
              id: `in:${h.from}`,
              kind: "handoff_in",
              title: `Brief from ${h.fromName}`,
              text: h.text,
              stageId: scope(h.from)
            })
          }
        }
        const sentBriefs = briefsNeeded && segment !== null && run !== null ? handoffsFrom(segment, tools) : []
        const outgoing = sentBriefs.map((h): FullEvent => {
          const sent = reminders.filter((r) => r.dedupeKey?.startsWith(`handoff:${h.from}->`))
          const to = recipientOf(h) ?? (sent.length === 1 ? sent[0]!.dedupeKey!.split("->")[1]! : null)
          const name = to === null ? null : (recorded.get(to)?.name ?? (scope(to) === "" ? "Reply" : to))
          return {
            id: `out:${h.callId}:${h.to ?? ""}`,
            kind: "handoff_out",
            title: name === null ? "Brief handed on" : `Brief to ${name}`,
            text: h.text,
            ...(to === null ? {} : { stageId: scope(to) })
          }
        })
        const compactions = (native?.ends.get(slot.slotId) ?? []).map((c): FullEvent => ({
          id: `native:${c.id}`,
          kind: "compaction",
          title: "Earlier turns were compacted by the provider",
          text: c.content_text ?? "",
          compaction: { scope: "provider", opaque: !c.content_text?.trim(), model: null }
        }))
        const all = [
          ...(afterStory || shown.writer === "human" ? [story] : []),
          ...incoming,
          ...work,
          ...outgoing,
          ...(afterStory || shown.writer === "human" ? [] : [story]),
          ...compactions
        ]
        turns.push({
          turn: {
            slotId: slot.slotId as SlotId,
            versionId: shown.id as VersionId,
            position: slot.position,
            writer: shown.writer,
            speakerEntityId: shown.speaker_entity_id as HistoryTurn["speakerEntityId"],
            excluded: excluded.has(slot.slotId),
            generating: shown.status === "generating",
            reasoningHidden,
            providerCovered: shown.id === slot.visibleVersionId && native?.covers(slot.position) === true,
            run,
            attempts: attempts.map(({ sidecar: _sidecar, ...a }) => a)
          },
          events: all
        })
        events += all.length
        if (options.cap !== undefined && events >= options.cap) break
      }
      return turns
    })

  const light = (turn: { readonly turn: Omit<HistoryTurn, "events">; readonly events: ReadonlyArray<FullEvent> }) => ({
    ...turn.turn,
    events: turn.events.map(excerpted)
  })

  /** One attempt at a turn; its swipe must belong to a message of this branch. */
  const attemptAt = (input: {
    readonly userId: UserId
    readonly chatId: string
    readonly stageId: string
    readonly slotId: string
    readonly versionId: string
    readonly rolloutId?: string | undefined
    readonly eventId?: string
  }) =>
    Effect.gen(function* () {
      const path = yield* branch(input.userId, input.chatId)
      const slot = path.find((p) => p.slotId === input.slotId)
      if (slot === undefined) return yield* new NotFound({ entity: "message", id: input.slotId })
      const native =
        input.eventId === undefined || input.eventId.startsWith("native:")
          ? yield* coverage(input.userId,input.chatId, input.stageId, path)
          : null
      const [turn] = yield* turnsAt(input.chatId, input.stageId, native, [slot], {
        eventId: input.eventId,
        chosen: {
          versionId: input.versionId,
          ...(input.rolloutId === undefined ? {} : { rolloutId: input.rolloutId })
        }
      })
      return turn!
    })

  return {
    RanAgents: ({ userId, chatId, forkId }) =>
      Effect.gen(function* () {
        const path = yield* branch(userId, chatId)
        const places = new Map(
          path.map((p) => [p.shownVersionId!, { slotId: p.slotId as SlotId, position: p.position }])
        )
        const rows = yield* sql<{
          id: string
          rollout_id: string
          stages: string | null
          phases: string | null
        }>`
          SELECT v.id, v.rollout_id,
            json_extract(${sql.literal(sentMeta)}, '$.stages') AS stages,
            json_extract(${sql.literal(sentMeta)}, '$.phases') AS phases
          FROM json_each(${JSON.stringify([...places.keys()])}) wanted JOIN versions v ON v.id = wanted.value
          LEFT JOIN rollout_payloads p ON p.rollout_id = v.rollout_id
          WHERE v.rollout_id IS NOT NULL AND v.writer = 'model'
          ORDER BY wanted.key`
        const sidecars = Map.groupBy(yield* sidecarsOf(rows.map((r) => r.rollout_id)), (s) => s.parent)
        const persistent = yield* sql<{ version_id: string; stage_id: string }>`
          SELECT sr.version_id, sr.stage_id FROM json_each(${JSON.stringify([...places.keys()])}) wanted
          JOIN stage_rollouts sr ON sr.version_id = wanted.value WHERE sr.continuity = 'persistent' ORDER BY wanted.key`
        const replyIds = new Map(rows.map((r) => [r.id, metaOf(stagesOf(r.stages, r.phases), "")?.stageId]))
        const first = new Map<string, HistoryAgent["persistentFrom"]>()
        for (const row of persistent) {
          const id = row.stage_id === replyIds.get(row.version_id) ? "" : row.stage_id
          if (!first.has(id)) first.set(id, places.get(row.version_id) ?? null)
        }
        const agents = new Map<string, HistoryAgent>()
        const saw = (stageId: string, name: string, versionId: string) =>
          agents.set(stageId, {
            stageId,
            name,
            position: null,
            continuity: null,
            persistentFrom: first.get(stageId) ?? null,
            last: places.get(versionId) ?? null
          })
        for (const row of rows) {
          const stages = stagesOf(row.stages, row.phases)
          saw("", metaOf(stages, "")?.stageName ?? "Reply", row.id)
          for (const s of Object.values(stages)) if (s.stageKind === "stage") saw(s.stageId, s.stageName, row.id)
          for (const s of sidecars.get(row.rollout_id) ?? []) saw(s.stageId, s.stageName, row.id)
        }
        return { tip: (path.at(-1)?.slotId ?? null) as SlotId | null, agents: [...agents.values()] }
      }).pipe(inFork(sql, chatId, forkId, null), query("RanAgents")),

    ReadAgentHistory: ({ userId, chatId, forkId, stageId, range }) =>
      Effect.gen(function* () {
        const path = yield* branch(userId, chatId)
        const native = yield* coverage(userId,chatId, stageId, path)
        const at = (slotId: string) => {
          const index = path.findIndex((p) => p.slotId === slotId)
          return index < 0 ? Effect.fail(new NotFound({ entity: "message", id: slotId })) : Effect.succeed(index)
        }
        const read = (from: number, to: number, cap?: number) =>
          turnsAt(chatId, stageId, native, path.slice(Math.max(0, from), to), cap === undefined ? {} : { cap })
        /** Backwards from `end`, so a heavy turn cuts the far side of the page. */
        const back = (end: number, count: number) =>
          turnsAt(chatId, stageId, native, path.slice(Math.max(0, end - count), end).toReversed(), {
            cap: PAGE_EVENTS
          }).pipe(Effect.map((turns) => turns.toReversed()))
        const turns = yield* Effect.gen(function* () {
          switch ((range as HistoryRange)._tag) {
            case "Bottom":
              return yield* back(path.length, PAGE_TURNS)
            case "Older":
              return yield* back(yield* at((range as { before: string }).before), PAGE_TURNS)
            case "Newer": {
              const from = (yield* at((range as { after: string }).after)) + 1
              return yield* read(from, from + PAGE_TURNS, PAGE_EVENTS)
            }
            case "Around": {
              const middle = yield* at((range as { slot: string }).slot)
              const half = PAGE_TURNS / 2
              return [...(yield* back(middle, half)), ...(yield* read(middle, middle + half, PAGE_EVENTS))]
            }
            case "Span": {
              const span = range as { first: string; last: string | null }
              const first = yield* at(span.first)
              const last = span.last === null ? path.length - 1 : yield* at(span.last)
              return span.last === null
                ? yield* read(Math.max(first, path.length - SPAN_TURNS), path.length)
                : yield* read(first, Math.min(last, first + SPAN_TURNS - 1) + 1)
            }
          }
        })
        const firstTurn = turns[0]?.turn.slotId
        const lastTurn = turns.at(-1)?.turn.slotId
        return {
          turns: turns.map(light),
          older: firstTurn === undefined || firstTurn === path[0]?.slotId ? null : firstTurn,
          newer: lastTurn === undefined || lastTurn === path.at(-1)?.slotId ? null : lastTurn
        }
      }).pipe(inFork(sql, chatId, forkId, null), query("ReadAgentHistory")),

    ReadAgentHistoryTurn: ({ forkId, ...input }) =>
      attemptAt(input).pipe(Effect.map(light), inFork(sql, input.chatId, forkId, null), query("ReadAgentHistoryTurn")),

    ReadAgentHistoryEvent: ({ forkId, eventId, ...input }) =>
      attemptAt({ ...input, eventId }).pipe(
        Effect.flatMap((turn) => {
          const event = turn.events.find((e) => e.id === eventId)
          const detail: HistoryEventDetail | null = event ? { text: event.text, args: event.args ?? null } : null
          return detail === null ? Effect.fail(new NotFound({ entity: "event", id: eventId })) : Effect.succeed(detail)
        }),
        inFork(sql, input.chatId, forkId, null),
        query("ReadAgentHistoryEvent")
      )
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>
})
