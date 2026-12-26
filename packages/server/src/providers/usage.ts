// Usage capture, normalization and cost (spec/PROVIDERS.md §9.2, §9.3).
//
// Keep the raw provider usage alongside pi's normalized counts, and fill the
// documented hit fields compatible adapters omit. This also retains reported cost,
// routed upstream and refusal details for the ledger.
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai"
import { estimateContextTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate"
import type { Price } from "@dreamspan/shared/providers.ts"
import {
  type Cost,
  type PricedRates,
  type TokenCounts,
  unknownCounts,
  type UsageSource
} from "@dreamspan/shared/usage.ts"
import { Option, Predicate, Schema } from "effect"
import { priceBound } from "./priceSources.ts"
import type { CostFormula, PriceSources, RequestTarget } from "./registry.ts"
import { type UserPricing, userCostFormula, userGeneralCostFormula } from "./userCosts.ts"
import type { BoundRates } from "@dreamspan/shared/lcm.ts"

/** What a request's raw provider events told us, beyond pi's normalized message. */
export interface Capture {
  headerCacheRead: number | null
  rawUsage: Record<string, unknown> | null
  reportedCost: number | null
  upstream: string | null
  /** Upstream gateway request id (e.g. UnoRouter's `x-oneapi-request-id` for log reconciliation). */
  upstreamRequestId: string | null
  refusalCategory: string | null
  /** The routed provider's own stop reason, where a router passes it on (OpenRouter). */
  nativeFinishReason: string | null
}

export const emptyCapture = (): Capture => ({
  headerCacheRead: null,
  rawUsage: null,
  reportedCost: null,
  upstream: null,
  upstreamRequestId: null,
  refusalCategory: null,
  nativeFinishReason: null
})

const decodeHeaderCount = Schema.decodeUnknownOption(
  Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))
)
// Dedicated Fireworks: https://docs.fireworks.ai/guides/prompt-caching
// This is token reuse, unlike a gateway's whole-response cache-status header.
export const captureUsageHeaders = (headers: Headers, capture: Capture) => {
  const hit = headers.get("fireworks-cached-prompt-tokens")
  if (hit !== null) capture.headerCacheRead = Option.getOrNull(decodeHeaderCount(hit))
  const unoReqId = headers.get("x-oneapi-request-id") ?? headers.get("x-request-id")
  if (unoReqId !== null && unoReqId.trim().length > 0) capture.upstreamRequestId = unoReqId.trim()
  if (capture.upstream === null) {
    const ihModel = headers.get("x-inferhub-model")?.trim()
    const ihPublisher = headers.get("x-inferhub-publisher")?.trim()
    const served =
      (ihModel && ihModel.includes("/") ? ihModel : null) ??
      (ihPublisher && ihPublisher.length > 0 ? ihPublisher : null) ??
      (ihModel && ihModel.length > 0 ? ihModel : null)
    if (served) capture.upstream = served
  }
}

const record = (value: unknown) => (Predicate.isObject(value) ? (value as Record<string, unknown>) : null)

/** Parse inline reported USD cost from OpenRouter/InferHub (`usage.cost`) or NagaAI (`usage.charge.cost`). */
const reportedUsageCost = (usage: Record<string, unknown>): number | null => {
  if (Predicate.isNumber(usage.cost) && Number.isFinite(usage.cost) && usage.cost >= 0) return usage.cost
  if (Predicate.isString(usage.cost)) {
    const parsed = Number(usage.cost)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  const charge = record(usage.charge)
  if (charge) {
    if (Predicate.isNumber(charge.cost) && Number.isFinite(charge.cost) && charge.cost >= 0) return charge.cost
    if (Predicate.isString(charge.cost)) {
      const parsed = Number(charge.cost)
      if (Number.isFinite(parsed) && parsed >= 0) return parsed
    }
  }
  return null
}

/**
 * Raw usage readers for the built-in wire APIs, registered as response observers
 * (registry.ts). They read the provider's parsed stream events, read-only.
 */
export const usageObservers: Record<string, (data: unknown, capture: Capture) => void> = {
  "openai-completions": (data, capture) => {
    const event = record(data)
    if (!event) return
    const usage = record(event.usage)
    if (usage) {
      capture.rawUsage = usage
      const cost = reportedUsageCost(usage)
      if (cost !== null) capture.reportedCost = cost
    }
    // OpenRouter names the provider it routed to on every chunk.
    if (Predicate.isString(event.provider)) capture.upstream = event.provider
    // And, on the last choice chunk, that provider's own stop reason beside the mapped one.
    const choices = event.choices
    const native = Array.isArray(choices) ? record(choices[0])?.native_finish_reason : undefined
    if (Predicate.isString(native) && native.length > 0) capture.nativeFinishReason = native
  },
  "openai-responses": (data, capture) => {
    const event = record(data)
    const response = record(event?.response)
    const usage = record(response?.usage)
    if (usage) {
      capture.rawUsage = usage
      const cost = reportedUsageCost(usage)
      if (cost !== null) capture.reportedCost = cost
    }
    const provider = response?.provider ?? event?.provider
    if (Predicate.isString(provider) && provider.length > 0) capture.upstream = provider
  },
  "anthropic-messages": (data, capture) => {
    const event = record(data)
    if (!event) return
    // message_start carries the input side; message_delta the final counts.
    const message = record(event.message)
    const usage = record(event.type === "message_start" ? message?.usage : event.usage)
    if (usage) {
      capture.rawUsage = { ...capture.rawUsage, ...usage }
      const cost = reportedUsageCost(usage)
      if (cost !== null) capture.reportedCost = cost
    }
    const provider = message?.provider ?? event.provider
    if (Predicate.isString(provider) && provider.length > 0) capture.upstream = provider
    const stop = record(record(event.delta)?.stop_details)
    if (stop && Predicate.isString(stop.category) && stop.category.length > 0) capture.refusalCategory = stop.category
  },
  "google-generative-ai": (data, capture) => {
    const event = record(data)
    const usage = record(event?.usageMetadata)
    if (usage) {
      capture.rawUsage = { ...capture.rawUsage, ...usage }
      const cost = reportedUsageCost(usage)
      if (cost !== null) capture.reportedCost = cost
    }
    if (Predicate.isString(event?.provider) && event.provider.length > 0) capture.upstream = event.provider
    // A blocked prompt has no candidate/finish reason. Keep this provider-specific
    // feedback in the observer, so the common error path records a refusal, not EOF.
    const blocked = record(event?.promptFeedback)?.blockReason
    if (typeof blocked === "string" && blocked !== "BLOCK_REASON_UNSPECIFIED" && blocked.length > 0)
      capture.refusalCategory = blocked
    const candidates = event?.candidates
    const finish = Array.isArray(candidates) ? record(candidates[0])?.finishReason : undefined
    if (
      typeof finish === "string" &&
      [
        "SAFETY",
        "RECITATION",
        "BLOCKLIST",
        "PROHIBITED_CONTENT",
        "SPII",
        "IMAGE_SAFETY",
        "IMAGE_PROHIBITED_CONTENT",
        "IMAGE_RECITATION"
      ].includes(finish)
    )
      capture.refusalCategory = finish
  }
}

usageObservers["google-vertex"] = usageObservers["google-generative-ai"]!
usageObservers["azure-openai-responses"] = usageObservers["openai-responses"]!
usageObservers["bedrock-converse-stream"] = (data, capture) => {
  const usage = record(record(record(data)?.metadata)?.usage)
  if (usage) capture.rawUsage = usage
}

const countsFromUsage = (usage: Usage): TokenCounts => ({
  inputUncached: usage.input,
  cacheRead: usage.cacheRead,
  cacheWrite: usage.cacheWrite,
  // Only Anthropic reports a long-TTL split; elsewhere no write is billed as long.
  cacheWriteLong: usage.cacheWrite1h ?? 0,
  output: usage.output,
  reasoning: usage.reasoning ?? null
})

const messageText = (message: AssistantMessage, replyTool?: string) =>
  message.content
    .map((block) =>
      block.type === "text"
        ? block.text
        : block.type === "thinking"
          ? block.thinking
          : block.type === "toolCall" && block.name === replyTool
            ? JSON.stringify(block.arguments)
            : ""
    )
    .join("")

/**
 * The counts to record. Reported when the provider sent usage; estimated when it
 * produced output without reporting usage (a stop mid-stream, a server that doesn't
 * stream usage); unknown when nothing came back at all.
 */
export const finalCounts = (
  message: AssistantMessage,
  capture: Capture,
  context: ReadonlyArray<Message>,
  replyTool?: string
): { counts: TokenCounts; source: UsageSource } => {
  const text = messageText(message, replyTool)
  const finished = message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse"
  if (capture.rawUsage !== null) {
    let counts = countsFromUsage(message.usage)
    // If pi-ai threw on an unhandled stop reason (e.g. schema_enforcement_failed) before
    // copying message_delta's final output_tokens, preserve the raw reported output count.
    const raw = capture.rawUsage
    const rawOutput =
      Predicate.isNumber(raw.output_tokens) && Number.isSafeInteger(raw.output_tokens) && raw.output_tokens >= 0
        ? raw.output_tokens
        : undefined
    if (rawOutput !== undefined && rawOutput > (counts.output ?? 0)) {
      counts = { ...counts, output: rawOutput }
    }
    // pi's compatible Chat adapter does not preserve every upstream's hit spelling.
    // PROVIDER-CACHE-TTLS.md: Anthropic/Bedrock, Chat/Responses, Gemini, Together,
    // and Vercel AI Gateway. A discount alone never proves a token cache hit.
    const hit = [
      raw.cache_read_input_tokens,
      raw.cacheReadInputTokens,
      record(raw.prompt_tokens_details)?.cached_tokens,
      record(raw.input_tokens_details)?.cached_tokens,
      raw.prompt_cache_hit_tokens,
      raw.cachedContentTokenCount,
      raw.total_cached_tokens,
      raw.cached_tokens,
      record(raw.inputTokenDetails)?.cacheReadTokens,
      capture.headerCacheRead
    ].find((v) => Predicate.isNumber(v) && v >= 0)
    const cacheCreation = record(raw.cache_creation)
    const rawWrite1h =
      cacheCreation &&
      Predicate.isNumber(cacheCreation.ephemeral_1h_input_tokens) &&
      cacheCreation.ephemeral_1h_input_tokens >= 0
        ? cacheCreation.ephemeral_1h_input_tokens
        : undefined
    const rawWrite5m =
      cacheCreation &&
      Predicate.isNumber(cacheCreation.ephemeral_5m_input_tokens) &&
      cacheCreation.ephemeral_5m_input_tokens >= 0
        ? cacheCreation.ephemeral_5m_input_tokens
        : undefined
    const rawWriteFromCreation =
      rawWrite5m !== undefined || rawWrite1h !== undefined ? (rawWrite5m ?? 0) + (rawWrite1h ?? 0) : undefined
    if (Predicate.isNumber(rawWrite1h) && rawWrite1h > 0 && (counts.cacheWriteLong ?? 0) === 0) {
      counts = { ...counts, cacheWriteLong: rawWrite1h }
    }
    const writeCandidates = [
      raw.cache_creation_input_tokens,
      rawWriteFromCreation,
      record(raw.prompt_tokens_details)?.cached_creation_tokens,
      record(raw.prompt_tokens_details)?.cache_write_tokens,
      record(raw.input_tokens_details)?.cache_write_tokens,
      raw.claude_cache_creation_5_m_tokens
    ]
    const rawWrite =
      writeCandidates.find((v) => Predicate.isNumber(v) && v > 0) ??
      writeCandidates.find((v) => Predicate.isNumber(v) && v >= 0)
    const minWrite = counts.cacheWriteLong ?? 0
    if (Predicate.isNumber(rawWrite) && rawWrite > 0 && (counts.cacheWrite ?? 0) < Math.max(rawWrite, minWrite)) {
      counts = { ...counts, cacheWrite: Math.max(rawWrite, minWrite) }
    } else if (minWrite > 0 && (counts.cacheWrite ?? 0) < minWrite) {
      counts = { ...counts, cacheWrite: minWrite }
    }
    if (Predicate.isNumber(hit)) {
      const totalInput = (counts.inputUncached ?? 0) + (counts.cacheRead ?? 0)
      const write = counts.cacheWrite ?? 0
      const prompt = Predicate.isNumber(raw.prompt_tokens)
        ? raw.prompt_tokens
        : raw.input_tokens_details !== undefined && Predicate.isNumber(raw.input_tokens)
          ? raw.input_tokens
          : undefined
      const promptCoversWrite =
        Predicate.isNumber(prompt) &&
        Number.isSafeInteger(prompt) &&
        write > 0 &&
        prompt >= hit + write &&
        // OpenAI-shaped usage includes cached + written tokens inside `prompt_tokens` / `input_tokens`
        // (e.g. UnoRouter / new-api Chat Completions, NagaAI Chat & Responses).
        (raw.prompt_tokens_details !== undefined ||
          raw.input_tokens_details !== undefined ||
          raw.claude_cache_creation_5_m_tokens !== undefined)
      counts = {
        ...counts,
        cacheRead: hit,
        inputUncached: Predicate.isNumber(raw.prompt_cache_miss_tokens)
          ? raw.prompt_cache_miss_tokens
          : promptCoversWrite
            ? prompt - hit - write
            : Math.max(0, totalInput - hit)
      }
      // Gemini's explicit cache through OpenRouter writes the prefix and reads it in the same
      // request (live, 2026-11-07: cached_tokens = cache_write_tokens = 4,746 of 4,753): the written
      // tokens are the read ones, not more input, and the rest is uncached.
      if (
        Predicate.isNumber(prompt) &&
        Number.isSafeInteger(prompt) &&
        hit > 0 &&
        write > 0 &&
        prompt >= Math.max(hit, write) &&
        prompt < hit + write
      )
        counts = { ...counts, inputTotal: prompt, inputUncached: prompt - Math.max(hit, write) }
    } else if (Predicate.isNumber(rawWrite) && rawWrite > 0) {
      const prompt = Predicate.isNumber(raw.prompt_tokens)
        ? raw.prompt_tokens
        : raw.input_tokens_details !== undefined && Predicate.isNumber(raw.input_tokens)
          ? raw.input_tokens
          : undefined
      if (
        Predicate.isNumber(prompt) &&
        Number.isSafeInteger(prompt) &&
        prompt >= rawWrite &&
        (raw.prompt_tokens_details !== undefined ||
          raw.input_tokens_details !== undefined ||
          raw.claude_cache_creation_5_m_tokens !== undefined)
      ) {
        counts = { ...counts, inputUncached: prompt - rawWrite }
      }
    }
    if (finished) return { counts, source: "reported" }
    // A stopped or failed request may have reported only its start (Anthropic sends
    // output_tokens: 1 in message_start), so output is at least what actually arrived.
    const estimated = estimateTextTokens(text)
    return estimated > (counts.output ?? 0)
      ? { counts: { ...counts, output: estimated, reasoning: null }, source: "estimated" }
      : { counts, source: "reported" }
  }
  if (text.length === 0 && message.stopReason !== "stop" && message.stopReason !== "length") {
    return capture.headerCacheRead === null
      ? { counts: unknownCounts, source: "none" }
      : { counts: { ...unknownCounts, cacheRead: capture.headerCacheRead }, source: "reported" }
  }
  return {
    counts: {
      ...unknownCounts,
      // A documented header may report cache reads even without streamed usage.
      inputUncached: Math.max(0, estimateContextTokens(context).tokens - (capture.headerCacheRead ?? 0)),
      cacheRead: capture.headerCacheRead,
      output: estimateTextTokens(text)
    },
    source: "estimated"
  }
}

/**
 * The provider's own count of the reasoning tokens in a usage object, where it gives one:
 * OpenAI Chat Completions, OpenRouter, DeepSeek and most compatible servers
 * (`completion_tokens_details.reasoning_tokens`), OpenAI Responses
 * (`output_tokens_details.reasoning_tokens`), Anthropic-shaped gateways that split it
 * (`output_tokens_details.thinking_tokens`), Gemini (`thoughtsTokenCount`) and servers that put
 * `reasoning_tokens` at the top. Anthropic's own API and Bedrock give none. pi-ai turns a missing
 * count into 0 for Chat and Gemini, so the raw object decides.
 */
export const reportedReasoning = (raw: Record<string, unknown>): number | null => {
  const found = [
    record(raw.completion_tokens_details)?.reasoning_tokens,
    record(raw.output_tokens_details)?.reasoning_tokens,
    record(raw.output_tokens_details)?.thinking_tokens,
    raw.thoughtsTokenCount,
    raw.reasoning_tokens
  ].find((v) => Predicate.isNumber(v) && Number.isSafeInteger(v) && v >= 0)
  return Predicate.isNumber(found) ? found : null
}

/**
 * How a request's reasoning tokens are known: the provider's count; none (no thinking came and
 * none was counted); the thinking text to count; or, when the provider hid the thinking (Anthropic's
 * omitted or redacted blocks) and gave no count, the reply to take from the output. Null: unknown.
 */
export type ReasoningPlan =
  | { readonly kind: "reported"; readonly tokens: number }
  | { readonly kind: "none" }
  | { readonly kind: "thinking"; readonly text: string }
  | { readonly kind: "rest"; readonly reply: string }

export const reasoningPlan = (
  message: AssistantMessage,
  capture: Capture,
  source: UsageSource,
  replyTool?: string
): ReasoningPlan | null => {
  if (source === "none") return null
  if (source === "reported" && capture.rawUsage !== null) {
    const tokens = reportedReasoning(capture.rawUsage)
    if (tokens !== null) return { kind: "reported", tokens }
  }
  const thinking = message.content.flatMap((block) => (block.type === "thinking" ? [block] : []))
  if (thinking.length === 0) return { kind: "none" }
  const hidden = thinking.some((block) => block.redacted === true || block.thinking.trim().length === 0)
  if (hidden && source === "reported") {
    // The reply text estimate omits ordinary tool calls, whose output is in the total.
    if (message.content.some((block) => block.type === "toolCall" && block.name !== replyTool)) return null
    return {
      kind: "rest",
      reply: messageText(
        { ...message, content: message.content.filter((block) => block.type !== "thinking") },
        replyTool
      )
    }
  }
  return {
    kind: "thinking",
    text: thinking
      .filter((block) => block.redacted !== true)
      .map((block) => block.thinking)
      .join("")
  }
}

/** The reasoning count a plan comes to, given the output count and the tokens the app counted for it. */
export const resolveReasoning = (
  plan: ReasoningPlan | null,
  output: number | null,
  counted: number | null
): { readonly reasoning: number | null; readonly estimated: boolean } => {
  if (plan === null) return { reasoning: null, estimated: false }
  if (plan.kind === "reported") return { reasoning: plan.tokens, estimated: false }
  if (plan.kind === "none") return { reasoning: 0, estimated: false }
  if (counted === null) return { reasoning: null, estimated: false }
  // Reasoning is part of the output, so an estimate never exceeds it.
  const tokens = plan.kind === "thinking" ? counted : output === null ? null : output - counted
  if (tokens === null) return { reasoning: null, estimated: false }
  return { reasoning: Math.max(0, output === null ? tokens : Math.min(tokens, output)), estimated: true }
}

/**
 * A rate table's cost (PROVIDERS §9.3, PRICES §3.3): multipliers per million tokens, with the tier
 * for the request's total input, plus any flat per-request price. Long cache writes use the
 * table's long-write rate, else twice the input rate (Anthropic's rule, which pi-ai applies too).
 */
export const priceCost = (counts: TokenCounts, price: Price): number | null => pricedCost(counts, price)?.amount ?? null

/** `priceCost` with the rates it applied (the request's tier), which the ledger keeps beside the cost. */
export const pricedCost = (
  counts: TokenCounts,
  price: Price,
  cacheRates?: "explicit" | "table"
): { amount: number; rates: PricedRates } | null => {
  const { inputTotal, inputUncached, cacheRead, cacheWrite, output } = counts
  if (inputUncached === null || output === null) return null
  const read = cacheRead ?? 0
  const write = cacheWrite ?? 0
  const long = Math.min(counts.cacheWriteLong ?? 0, write)
  const totalInput = inputTotal ?? inputUncached + read + write
  const tier = (price.tiers ?? [])
    .filter((t) => totalInput > t.inputTokensAbove)
    .reduce<(typeof price.tiers & object)[number] | null>(
      (best, t) => (best === null || t.inputTokensAbove > best.inputTokensAbove ? t : best),
      null
    )
  const chosen = tier ?? price
  // If an endpoint leaves a billed cache rate unknown, try the next whole price table.
  // A list or built-in table may use the standard long-write rate derived from its own input.
  if (
    cacheRates !== undefined &&
    ((read > 0 && chosen.cacheRead === undefined) ||
      (write > long && chosen.cacheWrite === undefined) ||
      (cacheRates === "explicit" && long > 0 && chosen.cacheWriteLong === undefined))
  )
    return null
  const rates: PricedRates = {
    input: chosen.input,
    read: chosen.cacheRead ?? 0,
    write: chosen.cacheWrite ?? 0,
    writeLong: chosen.cacheWriteLong ?? chosen.input * 2,
    output: chosen.output,
    // Only when the price names a rate of its own; absent, reasoning is priced as output.
    ...(chosen.reasoning === undefined ? {} : { reasoning: chosen.reasoning })
  }
  // `reasoning` counts the part of `output` spent thinking, so it never exceeds it.
  const thinking = rates.reasoning === undefined ? 0 : Math.min(counts.reasoning ?? 0, output)
  return {
    amount:
      (inputUncached * rates.input +
        read * rates.read +
        (write - long) * rates.write +
        long * rates.writeLong +
        (output - thinking) * rates.output +
        thinking * (rates.reasoning ?? rates.output)) /
        1e6 +
      (chosen.perRequest ?? price.perRequest ?? 0),
    rates
  }
}

/** The cost to record: the first formula, newest registration first, that returns one. */
export const costOf = (
  formulas: ReadonlyArray<CostFormula>,
  target: RequestTarget & { readonly model: string },
  input: Parameters<CostFormula["cost"]>[0],
  estimating = false
): Cost | null => {
  for (const formula of [...formulas].reverse()) {
    if (!formula.appliesTo(target)) continue
    const estimate = estimating ? formula.estimate?.(input) : undefined
    if (estimate === null) return null
    const cost = estimate ?? formula.cost(input)
    if (cost !== null) return { ...cost, formula: cost.formula ?? formula.id }
  }
  return null
}

/**
 * A request's admission bound (ARCHITECTURE §16): the `upperBound` of the newest formula that
 * reserves the request or prices it at `size`, at any size; null when that formula has none. The
 * provider-reported formula never bounds, since nothing is reported before dispatch.
 */
export const admissionBound = (
  formulas: ReadonlyArray<CostFormula>,
  target: RequestTarget & { readonly model: string },
  input: { readonly pricing: UserPricing; readonly price: Price | null; readonly sources: PriceSources },
  size: { readonly inputTokens: number; readonly outputTokens: number }
) => {
  const formula = [...formulas]
    .reverse()
    .filter((f) => f.appliesTo(target) && f.id !== "reported")
    .find(
      (f) =>
        f.reserves?.({ pricing: input.pricing }) ||
        f.cost({
          pricing: input.pricing,
          counts: {
            inputUncached: size.inputTokens,
            cacheRead: 0,
            cacheWrite: 0,
            cacheWriteLong: 0,
            output: size.outputTokens,
            reasoning: null
          },
          capture: emptyCapture(),
          price: input.price,
          sources: input.sources
        }) !== null
    )
  if (!formula?.upperBound) return null
  return (inputTokens: number, outputTokens: number) =>
    formula.upperBound!({
      inputTokens,
      outputTokens,
      pricing: input.pricing,
      price: input.price,
      sources: input.sources
    })
}

/** Tokens the bound rates are measured over: large enough that every tier a request reaches is counted. */
const RATE_PROBE = 1_000_000

/**
 * The rates an admission bound charges (`BoundRates`): its fee for an empty request, and what a
 * million tokens of input or of output add to it. Null when the bound has no single-currency
 * figure.
 */
export const boundRates = (
  bound: ((inputTokens: number, outputTokens: number) => Omit<Cost, "formula"> | null) | null
): BoundRates | null => {
  if (!bound) return null
  const fee = bound(0, 0)
  const input = bound(RATE_PROBE, 0)
  const output = bound(0, RATE_PROBE)
  if (!fee || !input || !output || input.currency !== fee.currency || output.currency !== fee.currency) return null
  return {
    input: Math.max(0, input.amount - fee.amount) / RATE_PROBE,
    output: Math.max(0, output.amount - fee.amount) / RATE_PROBE,
    request: fee.amount,
    currency: fee.currency
  }
}

/**
 * A formula over one price source. A caller that passes no `sources` (a plugin's own call) gets
 * the built-in formula over `price`, as before sources were told apart.
 */
const tableFormula = (
  id: string,
  pick: (sources: PriceSources, upstream: string | null) => { readonly price: Price; readonly formula: string } | null,
  legacy = false,
  /** Every price a request could be charged before its route is known (the bound is the dearest). */
  candidates?: (sources: PriceSources) => ReadonlyArray<Price>
): CostFormula => {
  const chosen = (input: { readonly price: Price | null; readonly sources?: PriceSources }, upstream: string | null) =>
    input.sources !== undefined
      ? pick(input.sources, upstream)
      : legacy && input.price !== null
        ? { price: input.price, formula: id }
        : null
  return {
    id,
    appliesTo: () => true,
    upperBound: ({ inputTokens, outputTokens, price, sources }) => {
      const found = chosen({ price, ...(sources ? { sources } : {}) }, null)
      if (found === null) return null
      return priceBound([found.price, ...(sources && candidates ? candidates(sources) : [])], inputTokens, outputTokens)
    },
    cost: (input) => {
      const found = chosen(input, input.capture.upstream)
      const cacheRates = id === "endpoint" ? "explicit" : input.sources?.endpoint ? "table" : undefined
      const priced = found === null ? null : pricedCost(input.counts, found.price, cacheRates)
      return priced === null
        ? null
        : {
            amount: priced.amount,
            currency: found!.price.currency ?? "USD",
            formula: found!.formula,
            rates: priced.rates
          }
    }
  }
}

/** The route that served a request, by the upstream the ledger captured: its `upstream`, else its `target`. */
const upstreamRoute = <R extends { readonly target?: string; readonly upstream?: string }>(
  routes: ReadonlyArray<R> | undefined,
  upstream: string | null
): R | null => {
  if (!upstream || !routes) return null
  const wanted = upstream.toLowerCase()
  return (
    routes.find((route) => route.upstream?.toLowerCase() === wanted) ??
    routes.find((route) => route.target?.toLowerCase() === wanted) ??
    null
  )
}

const at = (time: number | null) => (time === null ? "" : `:${time}`)

/**
 * The built-in formulas, registered oldest first (builtins.ts), so tried in the owner's order
 * (PRICES §5.1, DESIGN §9): the user's price naming this connection; the provider's own charge;
 * the connection's price endpoint; the provider's price list; the user's account-wide or
 * per-type price; the built-in table.
 */
export const builtinCostFormulas: Array<CostFormula> = [
  tableFormula(
    "builtin",
    (s) => (s.builtin ? { price: s.builtin.price, formula: `builtin:${s.builtin.version}` } : null),
    true
  ),
  userGeneralCostFormula,
  tableFormula("list", (s) =>
    s.list
      ? { price: s.list.price, formula: `list${s.list.endpoints ? ":endpoints" : ""}${at(s.list.fetchedAt)}` }
      : null
  ),
  // A route's rates apply only when the request's upstream is one of the routes (PRICES §4.4);
  // before dispatch the route isn't known, so the bound is the dearest (§5.2).
  tableFormula(
    "endpoint",
    (s, upstream) => {
      if (!s.endpoint) return null
      const route = upstreamRoute(s.endpoint.routes, upstream)
      return route
        ? {
            price: route.price,
            formula: `endpoint:${s.endpoint.fetchedAt}:${(route.upstream ?? route.target)!.slice(0, 160)}`
          }
        : { price: s.endpoint.price, formula: `endpoint:${s.endpoint.fetchedAt}` }
    },
    false,
    (s) => (s.endpoint?.routes ?? []).map((route) => route.price)
  ),
  {
    id: "reported",
    appliesTo: () => true,
    cost: ({ capture }) => (capture.reportedCost === null ? null : { amount: capture.reportedCost, currency: "USD" })
  },
  userCostFormula
]
