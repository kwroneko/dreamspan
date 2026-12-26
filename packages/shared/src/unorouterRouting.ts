// First-class UnoRouter routing, group pricing, and evaluation (spec/UNOROUTER.md).
// Pure logic shared across server, database workers, and client.
import { Schema } from "effect"
import {
  cleanPriceCaps,
  dedupeStrings,
  effectiveVerdict,
  hasElevatedRefusals,
  hasUnconfirmedObedienceFailure,
  IgnoreMode,
  isHardBadVerdict,
  NonNegFinite,
  NonNegInt,
  pickOverrideWithSource,
  routeFollowsSystem,
  RouteProtectionMode,
  type RoutingFieldSource,
  SUSPICION_TTL_MS,
  type RouteGuardEntry,
  type RouteVerdict
} from "./routeGuard.ts"
import { parseUrl } from "./url.ts"

const UNOROUTER_ROUTING_MODES = ["managed", "auto"] as const
export const UnoRouterRoutingMode = Schema.Literals(UNOROUTER_ROUTING_MODES)
export type UnoRouterRoutingMode = typeof UnoRouterRoutingMode.Type

const UnoRouterMaxPrice = Schema.Struct({
  input: Schema.optionalKey(NonNegFinite),
  output: Schema.optionalKey(NonNegFinite)
})
type UnoRouterMaxPrice = typeof UnoRouterMaxPrice.Type

/** Connection-level UnoRouter routing & protection defaults (stored in `ProviderSettings.unorouter`). */
export const UnoRouterRouting = Schema.Struct({
  /** `managed`: Dreamspan picks & pins X-Group with client-side failover; `auto`: let UnoRouter route. */
  routingMode: Schema.optionalKey(UnoRouterRoutingMode),
  /** Vetting level (always zero idle spend; on-demand only). */
  protection: Schema.optionalKey(RouteProtectionMode),
  /** Allowlist of group names or supplier prefixes (`a7-supplier-id-883-6915`). */
  only: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Preferred order of group names or supplier prefixes. */
  order: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Blocklist of group names or supplier prefixes (matches across all models when a supplier prefix). */
  ignore: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Exceptions use exact catalog group IDs (one model) or exact supplier IDs (this connection). */
  builtInExceptions: Schema.optionalKey(Schema.Array(Schema.String)),
  disableBuiltInBlocks: Schema.optionalKey(Schema.Boolean),
  /** Exclude groups hosted in these ISO country codes (e.g. `CN`, `ID`). */
  excludeCountries: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Refuse/skip groups discounted less than this % below vendor list price. 0 or unset disables. */
  minDiscountPct: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(99))
  ),
  /** Per-million USD ceiling. */
  maxPrice: Schema.optionalKey(UnoRouterMaxPrice),
  /** Max price multiplier over the cheapest eligible group for failover/probing (default 1.5). */
  maxPriceFactor: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
  /** Allow `no_cache` groups as fallback when no caching group is available (default true). */
  allowNoCacheFallback: Schema.optionalKey(Schema.Boolean),
  /** Confirm passive fake-cache suspicions with a single contextual cold-nonce probe (default true). */
  confirmSuspectedFakeCache: Schema.optionalKey(Schema.Boolean),
  /** Optional prompt token threshold above which strict pre-verify runs on expensive models (0 = off). */
  preVerifyLargePromptTokens: Schema.optionalKey(NonNegInt),
  /** Daily active probe spend guards. */
  maxSmallProbesPerDay: Schema.optionalKey(NonNegInt),
  maxFullProbesPerDay: Schema.optionalKey(NonNegInt),
  maxProbeUsdPerDay: Schema.optionalKey(NonNegFinite)
})
export type UnoRouterRouting = typeof UnoRouterRouting.Type

/** Model-level UnoRouter overrides (`ModelSettings.unorouter`): absent inherits, null clears. */
export const ModelUnoRouterRouting = Schema.Struct({
  routingMode: Schema.optionalKey(Schema.NullOr(UnoRouterRoutingMode)),
  protection: Schema.optionalKey(Schema.NullOr(RouteProtectionMode)),
  only: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  order: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  ignore: Schema.optionalKey(Schema.Array(Schema.String)),
  ignoreMode: Schema.optionalKey(IgnoreMode),
  excludeCountries: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  minDiscountPct: Schema.optionalKey(
    Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(99)))
  ),
  maxPrice: Schema.optionalKey(Schema.NullOr(UnoRouterMaxPrice)),
  maxPriceFactor: Schema.optionalKey(Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)))),
  allowNoCacheFallback: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  confirmSuspectedFakeCache: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  preVerifyLargePromptTokens: Schema.optionalKey(Schema.NullOr(NonNegInt))
})
export type ModelUnoRouterRouting = typeof ModelUnoRouterRouting.Type

const DEFAULT_UNOROUTER_ROUTING = {
  routingMode: "managed" as UnoRouterRoutingMode,
  protection: "passive_obedience" as RouteProtectionMode,
  only: [] as ReadonlyArray<string>,
  order: [] as ReadonlyArray<string>,
  ignore: [] as ReadonlyArray<string>,
  excludeCountries: [] as ReadonlyArray<string>,
  minDiscountPct: 0,
  maxPrice: null as UnoRouterMaxPrice | null,
  maxPriceFactor: 1.5,
  allowNoCacheFallback: true,
  confirmSuspectedFakeCache: true,
  preVerifyLargePromptTokens: 0,
  maxSmallProbesPerDay: 40,
  maxFullProbesPerDay: 15,
  maxProbeUsdPerDay: 0.25
} as const

export interface EffectiveUnoRouterRouting {
  readonly routingMode: UnoRouterRoutingMode
  readonly protection: RouteProtectionMode
  readonly only: ReadonlyArray<string>
  readonly order: ReadonlyArray<string>
  readonly ignore: ReadonlyArray<string>
  readonly builtInExceptions: ReadonlyArray<string>
  readonly disableBuiltInBlocks: boolean
  readonly ignoreMode: IgnoreMode
  readonly excludeCountries: ReadonlyArray<string>
  readonly minDiscountPct: number
  readonly maxPrice: UnoRouterMaxPrice | null
  readonly maxPriceFactor: number
  readonly allowNoCacheFallback: boolean
  readonly confirmSuspectedFakeCache: boolean
  readonly preVerifyLargePromptTokens: number
  readonly maxSmallProbesPerDay: number
  readonly maxFullProbesPerDay: number
  readonly maxProbeUsdPerDay: number
}

interface UnoRouterConflict {
  readonly list: "only" | "order"
  readonly entry: string
  readonly ignoredBy: "connection" | "model" | "both"
  readonly ignoredEntry: string
}

export interface MergedUnoRouterRouting {
  readonly effective: EffectiveUnoRouterRouting
  readonly provenance: {
    readonly routingMode: RoutingFieldSource
    readonly protection: RoutingFieldSource
    readonly only: RoutingFieldSource
    readonly order: RoutingFieldSource
    readonly ignore: RoutingFieldSource
    readonly excludeCountries: RoutingFieldSource
    readonly minDiscountPct: RoutingFieldSource
    readonly maxPrice: RoutingFieldSource
    readonly maxPriceFactor: RoutingFieldSource
    readonly allowNoCacheFallback: RoutingFieldSource
    readonly confirmSuspectedFakeCache: RoutingFieldSource
    readonly preVerifyLargePromptTokens: RoutingFieldSource
  }
  readonly conflicts: ReadonlyArray<UnoRouterConflict>
}

// --- Target detection & group/supplier helpers ---------------------------------------

const UNOROUTER_ANTHROPIC_BASE_URL = "https://api.unorouter.com"
export const UNOROUTER_DEFAULT_CACHE_READ_RATIO = 0.1
export const UNOROUTER_DEFAULT_CACHE_WRITE_RATIO = 1.25
export const UNOROUTER_DEFAULT_CACHE_WRITE_LONG_RATIO = 2.0
export const UNOROUTER_UNITS_PER_USD = 500_000

/** Recognize UnoRouter's public host on custom connections too. */
const isUnoRouterEndpoint = (baseUrl: string | null | undefined): boolean => {
  const host = baseUrl ? parseUrl(baseUrl)?.hostname.toLowerCase() : undefined
  return host === "api.unorouter.com" || host === "unorouter.com"
}

/** Unified check for any built-in or custom UnoRouter connection. */
export const isUnoRouterTarget = (target: {
  readonly provider?: string | null | undefined
  readonly kind?: string | null | undefined
  readonly baseUrl?: string | null | undefined
}): boolean =>
  target.provider === "unorouter" ||
  target.kind === "unorouter" ||
  target.kind === "unorouter-anthropic" ||
  isUnoRouterEndpoint(target.baseUrl)

/** Origin + base path without `/v1` or `/v1beta`, for `/api/...` catalog/account endpoints. */
export const unoRouterApiOrigin = (baseUrl: string | null | undefined): string => {
  const raw = (baseUrl ?? UNOROUTER_ANTHROPIC_BASE_URL).trim().replace(/\/+$/, "")
  return raw.replace(/\/v1(?:beta)?$/i, "")
}

/** Catalog lookup name: strips `uno.` prefix and `[1m]` long-context alias suffix. */
export const unoRouterCatalogName = (modelKey: string): string => {
  const noPrefix = modelKey.replace(/^uno\./i, "")
  return noPrefix.endsWith("[1m]") ? noPrefix.slice(0, -4) : noPrefix
}

/** Maintainer recommendations are specific to a catalog model and its exact group IDs.
 * Never use prefix matching here, or copy these into either user ignore list. */
export const unoRouterBuiltInBlocks = [
  ...[
    "a7-supplier-id-2687-7904",
    "a7-supplier-id-2688-7903",
    "Gemini-AG-7-ddt1",
    "gemini-rapi1",
    "gemini-anti-pol",
    "Gemini-pol",
    "GeminiUltra-cent",
    "zhen1",
    "a7-supplier-id-1251-5971",
    "Gemini-Vertex-4-ddt1",
    "a7-supplier-id-2220-7472",
    "a7-supplier-id-1844-7303",
    "a7-supplier-id-1997-7334",
    "a7-supplier-id-1176-5496"
  ].map((supplier) => ({ model: "gemini-4-neon", supplier, group: supplier + "-gemini-4-neon" })),
  ...["a7-supplier-id-75-8108", "a7-supplier-id-2579-7797", "a7-supplier-id-169-687"].map((supplier) => ({
    model: "claude-opus-5.5",
    supplier,
    group: supplier + "-claude-opus-5.5"
  })),
  ...["claude-fish", "claudemax-fish", "default-fish"].map((supplier) => ({
    model: "claude-sonnet-5-6",
    supplier,
    group: supplier + "-claude-sonnet-5-6"
  })),
  ...["claude-fish", "claudemax-fish"].map((supplier) => ({
    model: "claude-opus-5.6",
    supplier,
    group: supplier + "-claude-opus-5-6"
  }))
]

export const UnoRouterBuiltInStatus = Schema.Literals(["blocked", "model", "connection", "auto", "disabled"])
export type UnoRouterBuiltInStatus = typeof UnoRouterBuiltInStatus.Type

export const unoRouterBuiltInRule = (modelKey: string, group: string) => {
  const model = unoRouterCatalogName(modelKey).toLowerCase()
  const id = group.toLowerCase()
  return unoRouterBuiltInBlocks.find((rule) => rule.model === model && rule.group.toLowerCase() === id)
}

export const unoRouterBuiltInStatus = (
  rule: (typeof unoRouterBuiltInBlocks)[number] | undefined,
  routing: Pick<EffectiveUnoRouterRouting, "routingMode" | "builtInExceptions" | "disableBuiltInBlocks">
): UnoRouterBuiltInStatus | null => {
  if (!rule) return null
  if (routing.disableBuiltInBlocks) return "disabled"
  if (routing.routingMode === "auto") return "auto"
  if (routing.builtInExceptions.includes(rule.supplier)) return "connection"
  if (routing.builtInExceptions.includes(rule.group)) return "model"
  return "blocked"
}

export const hasUnoRouterBuiltInBlocks = (modelKey: string, routing: EffectiveUnoRouterRouting) =>
  unoRouterBuiltInBlocks.some(
    (rule) =>
      rule.model === unoRouterCatalogName(modelKey).toLowerCase() && unoRouterBuiltInStatus(rule, routing) === "blocked"
  )

export const unoRouterBlockReason = "Blocked by Dreamspan"

/**
 * Extract the supplier prefix from a UnoRouter group name:
 * `a7-supplier-id-883-6915-claude-opus-5.5` with model `claude-opus-5.5` -> `a7-supplier-id-883-6915`.
 */
export const unoRouterSupplierKey = (group: string, modelKey: string): string | null => {
  const base = unoRouterCatalogName(modelKey)
  for (const suffix of [`-${base}`, `-${base.replace(/\./g, "-")}`]) {
    if (group.length > suffix.length && group.endsWith(suffix)) {
      return group.slice(0, -suffix.length)
    }
  }
  const match = /^(a7-supplier-id-\d+-\d+|a7-[a-z0-9-]+?-\d+)-/i.exec(group)
  return match?.[1] ?? null
}

/** Display-friendly shortened group label (strips `a7-supplier-id-` boilerplate, like fishproxy). */
export const shortUnoRouterGroup = (group: string, modelKey?: string): string => {
  let out = group.replace(/^a7-supplier-id-/, "")
  if (modelKey) {
    const base = unoRouterCatalogName(modelKey)
    for (const suffix of [`-${base}`, `-${base.replace(/\./g, "-")}`]) {
      if (out.endsWith(suffix) && out.length > suffix.length) {
        out = out.slice(0, -suffix.length)
        break
      }
    }
  }
  return out
}

/** Whether a routing entry (exact group name or supplier prefix) matches a group. */
const matchesUnoRouterEntry = (entry: string, group: string, supplierKey: string | null): boolean => {
  const needle = entry.trim().toLowerCase()
  if (!needle) return false
  const g = group.toLowerCase()
  if (g === needle) return true
  if (supplierKey && supplierKey.toLowerCase() === needle) return true
  if (g.startsWith(`${needle}-`)) return true
  // Also match shortened supplier id (`883-6915` -> `a7-supplier-id-883-6915-...`)
  const short = g.replace(/^a7-supplier-id-/, "")
  if (short === needle || short.startsWith(`${needle}-`)) return true
  return false
}

/** Merge connection-level UnoRouter defaults with per-model overrides. */
export const mergeUnoRouterRouting = (
  connection: UnoRouterRouting | undefined,
  model: ModelUnoRouterRouting | undefined
): MergedUnoRouterRouting => {
  const pick = pickOverrideWithSource

  const routingMode = pick(connection?.routingMode, model?.routingMode, DEFAULT_UNOROUTER_ROUTING.routingMode)
  const protection = pick(connection?.protection, model?.protection, DEFAULT_UNOROUTER_ROUTING.protection)
  const only = pick(
    connection?.only !== undefined ? dedupeStrings(connection.only) : undefined,
    model?.only === null ? null : model?.only !== undefined ? dedupeStrings(model.only) : undefined,
    DEFAULT_UNOROUTER_ROUTING.only
  )
  const order = pick(
    connection?.order !== undefined ? dedupeStrings(connection.order) : undefined,
    model?.order === null ? null : model?.order !== undefined ? dedupeStrings(model.order) : undefined,
    DEFAULT_UNOROUTER_ROUTING.order
  )
  const excludeCountries = pick(
    connection?.excludeCountries !== undefined
      ? dedupeStrings(connection.excludeCountries).map((c) => c.toUpperCase())
      : undefined,
    model?.excludeCountries === null
      ? null
      : model?.excludeCountries !== undefined
        ? dedupeStrings(model.excludeCountries).map((c) => c.toUpperCase())
        : undefined,
    DEFAULT_UNOROUTER_ROUTING.excludeCountries
  )
  const minDiscountPct = pick(
    connection?.minDiscountPct,
    model?.minDiscountPct,
    DEFAULT_UNOROUTER_ROUTING.minDiscountPct
  )
  const maxPrice = pick(
    cleanPriceCaps(connection?.maxPrice) ?? undefined,
    model?.maxPrice === null ? null : model?.maxPrice !== undefined ? cleanPriceCaps(model.maxPrice) : undefined,
    DEFAULT_UNOROUTER_ROUTING.maxPrice
  )
  const maxPriceFactor = pick(
    connection?.maxPriceFactor,
    model?.maxPriceFactor,
    DEFAULT_UNOROUTER_ROUTING.maxPriceFactor
  )
  const allowNoCacheFallback = pick(
    connection?.allowNoCacheFallback,
    model?.allowNoCacheFallback,
    DEFAULT_UNOROUTER_ROUTING.allowNoCacheFallback
  )
  const confirmSuspectedFakeCache = pick(
    connection?.confirmSuspectedFakeCache,
    model?.confirmSuspectedFakeCache,
    DEFAULT_UNOROUTER_ROUTING.confirmSuspectedFakeCache
  )
  const preVerifyLargePromptTokens = pick(
    connection?.preVerifyLargePromptTokens,
    model?.preVerifyLargePromptTokens,
    DEFAULT_UNOROUTER_ROUTING.preVerifyLargePromptTokens
  )

  const connIgnore = dedupeStrings(connection?.ignore)
  const modelIgnore = dedupeStrings(model?.ignore)
  const ignoreMode: IgnoreMode = model?.ignoreMode ?? "extend"
  const effectiveIgnore = ignoreMode === "replace" ? modelIgnore : dedupeStrings([...connIgnore, ...modelIgnore])
  const ignoreSource: RoutingFieldSource =
    ignoreMode === "replace" || modelIgnore.length > 0 ? "model" : connIgnore.length > 0 ? "connection" : "default"

  const conflicts: Array<UnoRouterConflict> = []
  const checkConflicts = (list: "only" | "order", entries: ReadonlyArray<string>) => {
    for (const entry of entries) {
      const connMatch =
        ignoreMode === "extend"
          ? connIgnore.find((ig) => matchesUnoRouterEntry(ig, entry, null) || matchesUnoRouterEntry(entry, ig, null))
          : undefined
      const modelMatch = modelIgnore.find(
        (ig) => matchesUnoRouterEntry(ig, entry, null) || matchesUnoRouterEntry(entry, ig, null)
      )
      if (connMatch || modelMatch) {
        conflicts.push({
          list,
          entry,
          ignoredBy: connMatch && modelMatch ? "both" : connMatch ? "connection" : "model",
          ignoredEntry: (modelMatch ?? connMatch)!
        })
      }
    }
  }
  checkConflicts("only", only.value)
  checkConflicts("order", order.value)

  return {
    effective: {
      routingMode: routingMode.value,
      protection: protection.value,
      only: only.value,
      order: order.value,
      ignore: effectiveIgnore,
      builtInExceptions: connection?.builtInExceptions ?? [],
      disableBuiltInBlocks: connection?.disableBuiltInBlocks ?? false,
      ignoreMode,
      excludeCountries: excludeCountries.value,
      minDiscountPct: minDiscountPct.value,
      maxPrice: maxPrice.value,
      maxPriceFactor: maxPriceFactor.value,
      allowNoCacheFallback: allowNoCacheFallback.value,
      confirmSuspectedFakeCache: confirmSuspectedFakeCache.value,
      preVerifyLargePromptTokens: preVerifyLargePromptTokens.value,
      maxSmallProbesPerDay: connection?.maxSmallProbesPerDay ?? DEFAULT_UNOROUTER_ROUTING.maxSmallProbesPerDay,
      maxFullProbesPerDay: connection?.maxFullProbesPerDay ?? DEFAULT_UNOROUTER_ROUTING.maxFullProbesPerDay,
      maxProbeUsdPerDay: connection?.maxProbeUsdPerDay ?? DEFAULT_UNOROUTER_ROUTING.maxProbeUsdPerDay
    },
    provenance: {
      routingMode: routingMode.source,
      protection: protection.source,
      only: only.source,
      order: order.source,
      ignore: ignoreSource,
      excludeCountries: excludeCountries.source,
      minDiscountPct: minDiscountPct.source,
      maxPrice: maxPrice.source,
      maxPriceFactor: maxPriceFactor.source,
      allowNoCacheFallback: allowNoCacheFallback.source,
      confirmSuspectedFakeCache: confirmSuspectedFakeCache.source,
      preVerifyLargePromptTokens: preVerifyLargePromptTokens.source
    },
    conflicts
  }
}

// --- Live group metadata & pricing ---------------------------------------------------

const UnoRouterGroupProviderMeta = Schema.Struct({
  seatCountry: Schema.optionalKey(Schema.NullOr(Schema.String)),
  prompts: Schema.optionalKey(Schema.NullOr(Schema.String)),
  transfer: Schema.optionalKey(Schema.NullOr(Schema.String)),
  unsafeThirdCountry: Schema.optionalKey(Schema.Boolean),
  onwardUnvetted: Schema.optionalKey(Schema.Boolean)
})
type UnoRouterGroupProviderMeta = typeof UnoRouterGroupProviderMeta.Type

export const UnoRouterGroupPrice = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
  cacheWriteLong: Schema.Number
})
export type UnoRouterGroupPrice = typeof UnoRouterGroupPrice.Type

export const UnoRouterGroupInfo = Schema.Struct({
  group: Schema.String,
  supplierKey: Schema.NullOr(Schema.String),
  ratio: Schema.Number,
  price: UnoRouterGroupPrice,
  /** % discount below vendor list price (null if list price is unknown or free). */
  discountPct: Schema.NullOr(Schema.Number),
  inAutoChain: Schema.Boolean,
  providerMeta: Schema.optionalKey(UnoRouterGroupProviderMeta)
})
export type UnoRouterGroupInfo = typeof UnoRouterGroupInfo.Type

const roundPrice = (n: number): number => (Number.isFinite(n) ? Number(n.toPrecision(12)) : 0)

/** Compute UnoRouter per-1M USD rates from new-api ratios. */
export const computeUnoRouterGroupPrice = (input: {
  readonly modelRatio: number
  readonly completionRatio: number
  readonly cacheRatio: number | null | undefined
  readonly groupRatio: number
  readonly isFree?: boolean | undefined
}): UnoRouterGroupPrice => {
  if (input.isFree || input.groupRatio === 0) {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0 }
  }
  const inPrice = roundPrice(input.modelRatio * 2 * input.groupRatio)
  const outPrice = roundPrice(inPrice * input.completionRatio)
  const cacheRatio = input.cacheRatio ?? UNOROUTER_DEFAULT_CACHE_READ_RATIO
  return {
    input: inPrice,
    output: outPrice,
    cacheRead: roundPrice(inPrice * cacheRatio),
    cacheWrite: roundPrice(inPrice * UNOROUTER_DEFAULT_CACHE_WRITE_RATIO),
    cacheWriteLong: roundPrice(inPrice * UNOROUTER_DEFAULT_CACHE_WRITE_LONG_RATIO)
  }
}

export const discountPercent = (currentInput: number, listInput: number | null | undefined): number | null => {
  if (listInput == null || !Number.isFinite(listInput) || listInput <= 0) return null
  return Math.round((1 - currentInput / listInput) * 100)
}

// --- Group evaluation & ranking ------------------------------------------------------

export const UnoRouterIssue = Schema.Struct({
  level: Schema.Literals(["error", "warning", "info"]),
  text: Schema.String
})
export type UnoRouterIssue = typeof UnoRouterIssue.Type

export interface EvaluatedUnoRouterGroup {
  readonly info: UnoRouterGroupInfo
  readonly guard: RouteGuardEntry | null
  readonly verdict: RouteVerdict
  readonly obeysSystem: boolean | null
  readonly unconfirmedObedienceFailure: boolean
  readonly elevatedRefusals: boolean
  readonly supplierWarned: string | null
  readonly builtInStatus: UnoRouterBuiltInStatus | null
  readonly ignoredBy: string | null
  readonly eligible: boolean
  readonly reasons: ReadonlyArray<string>
  readonly serving: boolean
  readonly pinnedOnKey: boolean
  readonly sticky: boolean
  readonly coolingDown: boolean
  readonly rank: number | null
}

export interface UnoRouterModelEvaluation {
  readonly groups: ReadonlyArray<EvaluatedUnoRouterGroup>
  readonly orderedCandidates: ReadonlyArray<EvaluatedUnoRouterGroup>
  readonly serving: EvaluatedUnoRouterGroup | null
  readonly issues: ReadonlyArray<UnoRouterIssue>
}

export const evaluateUnoRouterGroups = (input: {
  readonly modelKey: string
  readonly groups: ReadonlyArray<UnoRouterGroupInfo>
  readonly routing: EffectiveUnoRouterRouting
  readonly guards: ReadonlyMap<string, RouteGuardEntry>
  /** Supplier-level warnings from other models on the same connection (`supplierKey -> reason`). */
  readonly supplierWarnings?: ReadonlyMap<string, string> | undefined
  /** Server-side key `group_mapping` pins for this model (if known via Access Token). */
  readonly keyPins?: ReadonlyArray<string> | undefined
  /** Preferred sticky group for the active chat/branch (KV-cache preservation). */
  readonly stickyGroup?: string | null | undefined
  /** Groups excluded for this specific retry attempt (e.g. refusal retry / regenerate elsewhere). */
  readonly excludeGroups?: ReadonlySet<string> | undefined
  /** Groups currently in transient cooldown (5xx / busy / get_channel_failed). */
  readonly coolingDown?: ReadonlySet<string> | undefined
  readonly now: number
}): UnoRouterModelEvaluation => {
  const {
    groups,
    routing,
    guards,
    supplierWarnings,
    keyPins = [],
    stickyGroup = null,
    excludeGroups,
    coolingDown,
    now
  } = input

  const keyPinSet = new Set(keyPins)
  const orderRank = (g: UnoRouterGroupInfo): number => {
    const idx = routing.order.findIndex((entry) => matchesUnoRouterEntry(entry, g.group, g.supplierKey))
    return idx === -1 ? Number.MAX_SAFE_INTEGER : idx
  }

  // First pass: static policy + confirmed bad verdicts.
  const preliminary = groups.map((info) => {
    const guard = guards.get(info.group) ?? null
    const verdict = effectiveVerdict(guard ?? undefined, now)
    const obeysSystem = routeFollowsSystem(guard ?? undefined, now)
    const unconfirmedObedienceFailure = hasUnconfirmedObedienceFailure(guard ?? undefined)
    const elevatedRefusals = guard ? hasElevatedRefusals(guard.passive) : false
    const supplierWarned = (info.supplierKey && supplierWarnings?.get(info.supplierKey)) || null
    const isCoolingDown = coolingDown?.has(info.group) ?? false

    const reasons: Array<string> = []
    if (excludeGroups?.has(info.group)) reasons.push("Excluded for this retry")
    if (
      routing.only.length > 0 &&
      !routing.only.some((entry) => matchesUnoRouterEntry(entry, info.group, info.supplierKey))
    ) {
      reasons.push("Not in allowlist")
    }
    const builtInStatus = unoRouterBuiltInStatus(unoRouterBuiltInRule(input.modelKey, info.group), routing)
    if (builtInStatus === "blocked") reasons.push(unoRouterBlockReason)
    const ignoredBy = routing.ignore.find((entry) => matchesUnoRouterEntry(entry, info.group, info.supplierKey))
    if (ignoredBy) reasons.push(`Blocked by "${ignoredBy}"`)
    if (
      routing.excludeCountries.length > 0 &&
      info.providerMeta?.seatCountry &&
      routing.excludeCountries.includes(info.providerMeta.seatCountry.toUpperCase())
    ) {
      reasons.push(`Country ${info.providerMeta.seatCountry} excluded`)
    }
    if (routing.minDiscountPct > 0 && info.discountPct !== null && info.discountPct < routing.minDiscountPct) {
      reasons.push(`Discount ${info.discountPct}% below ${routing.minDiscountPct}% minimum`)
    }
    if (routing.maxPrice?.input !== undefined && info.price.input > routing.maxPrice.input + 1e-9) {
      reasons.push(`Input $${info.price.input}/1M exceeds $${routing.maxPrice.input}/1M cap`)
    }
    if (routing.maxPrice?.output !== undefined && info.price.output > routing.maxPrice.output + 1e-9) {
      reasons.push(`Output $${info.price.output}/1M exceeds $${routing.maxPrice.output}/1M cap`)
    }
    if (routing.protection !== "off") {
      if (isHardBadVerdict(verdict)) {
        reasons.push(
          verdict === "fake_cache"
            ? "Quarantined: fake prompt caching"
            : verdict === "ignores_system"
              ? "Quarantined: ignores system prompt"
              : "Quarantined: dishonest billing"
        )
      } else if (obeysSystem === false) {
        reasons.push("Quarantined: ignores system prompt")
      }
      if (verdict === "no_cache" && !routing.allowNoCacheFallback) {
        reasons.push("No prompt caching (fallback disabled)")
      }
    }
    if (isCoolingDown) reasons.push("Temporarily cooling down after error")

    return {
      info,
      guard,
      verdict,
      obeysSystem,
      unconfirmedObedienceFailure,
      elevatedRefusals,
      supplierWarned,
      builtInStatus,
      ignoredBy: ignoredBy ?? null,
      reasons,
      pinnedOnKey: keyPinSet.has(info.group),
      sticky: stickyGroup === info.group,
      coolingDown: isCoolingDown
    }
  })

  // Apply maxPriceFactor relative to the cheapest otherwise-eligible group (unless explicitly pinned in `only`/`order`).
  const cheapestEligibleRatio = preliminary
    .filter((g) => g.reasons.length === 0)
    .reduce((min, g) => Math.min(min, g.info.ratio), Number.POSITIVE_INFINITY)
  const ratioCeiling =
    Number.isFinite(cheapestEligibleRatio) && cheapestEligibleRatio > 0
      ? cheapestEligibleRatio * routing.maxPriceFactor + 1e-9
      : Number.POSITIVE_INFINITY

  for (const item of preliminary) {
    if (
      item.reasons.length === 0 &&
      routing.only.length === 0 &&
      orderRank(item.info) === Number.MAX_SAFE_INTEGER &&
      !item.sticky &&
      item.info.ratio > ratioCeiling
    ) {
      item.reasons.push(`More than ${routing.maxPriceFactor}× the cheapest eligible group`)
    }
  }

  // Quality tier for ranking eligible candidates:
  // 0 = verified good, 1 = obedience-passed / untested (clean supplier), 2 = supplier warned on another model,
  // 3 = extra_tokens, 4 = no_cache fallback.
  const qualityTier = (item: (typeof preliminary)[number]): number => {
    if (item.verdict === "good") return 0
    if (item.verdict === "extra_tokens") return 3
    if (item.verdict === "no_cache") return 4
    if (item.supplierWarned) return 2
    return 1
  }

  const eligibleItems = preliminary.filter((g) => g.reasons.length === 0)
  const sortedEligible = [...eligibleItems].sort((a, b) => {
    // 1. Explicit user `order` preference wins first.
    const ordA = orderRank(a.info)
    const ordB = orderRank(b.info)
    if (ordA !== ordB) return ordA - ordB

    // 2. Chat/branch stickiness preserves KV cache if the sticky group is still healthy and not no_cache.
    if (a.sticky !== b.sticky) {
      const stickyItem = a.sticky ? a : b
      if (stickyItem.verdict !== "no_cache" && !stickyItem.elevatedRefusals) {
        return a.sticky ? -1 : 1
      }
    }

    // 3. Quality tier (verified good before untested before extra_tokens/no_cache).
    const tierA = qualityTier(a)
    const tierB = qualityTier(b)
    if (tierA !== tierB) {
      // Allow a much cheaper untested group to beat a verified group only if it's strictly cheaper;
      // otherwise prefer verified good!
      if ((tierA === 0 && tierB === 1) || (tierA === 1 && tierB === 0)) {
        const good = tierA === 0 ? a : b
        const other = tierA === 0 ? b : a
        if (other.info.ratio + 1e-9 < good.info.ratio) return tierA === 1 ? -1 : 1
        return tierA === 0 ? -1 : 1
      }
      return tierA - tierB
    }

    // 4. Gentle refusal tie-breaker: only demote behind similarly-priced (<= 1.2x) clean alternatives.
    if (a.elevatedRefusals !== b.elevatedRefusals) {
      const high = Math.max(a.info.ratio, b.info.ratio)
      const low = Math.max(1e-9, Math.min(a.info.ratio, b.info.ratio))
      if (high / low <= 1.2) return a.elevatedRefusals ? 1 : -1
    }

    // 5. Cheapest first, then obedience-passed ahead of totally untested, then stable group name.
    if (a.info.ratio !== b.info.ratio) return a.info.ratio - b.info.ratio
    const obA = a.obeysSystem === true ? 0 : 1
    const obB = b.obeysSystem === true ? 0 : 1
    if (obA !== obB) return obA - obB
    return a.info.group.localeCompare(b.info.group)
  })

  const rankMap = new Map<string, number>()
  sortedEligible.forEach((item, index) => rankMap.set(item.info.group, index + 1))

  // In auto mode, UnoRouter serves the cheapest group (or key-pinned cheapest group).
  const servingGroupName =
    routing.routingMode === "auto"
      ? ((keyPins.length > 0
          ? preliminary.filter((g) => g.pinnedOnKey).sort((a, b) => a.info.ratio - b.info.ratio)[0]?.info.group
          : [...preliminary].sort((a, b) => a.info.ratio - b.info.ratio)[0]?.info.group) ?? null)
      : (sortedEligible[0]?.info.group ?? null)

  const evaluated: Array<EvaluatedUnoRouterGroup> = preliminary
    .map((item) => ({
      info: item.info,
      guard: item.guard,
      verdict: item.verdict,
      obeysSystem: item.obeysSystem,
      unconfirmedObedienceFailure: item.unconfirmedObedienceFailure,
      elevatedRefusals: item.elevatedRefusals,
      supplierWarned: item.supplierWarned,
      builtInStatus: item.builtInStatus,
      ignoredBy: item.ignoredBy,
      eligible: item.reasons.length === 0,
      reasons: item.reasons,
      serving: item.info.group === servingGroupName,
      pinnedOnKey: item.pinnedOnKey,
      sticky: item.sticky,
      coolingDown: item.coolingDown,
      rank: rankMap.get(item.info.group) ?? null
    }))
    .sort((a, b) => a.info.ratio - b.info.ratio || a.info.group.localeCompare(b.info.group))

  const orderedCandidates = sortedEligible.map((item) => evaluated.find((e) => e.info.group === item.info.group)!)
  const serving = evaluated.find((e) => e.serving) ?? null

  // Build concise, fishproxy-inspired issues list for the UI.
  const issues: Array<UnoRouterIssue> = []
  if (groups.length === 0) {
    issues.push({ level: "error", text: "No live supplier groups are currently offered for this model." })
  } else if (routing.routingMode === "managed" && orderedCandidates.length === 0) {
    issues.push({
      level: "error",
      text: "No supplier group matches the current routing/protection rules; requests will fail until adjusted or a group recovers."
    })
  }

  if (evaluated.some((row) => row.builtInStatus === "auto")) {
    issues.push({
      level: "warning",
      text: "UnoRouter chooses suppliers in Auto mode. Switch to Managed to enforce Dreamspan’s built-in blocklist."
    })
  }
  for (const row of evaluated) {
    if (
      row.builtInStatus === "blocked" &&
      (row.pinnedOnKey ||
        [...routing.only, ...routing.order].some((entry) =>
          matchesUnoRouterEntry(entry, row.info.group, row.info.supplierKey)
        ))
    ) {
      issues.push({
        level: "warning",
        text:
          "Dreamspan’s built-in blocklist excludes pinned or preferred group " +
          shortUnoRouterGroup(row.info.group) +
          ". Review the group to allow it."
      })
    }
  }

  const cheapestOffered = evaluated[0]
  if (
    cheapestOffered &&
    serving &&
    cheapestOffered.info.group !== serving.info.group &&
    isHardBadVerdict(cheapestOffered.verdict)
  ) {
    issues.push({
      level: "warning",
      text: `Routing around cheaper group ${shortUnoRouterGroup(cheapestOffered.info.group)} (${cheapestOffered.guard?.reason ?? cheapestOffered.verdict}); serving via ${shortUnoRouterGroup(serving.info.group)}.`
    })
  }

  if (serving) {
    if (isHardBadVerdict(serving.verdict)) {
      issues.push({
        level: "error",
        text: `Active group ${shortUnoRouterGroup(serving.info.group)} has verdict ${serving.verdict}: ${serving.guard?.reason ?? "dishonest behavior"}`
      })
    } else if (serving.verdict === "no_cache" || serving.verdict === "extra_tokens") {
      issues.push({
        level: "warning",
        text: `Active group ${shortUnoRouterGroup(serving.info.group)}: ${serving.guard?.reason ?? serving.verdict}`
      })
    }
    if (serving.unconfirmedObedienceFailure) {
      issues.push({
        level: "warning",
        text: `${shortUnoRouterGroup(serving.info.group)} failed one system-prompt check (will re-check before quarantining).`
      })
    }
    if (
      serving.guard?.passive.suspectedReason &&
      serving.guard.passive.suspectedAt !== null &&
      now - serving.guard.passive.suspectedAt < SUSPICION_TTL_MS
    ) {
      issues.push({
        level: "warning",
        text: `${shortUnoRouterGroup(serving.info.group)} suspected: ${serving.guard.passive.suspectedReason}`
      })
    }
    if (serving.elevatedRefusals && serving.guard) {
      const r = serving.guard.passive.hardRefusals + serving.guard.passive.softRefusals
      issues.push({
        level: "warning",
        text: `${shortUnoRouterGroup(serving.info.group)} has elevated refusals (${r}/${serving.guard.passive.totalRequests} requests).`
      })
    }
    if (serving.guard?.passive.consentRequired) {
      issues.push({
        level: "error",
        text: `Provider consent required: ${serving.guard.passive.consentRequired.url}`
      })
    }
  }

  if (routing.routingMode === "auto") {
    const cheapestRatio = cheapestOffered?.info.ratio
    const tied = evaluated.filter((e) => e.info.ratio === cheapestRatio)
    if (tied.length > 1) {
      issues.push({
        level: "info",
        text: `UnoRouter auto mode spreads calls across ${tied.length} tied cheapest groups (breaks prompt caching between turns).`
      })
    }
  }

  return { groups: evaluated, orderedCandidates, serving, issues }
}
