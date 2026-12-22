// Typed provider errors (spec/PROVIDERS.md §7.1). Classified from pi-ai's final message,
// the HTTP status seen by onResponse, and pi-ai's own overflow and retry checks.
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow"
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry"
import { ProviderError, type ProviderErrorReason } from "@dreamspan/shared/errors.ts"

export { ProviderError, ProviderErrorReason } from "@dreamspan/shared/errors.ts"

export const providerError = (
  reason: ProviderErrorReason,
  message: string,
  extra: Partial<
    Pick<ProviderError, "status" | "retryAfterMs" | "category" | "afterTokens" | "contextLimit" | "outputLimit">
  > = {}
) =>
  new ProviderError({
    reason,
    message,
    status: extra.status ?? null,
    retryAfterMs: extra.retryAfterMs ?? null,
    category: extra.category ?? null,
    afterTokens: extra.afterTokens ?? false,
    ...(extra.contextLimit === undefined ? {} : { contextLimit: extra.contextLimit }),
    ...(extra.outputLimit === undefined ? {} : { outputLimit: extra.outputLimit })
  })

/** Retrying these before any output is safe; anything else needs the user. */
export const RETRYABLE: ReadonlySet<ProviderErrorReason> = new Set(["rate_limited", "overloaded", "network"])

const REFUSAL_STOPS = new Set(["refusal", "content_filter", "safety", "SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST"])

const NETWORK_PATTERN =
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|socket hang up|fetch failed|network|terminated|other side closed|connection error/i

/** Parses Retry-After: seconds, or an HTTP date. */
export const parseRetryAfter = (value: string | undefined, now = Date.now()): number | null => {
  if (!value) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(value)
  return Number.isNaN(date) ? null : Math.max(0, date - now)
}

/** A limit below the reply's own that set its output limit: an Auto run's, or its context's room. */
export type OutputCut = "budget" | "room" | null

/**
 * What a length stop on a reply says, by what came before it: reply text (or a tool call) to
 * continue, only thinking, or nothing; and whose limit it hit (`OutputCut`): an Auto run's token
 * limit, the room an agent run's context left (Providers `replyRoom`), or the reply's own.
 */
const lengthCutoffText = (message: AssistantMessage, cut: OutputCut): string => {
  const wrote = message.content.some(
    (block) => (block.type === "text" && block.text.trim() !== "") || block.type === "toolCall"
  )
  const thought = message.content.some((block) => block.type === "thinking")
  if (cut === "budget")
    return wrote
      ? "The Auto run's token limit cut this reply. Partial text is kept."
      : "The Auto run's token limit ran out before the reply was written."
  if (cut === "room")
    return wrote
      ? "The chat's context was too full to leave this reply its full length. Partial text is kept."
      : "The chat's context was too full to leave room for this reply."
  if (wrote)
    return "The reply reached its output length limit. Partial text is kept; use Continue to write on with a model that supports prefill."
  return thought
    ? "The model used its whole reply length on thinking before it wrote any reply. Lower the reasoning effort or raise Reply length."
    : "The reply reached its output length limit before any text was written. Raise Reply length."
}

/** The typed error for a failed request, or null if it succeeded. */
export const classify = (
  message: AssistantMessage,
  seen: { readonly status: number | null; readonly retryAfterMs: number | null; readonly category: string | null },
  /** The model's context, when some source reported it; never a guessed default. */
  contextWindow: number | undefined,
  afterTokens: boolean,
  /** Non-reply requests retain their existing truncated-output handling. */
  allowLength = false,
  /** Whose limit set the output limit the reply hit, when it wasn't the reply's own. */
  cut: OutputCut = null
): ProviderError | null => {
  const text = message.errorMessage ?? message.rawStopReason ?? "request failed"
  const extra = { status: seen.status, retryAfterMs: seen.retryAfterMs, category: seen.category, afterTokens }
  if (message.stopReason === "aborted") return providerError("aborted", text, extra)
  if (seen.category || (message.rawStopReason && REFUSAL_STOPS.has(message.rawStopReason))) {
    return providerError("refused", text, extra)
  }
  if (message.stopReason === "length" && !allowLength)
    return providerError("length_cutoff", lengthCutoffText(message, cut), extra)
  if (message.rawStopReason === "schema_enforcement_failed" || /\bschema_enforcement_failed\b/i.test(text)) {
    return providerError("bad_request", "The model’s output failed strict schema enforcement.", extra)
  }
  // An ordinary completion is not failed from usage alone. pi-ai can also
  // flag a "silent" overflow from usage alone, but against a guessed context window that
  // fails ordinary long requests, and the output is there either way.
  if (message.stopReason !== "error") return null
  if (isContextOverflow(message, contextWindow)) return providerError("context_overflow", text, extra)
  const status = seen.status ?? Number(/^(\d{3})\b/.exec(text)?.[1] ?? NaN)
  const known = Number.isNaN(status) ? null : status
  const withStatus = { ...extra, status: known }
  if (known === 401 || known === 403) return providerError("auth", text, withStatus)
  if (known === 429 || (known === 503 && seen.retryAfterMs !== null))
    return providerError("rate_limited", text, withStatus)
  if (known !== null && [500, 502, 503, 504, 529].includes(known)) return providerError("overloaded", text, withStatus)
  if (known !== null && known >= 400 && known < 500) return providerError("bad_request", text, withStatus)
  if (NETWORK_PATTERN.test(text)) return providerError("network", text, withStatus)
  if (isRetryableAssistantError(message)) return providerError("overloaded", text, withStatus)
  return providerError("unknown", text, withStatus)
}
