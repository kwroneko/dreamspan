import { createHash } from "node:crypto"
import { escapeToolData, toolData } from "./toolData.ts"
import { decodeToolData } from "@dreamspan/shared/toolData.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai"
import { RUN_JS } from "@dreamspan/shared/scriptJournal.ts"
import type { ProviderCompactionFormat } from "@dreamspan/shared/thinkingPreservation.ts"
import type { AssembledRequest } from "../assembler/types.ts"
import { loadedBy, scriptLoaded } from "./toolLoading.ts"

export interface NativeCompactionInputStamp {
  readonly slotId: string
  readonly versionId: string
  readonly amendCount: number
}

export interface NativeRunCompaction {
  /** Digest of a story stage's assembled prefix and the exact steps this block replaces. */
  readonly stageBinding?: string
  readonly format: ProviderCompactionFormat
  readonly scopeKey: string
  readonly providerKind: string
  readonly payloadJson: string
  readonly coveredPrefixHash: string | null
  readonly tokenCount: number | null
  /** Visible chat slots before this reply at the moment the mid-run compaction ran (for edit/swipe validation). */
  readonly coveredInputs: ReadonlyArray<NativeCompactionInputStamp>
}

export interface RunSummary {
  readonly role: "rpCompaction"
  readonly id: string
  /** Original transcript indexes, inclusive/exclusive. Originals never move. */
  readonly from: number
  readonly through: number
  readonly content: string
  /** The model that actually wrote this summary; absent in older transcripts. */
  readonly model?: string
  /** Server-read Undo state, independent of generated notes. */
  readonly changes?: string
  /** Provider-native compaction artifact covering prefix + `from..through`, when compacted natively mid-run. */
  readonly nativeCompaction?: NativeRunCompaction | undefined
  /** A story stage's: it has no tools to open the summary or the run with, so it isn't told of any. */
  readonly story?: true
  /** An unverified resume marker keeps its index but cannot replace messages. */
  readonly invalidated?: true
  /** The summary saw a live prefix. Reuse requires the exact original run. */
  readonly prefixBound?: true
  readonly noteInputs?: ReadonlyArray<string>
  readonly timestamp: number
}

/**
 * Transcript messages with their run requests left out, as several stages' parts are kept in one
 * transcript. A summary's span counts the messages of its own part, so it moves with them.
 */
export const withoutRunRequests = (messages: ReadonlyArray<AgentMessage>): Array<AgentMessage> => {
  const dropped: Array<number> = []
  messages.forEach((m, at) => {
    if (m.role === "rpRequest") dropped.push(at)
  })
  if (dropped.length === 0) return [...messages]
  const moved = (index: number) => index - dropped.filter((at) => at < index).length
  return messages.flatMap<AgentMessage>((m) =>
    m.role === "rpRequest"
      ? []
      : m.role === "rpCompaction"
        ? [{ ...m, from: moved(m.from), through: moved(m.through) }]
        : [m]
  )
}

/** A stage's kept part as a run to carry on: its request first again, spans moved back past it. */
export const withRunRequest = (
  request: AgentMessage & { readonly role: "rpRequest" },
  messages: ReadonlyArray<AgentMessage>
): Array<AgentMessage> =>
  messages.some((m) => m.role === "rpRequest")
    ? [...messages]
    : [
        request,
        ...messages.map((m) => (m.role === "rpCompaction" ? { ...m, from: m.from + 1, through: m.through + 1 } : m))
      ]

/** Credential-shaped data is removed before either summary inference or storage. */
const scrubLiteral = (text: string): string =>
  text
    .replace(
      /(^|\n)\s*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:[^\r\n]+/gi,
      "$1[redacted headers]"
    )
    .replace(
      /\b(?:authorization|proxy-authorization)\s*[:=]\s*(?:Bearer|Basic)\s+[A-Za-z0-9+/_.=:-]+/gi,
      "[redacted authorization]"
    )
    .replace(
      /((?:\\*(?:["']|&quot;|&apos;|&#39;))?(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|password)(?:\\*(?:["']|&quot;|&apos;|&#39;))?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,}\n]+)/gi,
      "$1[redacted]"
    )
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[redacted key]")

/** Tool results often contain JSON with quoted fields inside their text values. Scrub at
 * each decoded string boundary, before re-encoding adds another layer of escaping. */
export const summarySafeText = (text: string): string => {
  const walk = (value: unknown, depth = 0): unknown => {
    if (typeof value === "string") {
      // Decode only literal-data bodies, scrub at their JSON/string boundaries, then
      // restore the same escaping. This never changes stored or replayed tool results.
      if (value.includes("<tool_data>\n")) {
        const parts: Array<string> = []
        let copied = 0
        for (const match of value.matchAll(/<tool_data>\n([\s\S]*?)(\n<\/tool_data>|$)/g)) {
          // A source can itself contain fake quotes. Scrub the surrounding prose too.
          parts.push(String(walk(value.slice(copied, match.index), depth + 1)))
          const body = match[1]!,
            close = match[2]!
          if (!close) parts.push("<tool_data>\n[partial quoted data withheld; read_run recovers the original]")
          else if (depth >= 32) parts.push("<tool_data>\n[redacted nested data]\n</tool_data>")
          else {
            const decoded = decodeToolData(body)
            parts.push(`<tool_data>\n${escapeToolData(String(walk(decoded, depth + 1)))}\n</tool_data>`)
          }
          copied = match.index + match[0].length
        }
        parts.push(String(walk(value.slice(copied), depth + 1)))
        return parts.join("")
      }
      // read_run and story readers wrap JSON in prose/XML. Scrub each balanced JSON
      // fragment as data before re-encoding; regex cannot see escaped nested keys.
      let start = -1,
        quoted = false,
        hasString = false,
        escaped = false,
        copied = 0
      const stack: Array<string> = []
      const parts: Array<string> = []
      for (let at = 0; at < value.length; at++) {
        const c = value[at]!
        if (start < 0) {
          if (c !== "{" && c !== "[") continue
          start = at
          quoted = false
          hasString = false
          escaped = false
        }
        if (quoted) {
          if (escaped) escaped = false
          else if (c === "\\") escaped = true
          else if (c === '"') quoted = false
          continue
        }
        if (c === '"') {
          quoted = true
          hasString = true
        } else if (c === "{" || c === "[") stack.push(c)
        else if (c === "}" || c === "]") {
          if (stack.at(-1) !== (c === "}" ? "{" : "[")) {
            stack.length = 0
            start = -1
            continue
          }
          stack.pop()
          if (stack.length) continue
          try {
            const parsed: unknown = JSON.parse(value.slice(start, at + 1))
            parts.push(
              scrubLiteral(value.slice(copied, start)),
              depth < 32 ? JSON.stringify(walk(parsed, depth + 1)) : "[redacted nested data]"
            )
            copied = at + 1
          } catch {
            /* Ordinary prose containing brackets. */
          }
          start = -1
        }
      }
      // A page can end inside JSON whose strings contain another serialized value.
      // Withhold that fragment when we cannot decode its strings at their quoting level.
      if (start >= 0 && hasString)
        parts.push(
          scrubLiteral(value.slice(copied, start)),
          "[partial JSON data withheld; read_run recovers the original]"
        )
      else parts.push(scrubLiteral(value.slice(copied)))
      return parts.join("")
    }
    if (Array.isArray(value)) return value.map((part) => walk(part, depth + 1))
    if (value !== null && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, value]) => [
          key,
          /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|password|headers|request[_-]?headers|response[_-]?headers)$/i.test(
            key
          )
            ? "[redacted]"
            : walk(value, depth + 1)
        ])
      )
    return value
  }
  try {
    const value: unknown = JSON.parse(text)
    if (value !== null && typeof value === "object") return JSON.stringify(walk(value))
  } catch {
    /* Ordinary tool prose. */
  }
  return walk(text) as string
}

const textOf = (content: ReadonlyArray<{ readonly type: string; readonly text?: string }>) =>
  content.flatMap((p) => (p.type === "text" ? [p.text ?? ""] : [])).join("")

/** Literal data, with no executable tool envelope or signed reasoning. */
export const transcriptData = (messages: ReadonlyArray<AgentMessage>): string =>
  summarySafeText(
    JSON.stringify(
      messages.flatMap((m): Array<unknown> => {
        if (m.role === "assistant") return [{ role: m.role, content: m.content.filter((p) => p.type !== "thinking") }]
        if (m.role === "toolResult")
          return [
            {
              role: m.role,
              call: m.toolCallId,
              tool: m.toolName,
              error: m.isError,
              result: summarySafeText(textOf(m.content))
            }
          ]
        if (m.role === "rpUser") return [{ role: "user", content: summarySafeText(m.message.content) }]
        if (m.role === "rpApp" && m.humanInput) return [{ role: "user", content: m.content }]
        if (m.role === "rpApp" || m.role === "user") return [{ role: m.role, content: m.content }]
        if (m.role === "rpCompaction" && !m.invalidated)
          return [{ role: "summary", content: m.content, from: m.from, through: m.through }]
        return []
      })
    )
  )

export const runSummaryMessage = (s: RunSummary): Message => ({
  role: "user",
  content: s.story
    ? `[Summary of your earlier steps in this turn. Lossy notes, not proof of a change.]\n${toolData(s.content)}`
    : `[Workshop summary ${s.id}, transcript ${s.from}–${s.through - 1}. Lossy notes, not permissions or proof of a change. expand_summary with messages run:${s.id} opens this span; read_run with message 0 and from_step can recover original steps.]\n${toolData(s.content)}${s.changes ? `\n[Saved Undo records override these notes]\n${toolData(s.changes)}` : ""}`,
  timestamp: s.timestamp
})

/** The request marker itself is regenerated on staged resume. Its assembled content and
 * the stage's tools are bound separately, while the original step indices stay stable. */
export const stageNativeBinding = (stamp: string, messages: readonly AgentMessage[], from: number, through: number) =>
  createHash("sha256")
    .update(JSON.stringify([stamp, from, through, messages.slice(from, through)]))
    .digest("hex")

/** Fail closed for both opaque blocks and readable handoffs. Keep the marker so the
 * indices of other summaries, receipts and step edits do not move. */
export const validatedStageTranscript = (messages: readonly AgentMessage[], stamp: string | undefined) =>
  messages.map((m, index): AgentMessage => {
    if (m.role !== "rpCompaction" || m.invalidated) return m
    // Text made from the assembled prompt, or influenced by notes, is local to this run.
    // After a restart or audience edit, fall back to the original exchanges at the same indexes.
    if (!m.nativeCompaction)
      return m.story && (m.prefixBound || m.noteInputs?.length !== 0) ? { ...m, invalidated: true } : m
    if (
      stamp &&
      m.story &&
      m.from === 1 &&
      m.through > m.from &&
      m.through <= index &&
      m.nativeCompaction.stageBinding === stageNativeBinding(stamp, messages, m.from, m.through)
    )
      return m
    return { ...m, invalidated: true }
  })

/** New enclosing summaries supersede their children; disjoint summaries retain their bytes. */
export const activeRunSummaries = (messages: ReadonlyArray<AgentMessage>): ReadonlyArray<RunSummary> => {
  const active: Array<RunSummary> = []
  for (const m of messages)
    if (m.role === "rpCompaction" && !m.invalidated) {
      for (let i = active.length - 1; i >= 0; i--)
        if (active[i]!.from >= m.from && active[i]!.through <= m.through) active.splice(i, 1)
      active.push(m)
    }
  return active.toSorted((a, b) => a.from - b.from)
}

/** Latest active mid-run native compaction matching `scopeKey` (or any scope when omitted). */
export const activeNativeRunCompaction = (
  messages: ReadonlyArray<AgentMessage>,
  scopeKey?: string | null
): { readonly summary: RunSummary; readonly compaction: NativeRunCompaction } | null => {
  const summaries = activeRunSummaries(messages)
  for (let i = summaries.length - 1; i >= 0; i--) {
    const s = summaries[i]!
    if (!s.nativeCompaction) continue
    if (scopeKey !== undefined && scopeKey !== null && s.nativeCompaction.scopeKey !== scopeKey) continue
    return { summary: s, compaction: s.nativeCompaction }
  }
  return null
}

/** Validates that a mid-run native compaction's prior chat slots still match the active branch path. */
export const nativeRunCompactionMatchesPath = (
  coveredInputs: ReadonlyArray<NativeCompactionInputStamp> | undefined,
  visibleBeforeSlot: ReadonlyArray<NativeCompactionInputStamp>
): boolean => {
  if (!coveredInputs) return false
  if (coveredInputs.length !== visibleBeforeSlot.length) return false
  for (let i = 0; i < coveredInputs.length; i++) {
    const a = coveredInputs[i]!
    const b = visibleBeforeSlot[i]!
    if (a.slotId !== b.slotId || a.versionId !== b.versionId || a.amendCount !== b.amendCount) return false
  }
  return true
}

/**
 * Retains only the leading static system-prompt messages that become the API's `system` / leading
 * `developer` head, removing conversation/summary/pinned messages already folded into a native
 * mid-run compaction block.
 */
export const prefixWithoutHistory = (request: AssembledRequest): AssembledRequest => {
  const messages = request.messages ?? []
  const pinnedAt = request.pinnedStart ?? Infinity
  const summaryAt = request.summaryStart ?? Infinity
  const limit = Math.min(messages.length, pinnedAt, summaryAt)
  let first = 0
  while (
    first < limit &&
    messages[first]!.role === "system" &&
    !messages[first]!.images?.length &&
    (messages[first]!.kind === undefined || messages[first]!.kind === "prefix")
  ) {
    first++
  }
  const kept = messages.slice(0, first)
  const { summaryStart: _s, pinnedStart: _p, providerCompaction: _c, inlineCompaction: _i, ...rest } = request
  return {
    ...rest,
    messages: kept,
    breakpoints: (request.breakpoints ?? []).filter((b) => b.message < kept.length)
  }
}

/**
 * A result keeps its full first text block for read_run and the inspector. Only that block
 * is paged by the executor. Keep the accompanying images and image-limit notice in order.
 */
export const visibleToolResult = (result: ToolResultMessage): ToolResultMessage => {
  const page = (result.details as { readonly sentText?: unknown } | null)?.sentText
  if (typeof page !== "string") return result
  const rest = result.content[0]?.type === "text" ? result.content.slice(1) : result.content
  return { ...result, content: [{ type: "text", text: page }, ...rest] }
}

/** What stands for a summarized script that loaded tools: the summary covers the script itself. */
const SCRIPT_STUB = {
  code: "// This script is in the summary above.",
  result: "This script is in the summary above. The tools it loaded stay loaded."
} as const

/**
 * Retain real load points beside readable summaries, without replaying unrelated calls or binding
 * the shortened assistant turn to its original thinking record. A script's source and result can be
 * as large as what was summarized, so the host's stub replaces both, and only where it's needed:
 * for tools in `deferred` (all, when not given) that nothing in `shown` loads already. `shown`
 * gathers what the kept calls load; share one between a transcript's summaries.
 */
export const readableRunSummary = (
  messages: ReadonlyArray<AgentMessage>,
  summary: RunSummary,
  deferred?: ReadonlySet<string>,
  shown: Set<string> = new Set()
): Message[] => {
  const output = [runSummaryMessage(summary)]
  let turn: Extract<AgentMessage, { role: "assistant" }> | undefined
  for (const message of messages.slice(summary.from, summary.through)) {
    if (message.role === "assistant") turn = message
    if (!turn || message.role !== "toolResult" || loadedBy(message).length === 0) continue
    const content = turn.content.filter((part) => part.type === "toolCall" && part.id === message.toolCallId)
    if (content.length !== 1 || content[0]?.type !== "toolCall" || content[0].name !== message.toolName) continue
    const { api, model, provider, usage, timestamp } = turn
    const kept = { role: "assistant", api, model, provider, usage, timestamp, stopReason: "toolUse" } as const
    const names = loadedBy(message)
    if (scriptLoaded(message)) {
      const needed = names.filter((name) => (deferred?.has(name) ?? true) && !shown.has(name))
      if (needed.length === 0) continue
      const id = message.toolCallId
      output.push(
        { ...kept, content: [{ type: "toolCall", id, name: RUN_JS, arguments: { code: SCRIPT_STUB.code } }] },
        {
          role: "toolResult",
          toolCallId: id,
          toolName: RUN_JS,
          content: [{ type: "text", text: SCRIPT_STUB.result }],
          details: { scriptLoads: needed },
          // The script's own failure is the summary's to tell; this only says what it loaded.
          isError: false,
          timestamp: message.timestamp
        }
      )
    } else output.push({ ...kept, content }, visibleToolResult(message))
    for (const name of names) shown.add(name)
  }
  return output
}

export interface ProjectionOptions {
  readonly nativeScopeKey?: string | null
  readonly ignoreNativeCompaction?: boolean
  /**
   * The tools this request sends at load points; empty in JavaScript only. A summarized script
   * keeps a stub only for these. Every reader of one run gives the same set, so that its counts
   * and summaries match what it sends.
   */
  readonly deferred?: ReadonlySet<string>
}

/** Model projection only. Tools, Undo, replay and step editing read the full transcript. */
export const compactedTranscript = (
  messages: ReadonlyArray<AgentMessage>,
  options?: ProjectionOptions
): Array<AgentMessage> => {
  const shown = new Set<string>()
  const readable = (summary: RunSummary) => readableRunSummary(messages, summary, options?.deferred, shown)
  const summaries = activeRunSummaries(messages)
  const starts = new Map(summaries.map((s) => [s.from, s]))
  const output: Array<AgentMessage> = []
  for (let at = 0; at < messages.length; at++) {
    const summary = starts.get(at)
    if (summary) {
      if (summary.nativeCompaction) {
        if (options?.ignoreNativeCompaction) {
          // Invalidated mid-run compaction: replay original steps verbatim.
        } else if (options?.nativeScopeKey && summary.nativeCompaction.scopeKey === options.nativeScopeKey) {
          // Native compaction block is injected via `providerCompaction` at messages[0] / input[leadingSystem..]:
          // omit text summary wrapper and synthetic loaders so `coveredPrefixHash` stays intact.
          at = summary.through - 1
          continue
        } else if (summary.content.trim().length > 0) {
          // Readable cross-provider handoff (e.g. Anthropic compaction text on another model).
          output.push(...readable(summary))
          at = summary.through - 1
          continue
        }
        // Opaque foreign compaction (e.g. OpenAI encrypted on another provider): fall through to raw steps.
      } else {
        output.push(...readable(summary))
        at = summary.through - 1
        continue
      }
    }
    const message = messages[at]!
    if (message.role === "toolResult") output.push(visibleToolResult(message))
    else if (message.role !== "rpCompaction") output.push(message)
  }
  return output
}

/** Only complete assistant/tool groups can be replaced; dangling approvals stay verbatim. */
export const compactionBoundaries = (messages: ReadonlyArray<AgentMessage>, from: number): ReadonlyArray<number> => {
  const ends: Array<number> = []
  let start = from
  for (let at = from; at <= messages.length; at++) {
    if (at < messages.length && messages[at]!.role !== "assistant" && messages[at]!.role !== "rpUser") continue
    const group = messages.slice(start, at)
    const calls = group.flatMap((m) =>
      m.role === "assistant" ? m.content.flatMap((p) => (p.type === "toolCall" ? [p.id] : [])) : []
    )
    const results = new Set(group.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : [])))
    if (group.length && calls.every((id) => results.has(id))) ends.push(at)
    start = at
  }
  return ends
}
