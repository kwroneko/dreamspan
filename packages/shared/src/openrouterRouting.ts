// Two-layer OpenRouter provider routing (spec/OPENROUTER-ROUTING.md): connection-level defaults
// combined with explicit per-model overrides, endpoint eligibility evaluation, and ST display-name
// normalization. Pure logic shared across server, database workers, and client.
import { Schema } from "effect"
import { parseUrl } from "./url.ts"

const OPENROUTER_SORTS = ["price", "throughput", "latency"] as const
export const OpenRouterSort = Schema.Literals(OPENROUTER_SORTS)
export type OpenRouterSort = typeof OpenRouterSort.Type

export const OPENROUTER_QUANTIZATIONS = [
  "bf16",
  "fp16",
  "fp32",
  "fp8",
  "mxfp8",
  "fp6",
  "fp4",
  "mxfp4",
  "nvfp4",
  "int8",
  "int4",
  "unknown"
] as const
export const OpenRouterQuantization = Schema.Literals(OPENROUTER_QUANTIZATIONS)
export type OpenRouterQuantization = typeof OpenRouterQuantization.Type

export const OPENROUTER_PERCENTILES = ["p50", "p75", "p90", "p99"] as const
export type OpenRouterPercentile = (typeof OPENROUTER_PERCENTILES)[number]

export const OpenRouterMaxPrice = Schema.Struct({
  prompt: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  completion: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  image: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  request: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))
})
export type OpenRouterMaxPrice = typeof OpenRouterMaxPrice.Type

const OpenRouterPercentileCutoffs = Schema.Struct({
  p50: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  p75: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  p90: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  p99: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))
})
type OpenRouterPercentileCutoffs = typeof OpenRouterPercentileCutoffs.Type

export const OpenRouterThreshold = Schema.Union([
  Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  OpenRouterPercentileCutoffs
])
export type OpenRouterThreshold = typeof OpenRouterThreshold.Type

const OpenRouterDataCollection = Schema.Literals(["allow", "deny"])
type OpenRouterDataCollection = typeof OpenRouterDataCollection.Type

export const OpenRouterIgnoreMode = Schema.Literals(["extend", "replace"])
export type OpenRouterIgnoreMode = typeof OpenRouterIgnoreMode.Type

/** Connection-level OpenRouter routing defaults (stored in `ProviderSettings.routing`). */
export const OpenRouterRouting = Schema.Struct({
  only: Schema.optionalKey(Schema.Array(Schema.String)),
  ignore: Schema.optionalKey(Schema.Array(Schema.String)),
  order: Schema.optionalKey(Schema.Array(Schema.String)),
  allow_fallbacks: Schema.optionalKey(Schema.Boolean),
  sort: Schema.optionalKey(OpenRouterSort),
  zdr: Schema.optionalKey(Schema.Boolean),
  data_collection: Schema.optionalKey(OpenRouterDataCollection),
  quantizations: Schema.optionalKey(Schema.Array(OpenRouterQuantization)),
  max_price: Schema.optionalKey(OpenRouterMaxPrice),
  preferred_min_throughput: Schema.optionalKey(OpenRouterThreshold),
  preferred_max_latency: Schema.optionalKey(OpenRouterThreshold),
  require_parameters: Schema.optionalKey(Schema.Boolean),
  enforce_distillable_text: Schema.optionalKey(Schema.Boolean),
  extra: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})
export type OpenRouterRouting = typeof OpenRouterRouting.Type

/** One entry from OpenRouter's `GET /api/v1/providers` catalog. */
export class OpenRouterProviderCatalogEntry extends Schema.Class<OpenRouterProviderCatalogEntry>(
  "OpenRouterProviderCatalogEntry"
)({
  slug: Schema.String,
  name: Schema.String,
  privacyPolicyUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  termsOfServiceUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  statusPageUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  headquarters: Schema.optionalKey(Schema.NullOr(Schema.String)),
  datacenters: Schema.optionalKey(Schema.Array(Schema.String))
}) {}

/** Known structured keys on `ModelSettings.routing` (plus Dreamspan-internal `ignoreMode`). */
export const OPENROUTER_ROUTING_KEYS = new Set([
  "only",
  "ignore",
  "ignoreMode",
  "order",
  "allow_fallbacks",
  "sort",
  "zdr",
  "data_collection",
  "quantizations",
  "max_price",
  "preferred_min_throughput",
  "preferred_max_latency",
  "require_parameters",
  "enforce_distillable_text",
  "extra"
])

type RoutingFieldSource = "model" | "connection" | "default"

interface RoutingConflict {
  readonly list: "only" | "order"
  readonly slug: string
  readonly ignoredBy: "connection" | "model" | "both"
  readonly ignoredSlug: string
}

interface EffectiveOpenRouterRouting {
  readonly only?: ReadonlyArray<string>
  readonly ignore?: ReadonlyArray<string>
  readonly order?: ReadonlyArray<string>
  readonly allow_fallbacks?: boolean
  readonly sort?: OpenRouterSort
  readonly zdr?: boolean
  readonly data_collection?: OpenRouterDataCollection
  readonly quantizations?: ReadonlyArray<OpenRouterQuantization>
  readonly max_price?: OpenRouterMaxPrice
  readonly preferred_min_throughput?: OpenRouterThreshold
  readonly preferred_max_latency?: OpenRouterThreshold
  readonly require_parameters?: boolean
  readonly enforce_distillable_text?: boolean
  readonly extra?: Readonly<Record<string, unknown>>
}

export interface MergedOpenRouterRouting {
  /** Clean OpenRouter `provider` request body object, or undefined when empty. */
  readonly wire: Readonly<Record<string, unknown>> | undefined
  /** Resolved effective policy values (after merging connection defaults and model overrides). */
  readonly effective: EffectiveOpenRouterRouting
  /** Which layer supplied each field. */
  readonly provenance: {
    readonly only: RoutingFieldSource
    readonly ignore: RoutingFieldSource
    readonly order: RoutingFieldSource
    readonly allow_fallbacks: RoutingFieldSource
    readonly sort: RoutingFieldSource
    readonly zdr: RoutingFieldSource
    readonly data_collection: RoutingFieldSource
    readonly quantizations: RoutingFieldSource
    readonly max_price: RoutingFieldSource
    readonly preferred_min_throughput: RoutingFieldSource
    readonly preferred_max_latency: RoutingFieldSource
    readonly require_parameters: RoutingFieldSource
    readonly enforce_distillable_text: RoutingFieldSource
  }
  /** Active blocklist conflicts where `only` or `order` names a provider blocked by `ignore`. */
  readonly conflicts: ReadonlyArray<RoutingConflict>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Normalize a provider routing slug (`DeepInfra/FP8` → `deepinfra/fp8`). */
const normalizeRoutingSlug = (slug: string): string => slug.trim().toLowerCase()

/** Base provider slug without variant/region/tier suffix (`deepinfra/fp8` → `deepinfra`). */
export const baseProviderSlug = (slug: string): string => normalizeRoutingSlug(slug).split("/")[0]!

const cleanSlugs = (value: unknown): ReadonlyArray<string> | undefined => {
  if (!Array.isArray(value)) return undefined
  const out: Array<string> = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== "string") continue
    const trimmed = entry.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

const cleanQuantizations = (value: unknown): ReadonlyArray<OpenRouterQuantization> | undefined => {
  if (!Array.isArray(value)) return undefined
  const out: Array<OpenRouterQuantization> = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== "string") continue
    const lower = entry.trim().toLowerCase() as OpenRouterQuantization
    if ((OPENROUTER_QUANTIZATIONS as ReadonlyArray<string>).includes(lower) && !seen.has(lower)) {
      seen.add(lower)
      out.push(lower)
    }
  }
  return out
}

const cleanMaxPrice = (value: unknown): OpenRouterMaxPrice | undefined => {
  if (!isRecord(value)) return undefined
  const out: Record<string, number> = {}
  for (const key of ["prompt", "completion", "image", "request"] as const) {
    const n = value[key]
    if (typeof n === "number" && Number.isFinite(n) && n >= 0) out[key] = n
  }
  return Object.keys(out).length > 0 ? (out as OpenRouterMaxPrice) : undefined
}

const cleanThreshold = (value: unknown): OpenRouterThreshold | undefined => {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value
  if (!isRecord(value)) return undefined
  const out: Record<string, number> = {}
  for (const key of OPENROUTER_PERCENTILES) {
    const n = value[key]
    if (typeof n === "number" && Number.isFinite(n) && n >= 0) out[key] = n
  }
  return Object.keys(out).length > 0 ? (out as OpenRouterPercentileCutoffs) : undefined
}

const cleanSort = (value: unknown): OpenRouterSort | "default" | undefined => {
  if (value === "default") return "default"
  if (typeof value === "string" && (OPENROUTER_SORTS as ReadonlyArray<string>).includes(value))
    return value as OpenRouterSort
  return undefined
}

const cleanDataCollection = (value: unknown): OpenRouterDataCollection | undefined =>
  value === "allow" || value === "deny" ? value : undefined

const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "")

const SERVICE_TIER_SEGMENTS = new Set(["priority", "fast", "turbo", "flex"])

const hasExplicitTier = (slug: string) => {
  const parts = normalizeRoutingSlug(slug).split("/")
  return parts.length > 1 && SERVICE_TIER_SEGMENTS.has(parts[parts.length - 1]!)
}

/**
 * Whether an OpenRouter routing slug (`only`/`order`/`ignore` entry) matches an endpoint.
 * Follows OpenRouter's prefix rule (`provider[/variant][/region][/tier]`): dropping a trailing
 * segment matches every endpoint with that prefix, except dropping a service tier does not match
 * a tier endpoint unless the tier is named explicitly.
 */
export const slugMatchesEndpoint = (
  ruleSlug: string,
  endpointTag: string,
  endpointName?: string,
  serviceTier?: string | null
): boolean => {
  const rule = normalizeRoutingSlug(ruleSlug)
  const tag = normalizeRoutingSlug(endpointTag)
  if (!rule || !tag) return false
  if (tag === rule) return true
  const isTiered = Boolean(serviceTier && serviceTier !== "default")
  if (tag.startsWith(`${rule}/`)) {
    if (isTiered && !hasExplicitTier(rule)) return false
    return true
  }
  if (!rule.includes("/")) {
    if (isTiered) return false
    if (squash(baseProviderSlug(tag)) === squash(rule)) return true
    if (endpointName && squash(endpointName) === squash(rule)) return true
  }
  return false
}

/** Whether two routing slugs overlap (either identical, or one is a prefix of the other). */
const slugBlockedBy = (candidate: string, ignored: string): boolean => {
  const c = normalizeRoutingSlug(candidate)
  const ig = normalizeRoutingSlug(ignored)
  if (!c || !ig) return false
  if (c === ig || c.startsWith(`${ig}/`)) return true
  if (!ig.includes("/") && squash(baseProviderSlug(c)) === squash(ig)) return true
  return false
}

/** Per OpenRouter docs, `fp4` includes `mxfp4` and `nvfp4`, and `fp8` includes `mxfp8`. */
export const quantizationMatches = (allowed: ReadonlyArray<string>, quantization: string | undefined): boolean => {
  const q = (quantization ?? "unknown").trim().toLowerCase()
  for (const item of allowed) {
    const a = item.trim().toLowerCase()
    if (a === q) return true
    if (a === "fp4" && (q === "mxfp4" || q === "nvfp4")) return true
    if (a === "fp8" && q === "mxfp8") return true
  }
  return false
}

const extraOf = (record: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> => {
  if (!record) return {}
  const out: Record<string, unknown> = {}
  if (isRecord(record.extra)) {
    for (const [k, v] of Object.entries(record.extra)) if (v !== undefined) out[k] = v
  }
  for (const [k, v] of Object.entries(record)) {
    if (!OPENROUTER_ROUTING_KEYS.has(k) && v !== undefined) out[k] = v
  }
  return out
}

/**
 * Combines connection-level OpenRouter routing defaults with model-level overrides into
 * the clean wire `provider` object, per-field provenance, and explicit conflict diagnostics.
 * Never silently mutates `ignore` — conflicts between `only`/`order` and `ignore` are reported.
 */
export const mergeOpenRouterRouting = (
  connectionRouting: OpenRouterRouting | Readonly<Record<string, unknown>> | undefined,
  modelRouting: Readonly<Record<string, unknown>> | undefined
): MergedOpenRouterRouting => {
  const conn = (connectionRouting ?? {}) as Readonly<Record<string, unknown>>
  const mod = modelRouting ?? {}
  const has = (key: string) => Object.hasOwn(mod, key) && mod[key] !== undefined

  // --- only ---
  const connOnly = cleanSlugs(conn.only)
  let only: ReadonlyArray<string> | undefined
  let onlySource: RoutingFieldSource = "default"
  if (has("only")) {
    if (mod.only === null) {
      only = undefined
      onlySource = "model"
    } else {
      const m = cleanSlugs(mod.only)
      only = m && m.length > 0 ? m : undefined
      onlySource = "model"
    }
  } else if (connOnly && connOnly.length > 0) {
    only = connOnly
    onlySource = "connection"
  }

  // --- order ---
  const connOrder = cleanSlugs(conn.order)
  let order: ReadonlyArray<string> | undefined
  let orderSource: RoutingFieldSource = "default"
  if (has("order")) {
    if (mod.order === null) {
      order = undefined
      orderSource = "model"
    } else {
      const m = cleanSlugs(mod.order)
      order = m && m.length > 0 ? m : undefined
      orderSource = "model"
    }
  } else if (connOrder && connOrder.length > 0) {
    order = connOrder
    orderSource = "connection"
  }

  // --- ignore (explicit extend vs replace) ---
  const connIgnore = cleanSlugs(conn.ignore) ?? []
  const modIgnore = cleanSlugs(mod.ignore) ?? []
  const ignoreMode: OpenRouterIgnoreMode = mod.ignoreMode === "replace" ? "replace" : "extend"
  let ignore: ReadonlyArray<string> | undefined
  let ignoreSource: RoutingFieldSource = "default"
  if (ignoreMode === "replace") {
    ignore = modIgnore.length > 0 ? modIgnore : undefined
    ignoreSource = "model"
  } else {
    const merged = cleanSlugs([...connIgnore, ...modIgnore]) ?? []
    ignore = merged.length > 0 ? merged : undefined
    ignoreSource = modIgnore.length > 0 ? "model" : connIgnore.length > 0 ? "connection" : "default"
  }

  // --- allow_fallbacks ---
  let allowFallbacks: boolean | undefined
  let allowFallbacksSource: RoutingFieldSource = "default"
  if (has("allow_fallbacks")) {
    allowFallbacks = typeof mod.allow_fallbacks === "boolean" ? mod.allow_fallbacks : undefined
    allowFallbacksSource = "model"
  } else if (typeof conn.allow_fallbacks === "boolean") {
    allowFallbacks = conn.allow_fallbacks
    allowFallbacksSource = "connection"
  }

  // --- sort ---
  let sort: OpenRouterSort | undefined
  let sortSource: RoutingFieldSource = "default"
  if (has("sort")) {
    const s = mod.sort === null ? "default" : cleanSort(mod.sort)
    sort = s === "default" ? undefined : s
    sortSource = "model"
  } else {
    const s = cleanSort(conn.sort)
    if (s && s !== "default") {
      sort = s
      sortSource = "connection"
    }
  }

  // --- zdr ---
  let zdr: boolean | undefined
  let zdrSource: RoutingFieldSource = "default"
  if (has("zdr")) {
    zdr = mod.zdr === true ? true : undefined
    zdrSource = "model"
  } else if (conn.zdr === true) {
    zdr = true
    zdrSource = "connection"
  }

  // --- data_collection ---
  let dataCollection: OpenRouterDataCollection | undefined
  let dataCollectionSource: RoutingFieldSource = "default"
  if (has("data_collection")) {
    const dc = cleanDataCollection(mod.data_collection)
    dataCollection = dc === "deny" ? "deny" : undefined
    dataCollectionSource = "model"
  } else if (conn.data_collection === "deny") {
    dataCollection = "deny"
    dataCollectionSource = "connection"
  }

  // --- quantizations ---
  const connQuants = cleanQuantizations(conn.quantizations)
  let quantizations: ReadonlyArray<OpenRouterQuantization> | undefined
  let quantSource: RoutingFieldSource = "default"
  if (has("quantizations")) {
    if (mod.quantizations === null) {
      quantizations = undefined
      quantSource = "model"
    } else {
      const m = cleanQuantizations(mod.quantizations)
      quantizations = m && m.length > 0 ? m : undefined
      quantSource = "model"
    }
  } else if (connQuants && connQuants.length > 0) {
    quantizations = connQuants
    quantSource = "connection"
  }

  // --- max_price ---
  const connMaxPrice = cleanMaxPrice(conn.max_price)
  let maxPrice: OpenRouterMaxPrice | undefined
  let maxPriceSource: RoutingFieldSource = "default"
  if (has("max_price")) {
    maxPrice = mod.max_price === null ? undefined : cleanMaxPrice(mod.max_price)
    maxPriceSource = "model"
  } else if (connMaxPrice) {
    maxPrice = connMaxPrice
    maxPriceSource = "connection"
  }

  // --- preferred_min_throughput ---
  const connMinThroughput = cleanThreshold(conn.preferred_min_throughput)
  let minThroughput: OpenRouterThreshold | undefined
  let minThroughputSource: RoutingFieldSource = "default"
  if (has("preferred_min_throughput")) {
    minThroughput = mod.preferred_min_throughput === null ? undefined : cleanThreshold(mod.preferred_min_throughput)
    minThroughputSource = "model"
  } else if (connMinThroughput !== undefined) {
    minThroughput = connMinThroughput
    minThroughputSource = "connection"
  }

  // --- preferred_max_latency ---
  const connMaxLatency = cleanThreshold(conn.preferred_max_latency)
  let maxLatency: OpenRouterThreshold | undefined
  let maxLatencySource: RoutingFieldSource = "default"
  if (has("preferred_max_latency")) {
    maxLatency = mod.preferred_max_latency === null ? undefined : cleanThreshold(mod.preferred_max_latency)
    maxLatencySource = "model"
  } else if (connMaxLatency !== undefined) {
    maxLatency = connMaxLatency
    maxLatencySource = "connection"
  }

  // --- require_parameters ---
  let requireParameters: boolean | undefined
  let requireParametersSource: RoutingFieldSource = "default"
  if (has("require_parameters")) {
    requireParameters = mod.require_parameters === true ? true : undefined
    requireParametersSource = "model"
  } else if (conn.require_parameters === true) {
    requireParameters = true
    requireParametersSource = "connection"
  }

  // --- enforce_distillable_text ---
  let enforceDistillable: boolean | undefined
  let enforceDistillableSource: RoutingFieldSource = "default"
  if (has("enforce_distillable_text")) {
    enforceDistillable = mod.enforce_distillable_text === true ? true : undefined
    enforceDistillableSource = "model"
  } else if (conn.enforce_distillable_text === true) {
    enforceDistillable = true
    enforceDistillableSource = "connection"
  }

  // --- extra passthrough fields ---
  const mergedExtra = { ...extraOf(conn), ...extraOf(mod) }
  const extra = Object.keys(mergedExtra).length > 0 ? mergedExtra : undefined

  // --- conflicts: only/order entry blocked by effective ignore ---
  const conflicts: Array<RoutingConflict> = []
  if (ignore && ignore.length > 0) {
    const checkList = (list: "only" | "order", slugs: ReadonlyArray<string> | undefined) => {
      if (!slugs) return
      for (const slug of slugs) {
        const hit = ignore.find((ig) => slugBlockedBy(slug, ig))
        if (!hit) continue
        const fromConn = ignoreMode === "extend" && connIgnore.some((ig) => slugBlockedBy(slug, ig))
        const fromMod = modIgnore.some((ig) => slugBlockedBy(slug, ig))
        conflicts.push({
          list,
          slug,
          ignoredBy: fromConn && fromMod ? "both" : fromConn ? "connection" : "model",
          ignoredSlug: hit
        })
      }
    }
    checkList("only", only)
    checkList("order", order)
  }

  const effective: EffectiveOpenRouterRouting = {
    ...(only ? { only } : {}),
    ...(ignore ? { ignore } : {}),
    ...(order ? { order } : {}),
    ...(allowFallbacks !== undefined ? { allow_fallbacks: allowFallbacks } : {}),
    ...(sort ? { sort } : {}),
    ...(zdr ? { zdr } : {}),
    ...(dataCollection ? { data_collection: dataCollection } : {}),
    ...(quantizations ? { quantizations } : {}),
    ...(maxPrice ? { max_price: maxPrice } : {}),
    ...(minThroughput !== undefined ? { preferred_min_throughput: minThroughput } : {}),
    ...(maxLatency !== undefined ? { preferred_max_latency: maxLatency } : {}),
    ...(requireParameters ? { require_parameters: requireParameters } : {}),
    ...(enforceDistillable ? { enforce_distillable_text: enforceDistillable } : {}),
    ...(extra ? { extra } : {})
  }

  // Build exact wire `provider` payload (only non-default fields OpenRouter expects).
  const wireObj: Record<string, unknown> = {
    ...(extra ?? {}),
    ...(only ? { only } : {}),
    ...(ignore ? { ignore } : {}),
    ...(order ? { order } : {}),
    ...(allowFallbacks !== undefined ? { allow_fallbacks: allowFallbacks } : {}),
    ...(sort ? { sort } : {}),
    ...(zdr ? { zdr } : {}),
    ...(dataCollection ? { data_collection: dataCollection } : {}),
    ...(quantizations ? { quantizations } : {}),
    ...(maxPrice ? { max_price: maxPrice } : {}),
    ...(minThroughput !== undefined ? { preferred_min_throughput: minThroughput } : {}),
    ...(maxLatency !== undefined ? { preferred_max_latency: maxLatency } : {}),
    ...(requireParameters ? { require_parameters: requireParameters } : {}),
    ...(enforceDistillable ? { enforce_distillable_text: enforceDistillable } : {})
  }

  return {
    wire: Object.keys(wireObj).length > 0 ? wireObj : undefined,
    effective,
    provenance: {
      only: onlySource,
      ignore: ignoreSource,
      order: orderSource,
      allow_fallbacks: allowFallbacksSource,
      sort: sortSource,
      zdr: zdrSource,
      data_collection: dataCollectionSource,
      quantizations: quantSource,
      max_price: maxPriceSource,
      preferred_min_throughput: minThroughputSource,
      preferred_max_latency: maxLatencySource,
      require_parameters: requireParametersSource,
      enforce_distillable_text: enforceDistillableSource
    },
    conflicts
  }
}

export interface EvaluatableEndpoint {
  readonly tag: string
  readonly name: string
  readonly quantization?: string | undefined
  readonly serviceTier?: string | undefined
  readonly zdr?: "zdr" | "safety_retention" | "none" | undefined
  readonly status?: number | undefined
  readonly price?: { readonly input: number; readonly output: number } | undefined
}

interface EndpointEvaluation {
  readonly tag: string
  readonly eligible: boolean
  readonly reasons: ReadonlyArray<string>
  readonly notes: ReadonlyArray<string>
  /** 1-based position in `order` when explicitly ordered. */
  readonly orderIndex?: number | undefined
  readonly degraded: boolean
}

export interface EndpointsEvaluationSummary {
  readonly byTag: Readonly<Record<string, EndpointEvaluation>>
  readonly eligibleCount: number
  readonly totalCount: number
  readonly blockingReasons: ReadonlyArray<string>
}

/** Evaluates a model's endpoints against merged OpenRouter routing for UI eligibility and 0-match warnings. */
export const evaluateEndpoints = (
  endpoints: ReadonlyArray<EvaluatableEndpoint>,
  merged: MergedOpenRouterRouting
): EndpointsEvaluationSummary => {
  const { effective, provenance } = merged
  const byTag: Record<string, EndpointEvaluation> = {}
  const blocking = new Set<string>()
  let eligibleCount = 0
  const onlyLabel = provenance.only === "connection" ? "connection allowlist" : "model allowlist"
  const ignoreLabel = provenance.ignore === "connection" ? "connection blocklist" : "blocklist"
  const zdrLabel = provenance.zdr === "connection" ? "connection ZDR" : "ZDR only"
  const quantLabel =
    provenance.quantizations === "connection" ? "connection quantization filter" : "quantization filter"
  const priceLabel = provenance.max_price === "connection" ? "connection max price" : "max price"

  for (const endpoint of endpoints) {
    const reasons: Array<string> = []
    const notes: Array<string> = []
    const degraded = endpoint.status !== undefined && endpoint.status !== 0

    if (effective.only && effective.only.length > 0) {
      const matched = effective.only.some((slug) =>
        slugMatchesEndpoint(slug, endpoint.tag, endpoint.name, endpoint.serviceTier)
      )
      if (!matched) {
        reasons.push(`Excluded by ${onlyLabel}`)
        blocking.add(onlyLabel)
      }
    }

    if (effective.ignore && effective.ignore.length > 0) {
      const matched = effective.ignore.some((slug) =>
        slugMatchesEndpoint(slug, endpoint.tag, endpoint.name, endpoint.serviceTier)
      )
      if (matched) {
        reasons.push(`Blocked by ${ignoreLabel}`)
        blocking.add(ignoreLabel)
      }
    }

    const orderIdx = effective.order?.findIndex((slug) =>
      slugMatchesEndpoint(slug, endpoint.tag, endpoint.name, endpoint.serviceTier)
    )
    const inOrder = orderIdx !== undefined && orderIdx >= 0
    if (effective.allow_fallbacks === false && effective.order && effective.order.length > 0 && !inOrder) {
      reasons.push("Excluded (not in preferred order, fallbacks off)")
      blocking.add("preferred order with fallbacks off")
    }

    if (effective.zdr) {
      if (endpoint.zdr === "none") {
        reasons.push(`Excluded by ${zdrLabel}`)
        blocking.add(zdrLabel)
      } else if (endpoint.zdr === "safety_retention") {
        notes.push("Safety retention (depends on your OpenRouter account setting)")
      }
    }

    if (effective.quantizations && effective.quantizations.length > 0) {
      if (!quantizationMatches(effective.quantizations, endpoint.quantization)) {
        reasons.push(`Excluded by ${quantLabel} (${endpoint.quantization ?? "unknown"})`)
        blocking.add(quantLabel)
      }
    }

    if (effective.max_price && endpoint.price) {
      if (effective.max_price.prompt !== undefined && endpoint.price.input > effective.max_price.prompt) {
        reasons.push(`Prompt price exceeds ${priceLabel} ($${effective.max_price.prompt}/M)`)
        blocking.add(priceLabel)
      }
      if (effective.max_price.completion !== undefined && endpoint.price.output > effective.max_price.completion) {
        reasons.push(`Completion price exceeds ${priceLabel} ($${effective.max_price.completion}/M)`)
        blocking.add(priceLabel)
      }
    }

    const eligible = reasons.length === 0
    if (eligible) eligibleCount += 1
    byTag[endpoint.tag] = {
      tag: endpoint.tag,
      eligible,
      reasons,
      notes,
      ...(inOrder ? { orderIndex: orderIdx! + 1 } : {}),
      degraded
    }
  }

  return {
    byTag,
    eligibleCount,
    totalCount: endpoints.length,
    blockingReasons: [...blocking]
  }
}

/** Whether a model has any explicit routing overrides of its own (beyond inheriting connection defaults). */
export const hasModelRoutingOverride = (modelRouting: Readonly<Record<string, unknown>> | undefined): boolean => {
  if (!modelRouting) return false
  for (const [key, value] of Object.entries(modelRouting)) {
    if (value === undefined) continue
    if (key === "ignoreMode" && value === "extend") continue
    if (key === "extra" && isRecord(value) && Object.keys(value).length === 0) continue
    return true
  }
  return false
}

/** Concise one-line summary of effective routing for collapsed headers and badges. */
export const summarizeRouting = (merged: MergedOpenRouterRouting): string => {
  const { effective } = merged
  const parts: Array<string> = []
  if (effective.only?.length === 1) parts.push(`Only ${effective.only[0]}`)
  else if (effective.only && effective.only.length > 1) parts.push(`Only ${effective.only.length} providers`)
  if (effective.order && effective.order.length > 0)
    parts.push(`Order: ${effective.order.slice(0, 2).join(", ")}${effective.order.length > 2 ? "…" : ""}`)
  if (effective.ignore && effective.ignore.length > 0) parts.push(`Ignore ${effective.ignore.length}`)
  if (effective.allow_fallbacks === false) parts.push("No fallbacks")
  if (effective.zdr) parts.push("ZDR")
  if (effective.data_collection === "deny") parts.push("No logging")
  if (effective.sort) parts.push(`Sort: ${effective.sort}`)
  if (effective.quantizations && effective.quantizations.length > 0) parts.push(effective.quantizations.join("/"))
  if (effective.max_price) {
    const caps = [
      effective.max_price.prompt !== undefined ? `≤$${effective.max_price.prompt} in` : null,
      effective.max_price.completion !== undefined ? `≤$${effective.max_price.completion} out` : null
    ].filter(Boolean)
    if (caps.length > 0) parts.push(caps.join(", "))
  }
  return parts.length > 0 ? parts.join(" · ") : "OpenRouter default"
}

/**
 * Recognizes any OpenRouter target: built-in Chat Completions (`openrouter`), built-in Responses
 * (`openrouter-responses`), the `openrouter` provider, or a custom connection pointed at `openrouter.ai`.
 */
export const isOpenRouterTarget = (target: {
  readonly provider?: string | null | undefined
  readonly kind?: string | null | undefined
  readonly baseUrl?: string | null | undefined
  readonly openRouterResponses?: boolean | undefined
}): boolean =>
  target.provider === "openrouter" ||
  target.kind === "openrouter" ||
  target.kind === "openrouter-responses" ||
  target.openRouterResponses === true ||
  (target.baseUrl != null && parseUrl(target.baseUrl)?.hostname === "openrouter.ai")

/** Known SillyTavern OpenRouter provider display names → OpenRouter routing slugs. */
const ST_PROVIDER_SLUGS: Readonly<Record<string, string>> = {
  "amazon bedrock": "amazon-bedrock",
  "google vertex": "google-vertex",
  "google ai studio": "google-ai-studio",
  fireworks: "fireworks",
  deepinfra: "deepinfra",
  together: "together",
  anthropic: "anthropic",
  openai: "openai",
  azure: "azure",
  mistral: "mistral",
  cohere: "cohere",
  groq: "groq",
  cerebras: "cerebras",
  sambanova: "sambanova",
  perplexity: "perplexity",
  deepseek: "deepseek",
  xai: "xai",
  novita: "novita",
  novitaai: "novita",
  hyperbolic: "hyperbolic",
  parasail: "parasail",
  chutes: "chutes",
  targon: "targon",
  nebius: "nebius",
  "nebius ai studio": "nebius",
  siliconflow: "siliconflow",
  alibaba: "alibaba",
  "alibaba cloud": "alibaba",
  "moonshot ai": "moonshotai",
  minimax: "minimax",
  venice: "venice",
  baseten: "baseten",
  crusoe: "crusoe",
  featherless: "featherless",
  infermatic: "infermatic",
  lepton: "lepton",
  mancer: "mancer",
  "mancer 2": "mancer",
  kluster: "kluster",
  lambda: "lambda",
  cloudflare: "cloudflare",
  ai21: "ai21",
  friendli: "friendli",
  nvidia: "nvidia",
  openinference: "openinference",
  phala: "phala",
  streamlake: "streamlake",
  xiaomi: "xiaomi",
  "z.ai": "z-ai",
  stepfun: "stepfun",
  baidu: "baidu"
}

/** Normalizes a SillyTavern `openrouter_providers` display name or slug into an OpenRouter routing slug. */
export const normalizeStOpenRouterProvider = (name: string): string => {
  const trimmed = name.trim()
  if (!trimmed) return ""
  // Already looks like an endpoint tag or slug (`deepinfra/fp8`, `amazon-bedrock`).
  if (trimmed.includes("/") || /^[a-z0-9-]+$/.test(trimmed)) return trimmed.toLowerCase()
  const known = ST_PROVIDER_SLUGS[trimmed.toLowerCase()]
  if (known) return known
  return trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}
