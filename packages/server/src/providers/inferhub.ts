// InferHub (inferhub.dev) protocol helpers, live marketplace model/ask listing,
// balance/usage reader, request-header wrapper, and structured error classification.
import type { ModelUpstream } from "@dreamspan/shared/providers.ts"
import {
  INFERHUB_DEFAULT_CACHE_READ_RATIO,
  INFERHUB_DEFAULT_CACHE_WRITE_LONG_RATIO,
  INFERHUB_DEFAULT_CACHE_WRITE_RATIO,
  inferHubApiOrigin,
  inferHubNormalizeModelName,
  inferHubUpstreamPrefix,
  type EffectiveInferHubRouting,
  type InferHubUpstreamInfo
} from "@dreamspan/shared/inferhubRouting.ts"
import { discountPercent } from "@dreamspan/shared/unorouterRouting.ts"
import { Effect, Predicate } from "effect"
import { type ListedModel, ModelListError, type ListRequest } from "./modelLists.ts"

const record = (value: unknown): Record<string, unknown> | null =>
  Predicate.isObject(value) ? (value as Record<string, unknown>) : null

const num = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined

const roundPrice = (n: number): number => (Number.isFinite(n) ? Number(n.toPrecision(12)) : 0)

export interface InferHubCatalogModel {
  readonly id: string
  readonly ownedBy: string
  readonly prefix: string | null
  readonly isAlias: boolean
  readonly isFree: boolean
  readonly supportsCache: boolean
  readonly context: number | null
  readonly maxOutput: number | null
  readonly modality: string | null
  readonly outputModality: string | null
  readonly reasoningLevels: ReadonlyArray<string>
  readonly upstreamLabel: string | null
  readonly officialIn: number | null
  readonly officialOut: number | null
  readonly minAskIn: number | null
  readonly minAskOut: number | null
  readonly askCount: number
}

export interface InferHubUsageSnapshot {
  readonly availableUsd: number | null
  readonly windowSpendUsd: number | null
  readonly allTimeSpendUsd: number | null
  readonly allTimeSavedUsd: number | null
  readonly cacheHitRate: number | null
}

export interface InferHubClassifiedError {
  readonly status: number
  readonly code: string
  readonly errorClass: string
  readonly source: string | null
  readonly message: string
  readonly minInputPerMtok: number | null
  readonly minOutputPerMtok: number | null
}

const getJson = (
  request: Pick<ListRequest, "fetch" | "headers" | "scrub">,
  url: string,
  auth: Record<string, string> = {}
) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        request.fetch(url, { headers: { accept: "application/json", ...auth, ...request.headers }, signal }),
      catch: (error) => new ModelListError({ reason: "network", status: null, message: String(error) })
    })
    if (!response.ok) {
      const body = yield* Effect.promise(() => response.text().catch(() => ""))
      return yield* new ModelListError({
        reason:
          response.status === 401 || response.status === 403 ? "auth" : response.status === 404 ? "not_found" : "http",
        status: response.status,
        message: `${response.status} ${response.statusText}${body ? `: ${request.scrub(body).slice(0, 300)}` : ""}`
      })
    }
    return yield* Effect.tryPromise({
      try: () => response.json() as Promise<unknown>,
      catch: () => new ModelListError({ reason: "parse", status: response.status, message: "response is not JSON" })
    })
  })

/** Parse InferHub's `GET /v1/models` response into structured catalog records. */
const parseInferHubModels = (raw: unknown): Array<InferHubCatalogModel> => {
  const root = record(raw)
  const data = Array.isArray(root?.data) ? root.data : null
  if (!data) return []
  const out: Array<InferHubCatalogModel> = []
  for (const item of data) {
    const m = record(item)
    const id = str(m?.id)
    if (!m || !id) continue
    const ownedBy = str(m.owned_by) ?? ""
    const isAlias = ownedBy === "alias" || (!id.includes("/") && !id.startsWith("combo/"))
    const isFree = id.startsWith("free/") || ownedBy.startsWith("free/")
    const pricing = record(m.pricing)
    const asksIn = Array.isArray(pricing?.asks_in)
      ? pricing.asks_in.map(num).filter((v): v is number => v !== undefined && v >= 0)
      : []
    const asksOut = Array.isArray(pricing?.asks_out)
      ? pricing.asks_out.map(num).filter((v): v is number => v !== undefined && v >= 0)
      : []
    const officialIn = num(pricing?.official_in) ?? null
    const officialOut = num(pricing?.official_out) ?? null
    const minAskIn = num(pricing?.min_ask_in) ?? (asksIn.length > 0 ? Math.min(...asksIn) : null)
    const minAskOut = num(pricing?.min_ask_out) ?? (asksOut.length > 0 ? Math.min(...asksOut) : null)
    const reasoningLevels = Array.isArray(m.reasoning_levels)
      ? m.reasoning_levels.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : []
    out.push({
      id,
      ownedBy,
      prefix: inferHubUpstreamPrefix(id),
      isAlias,
      isFree,
      supportsCache: m.supports_cache === true,
      context: num(m.input_token_limit) ?? null,
      maxOutput: num(m.max_output_tokens) ?? null,
      modality: str(m.modality) ?? null,
      outputModality: str(m.output_modality) ?? null,
      reasoningLevels,
      upstreamLabel: str(m.upstream_label) ?? null,
      officialIn: officialIn !== null && officialIn > 0 ? officialIn : null,
      officialOut: officialOut !== null && officialOut >= 0 ? officialOut : null,
      minAskIn: minAskIn !== null && minAskIn > 0 ? minAskIn : null,
      minAskOut: minAskOut !== null && minAskOut >= 0 ? minAskOut : null,
      askCount: Math.max(asksIn.length, asksOut.length)
    })
  }
  return out
}

const buildThinkingLevels = (levels: ReadonlyArray<string>): Record<string, string | null> | undefined => {
  if (levels.length === 0) return undefined
  const lower = new Set(levels.map((l) => l.toLowerCase()))
  const all = ["minimal", "low", "medium", "high", "xhigh", "max"] as const
  const map: Record<string, string | null> = {}
  for (const effort of all) {
    map[effort] = lower.has(effort) ? effort : null
  }
  return map
}

const makeInferHubPrice = (input: number, output: number, supportsCache: boolean) => ({
  input: roundPrice(input),
  output: roundPrice(output),
  ...(supportsCache
    ? {
        cacheRead: roundPrice(input * INFERHUB_DEFAULT_CACHE_READ_RATIO),
        cacheWrite: roundPrice(input * INFERHUB_DEFAULT_CACHE_WRITE_RATIO),
        cacheWriteLong: roundPrice(input * INFERHUB_DEFAULT_CACHE_WRITE_LONG_RATIO)
      }
    : {})
})

/** Fetch and parse InferHub's full `/v1/models` catalog (works with or without API key). */
export const fetchInferHubCatalog = (
  request: ListRequest
): Effect.Effect<ReadonlyArray<InferHubCatalogModel>, ModelListError> =>
  Effect.gen(function* () {
    const origin = inferHubApiOrigin(request.baseUrl)
    const auth = request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {}
    const raw = yield* getJson(request, `${origin}/v1/models`, auth)
    const root = record(raw)
    if (!Array.isArray(root?.data)) {
      return yield* new ModelListError({ reason: "parse", status: null, message: "unexpected /v1/models format" })
    }
    return parseInferHubModels(raw)
  })

const INFERHUB_NON_CHAT_OUTPUTS = new Set(["video", "audio", "embedding"])
const isInferHubImage = (item: InferHubCatalogModel): boolean =>
  item.outputModality !== null && item.outputModality.toLowerCase() === "image"
const isInferHubNonChat = (item: InferHubCatalogModel): boolean =>
  item.outputModality !== null &&
  (INFERHUB_NON_CHAT_OUTPUTS.has(item.outputModality.toLowerCase()) || isInferHubImage(item))

/** List InferHub models with live marketplace ask prices, official discounts, and synthesized alias metadata. */
export const listInferHubModels = (request: ListRequest): Effect.Effect<Array<ListedModel>, ModelListError> =>
  Effect.gen(function* () {
    const catalog = yield* fetchInferHubCatalog(request)
    // Group concrete `prefix/model` entries by normalized bare name so bare aliases inherit
    // cheapest ask price, official list price, context window, vision, and reasoning metadata.
    const byNorm = new Map<string, Array<InferHubCatalogModel>>()
    for (const item of catalog) {
      if (item.isAlias || isInferHubNonChat(item)) continue
      const norm = inferHubNormalizeModelName(item.id)
      const list = byNorm.get(norm) ?? []
      list.push(item)
      byNorm.set(norm, list)
    }

    const out: Array<ListedModel> = []
    for (const item of catalog) {
      if (isInferHubImage(item)) {
        const label = item.upstreamLabel ?? null
        const name = label && item.prefix ? `${label} (${item.prefix})` : (label ?? undefined)
        out.push({
          key: item.id,
          upstream: {
            ...(name ? { name } : {}),
            imageGen: true,
            imageOnly: true,
            imageWire: "openai-images"
          }
        })
        continue
      }
      if (isInferHubNonChat(item)) continue
      const members = item.isAlias ? (byNorm.get(inferHubNormalizeModelName(item.id)) ?? []) : [item]
      // Skip bare aliases with no backing text rail (image/video-only or currently unserved/retired aliases).
      if (item.isAlias && members.length === 0 && !item.isFree && item.minAskIn === null && item.officialIn === null) {
        continue
      }
      const isFree = item.isFree || (members.length > 0 && members.every((m) => m.isFree))
      const supportsCache = item.supportsCache || members.some((m) => m.supportsCache)
      const context =
        item.context ?? members.reduce<number | null>((max, m) => Math.max(max ?? 0, m.context ?? 0) || null, null)
      const maxOutput =
        item.maxOutput ?? members.reduce<number | null>((max, m) => Math.max(max ?? 0, m.maxOutput ?? 0) || null, null)
      const vision =
        (item.modality?.toLowerCase().includes("image") ?? false) ||
        members.some((m) => m.modality?.toLowerCase().includes("image") ?? false)
      const reasoningLevels =
        item.reasoningLevels.length > 0 ? item.reasoningLevels : [...new Set(members.flatMap((m) => m.reasoningLevels))]
      const thinkingLevels = buildThinkingLevels(reasoningLevels)

      const cheapestMember = members
        .filter((m) => m.minAskIn !== null && m.minAskOut !== null)
        .sort((a, b) => a.minAskIn! - b.minAskIn!)[0]
      const officialMember = members.find((m) => m.officialIn !== null && m.officialOut !== null)

      const effIn = item.minAskIn ?? cheapestMember?.minAskIn ?? null
      const effOut = item.minAskOut ?? cheapestMember?.minAskOut ?? null
      const offIn = item.officialIn ?? officialMember?.officialIn ?? null
      const offOut = item.officialOut ?? officialMember?.officialOut ?? null

      const price = isFree
        ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0 }
        : effIn !== null && effOut !== null
          ? makeInferHubPrice(effIn, effOut, supportsCache)
          : undefined
      const originalPrice =
        !isFree && offIn !== null && offOut !== null
          ? { input: roundPrice(offIn), output: roundPrice(offOut) }
          : undefined

      const label = item.upstreamLabel ?? cheapestMember?.upstreamLabel ?? officialMember?.upstreamLabel ?? null
      const name =
        label && item.prefix ? `${label} (${item.prefix})` : label && item.isAlias ? `${label} (auto)` : undefined

      const upstream: ModelUpstream = {
        ...(name ? { name } : {}),
        ...(context !== null ? { context } : {}),
        ...(maxOutput !== null ? { maxOutput } : {}),
        ...(vision ? { vision: true } : {}),
        ...(reasoningLevels.length > 0 ? { reasoning: true } : {}),
        ...(thinkingLevels ? { thinkingLevels } : {}),
        ...(price !== undefined ? { price, priceFrom: "list" as const } : {}),
        ...(originalPrice !== undefined ? { originalPrice } : {})
      }
      out.push({ key: item.id, upstream })
    }
    return out
  })

/** Build live candidate upstream rows for any InferHub model or alias from the catalog. */
export const inferHubUpstreamsForModel = (
  catalog: ReadonlyArray<InferHubCatalogModel>,
  modelKey: string
): { readonly isAlias: boolean; readonly upstreams: Array<InferHubUpstreamInfo> } => {
  const exact = catalog.find((m) => m.id === modelKey)
  const prefix = inferHubUpstreamPrefix(modelKey)
  const isAlias = exact ? exact.isAlias : prefix === null && !modelKey.startsWith("combo/")
  const norm = inferHubNormalizeModelName(modelKey)
  const matching = isAlias
    ? catalog.filter((m) => !m.isAlias && m.prefix !== null && inferHubNormalizeModelName(m.id) === norm)
    : exact && exact.prefix !== null
      ? [exact]
      : catalog.filter((m) => m.id === modelKey && m.prefix !== null)

  const upstreams: Array<InferHubUpstreamInfo> = matching.map((m) => ({
    modelId: m.id,
    prefix: m.prefix!,
    label: m.upstreamLabel,
    officialIn: m.officialIn,
    officialOut: m.officialOut,
    minAskIn: m.minAskIn,
    minAskOut: m.minAskOut,
    askCount: m.askCount,
    discountPct: m.isFree ? 100 : m.minAskIn !== null ? discountPercent(m.minAskIn, m.officialIn) : null,
    supportsCache: m.supportsCache
  }))
  return { isAlias, upstreams }
}

/** Read InferHub account balance, 24h & all-time spend, savings, and cache rate (`GET /v1/me/usage`). */
export const fetchInferHubUsage = (request: ListRequest): Effect.Effect<InferHubUsageSnapshot, ModelListError> =>
  Effect.gen(function* () {
    if (!request.apiKey) {
      return yield* new ModelListError({ reason: "auth", status: 401, message: "No API key configured" })
    }
    const origin = inferHubApiOrigin(request.baseUrl)
    const raw = yield* getJson(request, `${origin}/v1/me/usage?window=24h`, {
      authorization: `Bearer ${request.apiKey}`
    })
    const root = record(raw)
    if (!root) {
      return yield* new ModelListError({ reason: "parse", status: null, message: "unexpected /v1/me/usage response" })
    }
    const balance = record(root.balance)
    const win = record(root.window)
    const allTime = record(root.all_time)
    const cache = record(root.cache)
    const rawHitRate = num(cache?.hit_rate) ?? num(cache?.hitRate) ?? null
    return {
      availableUsd: num(balance?.amount_usdc) ?? null,
      windowSpendUsd: num(win?.spend_usdc) ?? null,
      allTimeSpendUsd: num(allTime?.spend_usdc) ?? null,
      allTimeSavedUsd: num(allTime?.saved_usdc) ?? num(allTime?.total_saved_usdc) ?? null,
      cacheHitRate: rawHitRate
    }
  })

/** Parse an InferHub HTTP error or in-stream SSE error event (`error.error_class`, `error.code`, `error.source`). */
export const parseInferHubErrorPayload = (status: number | null, raw: unknown): InferHubClassifiedError | null => {
  const root = record(raw)
  if (!root) return null
  const err = record(root.error)
  if (!err && root.type !== "error") return null
  const target = err ?? root
  const code = str(target.code) ?? str(target.type) ?? ""
  const errorClass = str(target.error_class) ?? ""
  const source = str(target.source) ?? null
  const message = str(target.message) ?? "InferHub request failed"
  const minIn = num(target.min_input_per_mtok) ?? num(root.min_input_per_mtok) ?? null
  const minOut = num(target.min_output_per_mtok) ?? num(root.min_output_per_mtok) ?? null
  const resolvedStatus =
    status ??
    (errorClass === "insufficient_balance" || code === "insufficient_balance"
      ? 402
      : errorClass === "price_cap_unmet" || code === "no_provider_under_bid"
        ? 422
        : errorClass === "unauthorized"
          ? 401
          : errorClass === "content_refused" || errorClass === "invalid_request"
            ? 400
            : errorClass === "rate_limit" || code === "capacity_saturated"
              ? 429
              : 503)
  return {
    status: resolvedStatus,
    code,
    errorClass,
    source,
    message,
    minInputPerMtok: minIn,
    minOutputPerMtok: minOut
  }
}

/** Detect an InferHub SSE stream error event (when strict status is off or a failure occurs mid-stream). */
export const isInferHubErrorEvent = (raw: unknown): InferHubClassifiedError | null => {
  const root = record(raw)
  if (!root) return null
  if (record(root.error) || root.type === "error") {
    return parseInferHubErrorPayload(null, root)
  }
  return null
}

/**
 * Wrap a connection's controlled fetch for InferHub requests:
 * - Sends `X-Session-Id` for prompt-cache affinity (InferHub ignores `prompt_cache_key` for routing)
 * - Sends `x-ignore-upstream` combining configured exclusions + one-off retry exclusions
 * - Sends `x-max-input-price` / `x-max-output-price` bids when configured
 * - Sends `X-InferHub-Sticky-Wait`, `X-InferHub-No-Queue`, `X-InferHub-Strict-Status`, `X-InferHub-Reasoning-Mode`
 * - Captures structured InferHub error details (`error_class`, `422 no_provider_under_bid` min asks)
 */
export const wrapInferHubFetch = (
  baseFetch: typeof fetch,
  options: {
    readonly routing: EffectiveInferHubRouting
    readonly sessionId: string | null
    readonly extraExcludePrefixes?: ReadonlyArray<string> | undefined
    readonly onError?: (err: InferHubClassifiedError) => void
  }
): typeof fetch => {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const headers = new Headers(init?.headers)
    if (options.sessionId && !headers.has("x-session-id")) {
      headers.set("x-session-id", options.sessionId)
    }
    const mergedIgnore = [
      ...new Set(
        [...options.routing.ignore, ...(options.extraExcludePrefixes ?? [])]
          .map((p) => p.trim().toLowerCase())
          .filter(Boolean)
      )
    ]
    if (mergedIgnore.length > 0) {
      headers.set("x-ignore-upstream", mergedIgnore.join(","))
    }
    if (options.routing.maxPrice?.input !== undefined) {
      headers.set("x-max-input-price", String(options.routing.maxPrice.input))
    }
    if (options.routing.maxPrice?.output !== undefined) {
      headers.set("x-max-output-price", String(options.routing.maxPrice.output))
    }
    if (options.routing.stickyWaitSeconds !== null) {
      headers.set("x-inferhub-sticky-wait", String(options.routing.stickyWaitSeconds))
    }
    if (options.routing.noQueue) {
      headers.set("x-inferhub-no-queue", "1")
    }
    if (options.routing.strictStatus) {
      headers.set("x-inferhub-strict-status", "1")
    }
    if (options.routing.reasoningMode !== "map") {
      headers.set("x-inferhub-reasoning-mode", options.routing.reasoningMode)
    }

    const response = await baseFetch(input, { ...init, headers })
    if (!response.ok) {
      const ct = (response.headers.get("content-type") ?? "").toLowerCase()
      if (ct.includes("application/json")) {
        const bodyText = await response
          .clone()
          .text()
          .catch(() => "")
        try {
          const classified = parseInferHubErrorPayload(response.status, JSON.parse(bodyText))
          if (classified) options.onError?.(classified)
        } catch {
          // ignore unparseable error body
        }
      }
    }
    return response
  }) as typeof fetch
}
