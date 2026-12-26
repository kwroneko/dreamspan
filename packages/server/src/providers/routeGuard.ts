// Discount-router RouteGuard runtime service (spec/UNOROUTER.md §2–§3).
// Manages UnoRouter catalog/group caches, zero-idle-spend JIT probes, free passive
// cache/billing/refusal judging, per-chat stickiness, cooldowns, and optional
// Access Token exact-cost log reconciliation.
import { randomUUID } from "node:crypto"
import { deflateSync } from "node:zlib"
import type { ChatId } from "@dreamspan/shared/chat.ts"
import type {
  InferHubBalance,
  InferHubModelHealth,
  NagaBalance,
  NagaModelHealth,
  UnoRouterBalance,
  UnoRouterGroupStatus,
  UnoRouterModelHealth,
  UnoRouterOverview
} from "@dreamspan/shared/discountRouterApi.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import {
  evaluateInferHubUpstreams,
  inferHubApiOrigin,
  inferHubUpstreamPrefix,
  mergeInferHubRouting,
  type InferHubRouting
} from "@dreamspan/shared/inferhubRouting.ts"
import {
  mergeNagaRouting,
  nagaApiOrigin,
  type EffectiveNagaRouting,
  type NagaRouting
} from "@dreamspan/shared/nagaRouting.ts"
import type { ConnectionId, Model } from "@dreamspan/shared/providers.ts"
import {
  buildFullCacheProbePrompt,
  buildSmallObediencePrompt,
  canPromotePassively,
  DEFAULT_OBEDIENCE_TTL_MS,
  effectiveVerdict,
  emptyPassiveStats,
  hasElevatedRefusals,
  isHardBadVerdict,
  isPassivelyNoCache,
  judgeFullCacheProbe,
  judgeObedienceProbeObs,
  judgePassiveBilling,
  judgePassiveColdCache,
  judgePassiveWarmCache,
  judgeVisionProbe,
  routeFollowsSystem,
  VISION_PROBE_PROMPT,
  type ConsentRequiredInfo,
  type ObedienceRecord,
  type ProbeCallObs,
  type RouteGuardEntry,
  type RouteGuardSpend,
  type RouteVerdict,
  type VisionProbeRecord
} from "@dreamspan/shared/routeGuard.ts"
import {
  evaluateUnoRouterGroups,
  hasUnoRouterBuiltInBlocks,
  mergeUnoRouterRouting,
  unoRouterApiOrigin,
  unoRouterCatalogName,
  unoRouterSupplierKey,
  type EffectiveUnoRouterRouting,
  type EvaluatedUnoRouterGroup,
  type UnoRouterGroupInfo,
  type UnoRouterIssue
} from "@dreamspan/shared/unorouterRouting.ts"
import type { LlmRequestId } from "@dreamspan/shared/usage.ts"
import { Cause, Deferred, Effect, Exit, Option } from "effect"
import type { Reader, Writer } from "../db/Database.ts"
import {
  fetchInferHubCatalog,
  fetchInferHubUsage,
  inferHubUpstreamsForModel,
  type InferHubCatalogModel
} from "./inferhub.ts"
import { encodeGoogleModelResource, validateGoogleModelResource } from "./googleRequest.ts"
import { gemini4 as isGemini4 } from "./googleThinking.ts"
import { type ListRequest, ModelListError } from "./modelLists.ts"
import { applyNagaRoutingPayload, fetchNagaBalance, fetchNagaCatalog, type NagaCatalogModel } from "./naga.ts"
import {
  classifyUnoRouterHttp200Error,
  fetchUnoRouterBalance,
  fetchUnoRouterKeyPins,
  fetchUnoRouterLogEntries,
  fetchUnoRouterModelGroups,
  isUnoRouterErrorEvent,
  parseUnoRouterConsentError,
  type UnoRouterModelGroupsSnapshot
} from "./unorouter.ts"

const MODEL_GROUPS_TTL_MS = 10 * 60 * 1000
const BALANCE_TTL_MS = 2 * 60 * 1000
const KEY_PINS_TTL_MS = 10 * 60 * 1000
const COOLDOWN_TRANSIENT_MS = 2 * 60 * 1000
const COOLDOWN_CHANNEL_FAILED_MS = 10 * 60 * 1000
const COOLDOWN_CONSENT_MS = 30 * 60 * 1000
const RECONCILE_TTL_MS = 30 * 60 * 1000
const RECONCILE_INTERVAL_MS = 10 * 1000
const RECONCILE_AUTH_BACKOFF_MS = 15 * 60 * 1000
const PROBE_TIMEOUT_MS = 90 * 1000
const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000
const SESSION_WARM_TTL_MS = 270 * 1000
const SESSION_SEEN_TTL_MS = 10 * 60 * 1000

const pngCrc32 = (buf: Uint8Array): number => {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

const makeSolidRedPngBase64 = (width: number, height: number): string => {
  const chunk = (type: string, data: Buffer): Buffer => {
    const t = Buffer.from(type, "ascii")
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(pngCrc32(Buffer.concat([t, data])), 0)
    return Buffer.concat([len, t, data, crc])
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rowSize = 1 + width * 3
  const raw = Buffer.alloc(rowSize * height)
  for (let y = 0; y < height; y++) {
    const off = y * rowSize
    raw[off] = 0
    for (let x = 0; x < width; x++) {
      raw[off + 1 + x * 3] = 220
      raw[off + 2 + x * 3] = 20
      raw[off + 3 + x * 3] = 20
    }
  }
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0))
  ]).toString("base64")
}

/** Tiny deterministic 64x64 solid red PNG used by inline vision/model-consistency probes. */
const VISION_PROBE_PNG_BASE64 = makeSolidRedPngBase64(64, 64)
const VISION_PROBE_PNG_DATA_URI = `data:image/png;base64,${VISION_PROBE_PNG_BASE64}`

const parseDataImageUri = (url: string): { readonly mimeType: string; readonly data: string } | null => {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(url)
  return m ? { mimeType: m[1]!, data: m[2]! } : null
}

const utcDayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

/** Whether a model family uses explicit `cache_control` markers for prompt caching. */
const modelNeedsCacheControl = (modelKey: string): boolean => {
  const bare = modelKey
    .replace(/^uno\./i, "")
    .split(":", 1)[0]!
    .split("/")
    .at(-1)!
  return /^claude/i.test(bare) || /^gemini/i.test(bare)
}

export interface UnoRouterConnectionContext {
  readonly userId: UserId
  readonly connectionId: ConnectionId
  readonly baseUrl: string
  readonly wire?: "chat" | "anthropic" | "google" | undefined
  readonly apiKey: string | null
  readonly accessToken: string | null
  readonly headers: Readonly<Record<string, string>>
  readonly fetch: typeof fetch
  readonly scrub: (text: string) => string
}

interface PendingReconciliation {
  readonly userId: UserId
  readonly connectionId: ConnectionId
  readonly requestId: LlmRequestId
  readonly upstreamRequestId: string
  readonly modelKey: string
  readonly createdAt: number
  readonly ctx: UnoRouterConnectionContext
  readonly routing?: EffectiveUnoRouterRouting | undefined
  readonly sessionKey?: string | null | undefined
  readonly firstPrefixHash?: string | null | undefined
  readonly prefixWasWarm?: boolean | undefined
  readonly textEstimate?: { readonly tokens: number; readonly exact: boolean } | null | undefined
  readonly observedInline?: boolean | undefined
}

interface SessionTurnState {
  readonly routeId: string
  readonly inputTokens: number
  readonly firstPrefixHash: string | null
  readonly at: number
}

/** Parses SSE data lines (or a single JSON object fallback) from Chat Completions, Anthropic Messages, or Gemini `/v1beta` probe responses. */
export const parseSseProbeResponse = (
  text: string
): {
  readonly reply: string
  readonly error: string | null
  readonly total: number
  readonly cached: number
  readonly written: number
} => {
  let reply = ""
  let error: string | null = null
  let total = 0
  let cached = 0
  let written = 0

  const consumeChunk = (parsed: Record<string, unknown>) => {
    const errEvent = isUnoRouterErrorEvent(parsed)
    if (errEvent) {
      error = errEvent.message
      return
    }
    const choices = Array.isArray(parsed.choices) ? parsed.choices : []
    for (const choice of choices) {
      const delta = (choice as Record<string, unknown>)?.delta as Record<string, unknown> | undefined
      if (typeof delta?.content === "string") reply += delta.content
    }
    // Anthropic Messages SSE deltas (`content_block_delta`).
    if (parsed.type === "content_block_delta") {
      const delta = parsed.delta as Record<string, unknown> | undefined
      if (delta?.type === "text_delta" && typeof delta.text === "string") reply += delta.text
    }
    // Google Gemini `/v1beta` prompt block feedback & candidate text parts (skipping `thought: true`).
    const promptFeedback = parsed.promptFeedback as Record<string, unknown> | undefined
    const blockReason = typeof promptFeedback?.blockReason === "string" ? promptFeedback.blockReason : undefined
    if (blockReason && blockReason !== "BLOCK_REASON_UNSPECIFIED") {
      error = `blocked: ${blockReason}`
    }
    const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : []
    for (const candidate of candidates) {
      const content = (candidate as Record<string, unknown> | undefined)?.content as Record<string, unknown> | undefined
      const parts = Array.isArray(content?.parts) ? content.parts : []
      for (const part of parts) {
        const p = part as Record<string, unknown> | undefined
        if (p?.thought === true) continue
        if (typeof p?.text === "string") reply += p.text
      }
    }
    const usageMeta = parsed.usageMetadata as Record<string, unknown> | undefined
    if (usageMeta && typeof usageMeta === "object") {
      const promptCount = typeof usageMeta.promptTokenCount === "number" ? usageMeta.promptTokenCount : undefined
      const cachedCount =
        typeof usageMeta.cachedContentTokenCount === "number" ? usageMeta.cachedContentTokenCount : undefined
      if (cachedCount !== undefined && (cachedCount > 0 || cached === 0)) cached = cachedCount
      if (promptCount !== undefined && (promptCount > 0 || total === 0)) total = promptCount
    }
    const messageObj = parsed.message as Record<string, unknown> | undefined
    const usage = (parsed.usage ?? messageObj?.usage) as Record<string, unknown> | undefined
    if (usage && typeof usage === "object") {
      const promptTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined
      const anthropicInput = typeof usage.input_tokens === "number" ? usage.input_tokens : undefined
      const details = usage.prompt_tokens_details as Record<string, unknown> | undefined
      const inputDetails = usage.input_tokens_details as Record<string, unknown> | undefined
      const cacheCreation = usage.cache_creation as Record<string, unknown> | undefined
      const c5m =
        typeof cacheCreation?.ephemeral_5m_input_tokens === "number"
          ? cacheCreation.ephemeral_5m_input_tokens
          : undefined
      const c1h =
        typeof cacheCreation?.ephemeral_1h_input_tokens === "number"
          ? cacheCreation.ephemeral_1h_input_tokens
          : undefined
      const creationFromObj = c5m !== undefined || c1h !== undefined ? (c5m ?? 0) + (c1h ?? 0) : undefined
      const cachedTokens =
        (typeof details?.cached_tokens === "number" ? details.cached_tokens : undefined) ??
        (typeof inputDetails?.cached_tokens === "number" ? inputDetails.cached_tokens : undefined) ??
        (typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : undefined)
      const creationTokens = [
        typeof details?.cached_creation_tokens === "number" ? details.cached_creation_tokens : undefined,
        typeof details?.cache_write_tokens === "number" ? details.cache_write_tokens : undefined,
        typeof inputDetails?.cache_write_tokens === "number" ? inputDetails.cache_write_tokens : undefined,
        typeof usage.claude_cache_creation_5_m_tokens === "number" ? usage.claude_cache_creation_5_m_tokens : undefined,
        typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : undefined,
        creationFromObj
      ].find((v) => v !== undefined && v > 0)
      // Never let a trailing Anthropic `message_delta` zero clobber positive `message_start` counts.
      if (cachedTokens !== undefined && (cachedTokens > 0 || cached === 0)) cached = cachedTokens
      if (creationTokens !== undefined && creationTokens > 0) written = creationTokens
      if (promptTokens !== undefined && promptTokens > 0) {
        total = promptTokens
      } else if (anthropicInput !== undefined && (anthropicInput > 0 || total === 0)) {
        total = Math.max(total, anthropicInput + cached + written)
      }
    }
  }

  let sawData = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (!data || data === "[DONE]") continue
    try {
      const parsed = JSON.parse(data) as Record<string, unknown>
      sawData = true
      consumeChunk(parsed)
    } catch {
      // Ignore malformed SSE lines.
    }
  }
  if (!sawData && text.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) consumeChunk(parsed)
    } catch {
      // Ignore unparseable JSON fallback.
    }
  }
  return { reply, error, total, cached, written }
}

export interface RouteGuardService {
  readonly getModelGroups: (
    ctx: UnoRouterConnectionContext,
    modelKey: string,
    refresh?: boolean
  ) => Effect.Effect<UnoRouterModelGroupsSnapshot, ModelListError>
  readonly getBalance: (ctx: UnoRouterConnectionContext, refresh?: boolean) => Effect.Effect<UnoRouterBalance>
  readonly getModelHealth: (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly modelKey: string
    readonly model: Model | null
    readonly connectionRouting: EffectiveUnoRouterRouting | undefined
    readonly connectionRawRouting: import("@dreamspan/shared/unorouterRouting.ts").UnoRouterRouting | undefined
    readonly refresh?: boolean | undefined
  }) => Effect.Effect<UnoRouterModelHealth>
  readonly getOverview: (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly models: ReadonlyArray<Model>
    readonly connectionRawRouting: import("@dreamspan/shared/unorouterRouting.ts").UnoRouterRouting | undefined
    readonly extraModels?: ReadonlyArray<string> | undefined
    readonly refresh?: boolean | undefined
  }) => Effect.Effect<UnoRouterOverview>
  readonly selectCandidates: (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly modelKey: string
    readonly routing: EffectiveUnoRouterRouting
    readonly chatId: ChatId | null
    readonly sessionId: string | null
    readonly promptTokensEstimate: number
    readonly isReasoning: boolean | null
    readonly excludeGroups?: ReadonlyArray<string> | undefined
  }) => Effect.Effect<{
    readonly snapshot: UnoRouterModelGroupsSnapshot | null
    readonly candidates: ReadonlyArray<EvaluatedUnoRouterGroup>
    readonly serving: EvaluatedUnoRouterGroup | null
    readonly error: string | null
  }>
  readonly verifyGroup: (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly modelKey: string
    readonly group: string
    readonly mode: "obedience" | "full"
    readonly isReasoning?: boolean | null | undefined
  }) => Effect.Effect<RouteGuardEntry>
  /** Runs a JIT obedience check on a failover candidate if untested and within budget. Returns false if quarantined. */
  readonly verifyFailoverCandidate: (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly modelKey: string
    readonly group: string
    readonly groupPrice: UnoRouterGroupInfo["price"] | null
    readonly routing: EffectiveUnoRouterRouting
    readonly isReasoning: boolean | null
  }) => Effect.Effect<boolean>
  readonly markCooldown: (
    connectionId: ConnectionId,
    modelKey: string,
    group: string,
    kind: "transient" | "channel_failed" | "consent",
    consent?: ConsentRequiredInfo | undefined,
    userId?: UserId | undefined
  ) => Effect.Effect<void>
  readonly recordStickiness: (
    connectionId: ConnectionId,
    modelKey: string,
    sessionKey: string | null,
    group: string
  ) => void
  readonly observeCompletedRequest: (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly modelKey: string
    readonly group: string
    readonly routing: EffectiveUnoRouterRouting
    readonly counts: {
      readonly inputUncached: number | null
      readonly cacheRead: number | null
      readonly cacheWrite: number | null
    }
    readonly textEstimate: { readonly tokens: number; readonly exact: boolean } | null
    readonly warmExpectedTokens: number
    readonly seenPrefixTokens: number
    readonly sameGroupAsLastTurn: boolean
    readonly isReasoning: boolean | null
    readonly succeeded: boolean
    readonly sessionKey?: string | null | undefined
    readonly firstPrefixHash?: string | null | undefined
    readonly prefixWasWarm?: boolean | undefined
    readonly routerKind?: "unorouter" | "inferhub" | "naga" | undefined
    readonly probeModelKey?: string | undefined
    readonly probeHeaders?: Readonly<Record<string, string>> | undefined
  }) => Effect.Effect<void>
  readonly observeRefusal: (input: {
    readonly userId: UserId
    readonly connectionId: ConnectionId
    readonly modelKey: string
    readonly group: string
    readonly kind: "hard" | "soft"
  }) => Effect.Effect<void>
  readonly observeDifferentialSuccess: (input: {
    readonly userId: UserId
    readonly connectionId: ConnectionId
    readonly modelKey: string
    readonly refusedGroups: ReadonlyArray<string>
    readonly succeededGroup: string
  }) => Effect.Effect<void>
  readonly enqueueExactCostReconcile: (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly requestId: LlmRequestId
    readonly upstreamRequestId: string
    readonly modelKey: string
    readonly routing?: EffectiveUnoRouterRouting | undefined
    readonly sessionKey?: string | null | undefined
    readonly firstPrefixHash?: string | null | undefined
    readonly prefixWasWarm?: boolean | undefined
    readonly textEstimate?: { readonly tokens: number; readonly exact: boolean } | null | undefined
    readonly observedInline?: boolean | undefined
  }) => void
  readonly resetModel: (
    userId: UserId,
    connectionId: ConnectionId,
    modelKey: string,
    routeId?: string | null | undefined
  ) => Effect.Effect<void>
  readonly cachedServingInfo: (
    connectionId: ConnectionId,
    modelKey: string
  ) => { readonly group: string; readonly info: UnoRouterGroupInfo } | null
  readonly getInferHubBalance: (ctx: UnoRouterConnectionContext, refresh?: boolean) => Effect.Effect<InferHubBalance>
  readonly getInferHubModelHealth: (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly modelKey: string
    readonly model: Model | null
    readonly connectionRawRouting: InferHubRouting | undefined
    readonly refresh?: boolean | undefined
  }) => Effect.Effect<InferHubModelHealth>
  readonly verifyInferHubRoute: (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly modelKey: string
    readonly routeModelKey: string
    readonly mode: "obedience" | "full"
    readonly isReasoning?: boolean | null | undefined
  }) => Effect.Effect<RouteGuardEntry>
  readonly getNagaBalance: (ctx: UnoRouterConnectionContext, refresh?: boolean) => Effect.Effect<NagaBalance>
  readonly getNagaModelHealth: (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly modelKey: string
    readonly model: Model | null
    readonly connectionRawRouting: NagaRouting | undefined
    readonly refresh?: boolean | undefined
  }) => Effect.Effect<NagaModelHealth>
  readonly verifyNagaModel: (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly modelKey: string
    readonly mode: "obedience" | "full"
    readonly isReasoning?: boolean | null | undefined
    readonly routing?: EffectiveNagaRouting | undefined
  }) => Effect.Effect<RouteGuardEntry>
  /** Clears cached auth backoffs, balance snapshots, and key-pin caches when a connection's token changes. */
  readonly clearConnectionCaches: (connectionId: ConnectionId) => void
}

export const makeRouteGuardService = (deps: {
  readonly reader: Reader["Service"]
  readonly writer: Writer["Service"]
  readonly now?: () => number
}): RouteGuardService => {
  const now = deps.now ?? Date.now

  const makeTtlCache = <V>(ttlMs: number) => {
    const entries = new Map<string, { readonly fetchedAt: number; readonly value: V }>()
    return {
      get: (key: string, refresh = false): V | undefined => {
        if (refresh) return undefined
        const hit = entries.get(key)
        return hit && now() - hit.fetchedAt < ttlMs ? hit.value : undefined
      },
      set: (key: string, value: V, fetchedAt = now()): void => {
        entries.set(key, { fetchedAt, value })
      },
      delete: (key: string): void => {
        entries.delete(key)
      }
    }
  }

  const defaultRouteGuardEntry = (
    modelKey: string,
    routeId: string,
    supplierKey: string | null,
    updatedAt = now()
  ): RouteGuardEntry => ({
    modelKey,
    routeId,
    supplierKey,
    verdict: "unknown",
    reason: null,
    obedience: null,
    cacheProbe: null,
    passive: emptyPassiveStats(),
    updatedAt
  })

  const withDefaultCacheRatios = (price: {
    readonly input: number
    readonly output: number
    readonly cacheRead?: number | undefined
    readonly cacheWrite?: number | undefined
    readonly cacheWriteLong?: number | undefined
  }): UnoRouterGroupInfo["price"] => ({
    input: price.input,
    output: price.output,
    cacheRead: price.cacheRead ?? price.input * 0.1,
    cacheWrite: price.cacheWrite ?? price.input * 1.25,
    cacheWriteLong: price.cacheWriteLong ?? price.input * 2.0
  })

  const groupsCache = new Map<string, UnoRouterModelGroupsSnapshot>()
  const groupsInFlight = new Map<string, Deferred.Deferred<UnoRouterModelGroupsSnapshot, ModelListError>>()
  const balanceCache = makeTtlCache<UnoRouterBalance>(BALANCE_TTL_MS)
  const inferHubBalanceCache = makeTtlCache<InferHubBalance>(BALANCE_TTL_MS)
  const inferHubCatalogCache = makeTtlCache<ReadonlyArray<InferHubCatalogModel>>(CATALOG_CACHE_TTL_MS)
  const nagaBalanceCache = makeTtlCache<NagaBalance>(BALANCE_TTL_MS)
  const nagaCatalogCache = makeTtlCache<ReadonlyArray<NagaCatalogModel>>(CATALOG_CACHE_TTL_MS)
  const keyPinsCache = makeTtlCache<Map<string, ReadonlyArray<string>>>(KEY_PINS_TTL_MS)
  const cooldowns = new Map<string, number>()
  const stickiness = new Map<string, { readonly group: string; readonly at: number }>()
  const sessionTurns = new Map<string, SessionTurnState>()
  const lastServing = new Map<string, { readonly group: string; readonly info: UnoRouterGroupInfo }>()
  const inFlightProbes = new Map<string, Deferred.Deferred<RouteGuardEntry>>()
  const pendingReconcile = new Map<string, PendingReconciliation>()
  const reconcileAuthBackoff = new Map<ConnectionId, number>()
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null

  const listReqOf = (ctx: UnoRouterConnectionContext): ListRequest => ({
    baseUrl: ctx.baseUrl,
    apiKey: ctx.apiKey,
    headers: ctx.headers,
    fetch: ctx.fetch,
    scrub: ctx.scrub
  })

  const cooldownKey = (connectionId: ConnectionId, modelKey: string, group: string) =>
    `${connectionId}|${unoRouterCatalogName(modelKey)}|${group}`

  const activeCooldownSet = (connectionId: ConnectionId, modelKey: string): Set<string> => {
    const t = now()
    const prefix = `${connectionId}|${unoRouterCatalogName(modelKey)}|`
    const out = new Set<string>()
    for (const [key, until] of cooldowns.entries()) {
      if (until <= t) {
        cooldowns.delete(key)
        continue
      }
      if (key.startsWith(prefix)) out.add(key.slice(prefix.length))
    }
    return out
  }

  const getModelGroups: RouteGuardService["getModelGroups"] = (ctx, modelKey, refresh = false) =>
    Effect.gen(function* () {
      const origin = unoRouterApiOrigin(ctx.baseUrl)
      const catalogModel = unoRouterCatalogName(modelKey)
      const cacheKey = `${origin}|${catalogModel}`
      const cached = groupsCache.get(cacheKey)
      if (!refresh && cached && now() - cached.fetchedAt < MODEL_GROUPS_TTL_MS) return cached
      const existing = groupsInFlight.get(cacheKey)
      if (existing) return yield* Deferred.await(existing)

      const deferred = yield* Deferred.make<UnoRouterModelGroupsSnapshot, ModelListError>()
      groupsInFlight.set(cacheKey, deferred)
      return yield* fetchUnoRouterModelGroups(listReqOf(ctx), catalogModel, now()).pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            groupsInFlight.delete(cacheKey)
            if (Exit.isSuccess(exit)) {
              groupsCache.set(cacheKey, exit.value)
              yield* Deferred.succeed(deferred, exit.value)
            } else {
              yield* Deferred.fail(
                deferred,
                Option.getOrElse(
                  Cause.findErrorOption(exit.cause),
                  () => new ModelListError({ reason: "network", status: null, message: "interrupted" })
                )
              )
            }
          })
        )
      )
    })

  const loadKeyPins = (
    ctx: UnoRouterConnectionContext,
    refresh = false
  ): Effect.Effect<Map<string, ReadonlyArray<string>>> =>
    Effect.gen(function* () {
      if (!ctx.accessToken) return new Map<string, ReadonlyArray<string>>()
      const cached = keyPinsCache.get(ctx.connectionId, refresh)
      if (cached) return cached
      const pins = yield* fetchUnoRouterKeyPins(listReqOf(ctx), ctx.accessToken).pipe(
        Effect.orElseSucceed(() => new Map<string, ReadonlyArray<string>>())
      )
      keyPinsCache.set(ctx.connectionId, pins)
      return pins
    })

  const readSpendToday = (userId: UserId, connectionId: ConnectionId): Effect.Effect<RouteGuardSpend> =>
    deps.reader
      .GetRouteGuardSpend({ userId, connectionId, dayUtc: utcDayOf(now()) })
      .pipe(Effect.orElseSucceed(() => ({ dayUtc: utcDayOf(now()), smallProbes: 0, fullProbes: 0, spendUsdMicros: 0 })))

  const budgetAllows = (
    spend: RouteGuardSpend,
    routing: EffectiveUnoRouterRouting,
    kind: "small" | "full"
  ): boolean => {
    if (spend.spendUsdMicros >= Math.round(routing.maxProbeUsdPerDay * 1e6)) return false
    if (kind === "small") return spend.smallProbes < routing.maxSmallProbesPerDay
    return spend.fullProbes < routing.maxFullProbesPerDay
  }

  const readEntries = (
    userId: UserId,
    connectionId: ConnectionId,
    modelKey?: string | null
  ): Effect.Effect<ReadonlyArray<RouteGuardEntry>> =>
    deps.reader
      .ListRouteGuardEntries({ userId, connectionId, ...(modelKey != null ? { modelKey } : {}) })
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<RouteGuardEntry>))

  const buildSupplierWarnings = (
    allEntries: ReadonlyArray<RouteGuardEntry>,
    currentModelKey: string
  ): Map<string, string> => {
    const t = now()
    const out = new Map<string, string>()
    for (const entry of allEntries) {
      if (entry.modelKey === currentModelKey || !entry.supplierKey) continue
      const v = effectiveVerdict(entry, t)
      if (isHardBadVerdict(v) && !out.has(entry.supplierKey)) {
        out.set(entry.supplierKey, `${v} on ${entry.modelKey}`)
      }
    }
    return out
  }

  /** Execute one streamed probe call (UnoRouter X-Group, InferHub prefix/model, or NagaAI model). */
  const executeProbeCall = (
    ctx: UnoRouterConnectionContext,
    modelKey: string,
    group: string | null,
    groupPrice: UnoRouterGroupInfo["price"] | null,
    body: Record<string, unknown>,
    options?: {
      readonly extraHeaders?: Readonly<Record<string, string>> | undefined
      readonly useUnoRouterLog?: boolean | undefined
    }
  ): Effect.Effect<{ readonly obs: ProbeCallObs; readonly consent: ConsentRequiredInfo | null }> =>
    Effect.gen(function* () {
      if (!ctx.apiKey) {
        return {
          obs: {
            total: 0,
            cached: 0,
            written: 0,
            costUsdMicros: 0,
            servedGroup: null,
            error: "no API key configured",
            reply: null
          },
          consent: null
        }
      }
      const origin = inferHubApiOrigin(ctx.baseUrl)
      const isAnthropic = ctx.wire === "anthropic"
      const isGoogle = ctx.wire === "google"
      const extractProbeText = (content: unknown): string => {
        if (typeof content === "string") return content
        if (!Array.isArray(content)) return ""
        return content
          .map((block) =>
            block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string"
              ? ((block as Record<string, unknown>).text as string)
              : ""
          )
          .filter(Boolean)
          .join("\n")
      }
      let googleResource: string | null = null
      if (isGoogle) {
        const targetModel = typeof body.model === "string" ? body.model : modelKey
        try {
          googleResource = encodeGoogleModelResource(validateGoogleModelResource(targetModel))
        } catch {
          return {
            obs: {
              total: 0,
              cached: 0,
              written: 0,
              costUsdMicros: 0,
              servedGroup: null,
              error: `Invalid Google model resource name: ${ctx.scrub(targetModel).slice(0, 120)}`,
              reply: null
            },
            consent: null
          }
        }
      }
      const url = isGoogle
        ? `${origin}/v1beta/${googleResource!}:streamGenerateContent?alt=sse`
        : isAnthropic
          ? `${origin}/v1/messages`
          : `${origin}/v1/chat/completions`
      const wireBody = isGoogle
        ? (() => {
            const rawMessages = Array.isArray(body.messages)
              ? (body.messages as ReadonlyArray<Record<string, unknown>>)
              : []
            const systemTexts = rawMessages
              .filter((m) => m.role === "system")
              .map((m) => extractProbeText(m.content))
              .filter((t) => t.length > 0)
            const toGoogleParts = (content: unknown): Array<Record<string, unknown>> => {
              if (typeof content === "string") return [{ text: content }]
              if (!Array.isArray(content)) return []
              const parts: Array<Record<string, unknown>> = []
              for (const block of content) {
                if (!block || typeof block !== "object") continue
                const b = block as Record<string, unknown>
                if (typeof b.text === "string" && b.text.length > 0) {
                  parts.push({ text: b.text })
                } else if (b.type === "image_url") {
                  const imgObj = b.image_url as Record<string, unknown> | undefined
                  const parsed = typeof imgObj?.url === "string" ? parseDataImageUri(imgObj.url) : null
                  if (parsed) parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.data } })
                }
              }
              return parts
            }
            const contents = rawMessages
              .filter((m) => m.role !== "system")
              .map((m) => ({
                role: m.role === "assistant" ? "model" : "user",
                parts: toGoogleParts(m.content)
              }))
            const targetModel = typeof body.model === "string" ? body.model : modelKey
            const generationConfig: Record<string, unknown> = {
              maxOutputTokens: typeof body.max_tokens === "number" ? body.max_tokens : 512,
              ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
              ...(isGemini4(targetModel) ? { thinkingConfig: { thinkingLevel: "LOW" } } : {})
            }
            return {
              ...(systemTexts.length > 0 ? { systemInstruction: { parts: [{ text: systemTexts.join("\n\n") }] } } : {}),
              contents,
              generationConfig
            }
          })()
        : isAnthropic
          ? (() => {
              const rawMessages = Array.isArray(body.messages)
                ? (body.messages as ReadonlyArray<Record<string, unknown>>)
                : []
              const systemBlocks: Array<Record<string, unknown>> = []
              for (const m of rawMessages) {
                if (m.role !== "system") continue
                if (typeof m.content === "string") {
                  systemBlocks.push({ type: "text", text: m.content })
                } else if (Array.isArray(m.content)) {
                  for (const block of m.content) {
                    if (block && typeof block === "object") systemBlocks.push(block as Record<string, unknown>)
                  }
                }
              }
              const toAnthropicContent = (content: unknown): unknown => {
                if (!Array.isArray(content)) return content
                return content.map((block) => {
                  if (!block || typeof block !== "object") return block
                  const b = block as Record<string, unknown>
                  if (b.type === "image_url") {
                    const imgObj = b.image_url as Record<string, unknown> | undefined
                    const parsed = typeof imgObj?.url === "string" ? parseDataImageUri(imgObj.url) : null
                    if (parsed) {
                      return {
                        type: "image",
                        source: { type: "base64", media_type: parsed.mimeType, data: parsed.data }
                      }
                    }
                  }
                  return block
                })
              }
              const nonSystem = rawMessages
                .filter((m) => m.role !== "system")
                .map((m) => ({ role: m.role, content: toAnthropicContent(m.content) }))
              return {
                model: body.model,
                max_tokens: body.max_tokens ?? 512,
                ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
                ...(body.routing !== undefined ? { routing: body.routing } : {}),
                ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
                messages: nonSystem,
                stream: true
              }
            })()
          : body
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)

      const response = yield* Effect.tryPromise({
        try: () =>
          ctx.fetch(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${ctx.apiKey}`,
              ...(isGoogle && ctx.apiKey ? { "x-goog-api-key": ctx.apiKey } : {}),
              ...(isAnthropic && ctx.apiKey ? { "x-api-key": ctx.apiKey } : {}),
              ...(isAnthropic ? { "anthropic-version": "2023-06-01" } : {}),
              ...(group ? { "x-group": group } : {}),
              ...(options?.extraHeaders ?? {}),
              ...ctx.headers
            },
            body: JSON.stringify(wireBody),
            signal: controller.signal
          }),
        catch: (err) => String(err)
      }).pipe(Effect.ensuring(Effect.sync(() => clearTimeout(timer))), Effect.result)

      if (response._tag === "Failure") {
        return {
          obs: {
            total: 0,
            cached: 0,
            written: 0,
            costUsdMicros: 0,
            servedGroup: null,
            error: ctx.scrub(response.failure).slice(0, 200),
            reply: null
          },
          consent: null
        }
      }

      const res = response.success
      const rid = res.headers.get("x-oneapi-request-id")?.trim() || null
      const text = yield* Effect.promise(() => res.text().catch(() => ""))

      if (!res.ok) {
        const consent = parseUnoRouterConsentError(res.status, text, modelKey, now())
        return {
          obs: {
            total: 0,
            cached: 0,
            written: 0,
            costUsdMicros: 0,
            servedGroup: null,
            error: `HTTP ${res.status}: ${ctx.scrub(text).slice(0, 200)}`,
            reply: null
          },
          consent: consent?.info ?? null
        }
      }

      const contentType = (res.headers.get("content-type") ?? "").toLowerCase()
      if (contentType.includes("application/json")) {
        try {
          const parsed = JSON.parse(text)
          const wrapped = classifyUnoRouterHttp200Error(parsed)
          if (wrapped) {
            const consent = wrapped.status === 403 ? parseUnoRouterConsentError(403, text, modelKey, now()) : null
            return {
              obs: {
                total: 0,
                cached: 0,
                written: 0,
                costUsdMicros: 0,
                servedGroup: null,
                error: `${wrapped.code || wrapped.status}: ${ctx.scrub(wrapped.message).slice(0, 200)}`,
                reply: null
              },
              consent: consent?.info ?? null
            }
          }
        } catch {
          // fall through
        }
      }

      const sse = parseSseProbeResponse(text)
      if (sse.error) {
        return {
          obs: {
            total: sse.total,
            cached: sse.cached,
            written: sse.written,
            costUsdMicros: 0,
            servedGroup: group,
            error: ctx.scrub(sse.error).slice(0, 200),
            reply: sse.reply || null
          },
          consent: null
        }
      }

      let total = sse.total
      let cached = sse.cached
      let written = sse.written
      const ihHeaderModel = res.headers.get("x-inferhub-model")?.trim() || null
      const ihHeaderPublisher = res.headers.get("x-inferhub-publisher")?.trim() || null
      let servedGroup: string | null =
        group ??
        (ihHeaderModel && inferHubUpstreamPrefix(ihHeaderModel) ? ihHeaderModel : null) ??
        ihHeaderPublisher ??
        ihHeaderModel
      let costUsdMicros = 0

      // Estimate probe cost from group price; if Access Token is configured and request id exists,
      // optionally read exact log counts once (after a short wait) for maximum probe accuracy.
      if (groupPrice) {
        const uncached = Math.max(0, total - cached - written)
        const usd =
          (uncached * groupPrice.input +
            cached * groupPrice.cacheRead +
            written * groupPrice.cacheWrite +
            32 * groupPrice.output) /
          1e6
        costUsdMicros = Math.max(0, Math.round(usd * 1e6))
      }

      if (options?.useUnoRouterLog !== false && ctx.accessToken && rid) {
        yield* Effect.sleep("2 seconds")
        const logEntries = yield* fetchUnoRouterLogEntries(listReqOf(ctx), ctx.accessToken, {
          requestId: rid,
          pageSize: 5
        }).pipe(Effect.orElseSucceed(() => []))
        const matched = logEntries.find((e) => e.requestId === rid)
        if (matched) {
          total = matched.totalInput || total
          cached = matched.cached
          written = matched.cacheWrite
          servedGroup = matched.group ?? servedGroup
          costUsdMicros = Math.round(matched.costUsd * 1e6)
        }
      }

      return {
        obs: {
          total,
          cached,
          written,
          costUsdMicros,
          servedGroup,
          error: null,
          reply: sse.reply
        },
        consent: null
      }
    })

  const upsertEntry = (userId: UserId, connectionId: ConnectionId, entry: RouteGuardEntry): Effect.Effect<void> =>
    deps.writer
      .UpsertRouteGuardEntry({ userId, connectionId, entry })
      .pipe(Effect.catch((e) => Effect.logWarning("routeGuard: upsert failed", e)))

  const recordSpend = (
    userId: UserId,
    connectionId: ConnectionId,
    smallProbes: number,
    fullProbes: number,
    spendUsdMicros: number
  ): Effect.Effect<void> =>
    deps.writer
      .AddRouteGuardSpend({
        userId,
        connectionId,
        dayUtc: utcDayOf(now()),
        smallProbes,
        fullProbes,
        spendUsdMicros,
        now: now()
      })
      .pipe(
        Effect.asVoid,
        Effect.catch((e) => Effect.logWarning("routeGuard: spend record failed", e))
      )

  /** Lightweight ~150-token obedience + stripped-prompt + injected-preamble check (with 2-strike confirm). */
  const runObedienceProbe = (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly modelKey: string
    readonly group: string
    readonly groupPrice: UnoRouterGroupInfo["price"] | null
    readonly existing: RouteGuardEntry | undefined
    readonly isReasoning: boolean | null
    readonly confirmOnFail: boolean
    readonly wireModelKey?: string | undefined
    readonly sendXGroup?: boolean | undefined
    readonly supplierKeyOverride?: string | null | undefined
    readonly extraHeaders?: Readonly<Record<string, string>> | undefined
    readonly nagaRouting?: EffectiveNagaRouting | undefined
  }): Effect.Effect<RouteGuardEntry> =>
    Effect.gen(function* () {
      const {
        ctx,
        modelKey,
        group,
        groupPrice,
        existing,
        isReasoning,
        confirmOnFail,
        wireModelKey = modelKey,
        sendXGroup = true,
        supplierKeyOverride,
        extraHeaders,
        nagaRouting
      } = input
      const supplierKey =
        supplierKeyOverride !== undefined ? supplierKeyOverride : unoRouterSupplierKey(group, modelKey)
      const base: RouteGuardEntry = existing ?? defaultRouteGuardEntry(modelKey, group, supplierKey)

      const runOnce = () =>
        Effect.gen(function* () {
          const nonce = randomUUID().replace(/-/g, "")
          const prompt = buildSmallObediencePrompt(nonce)
          const baseBody: Record<string, unknown> = {
            model: wireModelKey,
            max_tokens: isReasoning === false ? 48 : 512,
            stream: true,
            stream_options: { include_usage: true },
            messages: [
              { role: "system", content: prompt.system },
              { role: "user", content: "Reply with OK." }
            ]
          }
          const body = nagaRouting ? applyNagaRoutingPayload(baseBody, nagaRouting) : baseBody
          const { obs, consent } = yield* executeProbeCall(
            ctx,
            wireModelKey,
            sendXGroup ? group : null,
            groupPrice,
            body,
            { extraHeaders, useUnoRouterLog: sendXGroup }
          )
          return { obs, consent, codeWord: prompt.codeWord }
        })

      let first = yield* runOnce()
      let totalCost = first.obs.costUsdMicros
      let probeCount = 1

      if (first.consent) {
        cooldowns.set(cooldownKey(ctx.connectionId, modelKey, group), now() + COOLDOWN_CONSENT_MS)
        const updated: RouteGuardEntry = {
          ...base,
          passive: { ...base.passive, consentRequired: first.consent },
          updatedAt: now()
        }
        yield* upsertEntry(ctx.userId, ctx.connectionId, updated)
        return updated
      }

      if (first.obs.error) {
        cooldowns.set(cooldownKey(ctx.connectionId, modelKey, group), now() + COOLDOWN_TRANSIENT_MS)
        yield* recordSpend(ctx.userId, ctx.connectionId, probeCount, 0, totalCost)
        return base
      }

      // Check injected preambles (>500t), stripped system prompts (<60t), cold-nonce fake cache, and code-word compliance.
      const judgeOne = (res: typeof first) => judgeObedienceProbeObs({ obs: res.obs, expectedCodeWord: res.codeWord })

      let judged = judgeOne(first)
      if (judged.inconclusive) {
        yield* recordSpend(ctx.userId, ctx.connectionId, probeCount, 0, totalCost)
        return base
      }

      let fails = judged.obeys ? 0 : (base.obedience?.obeys === false ? base.obedience.fails : 0) + 1
      // Two-strike immediate confirmation so a single fluke never condemns a good group,
      // while a genuine system-prompt dropper / injected preamble / cold fake-cache scam is caught before Turn 1.
      if (!judged.obeys && fails < 2 && confirmOnFail) {
        const second = yield* runOnce()
        probeCount += 1
        totalCost += second.obs.costUsdMicros
        if (!second.obs.error && !second.consent) {
          const judged2 = judgeOne(second)
          if (!judged2.inconclusive) {
            first = second
            judged = judged2
            fails = judged2.obeys ? 0 : fails + 1
          }
        }
      }

      yield* recordSpend(ctx.userId, ctx.connectionId, probeCount, 0, totalCost)
      const obedience: ObedienceRecord = {
        obeys: judged.obeys,
        fails,
        reason: judged.reason,
        promptTokens: first.obs.total > 0 ? first.obs.total : null,
        probedAt: now(),
        costUsdMicros: totalCost
      }
      const badVerdict: RouteVerdict = judged.verdict ?? "ignores_system"
      const nextVerdict: RouteVerdict =
        !judged.obeys && fails >= 2
          ? badVerdict
          : judged.obeys && base.verdict === "ignores_system"
            ? "unknown"
            : base.verdict
      const updated: RouteGuardEntry = {
        ...base,
        verdict: nextVerdict,
        reason: nextVerdict === badVerdict && !judged.obeys ? judged.reason : base.reason,
        obedience,
        passive: { ...base.passive, consentRequired: null },
        updatedAt: now()
      }
      yield* upsertEntry(ctx.userId, ctx.connectionId, updated)
      return updated
    })

  /** Full cold+repeat cache & billing probe (or single cold-nonce fake-cache confirmation). */
  const runCacheProbe = (input: {
    readonly ctx: UnoRouterConnectionContext
    readonly modelKey: string
    readonly group: string
    readonly groupPrice: UnoRouterGroupInfo["price"] | null
    readonly existing: RouteGuardEntry | undefined
    readonly allModelEntries: ReadonlyArray<RouteGuardEntry>
    readonly facts?: number | undefined
    readonly stopIfFakeCache?: boolean | undefined
    readonly isReasoning?: boolean | null | undefined
    readonly supportsVision?: boolean | null | undefined
    readonly wireModelKey?: string | undefined
    readonly sendXGroup?: boolean | undefined
    readonly supplierKeyOverride?: string | null | undefined
    readonly extraHeaders?: Readonly<Record<string, string>> | undefined
    readonly nagaRouting?: EffectiveNagaRouting | undefined
  }): Effect.Effect<RouteGuardEntry> =>
    Effect.gen(function* () {
      const {
        ctx,
        modelKey,
        group,
        groupPrice,
        existing,
        allModelEntries,
        facts = 450,
        stopIfFakeCache = false,
        isReasoning = null,
        supportsVision = null,
        wireModelKey = modelKey,
        sendXGroup = true,
        supplierKeyOverride,
        extraHeaders,
        nagaRouting
      } = input
      const supplierKey =
        supplierKeyOverride !== undefined ? supplierKeyOverride : unoRouterSupplierKey(group, modelKey)
      const base: RouteGuardEntry = existing ?? defaultRouteGuardEntry(modelKey, group, supplierKey)

      const nonce = randomUUID().replace(/-/g, "")
      const prompt = buildFullCacheProbePrompt(nonce, facts)
      const needsMarker = ctx.wire !== "google" && (ctx.wire === "anthropic" || modelNeedsCacheControl(wireModelKey))
      const systemContent = needsMarker
        ? [{ type: "text", text: prompt.system, cache_control: { type: "ephemeral" } }]
        : prompt.system
      const probeSessionId = `probe-${nonce}`
      const probeHeaders: Record<string, string> = {
        ...(extraHeaders ?? {}),
        ...(!sendXGroup ? { "x-session-id": probeSessionId } : {})
      }
      const baseBody: Record<string, unknown> = {
        model: wireModelKey,
        max_tokens: isReasoning === false ? 48 : 512,
        stream: true,
        stream_options: { include_usage: true },
        messages: [
          { role: "system", content: systemContent },
          { role: "user", content: "Reply with OK." }
        ]
      }
      const body = nagaRouting ? applyNagaRoutingPayload(baseBody, nagaRouting) : baseBody
      const coldRes = yield* executeProbeCall(ctx, wireModelKey, sendXGroup ? group : null, groupPrice, body, {
        extraHeaders: probeHeaders,
        useUnoRouterLog: sendXGroup
      })
      let totalCost = coldRes.obs.costUsdMicros

      if (coldRes.consent) {
        cooldowns.set(cooldownKey(ctx.connectionId, modelKey, group), now() + COOLDOWN_CONSENT_MS)
        const updated: RouteGuardEntry = {
          ...base,
          passive: { ...base.passive, consentRequired: coldRes.consent },
          updatedAt: now()
        }
        yield* upsertEntry(ctx.userId, ctx.connectionId, updated)
        return updated
      }

      const repeats: Array<ProbeCallObs> = []
      const allowance = Math.max(1024, Math.floor(coldRes.obs.total / 20))
      const obviousFakeCache = coldRes.obs.error === null && coldRes.obs.cached > allowance

      if (coldRes.obs.error === null && !(stopIfFakeCache && obviousFakeCache)) {
        for (let i = 0; i < 2; i++) {
          yield* Effect.sleep("2 seconds")
          const rep = yield* executeProbeCall(ctx, wireModelKey, sendXGroup ? group : null, groupPrice, body, {
            extraHeaders: probeHeaders,
            useUnoRouterLog: sendXGroup
          })
          totalCost += rep.obs.costUsdMicros
          repeats.push(rep.obs)
          const enough =
            rep.obs.error !== null ||
            rep.obs.cached >= 0.5 * Math.max(1, rep.obs.total) ||
            (coldRes.obs.written === 0 && rep.obs.cached === 0)
          if (enough) break
        }
      }

      const peerTotals = allModelEntries
        .filter(
          (e) =>
            e.routeId !== group &&
            e.cacheProbe?.promptChars === prompt.chars &&
            e.cacheProbe.cold &&
            e.cacheProbe.cold.error === null &&
            e.cacheProbe.cold.total > 0 &&
            e.verdict !== "ignores_system"
        )
        .map((e) => e.cacheProbe!.cold!.total)

      let judged =
        stopIfFakeCache && obviousFakeCache
          ? {
              verdict: "fake_cache" as RouteVerdict,
              reason: `confirmed fake cache: reported ${coldRes.obs.cached} of ${coldRes.obs.total} tokens cached on a random-nonce prompt`
            }
          : judgeFullCacheProbe({
              cold: coldRes.obs,
              repeats,
              requestedGroup: sendXGroup ? group : (coldRes.obs.servedGroup ?? group),
              promptChars: prompt.chars,
              expectedCodeWord: prompt.codeWord,
              peerTotals
            })

      // Inline base64 64x64 PNG vision & model-consistency probe on vision-capable full probes
      // (zero external URLs, catches dropped vision, hidden preambles, and non-matching vision encoders).
      let visionProbe: VisionProbeRecord | undefined
      if (
        !stopIfFakeCache &&
        supportsVision === true &&
        !isHardBadVerdict(judged.verdict) &&
        judged.verdict !== "error"
      ) {
        const textMaxTokens = isReasoning === false ? 32 : 128
        const imageMaxTokens = isReasoning === false ? 32 : 512
        const textBodyBase: Record<string, unknown> = {
          model: wireModelKey,
          max_tokens: textMaxTokens,
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: "user", content: VISION_PROBE_PROMPT }]
        }
        const imageBodyBase: Record<string, unknown> = {
          model: wireModelKey,
          max_tokens: imageMaxTokens,
          stream: true,
          stream_options: { include_usage: true },
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: VISION_PROBE_PROMPT },
                { type: "image_url", image_url: { url: VISION_PROBE_PNG_DATA_URI } }
              ]
            }
          ]
        }
        const textBody = nagaRouting ? applyNagaRoutingPayload(textBodyBase, nagaRouting) : textBodyBase
        const imageBody = nagaRouting ? applyNagaRoutingPayload(imageBodyBase, nagaRouting) : imageBodyBase
        const textVis = yield* executeProbeCall(ctx, wireModelKey, sendXGroup ? group : null, groupPrice, textBody, {
          extraHeaders: probeHeaders,
          useUnoRouterLog: sendXGroup
        })
        totalCost += textVis.obs.costUsdMicros
        const imgVis = yield* executeProbeCall(ctx, wireModelKey, sendXGroup ? group : null, groupPrice, imageBody, {
          extraHeaders: probeHeaders,
          useUnoRouterLog: sendXGroup
        })
        totalCost += imgVis.obs.costUsdMicros
        const peerDeltas = allModelEntries
          .filter((e) => e.routeId !== group && e.cacheProbe?.visionProbe?.ok === true)
          .map((e) => e.cacheProbe?.visionProbe?.imageDelta)
          .filter((d): d is number => typeof d === "number" && d > 0)
        const judgedVision = judgeVisionProbe({
          modelKey,
          textObs: textVis.obs,
          imageObs: imgVis.obs,
          peerDeltas
        })
        if (judgedVision) {
          visionProbe = judgedVision
          if (!judgedVision.ok) {
            judged = { verdict: "billing", reason: judgedVision.reason }
          }
        }
      }

      yield* recordSpend(ctx.userId, ctx.connectionId, 0, 1, totalCost)

      const t = now()
      const updated: RouteGuardEntry = {
        ...base,
        verdict: judged.verdict,
        reason: judged.reason,
        cacheProbe: {
          verdict: judged.verdict,
          reason: judged.reason,
          probedAt: t,
          passive: false,
          promptChars: prompt.chars,
          costUsdMicros: totalCost,
          cold: coldRes.obs,
          repeats,
          ...(visionProbe ? { visionProbe } : {})
        },
        passive: {
          ...base.passive,
          suspectedReason: judged.verdict === "good" ? null : base.passive.suspectedReason,
          suspectedAt: judged.verdict === "good" ? null : base.passive.suspectedAt,
          consentRequired: null
        },
        updatedAt: t
      }
      yield* upsertEntry(ctx.userId, ctx.connectionId, updated)
      return updated
    })

  /** Deduplicated probe entry point so concurrent sends never double-probe the same group. */
  const runProbeSingleFlight = (key: string, effect: Effect.Effect<RouteGuardEntry>): Effect.Effect<RouteGuardEntry> =>
    Effect.gen(function* () {
      const existing = inFlightProbes.get(key)
      if (existing) return yield* Deferred.await(existing)
      const deferred = yield* Deferred.make<RouteGuardEntry>()
      inFlightProbes.set(key, deferred)
      return yield* effect.pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            inFlightProbes.delete(key)
            if (Exit.isSuccess(exit)) yield* Deferred.succeed(deferred, exit.value)
            else yield* Deferred.failCause(deferred, exit.cause)
          })
        )
      )
    })

  const getBalance: RouteGuardService["getBalance"] = (ctx, refresh = false) =>
    Effect.gen(function* () {
      const spendToday = yield* readSpendToday(ctx.userId, ctx.connectionId)
      const cached = balanceCache.get(ctx.connectionId, refresh)
      if (cached) return { ...cached, spendToday }
      const fetched = yield* fetchUnoRouterBalance(listReqOf(ctx)).pipe(Effect.result)
      if (fetched._tag === "Failure") {
        return {
          availableUsd: null,
          accountUsedUsd: null,
          keyName: null,
          keyUsedUsd: null,
          keyUnlimited: null,
          fetchedAt: now(),
          spendToday,
          error: ctx.scrub(fetched.failure.message)
        }
      }
      const result: UnoRouterBalance = {
        ...fetched.success,
        fetchedAt: now(),
        spendToday,
        error: null
      }
      balanceCache.set(ctx.connectionId, result, result.fetchedAt)
      return result
    })

  const toGroupStatus = (e: EvaluatedUnoRouterGroup): UnoRouterGroupStatus => ({
    info: e.info,
    guard: e.guard,
    verdict: e.verdict,
    obeysSystem: e.obeysSystem,
    unconfirmedObedienceFailure: e.unconfirmedObedienceFailure,
    elevatedRefusals: e.elevatedRefusals,
    supplierWarned: e.supplierWarned,
    builtInStatus: e.builtInStatus,
    ignoredBy: e.ignoredBy,
    eligible: e.eligible,
    reasons: [...e.reasons],
    serving: e.serving,
    pinnedOnKey: e.pinnedOnKey,
    sticky: e.sticky,
    coolingDown: e.coolingDown,
    rank: e.rank
  })

  const getModelHealth: RouteGuardService["getModelHealth"] = ({
    ctx,
    modelKey,
    model,
    connectionRawRouting,
    refresh = false
  }) =>
    Effect.gen(function* () {
      const merged = mergeUnoRouterRouting(
        connectionRawRouting,
        { ...model?.upstream.settings, ...model?.overrides.settings }.unorouter
      )
      const [snapshotRes, allEntries, keyPinsMap] = yield* Effect.all([
        getModelGroups(ctx, modelKey, refresh).pipe(Effect.result),
        readEntries(ctx.userId, ctx.connectionId, null),
        loadKeyPins(ctx, refresh)
      ])
      if (snapshotRes._tag === "Failure") {
        return {
          modelKey,
          modelId: model?.id ?? null,
          modelName: model?.overrides.name ?? model?.upstream.name ?? null,
          fetchedAt: now(),
          isFree: modelKey.endsWith(":free"),
          online: false,
          listPrice: null,
          currentPrice: null,
          currentGroup: null,
          discountPct: null,
          routingMode: merged.effective.routingMode,
          keyPins: [],
          issues: [{ level: "error", text: ctx.scrub(snapshotRes.failure.message) }],
          groups: [],
          error: ctx.scrub(snapshotRes.failure.message)
        }
      }
      const snapshot = snapshotRes.success
      const modelEntries = new Map(
        allEntries
          .filter((e) => e.modelKey === modelKey || e.modelKey === snapshot.modelName)
          .map((e) => [e.routeId, e])
      )
      const supplierWarnings = buildSupplierWarnings(allEntries, modelKey)
      const keyPins = keyPinsMap.get(modelKey) ?? keyPinsMap.get(snapshot.modelName) ?? []
      const evalResult = evaluateUnoRouterGroups({
        modelKey,
        groups: snapshot.groups,
        routing: merged.effective,
        guards: modelEntries,
        supplierWarnings,
        keyPins,
        coolingDown: activeCooldownSet(ctx.connectionId, modelKey),
        now: now()
      })
      if (evalResult.serving) {
        lastServing.set(`${ctx.connectionId}|${unoRouterCatalogName(modelKey)}`, {
          group: evalResult.serving.info.group,
          info: evalResult.serving.info
        })
      }
      return {
        modelKey,
        modelId: model?.id ?? null,
        modelName: model?.overrides.name ?? model?.upstream.name ?? null,
        fetchedAt: snapshot.fetchedAt,
        isFree: snapshot.isFree,
        online: snapshot.online,
        listPrice: snapshot.listPrice,
        currentPrice: evalResult.serving?.info.price ?? null,
        currentGroup: evalResult.serving?.info.group ?? null,
        discountPct: evalResult.serving?.info.discountPct ?? null,
        routingMode: merged.effective.routingMode,
        keyPins: [...keyPins],
        issues: [...evalResult.issues],
        groups: evalResult.groups.map(toGroupStatus),
        error: null
      }
    })

  const getOverview: RouteGuardService["getOverview"] = ({
    ctx,
    models,
    connectionRawRouting,
    extraModels = [],
    refresh = false
  }) =>
    Effect.gen(function* () {
      const merged = mergeUnoRouterRouting(connectionRawRouting, undefined)
      const [recentKeys, spendToday, keyPinsMap] = yield* Effect.all([
        deps.reader
          .ListConnectionRecentModels({ userId: ctx.userId, connectionId: ctx.connectionId, limit: 25 })
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>)),
        readSpendToday(ctx.userId, ctx.connectionId),
        loadKeyPins(ctx, refresh)
      ])
      const byKey = new Map(models.map((m) => [m.key, m]))
      // Dynamic model set: explicitly requested models + recently used/guarded models + models with overrides/key pins.
      const orderedKeys: Array<string> = []
      const seen = new Set<string>()
      const addKey = (key: string) => {
        const trimmed = key.trim()
        if (!trimmed || seen.has(trimmed)) return
        seen.add(trimmed)
        orderedKeys.push(trimmed)
      }
      for (const k of extraModels) addKey(k)
      for (const k of recentKeys) addKey(k)
      for (const m of models) {
        if (m.overrides.settings?.unorouter !== undefined) addKey(m.key)
      }
      for (const k of keyPinsMap.keys()) addKey(k)

      const limited = orderedKeys.slice(0, 30)
      const healthRows = yield* Effect.forEach(
        limited,
        (modelKey) =>
          getModelHealth({
            ctx,
            modelKey,
            model: byKey.get(modelKey) ?? null,
            connectionRouting: merged.effective,
            connectionRawRouting,
            refresh
          }),
        { concurrency: 4 }
      )

      return {
        connectionId: ctx.connectionId,
        checkedAt: now(),
        hasAccessToken: ctx.accessToken !== null,
        spendToday,
        maxSmallProbesPerDay: merged.effective.maxSmallProbesPerDay,
        maxFullProbesPerDay: merged.effective.maxFullProbesPerDay,
        maxProbeUsdPerDay: merged.effective.maxProbeUsdPerDay,
        models: healthRows
      }
    })

  const selectCandidates: RouteGuardService["selectCandidates"] = ({
    ctx,
    modelKey,
    routing,
    chatId,
    sessionId,
    promptTokensEstimate,
    isReasoning,
    excludeGroups
  }) =>
    Effect.gen(function* () {
      const snapshotRes = yield* getModelGroups(ctx, modelKey, false).pipe(Effect.result)
      if (snapshotRes._tag === "Failure") {
        // An unpinned request could silently bypass a managed built-in block.
        if (hasUnoRouterBuiltInBlocks(modelKey, routing)) {
          return {
            snapshot: null,
            candidates: [],
            serving: null,
            error:
              "Could not load UnoRouter suppliers for " +
              modelKey +
              ". Retry when the catalog is available so Dreamspan can enforce its built-in blocklist."
          }
        }
        return { snapshot: null, candidates: [], serving: null, error: null }
      }
      const snapshot = snapshotRes.success
      const allEntries = yield* readEntries(ctx.userId, ctx.connectionId, null)
      const modelEntries = new Map(
        allEntries
          .filter((e) => e.modelKey === modelKey || e.modelKey === snapshot.modelName)
          .map((e) => [e.routeId, e])
      )
      const supplierWarnings = buildSupplierWarnings(allEntries, modelKey)
      const excludeSet = excludeGroups && excludeGroups.length > 0 ? new Set(excludeGroups) : undefined

      // Resolve chat/branch stickiness (in-memory first, then last completed ledger upstream across restarts).
      const stickKey = sessionId ? `${ctx.connectionId}|${unoRouterCatalogName(modelKey)}|${sessionId}` : null
      let stickyGroup = stickKey ? (stickiness.get(stickKey)?.group ?? null) : null
      if (stickyGroup === null && chatId !== null) {
        const lastRow = yield* deps.reader
          .GetLastChatUpstream({ userId: ctx.userId, connectionId: ctx.connectionId, modelKey, chatId })
          .pipe(Effect.orElseSucceed(() => null))
        if (lastRow && lastRow.upstream && now() - lastRow.endedAt < 60 * 60 * 1000) {
          stickyGroup = lastRow.upstream
          if (stickKey) stickiness.set(stickKey, { group: lastRow.upstream, at: lastRow.endedAt })
        }
      }

      const evalNow = () =>
        evaluateUnoRouterGroups({
          modelKey,
          groups: snapshot.groups,
          routing,
          guards: modelEntries,
          supplierWarnings,
          stickyGroup,
          excludeGroups: excludeSet,
          coolingDown: activeCooldownSet(ctx.connectionId, modelKey),
          now: now()
        })

      let evaluated = evalNow()

      if (routing.routingMode === "auto") {
        return { snapshot, candidates: evaluated.orderedCandidates, serving: evaluated.serving, error: null }
      }

      // JIT pre-flight vetting: runs strictly on-demand before sending to the top untested candidate.
      if (routing.protection === "passive_obedience" || routing.protection === "strict_cache") {
        const reasoningHint = isReasoning ?? snapshot.isReasoning

        for (let attempt = 0; attempt < 3; attempt++) {
          const top = evaluated.orderedCandidates[0]
          if (!top) break

          const spendSmall = yield* readSpendToday(ctx.userId, ctx.connectionId)
          const needObedience =
            routeFollowsSystem(top.guard ?? undefined, now(), DEFAULT_OBEDIENCE_TTL_MS) === null &&
            budgetAllows(spendSmall, routing, "small")

          if (needObedience) {
            const updated = yield* runProbeSingleFlight(
              `obedience|${ctx.connectionId}|${modelKey}|${top.info.group}`,
              runObedienceProbe({
                ctx,
                modelKey,
                group: top.info.group,
                groupPrice: top.info.price,
                existing: top.guard ?? undefined,
                isReasoning: reasoningHint,
                confirmOnFail: true
              })
            )
            modelEntries.set(updated.routeId, updated)
            evaluated = evalNow()
            // If top group just got quarantined or cooled down, loop to check the next candidate.
            if (evaluated.orderedCandidates[0]?.info.group !== top.info.group) continue
          }

          const updatedTop = evaluated.orderedCandidates[0]
          if (!updatedTop) break

          const spendFull = yield* readSpendToday(ctx.userId, ctx.connectionId)
          const wantStrictCache =
            (routing.protection === "strict_cache" ||
              (routing.preVerifyLargePromptTokens > 0 &&
                promptTokensEstimate >= routing.preVerifyLargePromptTokens &&
                updatedTop.info.price.input >= 0.5)) &&
            updatedTop.verdict === "unknown" &&
            !snapshot.isFree &&
            budgetAllows(spendFull, routing, "full")

          if (wantStrictCache) {
            const updated = yield* runProbeSingleFlight(
              `full|${ctx.connectionId}|${modelKey}|${updatedTop.info.group}`,
              runCacheProbe({
                ctx,
                modelKey,
                group: updatedTop.info.group,
                groupPrice: updatedTop.info.price,
                existing: updatedTop.guard ?? undefined,
                allModelEntries: [...modelEntries.values()],
                isReasoning: reasoningHint,
                supportsVision: snapshot.supportsVision
              })
            )
            modelEntries.set(updated.routeId, updated)
            evaluated = evalNow()
            if (evaluated.orderedCandidates[0]?.info.group !== updatedTop.info.group) continue
          }

          break
        }
      }

      if (evaluated.orderedCandidates.length === 0) {
        const consentGroup = evaluated.groups.find((g) => g.guard?.passive.consentRequired)
        const consentHint = consentGroup?.guard?.passive.consentRequired
          ? ` Consent required at ${consentGroup.guard.passive.consentRequired.url}`
          : ""
        const reason =
          snapshot.groups.length === 0
            ? `UnoRouter currently has no live supplier groups for ${modelKey}.`
            : `No UnoRouter supplier group for ${modelKey} matches your routing/protection settings.${consentHint}`
        const advice = evaluated.groups.some((g) => g.builtInStatus === "blocked")
          ? " Review Dreamspan’s built-in blocklist under Connections → Routing or allow a group under Suppliers."
          : ""
        return { snapshot, candidates: [], serving: null, error: reason + advice }
      }

      const best = evaluated.orderedCandidates[0]!
      lastServing.set(`${ctx.connectionId}|${unoRouterCatalogName(modelKey)}`, {
        group: best.info.group,
        info: best.info
      })
      return { snapshot, candidates: evaluated.orderedCandidates, serving: best, error: null }
    })

  const runVerification = (input: {
    readonly keyPrefix: string
    readonly ctx: UnoRouterConnectionContext
    readonly modelKey: string
    readonly group: string
    readonly mode: "obedience" | "full"
    readonly groupPrice: UnoRouterGroupInfo["price"] | null
    readonly existing: RouteGuardEntry | undefined
    readonly allModelEntries: ReadonlyArray<RouteGuardEntry>
    readonly isReasoning: boolean | null
    readonly supportsVision?: boolean | null | undefined
    readonly wireModelKey?: string | undefined
    readonly sendXGroup?: boolean | undefined
    readonly supplierKeyOverride?: string | null | undefined
    readonly extraHeaders?: Readonly<Record<string, string>> | undefined
    readonly nagaRouting?: EffectiveNagaRouting | undefined
  }): Effect.Effect<RouteGuardEntry> => {
    const shared = {
      ctx: input.ctx,
      modelKey: input.modelKey,
      group: input.group,
      groupPrice: input.groupPrice,
      existing: input.existing,
      isReasoning: input.isReasoning,
      wireModelKey: input.wireModelKey,
      sendXGroup: input.sendXGroup,
      supplierKeyOverride: input.supplierKeyOverride,
      extraHeaders: input.extraHeaders,
      nagaRouting: input.nagaRouting
    }
    const flightKey = `${input.keyPrefix}${input.mode}|${input.ctx.connectionId}|${input.modelKey}|${input.group}`
    return input.mode === "obedience"
      ? runProbeSingleFlight(flightKey, runObedienceProbe({ ...shared, confirmOnFail: true }))
      : runProbeSingleFlight(
          flightKey,
          runCacheProbe({ ...shared, allModelEntries: input.allModelEntries, supportsVision: input.supportsVision })
        )
  }

  const verifyGroup: RouteGuardService["verifyGroup"] = ({ ctx, modelKey, group, mode, isReasoning = null }) =>
    Effect.gen(function* () {
      const [snapshotRes, allEntries] = yield* Effect.all([
        getModelGroups(ctx, modelKey, false).pipe(Effect.result),
        readEntries(ctx.userId, ctx.connectionId, modelKey)
      ])
      const snapshot = snapshotRes._tag === "Success" ? snapshotRes.success : null
      const info = snapshot?.groups.find((g) => g.group === group)
      return yield* runVerification({
        keyPrefix: "",
        ctx,
        modelKey,
        group,
        mode,
        groupPrice: info?.price ?? null,
        existing: allEntries.find((e) => e.routeId === group),
        allModelEntries: allEntries,
        isReasoning: isReasoning ?? snapshot?.isReasoning ?? null,
        supportsVision: snapshot?.supportsVision ?? null
      })
    })

  const verifyFailoverCandidate: RouteGuardService["verifyFailoverCandidate"] = ({
    ctx,
    modelKey,
    group,
    groupPrice,
    routing,
    isReasoning
  }) =>
    Effect.gen(function* () {
      if (routing.protection !== "passive_obedience" && routing.protection !== "strict_cache") return true
      const [entries, spend] = yield* Effect.all([
        readEntries(ctx.userId, ctx.connectionId, modelKey),
        readSpendToday(ctx.userId, ctx.connectionId)
      ])
      const existing = entries.find((e) => e.routeId === group)
      const obeys = routeFollowsSystem(existing, now(), DEFAULT_OBEDIENCE_TTL_MS)
      if (obeys === false) return false
      if (obeys === true) return true
      if (!budgetAllows(spend, routing, "small")) return true
      const updated = yield* runProbeSingleFlight(
        `obedience|${ctx.connectionId}|${modelKey}|${group}`,
        runObedienceProbe({
          ctx,
          modelKey,
          group,
          groupPrice,
          existing,
          isReasoning,
          confirmOnFail: true
        })
      )
      const t = now()
      const cooled = (cooldowns.get(cooldownKey(ctx.connectionId, modelKey, group)) ?? 0) > t
      if (cooled || updated.passive.consentRequired !== null) return false
      return !isHardBadVerdict(effectiveVerdict(updated, t)) && routeFollowsSystem(updated, t) !== false
    })

  const markCooldown: RouteGuardService["markCooldown"] = (connectionId, modelKey, group, kind, consent, userId) =>
    Effect.gen(function* () {
      const dur =
        kind === "consent"
          ? COOLDOWN_CONSENT_MS
          : kind === "channel_failed"
            ? COOLDOWN_CHANNEL_FAILED_MS
            : COOLDOWN_TRANSIENT_MS
      cooldowns.set(cooldownKey(connectionId, modelKey, group), now() + dur)
      if (consent && userId) {
        const entries = yield* readEntries(userId, connectionId, modelKey)
        const existing = entries.find((e) => e.routeId === group)
        const base = existing ?? defaultRouteGuardEntry(modelKey, group, unoRouterSupplierKey(group, modelKey))
        const updated: RouteGuardEntry = {
          ...base,
          passive: {
            ...base.passive,
            consentRequired: consent
          },
          updatedAt: now()
        }
        yield* upsertEntry(userId, connectionId, updated)
      }
    })

  const recordStickiness: RouteGuardService["recordStickiness"] = (connectionId, modelKey, sessionKey, group) => {
    if (!sessionKey) return
    stickiness.set(`${connectionId}|${unoRouterCatalogName(modelKey)}|${sessionKey}`, { group, at: now() })
    // Bound stickiness cache size.
    if (stickiness.size > 4096) {
      const cutoff = now() - 6 * 60 * 60 * 1000
      for (const [k, v] of stickiness.entries()) if (v.at < cutoff) stickiness.delete(k)
    }
  }

  const observeCompletedRequest: RouteGuardService["observeCompletedRequest"] = ({
    ctx,
    modelKey,
    group,
    routing,
    counts,
    textEstimate,
    warmExpectedTokens,
    seenPrefixTokens,
    sameGroupAsLastTurn,
    isReasoning,
    succeeded,
    sessionKey,
    firstPrefixHash,
    prefixWasWarm,
    routerKind = "unorouter",
    probeModelKey,
    probeHeaders
  }) =>
    Effect.gen(function* () {
      if (routing.protection === "off") return
      const entries = yield* readEntries(ctx.userId, ctx.connectionId, modelKey)
      const existing = entries.find((e) => e.routeId === group)
      const t = now()
      const supplierKey =
        routerKind === "unorouter"
          ? unoRouterSupplierKey(group, modelKey)
          : routerKind === "inferhub"
            ? inferHubUpstreamPrefix(group)
            : null
      const base: RouteGuardEntry = existing ?? defaultRouteGuardEntry(modelKey, group, supplierKey, t)
      const p = { ...base.passive, totalRequests: base.passive.totalRequests + 1, lastUsedAt: t }
      if (!succeeded) {
        p.recentErrors += 1
        yield* upsertEntry(ctx.userId, ctx.connectionId, { ...base, passive: p, updatedAt: t })
        return
      }
      p.lastSuccessAt = t
      p.consentRequired = null

      const uncached = counts.inputUncached ?? 0
      const cacheRead = counts.cacheRead ?? 0
      const cacheWrite = counts.cacheWrite ?? 0
      const totalInput = uncached + cacheRead + cacheWrite

      // Use per-session last-turn memory so growing multi-turn chats don't false-flag
      // cold fake cache when the moving breakpoint advances, and so Turn 2+ warm hits
      // trigger passive verification and free `good` promotion!
      const turnKey = sessionKey ? `${ctx.connectionId}|${modelKey}|${sessionKey}` : null
      const prevTurn = turnKey ? sessionTurns.get(turnKey) : undefined
      let effectiveSeen = seenPrefixTokens
      let effectiveWarm = warmExpectedTokens
      let effectiveSameGroup = sameGroupAsLastTurn
      if (prevTurn && totalInput > 0) {
        const ageMs = t - prevTurn.at
        const sameRoute = prevTurn.routeId === group
        const samePrefix =
          prevTurn.firstPrefixHash !== null && firstPrefixHash != null && prevTurn.firstPrefixHash === firstPrefixHash
        // Only carry forward `seenPrefixTokens` when staying on the same route with matching prefix
        // so switching to a cold scam supplier never masks impossible cold cache reads.
        if (sameRoute && samePrefix && ageMs >= 0 && ageMs < SESSION_SEEN_TTL_MS) {
          effectiveSeen = Math.max(effectiveSeen, Math.min(totalInput, prevTurn.inputTokens))
        }
        if (sameRoute && ageMs >= 0 && ageMs < SESSION_WARM_TTL_MS) {
          effectiveSameGroup = true
          // Only infer warm miss expectations when the assembler confirmed exact prefix warmth
          // (`prefixWasWarm === true`), avoiding false `no_cache` on mid-chat edits/lorebooks/LCM.
          // When the supplier DOES report a warm cache read (`cacheRead >= 1000`) on a growing
          // same-route/same-prefix turn, count it as warm so passive `good` promotion still works.
          const prefixContinuity =
            prefixWasWarm === true || (samePrefix && totalInput >= prevTurn.inputTokens && cacheRead >= 1000)
          if (prefixContinuity) {
            effectiveWarm = Math.max(
              effectiveWarm,
              prefixWasWarm === true
                ? Math.min(totalInput, Math.max(seenPrefixTokens, prevTurn.inputTokens))
                : Math.min(totalInput, prevTurn.inputTokens)
            )
          }
        }
      }
      if (turnKey && totalInput > 0) {
        sessionTurns.set(turnKey, {
          routeId: group,
          inputTokens: totalInput,
          firstPrefixHash: firstPrefixHash ?? null,
          at: t
        })
        if (sessionTurns.size > 4096) {
          const cutoff = t - SESSION_SEEN_TTL_MS
          for (const [k, v] of sessionTurns.entries()) if (v.at < cutoff) sessionTurns.delete(k)
        }
      }

      let suspectedFakeCache: string | null = null
      let nextVerdict = base.verdict
      let nextReason = base.reason
      const nextCacheProbe = base.cacheProbe

      if (totalInput > 0) {
        // 1. Cold / unseen-prefix impossible cache detection (catches 80/20 fake-cache scammers).
        const coldIssue = judgePassiveColdCache({
          totalInput,
          cacheRead,
          seenPrefixTokens: effectiveSeen,
          sharedPrefixAllowance: 1024
        })
        if (coldIssue) {
          p.impossibleCacheHits += 1
          p.suspectedReason = coldIssue
          p.suspectedAt = t
          suspectedFakeCache = coldIssue
          // In passive-only mode (or if contextual probe is off), quarantine after 2 independent hits.
          if (!routing.confirmSuspectedFakeCache && p.impossibleCacheHits >= 2) {
            nextVerdict = "fake_cache"
            nextReason = coldIssue
          }
        } else if (effectiveSeen < 1024 && totalInput >= 1500 && cacheRead <= 1024) {
          p.coldCleanCount += 1
        }

        // 2. Warm prefix hit/miss tracking on the same sticky group.
        if (effectiveSameGroup && effectiveWarm > 0) {
          const warm = judgePassiveWarmCache({ warmPrefixTokens: effectiveWarm, cacheRead })
          if (warm !== "skip") {
            p.warmExpected += 1
            p.lastWarmAt = t
            if (warm === "hit") {
              p.warmHits += 1
              p.consecutiveWarmMisses = 0
              if (nextVerdict === "no_cache") {
                nextVerdict = "unknown"
                nextReason = null
              }
            } else {
              p.consecutiveWarmMisses += 1
              if (isPassivelyNoCache(p) && !isHardBadVerdict(nextVerdict)) {
                nextVerdict = "no_cache"
                nextReason = `cache read on only ${p.warmHits}/${p.warmExpected} warm turns`
              }
            }
          }
        }

        // 3. Billing sanity check against Dreamspan's local text tokenizer estimate.
        if (textEstimate) {
          const billing = judgePassiveBilling({
            billedInput: totalInput,
            localEstimate: textEstimate.tokens,
            exactTokenizer: textEstimate.exact
          })
          if (billing) {
            p.billingRatioSum += billing.ratio
            p.billingRatioCount += 1
            if (billing.anomaly) {
              p.billingAnomalies += 1
              p.suspectedReason = billing.anomaly
              p.suspectedAt = t
            }
          }
        }
      }

      let updated: RouteGuardEntry = {
        ...base,
        verdict: nextVerdict,
        reason: nextReason,
        cacheProbe: nextCacheProbe,
        passive: p,
        updatedAt: t
      }

      // Free passive promotion: passed obedience + clean cold + real warm hit -> Verified good at $0!
      if (canPromotePassively(updated, t)) {
        const hitRate = p.warmExpected > 0 ? Math.round((p.warmHits / p.warmExpected) * 100) : 100
        const reason = `verified passively: followed system prompt, clean cold turn, ${p.warmHits}/${p.warmExpected} warm cache hits (${hitRate}%)`
        updated = {
          ...updated,
          verdict: "good",
          reason,
          cacheProbe: {
            verdict: "good",
            reason,
            probedAt: t,
            passive: true,
            costUsdMicros: 0
          }
        }
      }

      yield* upsertEntry(ctx.userId, ctx.connectionId, updated)

      // Contextual single cold-nonce confirmation probe on suspected fake_cache (runs in background,
      // never adds latency to the user's reply, bounded by daily budget).
      // Skip active confirmation on unpinned InferHub bare aliases (cold & repeat could hit different upstreams).
      const canConfirmTarget = routerKind !== "inferhub" || inferHubUpstreamPrefix(probeModelKey ?? modelKey) !== null
      if (
        suspectedFakeCache &&
        canConfirmTarget &&
        routing.confirmSuspectedFakeCache &&
        routing.protection !== "passive_only"
      ) {
        const spend = yield* readSpendToday(ctx.userId, ctx.connectionId)
        if (budgetAllows(spend, routing, "full")) {
          const groupPrice =
            routerKind === "unorouter"
              ? ((yield* getModelGroups(ctx, modelKey, false).pipe(Effect.orElseSucceed(() => null)))?.groups.find(
                  (g) => g.group === group
                )?.price ?? null)
              : null
          yield* Effect.forkDetach(
            runProbeSingleFlight(
              `fake-confirm|${ctx.connectionId}|${modelKey}|${group}`,
              runCacheProbe({
                ctx,
                modelKey,
                group,
                groupPrice,
                existing: updated,
                allModelEntries: entries,
                facts: 300, // ~8K tokens — cheaper contextual confirmation
                stopIfFakeCache: true,
                isReasoning,
                wireModelKey: probeModelKey ?? modelKey,
                sendXGroup: routerKind === "unorouter",
                supplierKeyOverride: supplierKey,
                extraHeaders: probeHeaders
              })
            ).pipe(Effect.catch(() => Effect.void))
          )
        }
      }
    })

  const observeRefusal: RouteGuardService["observeRefusal"] = ({ userId, connectionId, modelKey, group, kind }) =>
    Effect.gen(function* () {
      const entries = yield* readEntries(userId, connectionId, modelKey)
      const existing = entries.find((e) => e.routeId === group)
      const t = now()
      const base: RouteGuardEntry = existing ?? {
        modelKey,
        routeId: group,
        supplierKey: unoRouterSupplierKey(group, modelKey),
        verdict: "unknown",
        reason: null,
        obedience: null,
        cacheProbe: null,
        passive: emptyPassiveStats(),
        updatedAt: t
      }
      const p = {
        ...base.passive,
        hardRefusals: base.passive.hardRefusals + (kind === "hard" ? 1 : 0),
        softRefusals: base.passive.softRefusals + (kind === "soft" ? 1 : 0),
        lastUsedAt: t
      }
      yield* upsertEntry(userId, connectionId, { ...base, passive: p, updatedAt: t })
    })

  const observeDifferentialSuccess: RouteGuardService["observeDifferentialSuccess"] = ({
    userId,
    connectionId,
    modelKey,
    refusedGroups,
    succeededGroup
  }) =>
    Effect.gen(function* () {
      const distinct = [...new Set(refusedGroups)].filter((g) => g !== succeededGroup)
      if (distinct.length === 0) return
      const entries = yield* readEntries(userId, connectionId, modelKey)
      const byGroup = new Map(entries.map((e) => [e.routeId, e]))
      const t = now()
      for (const group of distinct) {
        const existing = byGroup.get(group)
        if (!existing) continue
        const updated: RouteGuardEntry = {
          ...existing,
          passive: {
            ...existing.passive,
            differentialRefusals: existing.passive.differentialRefusals + 1
          },
          updatedAt: t
        }
        yield* upsertEntry(userId, connectionId, updated)
      }
    })

  const drainReconciliations = () => {
    reconcileTimer = null
    const t = now()
    for (const [key, item] of pendingReconcile.entries()) {
      if (t - item.createdAt > RECONCILE_TTL_MS) pendingReconcile.delete(key)
    }
    if (pendingReconcile.size === 0) return

    // Group pending reconciliations by connection so we fetch `/api/log/self` once per active connection.
    const byConn = new Map<ConnectionId, Array<PendingReconciliation>>()
    for (const item of pendingReconcile.values()) {
      const list = byConn.get(item.connectionId) ?? []
      list.push(item)
      byConn.set(item.connectionId, list)
    }

    const task = Effect.forEach(
      [...byConn.values()],
      (items) =>
        Effect.gen(function* () {
          const sample = items[0]!
          if (!sample.ctx.accessToken) {
            for (const item of items) pendingReconcile.delete(item.upstreamRequestId)
            return
          }
          const backoffUntil = reconcileAuthBackoff.get(sample.connectionId)
          if (backoffUntil && t < backoffUntil) {
            for (const item of items) pendingReconcile.delete(item.upstreamRequestId)
            return
          }
          const logRes = yield* fetchUnoRouterLogEntries(listReqOf(sample.ctx), sample.ctx.accessToken, {
            page: 1,
            pageSize: 100
          }).pipe(Effect.result)
          if (logRes._tag === "Failure") {
            if (logRes.failure.reason === "auth") {
              reconcileAuthBackoff.set(sample.connectionId, t + RECONCILE_AUTH_BACKOFF_MS)
              for (const item of items) pendingReconcile.delete(item.upstreamRequestId)
            }
            return
          }
          reconcileAuthBackoff.delete(sample.connectionId)
          const byReqId = new Map(logRes.success.map((e) => [e.requestId, e]))
          for (const item of items) {
            const matched = byReqId.get(item.upstreamRequestId)
            if (!matched) continue
            const uncached = Math.max(0, matched.totalInput - matched.cached - matched.cacheWrite)
            yield* deps.writer
              .ReconcileLlmRequestCost({
                userId: item.userId,
                requestId: item.requestId,
                costUsd: matched.costUsd,
                upstream: matched.group,
                inputUncached: matched.totalInput > 0 ? uncached : null,
                cacheRead: matched.totalInput > 0 ? matched.cached : null,
                cacheWrite: matched.totalInput > 0 ? matched.cacheWrite : null
              })
              .pipe(Effect.catch(() => Effect.succeed(false)))
            // Feed reconciled group + exact counts back into RouteGuard when inline observation
            // had no serving group (e.g. Auto mode).
            if (!item.observedInline && matched.group && item.routing && matched.totalInput > 0) {
              yield* observeCompletedRequest({
                ctx: item.ctx,
                modelKey: item.modelKey,
                group: matched.group,
                routing: item.routing,
                counts: {
                  inputUncached: uncached,
                  cacheRead: matched.cached,
                  cacheWrite: matched.cacheWrite
                },
                textEstimate: item.textEstimate ?? null,
                warmExpectedTokens: 0,
                seenPrefixTokens: 0,
                sameGroupAsLastTurn: false,
                isReasoning: null,
                succeeded: true,
                sessionKey: item.sessionKey,
                firstPrefixHash: item.firstPrefixHash,
                prefixWasWarm: item.prefixWasWarm
              })
            }
            pendingReconcile.delete(item.upstreamRequestId)
          }
        }),
      { concurrency: 2 }
    )

    void Effect.runPromise(task).finally(() => {
      if (pendingReconcile.size > 0 && reconcileTimer === null) {
        reconcileTimer = setTimeout(drainReconciliations, RECONCILE_INTERVAL_MS)
        reconcileTimer.unref?.()
      }
    })
  }

  const enqueueExactCostReconcile: RouteGuardService["enqueueExactCostReconcile"] = ({
    ctx,
    requestId,
    upstreamRequestId,
    modelKey,
    routing,
    sessionKey,
    firstPrefixHash,
    prefixWasWarm,
    textEstimate,
    observedInline
  }) => {
    if (!ctx.accessToken || !upstreamRequestId) return
    pendingReconcile.set(upstreamRequestId, {
      userId: ctx.userId,
      connectionId: ctx.connectionId,
      requestId,
      upstreamRequestId,
      modelKey,
      createdAt: now(),
      ctx,
      routing,
      sessionKey,
      firstPrefixHash,
      prefixWasWarm,
      textEstimate,
      observedInline
    })
    if (reconcileTimer === null) {
      reconcileTimer = setTimeout(drainReconciliations, RECONCILE_INTERVAL_MS)
      reconcileTimer.unref?.()
    }
  }

  // --- InferHub & NagaAI health, balance & verification --------------------------------

  const loadInferHubCatalog = (
    ctx: UnoRouterConnectionContext,
    refresh = false
  ): Effect.Effect<ReadonlyArray<InferHubCatalogModel>, ModelListError> =>
    Effect.gen(function* () {
      const cacheKey = `${ctx.connectionId}|${inferHubApiOrigin(ctx.baseUrl)}`
      const cached = inferHubCatalogCache.get(cacheKey, refresh)
      if (cached) return cached
      const models = yield* fetchInferHubCatalog(listReqOf(ctx))
      inferHubCatalogCache.set(cacheKey, models)
      return models
    })

  const getInferHubBalance: RouteGuardService["getInferHubBalance"] = (ctx, refresh = false) =>
    Effect.gen(function* () {
      const spendToday = yield* readSpendToday(ctx.userId, ctx.connectionId)
      const cached = inferHubBalanceCache.get(ctx.connectionId, refresh)
      if (cached) return { ...cached, spendToday }
      const fetched = yield* fetchInferHubUsage(listReqOf(ctx)).pipe(Effect.result)
      if (fetched._tag === "Failure") {
        return {
          availableUsd: null,
          windowSpendUsd: null,
          allTimeSpendUsd: null,
          allTimeSavedUsd: null,
          cacheHitRate: null,
          fetchedAt: now(),
          spendToday,
          error: ctx.scrub(fetched.failure.message)
        }
      }
      const result: InferHubBalance = {
        ...fetched.success,
        fetchedAt: now(),
        spendToday,
        error: null
      }
      inferHubBalanceCache.set(ctx.connectionId, result, result.fetchedAt)
      return result
    })

  const getInferHubModelHealth: RouteGuardService["getInferHubModelHealth"] = ({
    ctx,
    modelKey,
    model,
    connectionRawRouting,
    refresh = false
  }) =>
    Effect.gen(function* () {
      const merged = mergeInferHubRouting(
        connectionRawRouting,
        { ...model?.upstream.settings, ...model?.overrides.settings }.inferhub
      )
      const [catalogRes, allEntries] = yield* Effect.all([
        loadInferHubCatalog(ctx, refresh).pipe(Effect.result),
        readEntries(ctx.userId, ctx.connectionId, null)
      ])
      if (catalogRes._tag === "Failure") {
        return {
          modelKey,
          modelId: model?.id ?? null,
          modelName: model?.overrides.name ?? model?.upstream.name ?? null,
          isAlias: inferHubUpstreamPrefix(modelKey) === null,
          fetchedAt: now(),
          upstreams: [],
          issues: [{ level: "error" as const, text: ctx.scrub(catalogRes.failure.message) }],
          error: ctx.scrub(catalogRes.failure.message)
        }
      }
      const { isAlias, upstreams } = inferHubUpstreamsForModel(catalogRes.success, modelKey)
      const guards = new Map<string, RouteGuardEntry>()
      for (const e of allEntries) {
        if (e.modelKey === modelKey || e.modelKey === e.routeId) {
          guards.set(e.routeId, e)
        }
      }
      const evaluated = evaluateInferHubUpstreams({
        upstreams,
        routing: merged.effective,
        guards,
        now: now()
      })
      const issues: Array<UnoRouterIssue> = []
      if (evaluated.length === 0) {
        issues.push({ level: "info", text: "No live upstream asks found for this model in InferHub’s catalog." })
      } else if (evaluated.every((u) => u.excluded)) {
        issues.push({
          level: "error",
          text: "Every available upstream is excluded by your x-ignore-upstream or max-price bid rules."
        })
      }
      for (const u of evaluated) {
        if (!u.excluded && isHardBadVerdict(u.verdict)) {
          issues.push({
            level: "warning",
            text: `Upstream ${u.info.prefix} has verdict ${u.verdict}: ${u.guard?.reason ?? "dishonest behavior"}`
          })
        }
      }
      if (isAlias) {
        const aliasGuard = guards.get(modelKey)
        if (aliasGuard) {
          const aliasVerdict = effectiveVerdict(aliasGuard, now())
          if (isHardBadVerdict(aliasVerdict) || aliasVerdict === "no_cache") {
            issues.push({
              level: isHardBadVerdict(aliasVerdict) ? "error" : "warning",
              text: `Alias passive RouteGuard status (${aliasVerdict}): ${aliasGuard.reason ?? "anomaly observed across auto-routed turns"}`
            })
          }
        }
      }
      return {
        modelKey,
        modelId: model?.id ?? null,
        modelName: model?.overrides.name ?? model?.upstream.name ?? null,
        isAlias,
        fetchedAt: now(),
        upstreams: [...evaluated],
        issues,
        error: null
      }
    })

  const verifyInferHubRoute: RouteGuardService["verifyInferHubRoute"] = ({
    ctx,
    modelKey,
    routeModelKey,
    mode,
    isReasoning = null
  }) =>
    Effect.gen(function* () {
      const [catalogRes, entries] = yield* Effect.all([
        loadInferHubCatalog(ctx, false).pipe(Effect.result),
        readEntries(ctx.userId, ctx.connectionId, modelKey)
      ])
      const cat = catalogRes._tag === "Success" ? catalogRes.success.find((m) => m.id === routeModelKey) : undefined
      const groupPrice =
        cat && cat.minAskIn !== null && cat.minAskOut !== null
          ? withDefaultCacheRatios({ input: cat.minAskIn, output: cat.minAskOut })
          : null
      const entry = yield* runVerification({
        keyPrefix: "ih-",
        ctx,
        modelKey,
        group: routeModelKey,
        mode,
        groupPrice,
        existing: entries.find((e) => e.routeId === routeModelKey),
        allModelEntries: entries,
        isReasoning: isReasoning ?? (cat ? cat.reasoningLevels.length > 0 : null),
        supportsVision: cat?.modality != null ? cat.modality.toLowerCase().includes("image") : null,
        wireModelKey: routeModelKey,
        sendXGroup: false,
        supplierKeyOverride: inferHubUpstreamPrefix(routeModelKey),
        extraHeaders: { "x-inferhub-strict-status": "1" }
      })
      if (modelKey !== routeModelKey) {
        yield* upsertEntry(ctx.userId, ctx.connectionId, { ...entry, modelKey: routeModelKey })
      }
      return entry
    })

  const loadNagaCatalog = (
    ctx: UnoRouterConnectionContext,
    refresh = false
  ): Effect.Effect<ReadonlyArray<NagaCatalogModel>, ModelListError> =>
    Effect.gen(function* () {
      const cacheKey = `${ctx.connectionId}|${nagaApiOrigin(ctx.baseUrl)}`
      const cached = nagaCatalogCache.get(cacheKey, refresh)
      if (cached) return cached
      const models = yield* fetchNagaCatalog(listReqOf(ctx))
      nagaCatalogCache.set(cacheKey, models)
      return models
    })

  const getNagaBalance: RouteGuardService["getNagaBalance"] = (ctx, refresh = false) =>
    Effect.gen(function* () {
      const spendToday = yield* readSpendToday(ctx.userId, ctx.connectionId)
      if (!ctx.accessToken) {
        return {
          availableUsd: null,
          recentSpendUsd: null,
          recentRequests: null,
          hasProvisioningKey: false,
          fetchedAt: now(),
          spendToday,
          error: null
        }
      }
      const cached = nagaBalanceCache.get(ctx.connectionId, refresh)
      if (cached) return { ...cached, spendToday }
      const fetched = yield* fetchNagaBalance(listReqOf(ctx), ctx.accessToken).pipe(Effect.result)
      if (fetched._tag === "Failure") {
        return {
          availableUsd: null,
          recentSpendUsd: null,
          recentRequests: null,
          hasProvisioningKey: true,
          fetchedAt: now(),
          spendToday,
          error: ctx.scrub(fetched.failure.message)
        }
      }
      const result: NagaBalance = {
        ...fetched.success,
        hasProvisioningKey: true,
        fetchedAt: now(),
        spendToday,
        error: null
      }
      nagaBalanceCache.set(ctx.connectionId, result, result.fetchedAt)
      return result
    })

  const getNagaModelHealth: RouteGuardService["getNagaModelHealth"] = ({
    ctx,
    modelKey,
    model,
    connectionRawRouting,
    refresh = false
  }) =>
    Effect.gen(function* () {
      const merged = mergeNagaRouting(
        connectionRawRouting,
        { ...model?.upstream.settings, ...model?.overrides.settings }.naga
      )
      const [catalogRes, entries] = yield* Effect.all([
        loadNagaCatalog(ctx, refresh).pipe(Effect.result),
        readEntries(ctx.userId, ctx.connectionId, modelKey)
      ])
      const cat = catalogRes._tag === "Success" ? catalogRes.success.find((m) => m.id === modelKey) : undefined
      const guard = entries.find((e) => e.routeId === merged.effective.strategy) ?? entries[0] ?? null
      const t = now()
      const verdict = effectiveVerdict(guard ?? undefined, t)
      const obeysSystem = routeFollowsSystem(guard ?? undefined, t)
      const elevatedRefusals = guard ? hasElevatedRefusals(guard.passive) : false
      const issues: Array<UnoRouterIssue> = []
      if (catalogRes._tag === "Failure") {
        issues.push({ level: "warning", text: ctx.scrub(catalogRes.failure.message) })
      } else if (cat?.availability === "out_of_stock") {
        issues.push({ level: "warning", text: "Currently marked out_of_stock in NagaAI’s catalog." })
      }
      if (isHardBadVerdict(verdict)) {
        issues.push({ level: "error", text: `RouteGuard verdict ${verdict}: ${guard?.reason ?? "anomaly detected"}` })
      } else if (verdict === "no_cache") {
        issues.push({
          level: "warning",
          text: guard?.reason ?? "Model did not report prompt-cache hits on warm turns."
        })
      }
      const price = cat?.price != null ? withDefaultCacheRatios(cat.price) : null
      return {
        modelKey,
        modelId: model?.id ?? null,
        modelName: model?.overrides.name ?? model?.upstream.name ?? cat?.displayName ?? null,
        availability: cat?.availability ?? null,
        strategy: merged.effective.strategy,
        price,
        maxPrice: cat?.maxPrice ?? null,
        guard,
        verdict,
        obeysSystem,
        elevatedRefusals,
        issues,
        fetchedAt: t,
        error: catalogRes._tag === "Failure" ? ctx.scrub(catalogRes.failure.message) : null
      }
    })

  const verifyNagaModel: RouteGuardService["verifyNagaModel"] = ({
    ctx,
    modelKey,
    mode,
    isReasoning = null,
    routing
  }) =>
    Effect.gen(function* () {
      const [catalogRes, entries] = yield* Effect.all([
        loadNagaCatalog(ctx, false).pipe(Effect.result),
        readEntries(ctx.userId, ctx.connectionId, modelKey)
      ])
      const cat = catalogRes._tag === "Success" ? catalogRes.success.find((m) => m.id === modelKey) : undefined
      const routeId = routing?.strategy ?? "cache"
      return yield* runVerification({
        keyPrefix: "naga-",
        ctx,
        modelKey,
        group: routeId,
        mode,
        groupPrice: cat?.price != null ? withDefaultCacheRatios(cat.price) : null,
        existing: entries.find((e) => e.routeId === routeId),
        allModelEntries: entries,
        isReasoning: isReasoning ?? cat?.reasoning ?? null,
        supportsVision: cat?.vision ?? null,
        wireModelKey: modelKey,
        sendXGroup: false,
        supplierKeyOverride: null,
        extraHeaders: { "x-naga-routing-strategy": routeId },
        nagaRouting: routing
      })
    })

  const resetModel: RouteGuardService["resetModel"] = (userId, connectionId, modelKey, routeId = null) =>
    Effect.gen(function* () {
      yield* deps.writer
        .DeleteRouteGuardEntries({ userId, connectionId, modelKey, routeId })
        .pipe(Effect.catch((e) => Effect.logWarning("routeGuard: reset failed", e)))
      // InferHub alias verification also stores a canonical row under (modelKey: routeId, routeId).
      if (routeId && routeId !== modelKey) {
        yield* deps.writer
          .DeleteRouteGuardEntries({ userId, connectionId, modelKey: routeId, routeId })
          .pipe(Effect.catch((e) => Effect.logWarning("routeGuard: reset canonical row failed", e)))
      }
      if (routeId) {
        cooldowns.delete(cooldownKey(connectionId, modelKey, routeId))
        if (routeId !== modelKey) cooldowns.delete(cooldownKey(connectionId, routeId, routeId))
      } else {
        const prefix = `${connectionId}|${unoRouterCatalogName(modelKey)}|`
        for (const k of cooldowns.keys()) if (k.startsWith(prefix)) cooldowns.delete(k)
      }
    })

  const clearConnectionCaches: RouteGuardService["clearConnectionCaches"] = (connectionId) => {
    reconcileAuthBackoff.delete(connectionId)
    keyPinsCache.delete(connectionId)
    balanceCache.delete(connectionId)
    inferHubBalanceCache.delete(connectionId)
    nagaBalanceCache.delete(connectionId)
  }

  const cachedServingInfo: RouteGuardService["cachedServingInfo"] = (connectionId, modelKey) =>
    lastServing.get(`${connectionId}|${unoRouterCatalogName(modelKey)}`) ?? null

  return {
    getModelGroups,
    getBalance,
    getModelHealth,
    getOverview,
    selectCandidates,
    verifyGroup,
    verifyFailoverCandidate,
    markCooldown,
    recordStickiness,
    observeCompletedRequest,
    observeRefusal,
    observeDifferentialSuccess,
    enqueueExactCostReconcile,
    resetModel,
    cachedServingInfo,
    getInferHubBalance,
    getInferHubModelHealth,
    verifyInferHubRoute,
    getNagaBalance,
    getNagaModelHealth,
    verifyNagaModel,
    clearConnectionCaches
  }
}
