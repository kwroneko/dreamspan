import type { TranscriptContext } from "@earendil-works/pi-ai/utils/transcript"
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate"
// Provider output ceilings, applied after model/preset fields and compatibility transforms.
// A plugin provider must supply its own final-payload limiter to accept a bounded reply.
type Limiter = (payload: Record<string, unknown>, limit: number) => Record<string, unknown>
const isLimit = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0
const cap = (value: unknown, limit: number) => (isLimit(value) ? Math.min(value, limit) : limit)

/** Anthropic's smallest thinking budget, and the answer room pi-ai leaves beside one. */
const ANTHROPIC_MIN_THINKING = 1_024

export const outputLimiters: Readonly<Record<string, Limiter>> = {
  // Only the fields holding a limit are capped: a key present without one (an `undefined` the
  // caller set to remove the SDK's field) never gets one. With neither, `max_tokens` carries it.
  "openai-completions": (payload, limit) => {
    const held = (["max_completion_tokens", "max_tokens"] as const).filter((key) => isLimit(payload[key]))
    const bounded: Record<string, unknown> = { ...payload, n: 1 }
    for (const key of held.length ? held : ["max_tokens"]) bounded[key] = cap(payload[key], limit)
    return bounded
  },
  "openai-responses": (payload, limit) => ({ ...payload, max_output_tokens: cap(payload["max_output_tokens"], limit) }),
  // A thinking budget stays below the lowered limit, as Anthropic requires, leaving 1,024 for the
  // answer as pi-ai does, and never below Anthropic's minimum budget.
  "anthropic-messages": (payload, limit) => {
    const maxTokens = cap(payload["max_tokens"], limit)
    const thinking = payload["thinking"] as Record<string, unknown> | undefined
    const budget = thinking?.["type"] === "enabled" ? thinking["budget_tokens"] : undefined
    return {
      ...payload,
      max_tokens: maxTokens,
      ...(isLimit(budget) && budget >= maxTokens
        ? {
            thinking: {
              ...thinking,
              budget_tokens: Math.max(ANTHROPIC_MIN_THINKING, maxTokens - ANTHROPIC_MIN_THINKING)
            }
          }
        : {})
    }
  },
  "google-generative-ai": (payload, limit) => {
    const config = (payload["config"] ?? {}) as Record<string, unknown>
    return {
      ...payload,
      config: { ...config, candidateCount: 1, maxOutputTokens: cap(config["maxOutputTokens"], limit) }
    }
  }
}

const plain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Whether two limiter results of one payload set the same limits: values compared as they are,
 * plain objects one level down (Google's `config`). A limiter changes only its own fields, so
 * everything else is the same reference in both.
 */
export const samePayloadLimits = (a: Record<string, unknown>, b: Record<string, unknown>, depth = 1): boolean => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    const x = a[key]
    const y = b[key]
    if (x === y) continue
    if (depth > 0 && plain(x) && plain(y) && samePayloadLimits(x, y, depth - 1)) continue
    return false
  }
  return true
}

/** pi-ai's margin in `clampMaxTokensToContext` (api/simple-options.js, `CONTEXT_SAFETY_TOKENS`). */
const PI_CONTEXT_SAFETY = 4_096

/**
 * The model pi-ai builds the request from, with a window that always holds `maxTokens`.
 *
 * pi-ai lowers every API's output limit to its own guess at the room left (the window less a
 * four-characters estimate of the context and 4,096). The reply length is the assembler's
 * decision: its budget stage reserves the whole reply within the window and cuts history, or
 * fails, around it (ARCHITECTURE §15 "Stepped history"), and an agent run keeps its rounds in
 * that room. So the window pi-ai sees is widened just enough that its guess never goes below
 * `maxTokens`; what it may still trim is only what it adds itself (a budget-thinking model's
 * thinking budget over the reply), as before. A request without a reply length keeps pi-ai's
 * own limit and clamp.
 */
export const withReplyRoom = <M extends { readonly contextWindow: number }>(
  model: M,
  context: TranscriptContext,
  maxTokens: number | undefined
): M => {
  if (maxTokens === undefined || model.contextWindow <= 0) return model
  const needed = estimateContextTokens(context).tokens + PI_CONTEXT_SAFETY + maxTokens
  return needed <= model.contextWindow ? model : { ...model, contextWindow: needed }
}

/** The request inspector's note on a reply length lowered to the room the context left. */
export const replyShortenedNote = (room: number, replyLength: number) =>
  `This request could write at most ${room.toLocaleString("en-US")} tokens, not the full Reply length of ${replyLength.toLocaleString("en-US")}: the tool results before it left no more room in the model's context.`
