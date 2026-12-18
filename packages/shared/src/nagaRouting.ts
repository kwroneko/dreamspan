// First-class NagaAI (naga.ac) routing preferences, precision filters, and price-cap helpers.
// Pure logic shared across server, database workers, and client.
import { Schema } from "effect"
import { cleanPriceCaps, NonNegFinite, NonNegInt, pickOverride, RouteProtectionMode } from "./routeGuard.ts"
import { parseUrl } from "./url.ts"

const NAGA_ROUTING_STRATEGIES = ["cache", "reliability", "balanced", "latency", "throughput"] as const
export const NagaRoutingStrategy = Schema.Literals(NAGA_ROUTING_STRATEGIES)
export type NagaRoutingStrategy = typeof NagaRoutingStrategy.Type

export const NAGA_PRECISIONS = [
  "int4",
  "int8",
  "fp4",
  "mxfp4",
  "nvfp4",
  "fp6",
  "fp8",
  "mxfp8",
  "fp16",
  "bf16",
  "fp32"
] as const
export const NagaPrecision = Schema.Literals(NAGA_PRECISIONS)
export type NagaPrecision = typeof NagaPrecision.Type

/** Per-million USD ceilings (converted to per-token credits in `routing.max_price`). */
const NagaMaxPrice = Schema.Struct({
  input: Schema.optionalKey(NonNegFinite),
  output: Schema.optionalKey(NonNegFinite),
  cacheRead: Schema.optionalKey(NonNegFinite),
  cacheWrite: Schema.optionalKey(NonNegFinite),
  cacheWriteLong: Schema.optionalKey(NonNegFinite)
})
type NagaMaxPrice = typeof NagaMaxPrice.Type

/** Connection-level NagaAI defaults (stored in `ProviderSettings.naga`). */
export const NagaRouting = Schema.Struct({
  /** Which provider NagaAI tries first among those at the same price (default `"cache"`). */
  strategy: Schema.optionalKey(NagaRoutingStrategy),
  /** Optional per-1M USD price ceilings enforced by NagaAI's `routing.max_price`. */
  maxPrice: Schema.optionalKey(NagaMaxPrice),
  /** Optional allowed weight precisions (e.g. `["fp8", "bf16", "fp16"]`). */
  precision: Schema.optionalKey(Schema.Array(NagaPrecision)),
  /** Passive RouteGuard quality/cache/billing observation level. */
  protection: Schema.optionalKey(RouteProtectionMode),
  /** Confirm passive fake-cache suspicions with a single cold-nonce probe (default true). */
  confirmSuspectedFakeCache: Schema.optionalKey(Schema.Boolean),
  maxSmallProbesPerDay: Schema.optionalKey(NonNegInt),
  maxFullProbesPerDay: Schema.optionalKey(NonNegInt),
  maxProbeUsdPerDay: Schema.optionalKey(NonNegFinite)
})
export type NagaRouting = typeof NagaRouting.Type

/** Model-level NagaAI overrides (`ModelSettings.naga`): absent inherits, null clears. */
export const ModelNagaRouting = Schema.Struct({
  strategy: Schema.optionalKey(Schema.NullOr(NagaRoutingStrategy)),
  maxPrice: Schema.optionalKey(Schema.NullOr(NagaMaxPrice)),
  precision: Schema.optionalKey(Schema.NullOr(Schema.Array(NagaPrecision))),
  protection: Schema.optionalKey(Schema.NullOr(RouteProtectionMode)),
  confirmSuspectedFakeCache: Schema.optionalKey(Schema.NullOr(Schema.Boolean))
})
export type ModelNagaRouting = typeof ModelNagaRouting.Type

const DEFAULT_NAGA_ROUTING = {
  strategy: "cache" as NagaRoutingStrategy,
  maxPrice: null as NagaMaxPrice | null,
  precision: [] as ReadonlyArray<NagaPrecision>,
  protection: "passive_only" as RouteProtectionMode,
  confirmSuspectedFakeCache: true,
  maxSmallProbesPerDay: 40,
  maxFullProbesPerDay: 15,
  maxProbeUsdPerDay: 0.25
} as const

export interface EffectiveNagaRouting {
  readonly strategy: NagaRoutingStrategy
  readonly maxPrice: NagaMaxPrice | null
  readonly precision: ReadonlyArray<NagaPrecision>
  readonly protection: RouteProtectionMode
  readonly confirmSuspectedFakeCache: boolean
  readonly maxSmallProbesPerDay: number
  readonly maxFullProbesPerDay: number
  readonly maxProbeUsdPerDay: number
}

const NAGA_DEFAULT_ORIGIN = "https://api.naga.ac"

const isNagaEndpoint = (baseUrl: string | null | undefined): boolean => {
  const host = baseUrl ? parseUrl(baseUrl)?.hostname.toLowerCase() : undefined
  return host === "api.naga.ac" || host === "naga.ac"
}

/** Unified check for any built-in or custom NagaAI connection. */
export const isNagaTarget = (target: {
  readonly provider?: string | null | undefined
  readonly kind?: string | null | undefined
  readonly baseUrl?: string | null | undefined
}): boolean =>
  target.provider === "naga" ||
  target.kind === "naga" ||
  target.kind === "naga-responses" ||
  target.kind === "naga-anthropic" ||
  isNagaEndpoint(target.baseUrl)

/** Origin + base path without `/v1`. */
export const nagaApiOrigin = (baseUrl: string | null | undefined): string => {
  const raw = (baseUrl ?? NAGA_DEFAULT_ORIGIN).trim().replace(/\/+$/, "")
  return raw.replace(/\/v1$/i, "")
}

/** Merge connection-level NagaAI defaults with per-model overrides. */
export const mergeNagaRouting = (
  connection: NagaRouting | undefined,
  model: ModelNagaRouting | undefined
): { readonly effective: EffectiveNagaRouting } => ({
  effective: {
    strategy: pickOverride(connection?.strategy, model?.strategy, DEFAULT_NAGA_ROUTING.strategy),
    maxPrice: pickOverride(
      cleanPriceCaps(connection?.maxPrice) ?? undefined,
      model?.maxPrice === null ? null : model?.maxPrice !== undefined ? cleanPriceCaps(model.maxPrice) : undefined,
      DEFAULT_NAGA_ROUTING.maxPrice
    ),
    precision: pickOverride(
      connection?.precision !== undefined ? [...new Set(connection.precision)] : undefined,
      model?.precision === null
        ? null
        : model?.precision !== undefined
          ? [...new Set(model.precision)]
          : undefined,
      DEFAULT_NAGA_ROUTING.precision
    ),
    protection: pickOverride(connection?.protection, model?.protection, DEFAULT_NAGA_ROUTING.protection),
    confirmSuspectedFakeCache: pickOverride(
      connection?.confirmSuspectedFakeCache,
      model?.confirmSuspectedFakeCache,
      DEFAULT_NAGA_ROUTING.confirmSuspectedFakeCache
    ),
    maxSmallProbesPerDay: connection?.maxSmallProbesPerDay ?? DEFAULT_NAGA_ROUTING.maxSmallProbesPerDay,
    maxFullProbesPerDay: connection?.maxFullProbesPerDay ?? DEFAULT_NAGA_ROUTING.maxFullProbesPerDay,
    maxProbeUsdPerDay: connection?.maxProbeUsdPerDay ?? DEFAULT_NAGA_ROUTING.maxProbeUsdPerDay
  }
})

const perMillionToPerTokenString = (perMillion: number): string => {
  const perToken = perMillion / 1_000_000
  // Format without scientific notation so NagaAI's decimal parser accepts it cleanly.
  return perToken.toFixed(12).replace(/\.?0+$/, "") || "0"
}

/** Build the wire `routing` object for NagaAI `/v1/chat/completions`, `/v1/messages`, and `/v1/responses`. */
export const buildNagaRoutingPayload = (effective: EffectiveNagaRouting): Record<string, unknown> => {
  const out: Record<string, unknown> = { strategy: effective.strategy }
  if (effective.maxPrice) {
    const mp: Record<string, string> = {}
    if (effective.maxPrice.input !== undefined) mp.input_token = perMillionToPerTokenString(effective.maxPrice.input)
    if (effective.maxPrice.output !== undefined) mp.output_token = perMillionToPerTokenString(effective.maxPrice.output)
    if (effective.maxPrice.cacheRead !== undefined)
      mp.cached_input_token = perMillionToPerTokenString(effective.maxPrice.cacheRead)
    if (effective.maxPrice.cacheWrite !== undefined)
      mp.cache_write_input_token = perMillionToPerTokenString(effective.maxPrice.cacheWrite)
    if (effective.maxPrice.cacheWriteLong !== undefined)
      mp.cache_write_1h_input_token = perMillionToPerTokenString(effective.maxPrice.cacheWriteLong)
    if (Object.keys(mp).length > 0) out.max_price = mp
  }
  if (effective.precision.length > 0) {
    out.precision = [...effective.precision]
  }
  return out
}
