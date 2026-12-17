// NagaAI (naga.ac) protocol helpers, model/pricing listing, balance & activity readers,
// request routing payload/header helpers, and dropped-tool header capture.
import type { ModelUpstream, Price } from "@dreamspan/shared/providers.ts"
import { buildNagaRoutingPayload, nagaApiOrigin, type EffectiveNagaRouting } from "@dreamspan/shared/nagaRouting.ts"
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

export interface NagaCatalogModel {
  readonly id: string
  readonly displayName: string | null
  readonly availability: string | null
  readonly context: number | null
  readonly vision: boolean
  readonly tools: boolean
  readonly reasoning: boolean
  readonly imageGen: boolean
  readonly imageOnly: boolean
  readonly price: Price | null
  readonly maxPrice: { readonly input: number; readonly output: number } | null
}

export interface NagaAccountBalanceSnapshot {
  readonly availableUsd: number | null
  readonly recentSpendUsd: number | null
  readonly recentRequests: number | null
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

/** Parse NagaAI's `pricing[]` array (USD per token decimal strings) into Dreamspan's per-1M `Price`. */
export const parseNagaModelPricing = (
  rawPricing: unknown
): { readonly price: Price | null; readonly maxPrice: { readonly input: number; readonly output: number } | null } => {
  if (!Array.isArray(rawPricing)) {
    const obj = record(rawPricing)
    if (!obj) return { price: null, maxPrice: null }
    const pIn = num(obj.prompt)
    const pOut = num(obj.completion)
    if (pIn === undefined || pOut === undefined || pIn < 0 || pOut < 0) return { price: null, maxPrice: null }
    const pRead = num(obj.input_cache_read)
    const pWrite = num(obj.input_cache_write)
    return {
      price: {
        input: roundPrice(pIn * 1_000_000),
        output: roundPrice(pOut * 1_000_000),
        ...(pRead !== undefined && pRead >= 0 ? { cacheRead: roundPrice(pRead * 1_000_000) } : {}),
        ...(pWrite !== undefined && pWrite >= 0 ? { cacheWrite: roundPrice(pWrite * 1_000_000) } : {})
      },
      maxPrice: null
    }
  }
  let input: number | undefined
  let output: number | undefined
  let cacheRead: number | undefined
  let cacheWrite: number | undefined
  let cacheWriteLong: number | undefined
  let maxInput: number | undefined
  let maxOutput: number | undefined

  for (const item of rawPricing) {
    const p = record(item)
    if (!p) continue
    const cond = record(p.conditions)
    if (cond && Object.keys(cond).length > 0) continue
    const meter = str(p.meter)
    const unit = str(p.unit)
    if (unit && unit !== "token") continue
    const val = num(p.price)
    const maxVal = num(p.max_price)
    if (val === undefined || val < 0) continue
    const perM = roundPrice(val * 1_000_000)
    const maxPerM = maxVal !== undefined && maxVal >= 0 ? roundPrice(maxVal * 1_000_000) : undefined

    if (meter === "input_token") {
      input = perM
      if (maxPerM !== undefined) maxInput = maxPerM
    } else if (meter === "input_text_token" && input === undefined) {
      input = perM
      if (maxPerM !== undefined && maxInput === undefined) maxInput = maxPerM
    } else if (meter === "output_token") {
      output = perM
      if (maxPerM !== undefined) maxOutput = maxPerM
    } else if (meter === "output_text_token" && output === undefined) {
      output = perM
      if (maxPerM !== undefined && maxOutput === undefined) maxOutput = maxPerM
    } else if (meter === "token") {
      if (input === undefined) input = perM
      if (output === undefined) output = perM
    } else if (meter === "cached_input_token") {
      cacheRead = perM
    } else if (meter === "cache_write_input_token") {
      cacheWrite = perM
    } else if (meter === "cache_write_1h_input_token") {
      cacheWriteLong = perM
    }
  }

  const price: Price | null =
    input !== undefined && output !== undefined
      ? {
          input,
          output,
          ...(cacheRead !== undefined ? { cacheRead } : {}),
          ...(cacheWrite !== undefined ? { cacheWrite } : {}),
          ...(cacheWriteLong !== undefined ? { cacheWriteLong } : {})
        }
      : null
  const maxPrice = maxInput !== undefined && maxOutput !== undefined ? { input: maxInput, output: maxOutput } : null
  return { price, maxPrice }
}

const NAGA_NON_CHAT_KINDS = new Set(["video", "audio", "embedding", "moderation", "rerank"])
const NAGA_NON_TEXT_OUTPUTS = new Set(["video", "audio"])

/** Parse NagaAI's `GET /v1/models` response into structured catalog records. */
const parseNagaModels = (raw: unknown): Array<NagaCatalogModel> => {
  const root = record(raw)
  const data = Array.isArray(root?.data) ? root.data : null
  if (!data) return []
  const out: Array<NagaCatalogModel> = []
  for (const item of data) {
    const m = record(item)
    const id = str(m?.id)
    if (!m || !id) continue
    const kinds = Array.isArray(m.kinds) ? m.kinds.filter((k): k is string => typeof k === "string") : []
    const lowerKinds = kinds.map((k) => k.toLowerCase())
    if (lowerKinds.some((k) => NAGA_NON_CHAT_KINDS.has(k))) continue
    const availability = str(record(m.availability)?.status) ?? null
    if (availability === "not_yet_served") continue

    const operations = Array.isArray(m.operations)
      ? m.operations.map(record).filter((o): o is Record<string, unknown> => o !== null)
      : []
    const chatOp = operations.find((op) => op.operation === "chat" || op.kind === "chat") ?? operations[0]
    const limits = record(chatOp?.limits)
    const params = record(chatOp?.parameters)
    const arch = record(m.architecture)
    const inputModalities = Array.isArray(arch?.input_modalities)
      ? arch.input_modalities.filter((v): v is string => typeof v === "string")
      : []
    const outputModalities = Array.isArray(arch?.output_modalities)
      ? arch.output_modalities.filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase())
      : []
    if (outputModalities.some((v) => NAGA_NON_TEXT_OUTPUTS.has(v))) continue
    // On NagaAI, image-generation models (e.g. nano-banana, gpt-image) are listed with
    // `output_modalities: ["text", "image"]` and are intentionally kept out of text chat pickers
    // (`imageOnly: true`) while exposed as image-generation models.
    const isImageGen = lowerKinds.includes("image") || outputModalities.includes("image")
    const isTextOnlyChat =
      !isImageGen &&
      (lowerKinds.length === 0 || lowerKinds.includes("chat")) &&
      (outputModalities.length === 0 || outputModalities.includes("text"))
    if (!isTextOnlyChat && !isImageGen) continue

    const { price, maxPrice } = parseNagaModelPricing(Array.isArray(m.pricing) ? m.pricing : m.naga_pricing)
    out.push({
      id,
      displayName: str(m.display_name) ?? null,
      availability,
      context: num(limits?.context_window) ?? null,
      vision: inputModalities.includes("image"),
      tools: params?.tools !== undefined,
      reasoning: params?.reasoning_effort !== undefined,
      imageGen: isImageGen,
      imageOnly: isImageGen,
      price,
      maxPrice
    })
  }
  return out
}

/** Fetch NagaAI's model catalog (`GET /v1/models`). */
export const fetchNagaCatalog = (
  request: ListRequest,
  supportedEndpoint?: "chat.completions" | "messages" | "responses"
): Effect.Effect<ReadonlyArray<NagaCatalogModel>, ModelListError> =>
  Effect.gen(function* () {
    const origin = nagaApiOrigin(request.baseUrl)
    const auth: Record<string, string> = {
      ...(request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {}),
      ...(supportedEndpoint ? { "x-naga-supported-endpoint": supportedEndpoint } : {})
    }
    const raw = yield* getJson(request, `${origin}/v1/models`, auth)
    const root = record(raw)
    if (!Array.isArray(root?.data)) {
      return yield* new ModelListError({ reason: "parse", status: null, message: "unexpected /v1/models format" })
    }
    return parseNagaModels(raw)
  })

/** List NagaAI chat models with live pricing, context windows, and capabilities. */
export const listNagaModels = (
  request: ListRequest,
  supportedEndpoint?: "chat.completions" | "messages" | "responses"
): Effect.Effect<Array<ListedModel>, ModelListError> =>
  Effect.gen(function* () {
    const catalog = yield* fetchNagaCatalog(request, supportedEndpoint)
    return catalog.map((m): ListedModel => {
      const upstream: ModelUpstream = {
        ...(m.displayName ? { name: m.displayName } : {}),
        ...(m.context !== null ? { context: m.context } : {}),
        ...(m.vision ? { vision: true } : {}),
        ...(m.tools ? { tools: true } : {}),
        ...(m.reasoning ? { reasoning: true } : {}),
        ...(m.imageGen ? { imageGen: true, imageWire: "openai-images" as const } : {}),
        ...(m.imageOnly ? { imageOnly: true } : {}),
        ...(m.price !== null ? { price: m.price, priceFrom: "list" as const } : {}),
        ...(m.maxPrice !== null && m.price !== null && m.maxPrice.input > m.price.input
          ? { originalPrice: m.maxPrice }
          : {})
      }
      return { key: m.id, upstream }
    })
  })

/** Read NagaAI account balance & 7-day activity using the optional Provisioning Key. */
export const fetchNagaBalance = (
  request: ListRequest,
  provisioningKey: string
): Effect.Effect<NagaAccountBalanceSnapshot, ModelListError> =>
  Effect.gen(function* () {
    const origin = nagaApiOrigin(request.baseUrl)
    const auth = { authorization: `Bearer ${provisioningKey}` }
    const rawBalance = yield* getJson(request, `${origin}/v1/account/balance`, auth)
    const balanceRoot = record(rawBalance)
    const availableUsd = num(balanceRoot?.balance) ?? null

    const rawActivity = yield* getJson(request, `${origin}/v1/account/activity?days=7`, auth).pipe(
      Effect.orElseSucceed(() => null)
    )
    const actRoot = record(rawActivity)
    let recentSpendUsd: number | null = null
    let recentRequests: number | null = null
    if (actRoot) {
      const totals = record(actRoot.total_stats) ?? record(actRoot.totals) ?? record(actRoot.summary) ?? actRoot
      recentSpendUsd = num(totals.total_cost) ?? num(totals.cost) ?? num(totals.spend) ?? null
      recentRequests = num(totals.total_requests) ?? num(totals.requests) ?? null
      const rows = Array.isArray(actRoot.daily_stats)
        ? actRoot.daily_stats
        : Array.isArray(actRoot.data)
          ? actRoot.data
          : null
      if ((recentSpendUsd === null || recentRequests === null) && rows) {
        let sumCost = 0
        let sumReqs = 0
        let sawCost = false
        let sawReqs = false
        for (const row of rows) {
          const r = record(row)
          const c = num(r?.total_cost) ?? num(r?.cost)
          const q = num(r?.total_requests) ?? num(r?.requests)
          if (c !== undefined) {
            sumCost += c
            sawCost = true
          }
          if (q !== undefined) {
            sumReqs += q
            sawReqs = true
          }
        }
        if (recentSpendUsd === null && sawCost) recentSpendUsd = roundPrice(sumCost)
        if (recentRequests === null && sawReqs) recentRequests = sumReqs
      }
    }
    return { availableUsd, recentSpendUsd, recentRequests }
  })

/** Inject NagaAI's `routing` object into a Chat Completions, Messages, or Responses payload. */
export const applyNagaRoutingPayload = (
  payload: Record<string, unknown>,
  routing: EffectiveNagaRouting
): Record<string, unknown> => {
  const existing = record(payload.routing)
  const wireRouting = buildNagaRoutingPayload(routing)
  return {
    ...payload,
    routing: existing ? { ...wireRouting, ...existing } : wireRouting
  }
}

/**
 * Wrap a connection's controlled fetch for NagaAI requests:
 * - Sends `x-naga-routing-strategy` header (fallback if body routing is absent)
 * - Captures `x-request-id`, `x-naga-routing-strategy`, and `x-naga-dropped-tools` response headers
 */
export const wrapNagaFetch = (
  baseFetch: typeof fetch,
  options: {
    readonly routing: EffectiveNagaRouting
    readonly onRequestId?: (requestId: string) => void
    readonly onDroppedTools?: (tools: ReadonlyArray<string>) => void
  }
): typeof fetch => {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const headers = new Headers(init?.headers)
    if (!headers.has("x-naga-routing-strategy")) {
      headers.set("x-naga-routing-strategy", options.routing.strategy)
    }
    const response = await baseFetch(input, { ...init, headers })
    const rid = response.headers.get("x-request-id")
    if (rid && rid.trim().length > 0) options.onRequestId?.(rid.trim())
    const dropped = response.headers.get("x-naga-dropped-tools")
    if (dropped && dropped.trim().length > 0) {
      const list = dropped
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
      if (list.length > 0) options.onDroppedTools?.(list)
    }
    return response
  }) as typeof fetch
}
