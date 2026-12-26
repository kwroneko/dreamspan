// UnoRouter protocol helpers, public catalog/group fetchers, balance/log readers,
// and HTTP-200 / SSE error & consent classifiers (spec/UNOROUTER.md §3).
import type { ModelUpstream } from "@dreamspan/shared/providers.ts"
import type { ConsentRequiredInfo } from "@dreamspan/shared/routeGuard.ts"
import {
  computeUnoRouterGroupPrice,
  discountPercent,
  UNOROUTER_DEFAULT_CACHE_READ_RATIO,
  UNOROUTER_DEFAULT_CACHE_WRITE_LONG_RATIO,
  UNOROUTER_DEFAULT_CACHE_WRITE_RATIO,
  UNOROUTER_UNITS_PER_USD,
  unoRouterApiOrigin,
  unoRouterCatalogName,
  unoRouterSupplierKey,
  type UnoRouterGroupInfo,
  type UnoRouterGroupPrice
} from "@dreamspan/shared/unorouterRouting.ts"
import { Effect } from "effect"
import { finiteNum as num, getJson, record, roundPrice, str } from "./jsonFetch.ts"
import { type ListedModel, ModelListError, type ListRequest } from "./modelLists.ts"

const bool = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined)

// --- Public catalog (`/api/pricing/catalog` + `/api/pricing`) ------------------------

export interface UnoRouterCatalogEntry {
  readonly modelName: string
  readonly vendor: string | null
  readonly isFree: boolean
  readonly online: boolean
  readonly inputPrice: number
  readonly outputPrice: number
  readonly fixedPrice: number | null
  readonly originalInputPrice: number | null
  readonly originalOutputPrice: number | null
  readonly cacheRatio: number | null
  readonly tags: ReadonlyArray<string>
  readonly supportedEndpoints: ReadonlyArray<string>
}

export interface UnoRouterModelGroupsSnapshot {
  readonly modelName: string
  readonly fetchedAt: number
  readonly isFree: boolean
  readonly online: boolean
  readonly modelRatio: number
  readonly completionRatio: number
  readonly cacheRatio: number | null
  readonly listPrice: UnoRouterGroupPrice | null
  readonly contextWindow: number | null
  readonly maxOutputTokens: number | null
  readonly isReasoning: boolean | null
  readonly supportsTools: boolean | null
  readonly supportsVision: boolean | null
  readonly supportsCache: boolean | null
  readonly groups: ReadonlyArray<UnoRouterGroupInfo>
}

export interface UnoRouterTokenUsage {
  readonly availableUsd: number | null
  readonly accountUsedUsd: number | null
  readonly keyName: string | null
  readonly keyUsedUsd: number | null
  readonly keyUnlimited: boolean | null
}

export interface UnoRouterLogEntry {
  readonly requestId: string
  readonly costUsd: number
  readonly createdAt: number
  readonly group: string | null
  readonly model: string | null
  readonly totalInput: number
  readonly cached: number
  readonly cacheWrite: number
}

/** Parse `/api/pricing/catalog` into a map keyed by `model_name`. */
export const parseUnoRouterCatalog = (raw: unknown): Map<string, UnoRouterCatalogEntry> => {
  const out = new Map<string, UnoRouterCatalogEntry>()
  const root = record(raw)
  const models = Array.isArray(root?.models) ? root.models : []
  for (const item of models) {
    const m = record(item)
    const modelName = str(m?.model_name)
    if (!m || !modelName) continue
    const isFixed = m.is_fixed_price === true
    const fixedPrice = isFixed ? (num(m.fixed_price) ?? null) : null
    const origIn = num(m.original_input_price)
    const origOut = num(m.original_output_price)
    const rawTags = m.tags
    const tags = Array.isArray(rawTags)
      ? rawTags.filter((t): t is string => typeof t === "string")
      : typeof rawTags === "string"
        ? rawTags
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        : []
    const supportedEndpoints = Array.isArray(m.supported_endpoint_types)
      ? m.supported_endpoint_types.filter((t): t is string => typeof t === "string")
      : []
    out.set(modelName, {
      modelName,
      vendor: str(m.vendor) ?? null,
      isFree: m.is_free === true,
      online: m.online !== false,
      inputPrice: num(m.input_price) ?? 0,
      outputPrice: num(m.output_price) ?? 0,
      fixedPrice,
      originalInputPrice: origIn !== undefined && origIn > 0 ? origIn : null,
      originalOutputPrice: origOut !== undefined && origOut > 0 ? origOut : null,
      cacheRatio: null,
      tags,
      supportedEndpoints
    })
  }
  return out
}

/** Merge `cache_ratio` per model from `/api/pricing` into a parsed catalog map. */
const mergeUnoRouterCacheRatios = (catalog: Map<string, UnoRouterCatalogEntry>, pricingRaw: unknown): void => {
  const root = record(pricingRaw)
  const data = Array.isArray(root?.data) ? root.data : []
  for (const item of data) {
    const m = record(item)
    const modelName = str(m?.model_name)
    const cacheRatio = num(m?.cache_ratio)
    if (!modelName || cacheRatio === undefined) continue
    const existing = catalog.get(modelName)
    if (existing) {
      catalog.set(modelName, { ...existing, cacheRatio })
    }
  }
}

/** Fetch public UnoRouter catalog + cache ratios (sends Bearer auth when configured, for gateway proxies). */
const fetchUnoRouterCatalog = (
  request: ListRequest
): Effect.Effect<Map<string, UnoRouterCatalogEntry>, ModelListError> =>
  Effect.gen(function* () {
    const origin = unoRouterApiOrigin(request.baseUrl)
    const auth = request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {}
    const rawCatalog = yield* getJson(request, `${origin}/api/pricing/catalog`, auth)
    const catalog = parseUnoRouterCatalog(rawCatalog)
    const rawPricing = yield* getJson(request, `${origin}/api/pricing`, auth).pipe(Effect.orElseSucceed(() => null))
    if (rawPricing !== null) mergeUnoRouterCacheRatios(catalog, rawPricing)
    return catalog
  })

/** Parse `/api/pricing/catalog/model?model=...` into live supplier groups and metadata. */
export const parseUnoRouterModelGroups = (
  modelKey: string,
  raw: unknown,
  fetchedAt: number
): UnoRouterModelGroupsSnapshot | null => {
  const root = record(raw)
  if (!root) return null
  const modelName = str(root.model_name) ?? unoRouterCatalogName(modelKey)
  const isFree = root.is_free === true || modelName.endsWith(":free")
  const online = root.online !== false
  const modelRatio = num(root.model_ratio) ?? 0
  const completionRatio = num(root.completion_ratio) ?? 1
  const cacheRatio = num(root.cache_ratio) ?? null

  const origIn = num(root.original_input_price)
  const origOut = num(root.original_output_price)
  const listPrice: UnoRouterGroupPrice | null =
    origIn !== undefined && origIn > 0 && origOut !== undefined && origOut >= 0
      ? {
          input: roundPrice(origIn),
          output: roundPrice(origOut),
          cacheRead: roundPrice(origIn * (cacheRatio ?? UNOROUTER_DEFAULT_CACHE_READ_RATIO)),
          cacheWrite: roundPrice(origIn * UNOROUTER_DEFAULT_CACHE_WRITE_RATIO),
          cacheWriteLong: roundPrice(origIn * UNOROUTER_DEFAULT_CACHE_WRITE_LONG_RATIO)
        }
      : modelRatio > 0 && !isFree
        ? computeUnoRouterGroupPrice({ modelRatio, completionRatio, cacheRatio, groupRatio: 1, isFree: false })
        : null

  const groupRatios = record(root.group_ratio) ?? {}
  const groupProviders = record(root.group_providers) ?? {}
  const autoChainList = Array.isArray(root.auto_chain)
    ? root.auto_chain.filter((g): g is string => typeof g === "string")
    : []
  const autoChainSet = new Set(autoChainList)
  const enabledList = Array.isArray(root.enable_groups)
    ? root.enable_groups.filter((g): g is string => typeof g === "string")
    : autoChainList

  const seen = new Set<string>()
  const groups: Array<UnoRouterGroupInfo> = []
  for (const group of enabledList) {
    if (!group || seen.has(group)) continue
    seen.add(group)
    const ratio = num(groupRatios[group])
    if (ratio === undefined) continue
    const price = computeUnoRouterGroupPrice({
      modelRatio,
      completionRatio,
      cacheRatio,
      groupRatio: ratio,
      isFree
    })
    const metaRaw = record(groupProviders[group])
    const providerMeta = metaRaw
      ? {
          ...(metaRaw.seat_country !== undefined ? { seatCountry: str(metaRaw.seat_country) ?? null } : {}),
          ...(metaRaw.prompts !== undefined ? { prompts: str(metaRaw.prompts) ?? null } : {}),
          ...(metaRaw.transfer !== undefined ? { transfer: str(metaRaw.transfer) ?? null } : {}),
          ...(typeof metaRaw.unsafe_third_country === "boolean"
            ? { unsafeThirdCountry: metaRaw.unsafe_third_country }
            : {}),
          ...(typeof metaRaw.onward_unvetted === "boolean" ? { onwardUnvetted: metaRaw.onward_unvetted } : {})
        }
      : undefined
    groups.push({
      group,
      supplierKey: unoRouterSupplierKey(group, modelName),
      ratio,
      price,
      discountPct: isFree ? null : discountPercent(price.input, listPrice?.input),
      inAutoChain: autoChainSet.has(group),
      ...(providerMeta ? { providerMeta } : {})
    })
  }
  groups.sort((a, b) => a.ratio - b.ratio || a.group.localeCompare(b.group))

  const meta = record(root.metadata)
  return {
    modelName,
    fetchedAt,
    isFree,
    online,
    modelRatio,
    completionRatio,
    cacheRatio,
    listPrice,
    contextWindow: num(meta?.contextWindow) ?? null,
    maxOutputTokens: num(meta?.maxOutputTokens) ?? null,
    isReasoning: bool(meta?.isReasoning) ?? null,
    supportsTools: bool(meta?.supportsTools) ?? null,
    supportsVision: bool(meta?.supportsVision) ?? null,
    supportsCache: bool(meta?.supportsCache) ?? null,
    groups
  }
}

/** Fetch live per-model supplier groups from UnoRouter's public catalog API. */
export const fetchUnoRouterModelGroups = (
  request: ListRequest,
  modelKey: string,
  now = Date.now()
): Effect.Effect<UnoRouterModelGroupsSnapshot, ModelListError> =>
  Effect.gen(function* () {
    const origin = unoRouterApiOrigin(request.baseUrl)
    const lookup = unoRouterCatalogName(modelKey)
    const auth = request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {}
    const raw = yield* getJson(request, `${origin}/api/pricing/catalog/model?model=${encodeURIComponent(lookup)}`, auth)
    const parsed = parseUnoRouterModelGroups(modelKey, raw, now)
    if (!parsed) {
      return yield* new ModelListError({
        reason: "parse",
        status: null,
        message: `unexpected model catalog format for ${modelKey}`
      })
    }
    return parsed
  })

const UNOROUTER_NON_CHAT_TAGS = new Set(["embedding", "tts", "stt", "rerank", "moderation", "music"])
const UNOROUTER_NON_CHAT_ENDPOINTS = new Set([
  "aihorde",
  "embedding",
  "audio",
  "video",
  "rerank",
  "moderation",
  "midjourney",
  "suno"
])

/** List UnoRouter models (`/v1/models`) enriched with public catalog prices, discounts, and capabilities. */
export const listUnoRouterModels = (request: ListRequest): Effect.Effect<Array<ListedModel>, ModelListError> =>
  Effect.gen(function* () {
    const origin = unoRouterApiOrigin(request.baseUrl)
    const modelsUrl = `${origin}/v1/models`
    const auth = request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {}
    const [rawList, catalog] = yield* Effect.all([
      getJson(request, modelsUrl, auth),
      fetchUnoRouterCatalog(request).pipe(Effect.orElseSucceed(() => new Map<string, UnoRouterCatalogEntry>()))
    ])
    const root = record(rawList)
    const data = Array.isArray(root?.data) ? root.data : null
    if (!data) {
      return yield* new ModelListError({ reason: "parse", status: null, message: "unexpected /v1/models format" })
    }
    const out: Array<ListedModel> = []
    for (const item of data) {
      const m = record(item)
      const id = str(m?.id)
      if (!m || !id) continue
      const cat = catalog.get(unoRouterCatalogName(id))
      const tags = new Set((cat?.tags ?? []).map((t) => t.toLowerCase()))
      const itemEndpoints = Array.isArray(m.supported_endpoint_types)
        ? m.supported_endpoint_types.filter((t): t is string => typeof t === "string")
        : []
      const endpoints = new Set([...(cat?.supportedEndpoints ?? []), ...itemEndpoints].map((e) => e.toLowerCase()))
      if (
        [...tags].some((t) => UNOROUTER_NON_CHAT_TAGS.has(t)) ||
        [...endpoints].some((e) => UNOROUTER_NON_CHAT_ENDPOINTS.has(e))
      ) {
        continue
      }
      const UNOROUTER_IMAGE_ONLY_NAME_RE =
        /(?:^|\/)(?:gpt-image-|dall-e-|chatgpt-image-|imagen-|flux[.-]|ideogram|recraft|seedream|nano-banana)/i
      const isImageGen =
        tags.has("image") ||
        endpoints.has("image-generation") ||
        (catalog.size === 0 && UNOROUTER_IMAGE_ONLY_NAME_RE.test(id))
      const isImageOnly = isImageGen && !tags.has("text")
      if (isImageOnly) {
        const isFreeImg = cat?.isFree === true || id.endsWith(":free")
        const perRequest = !isFreeImg && cat?.fixedPrice != null && cat.fixedPrice >= 0 ? cat.fixedPrice : undefined
        out.push({
          key: id,
          upstream: {
            imageGen: true,
            imageOnly: true,
            imageWire: "openai-images",
            ...(isFreeImg
              ? { price: { input: 0, output: 0, perRequest: 0 } }
              : perRequest !== undefined
                ? { price: { input: 0, output: 0, perRequest } }
                : {})
          }
        })
        continue
      }
      const isFree = cat?.isFree === true || id.endsWith(":free")
      const context = num(m.context_length) ?? num(m.context_window)
      const maxOutput = num(m.max_output_tokens)
      const price = isFree
        ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0 }
        : cat && cat.fixedPrice === null && (cat.inputPrice > 0 || cat.outputPrice > 0)
          ? {
              input: roundPrice(cat.inputPrice),
              output: roundPrice(cat.outputPrice),
              cacheRead: roundPrice(cat.inputPrice * (cat.cacheRatio ?? UNOROUTER_DEFAULT_CACHE_READ_RATIO)),
              cacheWrite: roundPrice(cat.inputPrice * UNOROUTER_DEFAULT_CACHE_WRITE_RATIO),
              cacheWriteLong: roundPrice(cat.inputPrice * UNOROUTER_DEFAULT_CACHE_WRITE_LONG_RATIO)
            }
          : undefined
      const originalPrice =
        !isFree && cat?.originalInputPrice != null && cat.originalOutputPrice != null
          ? { input: roundPrice(cat.originalInputPrice), output: roundPrice(cat.originalOutputPrice) }
          : undefined
      const supportedEndpoints = endpoints.size > 0 ? [...endpoints].sort() : undefined
      const upstream: ModelUpstream = {
        ...(context !== undefined ? { context } : {}),
        ...(maxOutput !== undefined ? { maxOutput } : {}),
        ...(tags.has("vision") ? { vision: true } : {}),
        ...(tags.has("tools") ? { tools: true } : {}),
        ...(tags.has("reasoning") ? { reasoning: true } : {}),
        ...(isImageGen ? { imageGen: true, imageWire: "openai-images" as const } : {}),
        ...(supportedEndpoints !== undefined ? { supportedEndpoints } : {}),
        ...(price !== undefined ? { price, priceFrom: "list" as const } : {}),
        ...(originalPrice !== undefined ? { originalPrice } : {})
      }
      out.push({ key: id, upstream })
    }
    return out
  })

// --- Balance, key pins & account log -------------------------------------------------

/** Read token & account balance using the regular API key (`GET /api/usage/token/`). */
export const fetchUnoRouterBalance = (request: ListRequest): Effect.Effect<UnoRouterTokenUsage, ModelListError> =>
  Effect.gen(function* () {
    if (!request.apiKey) {
      return yield* new ModelListError({ reason: "auth", status: 401, message: "No API key configured" })
    }
    const origin = unoRouterApiOrigin(request.baseUrl)
    const raw = yield* getJson(request, `${origin}/api/usage/token/`, {
      authorization: `Bearer ${request.apiKey}`
    })
    const root = record(raw)
    if (!root) {
      return yield* new ModelListError({ reason: "parse", status: null, message: "unexpected balance response" })
    }
    // UnoRouter may return wrapped `{ success, data: { ... } }` or direct `{ object: "token_usage", ... }`.
    const d = root.data !== undefined ? record(root.data) : root
    if (!d || root.success === false) {
      return yield* new ModelListError({
        reason: "http",
        status: null,
        message: str(root.message) ?? "balance lookup refused"
      })
    }
    const userQuota = record(d.user_quota)
    const availRaw = num(userQuota?.total_available) ?? num(d.total_available)
    const usedRaw = num(userQuota?.total_used) ?? num(d.total_used)
    const keyUsedRaw = num(d.total_used)
    return {
      availableUsd: availRaw !== undefined ? availRaw / UNOROUTER_UNITS_PER_USD : null,
      accountUsedUsd: usedRaw !== undefined ? usedRaw / UNOROUTER_UNITS_PER_USD : null,
      keyName: str(d.name) ?? null,
      keyUsedUsd: keyUsedRaw !== undefined ? keyUsedRaw / UNOROUTER_UNITS_PER_USD : null,
      keyUnlimited: bool(d.unlimited_quota) ?? null
    }
  })

/** Parse `group_mapping` JSON from a UnoRouter token object (`{ model: { groups: [...] } }` or `{ model: [...] }`). */
export const parseUnoRouterGroupMapping = (
  mappingJson: string | null | undefined
): Map<string, ReadonlyArray<string>> => {
  const out = new Map<string, ReadonlyArray<string>>()
  if (!mappingJson || !mappingJson.trim()) return out
  try {
    const parsed = record(JSON.parse(mappingJson))
    if (!parsed) return out
    for (const [model, value] of Object.entries(parsed)) {
      if (Array.isArray(value)) {
        const groups = value.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
        if (groups.length > 0) out.set(model, groups)
      } else {
        const entry = record(value)
        if (entry && entry.auto !== true && Array.isArray(entry.groups)) {
          const groups = entry.groups.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
          if (groups.length > 0) out.set(model, groups)
        }
      }
    }
  } catch {
    return out
  }
  return out
}

/** Read the current API key's server-side `group_mapping` pins (requires optional Access Token). */
export const fetchUnoRouterKeyPins = (
  request: ListRequest,
  accessToken: string
): Effect.Effect<Map<string, ReadonlyArray<string>>, ModelListError> =>
  Effect.gen(function* () {
    const usage = yield* fetchUnoRouterBalance(request)
    if (!usage.keyName) return new Map<string, ReadonlyArray<string>>()
    const origin = unoRouterApiOrigin(request.baseUrl)
    const raw = yield* getJson(request, `${origin}/api/token/?p=1&page_size=100`, {
      authorization: `Bearer ${accessToken}`
    })
    const root = record(raw)
    const data = record(root?.data)
    const items = Array.isArray(data?.items) ? data.items : Array.isArray(root?.data) ? root.data : []
    const matches = items.filter((item) => str(record(item)?.name) === usage.keyName)
    if (matches.length !== 1) return new Map<string, ReadonlyArray<string>>()
    const mapping = str(record(matches[0])?.group_mapping)
    return parseUnoRouterGroupMapping(mapping)
  })

/** Parse one page of `/api/log/self?type=2` consume entries. */
export const parseUnoRouterLogPage = (raw: unknown): Array<UnoRouterLogEntry> => {
  const root = record(raw)
  const data = record(root?.data)
  const items = Array.isArray(data?.items) ? data.items : []
  const out: Array<UnoRouterLogEntry> = []
  for (const item of items) {
    const e = record(item)
    if (!e || num(e.type) !== 2) continue
    const requestId = str(e.request_id)
    const quota = num(e.quota)
    if (!requestId || quota === undefined) continue
    let other: Record<string, unknown> | null = null
    if (typeof e.other === "string") {
      try {
        other = record(JSON.parse(e.other))
      } catch {
        other = null
      }
    }
    const totalInput = num(other?.input_tokens_total) ?? num(e.prompt_tokens) ?? 0
    const cached = num(other?.cache_tokens) ?? 0
    const cacheWrite = num(other?.cache_creation_tokens) ?? 0
    out.push({
      requestId,
      costUsd: quota / UNOROUTER_UNITS_PER_USD,
      createdAt: num(e.created_at) ?? 0,
      group: str(e.group) ?? null,
      model: str(e.model_name) ?? null,
      totalInput,
      cached,
      cacheWrite
    })
  }
  return out
}

/** Fetch recent consume log entries from `/api/log/self` (requires optional Access Token). */
export const fetchUnoRouterLogEntries = (
  request: ListRequest,
  accessToken: string,
  options?: {
    readonly requestId?: string | undefined
    readonly page?: number | undefined
    readonly pageSize?: number | undefined
  }
): Effect.Effect<Array<UnoRouterLogEntry>, ModelListError> =>
  Effect.gen(function* () {
    const origin = unoRouterApiOrigin(request.baseUrl)
    const params = new URLSearchParams({
      type: "2",
      p: String(options?.page ?? 1),
      page_size: String(options?.pageSize ?? 100)
    })
    if (options?.requestId) params.set("request_id", options.requestId)
    const raw = yield* getJson(request, `${origin}/api/log/self?${params.toString()}`, {
      authorization: `Bearer ${accessToken}`
    })
    const root = record(raw)
    if (root?.success === false) {
      return yield* new ModelListError({
        reason: "http",
        status: null,
        message: str(root.message) ?? "log fetch refused"
      })
    }
    return parseUnoRouterLogPage(raw)
  })

// --- UnoRouter error & consent classification ----------------------------------------

const googleStatusToHttp = (status: string): number | undefined => {
  switch (status.toUpperCase()) {
    case "INVALID_ARGUMENT":
    case "FAILED_PRECONDITION":
    case "OUT_OF_RANGE":
      return 400
    case "UNAUTHENTICATED":
      return 401
    case "PERMISSION_DENIED":
      return 403
    case "NOT_FOUND":
      return 404
    case "RESOURCE_EXHAUSTED":
      return 429
    case "UNAVAILABLE":
      return 503
    case "DEADLINE_EXCEEDED":
      return 504
    case "INTERNAL":
      return 500
    default:
      return undefined
  }
}

/**
 * Detect UnoRouter HTTP-200 error bodies (`{"error": { ... }}` with no choices/content/output/candidates).
 * Handles both OpenAI/new-api string error codes and Google REST numeric codes + gRPC statuses.
 * Returns synthetic HTTP status + message + code when an error body was wrapped in 200 OK.
 */
export const classifyUnoRouterHttp200Error = (
  raw: unknown
): { readonly status: number; readonly code: string; readonly message: string } | null => {
  const root = record(raw)
  if (!root) return null
  const err = record(root.error)
  if (!err) return null
  if (
    root.choices !== undefined ||
    root.content !== undefined ||
    root.output !== undefined ||
    root.candidates !== undefined
  ) {
    return null
  }
  const message = str(err.message) ?? "UnoRouter upstream error"
  const numericCode = num(err.code)
  const googleStatus = str(err.status) ?? ""
  const code =
    str(err.code) ?? str(err.type) ?? (googleStatus || (numericCode !== undefined ? String(numericCode) : ""))
  const statusMatch = /status_code=(\d{3})/.exec(message)
  const status =
    (statusMatch ? Number(statusMatch[1]) : undefined) ??
    (numericCode !== undefined && Number.isInteger(numericCode) && numericCode >= 400 && numericCode <= 599
      ? numericCode
      : undefined) ??
    (googleStatus ? googleStatusToHttp(googleStatus) : undefined) ??
    (code === "model_not_found"
      ? 404
      : code === "consent_required" || code === "consent_business" || code === "own_purpose_objected"
        ? 403
        : code === "get_channel_failed"
          ? 503
          : 502)
  return { status, code, message }
}

/** Detect an SSE JSON event that signals an UnoRouter stream error (`error` object or `finish_reason: "error"`). */
export const isUnoRouterErrorEvent = (
  raw: unknown
): {
  readonly message: string
  readonly reason: "refused" | "auth" | "unusable" | "rate_limited" | "context_overflow" | "bad_request" | "overloaded"
} | null => {
  const root = record(raw)
  if (!root) return null
  const classifyReason = (
    message: string,
    code?: string,
    numericCode?: number,
    googleStatus?: string
  ): "refused" | "auth" | "unusable" | "rate_limited" | "context_overflow" | "bad_request" | "overloaded" => {
    const lower = `${code ?? ""} ${googleStatus ?? ""} ${message}`.toLowerCase()
    if (
      lower.includes("content_filter") ||
      lower.includes("content filter") ||
      lower.includes("safety") ||
      lower.includes("prohibited_content") ||
      lower.includes("refusal") ||
      lower.includes("moderation") ||
      lower.includes("policy_violation")
    ) {
      return "refused"
    }
    if (
      lower.includes("context_length") ||
      lower.includes("context length") ||
      lower.includes("maximum context") ||
      lower.includes("exceeds the maximum number of tokens") ||
      lower.includes("input token count")
    ) {
      return "context_overflow"
    }
    if (
      numericCode === 401 ||
      numericCode === 403 ||
      googleStatus?.toUpperCase() === "UNAUTHENTICATED" ||
      googleStatus?.toUpperCase() === "PERMISSION_DENIED" ||
      lower.includes("invalid_api_key") ||
      lower.includes("unauthorized") ||
      lower.includes("status_code=401")
    ) {
      return "auth"
    }
    if (
      numericCode === 402 ||
      lower.includes("insufficient_quota") ||
      lower.includes("insufficient_balance") ||
      lower.includes("status_code=402")
    ) {
      return "unusable"
    }
    if (
      numericCode === 429 ||
      googleStatus?.toUpperCase() === "RESOURCE_EXHAUSTED" ||
      lower.includes("rate_limit") ||
      lower.includes("too many requests") ||
      lower.includes("status_code=429")
    ) {
      return "rate_limited"
    }
    if (
      numericCode === 400 ||
      numericCode === 404 ||
      googleStatus?.toUpperCase() === "INVALID_ARGUMENT" ||
      googleStatus?.toUpperCase() === "FAILED_PRECONDITION" ||
      googleStatus?.toUpperCase() === "NOT_FOUND" ||
      lower.includes("invalid_request") ||
      lower.includes("bad_request") ||
      lower.includes("status_code=400") ||
      lower.includes("status_code=404") ||
      lower.includes("model_not_found")
    ) {
      return "bad_request"
    }
    return "overloaded"
  }
  const err = record(root.error)
  if (err) {
    const numericCode = num(err.code)
    const googleStatus = str(err.status)
    const code = str(err.code) ?? str(err.type) ?? googleStatus
    const message = str(err.message) ?? code ?? "UnoRouter stream error"
    return { message, reason: classifyReason(message, code, numericCode, googleStatus) }
  }
  if (root.type === "error") {
    const inner = record(root.error)
    const numericCode = num(inner?.code)
    const googleStatus = str(inner?.status)
    const code = str(inner?.code) ?? str(inner?.type) ?? googleStatus
    const message = str(inner?.message) ?? str(root.message) ?? "UnoRouter stream error"
    return { message, reason: classifyReason(message, code, numericCode, googleStatus) }
  }
  if (Array.isArray(root.choices)) {
    for (const choice of root.choices) {
      const c = record(choice)
      if (c?.finish_reason === "error") {
        const inner = record(c.error)
        const numericCode = num(inner?.code)
        const googleStatus = str(inner?.status)
        const code = str(inner?.code) ?? str(inner?.type) ?? googleStatus
        const message = str(inner?.message) ?? "UnoRouter stream ended with finish_reason: error"
        return { message, reason: classifyReason(message, code, numericCode, googleStatus) }
      }
    }
  }
  return null
}

/** Parse UnoRouter `403 consent_required` / `consent_business` / `own_purpose_objected` errors. */
export const parseUnoRouterConsentError = (
  status: number | null,
  bodyText: string,
  modelKey: string,
  now = Date.now()
): { readonly code: string; readonly info: ConsentRequiredInfo } | null => {
  if (status !== 403 && !bodyText.includes("consent_required") && !bodyText.includes("own_purpose_objected")) {
    return null
  }
  try {
    const root = record(JSON.parse(bodyText))
    const err = record(root?.error)
    const code = str(err?.code)
    if (code !== "consent_required" && code !== "consent_business" && code !== "own_purpose_objected") {
      return null
    }
    const message = str(err?.message) ?? `Provider consent required for ${modelKey}`
    const param = str(err?.param)
    const urlMatch = /https:\/\/unorouter\.com\/consents[^\s)"]*/.exec(message)
    const url = urlMatch?.[0] ?? `https://unorouter.com/consents?model=${encodeURIComponent(modelKey)}`
    return {
      code,
      info: {
        ...(param ? { param } : {}),
        url,
        message,
        at: now
      }
    }
  } catch {
    return null
  }
}

/**
 * Wrap a connection's controlled fetch for UnoRouter requests:
 * - Injects `X-Group` when Dreamspan pins a specific supplier group
 * - Captures `x-oneapi-request-id`
 * - Reclassifies HTTP-200 JSON error bodies into real HTTP errors
 * - Detects `403 consent_required` payloads so failover / UI can surface the clickable consent link
 */
export const wrapUnoRouterFetch = (
  baseFetch: typeof fetch,
  options: {
    readonly group: string | null
    readonly modelKey: string
    readonly onRequestId?: (requestId: string) => void
    readonly onConsentRequired?: (info: ConsentRequiredInfo) => void
  }
): typeof fetch => {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const headers = new Headers(init?.headers)
    if (options.group) headers.set("x-group", options.group)
    const response = await baseFetch(input, { ...init, headers })
    const rid = response.headers.get("x-oneapi-request-id")
    if (rid && rid.trim().length > 0) options.onRequestId?.(rid.trim())

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
    if (response.status === 403) {
      const bodyText = await response
        .clone()
        .text()
        .catch(() => "")
      const consent = parseUnoRouterConsentError(403, bodyText, options.modelKey)
      if (consent) options.onConsentRequired?.(consent.info)
      return response
    }
    // Catch UnoRouter HTTP-200 wrapped JSON errors (never buffer SSE streams here).
    if (response.ok && contentType.includes("application/json")) {
      const bodyText = await response
        .clone()
        .text()
        .catch(() => "")
      try {
        const parsed = JSON.parse(bodyText)
        const wrapped = classifyUnoRouterHttp200Error(parsed)
        if (wrapped) {
          if (wrapped.status === 403) {
            const consent = parseUnoRouterConsentError(403, bodyText, options.modelKey)
            if (consent) options.onConsentRequired?.(consent.info)
          }
          const errHeaders = new Headers(response.headers)
          errHeaders.set("content-type", "application/json")
          return new Response(bodyText, {
            status: wrapped.status,
            statusText: wrapped.code || "Upstream Error",
            headers: errHeaders
          })
        }
      } catch {
        // Valid non-error or unparseable JSON; pass through unchanged.
      }
    }
    return response
  }) as typeof fetch
}
