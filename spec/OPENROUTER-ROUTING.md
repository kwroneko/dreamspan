# OpenRouter Provider Routing & Responses Support

**Status**: Design proposal, 2026-12-06. Owner decisions are marked **[D]** (confirmed 2026-12-06); proposed implementation details are marked **[P]**.

---

## 1. Goals & Owner Decisions [D]

1. **[D] Two-layer provider routing (connection defaults + per-model overrides).**
   - **Connection level:** set defaults for all models on an OpenRouter connection — allowlist (`only`), blocklist (`ignore`), preferred order (`order`), fallback behavior (`allow_fallbacks`), sort priority (`price` / `throughput` / `latency`), Zero Data Retention (`zdr`), data collection (`allow` / `deny`), and optional secondary constraints.
   - **Model level:** configure routing per model — pin a specific provider or endpoint variant (e.g. `deepinfra/fp4`, `google-vertex/us-east5`), prefer an order, exclude providers, set model-specific sort/ZDR/constraints, and explicitly combine with or override connection defaults (e.g. allowing non-ZDR on a single model when ZDR is enabled on the connection).
2. **[D] Explicit `ignore` inheritance mode.** Per-model `ignore` uses an explicit **Extend** (union with connection blocklist) vs. **Replace** (use only the model's own blocklist) switch rather than silently removing blocked providers behind the user's back. Conflicts between `only`/`order` and an active `ignore` entry are surfaced as visible warnings.
3. **[D] Primary vs. secondary control split.**
   - **Primary (always visible):** provider selection (`only`, `order`, `ignore`, `allow_fallbacks`), `sort`, `zdr`, `data_collection`.
   - **Secondary (collapsible "More constraints"):** `quantizations`, `max_price`, `preferred_min_throughput`, `preferred_max_latency`, `require_parameters`, `enforce_distillable_text`, plus raw extra fields for forward compatibility.
4. **[D] Promoted model routing UI with automatic endpoint & ZDR discovery.**
   - Promote **Provider routing** out of `Advanced` into its own section on OpenRouter models.
   - Automatically fetch OpenRouter's per-model endpoint list (`GET /models/{author}/{slug}/endpoints`) and ZDR catalog (`GET /endpoints/zdr`) when opening an OpenRouter model's settings (through the connection's controlled network transport and auxiliary limiter, cached with 24 h / 6 h TTLs).
   - Display per-endpoint metadata directly in the provider picker — at minimum ZDR status and pricing (plus quantization, limits, live performance/uptime, and Dreamspan compatibility shim notes).
5. **[D] Bundled OpenRouter fixes & Responses API support.**
   - Parse `pricing.input_cache_write_1h` from endpoint lists into `Price.cacheWriteLong`.
   - Fix SillyTavern preset import to also import `openrouter_allow_fallbacks` and `openrouter_quantizations`, and normalize ST provider display names to OpenRouter slugs.
   - Enable OpenRouter `provider` routing on **both** custom `openai-responses` connections pointed at `openrouter.ai` **and** a built-in Responses API option on the `openrouter` provider.

---

## 2. Audit Baseline (Why This Exists)

Today (`packages/shared/src/providers.ts`, `packages/server/src/providers/modelLists.ts`, `packages/client/src/features/connections/ModelSettingsEditor.tsx`):
- Routing exists only at the model level inside **Model → Advanced → Routing** as raw comma-separated slug inputs (`only`, `order`, `ignore`), a tri-state `allow_fallbacks`, and a scalar-only key-value `More routing options` editor (which cannot author arrays like `quantizations` or objects like `max_price`).
- `ProviderSettings` has no connection-level routing fields.
- `GET /models/{author}/{slug}/endpoints` is already implemented (`modelLists.ts:fetchEndpoints`) and powers pinned pricing, but is **only triggered after** a single provider is already pinned (`pinnedRoute !== null`), rejects model keys containing `:` (blocking `:free`, `:nitro`, `:floor`, etc.), and discards quantization, max output, service tier, status, uptime, latency, throughput, implicit caching, supported parameters, and `input_cache_write_1h`.
- OpenRouter's `/models/{author}/{slug}/endpoints` response does **not** include a `zdr` field; ZDR and Safety Retention status live in `GET /api/v1/endpoints/zdr` (joined by `(model_id, tag)`).
- Existing pinned-route intelligence — pinned pricing (`routedPrice`), per-upstream shims (`routedUpstream` / `applyShims`), cache invalidation on routing change (`warmth.ts`), pinned Claude/Alibaba cache policy (`cachePolicy.ts`, `breakpoints.ts`), and ledger `upstream` capture (`usage.ts`) — is already built and will inherit two-layer routing automatically once merged routing flows through `resolveModel()`.

---

## 3. Data Model & Merge Semantics [P]

All new fields live in existing JSON columns (`connections.provider_settings_json`, `models.overrides_json`, `models.upstream_json`) with optional keys — **no SQLite schema migration is required**, and existing stored `overrides.settings.routing` records remain valid.

### 3.1 Shared Schemas (`packages/shared/src/openrouterRouting.ts`)

```ts
export const OPENROUTER_SORTS = ["price", "throughput", "latency"] as const
export type OpenRouterSort = (typeof OPENROUTER_SORTS)[number]

export const OPENROUTER_QUANTIZATIONS = [
  "bf16", "fp16", "fp32", "fp8", "mxfp8", "fp6", "fp4", "mxfp4", "nvfp4", "int8", "int4", "unknown"
] as const
export type OpenRouterQuantization = (typeof OPENROUTER_QUANTIZATIONS)[number]

export interface OpenRouterMaxPrice {
  readonly prompt?: number      // USD per 1M prompt tokens
  readonly completion?: number  // USD per 1M completion tokens
  readonly image?: number       // USD per image
  readonly request?: number     // USD per request
}

export interface OpenRouterPercentileCutoffs {
  readonly p50?: number
  readonly p75?: number
  readonly p90?: number
  readonly p99?: number
}
export type OpenRouterThreshold = number | OpenRouterPercentileCutoffs
```

**Connection-level routing (`OpenRouterRouting` on `ProviderSettings.routing`):**
- `only?: ReadonlyArray<string>`
- `ignore?: ReadonlyArray<string>`
- `order?: ReadonlyArray<string>`
- `allow_fallbacks?: boolean`
- `sort?: OpenRouterSort`
- `zdr?: boolean`
- `data_collection?: "allow" | "deny"`
- `quantizations?: ReadonlyArray<OpenRouterQuantization>`
- `max_price?: OpenRouterMaxPrice`
- `preferred_min_throughput?: OpenRouterThreshold`
- `preferred_max_latency?: OpenRouterThreshold`
- `require_parameters?: boolean`
- `enforce_distillable_text?: boolean`
- `extra?: Readonly<Record<string, unknown>>` (unknown/future OpenRouter `provider` keys)

**Model-level routing (`ModelOpenRouterRouting` on `ModelSettings.routing`):**
Uses the same field names (preserving backwards compatibility with existing `Record<string, unknown>` rows) plus explicit clear/mode semantics:
- **Absent (`undefined`)**: inherit from connection.
- **Concrete value**: override connection for this model.
- **Explicit opt-out (`null`, `false`, or `"default"`)**: disable the connection's setting for this model.
- **`ignoreMode?: "extend" | "replace"`** (default `"extend"`):
  - `"extend"`: effective `ignore` is the deduplicated union of `connection.ignore` and `model.ignore`.
  - `"replace"`: effective `ignore` is `model.ignore ?? []` (setting `ignoreMode: "replace"` with an empty list clears the connection's blocklist for this model).

| Field | Connection default | Model override | Effective wire `payload.provider` |
|---|---|---|---|
| `zdr` | `true` | *(absent)* | `zdr: true` |
| `zdr` | `true` | `false` ("Allow non-ZDR") | *(omitted)* |
| `data_collection` | `"deny"` | `"allow"` | *(omitted — OR default)* |
| `sort` | `"price"` | `"default"` / `null` | *(omitted — OR smart routing)* |
| `sort` | `"price"` | `"throughput"` | `sort: "throughput"` |
| `allow_fallbacks` | `false` | `true` | `allow_fallbacks: true` |
| `only` | `["anthropic", "deepinfra"]` | *(absent)* | `only: ["anthropic", "deepinfra"]` |
| `only` | `["anthropic", "deepinfra"]` | `["venice"]` | `only: ["venice"]` |
| `only` | `["anthropic", "deepinfra"]` | `null` ("Any provider") | *(omitted)* |
| `order` | `["deepinfra", "fireworks"]` | `["together"]` | `order: ["together"]` (`null` clears) |
| `ignore` | `["chutes", "targon"]` | `ignoreMode: "extend"`, `ignore: ["deepinfra"]` | `ignore: ["chutes", "targon", "deepinfra"]` |
| `ignore` | `["chutes", "targon"]` | `ignoreMode: "replace"`, `ignore: ["deepinfra"]` | `ignore: ["deepinfra"]` |
| `ignore` | `["chutes", "targon"]` | `ignoreMode: "replace"`, `ignore: []` | *(omitted)* |
| `quantizations` | `["fp8", "bf16"]` | `null` ("Any quantization") | *(omitted)* |
| `max_price` | `{ prompt: 2, completion: 10 }` | `null` ("No price cap") | *(omitted)* |
| `preferred_min_throughput` / `preferred_max_latency` | set | `null` ("No preference") | *(omitted)* |
| `require_parameters` / `enforce_distillable_text` | `true` | `false` | *(omitted)* |

> **Important OpenRouter caveat (surfaced in UI help text):** OpenRouter evaluates request-level `provider.zdr` as an OR with ZDR settings enabled on `openrouter.ai` (account privacy settings / guardrails). Setting `zdr: false` on a model in Dreamspan cleanly overrides Dreamspan's connection-level `zdr: true`, but cannot disable ZDR enforced on the OpenRouter website itself.

### 3.2 Pure Merge & Diagnostic Helpers

1. **`mergeOpenRouterRouting(connectionRouting, modelRouting)`**:
   - Returns `{ wire, effective, provenance, conflicts }`:
     - `wire`: clean `Record<string, unknown> | undefined` ready for `payload.provider`. Strips Dreamspan-internal control keys (`ignoreMode`), `null` clear markers, default no-ops (`sort: "default"`, `zdr: false`, `data_collection: "allow"`, `require_parameters: false`, `enforce_distillable_text: false`, empty arrays/objects). Unknown legacy keys in raw `ModelSettings.routing` are preserved and merged over `connection.extra`. Returns `undefined` when empty.
     - `provenance`: per-field `"model" | "connection" | "default"` for UI indicators.
     - `conflicts`: explicit warnings when an entry in effective `only` or `order` is also matched by effective `ignore` (naming whether the block came from the connection in `Extend` mode or from the model itself).
2. **`evaluateEndpoints(endpoints, effectiveRouting)`**:
   - Evaluates each `ModelEndpoint` against the effective policy using OpenRouter's documented matching rules:
     - **Slug prefix matching:** base slug (`google-vertex`, `deepinfra`) matches all non-tier endpoints of that provider; full slug (`google-vertex/us-east5`, `deepinfra/fp4`) matches that exact tag or sub-regions beneath it. Tier endpoints (`priority`, `fast`, `turbo`, `flex`) only match when the tier suffix is named explicitly (or for priority endpoints already in the pool).
     - **Quantization grouping:** per OpenRouter docs, `fp4` matches `fp4`, `mxfp4`, and `nvfp4`; `fp8` matches `fp8` and `mxfp8`.
     - **ZDR:** excludes `zdr === "none"` when `effective.zdr === true`; marks `zdr === "safety_retention"` with a note that eligibility depends on the user's OpenRouter Safety Retention setting.
     - **Max price:** checks `endpoint.price.input <= max_price.prompt` and `endpoint.price.output <= max_price.completion` when set.
     - **Health:** flags `status !== 0` as degraded (not strictly excluded, visually warned).
   - Returns per-endpoint `{ eligible: boolean, reasons: string[], rank?: number, pinned: boolean }` and summary counts so the UI can immediately warn on 0 eligible endpoints before the user ever sends a request.

### 3.3 Deep Equality in `providerChanges()`

`sameSetting()` in `packages/shared/src/providerDefinitions.ts` currently performs a 1-level shallow comparison. Update it to use `canonicalJson(a) === canonicalJson(b)` so nested `ProviderSettings.routing` edits are stored and diffed accurately.

---

## 4. OpenRouter Discovery & Caching [P]

All catalog fetches use the connection's `Network` transport (`fetchFor`, honoring proxy/bypass/non-admin public-address rules), connection `baseUrl` (supporting regional endpoints like `https://eu.openrouter.ai/api/v1` and compatible gateways), `Authorization: Bearer` header when an API key is present, and the connection's `"auxiliary"` concurrency/rate-limit slot.

### 4.1 Expanded `ModelEndpoint` (`packages/shared/src/providers.ts`)

Add optional fields to `ModelEndpoint`:
- `tag: string` (exact routing slug)
- `name: string` (`provider_name`)
- `context?: number` (`context_length`)
- `maxOutput?: number` (`max_completion_tokens`)
- `price?: Price` (fix `endpointPrice()` in `modelLists.ts` to also parse `input_cache_write_1h` into `Price.cacheWriteLong`, both at top level and inside `overrides` tiers)
- `quantization?: string`
- `serviceTier?: string`
- `zdr?: "zdr" | "safety_retention" | "none"` (joined from `/endpoints/zdr`; omitted if ZDR fetch failed)
- `implicitCaching?: boolean` (`supports_implicit_caching`)
- `status?: number` (`0` = healthy, non-zero = degraded)
- `uptime30m?: number` (`uptime_last_30m`)
- `latencyP50Ms?: number` (`latency_last_30m?.p50`)
- `throughputP50?: number` (`throughput_last_30m?.p50`)
- `supportedParameters?: ReadonlyArray<string>`

### 4.2 Endpoints Path for Model Variants

Remove the `!slug.includes(":")` rejection in `endpointsPath()` (`packages/server/src/providers/modelLists.ts`). Live verification confirmed OpenRouter returns HTTP 200 for URL-encoded variant slugs (`meta-llama/llama-3.2-3b-instruct%3Afree/endpoints` and `deepseek/deepseek-v3.2%3Anitro/endpoints`).

### 4.3 ZDR Catalog (`GET {baseUrl}/endpoints/zdr`)

- Fetched on demand by `Providers` and cached in memory per base URL origin (6 h TTL; 10 min retry on failure; single-flight deduplicated).
- Stored in memory as a compact lookup `Map<modelId, Map<tag, boolean>>` (mapping to `safety_retention`).
- Joined into `ModelEndpoint.zdr` inside `refreshEndpoints`: match `model.key` first (for catalog variants like `:free`), falling back to `model.key.split(":")[0]` (for routing variants like `:nitro`, `:floor`, `:exacto`, `:online`, `:thinking`, `:extended`).
- If `/endpoints/zdr` fails, `refreshEndpoints` still succeeds with `zdr` omitted rather than failing or falsely labeling endpoints non-ZDR.

### 4.4 Global Provider Catalog (`GET {baseUrl}/providers`)

- Fetched on demand by `Providers` and cached in memory per base URL origin (24 h TTL; 10 min retry on failure; single-flight deduplicated).
- Decodes `slug`, `name`, `privacy_policy_url`, `terms_of_service_url`, `status_page_url`, `headquarters`, `datacenters`.
- Exposed via new RPC `ListOpenRouterProviders({ connectionId })` in `ProviderListApi` (`packages/shared/src/providerApi.ts`) for connection-level routing controls and model mass-edit.

---

## 5. Shared Resolution, OpenRouter Responses & ST Import [P]

### 5.1 Unified OpenRouter Detection (`isOpenRouterTarget`)

Add a shared helper recognizing OpenRouter connections across both APIs:
- `provider === "openrouter"`
- `kind === "openrouter"` or `kind === "openrouter-responses"`
- `isOpenRouterEndpoint(baseUrl)` (covers custom `openai-responses` or `openai-chat` connections pointed at `openrouter.ai`)

### 5.2 Built-in OpenRouter Responses API

- Register kind `openrouter-responses` in `packages/server/src/providers/builtins.ts`:
  - `id: "openrouter-responses"`, `label: "OpenRouter (Responses)"`, `piProvider: "openrouter"`, `api: "openai-responses"`, `streams: openAIResponsesApi()`, `defaultBaseUrl: "https://openrouter.ai/api/v1"`, `list: "openai"`.
- Offer both API types on the `openrouter` provider in `packages/shared/src/providerDefinitions.ts`:
  - Chat Completions (`id: "openrouter"`, default)
  - Responses (`id: "openrouter-responses"`, `"OpenAI’s Responses API through OpenRouter. Stateless; keeps reasoning across tools."`)
  - `defaultFor: ["openrouter", "openrouter-responses"]`.
- Emit `provider: settings.routing` in `packages/server/src/assembler/wire.ts` whenever `isOpenRouterTarget` is true (both Chat Completions and Responses, including custom `openai-responses` connections pointed at `openrouter.ai`).
- Update `usageObservers["openai-responses"]` in `packages/server/src/providers/usage.ts` to also capture numeric `usage.cost` into `capture.reportedCost` and string `response.provider` (or `event.provider`) into `capture.upstream` when present.
- Allow `refreshEndpoints` and `ListOpenRouterProviders` on any connection matching `isOpenRouterTarget`.
- Update `warmth.ts` (`after?.kind === "openrouter"` → OpenRouter target check) so routing changes invalidate cache warmth on OpenRouter Responses connections too.

### 5.3 Single-Path Routing Resolution

- `resolveModel()` merges `provider.routing` and model `routing` via `mergeOpenRouterRouting()` and stores the clean wire object in `effective.settings.routing`.
- Update direct routing callers (`modelPrice`, `priceSources.ts`, `Providers.ts` `ensureEndpoints`, `modelTable.tsx`, `ModelSettingsEditor.tsx`) to pass connection `providerSettings` so pinned pricing, shims, cache policy, Alibaba/Claude markers, and warmth all read the merged routing.
- `connections_cache_revision` trigger already bumps on `provider_settings_json` updates, so changing connection routing automatically invalidates stale cache warmth.

### 5.4 SillyTavern Preset Import (`packages/server/src/formats/presetSettings.ts`)

- Import `openrouter_providers` (normalizing ST provider display names such as `"Amazon Bedrock"` → `"amazon-bedrock"`, `"Google Vertex"` → `"google-vertex"`, `"DeepInfra"` → `"deepinfra"`, etc.), `openrouter_allow_fallbacks` → `routing.allow_fallbacks`, and `openrouter_quantizations` → `routing.quantizations` into `ModelSettings.routing`.

---

## 6. UI Design [P]

All UI uses Dreamspan's semantic tokens and `packages/client/src/ui/` components.

### 6.1 Connection Settings (OpenRouter Connections)

Add a dedicated **Provider routing** section on `NewConnectionForm` and `SettingsSection` (`detail.tsx` / `providerFields.tsx`) for OpenRouter connections:
- **Primary controls:**
  - **Sort priority:** `OpenRouter default` | `Lowest price` | `Highest throughput` | `Lowest latency`
  - **Zero Data Retention (ZDR) only:** switch with note on Safety Retention and per-model overrides
  - **Data collection:** `Allow (OpenRouter default)` | `Deny (no logging/training)`
  - **Only these providers (`only`):** searchable multi-select chips backed by `ListOpenRouterProviders` (showing provider name, slug, datacenter region), with custom slug entry
  - **Never these providers (`ignore`):** same searchable multi-select chips
  - **Preferred order (`order`):** ordered chip list + **Allow fallbacks** switch
- **More constraints** (collapsible disclosure):
  - `Quantizations` multi-select chips
  - `Max price` (`Prompt $/1M`, `Completion $/1M`, optional `Image $`, `Request $`)
  - `Performance preferences` (`Min throughput tok/s`, `Max latency s`, with optional percentile selector `p50` / `p75` / `p90` / `p99`)
  - `Require all parameters` switch (`require_parameters`)
  - `Distillable text only` switch (`enforce_distillable_text`)
  - `Extra routing options` key-value rows (escape hatch)

### 6.2 Model Settings (OpenRouter Models)

Promote **Provider routing** out of `Advanced` into its own top-level group/section in `ModelSettingsEditor.tsx` (implemented in a dedicated `OpenRouterRoutingEditor.tsx` component):
- **Auto-fetch on open:** `useEndpointsFetch` runs whenever an OpenRouter model's editor opens and `endpointsStale(model.upstream.endpoints, now)` is true (with a manual **Refresh** button and last-updated timestamp).
- **Interactive Endpoints List:** for each endpoint returned by OpenRouter:
  - Provider name & exact variant slug (`DeepInfra` · `deepinfra/fp4`)
  - Privacy badge: `ZDR`, `Safety retention`, or `Non-ZDR` (or omitted/unknown if ZDR catalog unavailable)
  - Price per 1M tokens: input / output + cache read/write (with discount and prompt-length tier details in tooltip)
  - Specs & live health: quantization (`fp4`), context/output (`164k / 147k`, flagged when smaller than model headline context), live TTFT / tok/s / 30m uptime when present, degraded badge if `status !== 0`
  - Compatibility badge if a Dreamspan `RouteRule` shim applies (e.g. `No prefill`)
  - Eligibility indicator against the merged connection + model routing (dimmed with explicit exclusion reason when filtered out)
  - 1-click actions: **Pin / Only** (toggle exact endpoint tag or base provider slug), **Prefer** (add to `order` + move up/down), **Exclude** (add to `ignore`)
- **Per-Model Policy Controls:** each control explicitly shows the inherited connection default:
  - **Sort:** `Connection default (<value>)` | `OpenRouter default` | `Lowest price` | `Highest throughput` | `Lowest latency`
  - **ZDR:** `Connection default (On/Off)` | `ZDR only` | `Allow non-ZDR`
  - **Data collection:** `Connection default (Allow/Deny)` | `Allow` | `Deny`
  - **Fallbacks:** `Connection default (Allow/Forbid)` | `Allow` | `Forbid`
  - **Allowlist (`only`):** when connection sets `only`, choose `Use connection allowlist` | `Custom for this model` | `Allow any provider`
  - **Blocklist (`ignore`):** explicit **Extend connection list** vs. **Replace connection list** toggle, showing inherited connection-blocked providers clearly when extending
  - **More constraints** (collapsible): `Quantizations`, `Max price`, `Min throughput`, `Max latency`, `Require parameters`, `Distillable text`, `Extra routing options` — each supporting `Inherit` / `Custom` / `Clear (no limit)`.
- **Validation & Transparency:**
  - Inline alert whenever 0 endpoints match the effective routing (naming the blocking constraint) or when `only`/`order` conflicts with an active `ignore` entry (e.g. offering a 1-click switch to `Replace` mode).
  - Compact collapsible **Effective `provider` payload** preview showing the exact JSON Dreamspan will send.

### 6.3 Model Table & Mass Edit

- **Model table (`modelTable.tsx`):** resolve models with connection `providerSettings` so connection-pinned pricing applies everywhere; show a compact badge on models with model-specific routing overrides.
- **Mass edit (`ModelMassEdit.tsx`):** uses `ListOpenRouterProviders` for provider pickers (omitting the single-model endpoints table when multiple models are selected).

---

## 7. Verification Plan [P]

Targeted tests to add/update during implementation:
- **Shared unit tests:** `mergeOpenRouterRouting` (all inherit/override/clear combinations, explicit `ignoreMode: "extend" | "replace"`, conflict detection, wire stripping, legacy raw key preservation), `evaluateEndpoints` (slug prefix matching, `fp4`/`fp8` quantization groups, ZDR & Safety Retention, `max_price`), `sameSetting` deep equality.
- **Server unit tests:** `endpointsOf` (`input_cache_write_1h` → `cacheWriteLong`, variant `:free`/`:nitro` paths, rich metadata decoding), ZDR catalog join + cache TTL + graceful failure fallback, `ListOpenRouterProviders` RPC + user/admin isolation, `openrouter-responses` wire emission + `usage.cost` capture, ST preset import (`openrouter_allow_fallbacks`, `openrouter_quantizations`, display name normalization).
- **Client / Playwright E2E tests:** connection-level routing form save/reload, model-level endpoint picker display (ZDR badges, pricing, eligibility filtering, 0-match warning, `Extend` vs `Replace` blocklist), and Responses API option in the OpenRouter new-connection flow.
