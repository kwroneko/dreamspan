// Connections and models (spec/PROVIDERS.md §2, §3). Shared so the client can show the
// same kinds, fields and merged model descriptions the server uses.
import { ASSUMED_CONTEXT, ASSUMED_MAX_OUTPUT, ModelSettings } from "./modelSettings.ts"
import { openAIStructuredTools } from "./modelFamilies.ts"
import { InferHubRouting } from "./inferhubRouting.ts"
import { NagaRouting } from "./nagaRouting.ts"
import { mergeOpenRouterRouting, OpenRouterRouting } from "./openrouterRouting.ts"
import { resolveEffectiveWireApi } from "./providerWire.ts"
import { UnoRouterRouting } from "./unorouterRouting.ts"
import { Schema } from "effect"
import { idSchema } from "./id.ts"
import { RefId } from "./library.ts"

/**
 * A provider kind names an upstream API as that upstream defines it, endpoints included;
 * the base URL moves the whole API (owner, 2026-10-10). Kinds come from the server's
 * provider registry, built-in or added by plugins (spec/PLUGINS.md §3.1), so this is an
 * open string checked against the registry where it's used.
 */
export const ProviderKind = Schema.NonEmptyString
export type ProviderKind = typeof ProviderKind.Type

/** A wire API id, as pi-ai names them ("openai-completions", "anthropic-messages", …). */
export const WireApi = Schema.NonEmptyString
export type WireApi = typeof WireApi.Type

/** Wire format used to invoke an image-generation model (spec/IMAGE-MODELS-AND-SIDECAR.md). */
export const ImageWireKind = Schema.Literals([
  "openai-images",
  "openrouter",
  "google-gemini",
  "google-imagen",
  "novelai",
  "fal"
])
export type ImageWireKind = typeof ImageWireKind.Type

/** A provider kind as the client lists it, in picker order. */
export class ProviderKindInfo extends Schema.Class<ProviderKindInfo>("ProviderKindInfo")({
  id: ProviderKind,
  label: Schema.String,
  api: WireApi,
  defaultBaseUrl: Schema.String,
  /** Whether a key is optional (local OpenAI-compatible servers often take none). */
  keyOptional: Schema.Boolean,
  /** The kind answers decision questions (spec/AGENTIC.md §7) and writes no replies. */
  decisions: Schema.optionalKey(Schema.Boolean),
  /** The kind generates images only (spec/IMAGE-MODELS-AND-SIDECAR.md) and writes no replies. */
  imageOnly: Schema.optionalKey(Schema.Boolean),
  /** The kind may list image-generation models alongside text models. */
  imageCapable: Schema.optionalKey(Schema.Boolean)
}) {}

export const ConnectionId = idSchema("ConnectionId", "connection")
export type ConnectionId = typeof ConnectionId.Type
export const ModelId = idSchema("ModelId", "model")
export type ModelId = typeof ModelId.Type
/** The most models one hide or show changes: a connection's whole list, with room to spare. */
export const MODELS_HIDDEN_LIMIT = 10_000
/** The models one hide or show changes (`SetModelsHidden`). */
export const ModelIds = Schema.Array(ModelId).check(Schema.isMinLength(1), Schema.isMaxLength(MODELS_HIDDEN_LIMIT))
export const CredentialId = idSchema("CredentialId", "credential")
export type CredentialId = typeof CredentialId.Type

/**
 * The origin of a URL: scheme, host and port, as the URL standard defines it.
 */
export const originOf = (url: string): string | null => {
  try {
    const origin = new URL(url).origin
    return origin === "null" ? null : origin
  } catch {
    return null
  }
}

/**
 * A stored key (spec/PROVIDERS.md §5). Stored once and used by any number of connections.
 * Write-only: only the last 4 characters show.
 */
export class Credential extends Schema.Class<Credential>("Credential")({
  id: CredentialId,
  name: Schema.String,
  keyHint: Schema.String,
  /** How many connections use it. */
  usedBy: Schema.Int,
  rowVersion: Schema.Int,
  createdAt: Schema.Number,
  updatedAt: Schema.Number
}) {}

/** Raw pi-ai compat overrides: an escape hatch, passed through as given. */
export const Compat = Schema.Record(Schema.String, Schema.Unknown)
export type Compat = typeof Compat.Type

export const ProxyMode = Schema.Literals(["inherit", "direct", "custom"])
export type ProxyMode = typeof ProxyMode.Type

const CacheBreakpoints = Schema.Literals(["auto", "explicit", "none"])

/** Which provider endpoints a connection's concurrency or rate limit applies to. */
export const LimitScope = Schema.Literals(["inference", "all"])
export type LimitScope = typeof LimitScope.Type

/** Limit how many requests can start on a connection within a rolling window; extra requests wait in a queue. */
export const RateLimit = Schema.Struct({
  requests: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  windowS: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** Which endpoints count toward this limit. Absent defaults to `"all"`. */
  scope: Schema.optionalKey(LimitScope)
})
export type RateLimit = typeof RateLimit.Type

/**
 * What a provider sets up for its connections (`providerDefinitions.ts`), each a default the user
 * can change in the connection's advanced settings. A connection stores only what the user changed.
 */
export const ProviderSettings = Schema.Struct({
  /** Automatic follows measured profiles; dispatcher is an explicit untested override. */
  toolLoading: Schema.optionalKey(Schema.Literals(["auto", "every", "dispatcher"])),
  /** How the key signs requests: one of the provider's `auth` choices. */
  auth: Schema.optionalKey(Schema.String),
  /** Where cache markers go: the provider's default placement, at each reusable section, or none. */
  cacheBreakpoints: Schema.optionalKey(CacheBreakpoints),
  /** A later request reads a cached start before its own marker (Anthropic), or only at a repeated one (AWS Bedrock). */
  lookback: Schema.optionalKey(Schema.Boolean),
  /** Most cache markers in one request, the SDK's own included. */
  maxMarkers: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** The smallest prompt start the provider caches, in tokens; unset: as each model documents. */
  minTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** Sends the chat's id as `prompt_cache_key`, which OpenAI routes cache reads by. */
  promptCacheKey: Schema.optionalKey(Schema.Boolean),
  /** The cloud region: it sets the default address and what requests are signed for. Unset: read from the address. */
  region: Schema.optionalKey(Schema.String),
  /** The Google Cloud project requests are billed to (Vertex AI). Unset: the service account key's own. */
  project: Schema.optionalKey(Schema.String),
  /** Suppresses image-generation models from this connection in image model pickers (spec/IMAGE-MODELS-AND-SIDECAR.md). */
  imageModelsDisabled: Schema.optionalKey(Schema.Boolean),
  /**
   * How a cache marker is written on the wire, where the provider's API takes another encoding than
   * the API type's own: `prompt_cache_breakpoint` for OpenAI's APIs on AWS Bedrock.
   */
  cacheMarker: Schema.optionalKey(Schema.Literal("prompt_cache_breakpoint")),
  /** Seconds without a byte from the provider before a request fails as "no response". Unset: DEFAULT_IDLE_TIMEOUT_S. */
  idleTimeoutS: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  /** Which endpoints `maxConcurrent` applies to. Absent defaults to `"all"`. */
  maxConcurrentScope: Schema.optionalKey(LimitScope),
  /**
   * Limit how many requests can start on this connection in a rolling time window; extra requests queue.
   * Unset: no rate limit.
   */
  rateLimit: Schema.optionalKey(RateLimit),
  /**
   * Asks the connection's own server for its prices (`GET {base}/v1/prices`, spec/PRICES.md §4)
   * when models are refreshed. Off unless the user turns it on: nothing is sent otherwise.
   */
  priceEndpoint: Schema.optionalKey(Schema.Boolean),
  /** Default OpenRouter provider routing for all models on this connection (spec/OPENROUTER-ROUTING.md). */
  routing: Schema.optionalKey(OpenRouterRouting),
  /** Default UnoRouter routing & supplier protection for all models on this connection (spec/UNOROUTER.md). */
  unorouter: Schema.optionalKey(UnoRouterRouting),
  /** Default InferHub bidding, upstream exclusions, and session stickiness for this connection. */
  inferhub: Schema.optionalKey(InferHubRouting),
  /** Default NagaAI routing strategy, price caps, and precision filters for this connection. */
  naga: Schema.optionalKey(NagaRouting)
})
export type ProviderSettings = typeof ProviderSettings.Type

/** How long a request may go without a byte from the provider: thinking models can be silent a long time. */
export const DEFAULT_IDLE_TIMEOUT_S = 300

/** A choice a provider offers (an API type, a way to sign in), as the client lists it. */
const ProviderChoice = Schema.Struct({ id: Schema.String, label: Schema.String, about: Schema.String })

/**
 * A provider as the client lists it, in picker order (the server's `providers` registry): the
 * first choice for a new connection, which sets the API type, address, key and caching defaults.
 */
export class ProviderInfo extends Schema.Class<ProviderInfo>("ProviderInfo")({
  id: Schema.String,
  label: Schema.String,
  about: Schema.String,
  /** The API types it offers, as provider kinds; the first is the default. */
  apis: Schema.Array(ProviderChoice),
  /** Null: there's no default, so the address must be entered. */
  baseUrl: Schema.NullOr(Schema.String),
  /** An example address, for a provider without a default. */
  baseUrlExample: Schema.optionalKey(Schema.String),
  /** The address for a region, `{region}` replaced, for providers whose address names one. */
  regionUrl: Schema.optionalKey(Schema.String),
  /** Regions whose address doesn't follow `regionUrl` (Vertex's `global`, `us` and `eu`). */
  regionUrls: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** How its regions are written: the form's help, an example and the pattern a region must match. */
  regionFormat: Schema.optionalKey(
    Schema.Struct({ about: Schema.String, example: Schema.String, pattern: Schema.String })
  ),
  keyOptional: Schema.Boolean,
  /** The ways a key signs requests; the first is the default. */
  auth: Schema.Array(ProviderChoice),
  /** The defaults of every setting that applies to it. */
  defaults: ProviderSettings,
  /** The settings its connection forms show, in order. */
  settings: Schema.Array(Schema.String),
  /** How long its cache lasts, in the user's terms; null where no lifetime is documented. */
  cacheLifetime: Schema.NullOr(Schema.String),
  /** How it counts and bills tokens, in the user's terms. */
  accounting: Schema.Array(Schema.String),
  /** What it refuses or needs for some models (compatibility shims), in the user's terms. */
  rules: Schema.Array(Schema.String),
  /** The provider answers decision questions (spec/AGENTIC.md §7) and writes no replies. */
  decisions: Schema.optionalKey(Schema.Boolean),
  /** The provider generates images only (spec/IMAGE-MODELS-AND-SIDECAR.md) and writes no replies. */
  imageOnly: Schema.optionalKey(Schema.Boolean),
  /** The provider may list image-generation models alongside chat models. */
  imageCapable: Schema.optionalKey(Schema.Boolean)
}) {}

/** A connection as the user sees it. Secrets appear only as whether they're set. */
export class Connection extends Schema.Class<Connection>("Connection")({
  id: ConnectionId,
  name: Schema.String,
  /** The provider chosen when it was made (`anthropic-bedrock`): what sets its defaults. */
  provider: Schema.String,
  /** The provider's defaults the user changed; the rest follow the provider. */
  providerSettings: ProviderSettings,
  kind: ProviderKind,
  api: WireApi,
  /** Null: the kind's default. */
  baseUrl: Schema.NullOr(Schema.String),
  /** The credential whose key the connection sends, if any. */
  credentialId: Schema.NullOr(CredentialId),
  credentialName: Schema.NullOr(Schema.String),
  hasKey: Schema.Boolean,
  /** The key's last 4 characters, so the user can tell which key is used. */
  keyHint: Schema.NullOr(Schema.String),
  /** Optional account access token (e.g. UnoRouter Settings -> Security -> API access) for exact log costs. */
  hasAccessToken: Schema.optionalKey(Schema.Boolean),
  accessTokenHint: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Header values often carry credentials, so only names are shown. */
  headerNames: Schema.Array(Schema.String),
  compat: Compat,
  cacheTtlS: Schema.NullOr(Schema.Int),
  maxConcurrent: Schema.NullOr(Schema.Int),
  proxyMode: ProxyMode,
  presetOverrideRefId: Schema.NullOr(RefId),
  /** Disabled connections stay saved with their settings and models, but their models are hidden and unusable until re-enabled. */
  disabled: Schema.Boolean,
  /** Monotonic counter bumped by DB triggers on credential/URL/proxy/header changes. */
  cacheRevision: Schema.optionalKey(Schema.Int),
  rowVersion: Schema.Int,
  createdAt: Schema.Number,
  updatedAt: Schema.Number
}) {}

/** The settings of a connection that aren't secrets. */
export const ConnectionSettings = Schema.Struct({
  name: Schema.String,
  baseUrl: Schema.NullOr(Schema.String),
  compat: Compat,
  cacheTtlS: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  maxConcurrent: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  presetOverrideRefId: Schema.NullOr(RefId),
  /** The provider's defaults the user changed, replacing the stored ones. Left out: unchanged. */
  providerSettings: Schema.optionalKey(ProviderSettings)
})
export type ConnectionSettings = typeof ConnectionSettings.Type

const Prefill = Schema.Literals(["none", "assistant", "tool_schema"])

/** Cache layout capabilities, independently overrideable for a serving provider/model. */
export const CacheLayout = Schema.Struct({
  marker: Schema.optionalKey(Schema.Literal("prompt_cache_breakpoint")),
  lookback: Schema.optionalKey(Schema.Boolean),
  summarySplit: Schema.optionalKey(Schema.Boolean),
  maxMarkers: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  minTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)))
})
export type CacheLayout = typeof CacheLayout.Type

/** Prices per million tokens, as a source reports them; the input to built-in cost formulas. */
export const Price = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  cacheRead: Schema.optionalKey(Schema.Number),
  /** The (short-TTL) cache write rate. */
  cacheWrite: Schema.optionalKey(Schema.Number),
  /** The long-TTL cache write rate (Anthropic's 1 h, OpenAI's 12 h). Absent: twice `input`. */
  cacheWriteLong: Schema.optionalKey(Schema.Number),
  /** The rate for reasoning tokens when it differs from `output`. Absent: `output`. */
  reasoning: Schema.optionalKey(Schema.Number),
  /** A flat price per request, in `currency`, not per million tokens. */
  perRequest: Schema.optionalKey(Schema.Number),
  /** A label for the amounts; nothing converts. Absent: USD. */
  currency: Schema.optionalKey(Schema.String),
  /** Total input above this many tokens is billed at the tier's rates, for the whole request. */
  tiers: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        inputTokensAbove: Schema.Number,
        input: Schema.Number,
        output: Schema.Number,
        cacheRead: Schema.optionalKey(Schema.Number),
        cacheWrite: Schema.optionalKey(Schema.Number),
        cacheWriteLong: Schema.optionalKey(Schema.Number),
        reasoning: Schema.optionalKey(Schema.Number),
        perRequest: Schema.optionalKey(Schema.Number)
      })
    )
  )
})
export type Price = typeof Price.Type

export const ThinkingBindingCapability = Schema.Literals(["prefix_bound", "unbound"])
export type ThinkingBindingCapability = typeof ThinkingBindingCapability.Type

/** The capability fields a user can edit (PROVIDERS §3.2). Every field may be unknown. */
const capabilityFields = {
  settings: Schema.optionalKey(ModelSettings),
  name: Schema.optionalKey(Schema.String),
  context: Schema.optionalKey(Schema.Int),
  maxOutput: Schema.optionalKey(Schema.Int),
  vision: Schema.optionalKey(Schema.Boolean),
  maxImages: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  midChatSystem: Schema.optionalKey(Schema.Boolean),
  reasoning: Schema.optionalKey(Schema.Boolean),
  /** Whether the provider cryptographically binds signed thinking blocks to the preceding prefix. */
  thinkingBinding: Schema.optionalKey(ThinkingBindingCapability),
  /** pi thinking level → provider value; null marks a level unsupported. */
  thinkingLevels: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
  tools: Schema.optionalKey(Schema.Boolean),
  prefill: Schema.optionalKey(Prefill),
  cacheTtlS: Schema.optionalKey(Schema.Int),
  cacheBreakpoints: Schema.optionalKey(CacheBreakpoints),
  cacheLayout: Schema.optionalKey(CacheLayout),
  compat: Schema.optionalKey(Compat),
  sampling: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  /** Whether this model supports image generation (spec/IMAGE-MODELS-AND-SIDECAR.md). */
  imageGen: Schema.optionalKey(Schema.Boolean),
  /** Whether this model generates images only (hidden from text chat model pickers). */
  imageOnly: Schema.optionalKey(Schema.Boolean),
  /** Wire adapter used for image generation on this model. */
  imageWire: Schema.optionalKey(ImageWireKind)
}

/**
 * A context size the provider stated in a context-length error, saved by the user from that
 * error (never applied without them). Its own source: below the user's setting, above the list.
 */
const LearnedContext = Schema.Struct({
  context: Schema.Int.check(Schema.isGreaterThan(0)),
  at: Schema.Number
})

/**
 * An output limit the provider stated in a max-tokens error, saved by the user from that error
 * (never applied without them). Its own source: below the user's setting, above the list.
 */
const LearnedOutput = Schema.Struct({
  maxOutput: Schema.Int.check(Schema.isGreaterThan(0)),
  at: Schema.Number
})

/** Prefix-binding restriction learned automatically from a provider mismatch/drop event or 400. */
const LearnedThinkingBinding = Schema.Struct({
  binding: ThinkingBindingCapability,
  at: Schema.Number
})

/** What the user changed. Always wins over the upstream (DATA-MODEL §11). */
export const ModelOverrides = Schema.Struct({
  ...capabilityFields,
  learned: Schema.optionalKey(LearnedContext),
  learnedOutput: Schema.optionalKey(LearnedOutput),
  learnedThinkingBinding: Schema.optionalKey(LearnedThinkingBinding)
})
export type ModelOverrides = typeof ModelOverrides.Type

/**
 * The catalog entry that filled fields the list didn't report: which registered catalog, the
 * entry's id there (a router's or a dated id matches its family's), and the fields it gave.
 */
export const CatalogMatch = Schema.Struct({
  catalog: Schema.String,
  label: Schema.String,
  match: Schema.String,
  fields: Schema.Array(Schema.String)
})
export type CatalogMatch = typeof CatalogMatch.Type

/** The capabilities a compatibility shim fixes: the provider refuses anything else. */
export const FixedCapability = Schema.Literals(["prefill", "thinkingLevels", "tools", "vision", "reasoning"])
export type FixedCapability = typeof FixedCapability.Type

/** A compatibility shim that applies to a model (the server's registered shims), as the user reads it. */
const ModelShim = Schema.Struct({ id: Schema.String, label: Schema.String })

/** An upstream behind a router (an OpenRouter provider): its slug in the routing, and its name. */
const RouteUpstream = Schema.Struct({ slug: Schema.String, name: Schema.String })

/**
 * A compatibility shim for some upstreams behind a router (DESIGN liveapi2): it applies when the
 * model's routing pins one of them (`pinnedRoute`), wherever the model is resolved, so the
 * assembly applies it at send and the model page shows it for the pinned route.
 */
export const RouteRule = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  upstreams: Schema.Array(RouteUpstream),
  /** What goes wrong there, for a route that isn't pinned ("Prefill fails"). */
  fails: Schema.String,
  capabilities: Schema.optionalKey(Schema.Struct(capabilityFields)),
  fixed: Schema.optionalKey(Schema.Array(FixedCapability))
})
export type RouteRule = typeof RouteRule.Type

/**
 * One OpenRouter endpoint of a model, from its endpoint list (`/models/{author}/{slug}/endpoints`)
 * enriched with ZDR status from `/endpoints/zdr`: `tag` is the routing slug (`deepinfra/fp8`),
 * `name` the provider's name, and `price` that endpoint's own price per million tokens.
 */
export const ModelEndpoint = Schema.Struct({
  tag: Schema.String,
  name: Schema.String,
  context: Schema.optionalKey(Schema.Number),
  maxPrompt: Schema.optionalKey(Schema.Number),
  maxOutput: Schema.optionalKey(Schema.Number),
  price: Schema.optionalKey(Price),
  quantization: Schema.optionalKey(Schema.String),
  serviceTier: Schema.optionalKey(Schema.String),
  zdr: Schema.optionalKey(Schema.Literals(["zdr", "safety_retention", "none"])),
  implicitCaching: Schema.optionalKey(Schema.Boolean),
  status: Schema.optionalKey(Schema.Number),
  uptime30m: Schema.optionalKey(Schema.Number),
  uptime1d: Schema.optionalKey(Schema.Number),
  latencyP50Ms: Schema.optionalKey(Schema.Number),
  throughputP50: Schema.optionalKey(Schema.Number),
  supportedParameters: Schema.optionalKey(Schema.Array(Schema.String))
})
export type ModelEndpoint = typeof ModelEndpoint.Type

/** A model's endpoint list as fetched; `error` is why the fetch failed (the list is then empty). */
export const ModelEndpoints = Schema.Struct({
  fetchedAt: Schema.Number,
  error: Schema.optionalKey(Schema.String),
  list: Schema.Array(ModelEndpoint)
})
export type ModelEndpoints = typeof ModelEndpoints.Type

/** How long a fetched endpoint list is used before it is fetched again; a failure is retried sooner. */
const ENDPOINTS_TTL_MS = 24 * 60 * 60 * 1000
export const ENDPOINTS_RETRY_MS = 10 * 60 * 1000

export const endpointsStale = (endpoints: ModelEndpoints | undefined, now: number) =>
  endpoints === undefined ||
  now - endpoints.fetchedAt > (endpoints.error === undefined ? ENDPOINTS_TTL_MS : ENDPOINTS_RETRY_MS)

/**
 * A model's price from its connection's own price endpoint (spec/PRICES.md §4.7), when the user
 * opted in. `price` is null when the server lists the model without a known input or output rate.
 */
/**
 * One of the routes a price endpoint says it may send the model to (§4.4): its rates, the model's
 * filling what the route leaves unknown (null when neither knows input and output), and the
 * list prices it is compared with, for display.
 */
export const PriceFeedRoute = Schema.Struct({
  target: Schema.optionalKey(Schema.String),
  upstream: Schema.optionalKey(Schema.String),
  price: Schema.NullOr(Price),
  listInput: Schema.optionalKey(Schema.Number),
  listOutput: Schema.optionalKey(Schema.Number),
  pctOfList: Schema.optionalKey(Schema.Number)
})
export type PriceFeedRoute = typeof PriceFeedRoute.Type

export const PriceFeed = Schema.Struct({
  fetchedAt: Schema.Number,
  validUntil: Schema.optionalKey(Schema.Number),
  etag: Schema.optionalKey(Schema.String),
  currency: Schema.String,
  price: Schema.NullOr(Price),
  available: Schema.optionalKey(Schema.Boolean),
  /** Display only (§4.4): who serves it, and its price as a percentage of the list price. */
  servedBy: Schema.optionalKey(Schema.String),
  pctOfList: Schema.optionalKey(Schema.Number),
  routes: Schema.optionalKey(Schema.Array(PriceFeedRoute))
})

/**
 * What the opt-in price endpoint answered last for a connection (§4.5), kept in memory:
 * `supported` (prices in use), `unsupported` (the server doesn't publish prices; not asked again
 * until the connection changes or models are refreshed), `denied` (the key isn't accepted for
 * prices) or `failed` (asked again after 10 minutes; the last good prices stay).
 */
export const PriceFeedState = Schema.Struct({
  state: Schema.Literals(["supported", "unsupported", "denied", "failed"]),
  /** When it was last asked. */
  at: Schema.Number,
  /** When it will be asked again by itself; null for never (only a refresh asks). */
  nextAt: Schema.NullOr(Schema.Number),
  detail: Schema.NullOr(Schema.String)
})
export type PriceFeedState = typeof PriceFeedState.Type
export type PriceFeed = typeof PriceFeed.Type

/** What pi-ai's catalog and the upstream list report. Rewritten by every refresh. */
export const ModelUpstream = Schema.Struct({
  ...capabilityFields,
  price: Schema.optionalKey(Price),
  /** Vendor list price per million tokens (when a discount router publishes it alongside discounted rates). */
  originalPrice: Schema.optionalKey(Schema.Struct({ input: Schema.Number, output: Schema.Number })),
  catalog: Schema.optionalKey(CatalogMatch),
  /** The compatibility shims that apply, and the capabilities they fix over the user's edits. */
  shims: Schema.optionalKey(Schema.Array(ModelShim)),
  fixed: Schema.optionalKey(Schema.Array(FixedCapability)),
  /** Shims for some of the router's upstreams, applied when the routing pins one. */
  routes: Schema.optionalKey(Schema.Array(RouteRule)),
  /** OpenRouter's endpoint list for the model, fetched when its routing pins one provider. Kept across refreshes. */
  endpoints: Schema.optionalKey(ModelEndpoints),
  /** Upstream-advertised endpoint types (e.g. UnoRouter `supported_endpoint_types`: `"gemini"`, `"openai"`). */
  supportedEndpoints: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Where `price` came from (spec/PRICES.md §3.1): the provider's model list, or the built-in table.
   * Absent on models stored before it was recorded: treated as built-in.
   */
  priceFrom: Schema.optionalKey(Schema.Literals(["list", "builtin"])),
  /** The connection's price endpoint's price for the model. Kept across refreshes; rewritten only by a price fetch. */
  priceFeed: Schema.optionalKey(PriceFeed)
})
export type ModelUpstream = typeof ModelUpstream.Type

/** A routing entry's provider: lower case, without a variant (`deepinfra/fp8` is DeepInfra). */
const upstreamSlug = (slug: string) => slug.trim().toLowerCase().split("/")[0]!

const slugsOf = (value: unknown): ReadonlyArray<string> | undefined =>
  Array.isArray(value)
    ? value.filter((slug): slug is string => typeof slug === "string").map((slug) => upstreamSlug(slug))
    : undefined

/**
 * The upstreams an OpenRouter routing (`provider`) lets serve a request: `only`, narrowed to
 * `order` when fallbacks are off, less `ignore`. Null means any of them, `ignore` aside.
 */
const routeCandidates = (routing: Readonly<Record<string, unknown>> | undefined) => {
  const only = slugsOf(routing?.only)
  const order = routing?.allow_fallbacks === false ? slugsOf(routing?.order) : undefined
  const ignore = new Set(slugsOf(routing?.ignore) ?? [])
  let candidates: ReadonlyArray<string> | null = only ?? order ?? null
  if (only && order) candidates = only.filter((slug) => order.includes(slug))
  return {
    candidates: candidates === null ? null : [...new Set(candidates.filter((slug) => !ignore.has(slug)))],
    ignore
  }
}

const reachableUpstream = (routing: Readonly<Record<string, unknown>> | undefined) => {
  const { candidates, ignore } = routeCandidates(routing)
  return (slug: string) => (candidates === null ? !ignore.has(slug) : candidates.includes(slug))
}

/**
 * The one upstream a routing pins (`only` with one entry, or `order` with one and fallbacks
 * off), or null when the router may choose among several.
 */
export const pinnedRoute = (routing: Readonly<Record<string, unknown>> | undefined): string | null => {
  const { candidates } = routeCandidates(routing)
  return candidates?.length === 1 ? candidates[0]! : null
}

/** A provider's name as a routing slug would write it: lower case, letters and digits only. */
const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "")

/** The full routing entry (`deepinfra/fp8`) behind the pinned upstream, or its base when entries differ. */
const pinnedEntry = (routing: Readonly<Record<string, unknown>> | undefined, base: string): string => {
  const entries = [routing?.only, routing?.order]
    .flatMap((value) => (Array.isArray(value) ? value : []))
    .filter((slug): slug is string => typeof slug === "string")
    .map((slug) => slug.trim().toLowerCase())
    .filter((slug) => upstreamSlug(slug) === base)
  const distinct = [...new Set(entries)]
  return distinct.length === 1 ? distinct[0]! : base
}

/**
 * The endpoints of the model's list the pinned route names: by tag (a base slug matches every
 * variant of that provider, a full slug that endpoint and the ones beneath it), else by the
 * provider's name written as a slug (`Together` / `together`, `Google Vertex` / `google-vertex`).
 */
export const matchEndpoints = (
  endpoints: ModelEndpoints | undefined,
  routing: Readonly<Record<string, unknown>> | undefined
): ReadonlyArray<ModelEndpoint> => {
  const base = pinnedRoute(routing)
  if (base === null || endpoints === undefined) return []
  const entry = pinnedEntry(routing, base)
  const byTag = endpoints.list.filter((e) => {
    const tag = e.tag.trim().toLowerCase()
    return tag === entry || tag.startsWith(`${entry}/`)
  })
  if (byTag.length > 0) return byTag
  return endpoints.list.filter((e) => squash(upstreamSlug(e.tag)) === squash(base) || squash(e.name) === squash(base))
}

/** What the pinned upstream's price came from, for the model page. */
export type PriceSource =
  | { readonly state: "pinned"; readonly name: string; readonly several: boolean }
  | { readonly state: "fallback"; readonly name: string; readonly reason: "failed" | "unlisted" }

/**
 * A model's price for its routing: when the routing pins one provider and the endpoint list has a
 * priced endpoint for it, that endpoint's price (the dearest if several variants match);
 * otherwise the model's general price, with `source` saying why when a provider is pinned.
 */
export const routedPrice = (
  upstream: ModelUpstream,
  routing: Readonly<Record<string, unknown>> | undefined
): { readonly price: Price | null; readonly source: PriceSource | null } => {
  const general = upstream.price ?? null
  const base = pinnedRoute(routing)
  if (base === null || upstream.endpoints === undefined) return { price: general, source: null }
  const name = upstream.routes?.flatMap((r) => r.upstreams).find((u) => u.slug === base)?.name
  const matches = matchEndpoints(upstream.endpoints, routing).filter((e) => e.price !== undefined)
  if (matches.length === 0) {
    const label = name ?? `${base.charAt(0).toUpperCase()}${base.slice(1)}`
    return {
      price: general,
      source: { state: "fallback", name: label, reason: upstream.endpoints.error !== undefined ? "failed" : "unlisted" }
    }
  }
  const dearest = matches.reduce((a, b) =>
    b.price!.input + b.price!.output > a.price!.input + a.price!.output ? b : a
  )
  return { price: dearest.price!, source: { state: "pinned", name: dearest.name, several: matches.length > 1 } }
}

/** A stored model's price for its effective routing (connection defaults + model overrides). */
export const modelPrice = (
  model: {
    readonly upstream: ModelUpstream
    readonly overrides: { readonly settings?: typeof ModelSettings.Type | undefined }
  },
  connectionRouting?: OpenRouterRouting
): Price | null =>
  routedPrice(
    model.upstream,
    mergeOpenRouterRouting(connectionRouting, { ...model.upstream.settings, ...model.overrides.settings }.routing).wire
  ).price

const listNames = (names: ReadonlyArray<string>) =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`

/** A model's upstream with the route rules for its routing's pinned upstream applied. */
export interface RoutedUpstream {
  readonly upstream: ModelUpstream
  /** The pinned upstream's slug, or null. */
  readonly route: string | null
  /** The route rules that apply: the pinned upstream's. */
  readonly applied: ReadonlyArray<RouteRule>
  /** For a route that isn't pinned: what fails on which upstreams it may go to. */
  readonly unpinned: ReadonlyArray<string>
}

/** What a route rule says fails, on the upstream named (`Prefill fails on Together`). */
export const routeFailure = (rule: RouteRule, slug: string | null) =>
  `${rule.fails} on ${rule.upstreams.find((u) => u.slug === slug)?.name ?? listNames(rule.upstreams.map((u) => u.name))}`

/**
 * Applies the route rules of the upstream the routing pins: their capabilities over the list's,
 * their fixed fields, and their names among the shims. Unpinned, none apply, and the notes say
 * what fails where the router may send it ("Prefill fails on Together and StreamLake").
 */
export const routedUpstream = (
  upstream: ModelUpstream,
  routing: Readonly<Record<string, unknown>> | undefined
): RoutedUpstream => {
  const rules = upstream.routes ?? []
  if (rules.length === 0) return { upstream, route: null, applied: [], unpinned: [] }
  const route = pinnedRoute(routing)
  if (route === null) {
    const reachable = reachableUpstream(routing)
    const byFailure = new Map<string, Array<string>>()
    for (const rule of rules) {
      const names = rule.upstreams.filter((u) => reachable(u.slug)).map((u) => u.name)
      if (names.length > 0) byFailure.set(rule.fails, [...(byFailure.get(rule.fails) ?? []), ...names])
    }
    return {
      upstream,
      route,
      applied: [],
      unpinned: [...byFailure].map(([fails, names]) => `${fails} on ${listNames(names)}; pin a provider to be sure.`)
    }
  }
  const applied = rules.filter((rule) => rule.upstreams.some((u) => u.slug === route))
  if (applied.length === 0) return { upstream, route, applied, unpinned: [] }
  const capabilities = Object.assign({}, ...applied.map((rule) => rule.capabilities ?? {})) as ModelUpstream
  const fixed = [...new Set([...(upstream.fixed ?? []), ...applied.flatMap((rule) => rule.fixed ?? [])])]
  return {
    upstream: {
      ...upstream,
      ...capabilities,
      shims: [...(upstream.shims ?? []), ...applied.map((rule) => ({ id: rule.id, label: rule.label }))],
      ...(fixed.length > 0 ? { fixed } : {})
    },
    route,
    applied,
    unpinned: []
  }
}

/**
 * Where a field's value came from: the user's setting, a limit learned from a provider's error,
 * the provider's list, a catalog matched by the model's id, the connection's provider (its
 * default or the user's change to it, for caching), or `unknown`: no source knows it and a
 * default is used (`ASSUMED_CONTEXT` for the context window and `ASSUMED_MAX_OUTPUT` within it
 * for output, both shown as assumed).
 */
export type FieldSource = "user" | "learned" | "upstream" | "catalog" | "provider" | "unknown"

/** A field's value and where it came from; `unknown` means no source knows it. */
type Resolved<A> = { readonly value: A; readonly source: FieldSource }

export interface EffectiveModel {
  readonly name: Resolved<string>
  readonly context: Resolved<number>
  readonly maxOutput: Resolved<number>
  readonly vision: Resolved<boolean>
  readonly maxImages: Resolved<number>
  readonly midChatSystem: Resolved<boolean>
  readonly reasoning: Resolved<boolean>
  readonly thinkingBinding: Resolved<ThinkingBindingCapability>
  readonly thinkingLevels: Resolved<Readonly<Record<string, string | null>> | null>
  readonly tools: Resolved<boolean>
  readonly prefill: Resolved<typeof Prefill.Type>
  readonly cacheTtlS: Resolved<number | null>
  readonly cacheBreakpoints: Resolved<typeof CacheBreakpoints.Type>
  readonly cacheLayout: Resolved<CacheLayout>
  readonly compat: Readonly<Record<string, unknown>>
  readonly sampling: Readonly<Record<string, unknown>>
  readonly settings: ModelSettings
  readonly price: ModelUpstream["price"] | null
  /** Where the price came from when the routing pins a provider: its own price, or why not. */
  readonly priceSource: PriceSource | null
  /** The catalog entry behind `catalog` sources. */
  readonly catalog: CatalogMatch | null
  /** The router upstream the routing pins, its route rules applied (`routedUpstream`). */
  readonly route: Omit<RoutedUpstream, "upstream">
}

type ModelConnection = {
  readonly kind: string
  readonly api: string
  readonly provider?: string | null
  readonly baseUrl?: string | null
}

const normalizeClaudeKey = (key: string) =>
  key
    .replace(/^ft:/i, "")
    .replace(/^(?:~)?(?:uno\.|or-)/i, "")
    .replace(/\[[^\]]+\]$/, "")

/** Only measured refusals disable the default; dated IDs and cloud namespace prefixes share their family. */
const claudePrefillRefused = (kind: string, key: string) => {
  const normalized = normalizeClaudeKey(key)
  if (/(?:^|[./])claude-(?:sonnet|opus|haiku|fable|mythos)-latest$/i.test(normalized)) return true
  const match = /(?:^|[./])claude-(sonnet|opus|haiku|fable|mythos)-(\d+)(?:[.-](\d{1,2})(?!\d))?(?:$|[-@:])/i.exec(
    normalized
  )
  if (!match) return false
  const family = `${match[1]!.toLowerCase()}:${Number(match[2])}.${Number(match[3] ?? 0)}`
  // Claude 5.6 refuses assistant message prefill across direct API, Bedrock, Vertex, and routers.
  if (family === "opus:5.6" || family === "sonnet:5.6") return true
  return kind === "anthropic"
    ? ["sonnet:4.6", "haiku:5.5", "sonnet:5.0", "fable:5.2"].includes(family)
    : kind === "openrouter" && family === "haiku:5.5"
}

const providerPrefill = (connection: ModelConnection | undefined, key: string): typeof Prefill.Type | undefined => {
  if (!connection) return
  const { kind, api, provider } = connection
  if (api === "anthropic-messages" || (kind === "openrouter" && /^anthropic\/claude/i.test(key)))
    return claudePrefillRefused(kind, key) ? "none" : "assistant"
  if (kind === "deepseek" || (kind === "openrouter" && /^(?:deepseek\/|xiaomi\/mimo)/i.test(key))) return "assistant"
  if (
    api === "openai-responses" ||
    provider === "openai" ||
    provider === "openai-bedrock" ||
    kind === "openai-chat-bedrock" ||
    (kind === "openrouter" && /^openai\//i.test(key))
  )
    return "tool_schema"
}

/** Open-weight and local families that never enforce cryptographic prefix-bound thinking. */
const OPEN_WEIGHT_MODEL =
  /(?:^|[-./:_])(?:deepseek|glm-[45]|qwen|kimi|moonshot|minimax|llama|mistral|mixtral|mimo|intellect|gemma|phi-|nemotron|command-r|gpt-oss)(?:$|[-.@:_/])/i

const claudeBindingForKey = (key: string): ThinkingBindingCapability | null => {
  const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?:[-.](\d{1,2})(?!\d))?/i.exec(key)
  if (!m) return /claude-(?:[123](?:[-.]|$)|instant)/i.test(key) ? "unbound" : null
  const family = m[1]!.toLowerCase()
  const major = Number(m[2])
  const minor = Number(m[3] ?? 0)
  const atLeast = (maj: number, min: number) => major > maj || (major === maj && minor >= min)
  const bound = family === "fable" || family === "mythos" ? atLeast(5, 1) : atLeast(5, 5)
  return bound ? "prefix_bound" : "unbound"
}

const openAIBindingForKey = (key: string): ThinkingBindingCapability | null => {
  if (/(?:^|[-./:_])gpt-oss-/i.test(key)) return "unbound"
  const gpt = /(?:^|[-./:_])gpt-(\d{1,2})(?:\.(\d{1,2}))?(?:$|[-.@:_])/i.exec(key)
  if (gpt) {
    const major = Number(gpt[1])
    const minor = Number(gpt[2] ?? 0)
    if (major > 6 || (major === 6 && minor >= 2)) return "prefix_bound"
    return "unbound"
  }
  if (/(?:^|[-./:_])o[134](?:$|[-.@:_])/i.test(key)) return "unbound"
  return null
}

/**
 * Known thinking prefix-binding behavior for a model/connection, or null when unverified
 * (in which case callers start optimistic `"unbound"` with `source: "unknown"` and auto-learn
 * `"prefix_bound"` if a provider ever rejects or drops signed thinking).
 */
export const knownThinkingBinding = (
  connection: ModelConnection | undefined,
  key: string,
  catalogKey?: string
): { readonly value: ThinkingBindingCapability; readonly source: "catalog" | "provider" } | null => {
  if (connection?.kind === "deepseek") return { value: "unbound", source: "provider" }
  if (OPEN_WEIGHT_MODEL.test(key) || (catalogKey !== undefined && OPEN_WEIGHT_MODEL.test(catalogKey)))
    return { value: "unbound", source: "catalog" }
  const claude = claudeBindingForKey(key) ?? (catalogKey !== undefined ? claudeBindingForKey(catalogKey) : null)
  if (claude !== null) return { value: claude, source: "catalog" }
  if (
    connection?.api === "openai-completions" &&
    (connection.kind === "openai-chat" || connection.kind === "openai-chat-bedrock")
  )
    return { value: "unbound", source: "provider" }
  const openai = openAIBindingForKey(key) ?? (catalogKey !== undefined ? openAIBindingForKey(catalogKey) : null)
  if (openai !== null) return { value: openai, source: "catalog" }
  // Verified live on Gemini 3/4 (L5): editing an earlier user turn does not invalidate thoughtSignature.
  if (
    connection?.api === "google-generative-ai" ||
    /(?:^|[-./:_])gemini-(?:2\.5|[34](?:\.\d+)?)(?:$|[-.@:_])/i.test(key) ||
    (catalogKey !== undefined && /(?:^|[-./:_])gemini-(?:2\.5|[34](?:\.\d+)?)(?:$|[-.@:_])/i.test(catalogKey))
  )
    return { value: "unbound", source: "catalog" }
  return null
}

const claudeHighImageLimit = (key: string) => {
  const normalized = normalizeClaudeKey(key)
  if (/(?:^|[./:_])claude-(?:sonnet|opus|haiku|fable|mythos)-latest$/i.test(normalized)) return true
  return /(?:^|[./:_])claude-(?:(?:fable|mythos)-\d+|(?:opus|sonnet)-4[.-][6-9]|(?:opus|sonnet|haiku)-[5-9])(?:$|[-.@:_])/i.test(
    normalized
  )
}

const providerMaxImages = (connection: ModelConnection | undefined, key: string): number | undefined => {
  if (!connection) return undefined
  if (connection.api === "anthropic-messages") return claudeHighImageLimit(key) ? 600 : 100
  if (connection.api === "openai-responses") return 500
  if (connection.api === "google-generative-ai") return 500
  return undefined
}

/** A versioned family can declare vision even when a list supplies only its ID. */
const providerVision = (connection: ModelConnection | undefined, key: string): boolean =>
  !!connection &&
  ((connection.kind === "deepseek" && /(?:^|[./])deepseek-(?:flash|v4-flash(?:-vision-exp)?)(?:$|-)/i.test(key)) ||
    (connection.api === "anthropic-messages" &&
      /(?:^|[./])claude-(?:(?:sonnet|opus|haiku|fable|mythos)-)?[3-9](?:$|[-.@])/i.test(key)) ||
    ((connection.kind === "google" || connection.api === "google-generative-ai") &&
      /(?:^|[./])gemini-(?:2\.5|[3-9](?:\.\d+)?)-(?:flash|pro|argon|carbon|helium|hydrogen|neon)(?:$|[-.:\[])/i.test(
        key
      )) ||
    ((connection.provider === "openai" || connection.provider === "openai-bedrock") &&
      (connection.api === "openai-completions" || connection.api === "openai-responses") &&
      openAIStructuredTools.test(key)))

/** Defaults for fields no source knows, shown as unknown, never as "no". Vision is on unless a source says no (owner, 2026-11-25). */

/**
 * Merges a model's sources, user edits first (PROVIDERS §3.1): the user's value, for the context
 * window a limit learned from the provider's error, what the provider's list reports, what a
 * catalog matched by id reports, then a default. `connectionCompat` sits
 * under the model's own compat overrides. `provider` is the connection's provider settings
 * (`resolveProviderSettings`): its cache layout sits under the model's own edits, over the list.
 * The route rules of an upstream the model's routing pins apply over the list (`routedUpstream`).
 */
export const resolveModel = (
  key: string,
  listed: ModelUpstream,
  overrides: ModelOverrides,
  connectionCompat: Compat = {},
  provider: ProviderSettings = {},
  connection?: ModelConnection
): EffectiveModel => {
  const effectiveConnection: ModelConnection | undefined = connection
    ? {
        ...connection,
        api: resolveEffectiveWireApi({
          provider: connection.provider,
          kind: connection.kind,
          api: connection.api,
          key,
          wireApi: overrides.settings?.wireApi ?? listed.settings?.wireApi,
          baseUrl: connection.baseUrl,
          supportedEndpoints: listed.supportedEndpoints
        })
      }
    : undefined
  const rawRouting = { ...listed.settings, ...overrides.settings }.routing
  const routing = mergeOpenRouterRouting(provider.routing, rawRouting).wire
  const { upstream, ...route } = routedUpstream(listed, routing)
  const priced = routedPrice(upstream, routing)
  const pick = <K extends Exclude<keyof ModelOverrides, "learned" | "learnedOutput" | "learnedThinkingBinding">, A>(
    field: K,
    fallback: A
  ): Resolved<NonNullable<ModelOverrides[K]> | A> => {
    const fixed = upstream.fixed?.includes(field as FixedCapability) ?? false
    if (overrides[field] !== undefined && !fixed) return { value: overrides[field]!, source: "user" }
    if (field === "context" && overrides.learned) return { value: overrides.learned.context as A, source: "learned" }
    if (field === "maxOutput" && overrides.learnedOutput)
      return { value: overrides.learnedOutput.maxOutput as A, source: "learned" }
    if (field === "thinkingBinding" && overrides.learnedThinkingBinding)
      return { value: overrides.learnedThinkingBinding.binding as A, source: "learned" }
    if (upstream[field] !== undefined)
      return { value: upstream[field]!, source: upstream.catalog?.fields.includes(field) ? "catalog" : "upstream" }
    return { value: fallback, source: "unknown" }
  }
  const layout: CacheLayout = {
    ...(provider.cacheMarker !== undefined ? { marker: provider.cacheMarker } : {}),
    ...(provider.lookback !== undefined ? { lookback: provider.lookback } : {}),
    ...(provider.maxMarkers !== undefined ? { maxMarkers: provider.maxMarkers } : {}),
    ...(provider.minTokens !== undefined ? { minTokens: provider.minTokens } : {})
  }
  const pickedBreakpoints = pick("cacheBreakpoints", "auto" as const)
  const breakpoints =
    pickedBreakpoints.source === "user" || provider.cacheBreakpoints === undefined
      ? pickedBreakpoints
      : { value: provider.cacheBreakpoints, source: "provider" as const }
  const pickedLayout = pick("cacheLayout", {})
  const cacheLayout: Resolved<CacheLayout> =
    pickedLayout.source === "user"
      ? { value: { ...upstream.cacheLayout, ...layout, ...pickedLayout.value }, source: "user" }
      : Object.keys(layout).length === 0
        ? pickedLayout
        : { value: { ...pickedLayout.value, ...layout }, source: "provider" }
  const splitDefault =
    breakpoints.value === "explicit" &&
    cacheLayout.value.summarySplit === undefined &&
    (effectiveConnection?.api === "anthropic-messages" ||
      ((effectiveConnection?.api === "openai-responses" ||
        (effectiveConnection?.api === "openai-completions" && effectiveConnection.provider !== "openai-bedrock")) &&
        cacheLayout.value.marker === "prompt_cache_breakpoint") ||
      (effectiveConnection?.kind === "openrouter" && key.startsWith("anthropic/claude")))
  // Reasoning nobody reports is assumed on (owner, 2026-11-23: "Every model today has thinking"),
  // so a chosen effort is sent. Assumed, it changes nothing else: no effort sends no "off" value
  // (the model's own default stands), and system messages keep the system role.
  const reasoning = pick("reasoning", true)
  const assumed = reasoning.source === "unknown"
  const levels = pick("thinkingLevels", null)
  const vision = pick("vision", true)
  const pickedPrefill = pick("prefill", "none" as const)
  const defaultPrefill = pickedPrefill.source === "unknown" ? providerPrefill(effectiveConnection, key) : undefined
  const prefill = defaultPrefill === undefined ? pickedPrefill : { value: defaultPrefill, source: "provider" as const }
  const reachable = reachableUpstream(routing)
  const routeRefusesPrefill =
    prefill.source !== "user" &&
    prefill.value === "assistant" &&
    route.route === null &&
    upstream.routes?.some(
      (rule) => rule.capabilities?.prefill === "none" && rule.upstreams.some((u) => reachable(u.slug))
    )
  const context = pick("context", ASSUMED_CONTEXT)
  const maxOutput = pick("maxOutput", Math.min(ASSUMED_MAX_OUTPUT, context.value))
  const mergedSettings: ModelSettings = { ...upstream.settings, ...overrides.settings }
  const resolvedSettings: ModelSettings =
    routing !== undefined
      ? { ...mergedSettings, routing }
      : (() => {
          const { routing: _dropped, ...rest } = mergedSettings
          void _dropped
          return rest
        })()
  const pickedMaxImages = pick("maxImages", 4)
  const defaultMaxImages =
    pickedMaxImages.source === "unknown" ? providerMaxImages(effectiveConnection, key) : undefined
  const maxImages: Resolved<number> =
    defaultMaxImages === undefined ? pickedMaxImages : { value: defaultMaxImages, source: "provider" }
  const pickedThinkingBinding = pick("thinkingBinding", "unbound" as const)
  const knownBinding =
    pickedThinkingBinding.source === "unknown"
      ? knownThinkingBinding(effectiveConnection, key, upstream.catalog?.match)
      : null
  const thinkingBinding: Resolved<ThinkingBindingCapability> = knownBinding ?? pickedThinkingBinding
  return {
    name: pick("name", key),
    context,
    maxOutput,
    vision:
      vision.source === "unknown" && providerVision(effectiveConnection, key)
        ? { value: true, source: "provider" }
        : vision,
    maxImages,
    midChatSystem: pick("midChatSystem", false),
    reasoning,
    thinkingBinding,
    thinkingLevels:
      assumed && levels.value?.off === undefined ? { ...levels, value: { ...levels.value, off: null } } : levels,
    tools: pick("tools", false),
    prefill: routeRefusesPrefill ? { value: "none", source: "upstream" } : prefill,
    cacheTtlS: pick("cacheTtlS", null),
    cacheBreakpoints: breakpoints,
    cacheLayout: splitDefault ? { ...cacheLayout, value: { ...cacheLayout.value, summarySplit: true } } : cacheLayout,
    compat: {
      ...(assumed ? { supportsDeveloperRole: false } : {}),
      ...connectionCompat,
      ...upstream.compat,
      ...overrides.compat
    },
    sampling: { ...upstream.sampling, ...overrides.sampling },
    settings: resolvedSettings,
    price: priced.price,
    priceSource: priced.source,
    catalog: upstream.catalog ?? null,
    route
  }
}

export class Model extends Schema.Class<Model>("Model")({
  id: ModelId,
  connectionId: ConnectionId,
  key: Schema.String,
  source: Schema.Literals(["fetched", "user"]),
  upstream: ModelUpstream,
  overrides: ModelOverrides,
  hidden: Schema.Boolean,
  fetchedAt: Schema.NullOr(Schema.Number),
  /** Set when the upstream list stopped reporting it. Kept, never deleted. */
  missingSince: Schema.NullOr(Schema.Number),
  rowVersion: Schema.Int
}) {}

/** When a model last wrote a reply for the user (their generation requests' latest start). */
export class ModelUse extends Schema.Class<ModelUse>("ModelUse")({
  connectionId: ConnectionId,
  modelId: ModelId,
  lastUsedAt: Schema.Number
}) {}

/** Whether a model supports image generation (from upstream metadata or user overrides). */
export const isImageGenModel = (model: {
  readonly upstream: Pick<ModelUpstream, "imageGen" | "imageOnly">
  readonly overrides: Pick<ModelOverrides, "imageGen" | "imageOnly">
}): boolean =>
  (model.overrides.imageGen ?? model.upstream.imageGen ?? model.overrides.imageOnly ?? model.upstream.imageOnly) ===
  true

/** Whether a model generates images only and must be kept out of text chat pickers. */
export const isImageOnlyModel = (model: {
  readonly upstream: Pick<ModelUpstream, "imageOnly">
  readonly overrides: Pick<ModelOverrides, "imageOnly">
}): boolean => (model.overrides.imageOnly ?? model.upstream.imageOnly) === true

/** Effective image generation wire format for a model, falling back from connection kind when unset. */
export const imageWireOf = (
  model: {
    readonly key: string
    readonly upstream: Pick<ModelUpstream, "imageWire">
    readonly overrides: Pick<ModelOverrides, "imageWire">
  },
  connectionKind: string,
  effectiveApi?: string
): ImageWireKind => {
  const explicit = model.overrides.imageWire ?? model.upstream.imageWire
  if (explicit) return explicit
  if (connectionKind === "novelai") return "novelai"
  if (connectionKind === "fal") return "fal"
  if (connectionKind === "openrouter" || connectionKind === "openrouter-responses") return "openrouter"
  if (connectionKind === "google" || connectionKind === "inferhub-google" || effectiveApi === "google-generative-ai") {
    return /(?:^|\/)imagen-/i.test(model.key) ? "google-imagen" : "google-gemini"
  }
  return "openai-images"
}
