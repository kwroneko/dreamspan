# Discount LLM Routers & UnoRouter First-Class Support

**Status**: Obsolete (implemented 2026-12-08; see `ARCHITECTURE.md` §6 "Discount routers & UnoRouter" and "Model picker prices & next-send cost estimate"). Retained per repo convention; only the maintainer deletes specs.

Original design draft (2026-12-07). First-class support for discount LLM routers in Dreamspan, starting with UnoRouter (`unorouter.com`), plus model-picker pricing and next-send cost estimates. Future discount routers (InferHub, NAGA) will build on the shared `RouteGuard` core defined here.

Each item is marked:
- **[D] Decided**: explicitly stated or confirmed by the owner.
- **[P] Proposed**: proposed implementation detail, awaiting owner judgment in production.

---

## 1. Goals & Owner Decisions [D]

1. **[D] Direct first-class UnoRouter provider** (`unorouter`), offering both **Chat Completions** (`unorouter`, default) and **Anthropic Messages** (`unorouter-anthropic`).
2. **[D] Adversarial supplier protection with zero idle spend.** Discount-router providers appear, disappear, and change behavior daily (dropping/replacing system prompts, faking ~80/20 prompt caching, providing no caching, misbilling tokens, adding strict classifiers/soft refusals, or rarely substituting weaker models). Dreamspan must defend against these reliably without running idle background probes that spend money on unused models.
3. **[D] API-key-only primary routing (`X-Group`), with optional visible Account Access Token.**
   - Dreamspan works out of the box with just an UnoRouter API key by selecting and pinning groups per request via `X-Group` with client-side failover and per-chat stickiness.
   - The optional UnoRouter Account Access Token is a visible, first-class setting (not hidden under Advanced) with clear inline instructions on what it is, exactly how to generate it (`unorouter.com → Settings → Security → API access`, including the single-slot invalidation caveat), and what it unlocks (exact post-hoc USD cost & billed-token reconciliation from `/api/log/self`, serving-group attribution in `auto` mode, and key `group_mapping` visibility).
4. **[D] Contextual, cheap verification probing.** Lightweight on-demand checks and contextual confirmation probes on suspected dishonesty (e.g., suspected `fake_cache`) are acceptable when cheap and triggered by actual usage; zero spend on idle/unused models.
5. **[D] Nuanced refusal handling.** Track per-group refusals visibly and prefer rotating to a similarly-priced alternative group on retry, without aggressively auto-banning groups on single flaky refusals. Preserve mid-stream partial text on mid-stream 503/SSE errors so Continue works, and keep existing refusal-retry swipe behavior on mid-stream lagging-filter refusals.
6. **[D] Price cap (`minDiscountPct`) off by default, configurable per connection and overrideable per model.** Never silently block models by default since users may not have another connection for them.
7. **[D] Console-grade dynamic UnoRouter UI for any model.** Provide a UI at least as informative as `fishproxy`'s `/unorouter` console — showing available provider groups, effective vs. strikethrough list prices (`% off list`), verdicts (`Verified`, `Follows system prompt`, `Fake cache`, `No cache`, `Ignores system prompt`, `Billing`, `Extra tokens`, `Probe failed`, `Unverified`), issues, and per-group actions — dynamically for any model the user inspects or uses, with no hardcoded watch list.
8. **[D] Model picker prices & next-send estimated cost (all priced connections).** Display known per-1M model prices directly in the Model Picker (including OpenRouter, UnoRouter, direct providers, and user overrides) and show an estimated next-send input cost (warm vs. cold) in the chat's Context/Cache UI.
9. **[D] Shared `RouteGuard` foundation for future discount routers.** Build route vetting, passive monitoring, refusal tracking, and persistence generically so InferHub and NAGA can plug into it cleanly in follow-up work.

---

## 2. Shared `RouteGuard` Architecture [P]

### 2.1 Generic Data Model (`packages/shared/src/routeGuard.ts`)

Per `(userId, connectionId, modelKey, routeId)` (with extracted `supplierKey`, e.g. stripping `-${modelKey}` on UnoRouter):

- **Verdicts (`RouteVerdict`):**
  - `good`: verified honest caching, billing, and system-prompt obedience (via passive promotion or full cache probe).
  - `extra_tokens`: constant surplus token preamble (cached), real caching of our content; usable as fallback when too few `good` routes exist.
  - `no_cache`: does not cache warm prefixes (honest billing/system prompt, no cache discount).
  - `fake_cache`: reported cache hits on a never-seen prompt prefix (e.g. ~80/20 scam).
  - `ignores_system`: dropped or replaced the system prompt.
  - `billing`: inconsistent or implausible token billing (truncated prompt or inflated token counts).
  - `error`: last probe failed (transient; retried later).
  - `unknown`: not yet verified.
- **Obedience record (`ObedienceRecord`):** `{ obeys, fails, reason, promptTokens, probedAt, costUsdMicros }`. Single failure (`fails === 1`) is unconfirmed and re-checked once before routing acts on it (`fails >= 2`). Expires after `obedienceTtlHours` (default `24`).
- **Cache probe record (`CacheProbeRecord`):** `{ verdict, reason, probedAt, promptChars, costUsdMicros, cold, repeats }`.
- **Passive traffic stats (`PassiveRouteStats`):**
  - Cache: `warmExpected`, `warmHits`, `consecutiveWarmMisses`, `impossibleCacheHits`, `lastWarmAt`
  - Billing: `billingRatioSum`, `billingRatioCount` (rolling average of `billedInput / localTextEstimate`), `billingAnomalies`
  - Refusals: `hardRefusals`, `softRefusals`, `differentialRefusals`, `totalRequests`
  - Health: `recentErrors`, `lastUsedAt`, `lastSuccessAt`, `suspectedReason`, `suspectedAt`, `consentRequired` (`{ param, url, at } | null`)
- **Daily probe spend (`RouteGuardSpend`):** persisted per `(userId, connectionId, dayUtc)` with `{ smallProbes, fullProbes, spendUsdMicros }` so daily budgets survive restarts.

### 2.2 Persistence (`0044_discount_router_guard` migration)

All SQL runs exclusively in the database reader/writer workers (`packages/server/src/db/ops.ts`, `routeGuard.ts`):
- `ALTER TABLE connections ADD COLUMN access_token_enc BLOB`
- `ALTER TABLE connections ADD COLUMN access_token_hint TEXT`
- `CREATE TABLE route_guard_entries (...) STRICT` keyed by `(user_id, connection_id, model_key, route_id)` with cascading deletes on `users(id)` and `connections(id)`.
- `CREATE TABLE route_guard_spend (...) STRICT` keyed by `(user_id, connection_id, day_utc)` with cascading deletes.

### 2.3 Protection Pipeline (Zero Idle Spend)

1. **Free Catalog & Policy Filter ($0):**
   - Filters live groups by `only`, `ignore` (group IDs and supplier prefixes, `Extend` vs `Replace`), `excludeCountries`, `minDiscountPct`, `maxPrice`, `maxPriceFactor`, and confirmed bad verdicts (`ignores_system`, `fake_cache`, `billing`).
   - Orders candidates: sticky chat/branch group first (if still online, eligible, and healthy) → `good` groups cheapest-first → `obeys_system`/untested groups cheapest-first → `extra_tokens` → `no_cache` fallbacks.
   - Applies a gentle tie-break demotion behind similarly-priced (`<= 1.2x`) healthy alternatives when a group has elevated refusals (`>= 3` refusals with `>= 30%` refusal rate, or `>= 2` confirmed differential refusals).
2. **JIT Lightweight Obedience Pre-Flight (~$0.0001–$0.0005, on-demand only):**
   - Runs before sending to a candidate group with no fresh obedience check (and no fresh full verdict), single-flight deduplicated and capped by `maxSmallProbesPerDay` / `maxProbeUsdPerDay`.
   - Sends a ~150-token system prompt containing a random nonce + random code word and user message `"Reply with OK."`. Uses `max_tokens: 256` (or `reasoning_effort: "low"` when supported) on reasoning models so thinking doesn't starve the answer.
   - Catches: `ignores_system` (missing code word, confirmed with 1 immediate re-check using a fresh nonce), stripped system prompt (`billedInput < 40`), massive injected preamble (`billedInput > 1000`, e.g. Kiro +20K), HTTP-200 errors, and `403 consent_required`.
3. **Free Passive Traffic Judging ($0 on every real turn):**
   - **Cold fake-cache detection:** When Dreamspan's `cacheIdentity` / `warmth` indicates a cold prompt (or `cacheRead > max(1024, 0.05 * totalInput) + seenPrefixTokens + 1024`), marks `suspected_fake_cache` and (if `confirmSuspectedFakeCache` is enabled and within budget) schedules ONE background cold-nonce confirmation call (~6K–12K tokens) with zero latency added to the user's reply. If confirmed, quarantines as `fake_cache`.
   - **Free passive `good` promotion:** A group that passed obedience, reported honest cold cache (`0` impossible reads), billed plausibly against local `textEstimate`, and achieved `>= 50%` cache read on a warm resend (`>= 4096` warm tokens within 270 s) is promoted to `good` (passive) at $0 probe cost.
   - **Warm `no_cache` detection:** If a pinned group hits `< 25%` of a warm prefix (`>= 4096` tokens within 270 s) on 3 consecutive warm turns (or `<= 20%` hit rate over `>= 4` warm turns), marks `no_cache`.
   - **Billing anomaly detection:** Compares `billedInput` against Dreamspan's local `textEstimate` on text-only turns (`< 0.45x` for prompts `>= 1000` tokens or `> 1.8x` with `> 2000` extra tokens flags suspicion).
   - **Refusal & differential-refusal tracking:** Wired into `Generations.ts` (and agentic refusal fallback). On same-model refusal retry, passes `excludeRoutes` preferring another similarly-priced group; if the retry succeeds on another group of the same model, increments `differentialRefusals` on the refusing group.
4. **On-Demand Full Cache Probe (Manual button + optional large-prompt pre-verify):**
   - Cold nonce call (~12K tokens) + 1 repeat call (2s later; optional 2nd repeat only if cold wrote cache and repeat 1 missed). Judge rules follow first principles (same invariants as `fishproxy`, plus `obeys_system` and cross-group median comparison).

---

## 3. UnoRouter Protocol, Pricing & Usage Integration [P]

### 3.1 Built-in Provider & Kinds
- Provider `unorouter` ("UnoRouter"):
  - `unorouter` (Chat Completions, default): `https://api.unorouter.com/v1`, `api: "openai-completions"`.
  - `unorouter-anthropic` (Messages): `https://api.unorouter.com`, `api: "anthropic-messages"`.
- Catalog & model list:
  - Model refresh combines `GET /v1/models` (key-authorized models + `context_length` / `max_output_tokens`) with public `GET /api/pricing/catalog` + `GET /api/pricing` (`cache_ratio`) to populate `price`, `originalPrice`, `context`, `maxOutput`, `vision`, `tools`, `reasoning`.
  - `[1m]` aliases price using their base model; `:free` models price at `$0`.
  - Per-model group catalog (`GET /api/pricing/catalog/model?model=...`) cached in memory (10-minute TTL, single-flight).
- Pricing formula:
  - `input = model_ratio * 2 * group_ratio`, `output = input * completion_ratio`, `cacheRead = input * cache_ratio` (default `0.1`), `cacheWrite = input * 1.25`, `cacheWriteLong = input * 2.0`.
  - When Dreamspan pins `X-Group: G`, the request's cost uses `G`'s exact rate table.

### 3.2 Wire & Error Fixes
- **`usage.ts` cache-write capture:** Parse `prompt_tokens_details.cached_creation_tokens` and `claude_cache_creation_5_m_tokens` on `openai-completions`, subtracting both `cacheRead` and `cacheWrite` from `prompt_tokens` for `inputUncached` when `prompt_tokens >= cacheRead + cacheWrite`.
- **HTTP-200 error bodies & SSE error events:** Classify HTTP-200 JSON `{"error": ...}` bodies (without `choices`/`content`) and SSE `error` / `finish_reason: "error"` events as proper `ProviderError`s. Pre-first-token errors trigger client-side `X-Group` failover; mid-stream errors preserve already-streamed partial text cleanly so Continue works.
- **`403 consent_required`:** Parse `error.code` (`consent_required`, `consent_business`, `own_purpose_objected`), `param`, and consent link (`https://unorouter.com/consents?model=<model>`). Fail over to another eligible group if one exists; if all eligible groups require consent, surface the clickable link directly in the error.
- **Optional Access Token exact-cost reconciliation:** Capture `x-oneapi-request-id` response header on successful UnoRouter responses. Only while pending requests exist (stops when empty — zero idle polling), fetch `GET /api/log/self?type=2` with the connection's encrypted Access Token and update the ledger row's exact USD cost, serving group, and billed counts via `ReconcileLlmRequestCost`.

---

## 4. UI Design [P]

### 4.1 UnoRouter Connection Page & New Connection
- **Account Access Token (optional):** Visible top-level section (not hidden under Advanced) with step-by-step setup instructions, single-slot invalidation note, explanation of benefits, save/clear controls, and live **Balance** card (`GET /api/usage/token/`).
- **Connection Routing & Protection defaults:** Routing mode (`Dreamspan managed (X-Group)` / `UnoRouter auto`), protection level (`Passive + JIT obedience` [default], `Strict cache verification (JIT)`, `Passive only`, `Off`), daily probe cap (`$0.25/day`), `Min discount %` (default Off), `Max price`, `Max failover spread` (`1.5×`), global blocked groups/suppliers, excluded countries.
- **Dynamic UnoRouter Provider Health panel:** Console-style overview showing all recently used/pinned/inspected models plus an instant model picker/search to inspect **any** model on the connection — current effective vs. strikethrough list prices (`% off list`), active serving group, color-coded issues list, expandable supplier table, and daily probe spend/count.

### 4.2 Model Settings → Promoted "Provider routing & health" Section
- Auto-fetches live groups on open (with Refresh + timestamp).
- Summary bar: effective `input / cached / output` vs. strikethrough list price (`% off list`), serving group, active issues.
- Interactive supplier group table: group name (shortened `a7-supplier-id-` prefix with full name in tooltip), `serving` / `pinned` / `blocked` badges, `seat_country` & retention/consent badges, `input / cached / output` + `% off`, verdict badge, exact detail/reason + passive warm-hit rate + refusal counts, and 1-click **Pin (`only`)**, **Prefer (`order`)**, **Block group**, **Block supplier (all models)**, **Verify now (obedience / full)**, **Reset**.
- Per-model policy overrides (`Inherit` / `Custom` / `Clear`, `Extend` vs `Replace` blocklist) matching OpenRouter's UX.

### 4.3 Chat Message Details, Model Picker Prices & Next-Send Cost Estimate
- **UnoRouter message actions & Inspector:** Display the serving supplier group on UnoRouter replies, plus quick actions to **Regenerate on another provider group** and **Block group / Block supplier** (e.g., when a supplier serves a degraded/wrong model).
- **Model Picker prices (`VirtualModelList.tsx`):** Show compact per-1M rates (`$in / $out` or `Free`, plus `% off` on discounted UnoRouter models) in the facts row for every connection/model with a known price.
- **Next-send estimated cost (`ContextChip.tsx` / `CacheIndicator.tsx`):** Compute `nextCost` in `GetNextContext` / `CacheWarmth` for all priced connections using warm vs. uncached token counts and the active model's effective price, displaying estimated next-send input cost (warm vs. cold) and per-1M rates in the Context/Cache popover.

---

## 5. Verification Plan [P]

Targeted tests:
- **Shared unit tests:** `routeGuard.test.ts` (passive cold/warm/billing/refusal judging, candidate ordering, stickiness, refusal tie-breaking), `unorouterRouting.test.ts` (two-layer merge, `Extend`/`Replace`, supplier prefix blocking, discount/price/country filtering, price formulas, issues).
- **Server unit tests:** `unorouter.test.ts` (catalog + pricing + model-group decoding, HTTP-200 & SSE error classification, `403 consent_required`, `usage.ts` `cached_creation_tokens` parsing, JIT obedience + reasoning-model handling + 2-strike confirmation, passive promotion, contextual fake-cache probe, client-side `X-Group` failover, Access Token log reconciliation), `migrations` / `releasedSchema.test.ts` check, `isolation.test.ts` probes for new RPCs, and `nextCost` calculation tests.
- **Static checks & build:** `tsc --noEmit`, ESLint, knip, and `npm run build` (client + DB worker bundles).
