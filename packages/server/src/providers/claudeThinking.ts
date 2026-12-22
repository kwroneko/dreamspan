// How each Claude model family takes thinking on the Anthropic Messages wire (direct, Bedrock,
// Vertex), for models pi-ai's catalog doesn't list: the catalog's own entries already say it, and
// a model's saved settings or the catalog win over these. From Anthropic's model documentation
// (2026-11): Opus 4.7 and later, Sonnet 5 and later, Haiku 5 and later, and every Fable and
// Mythos model take adaptive thinking only. `thinking: {type: "enabled", budget_tokens}` is
// refused there ("`thinking.type.enabled` is not supported for this model. Use
// `thinking.type.adaptive` and `output_config.effort`"), and so are sampling parameters; several
// refuse `{type: "disabled"}` too, newer 5.x models think by default when it is left out. Opus 4.x defaults off. Opus 4.6 and Sonnet 4.6 take both forms, adaptive recommended (budgets deprecated).
// Earlier models (Haiku 4.5, Sonnet and Opus 4.5 and before) take budgets only: nothing here.
//
// The chat's reasoning effort setting (ThinkingLevel) becomes `output_config.effort` through
// `thinkingLevelMap` (pi-ai's adaptive path): minimal → low, low, medium, high, xhigh where the
// family has it (else high), max. None sends disabled where accepted, and omits the field
// on always-on families. Catalog compatibility fields retain precedence.

import type { ReasoningEffort } from "@dreamspan/shared/modelSettings.ts"

type Family = "opus" | "sonnet" | "haiku" | "fable" | "mythos"
const legacyClaude = /claude-(?:[123](?:[-.]|$)|instant)/i

/** The family and version a model id names: `claude-opus-4-8`, `us.anthropic.claude-sonnet-5-5-v1:0`, `claude-fable-5-2@2026…`. */
const claudeVersion = (key: string) => {
  const match = /claude-(opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?:[-.](\d{1,2})(?!\d))?/i.exec(key)
  if (!match) return null
  return { family: match[1]!.toLowerCase() as Family, major: Number(match[2]), minor: Number(match[3] ?? 0) }
}

const atLeast = (v: { major: number; minor: number }, major: number, minor: number) =>
  v.major > major || (v.major === major && v.minor >= minor)

/** Adaptive only (budgets refused), adaptive preferred (both taken), or not known to take it. */
export const claudeThinkingForm = (key: string): "adaptive-only" | "adaptive" | null => {
  const v = claudeVersion(key)
  if (!v) {
    if (/claude-mythos-preview/i.test(key)) return "adaptive"
    // Known legacy naming; a new Claude family defaults to the newest request form.
    if (legacyClaude.test(key)) return null
    return /claude-/i.test(key) ? "adaptive-only" : null
  }
  if (v.family === "fable" || v.family === "mythos") return "adaptive-only"
  if (atLeast(v, 4, 7)) return "adaptive-only"
  if ((v.family === "opus" || v.family === "sonnet") && v.major === 4 && v.minor === 6) return "adaptive"
  return v.major <= 4 && v.minor <= 5 ? null : "adaptive-only"
}

/** Anthropic beta header enabling `thinking_delta.estimated_tokens` progress updates while streaming. */
export const THINKING_TOKEN_COUNT_BETA = "thinking-token-count-2026-05-13"

/** Whether a 400 error before output looks like an endpoint refusing `thinking-token-count-2026-05-13`. */
export const isThinkingTokenCountBetaRejection = (error: {
  readonly status: number | null
  readonly message: string
  readonly afterTokens?: boolean
}): boolean =>
  error.status === 400 &&
  !error.afterTokens &&
  (error.message.includes(THINKING_TOKEN_COUNT_BETA) ||
    /\b(?:invalid beta flag|anthropic[-_]beta|unexpected value[^.\n]*beta|unsupported[^.\n]*beta)\b/i.test(
      error.message
    ))

/** Whether a Claude model accepts `thinking: { type: "disabled" }`. */
const claudeCanDisableThinking = (key: string): boolean => {
  const v = claudeVersion(key)
  return Boolean(
    v &&
    ((v.family === "opus" && v.major === 4) ||
      (v.family === "sonnet" && v.major === 5 && v.minor === 0) ||
      (v.family === "sonnet" && v.major === 4))
  )
}

const resolvedClaudeKey = (key: string, catalogKey?: string): string =>
  claudeVersion(key) !== null || /claude-/i.test(key) ? key : (catalogKey ?? key)

/** Whether adaptive thinking is always on for this Claude model (`disabled` is refused). */
export const claudeAlwaysOnThinking = (key: string, catalogKey?: string): boolean => {
  const effective = resolvedClaudeKey(key, catalogKey)
  return claudeThinkingForm(effective) === "adaptive-only" && !claudeCanDisableThinking(effective)
}

/**
 * Default adaptive effort when `output_config.effort` is omitted (Anthropic effort docs):
 * `medium` on Opus ≥ 5.5, Haiku ≥ 5.5, and Sonnet ≥ 5.6; `high` on earlier adaptive models
 * and Fable/Mythos 5.x.
 */
export const claudeDefaultEffort = (key: string, catalogKey?: string): "medium" | "high" => {
  const v = claudeVersion(resolvedClaudeKey(key, catalogKey))
  if (!v) return "high"
  if (v.family === "opus" || v.family === "haiku") return atLeast(v, 5, 5) ? "medium" : "high"
  if (v.family === "sonnet") return atLeast(v, 5, 6) ? "medium" : "high"
  return "high"
}

/** Whether Anthropic emits `estimated_tokens` even with `display: "summarized"` (Claude 5.6+). */
const claudeStreamsTokenCountOnSummarized = (key: string, catalogKey?: string): boolean => {
  const v = claudeVersion(resolvedClaudeKey(key, catalogKey))
  return v !== null && atLeast(v, 5, 6)
}

/**
 * Maps a Dreamspan `ReasoningEffort` to Anthropic's `output_config.effort` value using the same
 * precedence as pi-ai's `mapThinkingLevelToEffort`: an explicit string entry in `thinkingLevelMap`
 * wins; otherwise `minimal`/`low` -> `"low"`, `medium` -> `"medium"`, and `high` (or unmapped
 * `xhigh`/`max`) -> `"high"`.
 */
export const mapClaudeThinkingLevelToEffort = (
  level: ReasoningEffort,
  thinkingLevelMap?: Readonly<Record<string, string | null>> | null
): string => {
  const mapped = thinkingLevelMap?.[level]
  if (typeof mapped === "string") return mapped
  switch (level) {
    case "minimal":
    case "low":
      return "low"
    case "medium":
      return "medium"
    case "high":
      return "high"
    default:
      return "high"
  }
}

const COMPACTION_SUMMARY_ROOM = 8_192
const COMPACTION_MIN_TOKENS = 16_384
const COMPACTION_HIGH_EFFORT_MIN_TOKENS = 64_000

const EFFORT_THINKING_ALLOWANCE: Readonly<Record<string, number>> = {
  low: 2_048,
  medium: 8_192,
  high: 16_384,
  xhigh: 32_768,
  max: 65_536
}

/**
 * Computes `max_tokens` for an Anthropic native compaction request (`compact-2026-09-04`).
 * Thinking counts against `max_tokens`, and a compaction that hits `max_tokens` returns no
 * summary. Reserves at least 16,384 tokens (or summary room + effort thinking allowance), and at
 * least 64,000 tokens at `xhigh`/`max` effort per Anthropic's guidance, clamped to `maxOutput`.
 */
export const claudeCompactionMaxTokens = (options: {
  readonly key: string
  readonly catalogKey?: string | undefined
  readonly maxOutput: number
  readonly effort?: string | undefined
  readonly explicitMaxTokens?: number | undefined
}): number => {
  if (options.explicitMaxTokens !== undefined && options.explicitMaxTokens > 0) {
    return Math.min(options.maxOutput, options.explicitMaxTokens)
  }
  const activeEffort =
    options.effort ??
    (claudeAlwaysOnThinking(options.key, options.catalogKey)
      ? claudeDefaultEffort(options.key, options.catalogKey)
      : undefined)
  const thinkingRoom = activeEffort !== undefined ? (EFFORT_THINKING_ALLOWANCE[activeEffort] ?? 16_384) : 0
  const floor =
    activeEffort === "xhigh" || activeEffort === "max" ? COMPACTION_HIGH_EFFORT_MIN_TOKENS : COMPACTION_MIN_TOKENS
  return Math.min(options.maxOutput, Math.max(floor, COMPACTION_SUMMARY_ROOM + thinkingRoom))
}

/**
 * The pi-ai model fields for a Claude model on `anthropic-messages`, or null for another API or
 * a model this doesn't know: `compat` to merge under the model's own, and the effort mapping
 * when the model has none.
 */
export const claudeThinkingDefaults = (
  api: string,
  key: string
): {
  readonly compat: Readonly<Record<string, unknown>>
  readonly thinkingLevelMap: Readonly<Record<string, string | null>>
} | null => {
  if (api !== "anthropic-messages") return null
  const form = claudeThinkingForm(key)
  if (!form) return null
  // xhigh came with Opus 4.7; the 4.6 models stop at high, then max.
  const xhigh = form === "adaptive-only"
  const canDisable = claudeCanDisableThinking(key)
  return {
    compat:
      form === "adaptive-only"
        ? { forceAdaptiveThinking: true, supportsTemperature: false }
        : { forceAdaptiveThinking: true },
    thinkingLevelMap: {
      ...(!canDisable ? { off: null } : {}),
      minimal: "low",
      xhigh: xhigh ? "xhigh" : "high",
      max: "max"
    }
  }
}

/**
 * Applies `thinking.display` (`"summarized"` by default; `"omitted"` when configured) and attaches
 * `thinking-token-count-2026-05-13` on streaming Claude adaptive requests where Anthropic emits
 * `estimated_tokens` (Claude 5.6+ under any display, or earlier adaptive models when display is
 * not `"summarized"`).
 */
export const applyClaudeThinkingPayload = (
  payload: Record<string, unknown>,
  options: {
    readonly key: string
    readonly catalogKey?: string | undefined
    readonly thinkingDisplay?: "summarized" | "omitted" | undefined
    readonly includeTokenCountBeta?: boolean
  }
): { readonly payload: Record<string, unknown>; readonly sentTokenCountBeta: boolean } => {
  const effectiveKey = resolvedClaudeKey(options.key, options.catalogKey)
  const form = claudeThinkingForm(effectiveKey)
  const alwaysOn = claudeAlwaysOnThinking(effectiveKey)
  const current =
    payload.thinking !== null && typeof payload.thinking === "object" && !Array.isArray(payload.thinking)
      ? (payload.thinking as Record<string, unknown>)
      : undefined
  const currentType = typeof current?.type === "string" ? current.type : undefined
  const currentDisplay = typeof current?.display === "string" ? current.display : undefined
  const display = options.thinkingDisplay ?? "summarized"
  let nextThinking = current
  if (currentType === "adaptive" || currentType === "enabled") {
    // Respect explicit user choice; otherwise preserve plugin-supplied display values (e.g. updates/titles)
    // and fill in `"summarized"` when absent on Claude adaptive requests.
    if (options.thinkingDisplay !== undefined) {
      nextThinking = { ...current, display: options.thinkingDisplay }
    } else if (form !== null && currentDisplay === undefined) {
      nextThinking = { ...current, display: "summarized" }
    }
  } else if (current === undefined && alwaysOn) {
    // Always-on models (Claude 5.5/5.6, Fable/Mythos 5.x) always think server-side and default to
    // `display: "omitted"` when `thinking` is left out. Send `{ type: "adaptive", display }` without
    // `output_config` so Auto preserves the model's native default effort while honoring `thinkingDisplay`.
    nextThinking = { type: "adaptive", display }
  }
  const nextType = typeof nextThinking?.type === "string" ? nextThinking.type : undefined
  const nextDisplay = typeof nextThinking?.display === "string" ? nextThinking.display : undefined
  const thinkingOff = nextType === "disabled" || nextType === "between_tools"
  const thinkingActive = nextType === "adaptive" || nextType === "enabled" || alwaysOn
  // Anthropic docs: Opus 5.6 and Sonnet 5.6 emit `estimated_tokens` with any display mode; earlier
  // models emit them only when display is not `"summarized"`. Avoid unnecessary beta exposure otherwise.
  const emitsEstimates =
    claudeStreamsTokenCountOnSummarized(effectiveKey) || (nextDisplay !== undefined && nextDisplay !== "summarized")
  const wantTokenCountBeta =
    options.includeTokenCountBeta !== false &&
    form !== null &&
    payload.stream !== false &&
    !thinkingOff &&
    thinkingActive &&
    emitsEstimates
  let nextBetas = payload.betas
  let sentTokenCountBeta = false
  if (wantTokenCountBeta) {
    const existing = Array.isArray(payload.betas) ? payload.betas.filter((b): b is string => typeof b === "string") : []
    sentTokenCountBeta = true
    if (!existing.includes(THINKING_TOKEN_COUNT_BETA)) {
      nextBetas = [...existing, THINKING_TOKEN_COUNT_BETA]
    }
  }
  if (nextThinking === current && nextBetas === payload.betas) {
    return { payload, sentTokenCountBeta }
  }
  return {
    payload: {
      ...payload,
      ...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
      ...(nextBetas !== undefined ? { betas: nextBetas } : {})
    },
    sentTokenCountBeta
  }
}

/**
 * Bound thinking: the model's signed thinking blocks are bound to what preceded them and to
 * the model that wrote them (Anthropic's preserved thinking, 2026-11 documentation: Fable and
 * Mythos 5.1 and 5.2, Opus, Sonnet and Haiku 5.5; later versions of these families are assumed
 * to bind too). A block is valid only while `system`, `tools` and every earlier message are what
 * they were when it was written, and while each sent block but the first has the same previous
 * thinking block as then: leaving out the oldest or the newest is allowed, one in between not.
 * Not compared: `cache_control` markers, request parameters, JSON key order, the reply's own text
 * after the block. Fable and Mythos 5.2 refuse a mismatch for every account ("The block is bound
 * to a different conversation"); the others for accounts created from 2026-08-31 (older ones only
 * record it), so a request that sends such blocks back opts into enforcement with
 * `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` (beta
 * `thinking-binding-controls-2026-08-01`). Earlier models (Opus 5, Sonnet 5, Fable 5, 4.x) check
 * only the signature. Unknown IDs can be inference profiles or aliases for bound models;
 * consult the catalog when the key is opaque and require prefix validation when uncertain.
 */
const knownClaudeBinding = (key: string): boolean | null => {
  const v = claudeVersion(key)
  if (!v) return legacyClaude.test(key) ? false : null
  return v.family === "fable" || v.family === "mythos" ? atLeast(v, 5, 1) : atLeast(v, 5, 5)
}

export const claudeBoundThinking = (key: string, catalogKey?: string): boolean =>
  // Context-window catalogs can match an older variant of a recognizable model.
  knownClaudeBinding(key) ?? (catalogKey === undefined ? null : knownClaudeBinding(catalogKey)) ?? true
