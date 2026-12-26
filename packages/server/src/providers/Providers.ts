import { autoConfigurationStamp } from "../chat/autoConfiguration.ts"
import { AutoRequestGuard } from "../chat/Generator.ts"
import { summaryResponse } from "./summaryResponse.ts"
import { Formats } from "../importer/Formats.ts"
import { payloadText } from "./textPayload.ts"
import { captureRequestTools } from "./requestTools.ts"
import { sdkCapabilityDefaults } from "./sdkDefaults.ts"
import { supportsOpenAIEphemeralInstructions } from "./ephemeralTail.ts"
import { documentedCachePolicy } from "./cachePolicy.ts"
import { hasImageBlocks, limitImages } from "./images.ts"
import {
  type ImageGenRequest,
  type ImageGenResult,
  MAX_IMAGE_RESPONSE_BYTES,
  SUPPORTED_IMAGE_MIMES
} from "./imageGen.ts"
import { imageSample, payloadImages } from "./imageSamples.ts"
import { captureToolArguments } from "./toolArguments.ts"
// The provider layer (spec/PROVIDERS.md): one streaming entry point over pi-ai for the
// assembler and, later, the agent loop, plus the connection operations that need the
// server secret or the network (encrypting secrets, fetching model lists, testing).
//
// pi-ai's API implementations are called directly with an explicit key and an empty
// env, never through its Models collection, so no request can pick up a key from the
// server's environment (PROVIDERS §4).
import { inspectWire } from "../assembler/inspection.ts"
import { markWireSources, sentWire, wireContext } from "../assembler/wire.ts"
import type { AssembledRequest, ModelInput, InspectionInputs } from "../assembler/types.ts"
import { defaultCacheRelease, makeCacheStagger } from "./cacheStagger.ts"
import { cacheIdentity, routeCacheIdentity } from "./cacheIdentity.ts"
import { mappingCapabilities } from "./mapping.ts"
import type {
  Api,
  AssistantMessage,
  Context as PiContext,
  Model as PiModel,
  ThinkingLevel
} from "@earendil-works/pi-ai"
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript"
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate"
import {
  excludeRoutesForTarget,
  type ChatId,
  type ForkId,
  type SlotId,
  type VersionId
} from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import {
  isOpenRouterTarget,
  mergeOpenRouterRouting,
  normalizeStOpenRouterProvider,
  baseProviderSlug,
  type OpenRouterProviderCatalogEntry
} from "@dreamspan/shared/openrouterRouting.ts"
import { resolveEffectiveWireApi, wireBaseUrl } from "@dreamspan/shared/providerWire.ts"
import { outputLimiters } from "./outputLimit.ts"
import { anthropicMessagesApi, googleGenerativeAIApi, openAICompletionsApi, openAIResponsesApi } from "./sdk.ts"
import {
  inferHubUpstreamPrefix,
  isInferHubTarget,
  mergeInferHubRouting,
  type EffectiveInferHubRouting
} from "@dreamspan/shared/inferhubRouting.ts"
import { isNagaTarget, mergeNagaRouting, type EffectiveNagaRouting } from "@dreamspan/shared/nagaRouting.ts"
import {
  isUnoRouterTarget,
  mergeUnoRouterRouting,
  type EvaluatedUnoRouterGroup
} from "@dreamspan/shared/unorouterRouting.ts"
import type {
  InferHubBalance,
  InferHubModelHealth,
  NagaBalance,
  NagaModelHealth,
  UnoRouterBalance,
  UnoRouterModelHealth,
  UnoRouterOverview
} from "@dreamspan/shared/discountRouterApi.ts"
import type { NextCostEstimate } from "@dreamspan/shared/inspectorApi.ts"
import type { ConsentRequiredInfo, RouteGuardEntry } from "@dreamspan/shared/routeGuard.ts"
import {
  Connection,
  type ConnectionId,
  type ConnectionSettings,
  type Credential,
  type CredentialId,
  DEFAULT_IDLE_TIMEOUT_S,
  endpointsStale,
  modelPrice,
  pinnedRoute,
  type ModelEndpoints,
  type EffectiveModel,
  Model,
  type ModelId,
  type ModelUpstream,
  type Price,
  type PriceFeedState,
  type ProviderKind,
  ProviderInfo,
  ProviderKindInfo,
  type ProviderSettings,
  type ProxyMode,
  imageWireOf,
  isImageOnlyModel,
  originOf,
  resolveModel
} from "@dreamspan/shared/providers.ts"
import {
  findProvider,
  type ProviderDefinition,
  providerBaseUrl,
  providerChanges,
  resolveProviderSettings
} from "@dreamspan/shared/providerDefinitions.ts"
import {
  type Cost,
  type LlmRequestId,
  type RequestPurpose,
  type RequestRoute,
  type TokenCounts,
  totalInputTokens
} from "@dreamspan/shared/usage.ts"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { ServerError, StaleWrite } from "@dreamspan/shared/errors.ts"
import { Cause, Context, Deferred, Effect, Exit, Layer, Option, Queue, Stream } from "effect"
import { Reader, Writer } from "../db/Database.ts"
import { makeExternalFetcher } from "../net/externalMedia.ts"
import { AddressRefused, Network, type ProxyOverride, type RequestNetwork, RedirectRefused } from "../net/Network.ts"
import { describeRoute, proxyUrlProblem, requestRoute, type Route } from "../net/route.ts"
import { REDACTED } from "../redacted.ts"
import { Secrets } from "../secrets.ts"
import { isReasoningEffort } from "@dreamspan/shared/modelSettings.ts"
import { catalogEntry, piCatalogs, withCatalog } from "./catalog.ts"
import {
  applyClaudeThinkingPayload,
  claudeAlwaysOnThinking,
  claudeCompactionMaxTokens,
  claudeThinkingDefaults,
  claudeThinkingForm,
  isThinkingTokenCountBetaRejection,
  mapClaudeThinkingLevelToEffort
} from "./claudeThinking.ts"
import { type ConnectionLimits, ConnectionPausedError, makeConnectionLimiter } from "./connectionLimiter.ts"
import { withCatalogs } from "./contextCatalog.ts"
import type { ListedModel } from "./modelLists.ts"
import { hasRetryShim, applyShims, providerRules, shimmedUpstream, withShims } from "./shims.ts"
import { statedContextLimit, statedOutputLimit } from "./contextLimits.ts"
import {
  classify,
  parseRetryAfter,
  ProviderError,
  type ProviderErrorReason,
  providerError,
  RETRYABLE
} from "./errors.ts"
import { replyShortenedNote, samePayloadLimits, ThinkingRoomError, withReplyRoom } from "./outputLimit.ts"
import { TEST_MODEL_KEYS } from "@dreamspan/shared/providerApi.ts"
import { ConnectionForRequest } from "../db/ops.ts"
import {
  applyZdrToEndpoints,
  endpointsPath,
  fetchEndpoints,
  fetchOpenRouterProviders,
  fetchOpenRouterZdrEndpoints,
  ModelListError,
  type OpenRouterZdrIndex
} from "./modelLists.ts"
import { type ProviderKindEntry, ProviderRegistry, type RequestTarget, type StableEndpoint } from "./registry.ts"
import {
  ANTHROPIC_COMPACT_BETA,
  bindThinking,
  carriesHistoryReplay,
  carriesSigned,
  DROP_NOTES,
  HISTORY_DROP_NOTES,
  type RecordedAssistant,
  PROVIDER_RUN_DROP_NOTE,
  providerDropNote,
  providerDroppedThinking,
  providerEffectiveReasoningContext,
  refusesSigned,
  replayTerms,
  responsesBinding,
  signsReasoning,
  stampHistoryReplay,
  type ThinkingBinding,
  thinkingRecord
} from "./thinkingBinding.ts"
import {
  type ActiveProviderCompaction,
  applyInlineThresholdCompaction,
  compactionRouteOf,
  compactionScopeKey,
  computeAnthropicCoveredPrefixHash,
  computeCoveredPrefixHash,
  createInlineCompactionCollector,
  injectNativeCompaction,
  nativeCompactionFormat,
  nativeCompactionStrategy,
  parseAnthropicCompactionResponse,
  parseOpenAICompactionResponse
} from "./compaction.ts"
import { TokenCountError, type TextCountRequest } from "./textCounters.ts"
import { countingModelKey } from "./countingModel.ts"
import { parseServiceAccount } from "./vertex.ts"
import {
  admissionBound,
  boundRates,
  type Capture,
  captureUsageHeaders,
  costOf,
  emptyCapture,
  finalCounts,
  reasoningPlan,
  resolveReasoning
} from "./usage.ts"
import { firstPrice, priceSources } from "./priceSources.ts"
import { feedsFor, fetchPriceList, nextPriceFetch, PRICE_RETRY_MS } from "./priceEndpoint.ts"
import { makeRouteGuardService, type UnoRouterConnectionContext } from "./routeGuard.ts"
import { isInferHubErrorEvent, wrapInferHubFetch, type InferHubClassifiedError } from "./inferhub.ts"
import { applyNagaRoutingPayload, wrapNagaFetch } from "./naga.ts"
import { isUnoRouterErrorEvent, wrapUnoRouterFetch } from "./unorouter.ts"

/** A request's model prices by source, now, for its connection's kind and region (PRICES §5.1). */
const sourcesOf = (
  connection: { readonly kind: ProviderKindEntry; readonly settings: ProviderSettings },
  model: Model
) =>
  priceSources(
    {
      provider: connection.kind.piProvider,
      region: connection.settings.region,
      priceEndpoint: connection.settings.priceEndpoint,
      routing: connection.settings.routing
    },
    model,
    Date.now()
  )
import { readDecisionUsage, unwrapEnvelope } from "@dreamspan/shared/decisions.ts"
import type { BoundRates } from "@dreamspan/shared/lcm.ts"

export { ProviderError } from "./errors.ts"

/** The last answer of a connection's price endpoint, for the connection as it was then (`key`). */
interface PriceProbeRecord extends PriceFeedState {
  readonly key: string
  readonly rowVersion: number
  /** The stored models the last full answer covered (named or absent), so a 304 is only asked for when it speaks for all. */
  readonly covered?: ReadonlySet<string>
}

/** Retries before the first token (PROVIDERS §7.2). After output, a failure is the user's call. */
interface RetryPolicy {
  readonly maxRetries: number
  readonly baseDelayMs: number
  readonly maxDelayMs: number
}
const defaultRetryPolicy: RetryPolicy = { maxRetries: 3, baseDelayMs: 1_000, maxDelayMs: 60_000 }

/** Default retry policy when `Providers.layer()` isn't given one explicitly; tests override delays to milliseconds. */
export const ProviderRetryPolicy = Context.Reference<RetryPolicy>("rp/providers/RetryPolicy", {
  defaultValue: () => defaultRetryPolicy
})

export interface StreamRequest {
  /** Live authorization of revocable request inputs, checked again after waits and on retries. */
  readonly validateSend?: Effect.Effect<string | null>
  readonly userId: UserId
  readonly connectionId: ConnectionId
  readonly modelId: ModelId
  readonly context: PiContext
  readonly inspection?: {
    readonly request: AssembledRequest
    readonly model: ModelInput
    readonly display?: InspectionInputs | undefined
    /** Split-model phase for separate per-phase request inspection (`prep`, `write`, `post`, `sidecar`). */
    readonly phase?: "prep" | "write" | "post" | "sidecar" | undefined
    /** Multi-stage workflow metadata for per-stage request inspection (`$.stages[stageId]`). */
    readonly stage?:
      | {
          readonly stageId: string
          readonly stageName: string
          readonly stageKind: "reply" | "stage"
          readonly phase?: "prep" | "write" | "post" | "sidecar" | undefined
          readonly after?: ReadonlyArray<string> | undefined
        }
      | undefined
  }
  readonly options?: {
    /** A forced tool used as generated prose, included in usage estimates. */
    readonly replyTool?: string
    readonly reasoning?: ThinkingLevel
    readonly maxTokens?: number
    /**
     * The output the context leaves room for, below the Reply length (an agent run's later
     * request, grown by tool results: agent/session.ts `replyRoom`). The request is limited to
     * it on every API's field, and the request inspector's notes say so.
     */
    readonly replyRoom?: { readonly tokens: number; readonly replyLength: number }
    readonly outputBudget?: { remaining: number }
    /**
     * The chat sends earlier replies' reasoning back (assembler/reasoningReplay.ts): on a model
     * that binds it to its prefix, no mid-conversation effort messages, which a later request
     * couldn't repeat as they were; the effort goes as the request's own setting.
     */
    readonly replayReasoning?: boolean
    /** Map of Anthropic compaction signature key → covered rolling prefix hash for bindThinking. */
    readonly compactionPrefixes?: ReadonlyMap<string, string>
    /** Active provider-native compaction block to inject before kept turns prior to bindThinking. */
    readonly providerCompaction?: Pick<
      ActiveProviderCompaction,
      "format" | "payloadJson" | "coveredPrefixHash" | "degraded" | "triggerKind"
    >
    /** Inline threshold compaction config for routers that compact server-side during replies. */
    readonly inlineCompaction?: NonNullable<AssembledRequest["inlineCompaction"]> & {
      readonly forkId?: ForkId | null | undefined
    }
    readonly temperature?: number
    readonly sampling?: Readonly<Record<string, unknown>>
    readonly sessionId?: string
    readonly cacheRetention?: "none" | "short" | "long"
    /**
     * Explicit cache breakpoints (PROVIDERS §8): indices into `context.messages`, most
     * important first. Applied for Anthropic Messages; pi-ai's own markers stay.
     */
    readonly breakpoints?: ReadonlyArray<number>
    readonly preserveBreakpoints?: boolean
    /** The automatic layout's reusable endpoint, for transforms that place markers there. */
    readonly stable?: StableEndpoint
    /** An agent run's deferred tools and their load points, for the tool loading transforms. */
    readonly toolLoading?: import("./toolLoading.ts").ToolLoadingRequest
    /**
     * Fields set over the body pi-ai built, before the registered transforms run: what the
     * caller decides that pi-ai doesn't model, such as the context assembler's exact Chat
     * Completions messages and per-provider samplers.
     */
    readonly payload?: Readonly<Record<string, unknown>>
    /** Discount-router routes (e.g. UnoRouter groups) to exclude for this attempt (refusal rotation / regenerate elsewhere). */
    readonly excludeRoutes?: ReadonlyArray<string> | undefined
  }
  readonly attribution: {
    readonly purpose: RequestPurpose
    readonly summaryStageToken?: string
    readonly chatId?: ChatId | null
    readonly rolloutId?: string | null
    readonly versionId?: VersionId | null
  }
}

export type ProviderEvent =
  | { readonly type: "waiting-cache"; readonly waiting: boolean }
  | { readonly type: "attempt"; readonly attempt: number; readonly requestId: LlmRequestId }
  | { readonly type: "route"; readonly description: string }
  /** Waiting out a rate limit the provider asked for on this connection, before sending. */
  | { readonly type: "paused"; readonly delayMs: number }
  | { readonly type: "text"; readonly delta: string }
  | { readonly type: "thinking-block"; readonly active: boolean }
  | { readonly type: "thinking-tokens"; readonly tokens: number }
  | { readonly type: "thinking"; readonly delta: string }
  | { readonly type: "toolcall"; readonly id: string; readonly name: string; readonly arguments: unknown }
  | {
      readonly type: "retrying"
      readonly attempt: number
      readonly maxRetries: number
      readonly delayMs: number
      readonly error: ProviderError
      readonly notice?: string
    }
  | {
      readonly type: "done"
      readonly requestId: LlmRequestId
      readonly message: AssistantMessage
      readonly toolArguments: Readonly<Record<string, string>>
      readonly duplicateCallIds?: boolean
      readonly counts: TokenCounts
      readonly outputReported?: boolean
      readonly cost: Cost | null
      /** Serving upstream route / group (e.g. OpenRouter provider or UnoRouter supplier group). */
      readonly upstream?: string | null
    }

interface DecideRequest {
  readonly userId: UserId
  readonly connectionId: ConnectionId
  readonly modelId: ModelId
  readonly state: unknown
  readonly questions: Readonly<Record<string, import("@dreamspan/shared/decisions.ts").DecisionQuestion>>
  readonly attribution: {
    readonly chatId: ChatId | null
    readonly rolloutId: string | null
    readonly versionId?: VersionId | null
    readonly summaryStageToken?: string
  }
}

interface DecideResult {
  readonly requestId: LlmRequestId
  /** The response's `answers`, unparsed: the caller checks them against its questions. */
  readonly answers: unknown
  /** The dated model id the provider served, when it says. */
  readonly servedModel: string | null
  readonly counts: TokenCounts
  readonly cost: Cost | null
}

/** The one short message a check sends, and what came back. */
export interface TestReply {
  readonly model: string
  readonly ok: boolean
  readonly text: string
  readonly ms: number
  readonly route: string | null
  readonly reason: ProviderErrorReason | null
  readonly status: number | null
  readonly detail: string | null
}

export interface TestResult {
  readonly ok: boolean
  readonly detail: string
  readonly route: string | null
  readonly models: number | null
  readonly reason: ProviderErrorReason | null
  readonly status: number | null
  readonly modelKeys: ReadonlyArray<string>
  readonly ms: number | null
  readonly catalog: boolean
  readonly reply: TestReply | null
}

/** A check's message: one word, answered in a few tokens. */
const TEST_PROMPT = "Hi"
const TEST_MAX_TOKENS = 16
const TEST_TIMEOUT_MS = 60_000
const TEST_REPLY_CHARS = 300

/** Everything a request on a connection needs, secrets decrypted. Lives for one request. */
interface Prepared {
  readonly connection: Connection
  /** The connection's provider (providerDefinitions.ts) and its settings in effect. */
  readonly provider: string
  readonly settings: ProviderSettings
  /** Whose documented cache contract applies (cachePolicy.ts); null where none is known. */
  readonly cacheContract: string | null
  readonly kind: ProviderKindEntry
  readonly api: string
  readonly baseUrl: string
  readonly apiKey: string | null
  readonly accessToken: string | null
  readonly headers: Readonly<Record<string, string>>
  readonly registerHeaders: (headers: Readonly<Record<string, string | undefined>> | undefined) => void
  readonly transport: RequestNetwork
  /** Removes this connection's secrets from text that will be stored or shown (PROVIDERS §5). */
  readonly scrub: (text: string) => string
}

/** What the SDK is given as the key when the kind's transport authorizes the request (it drops it). */
const TRANSPORT_AUTH = "authorized-by-transport"

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * The caller's fields over pi-ai's body: objects merge key by key (Google's `config`), anything
 * else replaces, and `undefined` removes the key (as JSON would), so no later step finds it.
 */
const merged = (base: unknown, over: Readonly<Record<string, unknown>>): Record<string, unknown> => {
  const out: Record<string, unknown> = isPlain(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(over)) {
    if (value === undefined) delete out[key]
    else out[key] = isPlain(value) && isPlain(out[key]) ? merged(out[key], value) : value
  }
  return out
}

/**
 * The shortest credential scrubbed: a value that is a credential by where it came from (a key,
 * a credential header, a proxy's password) always is, short or a plain word, but a 1–3 letter
 * fragment would blank pieces of ordinary words.
 */
const MIN_CREDENTIAL_LENGTH = 4
/** The shortest value scrubbed that isn't a credential by where it came from (a path segment). */
const MIN_INCIDENTAL_LENGTH = 12

/** A host name (`api.acme.example`): addresses are shown, never secrets. */
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}\.?$/i
/** Words, alone or joined by `-`, `_`, `.` or spaces (`openai-compatible`), as public route names are. */
const WORDS = /^[a-z]+(?:[-_ .][a-z]+)*$/i
/** A word as written: lower case, capitalized or all capitals, under 20 letters. */
const PLAIN_WORD = /^(?:[A-Z]?[a-z]{1,18}|[A-Z]{1,19})$/
/**
 * Plain words: a letters-only run of 20 or more, or one with capitals inside it
 * (`AbCdEfGhIjKlMnOpQrStUvWx`), is a generated key, not a word.
 */
const plainWords = (value: string) => WORDS.test(value) && value.split(/[-_ .]/).every((word) => PLAIN_WORD.test(word))

/** Whether a credential (by where it came from) is long enough to scrub. */
const credentialLike = (value: string) => value.trim().length >= MIN_CREDENTIAL_LENGTH

/**
 * Whether a value that isn't a credential by where it came from (an address's path segment, a
 * query value not named like a credential, a variable not named like one) may still be one: at
 * least 12 characters, not a host name and not plain words, so scrubbing it can't blank a
 * provider's own link or an ordinary word in its message.
 */
export const incidentalSecret = (value: string) => {
  const trimmed = value.trim()
  return trimmed.length >= MIN_INCIDENTAL_LENGTH && !HOSTNAME.test(trimmed) && !plainWords(trimmed)
}

/** A name's parts, split at `_`, `-`, `.` and camelCase (`maxTokens`, `X-Api-Key`), lower case. */
const nameParts = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[\s_.-]+/)
    .filter(Boolean)
/** A name part that names a credential: `key`, `apikey`, `access_token`'s `token`, `passwd`. */
const CREDENTIAL_PART =
  /^(?:[a-z]*(?:key|token|secret|password|passwd|passphrase|cookie|signature|credentials?)|auth[a-z]*|pass|sig)$/
/**
 * A first or last part that makes the name a setting about credentials, not one
 * (`max_tokens`, `AUTH_MODE`, `token_url`, `key_count`).
 */
const SETTING_PART = new Set([
  "max",
  "min",
  "num",
  "mode",
  "type",
  "scheme",
  "method",
  "enabled",
  "disabled",
  "required",
  "url",
  "uri",
  "endpoint",
  "host",
  "header",
  "version",
  "count",
  "limit",
  "length",
  "size",
  "timeout",
  "ttl",
  "provider",
  "parallelism"
])
/** Names that look like credentials but are a model's or a tool's parameters (`tokenizer`, `keyboard`). */
const NOT_CREDENTIAL_NAMES = new Set(["tokenizer", "tokenizers", "keyboard", "keyboards", "monkey"])

/** Whether a name is a setting's (`X-Auth-Mode`, `max_tokens`, `X-Timeout`) by its first or last part. */
const settingName = (name: string) => {
  const parts = nameParts(name)
  return parts.length > 0 && (SETTING_PART.has(parts[0]!) || SETTING_PART.has(parts[parts.length - 1]!))
}

/** Whether a name (of a header, query parameter or variable) is one that carries a credential. */
const credentialName = (name: string) => {
  const parts = nameParts(name)
  if (parts.length === 0 || settingName(name)) return false
  return parts.some((part) => !NOT_CREDENTIAL_NAMES.has(part) && CREDENTIAL_PART.test(part))
}

/** A switch (`true`, `off`): never a credential, whatever its name says. */
const SWITCH_VALUE = /^(?:true|false|yes|no|on|off|null|none|enabled|disabled)$/i
/**
 * A switch or a small count (`4096`): a custom header's value or a variable not named like a
 * credential that is one of these is a setting. Under a credential's name a number may be a PIN.
 */
const SETTING_VALUE = /^(?:true|false|yes|no|on|off|null|none|enabled|disabled|\d{1,11})$/i

/**
 * Headers that are public by definition (an app's name and link, the client, what it accepts),
 * shown as they are.
 */
const PUBLIC_HEADERS = new Set([
  "user-agent",
  "referer",
  "http-referer",
  "x-title",
  "accept",
  "accept-language",
  "accept-encoding",
  "content-type",
  "anthropic-version",
  "anthropic-beta",
  "openai-beta"
])

/** One escape of a JSON string. Matched left to right, it never starts at an escaped backslash. */
const JSON_ESCAPE = /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/g
const SHORT_ESCAPES: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" }
/**
 * What a JSON writer may escape: quotes, backslashes and control characters always; by common
 * defaults also `/`, the characters HTML minds, and everything outside ASCII.
 */
const JSON_ESCAPED = /["\\/<>&'\u0000-\u001f\u007f-\uffff]/

/** The character an escape stands for; a plain one written as `\uXXXX` stays as it is. */
const unescaped = (escape: string) => {
  const letter = escape[1]!
  if (letter !== "u") return SHORT_ESCAPES[letter] ?? letter
  const char = String.fromCharCode(Number.parseInt(escape.slice(2), 16))
  return JSON_ESCAPED.test(char) ? char : escape
}

type Span = readonly [start: number, end: number]

const spansOf = (text: string, pattern: RegExp) =>
  Array.from(text.matchAll(pattern), (match): Span => [match.index, match.index + match[0].length])

/**
 * Where ascending spans of `text`, or of `text` unescaped, are in `text`. One that starts or ends
 * inside an escape takes in all of it, so that no half of an escape is left behind.
 */
const wholeEscapes = (text: string, spans: ReadonlyArray<Span>, decoded: boolean) => {
  const escapes = new RegExp(JSON_ESCAPE)
  let escape = escapes.exec(text)
  /** How much shorter the spans' text is than `text` before the current escape. */
  let shorter = 0
  const place = (at: number, end: boolean) => {
    while (escape) {
      const { index, 0: written } = escape
      const from = index - shorter
      const length = decoded ? unescaped(written).length : written.length
      if (at <= from) break
      if (at < from + length) return end ? index + written.length : index
      shorter += written.length - length
      escape = escapes.exec(text)
    }
    return at + shorter
  }
  return spans.map(([start, end]): Span => [place(start, false), place(end, true)])
}

const literalPattern = (values: ReadonlyArray<string>) =>
  values.length ? new RegExp(values.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : null

/**
 * A scrubber for the given credentials: every occurrence of each (4+ characters), as it is or
 * escaped once as in a JSON string, becomes "[redacted]". The text is searched as written and
 * unescaped rather than with a pattern of alternatives, which could start inside an escape and
 * takes exponential time over runs of backslashes.
 */
export const makeScrub = (secrets: ReadonlyArray<string | null | undefined>) => {
  const values = [...new Set(secrets.filter((v): v is string => typeof v === "string" && credentialLike(v)))].sort(
    (a, b) => b.length - a.length
  )
  const written = literalPattern(values)
  const escapable = literalPattern(values.filter((value) => JSON_ESCAPED.test(value)))
  return (text: string) => {
    if (!written) return text
    if (!text.includes("\\")) return text.replace(written, REDACTED)
    const plain = spansOf(text, written)
    const inner = escapable ? spansOf(text.replace(JSON_ESCAPE, unescaped), escapable) : []
    if (plain.length + inner.length === 0) return text
    const spans = [...wholeEscapes(text, plain, false), ...wholeEscapes(text, inner, true)].sort((a, b) => a[0] - b[0])
    const parts: Array<string> = []
    let done = 0
    for (const [start, end] of spans) {
      // Both searches can find the same one, and two can share an escape.
      if (start >= done) parts.push(text.slice(done, start), REDACTED)
      done = Math.max(done, end)
    }
    parts.push(text.slice(done))
    return parts.join("")
  }
}

/**
 * One request-local inventory, populated as secrets resolve, before any payload is captured.
 * Credentials by origin are kept from 4 characters; anything else only if `incidentalSecret`.
 */
export const requestSecrets = () => {
  const values = new Set<string>()
  let cached: ((text: string) => string) | undefined
  const keep = (value: string, credential = true) => {
    if (!(credential ? credentialLike(value) : incidentalSecret(value))) return
    cached = undefined
    values.add(value)
  }
  /** A URL's credentials, which may be echoed independently, percent encoded, or as Basic auth. */
  const userinfo = (url: URL) => {
    const username = decodeURIComponent(url.username)
    const password = decodeURIComponent(url.password)
    // A username is often a plain word (`user`): alone it is kept only if it could be a secret,
    // but where it stands as a credential (`//user:`, `//user@`, `user:password`) it always is.
    for (const part of [url.username, username]) {
      if (!part) continue
      keep(part, false)
      keep(`//${part}:`)
      keep(`//${part}@`)
    }
    for (const part of [url.password, password]) if (part) keep(part)
    if (username && password) {
      keep(`${username}:${password}`)
      keep(`${url.username}:${url.password}`)
    }
    if (username || password) keep(Buffer.from(`${username}:${password}`).toString("base64"))
  }
  /** A credential: a key, a token, a proxy URL (with its credentials), a decrypted secret. */
  const add = (value: string) => {
    if (value) keep(value)
    try {
      const url = new URL(value)
      keep(url.href)
      userinfo(url)
    } catch {
      /* Most secrets aren't URLs. */
    }
    return value
  }
  /** A value named like a credential is one, unless it's a switch. */
  const named = (name: string, value: string) => {
    if (credentialName(name) && !SWITCH_VALUE.test(value.trim())) add(value)
    else keep(value, false)
  }
  /**
   * A connection's configured headers. Their values are credentials whatever the name
   * (`X-Session: s3ss`), and a `Bearer`/`Basic` credential's parts too. Public headers
   * (`User-Agent`, `Referer`, `X-Title`), switches and counts (`X-Retries: 3`) are shown; a
   * setting's value (`X-Auth-Mode: basic`) only goes if it could be a secret, and a link in a
   * header not named like a credential is judged as an address.
   */
  const headers = (headers: Readonly<Record<string, string | undefined>> | undefined) => {
    for (const [name, value] of Object.entries(headers ?? {})) {
      if (typeof value !== "string") continue
      const auth = /^(Bearer|Basic)\s+(.+)$/i.exec(value.trim())
      if (!auth) {
        if (PUBLIC_HEADERS.has(name.toLowerCase())) continue
        if (credentialName(name)) named(name, value)
        else if (/^https?:\/\//i.test(value.trim()) && URL.canParse(value.trim())) route(value.trim())
        else if (!SETTING_VALUE.test(value.trim())) keep(value, !settingName(name))
        continue
      }
      keep(value)
      add(auth[2]!)
      if (auth[1]!.toLowerCase() === "basic") {
        const decoded = Buffer.from(auth[2]!, "base64").toString("utf8")
        keep(decoded)
        const colon = decoded.indexOf(":")
        if (colon >= 0) {
          keep(decoded.slice(0, colon), false)
          keep(decoded.slice(colon + 1))
        }
      }
    }
  }
  /** A program's variables: one named like a credential is one; any other only if it looks like one. */
  const variables = (env: Readonly<Record<string, string>>) => {
    for (const [name, value] of Object.entries(env)) named(name, value)
  }
  /**
   * An address. Its host and plain route names (`v1`, `openai-compatible`) are shown, but a
   * gateway may carry a key in its path or query, so every other long segment and value is
   * protected, and a query value named like a credential (`access_token=…`) always is.
   */
  const route = (value: string) => {
    const url = new URL(value)
    userinfo(url)
    const queryCredential = (name: string, value: string) => {
      let decoded = name
      try {
        decoded = decodeURIComponent(name)
      } catch {
        /* Judged as written. */
      }
      return credentialName(decoded) && !SWITCH_VALUE.test(value.trim())
    }
    const both = (part: string, credential: boolean) => {
      keep(part, credential)
      try {
        keep(decodeURIComponent(part), credential)
      } catch {
        /* Malformed encodings remain covered verbatim. */
      }
    }
    for (const part of url.pathname.split("/")) if (part) both(part, false)
    for (const pair of url.search.slice(1).split("&")) {
      const equals = pair.indexOf("=")
      if (equals < 0) both(pair, false)
      else both(pair.slice(equals + 1), queryCredential(pair.slice(0, equals), pair.slice(equals + 1)))
    }
    for (const [name, part] of url.searchParams) keep(part, queryCredential(name, part))
  }
  return { add, headers, variables, route, scrub: (text: string) => (cached ??= makeScrub([...values]))(text) }
}

const binding = (connectionId: string, field: "headers" | "proxy_url" | "access_token") =>
  `connection:${connectionId}:${field}`
export const credentialBinding = (credentialId: string) => `credential:${credentialId}:key`

/** Compares two keys without leaking where they differ through timing. */
export interface ProvidersOptions {
  readonly retry?: RetryPolicy
  /** How long an endpoint-list fetch may take before it counts as failed (default 10 s). */
  readonly endpointsTimeoutMs?: number
  /**
   * How often the price timer looks for opted-in connections whose prices are due (PRICES §4.6;
   * default a minute). Zero turns the timer off.
   */
  readonly priceTimerMs?: number
  /** The clock the price timer and probe state read (tests move it). */
  readonly now?: () => number
}

export interface ProvidersShape {
  /**
   * A new connection, using an existing credential or a key typed for it. A typed key
   * becomes a credential named after the connection.
   */
  readonly createConnection: (input: {
    readonly userId: UserId
    /** The provider chosen; left out, the kind's default provider. */
    readonly provider?: string | undefined
    readonly kind: ProviderKind
    readonly settings: ConnectionSettings
    readonly apiKey?: string | null
    readonly credentialId?: CredentialId | null
  }) => Effect.Effect<Connection, ProviderError | ServerError>
  /** A credential: a key stored once and shared across connections. */
  readonly createCredential: (input: {
    readonly userId: UserId
    readonly name: string
    readonly apiKey: string
  }) => Effect.Effect<Credential, ProviderError | ServerError>
  /** A new key for this credential: every connection using it gets the new key. */
  readonly replaceCredentialKey: (
    userId: UserId,
    credentialId: CredentialId,
    apiKey: string
  ) => Effect.Effect<Credential, ProviderError | ServerError>
  /**
   * A key typed for a connection: a new credential owned by the connection, or null for none.
   */
  readonly setKey: (
    userId: UserId,
    connectionId: ConnectionId,
    apiKey: string | null,
    expectedRowVersion: number
  ) => Effect.Effect<Connection, ProviderError | StaleWrite | ServerError>
  /** Replaces the connection's custom headers (write-only). */
  readonly setHeaders: (
    userId: UserId,
    connectionId: ConnectionId,
    headers: Readonly<Record<string, string>> | null,
    expectedRowVersion: number
  ) => Effect.Effect<Connection, ProviderError | StaleWrite | ServerError>
  readonly setProxy: (
    userId: UserId,
    connectionId: ConnectionId,
    mode: ProxyMode,
    url: string | null
  ) => Effect.Effect<Connection, ProviderError | ServerError>
  /**
   * Optional account-level access token for a discount router (e.g. UnoRouter's Account Access
   * Token for exact post-hoc USD reconciliation and key group_mapping visibility).
   */
  readonly setAccessToken: (
    userId: UserId,
    connectionId: ConnectionId,
    accessToken: string | null,
    expectedRowVersion: number,
    useApiKey?: boolean
  ) => Effect.Effect<Connection, ProviderError | StaleWrite | ServerError>
  /** UnoRouter balance + today's RouteGuard probe spend for this connection. */
  readonly getUnoRouterBalance: (
    userId: UserId,
    connectionId: ConnectionId,
    refresh?: boolean
  ) => Effect.Effect<UnoRouterBalance, ProviderError | ServerError>
  /** UnoRouter live supplier groups, pricing, verdicts, and issues for any model on this connection. */
  readonly getUnoRouterModelHealth: (
    userId: UserId,
    connectionId: ConnectionId,
    modelKey: string,
    refresh?: boolean
  ) => Effect.Effect<UnoRouterModelHealth, ProviderError | ServerError>
  /** UnoRouter console overview: balance + health for recent/pinned/guarded/requested models. */
  readonly getUnoRouterOverview: (
    userId: UserId,
    connectionId: ConnectionId,
    models?: ReadonlyArray<string>,
    refresh?: boolean
  ) => Effect.Effect<UnoRouterOverview, ProviderError | ServerError>
  /** Manually runs a small obedience or full cold+repeat cache verification probe for one UnoRouter group. */
  readonly verifyUnoRouterGroup: (input: {
    readonly userId: UserId
    readonly connectionId: ConnectionId
    readonly modelKey: string
    readonly group: string
    readonly mode: "obedience" | "full"
  }) => Effect.Effect<RouteGuardEntry, ProviderError | ServerError>
  /** Resets persisted RouteGuard entries and cooldowns for a model or single group. */
  readonly resetRouteGuard: (
    userId: UserId,
    connectionId: ConnectionId,
    modelKey: string,
    routeId?: string | null
  ) => Effect.Effect<void, ProviderError | ServerError>
  /** Records a refusal on a UnoRouter group for gentle refusal tracking (never auto-bans on one flake). */
  readonly observeRefusal: (input: {
    readonly userId: UserId
    readonly connectionId: ConnectionId
    readonly modelKey: string
    readonly group: string
    readonly kind: "hard" | "soft"
  }) => Effect.Effect<void>
  /** Records that retrying a refused UnoRouter request on another group succeeded (differential refusal). */
  readonly observeDifferentialSuccess: (input: {
    readonly userId: UserId
    readonly connectionId: ConnectionId
    readonly modelKey: string
    readonly refusedGroups: ReadonlyArray<string>
    readonly succeededGroup: string
  }) => Effect.Effect<void>
  /** Cached active serving UnoRouter group & exact price for a model, if already known (zero network). */
  readonly unoRouterServingPrice: (
    connectionId: ConnectionId,
    modelKey: string
  ) => { readonly group: string; readonly price: Price; readonly discountPct: number | null } | null
  /** InferHub USDC balance, spend, savings, and cache hit rate (`/v1/me/usage`). */
  readonly getInferHubBalance: (
    userId: UserId,
    connectionId: ConnectionId,
    refresh?: boolean
  ) => Effect.Effect<InferHubBalance, ProviderError | ServerError>
  /** InferHub live upstream asks, discounts, and RouteGuard status for a model or alias. */
  readonly getInferHubModelHealth: (
    userId: UserId,
    connectionId: ConnectionId,
    modelKey: string,
    refresh?: boolean
  ) => Effect.Effect<InferHubModelHealth, ProviderError | ServerError>
  /** Runs an on-demand obedience or full cache probe against one InferHub `prefix/model` route. */
  readonly verifyInferHubRoute: (input: {
    readonly userId: UserId
    readonly connectionId: ConnectionId
    readonly modelKey: string
    readonly routeModelKey: string
    readonly mode: "obedience" | "full"
  }) => Effect.Effect<RouteGuardEntry, ProviderError | ServerError>
  /** NagaAI balance & 7-day activity (requires optional Provisioning Key). */
  readonly getNagaBalance: (
    userId: UserId,
    connectionId: ConnectionId,
    refresh?: boolean
  ) => Effect.Effect<NagaBalance, ProviderError | ServerError>
  /** NagaAI model pricing, availability, and RouteGuard passive telemetry. */
  readonly getNagaModelHealth: (
    userId: UserId,
    connectionId: ConnectionId,
    modelKey: string,
    refresh?: boolean
  ) => Effect.Effect<NagaModelHealth, ProviderError | ServerError>
  /** Runs an on-demand obedience or full cache probe against one NagaAI model. */
  readonly verifyNagaModel: (input: {
    readonly userId: UserId
    readonly connectionId: ConnectionId
    readonly modelKey: string
    readonly mode: "obedience" | "full"
  }) => Effect.Effect<RouteGuardEntry, ProviderError | ServerError>
  /** Applies updated concurrency and rate limits immediately, waking any queued requests that can now proceed. */
  readonly syncLimits: (connection: Connection) => Effect.Effect<void>
  /** Clears concurrency, rate-limit and pause state for a deleted connection. */
  readonly clearLimits: (connectionId: ConnectionId) => Effect.Effect<void>
  /** Fetches the upstream's model list and applies it (PROVIDERS §3.3). */
  readonly refreshModels: (
    userId: UserId,
    connectionId: ConnectionId
  ) => Effect.Effect<
    { readonly added: number; readonly updated: number; readonly missing: number; readonly route: string | null },
    ProviderError | ServerError
  >
  /**
   * Fetches OpenRouter's endpoint list for a model (pricing, ZDR, quantization, health) and stores
   * it with the model; a failed fetch is stored too, as the reason, so the model page can say why
   * the model's general price applies. Non-OpenRouter models are returned unchanged.
   */
  readonly refreshEndpoints: (userId: UserId, modelId: ModelId) => Effect.Effect<Model, ProviderError | ServerError>
  /** Fetches OpenRouter's global provider directory (`GET /providers`) through this connection. */
  readonly listOpenRouterProviders: (
    userId: UserId,
    connectionId: ConnectionId
  ) => Effect.Effect<ReadonlyArray<OpenRouterProviderCatalogEntry>, ProviderError | ServerError>
  /** What the connection's price endpoint answered last (PRICES §4.5); null when not asked since start. */
  readonly priceFeedState: (
    userId: UserId,
    connectionId: ConnectionId
  ) => Effect.Effect<PriceFeedState | null, ProviderError | ServerError>
  /**
   * One round of the price timer (PRICES §4.6): asks every opted-in connection used in the last
   * day whose prices are due. The layer runs it every `priceTimerMs`; tests call it.
   */
  readonly priceTimerRound: Effect.Effect<void>
  /**
   * The model with a fresh endpoint list when its routing pins one provider and the stored list
   * is missing or stale; never fails (a failed fetch is stored, and the model comes back as it was).
   */
  readonly ensureEndpoints: (userId: UserId, model: Model) => Effect.Effect<Model>
  /**
   * What the registered catalogs know of a model id on this connection (its window, its output
   * limit), for a model the user adds by id; empty when nothing matches or the connection is gone.
   */
  readonly catalogUpstream: (userId: UserId, connectionId: ConnectionId, key: string) => Effect.Effect<ModelUpstream>
  /**
   * Checks a connection by fetching its model list, and, given a model, by sending it one short
   * message through the real request path (recorded as a "test" request). Reports the routes.
   */
  readonly testConnection: (
    userId: UserId,
    connectionId: ConnectionId,
    modelId?: ModelId | null
  ) => Effect.Effect<TestResult, ProviderError | ServerError>
  /**
   * The same check for a connection not yet created, as `createConnection` would make it: a
   * typed key or a saved one, no headers, the inherited route. Nothing is stored.
   */
  readonly testDraft: (input: {
    readonly userId: UserId
    readonly role: "admin" | "user"
    readonly provider?: string | undefined
    readonly kind: ProviderKind
    readonly settings: ConnectionSettings
    readonly apiKey?: string | null | undefined
    readonly credentialId?: CredentialId | null | undefined
    readonly model?: string | null | undefined
  }) => Effect.Effect<TestResult, ProviderError | ServerError>
  readonly stream: (request: StreamRequest) => Stream.Stream<ProviderEvent, ProviderError | ServerError>
  /** Executes provider-native compaction (Anthropic `compact-2026-09-04` or OpenAI `/responses/compact`). */
  readonly compact: (request: {
    readonly userId: UserId
    readonly connectionId: ConnectionId
    readonly modelId: ModelId
    /** Full pi-ai Context to serialize through the provider's wire pipeline (messages/system/tools or Responses input). */
    readonly context?: PiContext
    /** Optional pre-serialized payload overrides (merged on top of captured context payload, or used directly if context is omitted). */
    readonly payload?: Readonly<Record<string, unknown>>
    /** Deferred tool loading layout, matching live generation's wire tool declarations. */
    readonly toolLoading?: import("./toolLoading.ts").ToolLoadingRequest
    /** Prior active native compaction to prepend when chaining a second/subsequent native compaction. */
    readonly priorCompaction?: import("./compaction.ts").ActiveProviderCompaction
    readonly instructions: string
    readonly attribution: {
      readonly chatId: ChatId | null
      readonly rolloutId: string | null
      readonly summaryStageToken?: string
    }
  }) => Effect.Effect<
    {
      readonly format: import("@dreamspan/shared/thinkingPreservation.ts").ProviderCompactionFormat
      readonly scopeKey: string
      readonly providerKind: string
      readonly contentText: string | null
      readonly payloadJson: string
      readonly coveredPrefixHash: string | null
      readonly tokenCount: number | null
      readonly inputTokens: number | null
    },
    ProviderError | ServerError
  >
  /**
   * One decision request (spec/AGENTIC.md §7) on a connection whose kind answers decisions:
   * sent once, with the connection's key, headers and route, and recorded in the ledger whether
   * or not its answers parse. Every billed attempt counts. Never retried.
   */
  readonly decide: (request: DecideRequest) => Effect.Effect<DecideResult, ProviderError | ServerError>
  /** Generates one or more images on an image-capable connection and records usage/cost in the ledger. */
  readonly generateImage: (request: {
    readonly userId: UserId
    readonly connectionId: ConnectionId
    readonly modelId: ModelId
    readonly input: Omit<ImageGenRequest, "modelKey">
    readonly attribution: {
      readonly chatId: ChatId | null
      readonly rolloutId: string | null
      readonly versionId?: VersionId | null
      readonly auto?: string | null
    }
  }) => Effect.Effect<ImageGenResult, ProviderError | ServerError>
  /**
   * What a request with these counts would cost through the cost formulas, as the ledger
   * would record it (PROVIDERS §9.3): null when no formula prices this model. Nothing is sent.
   */
  readonly estimateCost: (
    userId: UserId,
    connectionId: ConnectionId,
    modelId: ModelId,
    counts: TokenCounts
  ) => Effect.Effect<Cost | null, ProviderError | ServerError>
  /**
   * Estimated input cost for the next chat request (warm vs cold) across any priced connection,
   * using user cost overrides, active UnoRouter serving group (when cached), or standard model
   * prices. Zero network calls.
   */
  readonly estimateNextCost: (input: {
    readonly userId: UserId
    readonly connectionId: ConnectionId
    readonly modelId: ModelId
    readonly totalTokens: number
    readonly warmPrefixTokens: number
    readonly isWarm: boolean
  }) => Effect.Effect<NextCostEstimate | null>
  /**
   * The rates a request to this model would be admitted at now (`boundRates` of its admission
   * bound, ARCHITECTURE §16): recorded with an approved backfill, so admission can tell a request
   * priced dearer since. Null when no formula bounds this model. Nothing is sent.
   */
  readonly boundRates: (
    userId: UserId,
    connectionId: ConnectionId,
    modelId: ModelId
  ) => Effect.Effect<BoundRates | null, ProviderError | ServerError>
  /** The provider kinds in effect, built-in and from plugins, in picker order. */
  readonly kinds: () => ReadonlyArray<ProviderKindInfo>
  /** The providers a new connection starts from, with an API type in effect, in picker order. */
  readonly providers: () => ReadonlyArray<ProviderInfo>
  /**
   * One image's exact token count for a model, from a registered image counter (ARCHITECTURE
   * §6); null when none applies. Never part of a send. A counter that asks a provider runs only
   * through `via`, the connection the user chose to count with (DESIGN §11: nothing goes to a
   * provider the user didn't choose); with `via` null only a local counter can count.
   */
  readonly countImageTokens: (input: {
    readonly userId: UserId
    readonly connectionId: ConnectionId
    readonly modelKey: string
    readonly image: { readonly data: string; readonly mimeType: string }
    readonly detail: string
    readonly via: ConnectionId | null
  }) => Effect.Effect<number | null, ProviderError | ServerError>
  /**
   * Each text's tokens with the model's own tokenizer, from the newest registered text counter
   * that applies (ARCHITECTURE §6 "Text tokens"), and what counted; null when none applies.
   * Never part of a send.
   */
  readonly countTextTokens: (input: {
    readonly userId: UserId
    readonly connectionId: ConnectionId
    readonly modelKey: string
    readonly texts: ReadonlyArray<string>
    readonly encode: TextCountRequest["encode"]
    /**
     * The connection whose provider the user chose to count with: this one or another of theirs
     * (owner, 2026-11-02: off by default, since the text goes to that provider); null, and
     * remote counters are skipped.
     */
    readonly via: ConnectionId | null
  }) => Effect.Effect<
    | { readonly counts: ReadonlyArray<number>; readonly id: string; readonly label: string }
    /** A provider's counter would apply, but the connection isn't opted in: its label. */
    | { readonly optIn: string }
    | null,
    ProviderError | ServerError
  >
}

export class Providers extends Context.Service<Providers, ProvidersShape>()("rp/Providers") {}

/**
 * Storage outcomes the client can act on become provider errors (NotFound: unusable).
 * Anything else is logged and reaches the client only as ServerError.
 */
const fromStorage = <A, R>(
  effect: Effect.Effect<A, { readonly _tag: string; readonly message: string }, R>
): Effect.Effect<A, ProviderError | ServerError, R> =>
  effect.pipe(
    Effect.catch((error): Effect.Effect<never, ProviderError | ServerError> =>
      error._tag === "NotFound"
        ? Effect.fail(providerError("unusable", `${error.message || "not found"}`))
        : Effect.logError("provider storage operation failed", error).pipe(
            Effect.andThen(Effect.fail(new ServerError({ message: "storage operation failed" })))
          )
    )
  )

/** A write checked against a row version: a StaleWrite reaches the client as itself, so it reloads. */
const fromVersionedStorage = <A, R>(
  effect: Effect.Effect<A, { readonly _tag: string; readonly message: string }, R>
): Effect.Effect<A, ProviderError | StaleWrite | ServerError, R> =>
  effect.pipe(
    Effect.catch((error): Effect.Effect<never, ProviderError | StaleWrite | ServerError> =>
      error instanceof StaleWrite ? Effect.fail(error) : fromStorage(Effect.fail(error))
    )
  )

const fromList = (error: ModelListError) =>
  providerError(
    error.reason === "auth"
      ? "auth"
      : error.reason === "network"
        ? "network"
        : error.reason === "parse" || error.reason === "not_found"
          ? "bad_request"
          : "unknown",
    error.message,
    { status: error.status }
  )

/** The pi-ai model for a request: the catalog entry when it's for this wire API, overlaid with the merged description. */
const buildPiModel = async (
  prepared: Prepared,
  model: Model,
  effective: EffectiveModel,
  bindings: ReadonlyArray<ThinkingBinding>,
  hasEffort: boolean,
  hasPriorEffort = false
): Promise<PiModel<Api>> => {
  const found = await catalogEntry(prepared.kind, model.key)
  const base = found?.sameApi ? found.entry : null
  prepared.registerHeaders(base?.headers)
  const price = effective.price
  // A Claude model's thinking form (claudeThinking.ts), under what the model's settings and the
  // catalog say: an unlisted adaptive-only model must not be sent budgets or `disabled`.
  const family =
    base && model.upstream?.compat
      ? null
      : bindings
          .find((binding) => binding.appliesTo({ kind: prepared.kind.id, api: prepared.api, model: model.key }))
          ?.modelDefaults?.(model.key)
  const levels = { ...family?.thinkingLevelMap, ...effective.thinkingLevels.value }
  const responses = prepared.api === "openai-responses"
  // Strict support follows the wire, while explicit connection/model compat wins below.
  const openaiStrict = prepared.api === "openai-completions" || responses
  const anthropicStrict = prepared.api === "anthropic-messages"
  const sdkDefaults = sdkCapabilityDefaults({
    api: prepared.api,
    provider: prepared.provider,
    baseUrl: prepared.baseUrl,
    key: model.key,
    hasEffort,
    hasPriorEffort
  })
  // Measured wire refusals override generic catalog guesses. Explicit connection/model
  // compat remains an intentional override; a model's own value takes precedence.
  const exclusions = Object.fromEntries(
    Object.entries(sdkDefaults)
      .filter(([, enabled]) => !enabled)
      .map(([key]) => {
        const explicit = model.overrides.compat?.[key] ?? prepared.connection.compat[key]
        return [key, typeof explicit === "boolean" ? explicit : false]
      })
  )
  const compatDefaults = {
    ...sdkDefaults,
    ...(openaiStrict ? { supportsStrictMode: true } : {}),
    ...(prepared.api === "openai-completions" || responses ? { supportsOpenAIGrammarTools: true } : {}),
    ...(anthropicStrict ? { supportsStrictTools: true } : {})
  }

  return {
    ...base,
    id: model.key,
    name: effective.name.value,
    api: prepared.api,
    provider: prepared.kind.piProvider,
    baseUrl: prepared.baseUrl,
    reasoning: effective.reasoning.value && (effective.reasoning.source !== "unknown" || hasEffort),
    ...(Object.keys(levels).length > 0 ? { thinkingLevelMap: levels } : {}),
    input: effective.vision.value ? ["text", "image"] : ["text"],
    cost: {
      input: price?.input ?? 0,
      output: price?.output ?? 0,
      cacheRead: price?.cacheRead ?? 0,
      cacheWrite: price?.cacheWrite ?? 0,
      ...(price?.tiers
        ? { tiers: price.tiers.map((t) => ({ ...t, cacheRead: t.cacheRead ?? 0, cacheWrite: t.cacheWrite ?? 0 })) }
        : {})
    },
    contextWindow: effective.context.value,
    maxTokens:
      effective.maxOutput.source === "unknown"
        ? Math.max(effective.maxOutput.value, effective.settings.samplers?.openai_max_tokens ?? 0)
        : effective.maxOutput.value,
    ...(effective.cacheTtlS.value !== null ? { promptCache: { short: effective.cacheTtlS.value } } : {}),
    compat: { ...compatDefaults, ...family?.compat, ...effective.compat, ...exclusions } as never,
    ...(Object.keys(effective.sampling).length > 0 ? { samplingParams: { ...effective.sampling } as never } : {})
  } as PiModel<Api>
}

export const layer = (options: ProvidersOptions = {}) =>
  Layer.effect(
    Providers,
    Effect.gen(function* () {
      // SDK callbacks cross a Promise boundary. Keep the server logger when they run Effects.
      const runProviderEffect = Effect.runPromiseWith(yield* Effect.context<never>())
      const formats = yield* Effect.serviceOption(Formats)
      const reader = yield* Reader
      const writer = yield* Writer
      const autoChanged = () =>
        providerError("unusable", "Not sent: auto replies ended because the chat, settings or server changed.")
      const authorizeAuto = (userId: UserId, token: string | null) =>
        Effect.gen(function* () {
          if (token === null) return null
          const configuration = autoConfigurationStamp()
          yield* writer.AuthorizeAutoRequest({ userId, token, configuration }).pipe(Effect.mapError(autoChanged))
          if (configuration !== autoConfigurationStamp()) return yield* autoChanged()
          return configuration
        })
      const secrets = yield* Secrets
      const network = yield* Network
      const externalImageFetcher = makeExternalFetcher(network, {
        maxBytes: MAX_IMAGE_RESPONSE_BYTES,
        timeoutMs: 60_000,
        types: SUPPORTED_IMAGE_MIMES,
        declaredType: false
      })
      const fetchExternalImageBytes = async (url: string, signal: AbortSignal): Promise<Uint8Array> => {
        const file = await externalImageFetcher(url, signal, { allowHost: () => true })
        try {
          return new Uint8Array(await readFile(file.path))
        } finally {
          await file.dispose().catch(() => {})
        }
      }
      const registry = yield* ProviderRegistry
      const fallbackRetry = yield* ProviderRetryPolicy
      const policy = options.retry ?? fallbackRetry
      /** Connection+model pairs that rejected `thinking-token-count-2026-05-13`, remembered in memory. */
      const rejectedTokenCountBetas = new Set<string>()
      /**
       * A context-length error with the limit it states, for the user to save on the model. A
       * request refused for its size under another status (a proxy's 400) is the same error.
       */
      const pickExtra = ({ status, retryAfterMs, category, afterTokens }: ProviderError) => ({
        status,
        retryAfterMs,
        category,
        afterTokens
      })
      const withStatedLimit = (error: ProviderError): ProviderError => {
        if (!["context_overflow", "bad_request", "unknown"].includes(error.reason)) return error
        const limit = statedContextLimit(registry.contextLimits.list(), error.message)
        if (limit !== null)
          return providerError("context_overflow", error.message, { ...pickExtra(error), contextLimit: limit })
        const output = statedOutputLimit(registry.outputLimits.list(), error.message)
        if (output !== null)
          return providerError(error.reason, error.message, { ...pickExtra(error), outputLimit: output })
        return error
      }
      const now = options.now ?? Date.now
      const limiter = makeConnectionLimiter(now)
      yield* Effect.addFinalizer(() => Effect.sync(() => limiter.dispose()))

      /** A connection's provider: the one it names, or its kind's default (providerDefinitions.ts). */
      const providerOf = (connection: Pick<Connection, "provider" | "kind" | "baseUrl">) =>
        findProvider(registry.providers.list(), connection.provider, connection.kind, connection.baseUrl)
      /**
       * The address a connection without its own uses: the provider's (its region's, where one is
       * set), else the kind's; null when none.
       */
      const defaultBaseUrl = (
        provider: ProviderDefinition | undefined,
        kind: ProviderKindEntry,
        settings: ProviderSettings | undefined
      ) => (provider ? providerBaseUrl(provider, settings ?? {}, kind.id) : kind.defaultBaseUrl)

      const limitsOf = (prepared: Prepared): ConnectionLimits => ({
        maxConcurrent: prepared.connection.maxConcurrent,
        maxConcurrentScope: prepared.settings.maxConcurrentScope ?? "all",
        rateLimit: prepared.settings.rateLimit ?? null
      })

      const limitsOfConnection = (connection: Connection): ConnectionLimits => {
        const resolved = resolveProviderSettings(providerOf(connection), connection.providerSettings)
        return {
          maxConcurrent: connection.maxConcurrent,
          maxConcurrentScope: resolved.maxConcurrentScope ?? "all",
          rateLimit: resolved.rateLimit ?? null
        }
      }

      const pauseError = (error: ConnectionPausedError) =>
        providerError("rate_limited", error.message, { retryAfterMs: error.retryAfterMs })

      const prepare = (userId: UserId, connectionId: ConnectionId) =>
        fromStorage(reader.ResolveConnection({ userId, connectionId })).pipe(
          Effect.flatMap((resolved) => prepareResolved(resolved, null)),
          Effect.tap((prepared) => Effect.sync(() => limiter.configure(prepared.connection.id, limitsOf(prepared))))
        )

      /**
       * A connection with its stored secrets, ready for a request. `typed` is a key typed for a
       * connection not yet created (a check of the new-connection form): used as it is, never stored.
       */
      const prepareResolved = (resolved: ConnectionForRequest, typed: string | null) =>
        Effect.gen(function* () {
          const connection = resolved.connection
          const connectionId = connection.id
          const info = registry.kinds.get(connection.kind)
          if (!info) {
            return yield* providerError("unusable", `the provider kind "${connection.kind}" isn't available`)
          }
          // A plugin may override a kind; it mustn't silently change existing connections' wire API.
          if (info.api !== connection.api) {
            return yield* providerError(
              "unusable",
              `the provider kind "${connection.kind}" now speaks ${info.api}, not ${connection.api}; create the connection again`
            )
          }
          const inventory = requestSecrets()
          const decryptWith = (blob: Uint8Array | null, bound: string) =>
            blob === null
              ? Effect.succeed(null)
              : secrets.decrypt(blob, bound).pipe(
                  Effect.map(inventory.add),
                  Effect.mapError((error) => providerError("unusable", error.message))
                )
          const provider = providerOf(connection)
          const baseUrl = connection.baseUrl ?? defaultBaseUrl(provider, info, connection.providerSettings)
          if (baseUrl === null) {
            return yield* providerError("unusable", `${connection.name} has no address; enter the server's base URL`)
          }
          if (originOf(baseUrl) === null) {
            return yield* providerError("unusable", `${connection.name}'s base URL isn't a valid URL: "${baseUrl}"`)
          }
          inventory.route(baseUrl)
          const credential = resolved.credential
          const apiKey =
            typed !== null
              ? inventory.add(typed)
              : credential === null
                ? null
                : yield* decryptWith(credential.keyEnc, credentialBinding(credential.id))
          if (apiKey !== null) for (const part of info.secretsOf?.(apiKey) ?? []) inventory.add(part)
          // Keyless where the API type or the provider allows it: a custom server's Responses API,
          // say, or a kind a plugin registered for a keyless server.
          if (apiKey === null && !(provider?.keyOptional || info.keyOptional)) {
            return yield* providerError("unusable", `${connection.name} has no API key`)
          }
          const headersJson = yield* decryptWith(resolved.headersEnc, binding(connectionId, "headers"))
          const proxyUrl = yield* decryptWith(resolved.proxyUrlEnc, binding(connectionId, "proxy_url"))
          const accessToken = yield* decryptWith(resolved.accessTokenEnc ?? null, binding(connectionId, "access_token"))
          // An admin may require the instance proxy for everyone else (owner, 2026-10-11).
          const publicOnly = resolved.ownerRole !== "admin"
          const forced = publicOnly && network.forced()
          // Fails closed: setInstance refuses forcing without a proxy, but an unreadable one counts too.
          if (forced && (yield* network.view).proxy === null) {
            return yield* providerError("unusable", "the admin requires the instance proxy, but none is set")
          }
          const override: ProxyOverride = forced
            ? { mode: "inherit" }
            : connection.proxyMode === "custom" && proxyUrl !== null
              ? { mode: "custom", url: proxyUrl }
              : connection.proxyMode === "direct"
                ? { mode: "direct" }
                : { mode: "inherit" }
          const headers = headersJson === null ? {} : (JSON.parse(headersJson) as Record<string, string>)
          inventory.headers(headers)
          const transport = network.prepare(override, inventory.add, { publicOnly })
          // Over http a connection's own proxy reads every byte. Setting one needs no key, so
          // it would otherwise be a way to collect the key in the clear.
          const secret = apiKey !== null || Object.keys(headers).length > 0
          if (override.mode === "custom" && secret && new URL(baseUrl).protocol === "http:") {
            return yield* providerError(
              "unusable",
              `${connection.name} sends its key over http, so its own proxy could read it; use https, or the instance proxy`
            )
          }
          const prepared: Prepared = {
            connection,
            provider: provider?.id ?? connection.provider,
            settings: resolveProviderSettings(provider, connection.providerSettings),
            cacheContract: provider ? provider.cacheContract : info.piProvider,
            kind: info,
            api: info.api,
            baseUrl,
            apiKey,
            accessToken,
            headers,
            transport,
            registerHeaders: inventory.headers,
            scrub: inventory.scrub
          }
          if (!info.acceptsFetch) {
            if (publicOnly) {
              return yield* providerError("unusable", `${info.label} does not support public-address checks.`)
            }
            // Its traffic would bypass our fetch, so it may only go where we'd send it direct anyway.
            const route = yield* transport.route(new URL(prepared.baseUrl))
            if (route.via === "proxy") {
              return yield* providerError(
                "unusable",
                forced
                  ? `${info.label} connections can't go through a proxy yet (pi-ai's adapter doesn't take one), and the admin requires the instance proxy`
                  : `${info.label} connections can't go through a proxy yet (pi-ai's adapter doesn't take one); set this connection to direct or add the host to the bypass list`
              )
            }
          }
          return prepared
        })

      const streamsForApi = (api: string) => {
        switch (api) {
          case "anthropic-messages":
            return anthropicMessagesApi()
          case "openai-responses":
            return openAIResponsesApi()
          case "google-generative-ai":
            return googleGenerativeAIApi()
          default:
            return openAICompletionsApi()
        }
      }

      const openRouterAnthropicTransport: NonNullable<ProviderKindEntry["transport"]> =
        (send, ctx) => async (input, init) => {
          const headers = new Headers(init?.headers)
          headers.delete("x-api-key")
          if (ctx.apiKey && !headers.has("authorization")) {
            headers.set("authorization", `Bearer ${ctx.apiKey}`)
          }
          return send(input, { ...init, headers })
        }

      /**
       * Multi-dialect routers (UnoRouter / new-api and InferHub) require `Authorization: Bearer`
       * on `/v1beta` (and also accept `x-goog-api-key`). Replaces the SDK's `TRANSPORT_AUTH`
       * placeholder with the decrypted key while preserving any explicit user-configured headers.
       */
      const routerGoogleTransport: NonNullable<ProviderKindEntry["transport"]> = (send, ctx) => async (input, init) => {
        const headers = new Headers(init?.headers)
        if (ctx.apiKey) {
          if (!headers.has("x-goog-api-key") || headers.get("x-goog-api-key") === TRANSPORT_AUTH) {
            headers.set("x-goog-api-key", ctx.apiKey)
          }
          if (!headers.has("authorization")) {
            headers.set("authorization", `Bearer ${ctx.apiKey}`)
          }
        } else if (headers.get("x-goog-api-key") === TRANSPORT_AUTH) {
          headers.delete("x-goog-api-key")
        }
        return send(input, { ...init, headers })
      }

      /**
       * Resolves a connection's effective wire dialect, base URL, stream adapter, and auth
       * transport for one model on a multi-dialect router (OpenRouter, UnoRouter, InferHub, NagaAI).
       */
      const prepareForModel = (prepared: Prepared, model: Pick<Model, "key" | "upstream" | "overrides">): Prepared => {
        const effectiveApi = resolveEffectiveWireApi({
          provider: prepared.provider,
          kind: prepared.kind.id,
          api: prepared.api,
          key: model.key,
          wireApi: model.overrides.settings?.wireApi ?? model.upstream.settings?.wireApi,
          baseUrl: prepared.baseUrl,
          supportedEndpoints: model.upstream.supportedEndpoints
        })
        const routerTarget = {
          provider: prepared.provider,
          kind: prepared.kind.id,
          baseUrl: prepared.baseUrl
        }
        const needsRouterGoogleAuth =
          effectiveApi === "google-generative-ai" && (isUnoRouterTarget(routerTarget) || isInferHubTarget(routerTarget))
        if (effectiveApi === prepared.api && !needsRouterGoogleAuth) return prepared
        const nextBaseUrl = wireBaseUrl(prepared.baseUrl, effectiveApi, prepared.kind.api)
        const piProvider =
          effectiveApi === "anthropic-messages"
            ? "anthropic"
            : effectiveApi === "google-generative-ai"
              ? "google"
              : prepared.kind.piProvider
        const needsOpenRouterBearer = effectiveApi === "anthropic-messages" && isOpenRouterTarget(routerTarget)
        const prevTransport = prepared.kind.transport
        const wrapTransport = (wrapper: NonNullable<ProviderKindEntry["transport"]>): ProviderKindEntry["transport"] =>
          prevTransport ? (send, ctx) => wrapper(prevTransport(send, ctx), ctx) : wrapper
        const transport: ProviderKindEntry["transport"] = needsOpenRouterBearer
          ? wrapTransport(openRouterAnthropicTransport)
          : needsRouterGoogleAuth
            ? wrapTransport(routerGoogleTransport)
            : prevTransport
        const limitOutput = outputLimiters[effectiveApi]
        const nextCatalog = piCatalogs[piProvider]
        const nextKind: ProviderKindEntry = {
          ...prepared.kind,
          api: effectiveApi,
          piProvider,
          streams: streamsForApi(effectiveApi),
          ...(nextCatalog ? { catalog: nextCatalog } : {}),
          ...(limitOutput ? { limitOutput } : {}),
          ...(transport ? { transport } : {})
        }
        return {
          ...prepared,
          kind: nextKind,
          api: effectiveApi,
          baseUrl: nextBaseUrl
        }
      }

      /**
       * Re-applies registered shims for a model's resolved runtime wire API so per-model `wireApi`
       * overrides (and models added before a wire change) always receive matching capabilities
       * (e.g. Gemini 4 `xhigh` `thinkingLevels`) without requiring a model-list refresh.
       */
      const modelWithRuntimeShims = <M extends Pick<Model, "key" | "upstream" | "overrides">>(
        prepared: Prepared,
        model: M
      ): M => ({
        ...model,
        upstream: shimmedUpstream(
          registry.shims.list(),
          { provider: prepared.provider, api: prepared.api },
          model.key,
          model.upstream
        )
      })

      const scrubbed = (prepared: Prepared, error: ProviderError) =>
        providerError(error.reason, prepared.scrub(error.message), error)

      /** The fetch for a prepared connection's requests, reporting each route. */
      const fetchFor = (prepared: Prepared, onRoute: (description: string, route: Route) => void) =>
        prepared.transport.fetchFor((route, target) => onRoute(describeRoute(route, target), route))

      /** Observes 429 Retry-After headers on a fetch already running inside a limiter slot. */
      const observePause =
        (connectionId: ConnectionId, kind: "inference" | "auxiliary", send: typeof fetch): typeof fetch =>
        async (input, init) => {
          const response = await send(input, init)
          if (response.status === 429) {
            const retryAfterMs = parseRetryAfter(response.headers.get("retry-after") ?? undefined)
            if (retryAfterMs !== null) limiter.pause(connectionId, retryAfterMs, kind)
          }
          return response
        }

      /**
       * Runs `use` with a fetch whose every HTTP request acquires an auxiliary slot from the
       * connection's limiter (concurrency, sliding-window rate limit, and Retry-After pause) and
       * holds the concurrency slot until the response body completes or cancels. Any remaining
       * slots are released on exit so timeouts or interruptions never leak a permit.
       */
      const withGatedFetch = <A, E, R>(
        prepared: Prepared,
        onRoute: (description: string, route: Route) => void,
        use: (gated: typeof fetch) => Effect.Effect<A, E, R>
      ): Effect.Effect<A, E, R> =>
        Effect.suspend(() => {
          const rawFetch = observePause(prepared.connection.id, "auxiliary", fetchFor(prepared, onRoute))
          const activeReleases = new Set<() => void>()
          const gated: typeof fetch = async (input, init) => {
            const handle = await limiter.acquireAsync(prepared.connection.id, limitsOf(prepared), {
              kind: "auxiliary",
              signal: init?.signal ?? null,
              maxPauseMs: policy.maxDelayMs
            })
            let released = false
            const release = () => {
              if (released) return
              released = true
              activeReleases.delete(release)
              handle.release()
            }
            activeReleases.add(release)
            let response: Response
            try {
              response = await rawFetch(input, init)
            } catch (error) {
              release()
              throw error
            }
            if (!response.body) {
              release()
              return response
            }
            const reader = response.body.getReader()
            const body = new ReadableStream<Uint8Array>({
              async pull(controller) {
                try {
                  const { done, value } = await reader.read()
                  if (done) {
                    release()
                    controller.close()
                  } else {
                    controller.enqueue(value)
                  }
                } catch (error) {
                  release()
                  controller.error(error)
                }
              },
              async cancel(reason) {
                try {
                  await reader.cancel(reason)
                } finally {
                  release()
                }
              }
            })
            return new Response(body, {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers
            })
          }
          return use(gated).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                for (const release of [...activeReleases]) release()
              })
            )
          )
        })

      // --- Connection operations that need the secret ------------------------------

      /** A key as entered: surrounding whitespace dropped, and nothing left means no key. */
      const typedKey = (apiKey: string | null | undefined) => {
        const trimmed = apiKey?.trim() ?? ""
        return trimmed === "" ? null : trimmed
      }

      /**
       * Short keys get no hint: four characters would be most of the key. A service account's
       * key file ends in the same characters as every other, so its hint is its key ID's end.
       */
      const encryptKey = (key: string, credentialId: CredentialId) => {
        const account = parseServiceAccount(key)
        return {
          enc: secrets.encrypt(key, credentialBinding(credentialId)),
          hint: account ? (account.privateKeyId?.slice(-4) ?? "") : key.length >= 12 ? key.slice(-4) : ""
        }
      }

      /** A typed key as a credential owned by a connection. */
      const typedCredential = (name: string, key: string) => {
        const credentialId = uuidv7() as CredentialId
        return { credentialId, name, key: encryptKey(key, credentialId) }
      }

      const createCredential: ProvidersShape["createCredential"] = ({ userId, name, apiKey }) =>
        Effect.gen(function* () {
          const key = typedKey(apiKey)
          if (key === null) return yield* providerError("bad_request", "the key is empty")
          const credentialId = uuidv7() as CredentialId
          return yield* fromStorage(
            writer.CreateCredential({
              userId,
              credentialId,
              name,
              key: encryptKey(key, credentialId)
            })
          )
        })

      const replaceCredentialKey: ProvidersShape["replaceCredentialKey"] = (userId, credentialId, apiKey) =>
        Effect.gen(function* () {
          const key = typedKey(apiKey)
          if (key === null) return yield* providerError("bad_request", "the key is empty")
          return yield* fromStorage(
            writer.ReplaceCredentialKey({ userId, credentialId, key: encryptKey(key, credentialId) })
          )
        })

      const createConnection: ProvidersShape["createConnection"] = ({
        userId,
        provider: providerId,
        kind,
        settings,
        apiKey,
        credentialId
      }) =>
        Effect.gen(function* () {
          const entry = registry.kinds.get(kind)
          if (!entry) return yield* providerError("bad_request", `unknown provider kind "${kind}"`)
          const named = providerId === undefined ? undefined : registry.providers.get(providerId)
          if (providerId !== undefined && !named)
            return yield* providerError("bad_request", `unknown provider "${providerId}"`)
          const provider = named ?? findProvider(registry.providers.list(), null, kind, settings.baseUrl)
          if (named && !named.apis.some((api) => api.id === kind) && !(named.defaultFor?.includes(kind) ?? false)) {
            return yield* providerError("bad_request", `${named.label} doesn't offer the API type "${kind}"`)
          }
          const baseUrl = settings.baseUrl ?? defaultBaseUrl(provider, entry, settings.providerSettings)
          if (baseUrl === null) return yield* providerError("bad_request", "enter the server's base URL")
          const key = typedKey(apiKey)
          const credential =
            key === null ? { existing: credentialId ?? null } : { typed: typedCredential(settings.name, key) }
          return yield* fromStorage(
            writer.CreateConnection({
              userId,
              connectionId: uuidv7() as ConnectionId,
              ...(provider ? { provider: provider.id } : {}),
              kind,
              api: entry.api,
              // Only what differs from the provider's defaults is stored.
              settings: {
                ...settings,
                ...(settings.providerSettings
                  ? { providerSettings: providerChanges(provider, settings.providerSettings) }
                  : {})
              },
              credential
            })
          )
        })

      const setKey: ProvidersShape["setKey"] = (userId, connectionId, apiKey, expectedRowVersion) =>
        Effect.gen(function* () {
          const key = typedKey(apiKey)
          const connection = yield* fromStorage(reader.GetConnection({ userId, connectionId }))
          const credential = key === null ? null : typedCredential(connection.name, key)
          return yield* fromVersionedStorage(
            writer.SetConnectionKey({ userId, connectionId, expectedRowVersion, credential })
          )
        })

      const setHeaders: ProvidersShape["setHeaders"] = (userId, connectionId, headers, expectedRowVersion) =>
        fromVersionedStorage(
          writer.SetConnectionHeaders({
            userId,
            connectionId,
            expectedRowVersion,
            headers:
              headers === null || Object.keys(headers).length === 0
                ? null
                : {
                    enc: secrets.encrypt(JSON.stringify(headers), binding(connectionId, "headers")),
                    names: Object.keys(headers)
                  }
          })
        )

      const setProxy: ProvidersShape["setProxy"] = (userId, connectionId, mode, url) =>
        Effect.gen(function* () {
          if (mode !== "inherit" && network.forced()) {
            const resolved = yield* fromStorage(reader.ResolveConnection({ userId, connectionId }))
            if (resolved.ownerRole !== "admin") {
              return yield* providerError(
                "bad_request",
                "the admin requires every connection to use the instance proxy"
              )
            }
          }
          if (mode === "custom") {
            const problem = url === null ? "no proxy URL" : proxyUrlProblem(url)
            if (problem) return yield* providerError("bad_request", `proxy: ${problem}`)
          }
          return yield* fromStorage(
            writer.SetConnectionProxy({
              userId,
              connectionId,
              mode,
              urlEnc:
                mode === "custom" && url !== null ? secrets.encrypt(url, binding(connectionId, "proxy_url")) : null
            })
          )
        })

      const routeGuard = makeRouteGuardService({ reader, writer, now })

      const isUnoRouterPrepared = (prepared: Prepared) =>
        isUnoRouterTarget({ provider: prepared.provider, kind: prepared.kind.id, baseUrl: prepared.baseUrl })

      const isInferHubPrepared = (prepared: Prepared) =>
        isInferHubTarget({ provider: prepared.provider, kind: prepared.kind.id, baseUrl: prepared.baseUrl })

      const isNagaPrepared = (prepared: Prepared) =>
        isNagaTarget({ provider: prepared.provider, kind: prepared.kind.id, baseUrl: prepared.baseUrl })

      const unoRouterCtx = (
        userId: UserId,
        prepared: Prepared,
        fetchFn: typeof globalThis.fetch
      ): UnoRouterConnectionContext => ({
        userId,
        connectionId: prepared.connection.id,
        baseUrl: prepared.baseUrl,
        wire:
          prepared.api === "anthropic-messages"
            ? "anthropic"
            : prepared.api === "google-generative-ai"
              ? "google"
              : "chat",
        apiKey: prepared.apiKey,
        accessToken: prepared.accessToken,
        headers: prepared.headers,
        fetch: fetchFn,
        scrub: prepared.scrub
      })

      const setAccessToken: ProvidersShape["setAccessToken"] = (
        userId,
        connectionId,
        accessToken,
        expectedRowVersion,
        useApiKey = false
      ) =>
        Effect.gen(function* () {
          let resolved: string | null
          if (useApiKey) {
            const prepared = yield* prepare(userId, connectionId)
            resolved = typedKey(prepared.apiKey)
            if (resolved === null) {
              return yield* providerError("bad_request", "this connection has no API key configured")
            }
          } else {
            resolved = typedKey(accessToken)
          }
          const updated = yield* fromVersionedStorage(
            writer.SetConnectionAccessToken({
              userId,
              connectionId,
              expectedRowVersion,
              token:
                resolved === null
                  ? null
                  : {
                      enc: secrets.encrypt(resolved, binding(connectionId, "access_token")),
                      hint: resolved.length >= 12 ? resolved.slice(-4) : ""
                    }
            })
          )
          routeGuard.clearConnectionCaches(connectionId)
          return updated
        })

      const withRouterPrepared = <A, E>(
        userId: UserId,
        connectionId: ConnectionId,
        check: (prepared: Prepared) => boolean,
        label: string,
        fn: (prepared: Prepared, ctx: UnoRouterConnectionContext) => Effect.Effect<A, E>
      ) =>
        Effect.gen(function* () {
          const prepared = yield* prepare(userId, connectionId)
          if (!check(prepared))
            return yield* providerError("bad_request", `${prepared.connection.name} is not ${label} connection`)
          return yield* withGatedFetch(
            prepared,
            () => {},
            (fetchFn) => fn(prepared, unoRouterCtx(userId, prepared, fetchFn))
          )
        })

      const withRouterModel = <A, E>(
        userId: UserId,
        connectionId: ConnectionId,
        modelKey: string,
        check: (prepared: Prepared) => boolean,
        label: string,
        rejectImageOnly: boolean,
        fn: (args: {
          readonly prepared: Prepared
          readonly ctx: UnoRouterConnectionContext
          readonly model: Model | null
          readonly isReasoning: boolean | null
        }) => Effect.Effect<A, E>
      ) =>
        Effect.gen(function* () {
          const rawPrepared = yield* prepare(userId, connectionId)
          if (!check(rawPrepared))
            return yield* providerError("bad_request", `${rawPrepared.connection.name} is not ${label} connection`)
          const models = yield* fromStorage(reader.ListModels({ userId, connectionId, includeHidden: true }))
          const model = models.find((m) => m.key === modelKey) ?? null
          if (rejectImageOnly && model && isImageOnlyModel(model))
            return yield* providerError("unusable", `${modelKey} generates images only; chat route probes don't apply`)
          const prepared = prepareForModel(rawPrepared, model ?? { key: modelKey, upstream: {}, overrides: {} })
          const isReasoning = model ? (model.overrides.reasoning ?? model.upstream.reasoning ?? null) : null
          return yield* withGatedFetch(
            prepared,
            () => {},
            (fetchFn) => fn({ prepared, ctx: unoRouterCtx(userId, prepared, fetchFn), model, isReasoning })
          )
        })

      const getUnoRouterBalance: ProvidersShape["getUnoRouterBalance"] = (userId, connectionId, refresh = false) =>
        withRouterPrepared(userId, connectionId, isUnoRouterPrepared, "a UnoRouter", (_prepared, ctx) =>
          routeGuard.getBalance(ctx, refresh)
        )

      const getUnoRouterModelHealth: ProvidersShape["getUnoRouterModelHealth"] = (
        userId,
        connectionId,
        modelKey,
        refresh = false
      ) =>
        withRouterModel(
          userId,
          connectionId,
          modelKey,
          isUnoRouterPrepared,
          "a UnoRouter",
          false,
          ({ prepared, ctx, model }) =>
            routeGuard.getModelHealth({
              ctx,
              modelKey,
              model,
              connectionRouting: undefined,
              connectionRawRouting: prepared.settings.unorouter,
              refresh
            })
        )

      const getUnoRouterOverview: ProvidersShape["getUnoRouterOverview"] = (
        userId,
        connectionId,
        extraModels = [],
        refresh = false
      ) =>
        Effect.gen(function* () {
          const prepared = yield* prepare(userId, connectionId)
          if (!isUnoRouterPrepared(prepared))
            return yield* providerError("bad_request", `${prepared.connection.name} is not a UnoRouter connection`)
          const models = yield* fromStorage(reader.ListModels({ userId, connectionId, includeHidden: true }))
          return yield* withGatedFetch(
            prepared,
            () => {},
            (fetchFn) =>
              routeGuard.getOverview({
                ctx: unoRouterCtx(userId, prepared, fetchFn),
                models,
                connectionRawRouting: prepared.settings.unorouter,
                extraModels,
                refresh
              })
          )
        })

      const verifyUnoRouterGroup: ProvidersShape["verifyUnoRouterGroup"] = ({
        userId,
        connectionId,
        modelKey,
        group,
        mode
      }) =>
        withRouterModel(
          userId,
          connectionId,
          modelKey,
          isUnoRouterPrepared,
          "a UnoRouter",
          true,
          ({ ctx, isReasoning }) => routeGuard.verifyGroup({ ctx, modelKey, group, mode, isReasoning })
        )

      const resetRouteGuard: ProvidersShape["resetRouteGuard"] = (userId, connectionId, modelKey, routeId) =>
        Effect.gen(function* () {
          yield* fromStorage(reader.GetConnection({ userId, connectionId }))
          yield* routeGuard.resetModel(userId, connectionId, modelKey, routeId)
        })

      const observeRefusal: ProvidersShape["observeRefusal"] = (input) => routeGuard.observeRefusal(input)

      const observeDifferentialSuccess: ProvidersShape["observeDifferentialSuccess"] = (input) =>
        routeGuard.observeDifferentialSuccess(input)

      const unoRouterServingPrice: ProvidersShape["unoRouterServingPrice"] = (connectionId, modelKey) => {
        const cached = routeGuard.cachedServingInfo(connectionId, modelKey)
        if (!cached) return null
        return { group: cached.group, price: cached.info.price, discountPct: cached.info.discountPct }
      }

      const getInferHubBalance: ProvidersShape["getInferHubBalance"] = (userId, connectionId, refresh = false) =>
        withRouterPrepared(userId, connectionId, isInferHubPrepared, "an InferHub", (_prepared, ctx) =>
          routeGuard.getInferHubBalance(ctx, refresh)
        )

      const getInferHubModelHealth: ProvidersShape["getInferHubModelHealth"] = (
        userId,
        connectionId,
        modelKey,
        refresh = false
      ) =>
        withRouterModel(
          userId,
          connectionId,
          modelKey,
          isInferHubPrepared,
          "an InferHub",
          false,
          ({ prepared, ctx, model }) =>
            routeGuard.getInferHubModelHealth({
              ctx,
              modelKey,
              model,
              connectionRawRouting: prepared.settings.inferhub,
              refresh
            })
        )

      const verifyInferHubRoute: ProvidersShape["verifyInferHubRoute"] = ({
        userId,
        connectionId,
        modelKey,
        routeModelKey,
        mode
      }) =>
        withRouterModel(
          userId,
          connectionId,
          modelKey,
          isInferHubPrepared,
          "an InferHub",
          true,
          ({ ctx, isReasoning }) => routeGuard.verifyInferHubRoute({ ctx, modelKey, routeModelKey, mode, isReasoning })
        )

      const getNagaBalance: ProvidersShape["getNagaBalance"] = (userId, connectionId, refresh = false) =>
        withRouterPrepared(userId, connectionId, isNagaPrepared, "a NagaAI", (_prepared, ctx) =>
          routeGuard.getNagaBalance(ctx, refresh)
        )

      const getNagaModelHealth: ProvidersShape["getNagaModelHealth"] = (
        userId,
        connectionId,
        modelKey,
        refresh = false
      ) =>
        withRouterModel(userId, connectionId, modelKey, isNagaPrepared, "a NagaAI", false, ({ prepared, ctx, model }) =>
          routeGuard.getNagaModelHealth({
            ctx,
            modelKey,
            model,
            connectionRawRouting: prepared.settings.naga,
            refresh
          })
        )

      const verifyNagaModel: ProvidersShape["verifyNagaModel"] = ({ userId, connectionId, modelKey, mode }) =>
        withRouterModel(
          userId,
          connectionId,
          modelKey,
          isNagaPrepared,
          "a NagaAI",
          true,
          ({ prepared, ctx, model, isReasoning }) => {
            const mergedNaga = mergeNagaRouting(
              prepared.settings.naga,
              { ...model?.upstream.settings, ...model?.overrides.settings }.naga
            ).effective
            return routeGuard.verifyNagaModel({ ctx, modelKey, mode, isReasoning, routing: mergedNaga })
          }
        )

      const listModels = (prepared: Prepared, onRoute: (description: string) => void, gated = true) => {
        const run = (fetch: typeof globalThis.fetch) =>
          prepared.kind
            .listModels({
              baseUrl: prepared.baseUrl,
              apiKey: prepared.apiKey,
              headers: prepared.headers,
              fetch,
              scrub: prepared.scrub
            })
            .pipe(Effect.mapError((error) => scrubbed(prepared, fromList(error))))
        return gated ? withGatedFetch(prepared, onRoute, run) : run(fetchFor(prepared, onRoute))
      }

      /**
       * What the catalogs know of listed (or added) models (liveapi F1, F2): the kind's own
       * catalog (price, reasoning, vision, thinking levels), then the registered ones for a
       * window; then the compatibility shims.
       */
      const describeModels = (
        kind: ProviderKindEntry,
        provider: string,
        listed: ReadonlyArray<ListedModel>,
        baseUrl?: string | null
      ) =>
        Effect.gen(function* () {
          const fromKind = yield* withCatalog(kind, listed)
          const filled = yield* withCatalogs(registry.catalogs.list(), kind.id, fromKind)
          const shims = registry.shims.list()
          return filled.map((model, i) => {
            const key = listed[i]!.key
            const effectiveApi = resolveEffectiveWireApi({
              provider,
              kind: kind.id,
              api: kind.api,
              key,
              baseUrl,
              supportedEndpoints: model.upstream.supportedEndpoints
            })
            return withShims(shims, { provider, api: effectiveApi }, { key, upstream: model.upstream })
          })
        })

      const refreshModels: ProvidersShape["refreshModels"] = (userId, connectionId) =>
        Effect.gen(function* () {
          const prepared = yield* prepare(userId, connectionId)
          let route: string | null = null
          const listed = yield* listModels(prepared, (d) => (route = d))
          const models = yield* describeModels(prepared.kind, prepared.provider, listed, prepared.baseUrl)
          const result = yield* fromStorage(
            writer.SyncFetchedModels({ userId, connectionId, models, fetchedAt: Date.now() })
          )
          yield* refreshPriceFeeds(userId, prepared, true)
          return { ...result, route }
        })

      /**
       * The connection's own price list (PRICES §4), asked only when its user turned on
       * `priceEndpoint`, with the same credentials as its model list. A failure keeps the last
       * good prices; it never fails the refresh. `manual` is Refresh models: it asks whatever the
       * last answer was. The timer (`manual` false) asks only when the last answer is due again
       * and never a server that said it doesn't publish prices, until the connection changes.
       */
      const probes = new Map<ConnectionId, PriceProbeRecord>()
      const probeKey = (prepared: Prepared) =>
        createHash("sha256")
          .update(
            JSON.stringify([
              prepared.connection.rowVersion,
              prepared.baseUrl,
              prepared.apiKey,
              prepared.headers,
              prepared.connection.proxyMode
            ])
          )
          .digest("hex")
      const refreshPriceFeeds = (userId: UserId, prepared: Prepared, manual: boolean) =>
        Effect.gen(function* () {
          const connectionId = prepared.connection.id
          const rowVersion = prepared.connection.rowVersion
          if (prepared.settings.priceEndpoint !== true) {
            if ((probes.get(connectionId)?.rowVersion ?? rowVersion) <= rowVersion) probes.delete(connectionId)
            return
          }
          const key = probeKey(prepared)
          const before = probes.get(connectionId)
          const last = before?.key === key ? before : undefined
          if (!manual && last && (last.nextAt === null || now() < last.nextAt)) return
          const stored = yield* fromStorage(reader.ListModels({ userId, connectionId, includeHidden: true }))
          // A 304 says only that the answer is unchanged, so it is asked for only when that answer
          // already covered every stored model (a model added by Refresh models needs a full one).
          const covered = last?.covered
          const allCovered = stored.every((m) => m.upstream.priceFeed !== undefined || covered?.has(m.key) === true)
          const etag = allCovered
            ? (stored.find((m) => m.upstream.priceFeed?.etag !== undefined)?.upstream.priceFeed?.etag ?? null)
            : null
          const auth: Record<string, string> =
            prepared.apiKey === null
              ? {}
              : prepared.api === "anthropic-messages"
                ? { "x-api-key": prepared.apiKey, "anthropic-version": "2023-06-01" }
                : { authorization: `Bearer ${prepared.apiKey}` }
          const probe = yield* limiter
            .withSlot(
              connectionId,
              limitsOf(prepared),
              () =>
                Effect.tryPromise((signal) =>
                  fetchPriceList(
                    observePause(
                      connectionId,
                      "auxiliary",
                      fetchFor(prepared, () => {})
                    ),
                    prepared.baseUrl,
                    { ...auth, ...prepared.headers },
                    // A 304 only says the stored feeds are current, so ask conditionally only with feeds.
                    last?.state === "supported" || before === undefined ? etag : null,
                    signal
                  )
                ).pipe(
                  Effect.timeoutOrElse({ duration: endpointsTimeoutMs, orElse: () => Effect.succeed(null) }),
                  Effect.orElseSucceed(() => null)
                ),
              { kind: "auxiliary", maxPauseMs: policy.maxDelayMs }
            )
            .pipe(Effect.catchTag("ConnectionPausedError", () => Effect.succeed(null)))
          const at = now()
          const record = (
            state: PriceProbeRecord["state"],
            nextAt: number | null,
            detail: string | null,
            coveredNow: ReadonlySet<string> | undefined = covered
          ) => {
            const current = probes.get(connectionId)
            if (current === undefined || current.rowVersion <= rowVersion)
              probes.set(connectionId, {
                key,
                rowVersion,
                state,
                at,
                nextAt,
                detail,
                ...(coveredNow ? { covered: coveredNow } : {})
              })
          }
          if (probe === null || probe.state === "failed") {
            const detail = probe === null ? "No answer in time." : prepared.scrub(probe.detail)
            yield* Effect.logInfo(`price list of ${connectionId}: fetch failed`)
            record("failed", at + PRICE_RETRY_MS, detail)
            return
          }
          if (probe.state === "unsupported" || probe.state === "denied") {
            yield* Effect.logInfo(`price list of ${connectionId}: ${probe.state}`)
            // Unsupported: asked again only when the connection changes or models are refreshed.
            record(
              probe.state,
              probe.state === "unsupported" ? null : nextPriceFetch(at, null),
              prepared.scrub(probe.detail)
            )
            return
          }
          const fresh = probe.state === "supported" ? probe : null
          const maxAge = probe.state === "supported" || probe.state === "unchanged" ? probe.maxAgeMs : null
          const feeds =
            fresh === null
              ? // A 304 only moves `fetchedAt` (and the time it's good until, from `max-age`).
                stored.flatMap((m) => {
                  const feed = m.upstream.priceFeed
                  if (!feed) return []
                  const validUntil = maxAge === null ? feed.validUntil : at + maxAge
                  return [
                    {
                      key: m.key,
                      feed: {
                        ...feed,
                        fetchedAt: at,
                        ...(validUntil === undefined ? {} : { validUntil })
                      }
                    }
                  ]
                })
              : feedsFor(
                  stored.map((m) => m.key),
                  fresh,
                  at
                )
          const validUntil =
            fresh === null
              ? (feeds[0]?.feed?.validUntil ?? null)
              : (fresh.list.validUntil ?? (fresh.maxAgeMs === null ? null : at + fresh.maxAgeMs))
          const coveredNow = fresh === null ? covered : new Set(stored.map((m) => m.key))
          const stored_ = yield* fromStorage(
            writer.SetModelPriceFeeds({
              userId,
              connectionId,
              expectedRowVersion: rowVersion,
              feeds
            })
          ).pipe(Effect.catch((e) => Effect.as(Effect.logWarning("could not store a price list", e), null)))
          if (stored_?.stale) return
          // A failed store is asked about again at the failure interval, not an hour later.
          if (stored_) record("supported", nextPriceFetch(at, validUntil), null, coveredNow)
          else record("failed", at + PRICE_RETRY_MS, "Could not store the price list.", covered)
        })

      const priceFeedState: ProvidersShape["priceFeedState"] = (userId, connectionId) =>
        Effect.gen(function* () {
          const prepared = yield* prepare(userId, connectionId)
          if (prepared.settings.priceEndpoint !== true) return null
          const record = probes.get(connectionId)
          if (!record || record.key !== probeKey(prepared)) return null
          return { state: record.state, at: record.at, nextAt: record.nextAt, detail: record.detail }
        })

      const DAY_MS = 24 * 60 * 60 * 1000
      const priceTimerRound: ProvidersShape["priceTimerRound"] = Effect.gen(function* () {
        const due = yield* reader.ListPriceFeedConnections({ usedSince: now() - DAY_MS })
        for (const { userId, connectionId } of due) {
          yield* Effect.gen(function* () {
            const resolved = yield* reader.ResolveConnection({ userId, connectionId })
            const credential = resolved.credential
            const key =
              "prepare-failed:" +
              createHash("sha256")
                .update(
                  JSON.stringify([
                    resolved.connection.rowVersion,
                    credential?.id,
                    credential && Buffer.from(credential.keyEnc).toString("base64")
                  ])
                )
                .digest("hex")
            const record = probes.get(connectionId)
            if (record?.key === key && record.nextAt !== null && now() < record.nextAt) return
            const prepared = yield* prepareResolved(resolved, null).pipe(
              Effect.catch((error) => {
                // Retry the same unusable connection after the backoff, or immediately after an edit.
                const at = now()
                const rowVersion = resolved.connection.rowVersion
                if ((probes.get(connectionId)?.rowVersion ?? rowVersion) <= rowVersion)
                  probes.set(connectionId, {
                    key,
                    rowVersion,
                    state: "failed",
                    at,
                    nextAt: at + PRICE_RETRY_MS,
                    detail: "The connection could not be prepared."
                  })
                return Effect.as(Effect.logInfo(`price timer skipped ${connectionId}`, error), null)
              })
            )
            if (prepared !== null) yield* refreshPriceFeeds(userId, prepared, false)
          }).pipe(Effect.catch((error) => Effect.logInfo(`price timer skipped ${connectionId}`, error)))
        }
      }).pipe(Effect.catch((error) => Effect.logWarning("price timer", error)))
      const priceTimerMs = options.priceTimerMs ?? 60_000
      if (priceTimerMs > 0)
        yield* Effect.forkIn(
          Effect.forever(Effect.sleep(priceTimerMs).pipe(Effect.andThen(priceTimerRound))),
          yield* Effect.scope
        )

      const endpointsTimeoutMs = options.endpointsTimeoutMs ?? 10_000
      const ZDR_TTL_MS = 6 * 60 * 60 * 1000
      const OR_PROVIDERS_TTL_MS = 24 * 60 * 60 * 1000
      const OR_CATALOG_RETRY_MS = 10 * 60 * 1000
      const isOpenRouterPrepared = (prepared: Prepared) =>
        isOpenRouterTarget({ provider: prepared.provider, kind: prepared.kind.id, baseUrl: prepared.baseUrl })

      const zdrCache = new Map<string, { readonly fetchedAt: number; readonly index: OpenRouterZdrIndex | null }>()
      const zdrInFlight = new Map<string, Deferred.Deferred<OpenRouterZdrIndex | null>>()
      const getZdrIndex = (prepared: Prepared): Effect.Effect<OpenRouterZdrIndex | null> =>
        Effect.gen(function* () {
          const cacheKey = prepared.baseUrl.replace(/\/+$/, "")
          const cached = zdrCache.get(cacheKey)
          const t = now()
          if (cached && t - cached.fetchedAt < (cached.index ? ZDR_TTL_MS : OR_CATALOG_RETRY_MS)) return cached.index
          const existing = zdrInFlight.get(cacheKey)
          if (existing) return yield* Deferred.await(existing)
          const deferred = yield* Deferred.make<OpenRouterZdrIndex | null>()
          zdrInFlight.set(cacheKey, deferred)
          return yield* limiter
            .withSlot(
              prepared.connection.id,
              limitsOf(prepared),
              () =>
                fetchOpenRouterZdrEndpoints({
                  baseUrl: prepared.baseUrl,
                  apiKey: prepared.apiKey,
                  headers: prepared.headers,
                  fetch: observePause(
                    prepared.connection.id,
                    "auxiliary",
                    fetchFor(prepared, () => {})
                  ),
                  scrub: prepared.scrub
                }).pipe(
                  Effect.timeoutOrElse({
                    duration: endpointsTimeoutMs,
                    orElse: () => Effect.succeed<OpenRouterZdrIndex | null>(null)
                  })
                ),
              { kind: "auxiliary", maxPauseMs: policy.maxDelayMs }
            )
            .pipe(
              Effect.catch(() => Effect.succeed<OpenRouterZdrIndex | null>(null)),
              Effect.onExit((exit) =>
                Effect.gen(function* () {
                  zdrInFlight.delete(cacheKey)
                  if (Exit.isSuccess(exit)) {
                    zdrCache.set(cacheKey, { fetchedAt: now(), index: exit.value })
                    yield* Deferred.succeed(deferred, exit.value)
                  } else {
                    yield* Deferred.succeed(deferred, null)
                  }
                })
              )
            )
        })

      const orProvidersCache = new Map<
        string,
        { readonly fetchedAt: number; readonly list: ReadonlyArray<OpenRouterProviderCatalogEntry> }
      >()
      const orProvidersInFlight = new Map<
        string,
        Deferred.Deferred<ReadonlyArray<OpenRouterProviderCatalogEntry>, ProviderError>
      >()

      const listOpenRouterProviders: ProvidersShape["listOpenRouterProviders"] = (userId, connectionId) =>
        Effect.gen(function* () {
          const prepared = yield* prepare(userId, connectionId)
          if (!isOpenRouterPrepared(prepared)) return []
          const cacheKey = prepared.baseUrl.replace(/\/+$/, "")
          const cached = orProvidersCache.get(cacheKey)
          if (cached && now() - cached.fetchedAt < OR_PROVIDERS_TTL_MS) return cached.list
          const existing = orProvidersInFlight.get(cacheKey)
          if (existing) return yield* Deferred.await(existing)
          const deferred = yield* Deferred.make<ReadonlyArray<OpenRouterProviderCatalogEntry>, ProviderError>()
          orProvidersInFlight.set(cacheKey, deferred)
          return yield* limiter
            .withSlot(
              prepared.connection.id,
              limitsOf(prepared),
              () =>
                fetchOpenRouterProviders({
                  baseUrl: prepared.baseUrl,
                  apiKey: prepared.apiKey,
                  headers: prepared.headers,
                  fetch: observePause(
                    prepared.connection.id,
                    "auxiliary",
                    fetchFor(prepared, () => {})
                  ),
                  scrub: prepared.scrub
                }).pipe(
                  Effect.timeoutOrElse({
                    duration: endpointsTimeoutMs,
                    orElse: () =>
                      Effect.fail(
                        new ModelListError({
                          reason: "network",
                          status: null,
                          message: `no answer in ${endpointsTimeoutMs / 1000} s`
                        })
                      )
                  })
                ),
              { kind: "auxiliary", maxPauseMs: policy.maxDelayMs }
            )
            .pipe(
              Effect.mapError((error) =>
                error._tag === "ConnectionPausedError"
                  ? providerError("rate_limited", error.message, { status: 429 })
                  : providerError(
                      error.reason === "auth" ? "auth" : error.reason === "network" ? "network" : "unknown",
                      prepared.scrub(error.message),
                      { status: error.status }
                    )
              ),
              Effect.onExit((exit) =>
                Effect.gen(function* () {
                  orProvidersInFlight.delete(cacheKey)
                  if (Exit.isSuccess(exit)) {
                    orProvidersCache.set(cacheKey, { fetchedAt: now(), list: exit.value })
                    yield* Deferred.succeed(deferred, exit.value)
                  } else {
                    yield* Deferred.fail(
                      deferred,
                      Option.getOrElse(Cause.findErrorOption(exit.cause), () =>
                        providerError("aborted", "request interrupted")
                      )
                    )
                  }
                })
              )
            )
        })

      const refreshEndpoints: ProvidersShape["refreshEndpoints"] = (userId, modelId) =>
        Effect.gen(function* () {
          const model = yield* fromStorage(reader.GetModel({ userId, modelId }))
          const prepared = yield* prepare(userId, model.connectionId)
          if (!isOpenRouterPrepared(prepared)) return model
          const stored = (endpoints: ModelEndpoints) =>
            fromStorage(writer.SetModelEndpoints({ userId, modelId, endpoints }))
          if (endpointsPath(model.key) === null) {
            return yield* stored({
              fetchedAt: now(),
              error: "not_found: no endpoint list for this id",
              list: model.upstream.endpoints?.list ?? []
            })
          }
          return yield* limiter
            .withSlot(
              prepared.connection.id,
              limitsOf(prepared),
              () =>
                fetchEndpoints(
                  {
                    baseUrl: prepared.baseUrl,
                    apiKey: prepared.apiKey,
                    headers: prepared.headers,
                    fetch: observePause(
                      prepared.connection.id,
                      "auxiliary",
                      fetchFor(prepared, () => {})
                    ),
                    scrub: prepared.scrub
                  },
                  model.key
                ).pipe(
                  // A hung fetch is a failure like any other: stored, so it's retried later, not on every reply.
                  Effect.timeoutOrElse({
                    duration: endpointsTimeoutMs,
                    orElse: () =>
                      Effect.fail(
                        new ModelListError({
                          reason: "network",
                          status: null,
                          message: `no answer in ${endpointsTimeoutMs / 1000} s`
                        })
                      )
                  })
                ),
              { kind: "auxiliary", maxPauseMs: policy.maxDelayMs }
            )
            .pipe(
              Effect.catchTag("ConnectionPausedError", (error) =>
                Effect.fail(
                  new ModelListError({
                    reason: "http",
                    status: 429,
                    message: error.message
                  })
                )
              ),
              Effect.flatMap((list) =>
                getZdrIndex(prepared).pipe(
                  Effect.flatMap((zdr) =>
                    stored({
                      fetchedAt: now(),
                      list: zdr ? applyZdrToEndpoints(model.key, list, zdr) : list
                    })
                  )
                )
              ),
              Effect.catchTag("ModelListError", (error) =>
                stored({
                  fetchedAt: now(),
                  error: prepared.scrub(`${error.reason}: ${error.message}`).slice(0, 200),
                  // A list fetched before still prices the route better than the model's headline price.
                  list: model.upstream.endpoints?.list ?? []
                })
              )
            )
        })

      /** Models whose endpoint list is being fetched, so concurrent replies (a backfill) ask once. */
      const endpointsInFlight = new Set<ModelId>()
      const ensureEndpoints: ProvidersShape["ensureEndpoints"] = (userId, model) =>
        // Checked and marked in one step, so two replies starting together ask once.
        Effect.gen(function* () {
          if (!endpointsStale(model.upstream.endpoints, now()) || endpointsInFlight.has(model.id)) return model
          const connection = yield* reader
            .GetConnection({ userId, connectionId: model.connectionId })
            .pipe(Effect.catch(() => Effect.succeed(null)))
          if (!connection || !isOpenRouterTarget(connection)) return model
          const merged = mergeOpenRouterRouting(
            connection.providerSettings.routing,
            { ...model.upstream.settings, ...model.overrides.settings }.routing
          )
          if (pinnedRoute(merged.wire) === null || endpointsInFlight.has(model.id)) return model
          endpointsInFlight.add(model.id)
          return yield* refreshEndpoints(userId, model.id).pipe(
            Effect.catch(() => Effect.succeed(model)),
            Effect.ensuring(Effect.sync(() => endpointsInFlight.delete(model.id)))
          )
        })

      const catalogUpstream: ProvidersShape["catalogUpstream"] = (userId, connectionId, key) =>
        reader.GetConnection({ userId, connectionId }).pipe(
          Effect.flatMap((connection) => {
            const kind = registry.kinds.get(connection.kind)
            const provider = providerOf(connection)?.id ?? connection.provider
            return kind
              ? describeModels(kind, provider, [{ key, upstream: {} }], connection.baseUrl)
              : Effect.succeed<ReadonlyArray<ListedModel>>([{ key, upstream: {} }])
          }),
          Effect.map(([model]) => model!.upstream),
          Effect.catch(() => Effect.succeed<ModelUpstream>({}))
        )

      // --- Streaming ----------------------------------------------------------------

      const stagger = makeCacheStagger()

      type AttemptOutcome =
        | {
            readonly ok: true
            readonly event: Extract<ProviderEvent, { type: "done" }>
            readonly upstreamRequestId: string | null
            readonly textEstimate: { readonly tokens: number; readonly exact: boolean } | null
            readonly prefixWasWarm: boolean
          }
        | {
            readonly ok: false
            readonly error: ProviderError
            /** Whether the request still sent signed thinking, and whether it left some out (thinkingBinding.ts). */
            readonly signed?: { readonly sent: boolean; readonly dropped: boolean }
            readonly consent?: ConsentRequiredInfo | null
            /** Whether this attempt attached Anthropic's streamed thinking-token-count beta header. */
            readonly sentThinkingTokenCountBeta?: boolean
          }

      const emptyUsage = () => ({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
      })

      const attempt = (
        prepared: Prepared,
        model: Model,
        piModel: PiModel<Api>,
        knownContext: number | undefined,
        incoming: StreamRequest,
        offer: (event: ProviderEvent) => void,
        number: number,
        pricing: import("./userCosts.ts").UserPricing,
        /** The model with the newest endpoint list that has arrived (fetched alongside the reply). */
        latest: { current: Model },
        touchRateLimit: () => void,
        retryError?: ProviderError,
        /** Signed thinking: checked against what it was written after, all left out, or all sent. */
        bindingMode: "check" | "strip" | "keep" = "check",
        /** Discount-router per-attempt route pin & exact group price (e.g. UnoRouter X-Group). */
        unoRouter?: { readonly group: string | null; readonly price: Price | null },
        /** Effective InferHub routing headers for this request, if an InferHub connection. */
        inferHub?: {
          readonly routing: EffectiveInferHubRouting
          readonly sessionId: string | null
          readonly excludePrefixes: ReadonlyArray<string>
        },
        /** Effective NagaAI routing preferences for this request, if a NagaAI connection. */
        naga?: { readonly routing: EffectiveNagaRouting },
        /** Retry fallback when an endpoint rejects `thinking-token-count-2026-05-13`. */
        dropThinkingTokenCountBeta = false
      ) => {
        // A plain chat's earlier replies sending their reasoning back are this model's turns
        // (thinkingBinding.ts HISTORY_REPLAY); the binding below decides whether they may go.
        const history = carriesHistoryReplay(incoming.context.messages)
        const resolvedModel = resolveModel(
          model.key,
          model.upstream,
          model.overrides,
          prepared.connection.compat,
          prepared.settings,
          { kind: prepared.kind.id, api: prepared.api, provider: prepared.provider, baseUrl: prepared.baseUrl }
        )
        // What this provider checks of signed blocks sent back (thinkingBinding.ts `replayTerms`):
        // honors model thinkingBinding overrides/learned/catalog for BOTH plain chats AND tool runs (B5, B9).
        const terms = replayTerms({
          api: prepared.api,
          kind: prepared.kind.id,
          key: model.key,
          ...(model.upstream.catalog ? { catalogKey: model.upstream.catalog.match } : {}),
          thinkingBinding: resolvedModel.thinkingBinding.value
        })
        const replay = history ? terms : undefined
        const request: StreamRequest = history
          ? {
              ...incoming,
              context: { ...incoming.context, messages: stampHistoryReplay(incoming.context.messages, piModel) }
            }
          : incoming
        const connectionStamp = createHash("sha256")
          .update(
            JSON.stringify([
              prepared.kind.id,
              prepared.provider,
              prepared.api,
              prepared.baseUrl,
              prepared.apiKey,
              prepared.headers,
              prepared.settings,
              model.overrides.settings?.routing ?? null,
              model.overrides.settings?.unorouter ?? null,
              model.overrides.settings?.inferhub ?? null,
              model.overrides.settings?.naga ?? null,
              incoming.options?.excludeRoutes ?? null,
              unoRouter?.group ?? null,
              inferHub?.routing ?? null,
              naga?.routing ?? null
            ])
          )
          .digest("hex")
        const requestId = uuidv7() as LlmRequestId
        const attribution = request.attribution
        const toolArguments = captureToolArguments()
        const state = {
          opened: false,
          held: false,
          cachePolicy: null as {
            readonly ttlS: number | null
            readonly fixed: boolean
            readonly source: string | null
          } | null,
          pendingIdentity: undefined as ReturnType<typeof cacheIdentity> | undefined,
          cacheIdentity: null as { readonly prefixes: ReadonlyArray<string>; readonly expiresAt: number | null } | null,
          capture: emptyCapture() as Capture,
          status: null as number | null,
          retryAfterMs: null as number | null,
          firstTokenAt: null as number | null,
          /** When the first streamed reasoning, and the first reply text or tool call, came. */
          firstReasoningAt: null as number | null,
          firstReplyAt: null as number | null,
          partial: null as AssistantMessage | null,
          refused: null as string | null,
          /** The idle limit in seconds when the provider sent nothing that long (spec/AGENTIC.md §12.5). */
          silentFor: null as number | null,
          gate: undefined as ReturnType<typeof stagger.join> | undefined,
          release: undefined as "first-chunk" | "complete" | "timeout" | "leader-ended" | undefined,
          /** Sent earlier replies' thinking blocks the provider reports it dropped. */
          providerDropped: 0,
          /** Echoed OpenAI Responses effective `reasoning.context` (`all_turns` vs `current_turn`). */
          effectiveReasoningContext: undefined as "all_turns" | "current_turn" | undefined,
          /** The images the final payload sent, for image token calibration. */
          textPayload: null as ReturnType<typeof payloadText> | null,
          sentImages: null as ReturnType<typeof payloadImages> | null,
          /** The wire's signed-thinking binding, and the payload as it went out (thinkingBinding.ts). */
          binding: undefined as ThinkingBinding | undefined,
          sent: null as Record<string, unknown> | null,
          compactionPrefixes: undefined as ReadonlyMap<string, string> | undefined,
          signed: { sent: false, dropped: false },
          /** The network route the request took, once one was chosen. */
          route: null as RequestRoute | null,
          /** An Auto run's token limit set the reply's output limit (lower than any it had). */
          budgetCut: false,
          /** An agent run's room set the reply's output limit, below its Reply length (`replyRoom`). */
          roomCut: false,
          /** UnoRouter 403 consent_required details captured on this attempt, if any. */
          consent: null as ConsentRequiredInfo | null,
          /** UnoRouter inline SSE error payload captured during streaming, if any. */
          unoRouterSseError: null as {
            readonly message: string
            readonly reason:
              "refused" | "auth" | "unusable" | "rate_limited" | "context_overflow" | "bad_request" | "overloaded"
          } | null,
          /** Structured InferHub HTTP or SSE error details captured on this attempt. */
          inferHubError: null as InferHubClassifiedError | null,
          /** Hosted tools NagaAI reported it dropped (`x-naga-dropped-tools`). */
          nagaDroppedTools: [] as ReadonlyArray<string>,
          /** Whether this request's cache prefix was already known warm before sending. */
          prefixWasWarm: false,
          /** Cumulative streamed `thinking_delta.estimated_tokens` seen on this attempt. */
          estimatedThinkingTokens: 0,
          /** Whether this attempt sent `thinking-token-count-2026-05-13`. */
          sentThinkingTokenCountBeta: false,
          /** Last computed local text token estimate (for RouteGuard passive billing checks). */
          textEstimateForGuard: null as { readonly tokens: number; readonly exact: boolean } | null,
          /** Collector for provider-native inline threshold compaction blocks returned mid-turn. */
          inlineCompactionCollector: createInlineCompactionCollector(prepared.api),
          /** Compaction scope key computed for this request's resolved model/wire/route. */
          streamScopeKey: null as string | null
        }
        if (unoRouter?.group) state.capture.upstream = unoRouter.group
        if (inferHub) {
          const ihPrefix = inferHubUpstreamPrefix(model.key)
          if (ihPrefix) state.capture.upstream = ihPrefix
        }
        /** What the request produced so far, for a close after an interruption or a defect. */
        const partialMessage = (stopReason: "aborted" | "error", errorMessage?: string): AssistantMessage => ({
          ...(state.partial ?? {
            role: "assistant",
            content: [],
            api: prepared.api,
            provider: piModel.provider,
            model: model.key,
            usage: emptyUsage(),
            timestamp: Date.now()
          }),
          stopReason,
          ...(errorMessage !== undefined ? { errorMessage } : {})
        })

        const metadata = (value: string | null) => (value === null ? null : prepared.scrub(value).slice(0, 256))

        /**
         * A turn with signed thinking records what it answered, so a later request sends it
         * back only while nothing before it changed (thinkingBinding.ts). Computed only then.
         */
        const recordThinking = (message: AssistantMessage): RecordedAssistant =>
          state.binding && state.sent && signsReasoning(state.binding, message)
            ? {
                ...message,
                thinkingRecord: thinkingRecord(
                  state.binding,
                  state.sent,
                  {
                    connectionId: prepared.connection.id,
                    modelId: model.id,
                    connectionStamp
                  },
                  state.binding.reply?.(message, piModel),
                  state.compactionPrefixes
                )
              }
            : message

        const writeClose = (message: AssistantMessage, error: ProviderError | null, context: PiContext["messages"]) =>
          Effect.gen(function* () {
            const final = finalCounts(message, state.capture, context, request.options?.replyTool)
            const { source } = final
            if (!state.opened) return { counts: final.counts, cost: null }
            const tokenFormats = Option.getOrNull(formats)
            const baseline = state.textPayload
            const localCounter = registry.textCounters
              .list()
              .toReversed()
              .find(
                (counter) =>
                  !counter.remote &&
                  counter.appliesTo({
                    kind: prepared.kind.id,
                    api: prepared.api,
                    model: model.key,
                    baseUrl: prepared.baseUrl
                  })
              )
            const textEstimate =
              baseline && tokenFormats
                ? yield* Effect.gen(function* () {
                    const encode: TextCountRequest["encode"] = (encoding, texts) =>
                      tokenFormats
                        .countTokens(encoding, texts)
                        .pipe(Effect.mapError(() => new TokenCountError({ message: "The local tokenizer failed." })))
                    const counts = yield* localCounter
                      ? localCounter.count({
                          model: model.key,
                          texts: baseline.texts,
                          encode,
                          baseUrl: prepared.baseUrl,
                          apiKey: null,
                          headers: {},
                          fetch: (() => {
                            throw new Error("Calibration cannot contact providers")
                          }) as typeof globalThis.fetch,
                          scrub: (s) => s
                        })
                      : encode("o200k_base", baseline.texts)
                    return {
                      tokens: counts.reduce((n, c) => n + c, baseline.framing),
                      tokenizer: localCounter?.id ?? "approximate"
                    }
                  }).pipe(Effect.orElseSucceed(() => undefined))
                : undefined
            // The reasoning count: the provider's, or counted here from the thinking that came
            // (with the model's tokenizer where one is registered), marked as an estimate.
            const plan = reasoningPlan(message, state.capture, source, request.options?.replyTool)
            const countText = (text: string): Effect.Effect<number> => {
              if (text.length === 0) return Effect.succeed(0)
              if (!tokenFormats) return Effect.succeed(estimateTextTokens(text))
              const encode: TextCountRequest["encode"] = (encoding, texts) =>
                tokenFormats
                  .countTokens(encoding, texts)
                  .pipe(Effect.mapError(() => new TokenCountError({ message: "The local tokenizer failed." })))
              const tokens: Effect.Effect<ReadonlyArray<number>, unknown> = localCounter
                ? localCounter.count({
                    model: model.key,
                    texts: [text],
                    encode,
                    baseUrl: prepared.baseUrl,
                    apiKey: null,
                    headers: {},
                    fetch: (() => {
                      throw new Error("Reasoning counts cannot contact providers")
                    }) as typeof globalThis.fetch,
                    scrub: (s) => s
                  })
                : encode("o200k_base", [text])
              return tokens.pipe(
                Effect.map((counted) => counted.reduce((n, c) => n + c, 0)),
                Effect.orElseSucceed(() => estimateTextTokens(text))
              )
            }
            const counted =
              plan === null || plan.kind === "reported" || plan.kind === "none"
                ? null
                : yield* countText(plan.kind === "thinking" ? plan.text : plan.reply)
            const resolvedThought = resolveReasoning(plan, final.counts.output, counted)
            const finished =
              message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse"
            let thought = resolvedThought
            let counts = { ...final.counts, reasoning: thought.reasoning }
            let usageSource = source
            if (!finished && plan?.kind !== "reported" && state.estimatedThinkingTokens > 0) {
              const reasoning = Math.max(resolvedThought.reasoning ?? 0, state.estimatedThinkingTokens)
              thought = { reasoning, estimated: true }
              const raisedOutput = Math.max(counts.output ?? 0, reasoning)
              if (raisedOutput > (counts.output ?? 0)) usageSource = "estimated"
              counts = { ...counts, output: raisedOutput, reasoning }
            } else if (finished && resolvedThought.reasoning === null && state.estimatedThinkingTokens > 0) {
              const reasoning =
                final.counts.output !== null && final.counts.output > 0 && source === "reported"
                  ? Math.min(state.estimatedThinkingTokens, final.counts.output)
                  : state.estimatedThinkingTokens
              thought = { reasoning, estimated: true }
              counts = { ...counts, reasoning }
            }
            // A request with images calibrates its model's image cost (ARCHITECTURE §6).
            const sample =
              error === null && source === "reported" && state.sentImages
                ? imageSample(state.sentImages, totalInputTokens(counts), state.capture.rawUsage)
                : null
            if (sample)
              yield* writer
                .RecordImageTokenSample({
                  autoToken: yield* AutoRequestGuard,
                  userId: request.userId,
                  connectionId: prepared.connection.id,
                  modelKey: model.key,
                  ...sample
                })
                .pipe(Effect.catch((e) => Effect.logWarning("could not record an image token sample", e)))
            if (textEstimate) {
              state.textEstimateForGuard = {
                tokens: textEstimate.tokens,
                exact: textEstimate.tokenizer !== "approximate"
              }
            }
            // A pinned route is priced by its own endpoint list: the one fetched alongside the reply
            // if it has arrived, else the stored one. The close never waits for the fetch.
            const baseSources = sourcesOf(prepared, latest.current)
            const sources =
              unoRouter?.price != null
                ? { ...baseSources, list: { price: unoRouter.price, fetchedAt: now(), endpoints: true } }
                : baseSources
            const cost = costOf(
              registry.costs.list(),
              { kind: prepared.kind.id, api: prepared.api, model: model.key },
              { counts, pricing, capture: state.capture, price: firstPrice(sources), sources }
            )
            yield* writer
              .CloseLlmRequest({
                userId: request.userId,
                request: {
                  id: requestId,
                  status: error === null ? "complete" : error.reason === "aborted" ? "aborted" : "failed",
                  endedAt: Date.now(),
                  // Fixed caches keep their write's expiry; a read cannot start a new lifetime.
                  cacheIdentity:
                    state.cachePolicy?.fixed && !(counts.cacheRead === 0 || (counts.cacheWrite ?? 0) > 0)
                      ? null
                      : state.cacheIdentity,
                  firstTokenAt: state.firstTokenAt,
                  firstReasoningAt: state.firstReasoningAt,
                  firstReplyAt: state.firstReplyAt,
                  reasoningEstimated: thought.estimated,
                  responseModel: metadata(
                    message.responseModel ?? (message.model !== model.key ? message.model : null)
                  ),
                  upstream: metadata(state.capture.upstream),
                  finishReason: metadata(message.rawStopReason ?? null),
                  nativeFinishReason: metadata(state.capture.nativeFinishReason),
                  cacheStagger:
                    state.gate?.leader && state.release
                      ? {
                          leaderRequestId: state.gate.leader,
                          release: state.release,
                          hit: counts.cacheRead === null ? null : counts.cacheRead > 0
                        }
                      : null,
                  counts,
                  ...(textEstimate ? { textEstimate } : {}),
                  usageSource,
                  rawUsage: state.capture.rawUsage,
                  ...(request.attribution.purpose === "summarize" || request.attribution.purpose === "condense"
                    ? {
                        summaryResponse: summaryResponse(message, prepared.scrub)
                      }
                    : {}),
                  reportedCost: state.capture.reportedCost,
                  cost,
                  route: state.route,
                  error: error === null ? null : { reason: error.reason, message: error.message, status: error.status }
                }
              })
              .pipe(Effect.catch((e) => Effect.logError(`could not close ledger row ${requestId}`, e)))
            const raw = state.capture.rawUsage
            const outputReported =
              source === "reported" &&
              raw !== null &&
              [
                raw["completion_tokens"],
                raw["output_tokens"],
                raw["candidatesTokenCount"],
                raw["outputTokenCount"]
              ].some((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
            return { counts, cost, outputReported }
          })

        // Admission uses the final transformed wire payload, immediately before dispatch.
        // UTF-8 bytes plus framing bound text tokens conservatively, without assuming cache hits.
        const open = (payload: Readonly<Record<string, unknown>>) =>
          Effect.gen(function* () {
            const hasImages = hasImageBlocks(payload)
            state.textPayload = hasImages ? null : payloadText(payload)
            // Generations open their row before the payload exists; the final payload still says what was sent.
            if (hasImages) state.sentImages = payloadImages(payload)
            if (state.opened) return
            // Unknown image tokenization reserves the largest safe ledger value. Saturate
            // after adding framing/output too: MAX_SAFE_INTEGER + bytes is not a safe Int.
            const inputTokens = Math.min(
              Number.MAX_SAFE_INTEGER,
              Buffer.byteLength(JSON.stringify(payload), "utf8") +
                256 +
                (hasImages ? (knownContext ?? Number.MAX_SAFE_INTEGER) : 0)
            )
            const configurations = ["generationConfig", "config", "inferenceConfig", "inference_config"]
              .map((key) => payload[key])
              .filter(isPlain)
            const limits = [
              payload["max_tokens"],
              payload["max_completion_tokens"],
              payload["max_output_tokens"],
              payload["maxTokens"],
              payload["max_tokens_to_sample"],
              ...configurations.flatMap((c) => [c["maxOutputTokens"], c["maxTokens"], c["max_tokens"]])
            ].filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0)
            const outputTokens = Math.max(
              ...(limits.length ? limits : [request.options?.maxTokens ?? piModel.maxTokens])
            )
            const target = { kind: prepared.kind.id, api: prepared.api, model: model.key }
            const baseSources = sourcesOf(prepared, model)
            const sources =
              unoRouter?.price != null
                ? { ...baseSources, list: { price: unoRouter.price, fetchedAt: now(), endpoints: true } }
                : baseSources
            const bounding = admissionBound(
              registry.costs.list(),
              target,
              { pricing, price: firstPrice(sources), sources },
              { inputTokens, outputTokens }
            )
            const bound = bounding?.(inputTokens, outputTokens) ?? null
            const allowed = yield* fromStorage(
              writer.OpenLlmRequest({
                userId: request.userId,
                request: {
                  id: requestId,
                  connectionId: prepared.connection.id,
                  modelId: model.id,
                  chatId: attribution.chatId ?? null,
                  rolloutId: attribution.rolloutId ?? null,
                  versionId: attribution.versionId ?? null,
                  purpose: attribution.purpose,
                  ...(attribution.summaryStageToken ? { summaryStageToken: attribution.summaryStageToken } : {}),
                  api: prepared.api,
                  provider: piModel.provider,
                  modelKey: model.key,
                  startedAt: Date.now(),
                  reservation: {
                    tokens: Math.min(Number.MAX_SAFE_INTEGER, inputTokens + outputTokens),
                    cost: bound?.amount ?? null,
                    currency: bound?.currency ?? null,
                    rates: boundRates(bounding)
                  }
                }
              })
            )
            if (!allowed) {
              state.held = true
              return yield* providerError("budget_held", "The backfill is held at its approved limit.")
            }
            state.opened = true
            offer({ type: "attempt", attempt: number, requestId })
          })

        const use = Effect.gen(function* () {
          const auto =
            attribution.purpose === "generation" || attribution.purpose === "decision" ? yield* AutoRequestGuard : null
          const transcript = yield* Effect.try({
            try: () =>
              normalizeContext(
                limitImages(
                  request.context,
                  resolveModel(
                    model.key,
                    model.upstream,
                    model.overrides,
                    prepared.connection.compat,
                    prepared.settings,
                    { ...prepared.connection, provider: prepared.provider }
                  ).maxImages.value
                )
              ),
            catch: (error) => providerError("bad_request", `the request context is invalid: ${String(error)}`)
          })
          const onRoute = (description: string, route: Route) => {
            // The ledger keeps the route (the proxy by scheme, host and port only).
            state.route = requestRoute(route)
            offer({ type: "route", description })
          }
          if (!prepared.kind.acceptsFetch) {
            const route = yield* prepared.transport.route(new URL(prepared.baseUrl))
            onRoute(describeRoute(route, new URL(prepared.baseUrl)), route)
          }
          // pi-ai reports onResponse only for successful responses (the SDKs throw first on
          // errors), so the status and Retry-After are read here, on every response.
          const send = fetchFor(prepared, onRoute)
          // Keep transport refusals that an SDK would otherwise report as a generic connection error.
          const baseRouted: typeof fetch = (input, init) =>
            send(input, init).catch((error: unknown) => {
              if (error instanceof RedirectRefused || error instanceof AddressRefused) state.refused = error.message
              throw error
            })
          const routed: typeof fetch = unoRouter
            ? wrapUnoRouterFetch(baseRouted, {
                group: unoRouter.group,
                modelKey: model.key,
                onRequestId: (id) => {
                  state.capture.upstreamRequestId = id
                },
                onConsentRequired: (consent) => {
                  state.consent = consent
                }
              })
            : inferHub
              ? wrapInferHubFetch(baseRouted, {
                  routing: inferHub.routing,
                  sessionId: inferHub.sessionId,
                  extraExcludePrefixes: inferHub.excludePrefixes,
                  onUpstream: (upstream) => {
                    state.capture.upstream ??= upstream
                  },
                  onError: (err) => {
                    state.inferHubError = err
                  }
                })
              : naga
                ? wrapNagaFetch(baseRouted, {
                    routing: naga.routing,
                    onRequestId: (id) => {
                      state.capture.upstreamRequestId = id
                    },
                    onDroppedTools: (tools) => {
                      state.nagaDroppedTools = tools
                    }
                  })
                : baseRouted

          const message = yield* Effect.tryPromise({
            try: async (signal) => {
              let recordSent: (() => Promise<void>) | undefined
              // The sent context's write, under way beside the request (awaited before it ends).
              let recording: Promise<void> | undefined
              // A request with no byte from the provider for the connection's idle limit fails
              // as "no response" (spec/AGENTIC.md §12.5). The clock runs from when the request
              // is sent, not while it waits its turn for the cache; any byte counts, keep-alive
              // comments included.
              const idleS = prepared.settings.idleTimeoutS ?? DEFAULT_IDLE_TIMEOUT_S
              const idle = new AbortController()
              let heardAt: number | null = null
              const heard = () => {
                if (heardAt !== null) heardAt = Date.now()
              }
              const validateSend = async () => {
                if (!request.validateSend) return
                const refusal = await runProviderEffect(request.validateSend, { signal })
                if (refusal !== null) {
                  state.refused = refusal
                  throw new Error(refusal)
                }
              }
              const observed: typeof fetch = async (input, init) => {
                if (state.pendingIdentity) {
                  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
                  const identity = routeCacheIdentity(state.pendingIdentity, headers)
                  state.pendingIdentity = undefined
                  const ttl = state.cachePolicy?.ttlS
                  state.cacheIdentity = {
                    prefixes: identity.prefixes,
                    expiresAt: ttl == null ? null : Date.now() + ttl * 1000
                  }
                  const key = identity.requested
                  if (key) {
                    const warm =
                      ttl != null &&
                      (await runProviderEffect(
                        fromStorage(
                          reader.CachePrefixWarm({
                            userId: request.userId,
                            connectionId: prepared.connection.id,
                            modelId: model.id,
                            now: Date.now(),
                            prefix: key
                          })
                        ),
                        { signal }
                      ))
                    state.prefixWasWarm = warm
                    if (!warm) {
                      state.gate = stagger.join(key, requestId, prepared.kind.cacheRelease ?? defaultCacheRelease)
                      if (state.gate.leader) {
                        if (state.gate.waiting) offer({ type: "waiting-cache", waiting: true })
                        try {
                          state.release = await state.gate.wait(signal)
                        } finally {
                          offer({ type: "waiting-cache", waiting: false })
                        }
                      }
                    }
                  }
                }
                // All live reads and cache waits are over. A later tool round has the same
                // authorization; a changed run cannot send new bytes.
                const configuration = await runProviderEffect(authorizeAuto(request.userId, auto), { signal }).catch(
                  (error: unknown) => {
                    state.refused = "Not sent: auto replies ended because the chat, settings or server changed."
                    throw error
                  }
                )
                await validateSend()
                // Queued before any HTTP is sent, so it commits ahead of the rollout's later
                // writes, but not awaited: the request needn't wait on the writer.
                recording = recordSent?.()
                recordSent = undefined
                heardAt = Date.now()
                // SDK-created affinity headers are now available, before any HTTP is sent.
                if (configuration !== null && configuration !== autoConfigurationStamp()) {
                  state.refused = autoChanged().message
                  throw new Error(state.refused)
                }
                touchRateLimit()
                const response = await routed(input, init)
                captureUsageHeaders(response.headers, state.capture)
                state.status = response.status
                state.retryAfterMs = parseRetryAfter(response.headers.get("retry-after") ?? undefined)
                heard()
                if (!response.body) return response
                const body = response.body.pipeThrough(
                  new TransformStream<Uint8Array, Uint8Array>({
                    transform: (chunk, controller) => {
                      heard()
                      controller.enqueue(chunk)
                    }
                  })
                )
                return new Response(body, {
                  status: response.status,
                  statusText: response.statusText,
                  headers: response.headers
                })
              }
              const cacheMode = resolveModel(
                model.key,
                model.upstream,
                model.overrides,
                prepared.connection.compat,
                prepared.settings,
                { ...prepared.connection, provider: prepared.provider }
              ).cacheBreakpoints.value
              // An empty breakpoint list alone leaves the SDK's automatic markers enabled.
              const options =
                cacheMode === "none" ? { ...request.options, cacheRetention: "none" as const } : (request.options ?? {})
              const target: RequestTarget = {
                kind: prepared.kind.id,
                api: prepared.api,
                provider: prepared.provider,
                model: model.key
              }
              const transforms = registry.transforms.list().filter((t) => t.appliesTo(target))
              const observers = registry.observers.list().filter((o) => o.appliesTo(target))
              const breakpoints = options.cacheRetention === "none" ? [] : (options.breakpoints ?? [])
              const overrides = options.payload
              await runProviderEffect(authorizeAuto(request.userId, auto), { signal }).catch((error: unknown) => {
                state.refused = "Not sent: auto replies ended because the chat, settings or server changed."
                throw error
              })
              // pi-ai's managed effort puts a system message before the reply and before each
              // earlier reply it knows the effort of; those are part of a bound block's prefix.
              // And pi-ai never lowers the reply length to its own estimate of the room left
              // (outputLimit.ts `withReplyRoom`): the assembler reserved it within the window,
              // and an agent run's later request says how much is left (`replyRoom`).
              const room = options.replyRoom ? Math.max(1, Math.floor(options.replyRoom.tokens)) : undefined
              const maxTokens =
                room !== undefined && options.maxTokens !== undefined
                  ? Math.min(room, options.maxTokens)
                  : options.maxTokens
              const streamModel = withReplyRoom(
                options.replayReasoning &&
                  (piModel.compat as { readonly supportsMidConvoEffort?: boolean } | undefined)
                    ?.supportsMidConvoEffort === true &&
                  terms.prefix
                  ? ({ ...piModel, compat: { ...piModel.compat, supportsMidConvoEffort: false } } as PiModel<Api>)
                  : piModel,
                transcript,
                maxTokens
              )
              if (!prepared.kind.acceptsFetch) heardAt = Date.now()
              const events = prepared.kind.streams.streamSimple(streamModel, transcript, {
                // A keyless local server still needs a value; pi's direct calls require one. A
                // kind with its own transport authorizes the request itself from the stored key,
                // so the SDK never holds it: a service account's key file has line breaks, which
                // no header can carry, and the SDK would put it in one (and in its error).
                apiKey: prepared.kind.transport ? TRANSPORT_AUTH : (prepared.apiKey ?? "no-key"),
                env: {},
                maxRetries: 0,
                signal: AbortSignal.any([signal, idle.signal]),
                headers: prepared.headers,
                ...(prepared.kind.acceptsFetch
                  ? {
                      fetch: prepared.kind.transport
                        ? prepared.kind.transport(observed, {
                            apiKey: prepared.apiKey,
                            baseUrl: prepared.baseUrl,
                            settings: prepared.settings,
                            aside: routed
                          })
                        : observed
                    }
                  : {}),
                ...(options.reasoning !== undefined ? { reasoning: options.reasoning } : {}),
                ...(maxTokens !== undefined ? { maxTokens } : {}),
                ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
                ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
                ...(options.cacheRetention !== undefined ? { cacheRetention: options.cacheRetention } : {}),
                ...(options.sampling !== undefined ? { samplingParams: { ...options.sampling } as never } : {}),
                onResponse: (response) => {
                  state.status = response.status
                  state.retryAfterMs = parseRetryAfter(response.headers["retry-after"])
                },
                // Registered observers read the raw events (usage capture, PROVIDERS §9.2).
                onProviderStreamEvent: (data) => {
                  toolArguments.observe(data)
                  state.inlineCompactionCollector.observe(data)
                  if (prepared.api === "anthropic-messages" && isPlain(data) && data.type === "content_block_delta") {
                    const delta = isPlain(data.delta) ? data.delta : null
                    if (
                      delta?.type === "thinking_delta" &&
                      typeof delta.estimated_tokens === "number" &&
                      Number.isFinite(delta.estimated_tokens) &&
                      delta.estimated_tokens > 0
                    ) {
                      state.estimatedThinkingTokens += Math.round(delta.estimated_tokens)
                      offer({ type: "thinking-tokens", tokens: state.estimatedThinkingTokens })
                    }
                  }
                  // Sent thinking the provider says it left out (Anthropic binding beta or OpenAI Responses input_transformations — B5).
                  state.providerDropped = providerDroppedThinking(data) ?? state.providerDropped
                  state.effectiveReasoningContext =
                    providerEffectiveReasoningContext(data) ?? state.effectiveReasoningContext
                  if (unoRouter) {
                    const sseErr = isUnoRouterErrorEvent(data)
                    if (sseErr) state.unoRouterSseError = sseErr
                  }
                  if (inferHub) {
                    const ihErr = isInferHubErrorEvent(data)
                    if (ihErr) state.inferHubError = ihErr
                  }
                  for (const observer of observers) observer.observe(data, state.capture)
                  if ((prepared.kind.cacheRelease ?? defaultCacheRelease).after === "first-chunk") {
                    state.gate?.release("first-chunk")
                  }
                },
                // The caller's fields, then the registered transforms, in registration order.
                onPayload: async (payload: unknown) => {
                  // Adapters without injected fetch must still authorize their dispatch.
                  let configuration: string | null = null
                  if (!prepared.kind.acceptsFetch)
                    configuration = await runProviderEffect(authorizeAuto(request.userId, auto)).catch(
                      (error: unknown) => {
                        state.refused = "Not sent: auto replies ended because the chat, settings or server changed."
                        throw error
                      }
                    )
                  const sources = request.inspection
                    ? wireContext(request.inspection.request, {
                        ...request.inspection.model,
                        mapping: mappingCapabilities(
                          resolveModel(
                            model.key,
                            model.upstream,
                            model.overrides,
                            prepared.connection.compat,
                            prepared.settings,
                            { ...prepared.connection, provider: prepared.provider }
                          )
                        )
                      })
                    : undefined
                  const initialBase =
                    overrides === undefined ? (payload as Record<string, unknown>) : merged(payload, overrides)
                  const initial = naga ? applyNagaRoutingPayload(initialBase, naga.routing) : initialBase
                  // One-off route exclusions (e.g. "Regenerate elsewhere" or refusal rotation) on OpenRouter.
                  const openRouterExcludes = excludeRoutesForTarget(
                    options.excludeRoutes,
                    prepared.connection.id,
                    model.key
                  )
                  if (
                    openRouterExcludes.length > 0 &&
                    isOpenRouterTarget({
                      provider: prepared.provider,
                      kind: prepared.kind.id,
                      baseUrl: prepared.baseUrl
                    })
                  ) {
                    const endpoints = model.upstream.endpoints?.list ?? []
                    const excludedSlugs = openRouterExcludes
                      .map((raw) => {
                        const trimmed = raw.trim()
                        if (!trimmed) return ""
                        const lower = trimmed.toLowerCase()
                        const match = endpoints.find(
                          (ep) => ep.tag.toLowerCase() === lower || ep.name.toLowerCase() === lower
                        )
                        if (match) return trimmed.includes("/") ? match.tag.toLowerCase() : baseProviderSlug(match.tag)
                        return normalizeStOpenRouterProvider(trimmed)
                      })
                      .filter(Boolean)
                    if (excludedSlugs.length > 0) {
                      const prev = isPlain(initial.provider) ? { ...initial.provider } : {}
                      const existing = Array.isArray(prev.ignore)
                        ? prev.ignore.filter((v): v is string => typeof v === "string")
                        : []
                      const seen = new Set(existing.map((s) => s.trim().toLowerCase()))
                      const nextIgnore = [...existing]
                      for (const slug of excludedSlugs) {
                        const key = slug.toLowerCase()
                        if (seen.has(key)) continue
                        seen.add(key)
                        nextIgnore.push(slug)
                      }
                      initial.provider = { ...prev, ignore: nextIgnore }
                    }
                  }
                  if (sources) markWireSources(initial, sources)
                  const effective = resolveModel(
                    model.key,
                    model.upstream,
                    model.overrides,
                    prepared.connection.compat,
                    prepared.settings,
                    { ...prepared.connection, provider: prepared.provider }
                  )
                  const transformed = transforms.reduce(
                    (current, t) =>
                      t.transform(current, {
                        target,
                        messages: request.context.messages,
                        breakpoints,
                        ...(options.preserveBreakpoints ? { preserveBreakpoints: true } : {}),
                        cacheLayout: effective.cacheLayout.value,
                        ...(options.stable && options.cacheRetention !== "none" ? { stable: options.stable } : {}),
                        ...(options.cacheRetention !== undefined ? { cacheRetention: options.cacheRetention } : {}),
                        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
                        ...(options.toolLoading ? { toolLoading: options.toolLoading } : {}),
                        settings: prepared.settings
                      }),
                    initial
                  )
                  const isOpenRouter = isOpenRouterTarget({
                    provider: prepared.provider,
                    kind: prepared.kind.id,
                    baseUrl: prepared.baseUrl
                  })
                  const withThinkingDisplay =
                    prepared.api === "anthropic-messages"
                      ? applyClaudeThinkingPayload(transformed, {
                          key: model.key,
                          catalogKey: model.upstream.catalog?.match,
                          thinkingDisplay: effective.settings.thinkingDisplay,
                          includeTokenCountBeta: !dropThinkingTokenCountBeta && !isOpenRouter
                        })
                      : { payload: transformed, sentTokenCountBeta: false }
                  state.sentThinkingTokenCountBeta = withThinkingDisplay.sentTokenCountBeta
                  // Then what the provider refuses or needs for this model (compatibility shims).
                  const shimmed = applyShims(registry.shims.list(), withThinkingDisplay.payload, target, retryError)
                  const limited = limitImages(shimmed.payload, effective.maxImages.value)
                  // Inject active native compaction block (Anthropic signed / OpenAI encrypted)
                  // before `bindThinking` so kept turns `k+1..N` verify against `coveredPrefixHash`.
                  const streamScopeKey = compactionScopeKey({
                    kind: prepared.kind.id,
                    provider: prepared.provider,
                    api: prepared.api,
                    connectionId: prepared.connection.id,
                    connectionRevision: prepared.connection.cacheRevision ?? null,
                    key: model.key,
                    route: compactionRouteOf(effective.settings)
                  })
                  state.streamScopeKey = streamScopeKey
                  const withCompaction = options.providerCompaction
                    ? injectNativeCompaction(prepared.api, limited, options.providerCompaction, streamScopeKey, {
                        isOpenRouter
                      })
                    : { payload: limited }
                  const inlineStrategy = options.inlineCompaction
                    ? nativeCompactionStrategy({
                        kind: prepared.kind.id,
                        provider: prepared.provider,
                        api: prepared.api,
                        key: model.key
                      })
                    : null
                  const withInline =
                    options.inlineCompaction &&
                    inlineStrategy?.mode === "inline_threshold" &&
                    inlineStrategy.format === options.inlineCompaction.format
                      ? applyInlineThresholdCompaction(withCompaction.payload, {
                          format: inlineStrategy.format,
                          threshold: options.inlineCompaction.threshold,
                          isOpenRouter
                        })
                      : withCompaction.payload
                  const mergedCompactionPrefixes =
                    options.compactionPrefixes || withCompaction.compactionPrefixes
                      ? new Map([...(options.compactionPrefixes ?? []), ...(withCompaction.compactionPrefixes ?? [])])
                      : undefined
                  state.compactionPrefixes = mergedCompactionPrefixes
                  // Last: signed thinking the provider would refuse is left out (thinkingBinding.ts).
                  const binding = registry.thinkingBindings.list().find((b) => b.appliesTo(target))
                  const bound = binding
                    ? bindThinking(binding, withInline, {
                        context: request.context.messages,
                        connectionId: prepared.connection.id,
                        modelId: model.id,
                        connectionStamp,
                        mode: bindingMode,
                        terms,
                        ...(replay ? { history: replay } : {}),
                        ...(mergedCompactionPrefixes ? { compactionPrefixes: mergedCompactionPrefixes } : {}),
                        ...(terms.prefix ? { run: true } : {})
                      })
                    : { payload: withInline, dropped: 0, reason: null }
                  // Sending signed thinking to a bound-thinking model (earlier replies' reasoning,
                  // or a tool run's own) opts into the provider's own check, whatever the account's
                  // age: a block the check above let through wrongly is dropped (and reported), not
                  // refused or read stale.
                  const netted =
                    terms.prefix && binding?.dropOnMismatch && carriesSigned(binding, bound.payload)
                      ? binding.dropOnMismatch(bound.payload)
                      : bound.payload
                  const budget = options.outputBudget
                  if (budget && (!prepared.kind.limitOutput || budget.remaining < 1))
                    throw new Error("The reply's token limit is exhausted or this provider cannot enforce it.")
                  // The room an agent run's context leaves, on every API's field (a Chat
                  // Completions body carries the reply length in its own fields).
                  // A limit too small for a thinking budget isn't sent (outputLimit.ts `ThinkingRoomError`).
                  const limitOutput = (payload: Record<string, unknown>, limit: number) => {
                    try {
                      return prepared.kind.limitOutput!(payload, limit)
                    } catch (error) {
                      if (error instanceof ThinkingRoomError) state.refused = error.message
                      throw error
                    }
                  }
                  const roomed = room !== undefined && prepared.kind.limitOutput ? limitOutput(netted, room) : netted
                  const final = budget ? limitOutput(roomed, budget.remaining) : roomed
                  // The limit is the run's when it binds: the payload differs from one limited to no
                  // effective ceiling (a smaller limit of the reply's own is kept by both).
                  if (budget)
                    state.budgetCut = !samePayloadLimits(
                      final,
                      prepared.kind.limitOutput!(roomed, Number.MAX_SAFE_INTEGER)
                    )
                  // Otherwise the room is the limit whenever one was given: it's below the Reply length.
                  state.roomCut = room !== undefined && room < options.replyRoom!.replyLength
                  state.binding = binding
                  state.sent = final
                  state.signed = {
                    sent: binding !== undefined && carriesSigned(binding, final),
                    dropped: bound.dropped > 0
                  }
                  // Earlier replies' reasoning left out is the request inspector's to show only.
                  const thinkingNotes =
                    bound.reason === null
                      ? []
                      : history
                        ? [{ kind: "reasoning_left_out" as const, message: HISTORY_DROP_NOTES[bound.reason] }]
                        : [{ kind: "thinking_left_out" as const, message: DROP_NOTES[bound.reason] }]
                  // A reply length lowered to the room left is the request inspector's to show.
                  const roomNotes =
                    room === undefined
                      ? []
                      : [
                          {
                            kind: "reply_shortened" as const,
                            message: replyShortenedNote(room, options.replyRoom!.replyLength)
                          }
                        ]
                  await runProviderEffect(open(final), { signal })
                  const policy = documentedCachePolicy(
                    { provider: prepared.cacheContract ?? "", api: prepared.api, model: model.key },
                    final
                  )
                  const selected = request.inspection?.model
                  state.cachePolicy = {
                    ttlS: selected?.cacheTtlOverride ? (selected.cacheTtlS ?? null) : (policy?.ttlS ?? null),
                    fixed: policy?.fixed ?? false,
                    source: selected?.cacheTtlOverride ? null : (policy?.source ?? null)
                  }
                  if (sources && request.inspection && state.gate === undefined) {
                    const input = request.inspection
                    const mappedModel = { ...input.model, mapping: sources.mapping }
                    const identity = cacheIdentity({
                      payload: final,
                      api: prepared.api,
                      mode: mappedModel.cacheBreakpoints,
                      retention: options.cacheRetention,
                      sources,
                      end: Math.max(-1, ...input.request.breakpoints.map((b) => b.message)),
                      scope: [
                        request.userId,
                        prepared.connection.id,
                        mappedModel.connectionRevision,
                        prepared.baseUrl,
                        prepared.headers,
                        model.id,
                        model.key,
                        prepared.api,
                        prepared.kind.id,
                        sources.mapping?.revision,
                        unoRouter?.group ?? null,
                        naga?.routing.strategy ?? null,
                        inferHub?.sessionId ?? null,
                        inferHub
                          ? [...new Set([...inferHub.routing.ignore, ...inferHub.excludePrefixes])].sort()
                          : null,
                        inferHub?.routing.maxPrice ?? null
                      ]
                    })
                    state.pendingIdentity = identity.prefixes.length > 0 ? identity : undefined
                  }
                  const rolloutId = request.attribution.rolloutId
                  if (sources && rolloutId) {
                    const { declarations, extraMessageText } = captureRequestTools(
                      final,
                      requestId,
                      options.toolLoading,
                      prepared.scrub
                    )
                    const wire = {
                      ...sentWire(final, sources, prepared.scrub, request.inspection?.request.cacheHistoryCandidate),
                      cache: state.cachePolicy,
                      toolDeclarations: declarations,
                      ...(extraMessageText.length > 0 ? { extraMessageText } : {})
                    }
                    recordSent = () =>
                      runProviderEffect(
                        fromStorage(
                          writer.RecordSentContext({
                            userId: request.userId,
                            rolloutId,
                            wire: JSON.stringify(
                              request.inspection?.display
                                ? inspectWire(
                                    wire,
                                    request.inspection.request,
                                    {
                                      ...request.inspection.display,
                                      issues: [
                                        ...request.inspection.display.issues,
                                        ...shimmed.notices.map((message) => ({
                                          kind: "compatibility" as const,
                                          message
                                        })),
                                        ...thinkingNotes,
                                        ...roomNotes
                                      ]
                                    },
                                    prepared.scrub
                                  )
                                : wire
                            ),
                            ...(request.inspection?.phase ? { phase: request.inspection.phase } : {}),
                            ...(request.inspection?.stage
                              ? {
                                  stage: {
                                    stageId: request.inspection.stage.stageId,
                                    stageName: request.inspection.stage.stageName,
                                    stageKind: request.inspection.stage.stageKind,
                                    ...(request.inspection.stage.phase !== undefined
                                      ? { phase: request.inspection.stage.phase }
                                      : {}),
                                    ...(request.inspection.stage.after !== undefined
                                      ? { after: [...request.inspection.stage.after] }
                                      : {})
                                  }
                                }
                              : {}),
                            requestId,
                            // Also among the reply's notes, so the message says it (thinkingBinding.ts).
                            ...(thinkingNotes.length ? { issues: thinkingNotes } : {})
                          })
                        )
                        // Not stopped with the request: what was sent stays on record.
                      ).catch((error: unknown) =>
                        runProviderEffect(
                          Effect.logWarning(`recording the context sent for ${rolloutId} failed`, error)
                        )
                      )
                  }
                  if (!prepared.kind.acceptsFetch) {
                    await validateSend()
                    recording = recordSent?.()
                    recordSent = undefined
                  }
                  if (configuration !== null && configuration !== autoConfigurationStamp()) {
                    state.refused = autoChanged().message
                    throw new Error(state.refused)
                  }
                  return final
                }
              })
              const watch = setInterval(
                () => {
                  if (heardAt === null || Date.now() - heardAt < idleS * 1000) return
                  state.silentFor = idleS
                  idle.abort()
                },
                Math.min(1000, idleS * 250)
              )
              // Anthropic can open a block well before the first readable summary delta.
              // Block boundaries are progress only, never output for timing or retry decisions.
              let thinking = false
              try {
                for await (const event of events) {
                  heard()
                  if ("partial" in event) state.partial = event.partial
                  if (
                    prepared.api === "anthropic-messages" &&
                    (event.type === "thinking_start" || event.type === "thinking_end")
                  ) {
                    thinking = event.type === "thinking_start"
                    offer({ type: "thinking-block", active: thinking })
                  }
                  // Plugins may expose only normalized events, without a raw-event callback.
                  if (
                    event.type !== "start" &&
                    event.type !== "error" &&
                    (prepared.kind.cacheRelease ?? defaultCacheRelease).after === "first-chunk"
                  ) {
                    state.gate?.release("first-chunk")
                  }
                  if (
                    event.type === "text_delta" ||
                    event.type === "thinking_delta" ||
                    event.type === "toolcall_delta"
                  ) {
                    // Claude 5.6 emits empty 1 Hz `thinking_delta` keepalives during thinking;
                    // `heard()` already reset the idle timer, so don't treat them as output.
                    if (event.type === "thinking_delta" && event.delta.length === 0) continue
                    const now = Date.now()
                    state.firstTokenAt ??= now
                    if (event.type === "thinking_delta") state.firstReasoningAt ??= now
                    else state.firstReplyAt ??= now
                    if (event.type === "text_delta") offer({ type: "text", delta: event.delta })
                    if (event.type === "thinking_delta") offer({ type: "thinking", delta: event.delta })
                    if (event.type === "toolcall_delta") {
                      const call = event.partial.content[event.contentIndex]
                      if (call?.type === "toolCall")
                        offer({
                          type: "toolcall",
                          id: call.id,
                          name: call.name,
                          arguments: structuredClone(call.arguments)
                        })
                    }
                  }
                }
                const result = await events.result()
                if (result.stopReason !== "error" && result.stopReason !== "aborted") state.gate?.release("complete")
                return result
              } finally {
                clearInterval(watch)
                if (thinking) offer({ type: "thinking-block", active: false })
                await recording
                // For the request inspector only, as what the check above left out.
                const rolloutId = request.attribution.rolloutId
                const postIssues: Array<{
                  readonly kind: "reasoning_left_out" | "compatibility"
                  readonly message: string
                }> = []
                if (state.providerDropped > 0) {
                  postIssues.push({
                    kind: "reasoning_left_out",
                    message: history ? providerDropNote(state.providerDropped) : PROVIDER_RUN_DROP_NOTE
                  })
                  // Auto-learn prefix-binding restriction when not user-overridden.
                  if (
                    model.overrides.thinkingBinding === undefined &&
                    resolvedModel.thinkingBinding.source !== "learned"
                  ) {
                    void runProviderEffect(
                      fromStorage(
                        writer.SetLearnedThinkingBinding({
                          userId: request.userId,
                          modelId: model.id,
                          binding: "prefix_bound",
                          at: Date.now()
                        })
                      ).pipe(Effect.ignore)
                    )
                  }
                }
                if (
                  prepared.api === "openai-responses" &&
                  (history || options.replayReasoning) &&
                  state.effectiveReasoningContext === "current_turn"
                ) {
                  postIssues.push({
                    kind: "reasoning_left_out",
                    message:
                      'OpenAI Responses used reasoning.context="current_turn" for this model, so earlier turns’ encrypted reasoning was ignored.'
                  })
                }
                if (state.nagaDroppedTools.length > 0) {
                  postIssues.push({
                    kind: "compatibility",
                    message: `NagaAI dropped unsupported hosted tool(s): ${state.nagaDroppedTools.join(", ")}.`
                  })
                }
                if (postIssues.length > 0 && rolloutId)
                  await runProviderEffect(
                    fromStorage(
                      writer.RecordSentContext({
                        userId: request.userId,
                        rolloutId,
                        ...(request.inspection?.phase ? { phase: request.inspection.phase } : {}),
                        ...(request.inspection?.stage
                          ? {
                              stage: {
                                stageId: request.inspection.stage.stageId,
                                stageName: request.inspection.stage.stageName,
                                stageKind: request.inspection.stage.stageKind,
                                ...(request.inspection.stage.phase !== undefined
                                  ? { phase: request.inspection.stage.phase }
                                  : {}),
                                ...(request.inspection.stage.after !== undefined
                                  ? { after: [...request.inspection.stage.after] }
                                  : {})
                              }
                            }
                          : {}),
                        issues: postIssues
                      })
                    )
                  ).catch((error: unknown) =>
                    runProviderEffect(Effect.logWarning(`recording ${rolloutId}'s post-stream notes failed`, error))
                  )
              }
            },
            catch: (error) => error
          }).pipe(
            // pi-ai reports request failures in the message, but a direct call can also
            // throw; either way the result is a failed message.
            Effect.catch((thrown) =>
              Effect.succeed(partialMessage("error", thrown instanceof Error ? thrown.message : String(thrown)))
            )
          )
          const hasBilledOutput = state.firstTokenAt !== null || state.estimatedThinkingTokens > 0
          const inferHubErrorToProvider = (
            err: InferHubClassifiedError,
            baseClassified: ProviderError | null
          ): ProviderError => {
            if (baseClassified?.reason === "aborted") return baseClassified
            if (baseClassified?.reason === "context_overflow" || baseClassified?.reason === "length_cutoff") {
              return baseClassified
            }
            const capHint =
              err.minInputPerMtok !== null || err.minOutputPerMtok !== null
                ? ` (cheapest ask: ${err.minInputPerMtok !== null ? `$${err.minInputPerMtok}/1M in` : ""}${err.minInputPerMtok !== null && err.minOutputPerMtok !== null ? ", " : ""}${err.minOutputPerMtok !== null ? `$${err.minOutputPerMtok}/1M out` : ""})`
                : ""
            const srcPrefix = err.source && err.source !== "inferhub" ? `[${err.source}] ` : ""
            const msg = `${srcPrefix}${err.message}${capHint}`
            const lower = `${err.code} ${err.message}`.toLowerCase()
            if (
              lower.includes("context_length") ||
              lower.includes("context length") ||
              lower.includes("maximum context") ||
              lower.includes("prompt is too long")
            ) {
              return providerError("context_overflow", msg, {
                status: err.status,
                afterTokens: hasBilledOutput
              })
            }
            if (err.errorClass === "price_cap_unmet" || err.code === "no_provider_under_bid" || err.status === 422) {
              return providerError("unusable", msg, { status: err.status, afterTokens: hasBilledOutput })
            }
            if (
              err.errorClass === "insufficient_balance" ||
              err.code === "insufficient_balance" ||
              err.status === 402
            ) {
              return providerError("unusable", msg, { status: 402, afterTokens: hasBilledOutput })
            }
            if (err.errorClass === "content_refused") {
              return providerError("refused", msg, { status: err.status, afterTokens: hasBilledOutput })
            }
            if (err.errorClass === "unauthorized" || err.status === 401 || err.status === 403) {
              return providerError("auth", msg, { status: err.status, afterTokens: hasBilledOutput })
            }
            if (err.errorClass === "rate_limit" || err.code === "capacity_saturated" || err.status === 429) {
              return providerError("rate_limited", msg, {
                status: 429,
                retryAfterMs: state.retryAfterMs,
                afterTokens: hasBilledOutput
              })
            }
            if (err.errorClass === "upstream_timeout") {
              return providerError("no_response", msg, { status: err.status, afterTokens: hasBilledOutput })
            }
            if (err.errorClass === "invalid_request" || err.status === 400 || err.status === 404) {
              return providerError("bad_request", msg, { status: err.status, afterTokens: hasBilledOutput })
            }
            if (err.status >= 400 && err.status < 500) {
              return providerError("bad_request", msg, { status: err.status, afterTokens: hasBilledOutput })
            }
            return providerError("overloaded", msg, { status: err.status, afterTokens: hasBilledOutput })
          }
          const baseClassified = classify(
            message,
            {
              status: state.status,
              retryAfterMs: state.retryAfterMs,
              category: state.capture.refusalCategory
            },
            knownContext,
            hasBilledOutput,
            attribution.purpose !== "generation",
            state.budgetCut ? "budget" : state.roomCut ? "room" : null
          )
          const classified = state.held
            ? providerError("budget_held", "The backfill is held at its approved limit.")
            : state.silentFor !== null
              ? providerError("no_response", `The provider sent nothing for ${state.silentFor} s.`, {
                  afterTokens: hasBilledOutput
                })
              : state.refused !== null
                ? providerError("unusable", state.refused)
                : state.unoRouterSseError !== null
                  ? baseClassified?.reason === "aborted"
                    ? baseClassified
                    : providerError(state.unoRouterSseError.reason, state.unoRouterSseError.message, {
                        afterTokens: hasBilledOutput
                      })
                  : state.inferHubError !== null
                    ? inferHubErrorToProvider(state.inferHubError, baseClassified)
                    : baseClassified
          const error = classified === null ? null : scrubbed(prepared, withStatedLimit(classified))
          return { message, error }
        })

        // The row is opened before sending and closed on every exit: success, failure,
        // interruption at any point, or a defect (PROVIDERS §9.1).
        return Effect.acquireUseRelease(
          attribution.purpose === "summarize" ||
            attribution.purpose === "condense" ||
            (attribution.purpose === "decision" && attribution.rolloutId)
            ? Effect.void
            : open({}),
          () => use,
          (_, exit) => {
            if (Exit.isSuccess(exit)) return Effect.void
            const interrupted = Cause.hasInterrupts(exit.cause)
            const detail = prepared.scrub(Cause.pretty(exit.cause))
            return writeClose(
              partialMessage(interrupted ? "aborted" : "error", interrupted ? undefined : detail),
              interrupted
                ? providerError("aborted", "stopped", { afterTokens: true })
                : providerError("unknown", detail),
              request.context.messages
            ).pipe(Effect.asVoid)
          }
        ).pipe(
          Effect.flatMap(({ message, error }) =>
            Effect.gen(function* () {
              const { counts, cost, outputReported } = yield* writeClose(message, error, request.context.messages)
              if (error) {
                return {
                  ok: false,
                  error,
                  signed: state.signed,
                  consent: state.consent,
                  sentThinkingTokenCountBeta: state.sentThinkingTokenCountBeta
                } as AttemptOutcome
              }
              const capturedInline = state.inlineCompactionCollector.finish()
              if (capturedInline && request.options?.inlineCompaction && request.attribution.chatId) {
                const ic = request.options.inlineCompaction
                const coveredPrefixHash =
                  state.binding && state.sent
                    ? computeCoveredPrefixHash(
                        state.binding,
                        state.sent,
                        { connectionId: prepared.connection.id, modelId: model.id, connectionStamp },
                        state.compactionPrefixes
                      )
                    : null
                const scopeKey =
                  state.streamScopeKey ??
                  compactionScopeKey({
                    kind: prepared.kind.id,
                    provider: prepared.provider,
                    api: prepared.api,
                    connectionId: prepared.connection.id,
                    connectionRevision: prepared.connection.cacheRevision ?? null,
                    key: model.key,
                    route: compactionRouteOf(resolvedModel.settings)
                  })
                const inputTokens =
                  counts.inputUncached !== null || counts.cacheRead !== null || counts.cacheWrite !== null
                    ? (counts.inputUncached ?? 0) + (counts.cacheRead ?? 0) + (counts.cacheWrite ?? 0)
                    : null
                yield* writer
                  .RecordInlineProviderCompaction({
                    userId: request.userId,
                    chatId: request.attribution.chatId,
                    ...(ic.forkId !== undefined ? { forkId: ic.forkId } : {}),
                    beforeSlotId: ic.beforeSlotId as SlotId,
                    scopeKey,
                    providerKind: prepared.kind.id,
                    modelId: model.id,
                    ...(ic.parentCompactionId ? { parentCompactionId: ic.parentCompactionId } : {}),
                    format: capturedInline.format,
                    contentText: capturedInline.contentText,
                    payloadJson: capturedInline.payloadJson,
                    coveredPrefixHash,
                    tokenCount: capturedInline.tokenCount,
                    inputTokens,
                    ...(ic.noteSources ? { noteSources: ic.noteSources } : {}),
                    ...(ic.stagePrefix ? { stagePrefix: ic.stagePrefix } : {}),
                    stageId: ic.stageId
                  })
                  .pipe(Effect.catch((e) => Effect.logWarning("recording inline provider compaction failed", e)))
              }
              return {
                ok: true,
                event: {
                  type: "done",
                  requestId,
                  message: recordThinking(message),
                  toolArguments: toolArguments.argumentsById,
                  ...(toolArguments.duplicateCallIds ? { duplicateCallIds: true } : {}),
                  counts,
                  outputReported: outputReported === true,
                  cost,
                  upstream: metadata(state.capture.upstream)
                },
                upstreamRequestId: state.capture.upstreamRequestId,
                textEstimate: state.textEstimateForGuard,
                prefixWasWarm: state.prefixWasWarm
              } as AttemptOutcome
            })
          ),
          Effect.ensuring(Effect.sync(() => state.gate?.finish()))
        )
      }

      const stream: ProvidersShape["stream"] = (request) =>
        Stream.callback<ProviderEvent, ProviderError | ServerError>((queue) =>
          Effect.gen(function* () {
            const offer = (event: ProviderEvent) => void Queue.offerUnsafe(queue, event)
            const rawPrepared = yield* prepare(request.userId, request.connectionId)
            if (rawPrepared.connection.disabled)
              return yield* providerError(
                "unusable",
                `${rawPrepared.connection.name} is disabled; re-enable it in Settings → Connections or pick another model`
              )
            if (rawPrepared.kind.decide)
              return yield* providerError(
                "unusable",
                `${rawPrepared.connection.name} answers decision questions only; choose another connection for replies`
              )
            if (rawPrepared.kind.imageOnly)
              return yield* providerError(
                "unusable",
                `${rawPrepared.connection.name} generates images only; choose another connection for replies`
              )
            const rawModel = yield* fromStorage(reader.GetModel({ userId: request.userId, modelId: request.modelId }))
            if (rawModel.connectionId !== rawPrepared.connection.id) {
              return yield* providerError("unusable", "that model belongs to another connection")
            }
            if (isImageOnlyModel(rawModel)) {
              return yield* providerError(
                "unusable",
                `${rawModel.key} is an image-generation model and cannot write chat replies`
              )
            }
            const prepared = prepareForModel(rawPrepared, rawModel)
            const model = modelWithRuntimeShims(prepared, rawModel)
            const pricing = {
              settings: yield* fromStorage(reader.GetCostSettings({ userId: request.userId })),
              kind: prepared.kind.id,
              connectionId: prepared.connection.id,
              model: model.key
            }
            const effective = resolveModel(
              model.key,
              model.upstream,
              model.overrides,
              prepared.connection.compat,
              prepared.settings,
              { ...prepared.connection, provider: prepared.provider }
            )
            const piModel = yield* Effect.tryPromise({
              try: () =>
                buildPiModel(
                  prepared,
                  model,
                  effective,
                  registry.thinkingBindings.list(),
                  request.options?.reasoning !== undefined,
                  request.context.messages.some(
                    (message) => message.role === "assistant" && message.providerThinkingLevel !== undefined
                  )
                ),
              catch: (error) =>
                scrubbed(prepared, providerError("unknown", `could not prepare the model: ${String(error)}`))
            })
            // An unknown context gets a default for the request, but overflow is only judged
            // against a context some source actually reported.
            const knownContext = effective.context.source === "unknown" ? undefined : effective.context.value
            // A pinned route's own prices, when none are stored or they're stale: fetched alongside
            // the reply, off its path, so the close can price with them if they've arrived.
            const latest = { current: model }
            if (isOpenRouterPrepared(prepared))
              yield* Effect.forkDetach(
                ensureEndpoints(request.userId, model).pipe(
                  Effect.tap((fresh) =>
                    Effect.sync(() => {
                      latest.current = fresh
                    })
                  )
                )
              )

            // Discount-router setup (UnoRouter / InferHub / NagaAI).
            const unoActive = isUnoRouterPrepared(prepared)
            const inferHubActive = !unoActive && isInferHubPrepared(prepared)
            const nagaActive = !unoActive && !inferHubActive && isNagaPrepared(prepared)
            const mergedModelSettings = { ...model.upstream.settings, ...model.overrides.settings }
            const unoRouting = unoActive
              ? mergeUnoRouterRouting(prepared.settings.unorouter, mergedModelSettings.unorouter).effective
              : null
            const inferHubRouting = inferHubActive
              ? mergeInferHubRouting(prepared.settings.inferhub, mergedModelSettings.inferhub).effective
              : null
            const nagaRouting = nagaActive
              ? mergeNagaRouting(prepared.settings.naga, mergedModelSettings.naga).effective
              : null
            const discountCtx =
              unoActive || inferHubActive || nagaActive
                ? unoRouterCtx(
                    request.userId,
                    prepared,
                    fetchFor(prepared, () => {})
                  )
                : null
            // Stable lightweight fingerprint of the conversation's opening prefix (system + first 2 messages)
            // with binary image payloads summarized so multi-MB base64 data never blocks the event loop.
            const summarizePrefixContent = (content: unknown): unknown => {
              if (typeof content === "string") return content
              if (!Array.isArray(content)) return null
              return content.map((block) => {
                if (!block || typeof block !== "object") return block
                const rec = block as Record<string, unknown>
                if (rec.type === "image" && typeof rec.data === "string") {
                  return { type: "image", mimeType: rec.mimeType, len: rec.data.length, head: rec.data.slice(0, 32) }
                }
                return block
              })
            }
            const firstPrefixHash =
              unoActive || inferHubActive || nagaActive
                ? createHash("sha256")
                    .update(
                      JSON.stringify([
                        request.context.systemPrompt ?? "",
                        request.context.messages.slice(0, 2).map((m) => ({
                          role: m.role,
                          content: summarizePrefixContent(m.content)
                        }))
                      ])
                    )
                    .digest("hex")
                    .slice(0, 24)
                : null
            const inferHubArg =
              inferHubActive && inferHubRouting
                ? {
                    routing: inferHubRouting,
                    sessionId: request.options?.sessionId ?? request.attribution.chatId ?? null,
                    excludePrefixes: excludeRoutesForTarget(
                      request.options?.excludeRoutes,
                      prepared.connection.id,
                      model.key
                    )
                      .map((r) => inferHubUpstreamPrefix(r) ?? r.trim().toLowerCase())
                      .filter(Boolean)
                  }
                : undefined
            const nagaArg = nagaActive && nagaRouting ? { routing: nagaRouting } : undefined
            let unoCandidates: ReadonlyArray<EvaluatedUnoRouterGroup> = []
            let unoStickyGroup: string | null = null
            if (unoActive && unoRouting && discountCtx) {
              const approxPromptTokens = Math.ceil(JSON.stringify(request.context.messages).length / 4)
              const selection = yield* routeGuard.selectCandidates({
                ctx: discountCtx,
                modelKey: model.key,
                routing: unoRouting,
                chatId: request.attribution.chatId ?? null,
                sessionId: request.options?.sessionId ?? null,
                promptTokensEstimate: approxPromptTokens,
                isReasoning: effective.reasoning.value,
                excludeGroups: excludeRoutesForTarget(request.options?.excludeRoutes, prepared.connection.id, model.key)
              })
              if (selection.error) return yield* providerError("unusable", selection.error)
              if (unoRouting.routingMode === "managed") {
                unoCandidates = selection.candidates.slice(0, 4)
              }
              unoStickyGroup = selection.serving?.sticky ? selection.serving.info.group : null
            }

            const tokenCountBetaKey = `${prepared.connection.id}:${model.key}`
            let unoCandidateIdx = 0
            let compatibilityError: ProviderError | undefined
            let bindingMode: "check" | "strip" | "keep" = "check"
            let dropThinkingTokenCountBeta = rejectedTokenCountBetas.has(tokenCountBetaKey)
            let transientRetries = 0
            for (let n = 0; ; n++) {
              const unoCandidate = unoCandidates[unoCandidateIdx] ?? null
              const unoArg = unoActive
                ? { group: unoCandidate?.info.group ?? null, price: unoCandidate?.info.price ?? null }
                : undefined
              const outcome = yield* limiter
                .withSlot(
                  prepared.connection.id,
                  limitsOf(prepared),
                  ({ touch }) =>
                    attempt(
                      prepared,
                      model,
                      piModel,
                      knownContext,
                      request,
                      offer,
                      n + 1,
                      pricing,
                      latest,
                      touch,
                      compatibilityError,
                      bindingMode,
                      unoArg,
                      inferHubArg,
                      nagaArg,
                      dropThinkingTokenCountBeta
                    ),
                  {
                    kind: "inference",
                    maxPauseMs: policy.maxDelayMs,
                    onPause: (delayMs) => offer({ type: "paused", delayMs })
                  }
                )
                .pipe(Effect.mapError((error) => (error._tag === "ConnectionPausedError" ? pauseError(error) : error)))
              if (outcome.ok) {
                const sessionKey = request.options?.sessionId ?? request.attribution.chatId ?? null
                if (unoActive && unoRouting && discountCtx) {
                  const servedGroup = unoCandidate?.info.group ?? outcome.event.upstream ?? null
                  if (servedGroup) {
                    routeGuard.recordStickiness(prepared.connection.id, model.key, sessionKey, servedGroup)
                    const totalInput =
                      (outcome.event.counts.inputUncached ?? 0) +
                      (outcome.event.counts.cacheRead ?? 0) +
                      (outcome.event.counts.cacheWrite ?? 0)
                    const warmExpectedTokens = outcome.prefixWasWarm ? totalInput : 0
                    const seenPrefixTokens = outcome.prefixWasWarm ? totalInput : 0
                    yield* Effect.forkDetach(
                      routeGuard.observeCompletedRequest({
                        ctx: discountCtx,
                        modelKey: model.key,
                        group: servedGroup,
                        routing: unoRouting,
                        counts: outcome.event.counts,
                        textEstimate: outcome.textEstimate,
                        warmExpectedTokens,
                        seenPrefixTokens,
                        sameGroupAsLastTurn: unoStickyGroup === servedGroup,
                        isReasoning: effective.reasoning.value,
                        succeeded: true,
                        sessionKey,
                        firstPrefixHash,
                        prefixWasWarm: outcome.prefixWasWarm,
                        routerKind: "unorouter"
                      })
                    )
                  }
                  if (prepared.accessToken && outcome.upstreamRequestId) {
                    routeGuard.enqueueExactCostReconcile({
                      ctx: discountCtx,
                      requestId: outcome.event.requestId,
                      upstreamRequestId: outcome.upstreamRequestId,
                      modelKey: model.key,
                      routing: unoRouting,
                      sessionKey,
                      firstPrefixHash,
                      prefixWasWarm: outcome.prefixWasWarm,
                      textEstimate: outcome.textEstimate,
                      observedInline: servedGroup !== null
                    })
                  }
                } else if (inferHubActive && inferHubRouting && discountCtx && inferHubRouting.protection !== "off") {
                  const routeId = inferHubUpstreamPrefix(model.key) ? model.key : (outcome.event.upstream ?? model.key)
                  const totalInput =
                    (outcome.event.counts.inputUncached ?? 0) +
                    (outcome.event.counts.cacheRead ?? 0) +
                    (outcome.event.counts.cacheWrite ?? 0)
                  yield* Effect.forkDetach(
                    routeGuard.observeCompletedRequest({
                      ctx: discountCtx,
                      modelKey: model.key,
                      group: routeId,
                      routing: {
                        ...mergeUnoRouterRouting(undefined, undefined).effective,
                        protection: inferHubRouting.protection,
                        confirmSuspectedFakeCache: inferHubRouting.confirmSuspectedFakeCache,
                        maxSmallProbesPerDay: inferHubRouting.maxSmallProbesPerDay,
                        maxFullProbesPerDay: inferHubRouting.maxFullProbesPerDay,
                        maxProbeUsdPerDay: inferHubRouting.maxProbeUsdPerDay
                      },
                      counts: outcome.event.counts,
                      textEstimate: outcome.textEstimate,
                      warmExpectedTokens: outcome.prefixWasWarm ? totalInput : 0,
                      seenPrefixTokens: outcome.prefixWasWarm ? totalInput : 0,
                      sameGroupAsLastTurn: false,
                      isReasoning: effective.reasoning.value,
                      succeeded: true,
                      sessionKey,
                      firstPrefixHash,
                      prefixWasWarm: outcome.prefixWasWarm,
                      routerKind: "inferhub",
                      probeModelKey: inferHubUpstreamPrefix(routeId) ? routeId : model.key,
                      probeHeaders: { "x-inferhub-strict-status": "1" }
                    })
                  )
                } else if (nagaActive && nagaRouting && discountCtx && nagaRouting.protection !== "off") {
                  const totalInput =
                    (outcome.event.counts.inputUncached ?? 0) +
                    (outcome.event.counts.cacheRead ?? 0) +
                    (outcome.event.counts.cacheWrite ?? 0)
                  yield* Effect.forkDetach(
                    routeGuard.observeCompletedRequest({
                      ctx: discountCtx,
                      modelKey: model.key,
                      group: nagaRouting.strategy,
                      routing: {
                        ...mergeUnoRouterRouting(undefined, undefined).effective,
                        protection: nagaRouting.protection,
                        confirmSuspectedFakeCache: nagaRouting.confirmSuspectedFakeCache,
                        maxSmallProbesPerDay: nagaRouting.maxSmallProbesPerDay,
                        maxFullProbesPerDay: nagaRouting.maxFullProbesPerDay,
                        maxProbeUsdPerDay: nagaRouting.maxProbeUsdPerDay
                      },
                      counts: outcome.event.counts,
                      textEstimate: outcome.textEstimate,
                      warmExpectedTokens: outcome.prefixWasWarm ? totalInput : 0,
                      seenPrefixTokens: outcome.prefixWasWarm ? totalInput : 0,
                      sameGroupAsLastTurn: false,
                      isReasoning: effective.reasoning.value,
                      succeeded: true,
                      sessionKey,
                      firstPrefixHash,
                      prefixWasWarm: outcome.prefixWasWarm,
                      routerKind: "naga",
                      probeModelKey: model.key,
                      probeHeaders: { "x-naga-routing-strategy": nagaRouting.strategy }
                    })
                  )
                }
                if (request.options?.outputBudget) {
                  const budget = request.options.outputBudget
                  budget.remaining =
                    !outcome.event.outputReported || outcome.event.counts.output === null
                      ? 0
                      : Math.max(0, budget.remaining - outcome.event.counts.output)
                }
                offer(outcome.event)
                yield* Queue.end(queue)
                return
              }
              const error = outcome.error
              // Pre-flight 400 rejecting the optional thinking-token-count beta generates no tokens
              // and must retry without the beta before Auto-budget cutoff or router failover.
              if (
                !dropThinkingTokenCountBeta &&
                outcome.sentThinkingTokenCountBeta &&
                isThinkingTokenCountBetaRejection(error)
              ) {
                dropThinkingTokenCountBeta = true
                if (rejectedTokenCountBetas.size >= 1024) {
                  const oldest = rejectedTokenCountBetas.values().next().value
                  if (oldest !== undefined) rejectedTokenCountBetas.delete(oldest)
                }
                rejectedTokenCountBetas.add(tokenCountBetaKey)
                continue
              }
              // Bounded Auto requests must never retry automatically.
              if (request.options?.outputBudget) return yield* error
              // UnoRouter managed-mode pre-first-token client-side failover across backup supplier groups.
              if (unoActive && unoCandidate && !error.afterTokens) {
                const lowerMsg = error.message.toLowerCase()
                const isChannelBadRequest =
                  error.reason === "bad_request" &&
                  (lowerMsg.includes("channel") ||
                    lowerMsg.includes("upstream") ||
                    lowerMsg.includes("not available") ||
                    lowerMsg.includes("model_not_found") ||
                    lowerMsg.includes("unsupported"))
                const failoverEligible =
                  outcome.consent != null ||
                  RETRYABLE.has(error.reason) ||
                  error.reason === "unknown" ||
                  isChannelBadRequest ||
                  (error.status !== null && error.status >= 500)
                if (failoverEligible) {
                  const cooldownKind =
                    outcome.consent != null
                      ? "consent"
                      : isChannelBadRequest || error.reason === "auth" || error.reason === "unknown"
                        ? "channel_failed"
                        : "transient"
                  yield* routeGuard.markCooldown(
                    prepared.connection.id,
                    model.key,
                    unoCandidate.info.group,
                    cooldownKind,
                    outcome.consent ?? undefined,
                    request.userId
                  )
                }
                if (failoverEligible && unoCandidateIdx + 1 < unoCandidates.length) {
                  const prevGroup = unoCandidate.info.group
                  // Advance to the next backup candidate, running JIT obedience check if untested!
                  let chosenIdx: number | null = null
                  for (let nextIdx = unoCandidateIdx + 1; nextIdx < unoCandidates.length; nextIdx++) {
                    const cand = unoCandidates[nextIdx]!
                    const ok =
                      unoRouting && discountCtx
                        ? yield* routeGuard.verifyFailoverCandidate({
                            ctx: discountCtx,
                            modelKey: model.key,
                            group: cand.info.group,
                            groupPrice: cand.info.price,
                            routing: unoRouting,
                            isReasoning: effective.reasoning.value
                          })
                        : true
                    if (ok) {
                      chosenIdx = nextIdx
                      break
                    }
                  }
                  if (chosenIdx !== null) {
                    unoCandidateIdx = chosenIdx
                    const nextGroup = unoCandidates[unoCandidateIdx]!.info.group
                    offer({
                      type: "retrying",
                      attempt: n + 1,
                      maxRetries: unoCandidates.length,
                      delayMs: 0,
                      error,
                      notice: `Switched UnoRouter group from ${prevGroup} to ${nextGroup}.`
                    })
                    continue
                  }
                  // Every remaining backup candidate failed JIT vetting or is in cooldown;
                  // do not fall through to retry the already-failed group.
                  return yield* error
                }
              }
              // Once: a refusal of signed thinking is sent again without any (the provider's
              // check is stricter than ours), and a model that needs the thinking of the turn
              // being continued gets what was left out (thinkingBinding.ts).
              if (bindingMode === "check" && outcome.signed?.sent && refusesSigned(error)) {
                if (model.overrides.thinkingBinding === undefined) {
                  yield* fromStorage(
                    writer.SetLearnedThinkingBinding({
                      userId: request.userId,
                      modelId: model.id,
                      binding: "prefix_bound",
                      at: Date.now()
                    })
                  ).pipe(Effect.ignore)
                }
                bindingMode = "strip"
                offer({
                  type: "retrying",
                  attempt: n + 1,
                  maxRetries: 1,
                  delayMs: 0,
                  error,
                  notice: "Earlier thinking was refused. Trying once without it."
                })
                continue
              }
              if (
                !compatibilityError &&
                request.context.tools?.length &&
                hasRetryShim(
                  registry.shims.list(),
                  { kind: prepared.kind.id, provider: prepared.provider, api: prepared.api, model: model.key },
                  error
                )
              ) {
                compatibilityError = error
                continue
              }
              if (error.reason === "rate_limited" && error.retryAfterMs !== null) {
                limiter.pause(prepared.connection.id, error.retryAfterMs)
              }
              const delayMs =
                error.retryAfterMs ?? Math.min(policy.baseDelayMs * 2 ** transientRetries, policy.maxDelayMs)
              const retry =
                RETRYABLE.has(error.reason) &&
                !error.afterTokens &&
                transientRetries < policy.maxRetries &&
                delayMs <= policy.maxDelayMs
              if (!retry) return yield* error
              transientRetries++
              offer({ type: "retrying", attempt: transientRetries, maxRetries: policy.maxRetries, delayMs, error })
              // A pause set by this error is waited out (and announced) before the next attempt.
              if (!limiter.isPaused(prepared.connection.id) || error.retryAfterMs === null) {
                yield* Effect.sleep(delayMs)
              }
            }
          }).pipe(
            // The stream ends on every exit: typed failures go through the queue, and a
            // defect becomes a typed error instead of leaving the stream open forever.
            Effect.catchCause((cause) => {
              const failure = Cause.findErrorOption(cause)
              if (failure._tag === "Some") return Queue.fail(queue, failure.value)
              if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
              return Effect.logError("provider stream defect", Cause.pretty(cause)).pipe(
                Effect.andThen(Queue.fail(queue, providerError("unknown", "the request failed unexpectedly")))
              )
            })
          )
        )

      // --- Connection checks ----------------------------------------------------------

      /** The model list part of a check, with the route it took and how long it took. */
      const checkList = (prepared: Prepared, gated = true) =>
        Effect.gen(function* () {
          let route: string | null = null
          const started = Date.now()
          const catalog = prepared.kind.listsCatalog === true
          return yield* listModels(prepared, (d) => (route = d), gated).pipe(
            Effect.timeoutOrElse({
              duration: TEST_TIMEOUT_MS,
              orElse: () => Effect.fail(providerError("network", `no answer in ${TEST_TIMEOUT_MS / 1000} s`))
            }),
            Effect.map((listed) => {
              const selectable = prepared.kind.imageOnly ? listed : listed.filter((m) => m.upstream.imageOnly !== true)
              return {
                ok: true,
                // A catalog is built in: nothing was sent to list it.
                detail: `${listed.length} ${listed.length === 1 ? "model" : "models"} ${catalog ? "in the built-in list" : "listed"}`,
                route,
                models: listed.length as number | null,
                reason: null as ProviderErrorReason | null,
                status: null as number | null,
                modelKeys: selectable.slice(0, TEST_MODEL_KEYS).map((model) => model.key) as ReadonlyArray<string>,
                ms: Date.now() - started,
                catalog,
                listed
              }
            }),
            Effect.catch((error: ProviderError) =>
              Effect.succeed({
                ok: false,
                detail: error.message,
                route,
                models: null,
                reason: error.reason,
                status: error.status,
                modelKeys: [],
                ms: Date.now() - started,
                catalog,
                listed: [] as ReadonlyArray<ListedModel>
              })
            )
          )
        })

      const testResult = (
        { listed: _listed, ...list }: Effect.Success<ReturnType<typeof checkList>>,
        reply: TestReply | null
      ): TestResult => ({ ...list, ok: list.ok && (reply?.ok ?? true), reply })

      const replyOf = (
        prepared: Prepared,
        model: string,
        started: number,
        route: string | null,
        text: string,
        error: ProviderError | null
      ): TestReply => {
        // A reply cut off at the tiny limit still answered.
        const failed = error !== null && error.reason !== "length_cutoff" ? error : null
        return {
          model,
          ok: failed === null,
          text: prepared.scrub(text).trim().slice(0, TEST_REPLY_CHARS),
          ms: Date.now() - started,
          route,
          reason: failed?.reason ?? null,
          status: failed?.status ?? null,
          detail: failed === null ? null : prepared.scrub(failed.message).slice(0, 500)
        }
      }

      const testContext = (): PiContext => ({
        messages: [{ role: "user", content: TEST_PROMPT, timestamp: Date.now() }]
      })

      const testConnection: ProvidersShape["testConnection"] = (userId, connectionId, modelId = null) =>
        Effect.gen(function* () {
          const prepared = yield* prepare(userId, connectionId)
          const list = yield* checkList(prepared)
          if (modelId === null) return testResult(list, null)
          const model = yield* fromStorage(reader.GetModel({ userId, modelId }))
          if (model.connectionId !== connectionId)
            return yield* providerError("unusable", "that model belongs to another connection")
          // The real request path, recorded like any other request on the connection.
          const started = Date.now()
          let route: string | null = null
          let text = ""
          const error = yield* stream({
            userId,
            connectionId,
            modelId,
            context: testContext(),
            options: { maxTokens: TEST_MAX_TOKENS, cacheRetention: "none" },
            attribution: { purpose: "test" }
          }).pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                if (event.type === "text") text += event.delta
                if (event.type === "route") route = event.description
              })
            ),
            Effect.timeoutOrElse({
              duration: TEST_TIMEOUT_MS,
              orElse: () => Effect.fail(providerError("no_response", `no answer in ${TEST_TIMEOUT_MS / 1000} s`))
            }),
            Effect.as<ProviderError | null>(null),
            Effect.catch((failure) =>
              Effect.succeed(
                failure instanceof ProviderError ? failure : providerError("unknown", "the request failed")
              )
            )
          )
          return testResult(list, replyOf(prepared, model.key, started, route, text, error))
        })

      /** Where a connection as `createConnection` would make it points, or why it can't be made. */
      const draftTarget = (
        providerId: string | undefined,
        kind: ProviderKind,
        settings: Pick<ConnectionSettings, "baseUrl" | "providerSettings">
      ) =>
        Effect.gen(function* () {
          const entry = registry.kinds.get(kind)
          if (!entry) return yield* providerError("bad_request", `unknown provider kind "${kind}"`)
          const named = providerId === undefined ? undefined : registry.providers.get(providerId)
          if (providerId !== undefined && !named)
            return yield* providerError("bad_request", `unknown provider "${providerId}"`)
          const provider = named ?? findProvider(registry.providers.list(), null, kind, settings.baseUrl)
          if (named && !named.apis.some((api) => api.id === kind) && !(named.defaultFor?.includes(kind) ?? false)) {
            return yield* providerError("bad_request", `${named.label} doesn't offer the API type "${kind}"`)
          }
          const baseUrl = settings.baseUrl ?? defaultBaseUrl(provider, entry, settings.providerSettings)
          if (baseUrl === null) return yield* providerError("bad_request", "enter the server's base URL")
          return { entry, provider, baseUrl }
        })

      /**
       * One short message on a draft connection: pi-ai's adapter with the registered transforms
       * and shims, as a reply would be sent, but with no retries and nothing recorded (there is
       * no connection to record it on).
       */
      const draftReply = (rawPrepared: Prepared, key: string, listed: ReadonlyArray<ListedModel>) =>
        Effect.gen(function* () {
          const started = Date.now()
          let route: string | null = null
          let text = ""
          const seen = { status: null as number | null, retryAfterMs: null as number | null }
          const done = (error: ProviderError | null) => replyOf(rawPrepared, key, started, route, text, error)
          if (rawPrepared.kind.decide)
            return done(providerError("unusable", "this API type answers decision questions only"))
          if (rawPrepared.kind.imageOnly) return done(providerError("unusable", "this API type generates images only"))
          const [described] = yield* describeModels(
            rawPrepared.kind,
            rawPrepared.provider,
            [listed.find((model) => model.key === key) ?? { key, upstream: {} }],
            rawPrepared.baseUrl
          )
          const rawModel = new Model({
            id: uuidv7() as ModelId,
            connectionId: rawPrepared.connection.id,
            key,
            source: "fetched",
            upstream: described?.upstream ?? {},
            overrides: {},
            hidden: false,
            fetchedAt: started,
            missingSince: null,
            rowVersion: 0
          })
          const prepared = prepareForModel(rawPrepared, rawModel)
          const model = modelWithRuntimeShims(prepared, rawModel)
          if (isImageOnlyModel(model))
            return done(providerError("unusable", `${key} generates images only; choose a chat model to test replies`))
          const effective = resolveModel(key, model.upstream, {}, prepared.connection.compat, prepared.settings, {
            ...prepared.connection,
            provider: prepared.provider
          })
          const built = yield* Effect.tryPromise({
            try: () => buildPiModel(prepared, model, effective, registry.thinkingBindings.list(), false),
            catch: (error) => providerError("unknown", `could not prepare the model: ${String(error)}`)
          }).pipe(Effect.result)
          if (built._tag === "Failure") return done(built.failure)
          const piModel = built.success
          const context = testContext()
          const target: RequestTarget = {
            kind: prepared.kind.id,
            api: prepared.api,
            provider: prepared.provider,
            model: key
          }
          const transforms = registry.transforms.list().filter((t) => t.appliesTo(target))
          let refusal: string | null = null
          const send = fetchFor(prepared, (description) => (route = description))
          const routed: typeof fetch = (input, init) =>
            send(input, init).catch((error: unknown) => {
              if (error instanceof RedirectRefused || error instanceof AddressRefused) refusal = error.message
              throw error
            })
          const failed = (errorMessage: string): AssistantMessage => ({
            role: "assistant",
            content: [],
            api: prepared.api,
            provider: piModel.provider,
            model: key,
            usage: emptyUsage(),
            stopReason: "error",
            errorMessage,
            timestamp: Date.now()
          })
          const message = yield* Effect.tryPromise({
            try: async (signal) => {
              const events = prepared.kind.streams.streamSimple(piModel, normalizeContext(context), {
                apiKey: prepared.kind.transport ? TRANSPORT_AUTH : (prepared.apiKey ?? "no-key"),
                env: {},
                maxRetries: 0,
                signal,
                headers: prepared.headers,
                maxTokens: TEST_MAX_TOKENS,
                cacheRetention: "none",
                ...(prepared.kind.acceptsFetch
                  ? {
                      fetch: prepared.kind.transport
                        ? prepared.kind.transport(routed, {
                            apiKey: prepared.apiKey,
                            baseUrl: prepared.baseUrl,
                            settings: prepared.settings,
                            aside: routed
                          })
                        : routed
                    }
                  : {}),
                onResponse: (response) => {
                  seen.status = response.status
                  seen.retryAfterMs = parseRetryAfter(response.headers["retry-after"])
                },
                onPayload: (payload: unknown) => {
                  const transformed = transforms.reduce(
                    (current, t) =>
                      t.transform(current, {
                        target,
                        messages: context.messages,
                        breakpoints: [],
                        cacheLayout: effective.cacheLayout.value,
                        cacheRetention: "none",
                        settings: prepared.settings
                      }),
                    payload as Record<string, unknown>
                  )
                  return Promise.resolve(applyShims(registry.shims.list(), transformed, target).payload)
                }
              })
              for await (const event of events) if (event.type === "text_delta") text += event.delta
              return await events.result()
            },
            catch: (thrown) => thrown
          }).pipe(
            Effect.catch((thrown) => Effect.succeed(failed(thrown instanceof Error ? thrown.message : String(thrown)))),
            Effect.timeoutOrElse({
              duration: TEST_TIMEOUT_MS,
              orElse: () => Effect.succeed(failed(`no answer in ${TEST_TIMEOUT_MS / 1000} s`))
            })
          )
          return done(
            refusal === null
              ? classify(message, { ...seen, category: null }, undefined, text !== "", true)
              : providerError("unusable", refusal)
          )
        })

      const testDraft: ProvidersShape["testDraft"] = (input) =>
        Effect.gen(function* () {
          const { entry, provider } = yield* draftTarget(input.provider, input.kind, input.settings)
          const key = typedKey(input.apiKey)
          let credential: ConnectionForRequest["credential"] = null
          let credentialName: string | null = null
          if (key === null && input.credentialId) {
            const saved = (yield* fromStorage(reader.ListCredentials({ userId: input.userId }))).find(
              (entry) => entry.id === input.credentialId
            )
            if (!saved) return yield* providerError("unusable", "that saved key no longer exists")
            const { keyEnc } = yield* fromStorage(
              reader.ResolveCredential({ userId: input.userId, credentialId: saved.id })
            )
            credential = { id: saved.id, keyEnc }
            credentialName = saved.name
          }
          const now = Date.now()
          // The connection `createConnection` would store, held only for this check.
          const connection = new Connection({
            id: uuidv7() as ConnectionId,
            name: input.settings.name.trim() || "New connection",
            provider: provider?.id ?? "",
            providerSettings: input.settings.providerSettings
              ? providerChanges(provider, input.settings.providerSettings)
              : {},
            kind: input.kind,
            api: entry.api,
            baseUrl: input.settings.baseUrl,
            credentialId: credential?.id ?? null,
            credentialName,
            hasKey: key !== null || credential !== null,
            keyHint: null,
            headerNames: [],
            compat: input.settings.compat,
            cacheTtlS: input.settings.cacheTtlS,
            maxConcurrent: input.settings.maxConcurrent,
            proxyMode: "inherit",
            presetOverrideRefId: null,
            disabled: false,
            rowVersion: 0,
            createdAt: now,
            updatedAt: now
          })
          const prepared = yield* prepareResolved(
            new ConnectionForRequest({
              connection,
              credential,
              headersEnc: null,
              proxyUrlEnc: null,
              accessTokenEnc: null,
              ownerRole: input.role
            }),
            key
          )
          const list = yield* checkList(prepared, false)
          const model = input.model?.trim() || null
          return testResult(list, model === null ? null : yield* draftReply(prepared, model, list.listed))
        })

      const decide: ProvidersShape["decide"] = (request) =>
        Effect.gen(function* () {
          const auto = yield* AutoRequestGuard
          const prepared = yield* prepare(request.userId, request.connectionId)
          if (prepared.connection.disabled)
            return yield* providerError(
              "unusable",
              `${prepared.connection.name} is disabled; re-enable it in Settings → Connections or pick another model`
            )
          const wire = prepared.kind.decide
          if (!wire)
            return yield* providerError("unusable", `${prepared.connection.name} doesn't answer decision questions`)
          const model = yield* fromStorage(reader.GetModel({ userId: request.userId, modelId: request.modelId }))
          if (model.connectionId !== prepared.connection.id)
            return yield* providerError("unusable", "that model belongs to another connection")
          const pricing = {
            settings: yield* fromStorage(reader.GetCostSettings({ userId: request.userId })),
            kind: prepared.kind.id,
            connectionId: prepared.connection.id,
            model: model.key
          }
          const body = { model: model.key, state: request.state, questions: request.questions }
          const requestId = uuidv7() as LlmRequestId
          const target = { kind: prepared.kind.id, api: prepared.api, model: model.key }
          return yield* limiter
            .withSlot(
              prepared.connection.id,
              limitsOf(prepared),
              () =>
                Effect.gen(function* () {
                  yield* authorizeAuto(request.userId, auto)
                  const allowed = yield* fromStorage(
                    writer.OpenLlmRequest({
                      userId: request.userId,
                      request: {
                        id: requestId,
                        connectionId: prepared.connection.id,
                        modelId: model.id,
                        chatId: request.attribution.chatId,
                        rolloutId: request.attribution.rolloutId,
                        versionId: request.attribution.versionId ?? null,
                        purpose: "decision",
                        ...(request.attribution.summaryStageToken
                          ? { summaryStageToken: request.attribution.summaryStageToken }
                          : {}),
                        api: prepared.api,
                        provider: prepared.kind.piProvider,
                        modelKey: model.key,
                        startedAt: Date.now(),
                        reservation: {
                          tokens: Buffer.byteLength(JSON.stringify(body), "utf8") + 256,
                          cost: null,
                          currency: null
                        }
                      }
                    })
                  )
                  if (!allowed)
                    return yield* providerError("budget_held", "The decision request is held at its approved limit.")
                  const close = (
                    outcome: {
                      readonly status: "complete" | "failed" | "aborted"
                      readonly error: ProviderError | null
                    },
                    usage: ReturnType<typeof readDecisionUsage>,
                    servedModel: string | null,
                    rawUsage: unknown
                  ) =>
                    Effect.gen(function* () {
                      const counts: TokenCounts = {
                        inputUncached: usage.inputTokens,
                        cacheRead: usage.inputTokens === null ? null : 0,
                        cacheWrite: usage.inputTokens === null ? null : 0,
                        cacheWriteLong: usage.inputTokens === null ? null : 0,
                        output: usage.outputTokens,
                        reasoning: null
                      }
                      const capture: Capture = {
                        ...emptyCapture(),
                        reportedCost: usage.cost,
                        rawUsage: rawUsage as never
                      }
                      const sources = sourcesOf(prepared, model)
                      const cost = costOf(registry.costs.list(), target, {
                        counts,
                        pricing,
                        capture,
                        price: firstPrice(sources),
                        sources
                      })
                      yield* writer
                        .CloseLlmRequest({
                          userId: request.userId,
                          request: {
                            id: requestId,
                            status: outcome.status,
                            endedAt: Date.now(),
                            firstTokenAt: null,
                            responseModel: servedModel === null ? null : prepared.scrub(servedModel).slice(0, 256),
                            upstream: null,
                            counts,
                            usageSource:
                              usage.inputTokens === null && usage.outputTokens === null ? "none" : "reported",
                            rawUsage: rawUsage ?? null,
                            reportedCost: usage.cost,
                            cost,
                            error:
                              outcome.error === null
                                ? null
                                : {
                                    reason: outcome.error.reason,
                                    message: outcome.error.message,
                                    status: outcome.error.status
                                  }
                          }
                        })
                        .pipe(Effect.catch((e) => Effect.logError(`could not close ledger row ${requestId}`, e)))
                      return { counts, cost }
                    })
                  const none = readDecisionUsage(null)
                  const sent = yield* Effect.tryPromise({
                    try: (signal) =>
                      wire.decide({
                        baseUrl: prepared.baseUrl,
                        apiKey: prepared.apiKey,
                        headers: prepared.headers,
                        fetch: async (input, init) => {
                          const configuration = await runProviderEffect(authorizeAuto(request.userId, auto), {
                            signal
                          })
                          if (configuration !== null && configuration !== autoConfigurationStamp())
                            throw new Error(autoChanged().message)
                          return fetchFor(prepared, () => {})(input, init)
                        },
                        body,
                        signal
                      }),
                    catch: (error) =>
                      scrubbed(
                        prepared,
                        error instanceof RedirectRefused || error instanceof AddressRefused
                          ? providerError("unusable", error.message)
                          : providerError("network", error instanceof Error ? error.message : String(error))
                      )
                  }).pipe(
                    Effect.onExit((exit) =>
                      Exit.isSuccess(exit)
                        ? Effect.void
                        : close(
                            Cause.hasInterruptsOnly(exit.cause)
                              ? { status: "aborted", error: providerError("aborted", "stopped") }
                              : {
                                  status: "failed",
                                  error: Option.getOrElse(Cause.findErrorOption(exit.cause), () =>
                                    providerError("unknown", "the request failed")
                                  )
                                },
                            none,
                            null,
                            null
                          ).pipe(Effect.asVoid)
                    )
                  )
                  const envelope = unwrapEnvelope(sent.body)
                  const usage = readDecisionUsage(envelope["usage"])
                  const servedModel = typeof envelope["model"] === "string" ? envelope["model"] : null
                  if (sent.status < 200 || sent.status >= 300) {
                    if (sent.status === 429 && sent.retryAfterMs !== null) {
                      limiter.pause(prepared.connection.id, sent.retryAfterMs)
                    }
                    const reason =
                      sent.status === 401 || sent.status === 403
                        ? "auth"
                        : sent.status === 429
                          ? "rate_limited"
                          : sent.status === 503 || sent.status === 529
                            ? "overloaded"
                            : sent.status >= 400 && sent.status < 500
                              ? "bad_request"
                              : "unknown"
                    const error = scrubbed(
                      prepared,
                      providerError(reason, `HTTP ${sent.status}${sent.detail ? `: ${sent.detail}` : ""}`, {
                        status: sent.status,
                        retryAfterMs: sent.retryAfterMs
                      })
                    )
                    yield* close({ status: "failed", error }, usage, servedModel, envelope["usage"] ?? null)
                    return yield* error
                  }
                  // A 2xx was billed whatever its answers say: the ledger matches the provider's invoice.
                  const { counts, cost } = yield* close(
                    { status: "complete", error: null },
                    usage,
                    servedModel,
                    envelope["usage"] ?? null
                  )
                  return { requestId, answers: envelope["answers"], servedModel, counts, cost }
                }),
              { kind: "inference", maxPauseMs: policy.maxDelayMs }
            )
            .pipe(Effect.mapError((error) => (error._tag === "ConnectionPausedError" ? pauseError(error) : error)))
        })

      const estimateCost: ProvidersShape["estimateCost"] = (userId, connectionId, modelId, counts) =>
        Effect.gen(function* () {
          const connection = yield* fromStorage(reader.GetConnection({ userId, connectionId }))
          const model = yield* fromStorage(reader.GetModel({ userId, modelId }))
          if (model.connectionId !== connection.id) return null
          const kind = registry.kinds.get(connection.kind)
          const sources = kind
            ? sourcesOf(
                { kind, settings: resolveProviderSettings(providerOf(connection), connection.providerSettings) },
                model
              )
            : null
          return costOf(
            registry.costs.list(),
            { kind: connection.kind, api: connection.api, model: model.key },
            {
              counts,
              pricing: {
                settings: yield* fromStorage(reader.GetCostSettings({ userId })),
                kind: connection.kind,
                connectionId,
                model: model.key
              },
              capture: emptyCapture(),
              price: sources ? firstPrice(sources) : modelPrice(model),
              ...(sources ? { sources } : {})
            },
            true
          )
        })

      const estimateNextCost: ProvidersShape["estimateNextCost"] = ({
        userId,
        connectionId,
        modelId,
        totalTokens,
        warmPrefixTokens,
        isWarm
      }) =>
        Effect.gen(function* () {
          if (totalTokens <= 0) return null
          const connection = yield* reader.GetConnection({ userId, connectionId })
          const model = yield* reader.GetModel({ userId, modelId })
          if (model.connectionId !== connection.id) return null
          const kind = registry.kinds.get(connection.kind)
          const settings = resolveProviderSettings(providerOf(connection), connection.providerSettings)
          const unoServing = isUnoRouterTarget({
            provider: connection.provider,
            kind: connection.kind,
            baseUrl:
              connection.baseUrl ??
              (kind ? defaultBaseUrl(providerOf(connection), kind, connection.providerSettings) : null)
          })
            ? unoRouterServingPrice(connectionId, model.key)
            : null
          const baseSources = kind ? sourcesOf({ kind, settings }, model) : null
          const sources =
            unoServing && baseSources
              ? { ...baseSources, list: { price: unoServing.price, fetchedAt: now(), endpoints: true } }
              : baseSources
          const price = unoServing?.price ?? (sources ? firstPrice(sources) : modelPrice(model))
          const costSettings = yield* reader.GetCostSettings({ userId })
          const pricing = {
            settings: costSettings,
            kind: connection.kind,
            connectionId,
            model: model.key
          }
          const target = { kind: connection.kind, api: connection.api, model: model.key }
          const compute = (inputUncached: number, cacheRead: number) =>
            costOf(
              registry.costs.list(),
              target,
              {
                counts: {
                  inputUncached,
                  cacheRead: cacheRead > 0 ? cacheRead : 0,
                  cacheWrite: 0,
                  cacheWriteLong: 0,
                  output: 0,
                  reasoning: 0
                },
                pricing,
                capture: emptyCapture(),
                price: price ?? null,
                ...(sources ? { sources } : {})
              },
              true
            )
          const cold = compute(totalTokens, 0)
          if (!cold) return null
          const cached = isWarm ? Math.max(0, Math.min(totalTokens, warmPrefixTokens)) : 0
          const uncached = Math.max(0, totalTokens - cached)
          const warmCost = cached > 0 ? compute(uncached, cached) : cold
          const inputAmount = warmCost ? warmCost.amount : cold.amount
          const effectiveInputRate = cold.rates?.input ?? price?.input ?? 0
          const effectiveOutputRate = cold.rates?.output ?? price?.output ?? 0
          const listInputRate = model.upstream.originalPrice?.input ?? null
          const discountPct =
            unoServing?.discountPct ??
            (listInputRate !== null && listInputRate > 0 && effectiveInputRate < listInputRate
              ? Math.round(((listInputRate - effectiveInputRate) / listInputRate) * 100)
              : null)
          const openRouterPin = isOpenRouterTarget(connection)
            ? pinnedRoute(
                mergeOpenRouterRouting(
                  settings.routing,
                  { ...model.upstream.settings, ...model.overrides.settings }.routing
                ).wire
              )
            : null
          return {
            input: inputAmount,
            coldInput: cold.amount,
            currency: cold.currency,
            inputRate: effectiveInputRate,
            outputRate: effectiveOutputRate,
            cacheReadRate: cold.rates?.read ?? price?.cacheRead ?? null,
            cacheWriteRate: cold.rates?.write ?? price?.cacheWrite ?? null,
            listInputRate,
            discountPct,
            servingRoute: unoServing?.group ?? openRouterPin ?? null,
            warm: cached > 0 && warmCost !== null && warmCost.amount < cold.amount
          } satisfies NextCostEstimate
        }).pipe(Effect.catch(() => Effect.succeed(null)))

      const boundRatesOf: ProvidersShape["boundRates"] = (userId, connectionId, modelId) =>
        Effect.gen(function* () {
          const connection = yield* fromStorage(reader.GetConnection({ userId, connectionId }))
          const model = yield* fromStorage(reader.GetModel({ userId, modelId }))
          const kind = registry.kinds.get(connection.kind)
          if (model.connectionId !== connection.id || !kind) return null
          // As a dispatch bounds it (`open` in `attempt`), at a size that reaches every tier.
          const sources = sourcesOf(
            { kind, settings: resolveProviderSettings(providerOf(connection), connection.providerSettings) },
            model
          )
          const pricing = {
            settings: yield* fromStorage(reader.GetCostSettings({ userId })),
            kind: connection.kind,
            connectionId,
            model: model.key
          }
          return boundRates(
            admissionBound(
              registry.costs.list(),
              { kind: connection.kind, api: connection.api, model: model.key },
              { pricing, price: firstPrice(sources), sources },
              { inputTokens: 1_000_000, outputTokens: 1_000_000 }
            )
          )
        })

      /**
       * Where a count goes: the chat's own connection, or the one the user chose to count with
       * (`via`), whose model of the same name is asked (`countingModel.ts`). Local counters
       * apply by the chat's connection and never send anything.
       */
      const countingTargets = (
        userId: UserId,
        connectionId: ConnectionId,
        modelKey: string,
        via: ConnectionId | null
      ) =>
        Effect.gen(function* () {
          const own = yield* prepare(userId, connectionId)
          const ownTarget = {
            kind: own.kind.id,
            provider: own.provider,
            api: own.api,
            model: modelKey,
            baseUrl: own.baseUrl
          }
          if (via === null || via === connectionId)
            return {
              own,
              ownTarget,
              remote: via === null || own.connection.disabled ? null : { prepared: own, target: ownTarget }
            }
          const other = yield* prepare(userId, via)
          if (other.connection.disabled) return { own, ownTarget, remote: null }
          const listed = yield* fromStorage(reader.ListModels({ userId, connectionId: via, includeHidden: true }))
          const model = countingModelKey(
            modelKey,
            listed.map((m) => m.key)
          )
          return {
            own,
            ownTarget,
            remote: {
              prepared: other,
              target: {
                kind: other.kind.id,
                provider: other.provider,
                api: other.api,
                model,
                baseUrl: other.baseUrl
              }
            }
          }
        })

      const countImageTokens: ProvidersShape["countImageTokens"] = ({
        userId,
        connectionId,
        modelKey,
        image,
        detail,
        via
      }) =>
        Effect.gen(function* () {
          const { own, ownTarget, remote } = yield* countingTargets(userId, connectionId, modelKey, via)
          const counters = registry.imageCounters.list().toReversed()
          const local = counters.find((c) => !c.remote && c.appliesTo(ownTarget))
          const sent = remote ? counters.find((c) => c.remote && c.appliesTo(remote.target)) : undefined
          const chosen = local
            ? { counter: local, prepared: own, model: modelKey }
            : remote && sent
              ? { counter: sent, prepared: remote.prepared, model: remote.target.model }
              : null
          if (!chosen) return null
          const { counter, prepared, model } = chosen
          return yield* withGatedFetch(
            prepared,
            () => {},
            (fetch) =>
              counter.count({
                baseUrl: prepared.baseUrl,
                apiKey: prepared.apiKey,
                headers: prepared.headers,
                fetch,
                scrub: prepared.scrub,
                model,
                image,
                detail
              })
          ).pipe(Effect.mapError((error) => providerError("unknown", prepared.scrub(error.message))))
        })

      const countTextTokens: ProvidersShape["countTextTokens"] = ({
        userId,
        connectionId,
        modelKey,
        texts,
        encode,
        via
      }) =>
        Effect.gen(function* () {
          const { own, ownTarget, remote } = yield* countingTargets(userId, connectionId, modelKey, via)
          const counters = registry.textCounters.list().toReversed()
          const onOwn = counters.filter((c) => c.appliesTo(ownTarget))
          const local = onOwn.find((c) => !c.remote)
          // The connection's own provider keeps the registry's order; another connection is
          // asked only where nothing local applies.
          const sent =
            remote && remote.prepared !== own ? counters.find((c) => c.remote && c.appliesTo(remote.target)) : undefined
          const chosen =
            remote && remote.prepared === own && onOwn[0]
              ? { counter: onOwn[0], prepared: own, model: modelKey }
              : local
                ? { counter: local, prepared: own, model: modelKey }
                : remote && sent
                  ? { counter: sent, prepared: remote.prepared, model: remote.target.model }
                  : null
          if (!chosen) return onOwn[0] ? { optIn: onOwn[0].label(modelKey) } : null
          const { counter, prepared, model } = chosen
          const counts = yield* withGatedFetch(
            prepared,
            () => {},
            (fetch) =>
              counter.count({
                baseUrl: prepared.baseUrl,
                apiKey: prepared.apiKey,
                headers: prepared.headers,
                fetch,
                scrub: prepared.scrub,
                model,
                texts,
                encode
              })
          ).pipe(Effect.mapError((error) => providerError("unknown", prepared.scrub(error.message))))
          const label = counter.label(model)
          return {
            counts,
            id: counter.id,
            label: prepared === own ? label : `${label}, through ${prepared.connection.name}`
          }
        })

      const generateImage: ProvidersShape["generateImage"] = (request) =>
        Effect.gen(function* () {
          const prepared = yield* prepare(request.userId, request.connectionId)
          if (prepared.connection.disabled)
            return yield* providerError(
              "unusable",
              `${prepared.connection.name} is disabled; re-enable it in Settings → Connections or pick another model`
            )
          if (prepared.settings.imageModelsDisabled)
            return yield* providerError(
              "unusable",
              `${prepared.connection.name} is disabled for image generation; enable it in Settings → Image models`
            )
          if (prepared.kind.decide)
            return yield* providerError(
              "unusable",
              `${prepared.connection.name} answers decision questions only; choose an image-capable connection`
            )
          const model = yield* fromStorage(reader.GetModel({ userId: request.userId, modelId: request.modelId }))
          if (model.connectionId !== prepared.connection.id)
            return yield* providerError("unusable", "that model belongs to another connection")
          const explicitWire = model.overrides.imageWire ?? model.upstream.imageWire
          if (!prepared.kind.imageCapable && !prepared.kind.imageOnly && !explicitWire)
            return yield* providerError(
              "unusable",
              `${prepared.connection.name} does not support image generation; choose an image-capable connection`
            )
          const effectiveApi = resolveEffectiveWireApi({
            provider: prepared.provider,
            kind: prepared.kind.id,
            api: prepared.api,
            key: model.key,
            wireApi: model.overrides.settings?.wireApi ?? model.upstream.settings?.wireApi,
            baseUrl: prepared.baseUrl,
            supportedEndpoints: model.upstream.supportedEndpoints
          })
          const wireKind = imageWireOf(model, prepared.kind.id, effectiveApi)
          const adapter = registry.imageGenerators.get(wireKind)
          if (!adapter)
            return yield* providerError("unusable", `No image generation adapter is available for ${wireKind}.`)
          const useRouterGoogleImage =
            (wireKind === "google-gemini" || wireKind === "google-imagen") &&
            (isUnoRouterPrepared(prepared) || isInferHubPrepared(prepared))
          const imageBaseUrl = useRouterGoogleImage
            ? wireBaseUrl(prepared.baseUrl, "google-generative-ai", prepared.kind.api)
            : prepared.baseUrl
          const imageHeaders =
            useRouterGoogleImage &&
            prepared.apiKey &&
            !Object.keys(prepared.headers).some((k) => k.toLowerCase() === "authorization")
              ? { ...prepared.headers, authorization: `Bearer ${prepared.apiKey}` }
              : prepared.headers
          const auto = request.attribution.auto ?? null
          if (auto !== null) yield* authorizeAuto(request.userId, auto)
          const requestId = uuidv7() as LlmRequestId
          const pricing = {
            settings: yield* fromStorage(reader.GetCostSettings({ userId: request.userId })),
            kind: prepared.kind.id,
            connectionId: prepared.connection.id,
            model: model.key
          }
          const target = { kind: prepared.kind.id, api: prepared.api, model: model.key }
          const sources = sourcesOf(prepared, model)
          const listPrice = firstPrice(sources)
          const reservedPerRequest = listPrice?.perRequest !== undefined ? listPrice.perRequest : null
          return yield* limiter
            .withSlot(
              prepared.connection.id,
              limitsOf(prepared),
              () =>
                Effect.gen(function* () {
                  const allowed = yield* fromStorage(
                    writer.OpenLlmRequest({
                      userId: request.userId,
                      request: {
                        id: requestId,
                        connectionId: prepared.connection.id,
                        modelId: model.id,
                        chatId: request.attribution.chatId,
                        rolloutId: request.attribution.rolloutId,
                        versionId: request.attribution.versionId ?? null,
                        purpose: "image_gen",
                        api: prepared.api,
                        provider: prepared.kind.piProvider,
                        modelKey: model.key,
                        startedAt: Date.now(),
                        reservation: {
                          tokens: 1024,
                          cost: reservedPerRequest,
                          currency: reservedPerRequest !== null ? (listPrice?.currency ?? "USD") : null
                        }
                      }
                    })
                  )
                  if (!allowed)
                    return yield* providerError("budget_held", "The image generation request is held at its limit.")

                  let route: RequestRoute | null = null
                  let closed = false
                  const closeLedger = (
                    status: "complete" | "failed" | "aborted",
                    error: ProviderError | null,
                    result?: ImageGenResult
                  ) =>
                    Effect.gen(function* () {
                      if (closed) return
                      closed = true
                      const emptyTokenCounts: TokenCounts = {
                        inputUncached: null,
                        output: null,
                        reasoning: null,
                        cacheRead: null,
                        cacheWrite: null,
                        cacheWriteLong: null
                      }
                      const zeroTokenCounts: TokenCounts = {
                        inputUncached: 0,
                        output: 0,
                        reasoning: 0,
                        cacheRead: 0,
                        cacheWrite: 0,
                        cacheWriteLong: 0
                      }
                      const reportedCostObj =
                        status === "complete" && result?.costUsd !== undefined && result.costUsd !== null
                          ? { amount: result.costUsd, currency: result.costCurrency ?? "USD" }
                          : null
                      // Only bill on completed requests; evaluate user/cost formulas with zeroed token counts
                      // so connection-scoped userCostFormula overrides keep precedence over reported & list prices.
                      const cost =
                        status !== "complete"
                          ? null
                          : (costOf(registry.costs.list(), target, {
                              counts: zeroTokenCounts,
                              pricing,
                              capture: { ...emptyCapture(), reportedCost: result?.costUsd ?? null },
                              price: listPrice,
                              sources
                            }) ??
                            (reportedCostObj !== null
                              ? { ...reportedCostObj, formula: "reported" }
                              : listPrice?.perRequest !== undefined
                                ? {
                                    amount: listPrice.perRequest,
                                    currency: listPrice.currency ?? "USD",
                                    formula: "per_request"
                                  }
                                : null))
                      yield* writer
                        .CloseLlmRequest({
                          userId: request.userId,
                          request: {
                            id: requestId,
                            status,
                            endedAt: Date.now(),
                            firstTokenAt: null,
                            responseModel: result?.responseModel
                              ? prepared.scrub(result.responseModel).slice(0, 256)
                              : null,
                            upstream: result?.upstream ? prepared.scrub(result.upstream).slice(0, 128) : null,
                            counts: emptyTokenCounts,
                            usageSource: reportedCostObj ? "reported" : "none",
                            rawUsage: null,
                            reportedCost: status === "complete" ? (result?.costUsd ?? null) : null,
                            cost,
                            route,
                            error:
                              error === null
                                ? null
                                : { reason: error.reason, message: error.message, status: error.status }
                          }
                        })
                        .pipe(Effect.catch((e) => Effect.logError(`could not close image ledger row ${requestId}`, e)))
                    })

                  const controller = new AbortController()
                  const timeoutMs = Math.max(30_000, Math.min(300_000, (prepared.settings.idleTimeoutS ?? 120) * 1000))
                  const timer = setTimeout(() => controller.abort(), timeoutMs)
                  const send = observePause(
                    prepared.connection.id,
                    "inference",
                    fetchFor(prepared, (_desc, r) => {
                      route = requestRoute(r)
                    })
                  )
                  const guardedFetch: typeof globalThis.fetch = async (input, init) => {
                    if (auto !== null) {
                      const configuration = await runProviderEffect(authorizeAuto(request.userId, auto), {
                        signal: controller.signal
                      })
                      if (configuration !== null && configuration !== autoConfigurationStamp()) {
                        throw new Error(autoChanged().message)
                      }
                    }
                    return send(input, init)
                  }
                  return yield* adapter
                    .generate({
                      baseUrl: imageBaseUrl,
                      apiKey: prepared.apiKey,
                      headers: imageHeaders,
                      fetch: guardedFetch,
                      fetchRemoteImage: fetchExternalImageBytes,
                      scrub: prepared.scrub,
                      request: { ...request.input, modelKey: model.key },
                      signal: controller.signal
                    })
                    .pipe(
                      Effect.mapError((err) =>
                        scrubbed(
                          prepared,
                          providerError(
                            err.reason === "auth"
                              ? "auth"
                              : err.reason === "rate_limit"
                                ? "rate_limited"
                                : err.reason === "unusable"
                                  ? "unusable"
                                  : err.reason === "network"
                                    ? "network"
                                    : err.reason === "bad_request"
                                      ? "bad_request"
                                      : "unknown",
                            err.message,
                            err.status !== null ? { status: err.status } : undefined
                          )
                        )
                      ),
                      Effect.onExit((exit) =>
                        Effect.sync(() => {
                          clearTimeout(timer)
                          if (Exit.isFailure(exit)) controller.abort()
                        }).pipe(
                          Effect.andThen(
                            Exit.isSuccess(exit)
                              ? closeLedger("complete", null, exit.value)
                              : Cause.hasInterruptsOnly(exit.cause)
                                ? closeLedger("aborted", providerError("aborted", "stopped"))
                                : closeLedger(
                                    "failed",
                                    Option.getOrElse(Cause.findErrorOption(exit.cause), () =>
                                      providerError("unknown", prepared.scrub(Cause.pretty(exit.cause)))
                                    )
                                  )
                          )
                        )
                      )
                    )
                }),
              { kind: "inference", maxPauseMs: policy.maxDelayMs }
            )
            .pipe(
              Effect.mapError((e) =>
                e._tag === "ConnectionPausedError"
                  ? pauseError(e)
                  : e._tag === "ProviderError" || e._tag === "ServerError"
                    ? e
                    : providerError("network", String(e))
              )
            )
        })

      const compact: ProvidersShape["compact"] = (req) =>
        Effect.gen(function* () {
          const [rawPrepared, model] = yield* Effect.all([
            prepare(req.userId, req.connectionId),
            fromStorage(reader.GetModel({ userId: req.userId, modelId: req.modelId }))
          ])
          if (model.connectionId !== rawPrepared.connection.id)
            return yield* providerError("unusable", "That model belongs to a different connection.")
          const prepared = prepareForModel(rawPrepared, model)
          const format = nativeCompactionFormat({
            kind: prepared.kind.id,
            provider: prepared.provider,
            api: prepared.api,
            key: model.key
          })
          if (!format)
            return yield* providerError(
              "bad_request",
              `Provider kind ${prepared.kind.id} (${prepared.api}) does not support native compaction.`
            )
          const effective = resolveModel(
            model.key,
            model.upstream,
            model.overrides,
            prepared.connection.compat,
            prepared.settings,
            { ...prepared.connection, provider: prepared.provider }
          )
          const scopeKey = compactionScopeKey({
            kind: prepared.kind.id,
            provider: prepared.provider,
            api: prepared.api,
            connectionId: prepared.connection.id,
            connectionRevision: prepared.connection.cacheRevision ?? null,
            key: model.key,
            route: compactionRouteOf(effective.settings)
          })
          const connectionStamp = createHash("sha256")
            .update(
              JSON.stringify([
                prepared.kind.id,
                prepared.provider,
                prepared.api,
                prepared.baseUrl,
                prepared.apiKey,
                prepared.headers,
                prepared.settings,
                model.overrides.settings?.routing ?? null,
                model.overrides.settings?.unorouter ?? null,
                model.overrides.settings?.inferhub ?? null,
                model.overrides.settings?.naga ?? null,
                null,
                null,
                null,
                null
              ])
            )
            .digest("hex")
          const pricing = {
            settings: yield* fromStorage(reader.GetCostSettings({ userId: req.userId })),
            kind: prepared.kind.id,
            connectionId: prepared.connection.id,
            model: model.key
          }
          const target = {
            kind: prepared.kind.id,
            api: prepared.api,
            provider: prepared.provider,
            model: model.key
          } satisfies RequestTarget & { readonly model: string }
          const requestId = uuidv7() as LlmRequestId
          return yield* limiter
            .withSlot(
              prepared.connection.id,
              limitsOf(prepared),
              () =>
                Effect.gen(function* () {
                  const compactRawEffort =
                    effective.reasoning.value === false ? undefined : effective.settings.samplers?.reasoning_effort
                  const compactReasoningLevel = isReasoningEffort(compactRawEffort) ? compactRawEffort : undefined
                  const compactTerms =
                    format === "anthropic_compaction"
                      ? replayTerms({
                          api: prepared.api,
                          kind: prepared.kind.id,
                          key: model.key,
                          ...(model.upstream.catalog ? { catalogKey: model.upstream.catalog.match } : {}),
                          thinkingBinding: effective.thinkingBinding.value
                        })
                      : null
                  const piModel =
                    req.context || format === "anthropic_compaction"
                      ? yield* Effect.tryPromise({
                          try: () =>
                            buildPiModel(
                              prepared,
                              model,
                              effective,
                              registry.thinkingBindings.list(),
                              compactReasoningLevel !== undefined
                            ),
                          catch: (error) =>
                            providerError("unknown", `could not prepare compaction model: ${String(error)}`)
                        })
                      : undefined
                  let serializedPayload: Record<string, unknown> = { ...(req.payload ?? {}) }
                  if (req.context && piModel) {
                    const captureModel =
                      format === "anthropic_compaction" &&
                      compactTerms?.prefix &&
                      (piModel.compat as { readonly supportsMidConvoEffort?: boolean } | undefined)
                        ?.supportsMidConvoEffort === true
                        ? ({ ...piModel, compat: { ...piModel.compat, supportsMidConvoEffort: false } } as PiModel<Api>)
                        : piModel
                    const CAPTURE_SENTINEL = Symbol("compact-payload-capture")
                    let captured: Record<string, unknown> | undefined
                    yield* Effect.tryPromise({
                      try: async () => {
                        const events = prepared.kind.streams.streamSimple(
                          captureModel,
                          normalizeContext(req.context!),
                          {
                            apiKey: TRANSPORT_AUTH,
                            env: {},
                            maxRetries: 0,
                            headers: prepared.headers,
                            onPayload: (payload: unknown) => {
                              captured = structuredClone(payload) as Record<string, unknown>
                              throw CAPTURE_SENTINEL
                            },
                            fetch: () => Promise.reject(CAPTURE_SENTINEL)
                          }
                        )
                        await events.result().catch((err: unknown) => {
                          if (err !== CAPTURE_SENTINEL && !captured) throw err
                        })
                      },
                      catch: (error) =>
                        providerError("bad_request", `Could not serialize compaction request: ${String(error)}`)
                    })
                    if (!captured) {
                      return yield* providerError(
                        "bad_request",
                        "Compaction request payload capture produced no wire body."
                      )
                    }
                    const initialBase = req.payload ? merged(captured, req.payload) : captured
                    const transforms = registry.transforms.list().filter((t) => t.appliesTo(target))
                    const transformed = transforms.reduce(
                      (current, t) =>
                        t.transform(current, {
                          target,
                          messages: req.context!.messages,
                          breakpoints: [],
                          cacheLayout: effective.cacheLayout.value,
                          ...(req.toolLoading ? { toolLoading: req.toolLoading } : {}),
                          settings: prepared.settings
                        }),
                      initialBase
                    )
                    const shimmed = applyShims(registry.shims.list(), transformed, target, undefined)
                    serializedPayload = limitImages(shimmed.payload, effective.maxImages.value)
                  }
                  const isCompactOpenRouter = isOpenRouterTarget({
                    provider: prepared.provider,
                    kind: prepared.kind.id,
                    baseUrl: prepared.baseUrl
                  })
                  const withPrior = req.priorCompaction
                    ? injectNativeCompaction(prepared.api, serializedPayload, req.priorCompaction, scopeKey, {
                        isOpenRouter: isCompactOpenRouter
                      })
                    : { payload: serializedPayload }
                  const wirePayload = withPrior.payload

                  const rawFetch = fetchFor(prepared, () => {})
                  const transportFetch = prepared.kind.transport
                    ? prepared.kind.transport(rawFetch, {
                        apiKey: prepared.apiKey,
                        baseUrl: prepared.baseUrl,
                        settings: prepared.settings,
                        aside: rawFetch
                      })
                    : rawFetch
                  const base = prepared.baseUrl.replace(/\/+$/, "")
                  const binding =
                    format === "anthropic_compaction"
                      ? registry.thinkingBindings.list().find((b) => b.appliesTo(target))
                      : undefined

                  const buildCompactionRequest = (compactBindingMode: "check" | "strip") => {
                    let url: string
                    let body: Record<string, unknown>
                    let coveredPrefixHash: string | null = null
                    let sentSignedThinking = false
                    const headers: Record<string, string> = {
                      ...prepared.headers,
                      "content-type": "application/json"
                    }
                    if (format === "anthropic_compaction") {
                      url = base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`
                      const piForceAdaptive = (
                        piModel?.compat as { readonly forceAdaptiveThinking?: boolean } | undefined
                      )?.forceAdaptiveThinking
                      const isAdaptive =
                        piForceAdaptive === true ||
                        (piForceAdaptive !== false &&
                          (claudeThinkingForm(model.key) !== null ||
                            (model.upstream.catalog?.match !== undefined &&
                              claudeThinkingForm(model.upstream.catalog.match) !== null)))
                      const compactThinkingLevels =
                        piModel?.thinkingLevelMap ??
                        (model.upstream.catalog?.match !== undefined
                          ? claudeThinkingDefaults("anthropic-messages", model.upstream.catalog.match)?.thinkingLevelMap
                          : undefined)
                      // Match normal requests' effort mapping so KV cache stays warm and unsupported
                      // raw levels (`minimal`, `xhigh` on 4.6) map identically to pi-ai.
                      const compactEffort =
                        compactReasoningLevel !== undefined && isAdaptive
                          ? mapClaudeThinkingLevelToEffort(compactReasoningLevel, compactThinkingLevels)
                          : undefined
                      const initialThinking =
                        effective.reasoning.value !== false &&
                        isAdaptive &&
                        (compactEffort !== undefined ||
                          claudeAlwaysOnThinking(model.key, model.upstream.catalog?.match))
                          ? { type: "adaptive", display: effective.settings.thinkingDisplay ?? "summarized" }
                          : undefined
                      // Explicit supported-field allowlist: never forward generation-only fields
                      // (`stop_sequences`, `temperature`, `top_p`, `top_k`, `output_config.format`).
                      let candidatePayload: Record<string, unknown> = {
                        model: model.key,
                        ...(wirePayload.system !== undefined ? { system: wirePayload.system } : {}),
                        ...(Array.isArray(wirePayload.tools) && wirePayload.tools.length > 0
                          ? { tools: wirePayload.tools }
                          : {}),
                        ...(wirePayload.tool_choice !== undefined &&
                        Array.isArray(wirePayload.tools) &&
                        wirePayload.tools.length > 0
                          ? { tool_choice: wirePayload.tool_choice }
                          : {}),
                        messages: Array.isArray(wirePayload.messages) ? wirePayload.messages : [],
                        ...(initialThinking !== undefined ? { thinking: initialThinking } : {}),
                        ...(Array.isArray(wirePayload.betas) ? { betas: wirePayload.betas } : {})
                      }
                      if (binding && req.context) {
                        const bound = bindThinking(binding, candidatePayload, {
                          context: req.context.messages,
                          connectionId: prepared.connection.id,
                          modelId: model.id,
                          connectionStamp,
                          mode: compactBindingMode,
                          terms: compactTerms!,
                          ...(withPrior.compactionPrefixes ? { compactionPrefixes: withPrior.compactionPrefixes } : {}),
                          ...(compactTerms!.prefix ? { run: true } : {})
                        })
                        candidatePayload = bound.payload
                        if (
                          compactTerms!.prefix &&
                          binding.dropOnMismatch &&
                          carriesSigned(binding, candidatePayload)
                        ) {
                          candidatePayload = binding.dropOnMismatch(candidatePayload)
                        }
                        sentSignedThinking = carriesSigned(binding, candidatePayload)
                      }
                      const { betas: candidateBetas, thinking: candidateThinking, ...preCompPayload } = candidatePayload
                      coveredPrefixHash = computeAnthropicCoveredPrefixHash(
                        preCompPayload,
                        {
                          connectionId: prepared.connection.id,
                          modelId: model.id,
                          connectionStamp
                        },
                        withPrior.compactionPrefixes
                      )
                      // Reserve room for thinking + compaction summary; Anthropic returns no
                      // compaction block if `max_tokens` is exhausted.
                      const explicitCompactMax =
                        typeof req.payload?.max_tokens === "number" && req.payload.max_tokens > 0
                          ? req.payload.max_tokens
                          : undefined
                      const compactMaxTokens = claudeCompactionMaxTokens({
                        key: model.key,
                        catalogKey: model.upstream.catalog?.match,
                        maxOutput: effective.maxOutput.value,
                        effort: compactEffort,
                        explicitMaxTokens: explicitCompactMax
                      })
                      body = {
                        ...preCompPayload,
                        ...(candidateThinking !== undefined ? { thinking: candidateThinking } : {}),
                        ...(compactEffort !== undefined ? { output_config: { effort: compactEffort } } : {}),
                        max_tokens: compactMaxTokens,
                        stream: false,
                        compaction: {
                          type: "summarize",
                          instructions: req.instructions
                        }
                      }
                      headers["anthropic-version"] = "2023-06-01"
                      const betaSet = new Set<string>()
                      const existingBeta = headers["anthropic-beta"]
                      if (existingBeta) {
                        for (const b of existingBeta.split(",")) {
                          const trimmed = b.trim()
                          if (trimmed) betaSet.add(trimmed)
                        }
                      }
                      if (Array.isArray(candidateBetas)) {
                        for (const b of candidateBetas) {
                          if (typeof b === "string" && b.trim()) betaSet.add(b.trim())
                        }
                      }
                      betaSet.add(ANTHROPIC_COMPACT_BETA)
                      headers["anthropic-beta"] = [...betaSet].join(",")
                      if (!prepared.kind.transport && prepared.apiKey) {
                        if (prepared.settings.auth === "bearer") headers["authorization"] = `Bearer ${prepared.apiKey}`
                        else headers["x-api-key"] = prepared.apiKey
                      }
                    } else {
                      url = base.endsWith("/responses") ? `${base}/compact` : `${base}/responses/compact`
                      const input = Array.isArray(wirePayload.input) ? wirePayload.input : []
                      // Per OpenAI's keep-prefix-unchanged guide, GPT-6.2+ carries static system
                      // instructions in `input[0]` and must omit top-level `instructions` on `/compact`.
                      const omitInstructions = supportsOpenAIEphemeralInstructions({
                        api: prepared.api,
                        key: model.key,
                        thinkingBinding: effective.thinkingBinding.value
                      })
                      const combinedInstructions = omitInstructions
                        ? ""
                        : [
                            typeof wirePayload.instructions === "string" ? wirePayload.instructions.trim() : "",
                            req.instructions.trim()
                          ]
                            .filter(Boolean)
                            .join("\n\n")
                      coveredPrefixHash = computeCoveredPrefixHash(
                        responsesBinding,
                        wirePayload,
                        {
                          connectionId: prepared.connection.id,
                          modelId: model.id,
                          connectionStamp
                        },
                        withPrior.compactionPrefixes
                      )
                      body = {
                        model: model.key,
                        input,
                        ...(combinedInstructions ? { instructions: combinedInstructions } : {})
                      }
                      if (!prepared.kind.transport && prepared.apiKey) {
                        headers["authorization"] = `Bearer ${prepared.apiKey}`
                      }
                    }
                    return { url, body, headers, coveredPrefixHash, sentSignedThinking }
                  }

                  let builtCompact = buildCompactionRequest("check")
                  const bodyJson = JSON.stringify(builtCompact.body)
                  const inputTokensEst = Math.min(Number.MAX_SAFE_INTEGER, Buffer.byteLength(bodyJson, "utf8") + 256)
                  const outputTokensEst =
                    typeof builtCompact.body.max_tokens === "number" &&
                    Number.isFinite(builtCompact.body.max_tokens) &&
                    builtCompact.body.max_tokens > 0
                      ? builtCompact.body.max_tokens
                      : 4096
                  const costSources = sourcesOf(prepared, model)
                  const bounding = admissionBound(
                    registry.costs.list(),
                    target,
                    { pricing, price: firstPrice(costSources), sources: costSources },
                    { inputTokens: inputTokensEst, outputTokens: outputTokensEst }
                  )
                  const bound = bounding?.(inputTokensEst, outputTokensEst) ?? null
                  const allowed = yield* fromStorage(
                    writer.OpenLlmRequest({
                      userId: req.userId,
                      request: {
                        id: requestId,
                        connectionId: prepared.connection.id,
                        modelId: model.id,
                        chatId: req.attribution.chatId,
                        rolloutId: req.attribution.rolloutId,
                        versionId: null,
                        purpose: "summarize",
                        ...(req.attribution.summaryStageToken
                          ? { summaryStageToken: req.attribution.summaryStageToken }
                          : {}),
                        api: prepared.api,
                        provider: prepared.kind.piProvider,
                        modelKey: model.key,
                        startedAt: Date.now(),
                        reservation: {
                          tokens: Math.min(Number.MAX_SAFE_INTEGER, inputTokensEst + outputTokensEst),
                          cost: bound?.amount ?? null,
                          currency: bound?.currency ?? null,
                          rates: boundRates(bounding)
                        }
                      }
                    })
                  )
                  if (!allowed)
                    return yield* providerError("budget_held", "The compaction request is held at its limit.")
                  const closeFailed = (
                    err: ProviderError,
                    billed?: { readonly counts: TokenCounts; readonly rawUsage: Record<string, unknown> }
                  ) => {
                    const failedCost = billed
                      ? costOf(registry.costs.list(), target, {
                          counts: billed.counts,
                          pricing,
                          capture: { ...emptyCapture(), rawUsage: billed.rawUsage },
                          price: firstPrice(costSources),
                          sources: costSources
                        })
                      : null
                    return fromStorage(
                      writer.CloseLlmRequest({
                        userId: req.userId,
                        request: {
                          id: requestId,
                          status: "failed",
                          firstTokenAt: null,
                          endedAt: Date.now(),
                          responseModel: null,
                          upstream: null,
                          counts: billed?.counts ?? {
                            inputUncached: null,
                            cacheRead: null,
                            cacheWrite: null,
                            cacheWriteLong: null,
                            output: null,
                            reasoning: null
                          },
                          usageSource: billed ? "reported" : "none",
                          rawUsage: billed?.rawUsage ?? null,
                          reportedCost: null,
                          cost: failedCost,
                          error: { class: err.reason, message: err.message }
                        }
                      })
                    ).pipe(Effect.ignore, Effect.andThen(Effect.fail(err)))
                  }

                  const sendCompaction = (built: typeof builtCompact) =>
                    Effect.gen(function* () {
                      const response = yield* Effect.tryPromise({
                        try: () =>
                          transportFetch(built.url, {
                            method: "POST",
                            headers: built.headers,
                            body: JSON.stringify(built.body)
                          }),
                        catch: (error) =>
                          providerError(
                            "network",
                            prepared.scrub(error instanceof Error ? error.message : String(error))
                          )
                      })
                      const rawText = yield* Effect.tryPromise({
                        try: () => response.text(),
                        catch: (error) =>
                          providerError(
                            "network",
                            prepared.scrub(error instanceof Error ? error.message : String(error))
                          )
                      })
                      return { response, rawText }
                    })

                  let sent = yield* sendCompaction(builtCompact).pipe(Effect.catch((err) => closeFailed(err)))
                  if (
                    !sent.response.ok &&
                    builtCompact.sentSignedThinking &&
                    refusesSigned({ status: sent.response.status, message: sent.rawText })
                  ) {
                    builtCompact = buildCompactionRequest("strip")
                    sent = yield* sendCompaction(builtCompact).pipe(Effect.catch((err) => closeFailed(err)))
                  }
                  const { response, rawText } = sent
                  const coveredPrefixHash = builtCompact.coveredPrefixHash
                  if (!response.ok) {
                    const err = providerError(
                      response.status === 401 || response.status === 403
                        ? "auth"
                        : response.status === 429
                          ? "rate_limited"
                          : "bad_request",
                      prepared.scrub(`Compaction failed (${response.status}): ${rawText.slice(0, 400)}`),
                      { status: response.status }
                    )
                    return yield* closeFailed(err)
                  }
                  let parsedJson: unknown
                  try {
                    parsedJson = JSON.parse(rawText)
                  } catch {
                    return yield* closeFailed(providerError("unknown", "Compaction response was not valid JSON."))
                  }
                  const parsed =
                    format === "anthropic_compaction"
                      ? parseAnthropicCompactionResponse(parsedJson)
                      : parseOpenAICompactionResponse(parsedJson)
                  if (!parsed) {
                    const obj = isPlain(parsedJson) ? parsedJson : null
                    const stopReason = typeof obj?.stop_reason === "string" ? obj.stop_reason : null
                    const rawUsage = isPlain(obj?.usage) ? obj.usage : null
                    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null)
                    const billed = rawUsage
                      ? {
                          counts: {
                            inputUncached: num(rawUsage.input_tokens),
                            cacheRead: num(rawUsage.cache_read_input_tokens),
                            cacheWrite: num(rawUsage.cache_creation_input_tokens),
                            cacheWriteLong: null,
                            output: num(rawUsage.output_tokens),
                            reasoning: null
                          } satisfies TokenCounts,
                          rawUsage
                        }
                      : undefined
                    return yield* closeFailed(
                      providerError(
                        "bad_request",
                        stopReason
                          ? `Provider compaction stopped with "${stopReason}" and did not include a valid ${format} block.`
                          : `Provider response did not include a valid ${format} block.`
                      ),
                      billed
                    )
                  }
                  const settledCost = costOf(registry.costs.list(), target, {
                    counts: parsed.counts,
                    pricing,
                    capture: { ...emptyCapture(), rawUsage: parsed.rawUsage },
                    price: firstPrice(costSources),
                    sources: costSources
                  })
                  const nowTs = Date.now()
                  yield* fromStorage(
                    writer.CloseLlmRequest({
                      userId: req.userId,
                      request: {
                        id: requestId,
                        status: "complete",
                        firstTokenAt: nowTs,
                        endedAt: nowTs,
                        responseModel: model.key,
                        upstream: null,
                        counts: parsed.counts,
                        usageSource:
                          parsed.counts.inputUncached !== null || parsed.counts.output !== null ? "reported" : "none",
                        rawUsage: parsed.rawUsage,
                        reportedCost: null,
                        cost: settledCost,
                        error: null
                      }
                    })
                  ).pipe(Effect.ignore)
                  return {
                    format: parsed.format,
                    scopeKey,
                    providerKind: prepared.kind.id,
                    contentText: parsed.contentText,
                    payloadJson: parsed.payloadJson,
                    coveredPrefixHash,
                    tokenCount: parsed.tokenCount,
                    inputTokens: parsed.inputTokens
                  }
                }),
              { kind: "inference", maxPauseMs: policy.maxDelayMs }
            )
            .pipe(Effect.mapError((error) => (error._tag === "ConnectionPausedError" ? pauseError(error) : error)))
        })

      return Providers.of({
        estimateCost,
        estimateNextCost,
        boundRates: boundRatesOf,
        countImageTokens,
        countTextTokens,
        decide,
        generateImage,
        compact,
        kinds: () =>
          registry.kinds.list().map(
            (entry) =>
              new ProviderKindInfo({
                id: entry.id,
                label: entry.label,
                api: entry.api,
                defaultBaseUrl: entry.defaultBaseUrl,
                keyOptional: entry.keyOptional,
                ...(entry.decide ? { decisions: true } : {}),
                ...(entry.imageOnly ? { imageOnly: true } : {}),
                ...(entry.imageCapable ? { imageCapable: true } : {})
              })
          ),
        providers: () =>
          registry.providers
            .list()
            .filter((provider) => provider.apis.some((api) => registry.kinds.get(api.id) !== undefined))
            .map(
              (provider) =>
                new ProviderInfo({
                  id: provider.id,
                  label: provider.label,
                  about: provider.about,
                  // Only the API types whose kinds are in effect (a plugin's may be gone).
                  apis: provider.apis.filter((api) => registry.kinds.get(api.id) !== undefined),
                  baseUrl: provider.baseUrl,
                  ...(provider.baseUrlExample ? { baseUrlExample: provider.baseUrlExample } : {}),
                  ...(provider.regionUrl ? { regionUrl: provider.regionUrl } : {}),
                  ...(provider.regionUrls ? { regionUrls: provider.regionUrls } : {}),
                  ...(provider.regionFormat ? { regionFormat: provider.regionFormat } : {}),
                  keyOptional: provider.keyOptional,
                  auth: provider.auth,
                  defaults: provider.defaults,
                  settings: provider.settings,
                  cacheLifetime: provider.cacheLifetime,
                  accounting: provider.accounting,
                  rules: providerRules(registry.shims.list(), provider.id),
                  ...(provider.decisions ? { decisions: true } : {}),
                  ...(provider.imageOnly ? { imageOnly: true } : {}),
                  ...(provider.imageCapable ? { imageCapable: true } : {})
                })
            ),
        createConnection,
        createCredential,
        replaceCredentialKey,
        setKey,
        setHeaders,
        setProxy,
        setAccessToken,
        getUnoRouterBalance,
        getUnoRouterModelHealth,
        getUnoRouterOverview,
        verifyUnoRouterGroup,
        resetRouteGuard,
        observeRefusal,
        observeDifferentialSuccess,
        unoRouterServingPrice,
        getInferHubBalance,
        getInferHubModelHealth,
        verifyInferHubRoute,
        getNagaBalance,
        getNagaModelHealth,
        verifyNagaModel,
        syncLimits: (connection) => Effect.sync(() => limiter.configure(connection.id, limitsOfConnection(connection))),
        clearLimits: (connectionId) => Effect.sync(() => limiter.clear(connectionId)),
        refreshModels,
        refreshEndpoints,
        listOpenRouterProviders,
        ensureEndpoints,
        priceFeedState,
        priceTimerRound,
        catalogUpstream,
        testConnection,
        testDraft,
        stream
      })
    })
  )
