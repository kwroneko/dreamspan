// Provider-native compaction (Anthropic compact-2026-09-04 & OpenAI POST /v1/responses/compact),
// scope isolation, cross-provider handoff, and switch-back selection (spec/THINKING-PRESERVATION.md §5).
import { createHash } from "node:crypto"
import type { ProviderCompactionFormat } from "@dreamspan/shared/thinkingPreservation.ts"
import {
  ANTHROPIC_COMPACT_BETA,
  anthropicBinding,
  encodeCoveredPrefixHash,
  headDigestOf,
  keyOf,
  thinkingRecord
} from "./thinkingBinding.ts"

export interface CompactionTarget {
  readonly kind: string
  readonly provider?: string | undefined
  readonly api: string
  readonly connectionId: string
  readonly key: string
  readonly route?: string | null | undefined
}

/**
 * Which native compaction protocol this provider/model supports, or null when LCM should be used.
 * Live-verified:
 * - Anthropic Messages (`anthropic`, `anthropic-bedrock`, `anthropic-vertex`) -> `compact-2026-09-04`
 * - OpenAI Responses direct (`openai-responses`, `openai-responses-bedrock`) -> `POST /v1/responses/compact`
 *   (OpenRouter returns 404 on `/responses/compact`, so OpenRouter falls back to LCM.)
 */
export const nativeCompactionFormat = (target: Pick<CompactionTarget, "kind" | "api">): ProviderCompactionFormat | null => {
  if (
    target.api === "anthropic-messages" &&
    (target.kind === "anthropic" ||
      target.kind === "anthropic-bedrock" ||
      target.kind === "anthropic-vertex" ||
      target.kind === "unorouter-anthropic" ||
      target.kind === "inferhub-anthropic" ||
      target.kind === "naga-anthropic")
  )
    return "anthropic_compaction"
  if (
    target.api === "openai-responses" &&
    (target.kind === "openai-responses" || target.kind === "openai-responses-bedrock")
  )
    return "openai_encrypted"
  return null
}

/**
 * Deterministic cryptographic scope key isolating provider-native compactions across distinct
 * serving orgs / connections / upstream routes (Direct Anthropic ≠ Bedrock ≠ Vertex ≠ OpenAI).
 */
export const compactionScopeKey = (target: CompactionTarget): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        target.kind,
        target.provider ?? "",
        target.api,
        target.connectionId,
        target.route ?? null
      ])
    )
    .digest("hex")
    .slice(0, 32)

export interface AnthropicCompactionBlock {
  readonly type: "compaction"
  readonly content: string
  readonly encrypted_content?: string
  readonly signature?: string
  readonly [key: string]: unknown
}

export interface ParsedCompaction {
  readonly format: ProviderCompactionFormat
  readonly contentText: string | null
  readonly payloadJson: string
  readonly signature: string | null
  readonly tokenCount: number | null
  readonly inputTokens: number | null
}

/** Extract the signed `{ type: "compaction", content, encrypted_content, signature }` block from Anthropic Messages. */
export const parseAnthropicCompactionResponse = (body: unknown): ParsedCompaction | null => {
  if (!body || typeof body !== "object") return null
  const record = body as Record<string, unknown>
  const content = Array.isArray(record.content) ? record.content : []
  const block = content.find(
    (entry): entry is AnthropicCompactionBlock =>
      Boolean(entry) && typeof entry === "object" && (entry as Record<string, unknown>).type === "compaction"
  )
  if (!block) return null
  const usage = (record.usage && typeof record.usage === "object" ? record.usage : {}) as Record<string, unknown>
  const inputTokens =
    typeof usage.input_tokens === "number"
      ? usage.input_tokens +
        (typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0) +
        (typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0)
      : null
  const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : null
  const text = typeof block.content === "string" ? block.content : null
  const signature = typeof block.signature === "string" && block.signature.length > 0 ? block.signature : null
  return {
    format: "anthropic_compaction",
    contentText: text,
    payloadJson: JSON.stringify(block),
    signature,
    tokenCount: outputTokens ?? (text ? Math.ceil(text.length / 4) : null),
    inputTokens
  }
}

/** Extract the opaque compaction output items from OpenAI `POST /v1/responses/compact`. */
export const parseOpenAICompactionResponse = (body: unknown): ParsedCompaction | null => {
  if (!body || typeof body !== "object") return null
  const record = body as Record<string, unknown>
  const output = Array.isArray(record.output) ? record.output : []
  const compacted = output.filter(
    (item) => Boolean(item) && typeof item === "object" && (item as Record<string, unknown>).type === "compaction"
  )
  if (compacted.length === 0) return null
  const usage = (record.usage && typeof record.usage === "object" ? record.usage : {}) as Record<string, unknown>
  const inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : null
  const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : null
  return {
    format: "openai_encrypted",
    contentText: null,
    payloadJson: JSON.stringify(compacted),
    signature: null,
    tokenCount: outputTokens,
    inputTokens
  }
}

/** Compute the resumable head+step-chained prefix hash over the exact pre-compaction Anthropic request. */
export const computeAnthropicCoveredPrefixHash = (
  preCompPayload: Record<string, unknown>,
  written: { readonly connectionId: string; readonly modelId: string; readonly connectionStamp?: string },
  priorCompactionPrefixes?: ReadonlyMap<string, string>
): string => {
  const head = headDigestOf(anthropicBinding, preCompPayload)
  const chain = thinkingRecord(anthropicBinding, preCompPayload, written, undefined, priorCompactionPrefixes).chain!
  return encodeCoveredPrefixHash(head, chain)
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
  readonly createdAt: number
}

/**
 * Selects which active provider compaction (if any) applies to the current model/scope along
 * the active branch path, implementing the cross-provider handoff & switch-back rules:
 * 1. Exact same `scopeKey` (including switch-back!): prefer the latest valid compaction for this
 *    scope, UNLESS an LCM summary covers far past it (> `lcmDepthAdvantage` newer turns beyond
 *    the native compaction, indicating multi-window foreign progress).
 * 2. Cross-provider handoff from Anthropic (`contentText !== null`): degrade its readable text
 *    immediately as an unsigned summary (zero extra LLM call).
 * 3. Cross-provider handoff from opaque OpenAI (`contentText === null`): return null so caller
 *    replays raw history if it fits (or falls back to destination compaction / LCM).
 */
export const selectActiveCompaction = (
  compactions: ReadonlyArray<CompactionCandidate>,
  currentScopeKey: string,
  slotDepthById: ReadonlyMap<string, number>,
  lcmCursorDepth: number,
  maxSwitchBackGapSlots = 40
): ActiveProviderCompaction | null => {
  if (compactions.length === 0) return null
  const depthOf = (c: CompactionCandidate) => slotDepthById.get(c.lastSlotId) ?? -1
  // 1. Same-scope (native resume or switch-back)
  const sameScope = compactions
    .filter((c) => c.scopeKey === currentScopeKey)
    .sort((a, b) => depthOf(b) - depthOf(a) || b.createdAt - a.createdAt)
  const native = sameScope[0]
  if (native) {
    const nativeDepth = depthOf(native)
    // Adopt newer LCM instead if foreign-model LCM progressed multi-window past this native checkpoint.
    if (lcmCursorDepth <= nativeDepth + maxSwitchBackGapSlots) {
      return {
        id: native.id,
        scopeKey: native.scopeKey,
        providerKind: native.providerKind,
        format: native.format,
        firstSlotId: native.firstSlotId,
        lastSlotId: native.lastSlotId,
        slotCount: native.slotCount,
        contentText: native.contentText,
        payloadJson: native.payloadJson,
        coveredPrefixHash: native.coveredPrefixHash,
        tokenCount: native.tokenCount,
        degraded: false
      }
    }
  }
  // 2. Cross-provider handoff: Anthropic readable compaction degrades immediately to unsigned summary
  //    (only if it reaches at least as far as any existing LCM cursor).
  const readable = compactions
    .filter((c) => c.format === "anthropic_compaction" && c.contentText && c.contentText.trim().length > 0)
    .sort((a, b) => depthOf(b) - depthOf(a) || b.createdAt - a.createdAt)[0]
  if (readable && depthOf(readable) > lcmCursorDepth) {
    return {
      id: readable.id,
      scopeKey: readable.scopeKey,
      providerKind: readable.providerKind,
      format: readable.format,
      firstSlotId: readable.firstSlotId,
      lastSlotId: readable.lastSlotId,
      slotCount: readable.slotCount,
      contentText: readable.contentText,
      payloadJson: readable.payloadJson,
      coveredPrefixHash: readable.coveredPrefixHash,
      tokenCount: readable.tokenCount,
      degraded: true
    }
  }
  // 3. Opaque foreign compaction (OpenAI encrypted on another provider): skip so raw/LCM runs.
  return null
}

/**
 * Injects a native (non-degraded) provider compaction block into the outbound wire payload
 * immediately before `bindThinking`, returning the updated payload plus any `compactionPrefixes`
 * entry needed so `bindThinking` validates kept post-compaction thinking blocks.
 */
export const injectNativeCompaction = (
  api: string,
  payload: Record<string, unknown>,
  compaction: Pick<ActiveProviderCompaction, "format" | "payloadJson" | "coveredPrefixHash" | "degraded">
): {
  readonly payload: Record<string, unknown>
  readonly compactionPrefixes?: ReadonlyMap<string, string>
} => {
  if (compaction.degraded) return { payload }
  if (api === "anthropic-messages" && compaction.format === "anthropic_compaction") {
    const block = JSON.parse(compaction.payloadJson) as AnthropicCompactionBlock
    const existing = Array.isArray(payload.messages) ? payload.messages : []
    const betas = Array.isArray(payload.betas)
      ? payload.betas.filter((b) => b !== ANTHROPIC_COMPACT_BETA)
      : []
    const prefixes =
      typeof block.signature === "string" && compaction.coveredPrefixHash
        ? new Map([[keyOf(block.signature), compaction.coveredPrefixHash]])
        : undefined
    const firstRole =
      existing.length > 0 && existing[0] !== null && typeof existing[0] === "object"
        ? (existing[0] as { readonly role?: unknown }).role
        : undefined
    const compactionTurn: Array<unknown> = [
      { role: "user", content: [{ type: "text", text: "[Prior conversation compacted]" }] },
      { role: "assistant", content: [block] },
      ...(firstRole === "assistant"
        ? [{ role: "user", content: [{ type: "text", text: "Continue." }] }]
        : [])
    ]
    return {
      payload: {
        ...payload,
        betas: [...betas, ANTHROPIC_COMPACT_BETA],
        messages: [...compactionTurn, ...existing]
      },
      ...(prefixes ? { compactionPrefixes: prefixes } : {})
    }
  }
  if (api === "openai-responses" && compaction.format === "openai_encrypted") {
    const items = JSON.parse(compaction.payloadJson) as ReadonlyArray<unknown>
    const existing = Array.isArray(payload.input) ? payload.input : []
    return {
      payload: {
        ...payload,
        input: [...items, ...existing]
      }
    }
  }
  return { payload }
}
