// Split-model agentic RP helpers (spec/AGENTIC-RP.md): builds the volatile `<turn_prep>` handoff
// block passed from Phase 1 (Prep model) to Phase 2 (Writer model), and defines the state-mutation
// tool filter for optional Phase 3 (Post-reply sync).
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { FrozenTool } from "./tools.ts"
import { toolDataParts } from "./toolData.ts"

/** Structured handoff payload produced by Phase 1's `finish_prep` tool (or plain-text fallback). */
export interface PrepHandoff {
  readonly brief?: string
  readonly includeCallIds?: ReadonlyArray<string>
  readonly pass?: boolean
}

/**
 * Durable chat-state mutation tools that move out of Phase 1 (Prep) into Phase 3 (Post-reply sync)
 * when Post-reply sync is enabled. `pin_context` and `unpin_context` stay in Prep so Prep can still
 * manage retrieved lore in `<working_context>`.
 */
export const DURABLE_MUTATION_TOOL_IDS: ReadonlySet<string> = new Set([
  "write_note",
  "edit_note",
  "switch_note",
  "set_presence",
  "edit_card"
])

/** Story tools permitted during optional Phase 3 (Post-reply sync): chat state mutations only. */
export const POST_SYNC_TOOL_IDS: ReadonlySet<string> = new Set([...DURABLE_MUTATION_TOOL_IDS, "unpin_context"])

/** Per-included-tool-output cap to prevent an accidental huge dump into Writer's tail. */
const INCLUDED_CALL_MAX_CHARS = 24_000

const resultTextOf = (content: ReadonlyArray<{ readonly type: string; readonly text?: string }>): string =>
  content.flatMap((p) => (p.type === "text" && p.text !== undefined ? [p.text] : [])).join("")

/** Unwraps `<tool_data>` framing when present so the writer sees clean reference text. */
const cleanToolOutput = (raw: string): string => {
  const parts = toolDataParts(raw)
  const text = (parts ? parts.text : raw).trim()
  if (text.length <= INCLUDED_CALL_MAX_CHARS) return text
  return `${text.slice(0, INCLUDED_CALL_MAX_CHARS)}\n[Truncated at ${INCLUDED_CALL_MAX_CHARS} characters.]`
}

interface RecordedCall {
  readonly id: string
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
  readonly result: string
  readonly isError: boolean
}

const collectCalls = (messages: ReadonlyArray<AgentMessage>): Array<RecordedCall> => {
  const results = new Map<string, { readonly text: string; readonly isError: boolean }>()
  for (const m of messages) {
    if (m.role === "toolResult") {
      results.set(m.toolCallId, { text: resultTextOf(m.content), isError: m.isError === true })
    }
  }
  const calls: Array<RecordedCall> = []
  for (const m of messages) {
    if (m.role !== "assistant") continue
    for (const part of m.content) {
      if (part.type !== "toolCall") continue
      const res = results.get(part.id)
      if (!res) continue
      calls.push({
        id: part.id,
        name: part.name,
        args: (part.arguments ?? {}) as Readonly<Record<string, unknown>>,
        result: res.text,
        isError: res.isError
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

/**
 * Formats the volatile `<turn_prep>` block handed to the Writer model in Phase 2:
 * 1. Verbatim `roll_dice` outcomes from Phase 1 (including hidden DM rolls marked as secret),
 * 2. Compact summary of successful `chat_state` mutations applied in Phase 1,
 * 3. Verbatim tool outputs for any `include_call_ids` requested in `finish_prep`,
 * 4. Prep's concise `brief`.
 * Returns `""` when Phase 1 produced nothing to hand off.
 */
export const buildTurnPrep = (
  messages: ReadonlyArray<AgentMessage>,
  tools: ReadonlyArray<FrozenTool>,
  handoff: PrepHandoff
): string => {
  const toolByName = new Map(tools.map((t) => [t.name, t]))
  const calls = collectCalls(messages)
  const sections: Array<string> = []

  // 1. Verbatim dice results
  const diceCalls = calls.filter((c) => c.name === "roll_dice" && !c.isError)
  if (diceCalls.length > 0) {
    const lines = diceCalls.map((c) => {
      const hidden = c.args.hidden === true ? " [hidden DM roll — do not reveal raw number unless appropriate]" : ""
      return `- ${cleanToolOutput(c.result)}${hidden}`
    })
    sections.push(`Dice rolls:\n${lines.join("\n")}`)
  }

  // 2. State mutations made in Phase 1
  const mutations = calls.filter((c) => !c.isError && toolByName.get(c.name)?.effect === "chat_state")
  if (mutations.length > 0) {
    const lines = mutations.map((c) => {
      const meta = toolByName.get(c.name)
      const label = argLabel(c.args, meta)
      const summary = oneLine(cleanToolOutput(c.result), 180)
      return label ? `- ${c.name} (${label}): ${summary}` : `- ${c.name}: ${summary}`
    })
    sections.push(`State updated before this reply:\n${lines.join("\n")}`)
  }

  // 3. Verbatim outputs requested via include_call_ids (zero copy tokens)
  const requestedIds = [...new Set((handoff.includeCallIds ?? []).map((id) => id.trim()).filter(Boolean))]
  if (requestedIds.length > 0) {
    const byId = new Map(calls.map((c) => [c.id, c]))
    const blocks: Array<string> = []
    for (const id of requestedIds) {
      const call = byId.get(id)
      if (!call) continue
      // Avoid duplicating roll_dice verbatim if already included above
      if (call.name === "roll_dice" && !call.isError) continue
      const meta = toolByName.get(call.name)
      const label = argLabel(call.args, meta)
      const header = label ? `${call.name} (${label})` : call.name
      blocks.push(`[${header}]\n${cleanToolOutput(call.result)}`)
    }
    if (blocks.length > 0) {
      sections.push(`Retrieved references:\n${blocks.join("\n\n")}`)
    }
  }

  // 4. Prep's brief
  const brief = handoff.brief?.trim() ?? ""
  if (brief) {
    sections.push(`Prep brief:\n${brief}`)
  }

  if (sections.length === 0) return ""
  return `<turn_prep>\n${sections.join("\n\n")}\n</turn_prep>`
}

export interface ExtractedSplitPrep {
  readonly prepMessages: ReadonlyArray<AgentMessage>
  readonly handoff: PrepHandoff
  readonly postCallIds: ReadonlyArray<string>
  readonly hasPost: boolean
}

const isSplitPostMarker = (m: AgentMessage): boolean => {
  const rec = m as unknown as { readonly role?: string; readonly phase?: string }
  return rec.role === "rpSplitPhase" && rec.phase === "post"
}

/**
 * Slices a saved split-model rollout transcript at the `{ role: "rpSplitPhase", phase: "post" }`
 * boundary written by `session.ts`, returning Phase 1's messages, its `PrepHandoff` payload, and
 * all Phase 3 Post-sync tool call IDs (so partial swipes can drop Post-sync's `state_events`
 * cleanly while preserving Phase 1's state and handoff).
 */
export const extractSplitPrep = (transcript: ReadonlyArray<AgentMessage>): ExtractedSplitPrep => {
  const markerIdx = transcript.findIndex(isSplitPostMarker)
  const hasPost = markerIdx >= 0
  const prepMessages = hasPost ? transcript.slice(0, markerIdx) : transcript.slice()
  const postMessages = hasPost ? transcript.slice(markerIdx + 1) : []

  const postCallIds: Array<string> = []
  for (const m of postMessages) {
    if (m.role !== "assistant") continue
    for (const part of m.content) {
      if (part.type === "toolCall") postCallIds.push(part.id)
    }
  }

  let handoff: PrepHandoff = {}
  let foundFinishPrep = false
  for (let i = prepMessages.length - 1; i >= 0; i--) {
    const m = prepMessages[i]!
    if (m.role !== "assistant") continue
    for (let j = m.content.length - 1; j >= 0; j--) {
      const part = m.content[j]!
      if (part.type === "toolCall" && part.name === "finish_prep") {
        const raw = (part.arguments ?? {}) as {
          readonly brief?: unknown
          readonly include_call_ids?: unknown
          readonly pass?: unknown
        }
        handoff = {
          ...(typeof raw.brief === "string" && raw.brief.trim() ? { brief: raw.brief.trim() } : {}),
          ...(Array.isArray(raw.include_call_ids)
            ? {
                includeCallIds: raw.include_call_ids.filter((v): v is string => typeof v === "string")
              }
            : {}),
          ...(raw.pass === true ? { pass: true } : {})
        }
        foundFinishPrep = true
        break
      }
    }
    if (foundFinishPrep) break
  }

  if (!foundFinishPrep) {
    for (let i = prepMessages.length - 1; i >= 0; i--) {
      const m = prepMessages[i]!
      if (m.role !== "assistant") continue
      const text = m.content
        .flatMap((p) => (p.type === "text" && p.text ? [p.text] : []))
        .join("")
        .trim()
      if (text) {
        handoff = { brief: text }
        break
      }
    }
  }

  return { prepMessages, handoff, postCallIds, hasPost }
}
