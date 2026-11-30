import type { TranscriptContext } from "@earendil-works/pi-ai/utils/transcript"
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate"
// Provider output ceilings, applied after model/preset fields and compatibility transforms.
// A plugin provider must supply its own final-payload limiter to accept a bounded reply.
type Limiter = (payload: Record<string, unknown>, limit: number) => Record<string, unknown>
const isLimit = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0
const cap = (value: unknown, limit: number) => (isLimit(value) ? Math.min(value, limit) : limit)

/** Anthropic's smallest thinking budget (`budget_tokens` must be at least this and below `max_tokens`). */
const ANTHROPIC_MIN_THINKING = 1_024
/**
 * The answer room a lowered limit keeps beside a thinking budget: a quarter of the limit, never
 * less than pi-ai's 1,024 (`MIN_ANSWER_TOKENS`), so thinking can't take nearly all of it.
 */
const answerRoom = (limit: number) => Math.max(ANTHROPIC_MIN_THINKING, Math.floor(limit / 4))

/**
 * A lowered limit too small for Anthropic's smallest thinking budget and an answer beside it
 * (below 2,048). The request isn't sent, so nothing is billed and no 400 comes back. Thinking
 * isn't dropped instead: that would switch it off within the run's turn, which Anthropic refuses
 * in a tool-use loop, and would answer without the thinking the preset asked for.
 */
export class ThinkingRoomError extends Error {
  readonly limit: number
  constructor(limit: number) {
    super(
      `Only ${limit.toLocaleString("en-US")} tokens are left for this reply, too few for this model to think before it answers. Turn reasoning off for this model, or make room in the chat's context.`
    )
    this.limit = limit
  }
}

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
  // A thinking budget stays below a lowered limit, as Anthropic requires, and at most the limit
  // less its answer room (`answerRoom`); a limit too small for any valid budget fails
  // (`ThinkingRoomError`). A limit that doesn't lower `max_tokens` leaves pi-ai's budget alone.
  "anthropic-messages": (payload, limit) => {
    const held = payload["max_tokens"]
    const maxTokens = cap(held, limit)
    const thinking = payload["thinking"] as Record<string, unknown> | undefined
    const budget = thinking?.["type"] === "enabled" ? thinking["budget_tokens"] : undefined
    if (!isLimit(budget) || (isLimit(held) && maxTokens >= held)) return { ...payload, max_tokens: maxTokens }
    const most = maxTokens - answerRoom(maxTokens)
    if (most < ANTHROPIC_MIN_THINKING) throw new ThinkingRoomError(maxTokens)
    return {
      ...payload,
      max_tokens: maxTokens,
      ...(budget > most ? { thinking: { ...thinking, budget_tokens: most } } : {})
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

/**
 * The tokens an agent run's later request keeps free beside its counted context when it lowers
 * the reply to the room left (agent/session.ts `roomFor`), so counted context plus room never
 * fills the window exactly: pi-ai's 4,096, or a 32nd of a smaller window. Where the count is
 * approximate (no tokenizer of the model's own: Claude, Gemini, counted with o200k_base, which
 * undercounts them) a fifth of what the run added since the assembled request is kept free too;
 * the assembled request itself is the assembler's fit, sent as it is by the run's first request.
 */
export const contextMargin = (window: number, growth: number, exact: boolean) =>
  Math.min(PI_CONTEXT_SAFETY, Math.floor(window / 32)) + (exact ? 0 : Math.ceil(Math.max(0, growth) / 5))

/**
 * The smallest room worth a request: below it the request isn't sent and the run fails with a
 * context-overflow message (agent/session.ts `roomFor`). 1,024 tokens, or half a shorter Reply length.
 */
export const minimumReplyRoom = (replyLength: number) => Math.min(1_024, Math.ceil(replyLength / 2))

/** The request inspector's note on a reply length lowered to the room the context left. */
export const replyShortenedNote = (room: number, replyLength: number) =>
  `This request could write at most ${room.toLocaleString("en-US")} tokens, not the full Reply length of ${replyLength.toLocaleString("en-US")}: the tool results before it left no more room in the model's context.`
