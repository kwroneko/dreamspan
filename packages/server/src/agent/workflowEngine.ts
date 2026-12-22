// Generalized multi-stage Story Workflow execution engine helpers (spec/WORKFLOWS.md §5):
// dynamic `finish_stage` handoff tool builder (0 / 1 / N targets, required vs optional, allowEmpty),
// incoming `<stage_handoff>` formatter, per-stage tool/MCP/image-model/subagent resolution,
// and `{ role: "rpStage" }` transcript slicing (with backward compatibility for legacy `rpSplitPhase`).
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import { DEFAULT_REQUEST_CAP } from "@dreamspan/shared/agentLimits.ts"
import type { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { RevisionId } from "@dreamspan/shared/library.ts"
import type { McpConnection } from "@dreamspan/shared/mcp.ts"
import { RUN_JS, SCRIPT_CALL_PREFIX } from "@dreamspan/shared/scriptJournal.ts"
import { HANDOFF_RESULT_CHARS, type ScriptHandoff } from "@dreamspan/shared/scriptHandoffs.ts"
import { foldState, type ChatState, type FoldableEvent } from "@dreamspan/shared/state.ts"
import { STORY_HELPER } from "@dreamspan/shared/subagents.ts"
import {
  formatModelSlotPick,
  type ModelSlotChoice,
  type PlannedOutboundHandoff,
  type PlannedStage,
  type ResolvedWorkflowSlots,
  type WorkflowStagePlan
} from "@dreamspan/shared/workflowResolution.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Type, type TSchema } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import type { Reader } from "../db/Database.ts"
import type { ExecutionRegistry } from "../execution.ts"
import { toolForKind } from "../execution.ts"
import type { McpConnectionsShape } from "../mcp/McpConnections.ts"
import { callsNamed } from "./callIdentity.ts"
import { outsideEffect } from "./effects.ts"
import { type RecordedCall, withScriptCalls } from "./scriptJournal.ts"
import { toolData, toolDataParts } from "./toolData.ts"
import type { BoundImageModel, FrozenTool, RolloutTool } from "./tools.ts"
import { mcpEntriesForSlotItems, mcpOfferTools, readResultTool, type McpWorkshopEntry } from "./tools/mcp.ts"
import { STORY_REF_TOOLS } from "./tools/storyFiles.ts"
import { VISUAL_MEDIA_TOOL_IDS } from "./tools/visualMedia.ts"

/** Generalized terminal tool name ending any non-Reply workflow stage. */
export const FINISH_STAGE = "finish_stage"

const INCLUDED_CALL_MAX_CHARS = HANDOFF_RESULT_CHARS

const DEFAULT_LEGACY_STORY_TOOLS: ReadonlyArray<string> = [
  "expand_summary",
  "search_summaries",
  "search_chat",
  "read_messages",
  "lookup_lore",
  "list_notes",
  "write_note",
  "edit_note",
  "switch_note",
  "set_presence",
  "edit_card"
]

export interface StageInspectionMeta {
  readonly stageId: string
  readonly stageName: string
  readonly stageKind: "reply" | "stage"
  readonly phase?: "prep" | "write" | "post" | "sidecar"
  readonly after?: ReadonlyArray<string>
}

export interface StageHandoffPayload {
  /** Per-target brief text keyed by downstream target `stageId`. */
  readonly briefs: Readonly<Record<string, string>>
  readonly includeCallIds?: ReadonlyArray<string>
  readonly pass?: boolean
}

export interface CompletedStageResult {
  /** Background attempts can be replaced independently on the same version. */
  readonly sidecarRolloutId?: string
  readonly stageId: string
  readonly stageName: string
  readonly stageKind: "reply" | "stage"
  readonly includeAutoSummary: boolean
  readonly handoff: StageHandoffPayload
  readonly messages: ReadonlyArray<AgentMessage>
  /** What its `run_js` calls leave for one stage's handoff (chat/stageRuns.ts `withStageScripts`). */
  readonly scripts?: ReadonlyArray<ScriptHandoff>
  readonly tools: ReadonlyArray<FrozenTool>
  readonly steps: ReadonlyArray<RolloutStep>
  readonly outboundHandoffs: ReadonlyArray<PlannedOutboundHandoff>
}

export interface TranscriptStageSegment {
  readonly stageId: string
  readonly stageName: string
  readonly kind: "reply" | "stage"
  readonly phase?: "prep" | "write" | "post"
  readonly messages: ReadonlyArray<AgentMessage>
}

const escapeXmlAttr = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

const resultTextOf = (content: ReadonlyArray<{ readonly type: string; readonly text?: string }>): string =>
  content.flatMap((p) => (p.type === "text" && p.text !== undefined ? [p.text] : [])).join("")

const truncateText = (text: string): string => {
  if (text.length <= INCLUDED_CALL_MAX_CHARS) return text
  return `${text.slice(0, INCLUDED_CALL_MAX_CHARS)}\n[Truncated at ${INCLUDED_CALL_MAX_CHARS} characters.]`
}

const cleanToolOutput = (raw: string): string => {
  const parts = toolDataParts(raw)
  if (parts.frame !== undefined) {
    return toolData(truncateText(parts.text.trim()), parts.frame)
  }
  return truncateText(raw.trim())
}

const collectCalls = (messages: ReadonlyArray<AgentMessage>): Array<RecordedCall> => {
  const calls: Array<RecordedCall> = []
  const pending = new Map<string, Array<{ readonly name: string; readonly args: Readonly<Record<string, unknown>> }>>()
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const part of m.content) {
        if (part.type !== "toolCall") continue
        const entry = {
          name: part.name,
          args: (part.arguments ?? {}) as Readonly<Record<string, unknown>>
        }
        const queue = pending.get(part.id)
        if (queue) queue.push(entry)
        else pending.set(part.id, [entry])
      }
    } else if (m.role === "toolResult") {
      const queue = pending.get(m.toolCallId)
      const matched = queue?.shift()
      if (!matched) continue
      if (queue!.length === 0) pending.delete(m.toolCallId)
      calls.push({
        id: m.toolCallId,
        name: matched.name,
        args: matched.args,
        result: resultTextOf(m.content),
        isError: m.isError === true
      })
    }
  }
  return calls
}

const oneLine = (text: string, max = 240): string => {
  const collapsed = text.replace(/\s+/g, " ").trim()
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`
}

const argLabel = (args: Readonly<Record<string, unknown>>, tool?: FrozenTool): string => {
  if (tool?.titleField && typeof args[tool.titleField] === "string") {
    return oneLine(args[tool.titleField] as string, 80)
  }
  const first = Object.values(args).find((v) => typeof v === "string" || typeof v === "number")
  return first === undefined ? "" : oneLine(String(first), 80)
}

const ROLL = "roll_dice"
/** Tools whose arguments hold a stored function's source (spec/JAVASCRIPT.md §9). */
const FUNCTION_CHANGES: ReadonlySet<string> = new Set([
  "save_function",
  "remove_function",
  "archive_function",
  "restore_function"
])
const FUNCTION_ACTIONS: ReadonlySet<unknown> = new Set([
  "created",
  "updated",
  "unchanged",
  "removed",
  "archived",
  "unarchived",
  "restored"
])
const FUNCTION_NAME = /^[A-Za-z_$][\w$]{0,63}$/
const REVISION_ID = /^[\w-]{1,64}$/

const changesFunction = (call: RecordedCall): boolean =>
  FUNCTION_CHANGES.has(call.name) || call.child?.state.some((key) => key.startsWith("function.")) === true

const functionName = (value: unknown): string => (typeof value === "string" && FUNCTION_NAME.test(value) ? value : "")
const revisionOf = (value: unknown): string => (typeof value === "string" && REVISION_ID.test(value) ? value : "")

/** Said of a call that failed after storage had its change: the change stands. */
const SAVED_THEN_FAILED = "the change was saved, then it failed"

/**
 * What changed a stored function did, from the operation and its revision id: never its source or
 * raw answer. Every field taken from the answer is checked, so what it looks like proves nothing.
 */
const functionChange = (call: RecordedCall): string => {
  const answer = ((): Readonly<Record<string, unknown>> => {
    try {
      // A call that failed after its change answered with the failure; the change's own answer was saved.
      const value: unknown = JSON.parse(toolDataParts((call.child?.saved ?? call.result).trim()).text)
      return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  })()
  const name = functionName(answer.name) || functionName(call.args.name)
  const action = FUNCTION_ACTIONS.has(answer.action) ? String(answer.action) : "changed"
  // A removed function has no revision any more: the one it had is what a restore needs.
  const revision = revisionOf(answer.revision)
  const previous = revision ? "" : revisionOf(answer.previousRevision)
  return (
    `- ${call.name}: function${name ? ` ${name}` : ""} ${action}` +
    (revision ? `, revision ${revision}` : previous ? `, last revision ${previous}` : "") +
    (call.isError ? `; ${SAVED_THEN_FAILED}` : "")
  )
}

/** Text a script's call left, on one line: its values may come from outside, so it can't open or
 * close a tag, or begin a section of the handoff. */
const plainLine = (text: string, max: number): string =>
  oneLine(text.replace(/\s*\n\s*/g, " · "), max)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")

/**
 * What a call was about, for its line or heading. A script's code and a function's body never
 * stand here. A script's call is named by what the journal says alone, never by the tool's
 * definition: a stage run again from storage may not have it, and its brief must stay the same.
 */
const callLabel = (call: RecordedCall, tool?: FrozenTool): string => {
  if (call.name === RUN_JS) return ""
  if (changesFunction(call) || call.name === "read_function") return functionName(call.args.name)
  if (!call.child) return argLabel(call.args, tool)
  if (call.child.attached !== null) return plainLine(call.child.attached, 100)
  const value = ["title", "name", "note", "character", "background"]
    .map((key) => call.args[key])
    .find((field) => typeof field === "string" && field.trim() !== "")
  return value === undefined ? "" : plainLine(String(value), 80)
}

/** Whether a call changed the chat. For a script's call storage says it, whatever the tool answered. */
const changedState = (call: RecordedCall, tool?: FrozenTool): boolean => {
  if (call.name === RUN_JS) return false
  if (call.child) return call.child.changed
  // Only sessions with scripts have these tools, and a run read back from storage may lack their definition.
  return !call.isError && (tool ? tool.effect === "chat_state" : FUNCTION_CHANGES.has(call.name))
}

const HIDDEN_ROLL = "[hidden DM roll — do not reveal raw number unless appropriate]"
const HOLDS_HIDDEN_ROLL = "[contains a hidden DM roll — do not reveal raw number unless appropriate]"

/** Arguments the journal couldn't keep can't say that a roll was public. */
const isHiddenRoll = (call: RecordedCall): boolean =>
  call.name === ROLL && (call.args.hidden === true || (call.child !== undefined && call.child.args === undefined))

const rollLine = (call: RecordedCall): string => {
  const text = call.child ? plainLine(call.result, 2_000) : cleanToolOutput(call.result)
  return `- ${text}${isHiddenRoll(call) ? ` ${HIDDEN_ROLL}` : ""}`
}

const stateLine = (call: RecordedCall, tool?: FrozenTool): string => {
  if (changesFunction(call)) return functionChange(call)
  const label = callLabel(call, tool)
  const head = label ? `- ${call.name} (${label})` : `- ${call.name}`
  if (!call.child) return `${head}: ${oneLine(cleanToolOutput(call.result), 180)}`
  const done = plainLine(call.result, 180) || `changed ${call.child.state.join(", ") || "the chat"}`
  return call.isError ? `${head}: ${SAVED_THEN_FAILED}: ${done}` : `${head}: ${done}`
}

/**
 * A script's result, or one of its calls', as a stage chose to pass it on. All of it is quoted,
 * whatever it looks like: code can write the app's own framing, so none is taken off and none
 * believed. What the app says about it stands outside the quote.
 */
const chosenScriptText = (call: RecordedCall, holdsHiddenRoll: boolean): string => {
  const text = call.result.trim()
  const data = call.child?.output?.data
  const room = Math.max(0, INCLUDED_CALL_MAX_CHARS - text.length)
  return [
    ...(isHiddenRoll(call) ? [HIDDEN_ROLL] : holdsHiddenRoll ? [HOLDS_HIDDEN_ROLL] : []),
    toolData(text.slice(0, INCLUDED_CALL_MAX_CHARS)),
    ...(text.length > INCLUDED_CALL_MAX_CHARS ? [`[Truncated at ${INCLUDED_CALL_MAX_CHARS} characters.]`] : []),
    ...(data !== undefined && room > 0 ? [toolData(data.slice(0, room), "Its data as JSON:")] : []),
    ...(data !== undefined && data.length > room
      ? [room > 0 ? `[Data truncated at ${room} characters.]` : "[Its data is left out: the result is too long.]"]
      : []),
    ...(call.child?.truncated ? ["[Only part of this result was kept when the call was made.]"] : [])
  ].join("\n")
}

/**
 * Dynamically builds the terminal `finish_stage` tool definition for any non-Reply workflow stage
 * based on its effective `outboundHandoffs` (spec/WORKFLOWS.md §5.4):
 * - 0 targets (effect-only): `finish_stage({})`
 * - 1 target: `finish_stage({ brief, include_call_ids?, pass? })`
 * - N targets (N > 1): `finish_stage({ handoffs: { [targetStageId]: string }, include_call_ids?, pass? })`
 */
export const finishStageDefinition = (plannedStage: PlannedStage, allowPass: boolean): FrozenTool => {
  const targets = plannedStage.outboundHandoffs
  const passField = allowPass
    ? {
        pass: Type.Optional(
          Type.Boolean({
            description: "Set true if the character stays silent this turn and no reply should be written."
          })
        )
      }
    : {}

  if (targets.length === 0) {
    return {
      name: FINISH_STAGE,
      label: `Finished ${plannedStage.stage.name}`,
      description: allowPass
        ? `Finish the "${plannedStage.stage.name}" stage and end your turn (call immediately if nothing needs to be done, or set pass=true to skip this turn silently).`
        : `Finish the "${plannedStage.stage.name}" stage and end your turn (call immediately if nothing needs to be done).`,
      parameters: Type.Object({ ...passField }),
      effect: "read"
    }
  }

  if (targets.length === 1) {
    const t = targets[0]!
    const briefRequired = t.mode === "required" && !t.allowEmpty && !allowPass
    const briefDescription = `Concise handoff brief for "${t.toName}" (${t.to}). Prefer include_call_ids over copying large tool outputs.${
      t.allowEmpty || t.mode === "optional"
        ? " May be empty or omitted if nothing needs to be handed off."
        : allowPass
          ? " Required unless pass=true."
          : ""
    }`
    return {
      name: FINISH_STAGE,
      label: `Finished ${plannedStage.stage.name}`,
      description:
        `Finish the "${plannedStage.stage.name}" stage and hand off to "${t.toName}" (${t.to}).` +
        (allowPass ? " Set pass=true if the character stays silent this turn and no reply should be written." : ""),
      parameters: Type.Object({
        brief: briefRequired
          ? Type.String({ minLength: 1, description: briefDescription })
          : Type.Optional(Type.String({ description: briefDescription })),
        include_call_ids: Type.Optional(
          Type.Array(Type.String(), {
            description: `Tool call IDs from this stage whose full outputs should be passed verbatim to "${t.toName}".`
          })
        ),
        ...passField
      }),
      effect: "read"
    }
  }

  const handoffProps: Record<string, TSchema> = {}
  let anyRequired = false
  for (const t of targets) {
    const req = t.mode === "required" && !t.allowEmpty
    if (req) anyRequired = true
    const reqLabel = req ? "Required" : t.mode === "required" && t.allowEmpty ? "Required (may be empty)" : "Optional"
    const desc = `${reqLabel} handoff brief addressed to "${t.toName}" (stage ID "${t.to}").`
    handoffProps[t.to] = req
      ? Type.String({ minLength: 1, description: desc })
      : Type.Optional(Type.String({ description: desc }))
  }
  const handoffsObj = Type.Object(handoffProps)
  const targetSummary = targets
    .map((t) => `"${t.to}" (${t.toName}, ${t.mode}${t.allowEmpty ? ", allow empty" : ""})`)
    .join(", ")

  return {
    name: FINISH_STAGE,
    label: `Finished ${plannedStage.stage.name}`,
    description:
      `Finish the "${plannedStage.stage.name}" stage and pass targeted handoffs in \`handoffs\` for: ${targetSummary}.` +
      (allowPass ? " Set pass=true if the character stays silent this turn and no reply should be written." : ""),
    parameters: Type.Object({
      handoffs: anyRequired && !allowPass ? handoffsObj : Type.Optional(handoffsObj),
      include_call_ids: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Tool call IDs from this stage whose full outputs should be passed verbatim to addressed downstream stages."
        })
      ),
      ...passField
    }),
    effect: "read"
  }
}

/** Terminal-tool contract text ensuring every stage knows `finish_stage` and its target IDs. */
export const stageContractText = (plannedStage: PlannedStage, allowPass: boolean): string => {
  const targets = plannedStage.outboundHandoffs
  const passClause = allowPass
    ? ` If the character should say nothing this turn, call ${FINISH_STAGE} with pass=true.`
    : ""
  if (targets.length === 0) {
    return `When finished (or immediately if nothing needs to be done), call ${FINISH_STAGE}.${passClause}`
  }
  if (targets.length === 1) {
    const t = targets[0]!
    const emptyNote =
      t.allowEmpty || t.mode === "optional" ? " Leave brief empty if nothing needs to be handed off." : ""
    return `When ready, call ${FINISH_STAGE} to hand off to ${t.toName} (${t.to}) (prefer include_call_ids over copying large tool outputs).${emptyNote}${passClause}`
  }
  const list = targets
    .map((t) => `\`${t.to}\` (${t.toName}, ${t.mode}${t.allowEmpty ? ", may be empty" : ""})`)
    .join("; ")
  return `When ready, call ${FINISH_STAGE} with a \`handoffs\` object keyed by target stage ID: ${list}. Prefer include_call_ids over copying large tool outputs.${passClause}`
}

/** Validates and parses `finish_stage` arguments according to the stage's outbound handoffs. */
export const parseFinishStageArgs = (
  rawParams: unknown,
  plannedStage: PlannedStage,
  allowPass: boolean
): { readonly ok: true; readonly payload: StageHandoffPayload } | { readonly ok: false; readonly error: string } => {
  const raw = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>
  if (allowPass && raw.pass === true) {
    return { ok: true, payload: { briefs: {}, pass: true } }
  }
  const includeCallIds = Array.isArray(raw.include_call_ids)
    ? raw.include_call_ids.filter((id): id is string => typeof id === "string" && id.trim() !== "")
    : undefined
  const targets = plannedStage.outboundHandoffs
  const briefs: Record<string, string> = {}

  if (targets.length === 1) {
    const t = targets[0]!
    const text = typeof raw.brief === "string" ? raw.brief.trim() : ""
    if (t.mode === "required" && !t.allowEmpty && text.length === 0) {
      return {
        ok: false,
        error: `A non-empty \`brief\` for "${t.toName}" (${t.to}) is required${allowPass ? " (or set pass=true to skip this turn)" : ""}.`
      }
    }
    if (text) briefs[t.to] = text
  } else if (targets.length > 1) {
    const map =
      raw.handoffs && typeof raw.handoffs === "object" && !Array.isArray(raw.handoffs)
        ? (raw.handoffs as Record<string, unknown>)
        : {}
    const missing: Array<string> = []
    for (const t of targets) {
      const val = typeof map[t.to] === "string" ? (map[t.to] as string).trim() : ""
      if (t.mode === "required" && !t.allowEmpty && val.length === 0) {
        missing.push(`"${t.to}" (${t.toName})`)
      }
      if (val) briefs[t.to] = val
    }
    if (missing.length > 0) {
      return {
        ok: false,
        error: `Missing required handoffs in \`handoffs\` for: ${missing.join(", ")}.`
      }
    }
  }

  return {
    ok: true,
    payload: {
      briefs,
      ...(includeCallIds && includeCallIds.length > 0 ? { includeCallIds } : {})
    }
  }
}

/**
 * A chosen id as the stage's records have it. A script's own calls are named exactly. An id that
 * could mean several calls chooses none, so no result is handed on that wasn't asked for.
 */
const chosenIds = (messages: ReadonlyArray<AgentMessage>, id: string): ReadonlyArray<string> => {
  if (id.startsWith(SCRIPT_CALL_PREFIX)) return [id]
  const named = callsNamed(messages, id)
  return named.length > 1 ? [] : [named[0] ?? id]
}

/** What a finished stage's handoff to `targetStage` takes from it, by its brief, the mode and the ids it chose. */
export const handoffParts = (
  targetStage: PlannedStage,
  inbound: PlannedStage["inboundHandoffs"][number],
  src: CompletedStageResult
) => {
  const brief = (src.handoff.briefs[targetStage.stage.id] ?? "").trim()
  return {
    brief,
    summary: src.includeAutoSummary && (inbound.mode !== "optional" || brief.length > 0),
    callIds:
      src.outboundHandoffs.length === 1 || brief.length > 0
        ? [
            ...new Set(
              (src.handoff.includeCallIds ?? [])
                .map((id) => id.trim())
                .filter(Boolean)
                .flatMap((id) => chosenIds(src.messages, id))
            )
          ]
        : []
  }
}

/**
 * Formats all incoming `<stage_handoff from="Stage Name">` blocks addressed to `targetStage`
 * from completed upstream stages (spec/WORKFLOWS.md §5.4). Only handoffs explicitly targeting
 * `targetStage.stage.id` are included.
 */
export const buildIncomingHandoffs = (
  targetStage: PlannedStage,
  completed: ReadonlyMap<string, CompletedStageResult>
): string => {
  const blocks: Array<string> = []
  for (const inbound of targetStage.inboundHandoffs) {
    const src = completed.get(inbound.from)
    if (!src) continue

    const toolByName = new Map(src.tools.map((t) => [t.name, t]))
    // A script's own calls stand right after it. A background stage has its rollout to itself, so
    // its records have no scope; blocking stages share one and are told apart by theirs.
    const scripts = src.scripts ?? []
    const calls = withScriptCalls(
      collectCalls(src.messages),
      scripts,
      src.sidecarRolloutId === undefined ? src.stageId : null
    )
    const sections: Array<string> = []
    const { brief, summary, callIds: includeCallIds } = handoffParts(targetStage, inbound, src)

    if (summary) {
      // 1. Verbatim dice results
      const diceCalls = calls.filter((c) => c.name === ROLL && !c.isError)
      if (diceCalls.length > 0) sections.push(`Dice rolls:\n${diceCalls.map(rollLine).join("\n")}`)
      // 2. Compact state mutations
      const mutations = calls.filter((c) => changedState(c, toolByName.get(c.name)))
      if (mutations.length > 0) {
        const lines = mutations.map((c) => stateLine(c, toolByName.get(c.name)))
        sections.push(`State updated before this stage:\n${lines.join("\n")}`)
      }
    }

    // 3. Verbatim tool outputs requested via include_call_ids
    if (includeCallIds.length > 0) {
      const hidden = new Set(scripts.flatMap((script) => (script.hiddenRoll ? [script.outerCallId] : [])))
      const refBlocks: Array<string> = []
      for (const id of includeCallIds) {
        const matchedCalls = calls.filter((c) => c.id === id)
        for (const call of matchedCalls) {
          if (summary && call.name === ROLL && !call.isError) continue
          const meta = toolByName.get(call.name)
          const label = callLabel(call, meta)
          const header = label ? `${call.name} (${label})` : call.name
          const formatted =
            call.child !== undefined || call.name === RUN_JS
              ? chosenScriptText(call, call.name === RUN_JS && hidden.has(call.id))
              : meta?.mcp !== undefined && toolDataParts(call.result).frame === undefined
                ? toolData(truncateText(call.result.trim()))
                : cleanToolOutput(call.result)
          refBlocks.push(`[${header}]\n${formatted}`)
        }
      }
      if (refBlocks.length > 0) {
        sections.push(`Retrieved references:\n${refBlocks.join("\n\n")}`)
      }
    }

    // 4. Addressed brief
    if (brief) {
      sections.push(sections.length > 0 ? `Brief:\n${brief}` : brief)
    }

    if (sections.length > 0) {
      blocks.push(`<stage_handoff from="${escapeXmlAttr(src.stageName)}">\n${sections.join("\n\n")}\n</stage_handoff>`)
    }
  }
  return blocks.join("\n\n")
}

/** Creates a transcript boundary marker for a workflow stage (`{ role: "rpStage", ... }`). */
export const stageBoundaryMessage = (meta: {
  readonly stageId: string
  readonly stageName: string
  readonly kind: "reply" | "stage"
}): AgentMessage =>
  ({
    role: "rpStage",
    stageId: meta.stageId,
    stageName: meta.stageName,
    kind: meta.kind,
    timestamp: Date.now()
  }) as unknown as AgentMessage

export interface StageBoundaryInfo {
  readonly stageId: string
  readonly stageName: string
  readonly kind: "reply" | "stage"
}

export const stageBoundaryOf = (m: AgentMessage): StageBoundaryInfo | null => {
  const rec = m as unknown as {
    readonly role?: unknown
    readonly stageId?: unknown
    readonly stageName?: unknown
    readonly kind?: unknown
  }
  if (rec.role !== "rpStage" || typeof rec.stageId !== "string") return null
  return {
    stageId: rec.stageId,
    stageName: typeof rec.stageName === "string" && rec.stageName ? rec.stageName : rec.stageId,
    kind: rec.kind === "reply" ? "reply" : "stage"
  }
}

export const isStageBoundary = (m: AgentMessage): boolean => stageBoundaryOf(m) !== null

const legacySplitMarkerPhase = (m: AgentMessage): "write" | "post" | null => {
  const rec = m as unknown as { readonly role?: unknown; readonly phase?: unknown }
  if (rec.role !== "rpSplitPhase") return null
  return rec.phase === "write" || rec.phase === "post" ? rec.phase : null
}

/**
 * Slices a rollout transcript into ordered per-stage segments, supporting both generalized
 * `{ role: "rpStage", stageId, stageName, kind }` markers and legacy `{ role: "rpSplitPhase" }`
 * transcripts.
 */
export const sliceTranscriptStages = (
  transcript: ReadonlyArray<AgentMessage>
): ReadonlyArray<TranscriptStageSegment> => {
  if (transcript.some(isStageBoundary)) {
    const segments: Array<{
      readonly stageId: string
      readonly stageName: string
      readonly kind: "reply" | "stage"
      readonly messages: Array<AgentMessage>
    }> = []
    let current: (typeof segments)[number] | null = null
    for (const m of transcript) {
      const boundary = stageBoundaryOf(m)
      if (boundary !== null) {
        current = {
          stageId: boundary.stageId,
          stageName: boundary.stageName,
          kind: boundary.kind,
          messages: []
        }
        segments.push(current)
      } else if (current) {
        current.messages.push(m)
      } else {
        current = { stageId: "prep", stageName: "Prep", kind: "stage", messages: [m] }
        segments.push(current)
      }
    }
    return segments
  }

  // Legacy `{ role: "rpSplitPhase", phase: "write" | "post" }` fallback
  const writeIdx = transcript.findIndex((m) => legacySplitMarkerPhase(m) === "write")
  const postIdx = transcript.findIndex((m) => legacySplitMarkerPhase(m) === "post")
  if (writeIdx < 0 && postIdx < 0) return []

  const segments: Array<TranscriptStageSegment> = []
  const firstIdx = writeIdx >= 0 && postIdx >= 0 ? Math.min(writeIdx, postIdx) : writeIdx >= 0 ? writeIdx : postIdx
  if (firstIdx > 0) {
    segments.push({
      stageId: "prep",
      stageName: "Prep",
      kind: "stage",
      phase: "prep",
      messages: transcript.slice(0, firstIdx)
    })
  }
  if (writeIdx >= 0) {
    const writeMsgs = postIdx > writeIdx ? transcript.slice(writeIdx + 1, postIdx) : transcript.slice(writeIdx + 1)
    segments.push({
      stageId: "reply",
      stageName: "Reply",
      kind: "reply",
      phase: "write",
      messages: writeMsgs
    })
  }
  if (postIdx >= 0) {
    segments.push({
      stageId: "post",
      stageName: "Post-sync",
      kind: "stage",
      phase: "post",
      messages: transcript.slice(postIdx + 1)
    })
  }
  return segments
}

export const toolCallIdsIn = (messages: ReadonlyArray<AgentMessage>): Array<string> => {
  const ids: Array<string> = []
  for (const m of messages) {
    if (m.role !== "assistant") continue
    for (const part of m.content) {
      if (part.type === "toolCall") ids.push(part.id)
    }
  }
  return ids
}

/** Namespaces a provider-emitted toolCallId by stage execution to prevent cross-stage receipt & origin_ref collisions. */
export const scopedToolCallId = (stageId: string, toolCallId: string): string => `${stageId}:${toolCallId}`

export const scopedToolCallIdsIn = (stageId: string, messages: ReadonlyArray<AgentMessage>): Array<string> =>
  toolCallIdsIn(messages).map((id) => scopedToolCallId(stageId, id))

/** Extracts `media_id`s from every non-error `attach_image` call in a stage's transcript. */
export const attachedMediaIdsIn = (messages: ReadonlyArray<AgentMessage>): Array<string> => {
  const calls = collectCalls(messages)
  const mediaIds: Array<string> = []
  for (const call of calls) {
    if (call.name !== "attach_image" || call.isError) continue
    const mediaId = typeof call.args.media_id === "string" ? call.args.media_id.trim() : ""
    if (mediaId && !mediaIds.includes(mediaId)) mediaIds.push(mediaId)
  }
  return mediaIds
}

/** Reconstructs a stage's `StageHandoffPayload` from its saved transcript messages. */
export const reconstructStageHandoff = (
  plannedStage: PlannedStage | null,
  messages: ReadonlyArray<AgentMessage>
): StageHandoffPayload => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role !== "assistant") continue
    for (let j = m.content.length - 1; j >= 0; j--) {
      const part = m.content[j]!
      if (part.type !== "toolCall") continue
      if (part.name === FINISH_STAGE) {
        const raw = (part.arguments ?? {}) as Record<string, unknown>
        if (raw.pass === true) return { briefs: {}, pass: true }
        const includeCallIds = Array.isArray(raw.include_call_ids)
          ? raw.include_call_ids.filter((v): v is string => typeof v === "string" && v.trim() !== "")
          : undefined
        const briefs: Record<string, string> = {}
        if (raw.handoffs && typeof raw.handoffs === "object" && !Array.isArray(raw.handoffs)) {
          for (const [k, v] of Object.entries(raw.handoffs as Record<string, unknown>)) {
            if (typeof v === "string" && v.trim()) briefs[k] = v.trim()
          }
        } else if (typeof raw.brief === "string" && raw.brief.trim()) {
          const targetId = plannedStage?.outboundHandoffs[0]?.to ?? "reply"
          briefs[targetId] = raw.brief.trim()
        }
        return { briefs, ...(includeCallIds && includeCallIds.length > 0 ? { includeCallIds } : {}) }
      }
      if (part.name === "finish_prep") {
        const raw = (part.arguments ?? {}) as Record<string, unknown>
        if (raw.pass === true) return { briefs: {}, pass: true }
        const includeCallIds = Array.isArray(raw.include_call_ids)
          ? raw.include_call_ids.filter((v): v is string => typeof v === "string" && v.trim() !== "")
          : undefined
        const targetId = plannedStage?.outboundHandoffs[0]?.to ?? "reply"
        const briefs: Record<string, string> = {}
        if (typeof raw.brief === "string" && raw.brief.trim()) briefs[targetId] = raw.brief.trim()
        return { briefs, ...(includeCallIds && includeCallIds.length > 0 ? { includeCallIds } : {}) }
      }
    }
  }
  // Plain-text fallback when a stage with a single target ended without calling finish_stage
  if (plannedStage && plannedStage.outboundHandoffs.length === 1) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!
      if (m.role !== "assistant") continue
      const text = m.content
        .flatMap((p) => (p.type === "text" && p.text ? [p.text] : []))
        .join("")
        .trim()
      if (text) return { briefs: { [plannedStage.outboundHandoffs[0]!.to]: text } }
    }
  }
  return { briefs: {} }
}

export interface ResolvedStageTools {
  readonly tools: ReadonlyArray<RolloutTool<never>>
  readonly mcpServers: ReadonlyArray<McpWorkshopEntry>
  readonly mcpChoices: Readonly<Record<string, boolean>>
  readonly availableImageModels: ReadonlyArray<BoundImageModel>
  readonly subagentModelPicks: ReadonlyArray<string> | undefined
  readonly hasRefTools: boolean
  readonly hasVisualTools: boolean
}

const REF_TOOL_SET: ReadonlySet<string> = new Set(STORY_REF_TOOLS)

/**
 * Resolves the concrete tool set for one workflow stage by combining `stage.builtinTools` with
 * all `ToolSlotItem`s from `stage.toolSlots` (`builtin`, `mcp_server`, `image_model`), filtering
 * reference-folder tools by chat folder attachment, and resolving `ask_helper` subagent model picks.
 */
export const resolveStageTools = (input: {
  readonly plannedStage: PlannedStage
  readonly resolvedSlots: ResolvedWorkflowSlots
  readonly imageModelKeys: Readonly<Record<string, string>>
  readonly execution: ExecutionRegistry["Service"]
  readonly chatKind: string
  readonly hasReferenceFolder: boolean
  readonly mcp?: McpConnectionsShape | undefined
  readonly allMcpConnections: ReadonlyArray<McpConnection>
  readonly stageModelChoice: ModelSlotChoice | null
  readonly mainModelChoice: ModelSlotChoice | null
  /** True ONLY for legacy branch `agent.enabled` chats with no workflow; story workflow stages require ≥1 bound `image_model`. */
  readonly allowLegacyImageFallback?: boolean
}): ResolvedStageTools => {
  const { stage } = input.plannedStage
  const builtinIds: Array<string> = []
  const seenBuiltin = new Set<string>()
  const addBuiltin = (id: string) => {
    if (!seenBuiltin.has(id)) {
      seenBuiltin.add(id)
      builtinIds.push(id)
    }
  }

  for (const id of stage.builtinTools) addBuiltin(id)

  const mcpSpecs: Array<{ readonly connectionId: string; readonly tools?: ReadonlyArray<string> | undefined }> = []
  const imageModels: Array<BoundImageModel> = []
  const seenImg = new Set<string>()

  for (const slotId of stage.toolSlots) {
    const resolvedToolSlot = input.resolvedSlots.tools[slotId]
    if (!resolvedToolSlot) continue
    for (const item of resolvedToolSlot.items) {
      if (item.kind === "builtin") {
        addBuiltin(item.toolId)
      } else if (item.kind === "mcp_server") {
        mcpSpecs.push({ connectionId: item.connectionId, ...(item.tools ? { tools: item.tools } : {}) })
      } else if (item.kind === "image_model") {
        const pickKey = formatModelSlotPick(item)
        if (!seenImg.has(pickKey)) {
          seenImg.add(pickKey)
          const modelKey = input.imageModelKeys[pickKey]
          imageModels.push({
            connection: item.connection,
            model: item.model,
            ...(modelKey ? { modelKey } : {}),
            ...(item.label ? { label: item.label } : {}),
            ...(item.note ? { note: item.note } : {})
          })
        }
      }
    }
  }

  // Binding ≥1 image_model in a stage's tool slots enables built-in `generate_image` automatically.
  // On story workflow stages with 0 bound image models, NEVER offer `generate_image` even if an
  // imported workflow listed `"generate_image"` in `stage.builtinTools` or a builtin tool-slot item.
  if (imageModels.length > 0) addBuiltin("generate_image")

  const builtinTools: Array<RolloutTool<never>> = []
  for (const id of builtinIds) {
    if (id === "generate_image" && imageModels.length === 0 && !input.allowLegacyImageFallback) continue
    if (REF_TOOL_SET.has(id) && !input.hasReferenceFolder) continue
    const tool = toolForKind(input.execution, input.chatKind, id)
    if (tool && !outsideEffect(tool.effect)) builtinTools.push(tool)
  }

  const mcpServers: ReadonlyArray<McpWorkshopEntry> = input.mcp
    ? mcpEntriesForSlotItems(input.allMcpConnections, mcpSpecs).filter(
        (entry) => entry.connection.transport !== "stdio" || input.mcp!.localPrograms
      )
    : []
  const mcpTools: ReadonlyArray<RolloutTool<never>> =
    input.mcp && mcpServers.length > 0 ? mcpOfferTools(input.mcp, mcpServers) : []
  const mcpChoices: Readonly<Record<string, boolean>> = Object.fromEntries(
    mcpServers.map((entry) => [entry.connection.id, true])
  )

  const tools: ReadonlyArray<RolloutTool<never>> = [
    ...builtinTools,
    ...mcpTools,
    ...(mcpTools.length > 0 ? [readResultTool as unknown as RolloutTool<never>] : [])
  ]

  // Resolve `ask_helper` allowed models from `stage.subagentModelSlot` (defaulting to stage model or main).
  let subagentModelPicks: ReadonlyArray<string> | undefined
  if (builtinTools.some((t) => t.id === STORY_HELPER)) {
    const slotModels = stage.subagentModelSlot ? input.resolvedSlots.models[stage.subagentModelSlot]?.models : undefined
    const effective =
      slotModels && slotModels.length > 0
        ? slotModels
        : input.stageModelChoice
          ? [input.stageModelChoice]
          : input.mainModelChoice
            ? [input.mainModelChoice]
            : []
    subagentModelPicks = effective.map(formatModelSlotPick)
  }

  return {
    tools,
    mcpServers,
    mcpChoices,
    availableImageModels: imageModels,
    subagentModelPicks,
    hasRefTools: builtinTools.some((t) => REF_TOOL_SET.has(t.id)),
    hasVisualTools: builtinTools.some((t) => VISUAL_MEDIA_TOOL_IDS.has(t.id))
  }
}

/** Maps a stage in a `WorkflowStagePlan` to its backward-compatible split phase key. */
export const legacyPhaseForStage = (
  plan: WorkflowStagePlan,
  stageId: string
): "prep" | "write" | "post" | "sidecar" => {
  if (stageId === plan.reply.stage.id) return "write"
  if (plan.upstreamWaves.some((wave) => wave.some((s) => s.stage.id === stageId))) return "prep"
  if (plan.downstreamWaves.some((wave) => wave.some((s) => s.stage.id === stageId))) return "post"
  return "sidecar"
}

/** Returns true when `ancestorId` is a transitive effective dependency of `stageId`. */
export const dependsOnStage = (plan: WorkflowStagePlan, stageId: string, ancestorId: string): boolean => {
  const visited = new Set<string>()
  const walk = (id: string): boolean => {
    const planned = plan.byId[id]
    if (!planned) return false
    for (const dep of planned.effectiveAfter) {
      if (dep === ancestorId) return true
      if (!visited.has(dep)) {
        visited.add(dep)
        if (walk(dep)) return true
      }
    }
    return false
  }
  return walk(stageId)
}

/**
 * Re-reads active workflow slot MCP bindings for a story stage at call time so unbinding an MCP
 * server or narrowing its `tools` subset mid-turn or before `ResumeVersion` revokes access immediately.
 * Returns `null` when the chat is in legacy branch `agent.enabled` mode (caller uses `agent.mcp`).
 */
export const readWorkflowStageMcpBindings = (input: {
  readonly reader: Reader["Service"]
  readonly userId: UserId
  readonly chatId: ChatId
  readonly slotId: SlotId | null
  readonly forkId: ForkId | null
  readonly stageId: string
}): Effect.Effect<ReadonlyMap<string, ReadonlySet<string> | null> | null, unknown> =>
  Effect.gen(function* () {
    const events = yield* input.reader.StateEventsAt({
      userId: input.userId,
      chatId: input.chatId,
      slotId: input.slotId,
      forkId: input.forkId
    })
    const state = foldState(events as unknown as ReadonlyArray<FoldableEvent>)
    const mainPresetBinding = state.presetBindings[""]
    const mainModelBinding = state.modelBindings[""]
    const wfData = yield* input.reader
      .ReadStoryWorkflow({
        userId: input.userId,
        ...(state.workflowBinding
          ? {
              workflowBinding: {
                ref: state.workflowBinding.ref,
                ...(state.workflowBinding.revision ? { revision: state.workflowBinding.revision as RevisionId } : {})
              }
            }
          : {}),
        ...(state.slotModelBindings ? { slotModelBindings: state.slotModelBindings } : {}),
        ...(state.slotPresetBindings
          ? {
              slotPresetBindings: Object.fromEntries(
                Object.entries(state.slotPresetBindings).map(([k, v]) => [
                  k,
                  { ref: v.ref, ...(v.revision ? { revision: v.revision as RevisionId } : {}) }
                ])
              )
            }
          : {}),
        ...(state.slotToolBindings ? { slotToolBindings: state.slotToolBindings } : {}),
        mainModelBinding: mainModelBinding ?? null,
        mainPresetBinding:
          mainPresetBinding !== undefined
            ? {
                ref: mainPresetBinding.ref ?? null,
                ...(mainPresetBinding.revision ? { revision: mainPresetBinding.revision as RevisionId } : {}),
                locked: true
              }
            : null
      })
      .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))

    if (wfData === null) {
      // Workflow deleted or invalid -> fail closed (no MCP servers allowed).
      return new Map<string, ReadonlySet<string> | null>()
    }
    if (!wfData.explicit && state.agentEnabled === true) {
      return null
    }
    const stage = wfData.doc.stages.find((s) => s.enabled && s.id === input.stageId)
    if (!stage) return new Map<string, ReadonlySet<string> | null>()
    const resolvedSlots = JSON.parse(wfData.resolvedSlotsJson) as ResolvedWorkflowSlots
    const byConn = new Map<string, Set<string> | null>()
    for (const slotId of stage.toolSlots) {
      const slot = resolvedSlots.tools[slotId]
      if (!slot) continue
      for (const item of slot.items) {
        if (item.kind !== "mcp_server") continue
        if (!item.tools) {
          byConn.set(item.connectionId, null)
        } else {
          const existing = byConn.get(item.connectionId)
          if (existing === null) continue
          const set = existing ?? new Set<string>()
          for (const name of item.tools) set.add(name)
          byConn.set(item.connectionId, set)
        }
      }
    }
    return byConn
  })

/** Builds live `story` permit hooks for a workflow stage, checking current slot bindings on every call. */
export const makeLiveStageMcpPolicy = (input: {
  readonly reader: Reader["Service"]
  readonly userId: UserId
  readonly chatId: ChatId
  readonly slotId: SlotId | null
  readonly forkId: ForkId | null
  readonly stageId: string
  readonly initialMcpChoices: Readonly<Record<string, boolean>>
}) => {
  const knownIds = Object.keys(input.initialMcpChoices)
  const workflowBindingsNow = readWorkflowStageMcpBindings(input)
  const choicesNow: Effect.Effect<Readonly<Record<string, boolean>>, unknown> = Effect.gen(function* () {
    const live = yield* workflowBindingsNow
    if (live === null) {
      const events = yield* input.reader.StateEventsAt({
        userId: input.userId,
        chatId: input.chatId,
        slotId: input.slotId,
        forkId: input.forkId
      })
      return foldState(events as unknown as ReadonlyArray<FoldableEvent>).agentMcp ?? {}
    }
    const out: Record<string, boolean> = {}
    for (const id of knownIds) out[id] = false
    for (const id of live.keys()) out[id] = true
    return out
  })
  return { mcpChoices: input.initialMcpChoices, choicesNow, workflowBindingsNow }
}

/**
 * Synthesizes a 1-stage Reply `WorkflowDoc` for legacy story chats that set `agent.enabled = true`
 * without binding a workflow (never consulting `PresetDoc.agent_defaults` or `PromptPhase`).
 */
export const synthesizeLegacySingleStageWorkflow = (state: ChatState): WorkflowDoc => {
  const baseTools = state.agentTools ?? DEFAULT_LEGACY_STORY_TOOLS
  const allTools = state.storyReferenceFolder
    ? [...new Set([...baseTools, ...STORY_REF_TOOLS])]
    : [...new Set(baseTools)]
  const contract =
    state.outputContract === "final_text" || state.outputContract === "both" ? state.outputContract : "send_message"
  return {
    schema_version: WORKFLOW_SCHEMA_VERSION,
    ...(state.spoilerSafe ? { spoiler_safe: true } : {}),
    ...(state.workingBudget !== undefined ? { working_budget: state.workingBudget } : {}),
    slots: {
      models: [builtinModelSlot("main")],
      presets: [builtinPresetSlot("main")],
      tools: []
    },
    stages: [
      {
        id: "reply",
        name: "Reply",
        enabled: true,
        kind: "reply",
        after: [],
        blocking: true,
        modelSlot: "main",
        presetSlot: "main",
        builtinTools: allTools,
        toolSlots: [],
        instructions: "",
        handoffs: [],
        outputContract: contract,
        requestCap: state.requestCap ?? DEFAULT_REQUEST_CAP
      }
    ]
  }
}
