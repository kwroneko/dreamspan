// First-class InferHub (inferhub.dev) routing, marketplace ask pricing, and upstream evaluation.
// Pure logic shared across server, database workers, and client.
import { Schema } from "effect"
import {
  effectiveVerdict,
  hasElevatedRefusals,
  hasUnconfirmedObedienceFailure,
  isHardBadVerdict,
  routeFollowsSystem,
  RouteGuardEntry,
  RouteProtectionMode,
  RouteVerdict
} from "./routeGuard.ts"
import { parseUrl } from "./url.ts"

export const InferHubIgnoreMode = Schema.Literals(["extend", "replace"])
export type InferHubIgnoreMode = typeof InferHubIgnoreMode.Type

export const InferHubReasoningMode = Schema.Literals(["map", "passthrough", "strict"])
export type InferHubReasoningMode = typeof InferHubReasoningMode.Type

export const InferHubMaxPrice = Schema.Struct({
  input: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  output: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))
})
export type InferHubMaxPrice = typeof InferHubMaxPrice.Type

/** Connection-level InferHub defaults (stored in `ProviderSettings.inferhub`). */
export const InferHubRouting = Schema.Struct({
  /** Vetting level for RouteGuard passive monitoring & on-demand checks. */
  protection: Schema.optionalKey(RouteProtectionMode),
  /** Upstream prefixes excluded via `x-ignore-upstream` (e.g. `kiro`, `cmc`, `cx`). */
  ignore: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Per-million USD bid caps sent via `x-max-input-price` / `x-max-output-price`. */
  maxPrice: Schema.optionalKey(InferHubMaxPrice),
  /** Wait up to N seconds (0-60) for the session's warm provider (`X-InferHub-Sticky-Wait`). */
  stickyWaitSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(60))
  ),
  /** Fail fast with 429 capacity_saturated instead of queuing (`X-InferHub-No-Queue: 1`). */
  noQueue: Schema.optionalKey(Schema.Boolean),
  /** Hold HTTP status until first token so pre-stream errors return 4xx/5xx (`X-InferHub-Strict-Status: 1`). */
  strictStatus: Schema.optionalKey(Schema.Boolean),
  /** How InferHub maps unsupported reasoning_effort values (`X-InferHub-Reasoning-Mode`). */
  reasoningMode: Schema.optionalKey(InferHubReasoningMode),
  /** Confirm passive fake-cache suspicions with a single cold-nonce probe (default true). */
  confirmSuspectedFakeCache: Schema.optionalKey(Schema.Boolean),
  /** Daily active probe spend guards. */
  maxSmallProbesPerDay: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  maxFullProbesPerDay: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  maxProbeUsdPerDay: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))
})
export type InferHubRouting = typeof InferHubRouting.Type

/** Model-level InferHub overrides (`ModelSettings.inferhub`): absent inherits, null clears. */
export const ModelInferHubRouting = Schema.Struct({
  protection: Schema.optionalKey(Schema.NullOr(RouteProtectionMode)),
  ignore: Schema.optionalKey(Schema.Array(Schema.String)),
  ignoreMode: Schema.optionalKey(InferHubIgnoreMode),
  maxPrice: Schema.optionalKey(Schema.NullOr(InferHubMaxPrice)),
  stickyWaitSeconds: Schema.optionalKey(
    Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(60)))
  ),
  noQueue: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  strictStatus: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  reasoningMode: Schema.optionalKey(Schema.NullOr(InferHubReasoningMode)),
  confirmSuspectedFakeCache: Schema.optionalKey(Schema.NullOr(Schema.Boolean))
})
export type ModelInferHubRouting = typeof ModelInferHubRouting.Type

const DEFAULT_INFERHUB_ROUTING = {
  protection: "passive_obedience" as RouteProtectionMode,
  ignore: [] as ReadonlyArray<string>,
  maxPrice: null as InferHubMaxPrice | null,
  stickyWaitSeconds: null as number | null,
  noQueue: false,
  strictStatus: true,
  reasoningMode: "map" as InferHubReasoningMode,
  confirmSuspectedFakeCache: true,
  maxSmallProbesPerDay: 40,
  maxFullProbesPerDay: 15,
  maxProbeUsdPerDay: 0.25
} as const

export interface EffectiveInferHubRouting {
  readonly protection: RouteProtectionMode
  readonly ignore: ReadonlyArray<string>
  readonly ignoreMode: InferHubIgnoreMode
  readonly maxPrice: InferHubMaxPrice | null
  readonly stickyWaitSeconds: number | null
  readonly noQueue: boolean
  readonly strictStatus: boolean
  readonly reasoningMode: InferHubReasoningMode
  readonly confirmSuspectedFakeCache: boolean
  readonly maxSmallProbesPerDay: number
  readonly maxFullProbesPerDay: number
  readonly maxProbeUsdPerDay: number
}

const INFERHUB_DEFAULT_ORIGIN = "https://api.inferhub.dev"
export const INFERHUB_DEFAULT_CACHE_READ_RATIO = 0.1
export const INFERHUB_DEFAULT_CACHE_WRITE_RATIO = 1.25
export const INFERHUB_DEFAULT_CACHE_WRITE_LONG_RATIO = 2.0

const isInferHubEndpoint = (baseUrl: string | null | undefined): boolean => {
  const host = baseUrl ? parseUrl(baseUrl)?.hostname.toLowerCase() : undefined
  return host === "api.inferhub.dev" || host === "inferhub.dev"
}

/** Unified check for any built-in or custom InferHub connection. */
export const isInferHubTarget = (target: {
  readonly provider?: string | null | undefined
  readonly kind?: string | null | undefined
  readonly baseUrl?: string | null | undefined
}): boolean =>
  target.provider === "inferhub" ||
  target.kind === "inferhub" ||
  target.kind === "inferhub-responses" ||
  target.kind === "inferhub-anthropic" ||
  target.kind === "inferhub-google" ||
  isInferHubEndpoint(target.baseUrl)

/** Origin + base path without `/v1` or `/v1beta`. */
export const inferHubApiOrigin = (baseUrl: string | null | undefined): string => {
  const raw = (baseUrl ?? INFERHUB_DEFAULT_ORIGIN).trim().replace(/\/+$/, "")
  return raw.replace(/\/v1(?:beta)?$/i, "")
}

/** Extract the upstream prefix from an InferHub model id (`cc/claude-sonnet-5-5` -> `cc`; bare alias -> null). */
export const inferHubUpstreamPrefix = (modelKey: string): string | null => {
  const trimmed = modelKey.trim()
  if (!trimmed || trimmed.startsWith("combo/") || trimmed.startsWith("free/")) return null
  const slash = trimmed.indexOf("/")
  if (slash <= 0) return null
  return trimmed.slice(0, slash).toLowerCase()
}

/** Strip an upstream prefix (`ag/claude-opus-5-5` -> `claude-opus-5-5`) or `free/<slug>/` prefix. */
export const inferHubBareModel = (modelKey: string): string => {
  const trimmed = modelKey.trim()
  if (trimmed.startsWith("free/")) {
    const parts = trimmed.split("/")
    return parts.length >= 3 ? parts.slice(2).join("/") : trimmed
  }
  const slash = trimmed.indexOf("/")
  return slash > 0 ? trimmed.slice(slash + 1) : trimmed
}

/** Normalize model names for InferHub alias matching (dashes, dots, underscores interchangeable). */
export const inferHubNormalizeModelName = (name: string): string =>
  inferHubBareModel(name)
    .toLowerCase()
    .replace(/[-._]+/g, "-")

const dedupeLower = (items: ReadonlyArray<string> | undefined): Array<string> => {
  if (!items) return []
  const seen = new Set<string>()
  const out: Array<string> = []
  for (const raw of items) {
    const cleaned = raw.trim().toLowerCase()
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
  }
  return out
}

const cleanMaxPrice = (value: InferHubMaxPrice | null | undefined): InferHubMaxPrice | null => {
  if (!value) return null
  const out: { input?: number; output?: number } = {}
  if (typeof value.input === "number" && Number.isFinite(value.input)) out.input = value.input
  if (typeof value.output === "number" && Number.isFinite(value.output)) out.output = value.output
  return Object.keys(out).length > 0 ? out : null
}

/** Merge connection-level InferHub defaults with per-model overrides. */
export const mergeInferHubRouting = (
  connection: InferHubRouting | undefined,
  model: ModelInferHubRouting | undefined
): { readonly effective: EffectiveInferHubRouting } => {
  const pick = <T>(connVal: T | undefined, modelVal: T | null | undefined, fallback: T): T => {
    if (modelVal === null) return fallback
    if (modelVal !== undefined) return modelVal
    if (connVal !== undefined) return connVal
    return fallback
  }

  const connIgnore = dedupeLower(connection?.ignore)
  const modelIgnore = dedupeLower(model?.ignore)
  const ignoreMode: InferHubIgnoreMode = model?.ignoreMode ?? "extend"
  const effectiveIgnore = ignoreMode === "replace" ? modelIgnore : dedupeLower([...connIgnore, ...modelIgnore])

  return {
    effective: {
      protection: pick(connection?.protection, model?.protection, DEFAULT_INFERHUB_ROUTING.protection),
      ignore: effectiveIgnore,
      ignoreMode,
      maxPrice: pick(
        cleanMaxPrice(connection?.maxPrice) ?? undefined,
        model?.maxPrice === null ? null : model?.maxPrice !== undefined ? cleanMaxPrice(model.maxPrice) : undefined,
        DEFAULT_INFERHUB_ROUTING.maxPrice
      ),
      stickyWaitSeconds: pick(
        connection?.stickyWaitSeconds,
        model?.stickyWaitSeconds,
        DEFAULT_INFERHUB_ROUTING.stickyWaitSeconds
      ),
      noQueue: pick(connection?.noQueue, model?.noQueue, DEFAULT_INFERHUB_ROUTING.noQueue),
      strictStatus: pick(connection?.strictStatus, model?.strictStatus, DEFAULT_INFERHUB_ROUTING.strictStatus),
      reasoningMode: pick(connection?.reasoningMode, model?.reasoningMode, DEFAULT_INFERHUB_ROUTING.reasoningMode),
      confirmSuspectedFakeCache: pick(
        connection?.confirmSuspectedFakeCache,
        model?.confirmSuspectedFakeCache,
        DEFAULT_INFERHUB_ROUTING.confirmSuspectedFakeCache
      ),
      maxSmallProbesPerDay: connection?.maxSmallProbesPerDay ?? DEFAULT_INFERHUB_ROUTING.maxSmallProbesPerDay,
      maxFullProbesPerDay: connection?.maxFullProbesPerDay ?? DEFAULT_INFERHUB_ROUTING.maxFullProbesPerDay,
      maxProbeUsdPerDay: connection?.maxProbeUsdPerDay ?? DEFAULT_INFERHUB_ROUTING.maxProbeUsdPerDay
    }
  }
}

export const InferHubUpstreamInfo = Schema.Struct({
  /** Routable InferHub model id (e.g. `cc/claude-sonnet-5-5`). */
  modelId: Schema.String,
  /** Upstream prefix (e.g. `cc`, `ag`, `ant`, `kiro`). */
  prefix: Schema.String,
  /** Human-readable label if reported by InferHub. */
  label: Schema.NullOr(Schema.String),
  officialIn: Schema.NullOr(Schema.Number),
  officialOut: Schema.NullOr(Schema.Number),
  minAskIn: Schema.NullOr(Schema.Number),
  minAskOut: Schema.NullOr(Schema.Number),
  askCount: Schema.Int,
  discountPct: Schema.NullOr(Schema.Number),
  supportsCache: Schema.Boolean
})
export type InferHubUpstreamInfo = typeof InferHubUpstreamInfo.Type

export const InferHubUpstreamStatus = Schema.Struct({
  info: InferHubUpstreamInfo,
  guard: Schema.NullOr(Schema.suspend(() => RouteGuardEntry)),
  verdict: Schema.suspend(() => RouteVerdict),
  obeysSystem: Schema.NullOr(Schema.Boolean),
  unconfirmedObedienceFailure: Schema.Boolean,
  elevatedRefusals: Schema.Boolean,
  excluded: Schema.Boolean,
  reasons: Schema.Array(Schema.String)
})
export type InferHubUpstreamStatus = typeof InferHubUpstreamStatus.Type

/** Evaluate candidate InferHub upstreams for a model/alias against routing rules and RouteGuard verdicts. */
export const evaluateInferHubUpstreams = (input: {
  readonly upstreams: ReadonlyArray<InferHubUpstreamInfo>
  readonly routing: EffectiveInferHubRouting
  readonly guards: ReadonlyMap<string, RouteGuardEntry>
  readonly now: number
}): ReadonlyArray<InferHubUpstreamStatus> => {
  const { upstreams, routing, guards, now } = input
  const ignoredSet = new Set(routing.ignore.map((s) => s.toLowerCase()))
  return upstreams
    .map((info): InferHubUpstreamStatus => {
      const guard = guards.get(info.modelId) ?? guards.get(info.prefix) ?? null
      const verdict = effectiveVerdict(guard ?? undefined, now)
      const obeysSystem = routeFollowsSystem(guard ?? undefined, now)
      const unconfirmedObedienceFailure = hasUnconfirmedObedienceFailure(guard ?? undefined)
      const elevatedRefusals = guard ? hasElevatedRefusals(guard.passive) : false
      const reasons: Array<string> = []
      if (ignoredSet.has(info.prefix.toLowerCase()) || ignoredSet.has(info.modelId.toLowerCase())) {
        reasons.push(`Excluded by x-ignore-upstream (${info.prefix})`)
      }
      if (
        routing.maxPrice?.input !== undefined &&
        info.minAskIn !== null &&
        info.minAskIn > routing.maxPrice.input + 1e-9
      ) {
        reasons.push(`Min ask $${info.minAskIn}/1M exceeds $${routing.maxPrice.input}/1M bid`)
      }
      if (
        routing.maxPrice?.output !== undefined &&
        info.minAskOut !== null &&
        info.minAskOut > routing.maxPrice.output + 1e-9
      ) {
        reasons.push(`Min output ask $${info.minAskOut}/1M exceeds $${routing.maxPrice.output}/1M bid`)
      }
      if (routing.protection !== "off" && (isHardBadVerdict(verdict) || obeysSystem === false)) {
        reasons.push(`Quarantined (${verdict})`)
      }
      return {
        info,
        guard,
        verdict,
        obeysSystem,
        unconfirmedObedienceFailure,
        elevatedRefusals,
        excluded: reasons.length > 0,
        reasons
      }
    })
    .sort((a, b) => {
      const aPrice = a.info.minAskIn ?? Number.POSITIVE_INFINITY
      const bPrice = b.info.minAskIn ?? Number.POSITIVE_INFINITY
      return aPrice - bPrice || a.info.prefix.localeCompare(b.info.prefix)
    })
}
