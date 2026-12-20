// Provider-native compaction (Anthropic compact-2026-09-04 / compact_20260112 & OpenAI Responses
// /responses/compact / inline context_management), scope isolation, cross-provider handoff, and
// switch-back selection.
import { createHash } from "node:crypto"
import { isOpenRouterTarget } from "@dreamspan/shared/openrouterRouting.ts"
import type { ProviderCompactionFormat } from "@dreamspan/shared/thinkingPreservation.ts"
import {
  ANTHROPIC_COMPACT_BETA,
  anthropicBinding,
  encodeCoveredPrefixHash,
  headDigestOf,
  keyOf,
  thinkingRecord,
  type ThinkingBinding
} from "./thinkingBinding.ts"

/** Anthropic beta header for inline threshold compaction (`compact_20260112`). */
export const ANTHROPIC_INLINE_COMPACT_BETA = "compact-2026-01-12"
/** Minimum input-token trigger enforced by Anthropic's `compact_20260112` edit. */
export const ANTHROPIC_INLINE_MIN_THRESHOLD = 50_000
/** Minimum input-token trigger for OpenAI Responses inline `context_management` compaction. */
export const OPENAI_INLINE_MIN_THRESHOLD = 1_000

export type NativeCompactionStrategy =
  | {
      readonly mode: "on_demand"
      readonly format: ProviderCompactionFormat
    }
  | {
      readonly mode: "inline_threshold"
      readonly format: ProviderCompactionFormat
      readonly minThreshold: number
    }

const isClaudeModelKey = (key: string): boolean => {
  const lower = key.trim().toLowerCase()
  const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower
  return /(?:^|[./:_])claude-/.test(bare) || bare.startsWith("claude")
}

const isOpenAIResponsesModelKey = (key: string): boolean => {
  const lower = key.trim().toLowerCase()
  if (lower.startsWith("openai/") || lower.startsWith("~openai/")) return true
  if (lower.includes("/")) return false
  return /^(?:gpt-|o[134](?:$|[.-])|codex)/.test(lower)
}

export interface CompactionTarget {
  readonly kind: string
  readonly provider?: string | undefined
  readonly api: string
  readonly connectionId: string
  readonly connectionRevision?: number | null | undefined
  readonly key: string
  readonly route?: string | null | undefined
}

/**
 * Canonical non-secret routing stamp extracted from resolved model settings so pinned upstream
 * routes or routing changes isolate provider-native compaction scopes.
 */
export const compactionRouteOf = (
  settings?: {
    readonly routing?: unknown
    readonly unorouter?: unknown
    readonly inferhub?: unknown
    readonly naga?: unknown
  } | null
): string | null => {
  if (!settings) return null
  const parts: Record<string, unknown> = {}
  if (settings.routing !== undefined) parts.routing = settings.routing
  if (settings.unorouter !== undefined) parts.unorouter = settings.unorouter
  if (settings.inferhub !== undefined) parts.inferhub = settings.inferhub
  if (settings.naga !== undefined) parts.naga = settings.naga
  return Object.keys(parts).length > 0 ? JSON.stringify(parts) : null
}

/**
 * Native compaction strategy supported by this provider/wire/model:
 * - On-demand (`compact-2026-09-04` / `POST /v1/responses/compact`) on direct Anthropic, Bedrock,
 *   Vertex, UnoRouter/InferHub/Naga Anthropic Messages, and direct OpenAI/Bedrock Responses.
 * - Inline threshold (`compact_20260112` / OpenAI Responses `context_management`) on OpenRouter
 *   Anthropic Messages (Claude, >= 50K trigger) and OpenRouter Responses (OpenAI models).
 * - `null` otherwise (uses Dreamspan LCM).
 */
export const nativeCompactionStrategy = (target: {
  readonly kind: string
  readonly provider?: string | undefined
  readonly api: string
  readonly key?: string | undefined
}): NativeCompactionStrategy | null => {
  const openRouter = isOpenRouterTarget({ kind: target.kind, provider: target.provider })
  if (target.api === "anthropic-messages") {
    if (openRouter) {
      if (target.key !== undefined && !isClaudeModelKey(target.key)) return null
      return {
        mode: "inline_threshold",
        format: "anthropic_compaction",
        minThreshold: ANTHROPIC_INLINE_MIN_THRESHOLD
      }
    }
    if (
      target.kind === "anthropic" ||
      target.kind === "anthropic-bedrock" ||
      target.kind === "anthropic-vertex" ||
      target.kind === "unorouter" ||
      target.kind === "unorouter-anthropic" ||
      target.kind === "inferhub" ||
      target.kind === "inferhub-anthropic" ||
      target.kind === "naga" ||
      target.kind === "naga-anthropic"
    ) {
      return { mode: "on_demand", format: "anthropic_compaction" }
    }
  }
  if (target.api === "openai-responses") {
    if (target.kind === "openai-responses" || target.kind === "openai-responses-bedrock") {
      return { mode: "on_demand", format: "openai_encrypted" }
    }
    if (openRouter || target.kind === "openrouter-responses") {
      if (target.key !== undefined && !isOpenAIResponsesModelKey(target.key)) return null
      return {
        mode: "inline_threshold",
        format: "openai_encrypted",
        minThreshold: OPENAI_INLINE_MIN_THRESHOLD
      }
    }
  }
  return null
}

/**
 * Which on-demand native compaction protocol this provider/model supports, or null when on-demand
 * compaction is unavailable (inline-threshold routers use `nativeCompactionStrategy`).
 */
export const nativeCompactionFormat = (
  target: Pick<CompactionTarget, "kind" | "api"> & {
    readonly provider?: string | undefined
    readonly key?: string | undefined
  }
): ProviderCompactionFormat | null => {
  const strategy = nativeCompactionStrategy(target)
  return strategy?.mode === "on_demand" ? strategy.format : null
}

/**
 * Deterministic cryptographic scope key isolating provider-native compactions across distinct
 * serving orgs / connections / credential revisions / models / upstream routes.
 */
export const compactionScopeKey = (target: CompactionTarget): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        target.kind,
        target.provider ?? "",
        target.api,
        target.connectionId,
        target.connectionRevision ?? null,
        target.key,
        target.route ?? null
      ])
    )
    .digest("hex")
    .slice(0, 32)

/** Compute the compaction scope key directly from a resolved model descriptor (`ModelInput`). */
export const compactionScopeForModel = (model: {
  readonly kind: string
  readonly provider?: string | undefined
  readonly api: string
  readonly connectionId: string
  readonly connectionRevision?: number | null | undefined
  readonly key: string
  readonly settings?: {
    readonly routing?: unknown
    readonly unorouter?: unknown
    readonly inferhub?: unknown
    readonly naga?: unknown
  } | null | undefined
}): string =>
  compactionScopeKey({
    kind: model.kind,
    provider: model.provider,
    api: model.api,
    connectionId: model.connectionId,
    connectionRevision: model.connectionRevision ?? null,
    key: model.key,
    route: compactionRouteOf(model.settings)
  })

export interface AnthropicCompactionBlock {
  readonly type: "compaction"
  readonly content: string
  readonly encrypted_content?: string
  readonly signature?: string
  readonly [key: string]: unknown
}

export interface CompactionUsageCounts {
  readonly inputUncached: number | null
  readonly cacheRead: number | null
  readonly cacheWrite: number | null
  readonly cacheWriteLong: number | null
  readonly output: number | null
  readonly reasoning: number | null
}

export interface ParsedCompaction {
  readonly format: ProviderCompactionFormat
  readonly contentText: string | null
  readonly payloadJson: string
  readonly signature: string | null
  readonly tokenCount: number | null
  readonly inputTokens: number | null
  readonly counts: CompactionUsageCounts
  readonly rawUsage: Record<string, unknown> | null
}

const finiteNum = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null

/** Extract the signed `{ type: "compaction", content, encrypted_content, signature }` block from Anthropic Messages. */
export const parseAnthropicCompactionResponse = (body: unknown): ParsedCompaction | null => {
  if (!body || typeof body !== "object") return null
  const record = body as Record<string, unknown>
  // Reject incomplete or refused responses (e.g. `max_tokens`, `refusal`).
  if (
    record.stop_reason !== undefined &&
    record.stop_reason !== null &&
    record.stop_reason !== "compaction" &&
    record.stop_reason !== "end_turn"
  ) {
    return null
  }
  const content = Array.isArray(record.content) ? record.content : []
  const block = content.find(
    (entry): entry is AnthropicCompactionBlock =>
      Boolean(entry) && typeof entry === "object" && (entry as Record<string, unknown>).type === "compaction"
  )
  if (!block) return null
  const signature = typeof block.signature === "string" && block.signature.length > 0 ? block.signature : null
  const encrypted =
    typeof block.encrypted_content === "string" && block.encrypted_content.length > 0 ? block.encrypted_content : null
  // Anthropic on-demand compaction blocks must carry cryptographic provenance (signature or encrypted_content).
  if (!signature && !encrypted) return null
  const rawUsage =
    record.usage && typeof record.usage === "object" && !Array.isArray(record.usage)
      ? (record.usage as Record<string, unknown>)
      : null
  const usage = rawUsage ?? {}
  // Anthropic on-demand compaction reports billable counts in `usage.iterations` while top-level fields may be 0.
  const iterations = Array.isArray(usage.iterations)
    ? usage.iterations.filter(
        (it): it is Record<string, unknown> => Boolean(it) && typeof it === "object" && !Array.isArray(it)
      )
    : []
  let inputUncached: number | null = null
  let cacheRead: number | null = null
  let cacheWrite: number | null = null
  let outputTokens: number | null = null
  if (iterations.length > 0) {
    let sumIn = 0
    let sumRead = 0
    let sumWrite = 0
    let sumOut = 0
    let hasIn = false
    let hasRead = false
    let hasWrite = false
    let hasOut = false
    for (const it of iterations) {
      const i = finiteNum(it.input_tokens)
      if (i !== null) {
        sumIn += i
        hasIn = true
      }
      const r = finiteNum(it.cache_read_input_tokens)
      if (r !== null) {
        sumRead += r
        hasRead = true
      }
      const w = finiteNum(it.cache_creation_input_tokens)
      if (w !== null) {
        sumWrite += w
        hasWrite = true
      }
      const o = finiteNum(it.output_tokens)
      if (o !== null) {
        sumOut += o
        hasOut = true
      }
    }
    inputUncached = hasIn ? sumIn : null
    cacheRead = hasRead ? sumRead : null
    cacheWrite = hasWrite ? sumWrite : null
    outputTokens = hasOut ? sumOut : null
  } else {
    inputUncached = finiteNum(usage.input_tokens)
    cacheRead = finiteNum(usage.cache_read_input_tokens)
    cacheWrite = finiteNum(usage.cache_creation_input_tokens)
    outputTokens = finiteNum(usage.output_tokens)
  }
  const inputTokens =
    inputUncached !== null || cacheRead !== null || cacheWrite !== null
      ? (inputUncached ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
      : null
  const text = typeof block.content === "string" ? block.content : null
  const summaryTokens =
    outputTokens !== null && outputTokens > 0
      ? outputTokens
      : text
        ? Math.ceil(text.length / 4)
        : outputTokens
  return {
    format: "anthropic_compaction",
    contentText: text,
    payloadJson: JSON.stringify(block),
    signature,
    tokenCount: summaryTokens,
    inputTokens,
    counts: {
      inputUncached,
      cacheRead,
      cacheWrite,
      cacheWriteLong: null,
      output: outputTokens,
      reasoning: null
    },
    rawUsage
  }
}

/**
 * Extract the full ordered compacted window from OpenAI `POST /v1/responses/compact`.
 * OpenAI requires preserving the entire returned `output` array verbatim (both encrypted
 * compaction items and any retained user/tool/assistant items).
 */
export const parseOpenAICompactionResponse = (body: unknown): ParsedCompaction | null => {
  if (!body || typeof body !== "object") return null
  const record = body as Record<string, unknown>
  const output = Array.isArray(record.output) ? record.output : []
  const hasCompaction = output.some(
    (item) => Boolean(item) && typeof item === "object" && (item as Record<string, unknown>).type === "compaction"
  )
  if (!hasCompaction) return null
  const rawUsage =
    record.usage && typeof record.usage === "object" && !Array.isArray(record.usage)
      ? (record.usage as Record<string, unknown>)
      : null
  const usage = rawUsage ?? {}
  const totalInput = finiteNum(usage.input_tokens)
  const inputDetails =
    usage.input_tokens_details && typeof usage.input_tokens_details === "object"
      ? (usage.input_tokens_details as Record<string, unknown>)
      : null
  const cacheRead = finiteNum(inputDetails?.cached_tokens)
  const inputUncached =
    totalInput !== null ? Math.max(0, totalInput - (cacheRead ?? 0)) : null
  const outputTokens = finiteNum(usage.output_tokens)
  const outputDetails =
    usage.output_tokens_details && typeof usage.output_tokens_details === "object"
      ? (usage.output_tokens_details as Record<string, unknown>)
      : null
  const reasoning = finiteNum(outputDetails?.reasoning_tokens)
  return {
    format: "openai_encrypted",
    contentText: null,
    payloadJson: JSON.stringify(output),
    signature: null,
    tokenCount: outputTokens,
    inputTokens: totalInput,
    counts: {
      inputUncached,
      cacheRead,
      cacheWrite: null,
      cacheWriteLong: null,
      output: outputTokens,
      reasoning
    },
    rawUsage
  }
}

/** Compute the resumable head+step-chained prefix hash over an exact pre-compaction request. */
export const computeCoveredPrefixHash = (
  binding: ThinkingBinding,
  preCompPayload: Record<string, unknown>,
  written: { readonly connectionId: string; readonly modelId: string; readonly connectionStamp?: string },
  priorCompactionPrefixes?: ReadonlyMap<string, string>
): string => {
  const head = headDigestOf(binding, preCompPayload)
  const chain = thinkingRecord(binding, preCompPayload, written, undefined, priorCompactionPrefixes).chain!
  return encodeCoveredPrefixHash(head, chain)
}

/** Compute the resumable head+step-chained prefix hash over the exact pre-compaction Anthropic request. */
export const computeAnthropicCoveredPrefixHash = (
  preCompPayload: Record<string, unknown>,
  written: { readonly connectionId: string; readonly modelId: string; readonly connectionStamp?: string },
  priorCompactionPrefixes?: ReadonlyMap<string, string>
): string => computeCoveredPrefixHash(anthropicBinding, preCompPayload, written, priorCompactionPrefixes)

/**
 * Attaches provider-native inline threshold compaction parameters (`compact_20260112` on Anthropic
 * Messages, `context_management: [{ type: "compaction", compact_threshold }]` on OpenAI Responses).
 */
export const applyInlineThresholdCompaction = (
  payload: Record<string, unknown>,
  options: {
    readonly format: ProviderCompactionFormat
    readonly threshold: number
    readonly isOpenRouter?: boolean
  }
): Record<string, unknown> => {
  if (options.format === "anthropic_compaction") {
    const value = Math.max(ANTHROPIC_INLINE_MIN_THRESHOLD, Math.floor(options.threshold))
    const prevCm =
      payload.context_management && typeof payload.context_management === "object" && !Array.isArray(payload.context_management)
        ? (payload.context_management as Record<string, unknown>)
        : {}
    const existingEdits = Array.isArray(prevCm.edits)
      ? prevCm.edits.filter(
          (e) => !(e && typeof e === "object" && (e as Record<string, unknown>).type === "compact_20260112")
        )
      : []
    const edit = {
      type: "compact_20260112",
      trigger: { type: "input_tokens", value },
      pause_after_compaction: false
    }
    const existingBetas = Array.isArray(payload.betas)
      ? payload.betas.filter((b): b is string => typeof b === "string" && b !== ANTHROPIC_INLINE_COMPACT_BETA)
      : []
    return {
      ...payload,
      context_management: { ...prevCm, edits: [...existingEdits, edit] },
      ...(!options.isOpenRouter ? { betas: [...existingBetas, ANTHROPIC_INLINE_COMPACT_BETA] } : {})
    }
  }
  if (options.format === "openai_encrypted") {
    const compact_threshold = Math.max(OPENAI_INLINE_MIN_THRESHOLD, Math.floor(options.threshold))
    const existing = Array.isArray(payload.context_management)
      ? payload.context_management.filter(
          (e) => !(e && typeof e === "object" && (e as Record<string, unknown>).type === "compaction")
        )
      : []
    return {
      ...payload,
      context_management: [...existing, { type: "compaction", compact_threshold }]
    }
  }
  return payload
}

export interface CapturedInlineCompaction {
  readonly format: ProviderCompactionFormat
  readonly contentText: string | null
  readonly payloadJson: string
  readonly tokenCount: number | null
}

/**
 * Observes raw SSE events from Anthropic Messages (`compact_20260112`) or OpenAI Responses
 * (`context_management` compaction) to capture any inline compaction block returned mid-turn.
 */
export const createInlineCompactionCollector = (api: string) => {
  // Anthropic streaming accumulator keyed by content block index.
  const anthropicBlocks = new Map<
    number,
    {
      content: string
      hasContent: boolean
      encrypted_content?: string
      signature?: string
      tool_changes?: ReadonlyArray<unknown>
    }
  >()
  let openaiCompactionItem: Record<string, unknown> | null = null

  const observe = (raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return
    const ev = raw as Record<string, unknown>
    if (api === "anthropic-messages") {
      if (ev.type === "content_block_start" && typeof ev.index === "number") {
        const block = ev.content_block && typeof ev.content_block === "object" ? (ev.content_block as Record<string, unknown>) : null
        if (block?.type === "compaction") {
          anthropicBlocks.set(ev.index, {
            content: typeof block.content === "string" ? block.content : "",
            hasContent: typeof block.content === "string",
            ...(typeof block.encrypted_content === "string" ? { encrypted_content: block.encrypted_content } : {}),
            ...(typeof block.signature === "string" ? { signature: block.signature } : {}),
            ...(Array.isArray(block.tool_changes) ? { tool_changes: block.tool_changes } : {})
          })
        }
      } else if (ev.type === "content_block_delta" && typeof ev.index === "number") {
        const acc = anthropicBlocks.get(ev.index)
        const delta = ev.delta && typeof ev.delta === "object" ? (ev.delta as Record<string, unknown>) : null
        if (acc && delta) {
          if (delta.type === "compaction_delta") {
            if (typeof delta.content === "string") {
              acc.content += delta.content
              acc.hasContent = true
            }
            if (typeof delta.encrypted_content === "string") {
              acc.encrypted_content = (acc.encrypted_content ?? "") + delta.encrypted_content
            }
          } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
            acc.signature = (acc.signature ?? "") + delta.signature
          }
        }
      }
      return
    }
    if (api === "openai-responses") {
      if (ev.type === "response.output_item.done") {
        const item = ev.item && typeof ev.item === "object" ? (ev.item as Record<string, unknown>) : null
        if (item?.type === "compaction" && typeof item.encrypted_content === "string" && item.encrypted_content.length > 0) {
          openaiCompactionItem = item
        }
      } else if (ev.type === "response.completed") {
        const response = ev.response && typeof ev.response === "object" ? (ev.response as Record<string, unknown>) : null
        const output = Array.isArray(response?.output) ? response.output : []
        for (const entry of output) {
          const item = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null
          if (item?.type === "compaction" && typeof item.encrypted_content === "string" && item.encrypted_content.length > 0) {
            openaiCompactionItem = item
          }
        }
      }
    }
  }

  const finish = (): CapturedInlineCompaction | null => {
    if (api === "anthropic-messages") {
      const blocks = [...anthropicBlocks.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, b]) => b)
      // Prefer the last valid compaction block (in case multiple occurred); null content means failed compaction.
      const chosen = [...blocks]
        .reverse()
        .find((b) => (b.hasContent && b.content.trim().length > 0) || (b.encrypted_content && b.encrypted_content.length > 0))
      if (!chosen) return null
      const block: AnthropicCompactionBlock = {
        type: "compaction",
        content: chosen.content,
        ...(chosen.encrypted_content ? { encrypted_content: chosen.encrypted_content } : {}),
        ...(chosen.signature ? { signature: chosen.signature } : {}),
        ...(chosen.tool_changes ? { tool_changes: chosen.tool_changes } : {})
      }
      return {
        format: "anthropic_compaction",
        contentText: chosen.content.trim().length > 0 ? chosen.content : null,
        payloadJson: JSON.stringify(block),
        tokenCount: chosen.content.length > 0 ? Math.ceil(chosen.content.length / 4) : null
      }
    }
    if (api === "openai-responses" && openaiCompactionItem) {
      return {
        format: "openai_encrypted",
        contentText: null,
        payloadJson: JSON.stringify([openaiCompactionItem]),
        tokenCount: null
      }
    }
    return null
  }

  return { observe, finish }
}

const compactionPrefixKey = (block: AnthropicCompactionBlock): string | null => {
  if (typeof block.signature === "string" && block.signature.length > 0) return keyOf(block.signature)
  if (typeof block.encrypted_content === "string" && block.encrypted_content.length > 0)
    return keyOf(block.encrypted_content)
  if (typeof block.content === "string" && block.content.length > 0) return keyOf(block.content)
  return null
}

export interface ActiveProviderCompaction {
  readonly id: string
  readonly scopeKey: string
  readonly providerKind: string
  readonly format: ProviderCompactionFormat
  readonly firstSlotId: string
  readonly lastSlotId: string
  readonly slotCount: number
  readonly contentText: string | null
  readonly payloadJson: string
  readonly coveredPrefixHash: string | null
  readonly tokenCount: number | null
  readonly triggerKind?: "on_demand" | "inline" | undefined
  /** True when handing off an Anthropic compaction's readable text to a different provider/scope. */
  readonly degraded: boolean
}

export interface CompactionCandidate {
  readonly id: string
  readonly scopeKey: string
  readonly providerKind: string
  readonly format: ProviderCompactionFormat
  readonly firstSlotId: string
  readonly lastSlotId: string
  readonly slotCount: number
  readonly contentText: string | null
  readonly payloadJson: string
  readonly coveredPrefixHash: string | null
  readonly tokenCount: number | null
  readonly triggerKind?: "on_demand" | "inline" | undefined
  readonly createdAt: number
}

const toActive = (c: CompactionCandidate, degraded: boolean): ActiveProviderCompaction => ({
  id: c.id,
  scopeKey: c.scopeKey,
  providerKind: c.providerKind,
  format: c.format,
  firstSlotId: c.firstSlotId,
  lastSlotId: c.lastSlotId,
  slotCount: c.slotCount,
  contentText: c.contentText,
  payloadJson: c.payloadJson,
  coveredPrefixHash: c.coveredPrefixHash,
  tokenCount: c.tokenCount,
  ...(c.triggerKind !== undefined ? { triggerKind: c.triggerKind } : {}),
  degraded
})

const isReadableHandoff = (c: CompactionCandidate): boolean =>
  c.format === "anthropic_compaction" && typeof c.contentText === "string" && c.contentText.trim().length > 0

const startsAtRoot = (
  c: CompactionCandidate,
  slotDepthById: ReadonlyMap<string, number>,
  firstVisibleDepth = 0
): boolean => {
  const firstDepth = slotDepthById.get(c.firstSlotId)
  return firstDepth !== undefined && firstDepth <= firstVisibleDepth
}

/**
 * Selects which active root-covering provider compaction (if any) applies to the current
 * model/scope along the active branch path, implementing cross-provider handoff & switch-back:
 * 1. Exact same `scopeKey` (including switch-back!): prefer the deepest valid root compaction
 *    for this scope, UNLESS an LCM summary covers far past it (> `maxSwitchBackGapSlots`).
 * 2. Cross-provider handoff from Anthropic (`contentText !== null`): degrade its readable text
 *    immediately as an unsigned summary (zero extra LLM call) when it advances past `lcmCursorDepth`.
 * 3. Cross-provider handoff from opaque OpenAI (`contentText === null`): return null so caller
 *    replays raw history if it fits (or falls back to destination compaction / LCM).
 */
export const selectActiveCompaction = (
  compactions: ReadonlyArray<CompactionCandidate>,
  currentScopeKey: string,
  slotDepthById: ReadonlyMap<string, number>,
  lcmCursorDepth: number,
  maxSwitchBackGapSlots = 40,
  firstVisibleDepth = 0
): ActiveProviderCompaction | null => {
  const rootComps = compactions.filter((c) => startsAtRoot(c, slotDepthById, firstVisibleDepth))
  if (rootComps.length === 0) return null
  const depthOf = (c: CompactionCandidate) => slotDepthById.get(c.lastSlotId) ?? -1
  // 1. Same-scope (native resume or switch-back)
  const sameScope = rootComps
    .filter((c) => c.scopeKey === currentScopeKey)
    .sort((a, b) => depthOf(b) - depthOf(a) || b.createdAt - a.createdAt)
  const native = sameScope[0]
  if (native) {
    const nativeDepth = depthOf(native)
    if (lcmCursorDepth <= nativeDepth + maxSwitchBackGapSlots) {
      return toActive(native, false)
    }
  }
  // 2. Cross-provider handoff: Anthropic readable compaction degrades immediately to unsigned summary
  //    when it covers beyond any existing LCM cursor.
  const readable = rootComps
    .filter(isReadableHandoff)
    .sort((a, b) => depthOf(b) - depthOf(a) || b.createdAt - a.createdAt)[0]
  if (readable && depthOf(readable) > lcmCursorDepth) {
    return toActive(readable, true)
  }
  // 3. Opaque foreign compaction (OpenAI encrypted on another provider): skip so raw/LCM runs.
  return null
}

/**
 * Selects the exact root-covering predecessor compaction ending at `targetLastDepth` (0-based)
 * when an LCM layer starts after that compaction (`layer.summaries[0].from > 1`), ensuring
 * earlier compacted turns `[1..targetLastDepth+1]` are never dropped.
 */
export const selectPredecessorCompaction = (
  compactions: ReadonlyArray<CompactionCandidate>,
  currentScopeKey: string,
  slotDepthById: ReadonlyMap<string, number>,
  targetLastDepth: number,
  firstVisibleDepth = 0
): ActiveProviderCompaction | null => {
  const matching = compactions.filter(
    (c) => startsAtRoot(c, slotDepthById, firstVisibleDepth) && slotDepthById.get(c.lastSlotId) === targetLastDepth
  )
  if (matching.length === 0) return null
  const sameScope = matching
    .filter((c) => c.scopeKey === currentScopeKey)
    .sort((a, b) => b.createdAt - a.createdAt)[0]
  if (sameScope) return toActive(sameScope, false)
  const readable = matching.filter(isReadableHandoff).sort((a, b) => b.createdAt - a.createdAt)[0]
  if (readable) return toActive(readable, true)
  return null
}

/**
 * Injects a native (non-degraded) provider compaction block into the outbound wire payload
 * immediately before `bindThinking`, returning the updated payload plus any `compactionPrefixes`
 * entry needed so `bindThinking` validates kept post-compaction thinking blocks.
 *
 * Anthropic contract (`compact-2026-09-04`): the compaction block MUST be the first content block
 * of `messages[0]` (`{ role: "assistant", content: [block] }`); consecutive assistant messages are
 * explicitly allowed after it, and any preceding user message produces HTTP 400
 * `compaction_block_misplaced`.
 */
export const injectNativeCompaction = (
  api: string,
  payload: Record<string, unknown>,
  compaction: Pick<ActiveProviderCompaction, "format" | "payloadJson" | "coveredPrefixHash" | "degraded"> & {
    readonly scopeKey?: string
    readonly triggerKind?: "on_demand" | "inline" | undefined
  },
  expectedScopeKey?: string,
  options?: { readonly isOpenRouter?: boolean }
): {
  readonly payload: Record<string, unknown>
  readonly compactionPrefixes?: ReadonlyMap<string, string>
} => {
  if (compaction.degraded) return { payload }
  if (expectedScopeKey !== undefined && compaction.scopeKey !== undefined && compaction.scopeKey !== expectedScopeKey) {
    return { payload }
  }
  if (api === "anthropic-messages" && compaction.format === "anthropic_compaction") {
    const block = JSON.parse(compaction.payloadJson) as AnthropicCompactionBlock
    const existing = Array.isArray(payload.messages) ? payload.messages : []
    const isInline = compaction.triggerKind === "inline" || typeof block.signature !== "string"
    const betaNeeded = isInline ? ANTHROPIC_INLINE_COMPACT_BETA : ANTHROPIC_COMPACT_BETA
    const betas = Array.isArray(payload.betas)
      ? payload.betas.filter((b) => b !== ANTHROPIC_COMPACT_BETA && b !== ANTHROPIC_INLINE_COMPACT_BETA)
      : []
    const key = compactionPrefixKey(block)
    const prefixes =
      key !== null && compaction.coveredPrefixHash
        ? new Map([[key, compaction.coveredPrefixHash]])
        : undefined
    // For inline `compact_20260112`, the compaction block was emitted at the beginning of the
    // assistant turn immediately following the compacted range — merge it into `existing[0]` when
    // `existing[0]` is that assistant turn so there are never consecutive assistant messages.
    let nextMessages: ReadonlyArray<unknown>
    const firstExisting =
      existing[0] && typeof existing[0] === "object" && !Array.isArray(existing[0])
        ? (existing[0] as Record<string, unknown>)
        : null
    if (isInline && firstExisting?.role === "assistant") {
      const prevContent = Array.isArray(firstExisting.content)
        ? firstExisting.content
        : typeof firstExisting.content === "string" && firstExisting.content.length > 0
          ? [{ type: "text", text: firstExisting.content }]
          : []
      nextMessages = [{ ...firstExisting, content: [block, ...prevContent] }, ...existing.slice(1)]
    } else {
      nextMessages = [{ role: "assistant", content: [block] }, ...existing]
    }
    return {
      payload: {
        ...payload,
        ...(!options?.isOpenRouter ? { betas: [...betas, betaNeeded] } : {}),
        messages: nextMessages
      },
      ...(prefixes ? { compactionPrefixes: prefixes } : {})
    }
  }
  if (api === "openai-responses" && compaction.format === "openai_encrypted") {
    const items = JSON.parse(compaction.payloadJson) as ReadonlyArray<unknown>
    const existing = Array.isArray(payload.input) ? payload.input : []
    const isSystemLike = (entry: unknown) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
      const role = (entry as Record<string, unknown>).role
      return role === "developer" || role === "system"
    }
    // Keep any leading static `developer`/`system` item at `input[0]` unless `items` already carries one.
    let leadingCount = 0
    if (!items.some(isSystemLike)) {
      while (leadingCount < existing.length && isSystemLike(existing[leadingCount])) leadingCount++
    }
    const prefixes = new Map<string, string>()
    if (compaction.coveredPrefixHash) {
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue
        const rec = item as Record<string, unknown>
        if (rec.type === "compaction" && typeof rec.encrypted_content === "string" && rec.encrypted_content.length > 0) {
          prefixes.set(keyOf(rec.encrypted_content), compaction.coveredPrefixHash)
        }
      }
    }
    return {
      payload: {
        ...payload,
        input: [...existing.slice(0, leadingCount), ...items, ...existing.slice(leadingCount)]
      },
      ...(prefixes.size > 0 ? { compactionPrefixes: prefixes } : {})
    }
  }
  return { payload }
}
