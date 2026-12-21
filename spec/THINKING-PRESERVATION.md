# Preserved Thinking, Append-Only Context, and Provider-Native Compaction

**Status**: Obsolete (Implemented 2026-12-20 — Phases 1, 2, and 3 shipped). Implementation is documented in [ARCHITECTURE.md](../ARCHITECTURE.md) under *"Preserved Thinking, Append-Only Context, Provider-Native Compaction & Persistent Workflow Stages"*. Kept as historical design record; only the maintainer deletes specs.

Each item is marked as in [DESIGN.md](DESIGN.md):
- **[D] Decided**: explicitly stated or confirmed by the owner (2026-12-20).
- **[P] Proposed**: suggested design detail, not yet confirmed.
- **[O] Open**: needs owner confirmation or live empirical verification before/during implementation.

---

## 1. Motivation & Core Principles

### 1.1 Why Preserved Thinking Fails Today
Most of Dreamspan's RP stack follows SillyTavern's **Constructed Context** model: thinking is stripped between turns, agentic rollouts reset to prose after each reply, and sliding/volatile prompt pieces (`endOfRequest`, `GROUP_NUDGE`, depth notes, sticky lorebooks, `<working_context>`) are re-assembled on every request. That model keeps story context compact and LCM summaries clean, and **[D] remains the default for RP chats**.

However, frontier agentic models are trained to preserve their thinking (and tool calls) across turns indefinitely, and frontier labs now enforce strict cryptographic constraints on encrypted thinking traces:
1. **Encrypted & account/model-bound:** Closed frontier providers return opaque signatures or encrypted blobs tied to the writing model and provider org/account.
2. **Prefix-bound ("prefix-locked"):** Modern frontier models (such as Anthropic Claude 5.5+ / Fable 5.1+ / Mythos 5.1+ and OpenAI GPT-6.2+) bind each thinking block to everything that preceded it in the request. Modifying, sliding, or deleting anything earlier in the prompt invalidates the block (HTTP 400 on Anthropic without `drop_block`; silent drop on OpenAI Responses).
3. **Broken even in Workshops today:** Workshops are coding/work agents that benefit most from in-distribution thinking, yet they currently strip 100% of signed thinking between Turn 1 and Turn 2 because [workshopHistory.ts](../packages/server/src/agent/workshopHistory.ts) omits `thinkingRecord` (**B1**), [stages.ts](../packages/server/src/assembler/stages.ts) injects workshop instructions and `turnNotes` into a disappearing `endOfRequest` tail, [Providers.ts](../packages/server/src/providers/Providers.ts) + [thinkingBinding.ts](../packages/server/src/providers/thinkingBinding.ts) unconditionally force `prefix: true` on all tool runs (**B9**), and Workshop LCM rebuilds uncached JSON transcripts with a stale 4,000-token chunk cap (**B2**).

### 1.2 Core Design Principles
- **[D] Workshops work in-distribution out of the box.** Workshops are Phase 1 priority: preserved thinking (`All turns`), append-only turn mechanics, provider-native compaction enabled by default with automatic LCM fallback/handoff, and KV-cached Workshop LCM.
- **[D] Default RP stays Constructed Context.** Standard RP keeps stripping thinking and running clean story-only LCM. In-distribution RP is strictly opt-in.
- **[D] Intra-turn tool-loop reasoning is unconditional.** Preserving reasoning inside an active multi-step tool loop is required in every circumstance across all providers and is outside optional cross-turn settings.
- **[D] Preserved thinking ≠ prefix-bound.** Models without prefix-binding restrictions (open-weight models like DeepSeek, GLM, Qwen, Kimi, MiniMax, local servers, plus Claude 4.x–5.4 and GPT-5.x–6.1) preserve thinking cleanly even with sliding depth notes and constructed context. Optional features (such as Notes) must never be crippled globally solely because some models are prefix-bound.
- **[D] Three orthogonal axes** (never collapsed together):
  1. **Continuity (`Per-turn reset` vs. `Persistent`):** Whether an agent wipes its tool calls and intermediate steps after each turn (prose only), or keeps its tool calls, results, and turn continuity across turns until compaction.
  2. **Context discipline (`Constructed` vs. `Append-Only`):** Whether the context permits sliding/mutating elements (depth-0 Author's Notes, sliding `<working_context>`/`pin_context`, disappearing `GROUP_NUDGE`, classic sticky/cooldown lorebooks, `parallel` chat merges), OR requires earlier turns to remain immutable (`Append-Only`). For example, a **`Persistent` + `Constructed` + `Thinking = All`** agent is completely valid on unrestricted models (preserving tool calls AND thinking while keeping sliding depth notes / `<working_context>` at the bottom), just as a **`Per-turn reset` (prose only) + `Append-Only` + `Thinking = All`** writer is valid for plain RP on prefix-locked models.
  3. **Thinking preservation (`Off` / `Last N` / `All`):** Whether prior turns' thinking blocks are replayed across turns.
- **[P] Model-switch stability invariant:** **Context discipline (`Constructed` vs. `Append-Only`)** owns tool availability (such as `pin_context`) and prompt/note shape. A model's **`thinkingBinding`** capability ONLY governs signature verification and Thinking Health warnings — switching between a prefix-locked model and an unrestricted model mid-chat never silently adds/removes tools or mutates note formatting.

---

## 2. Provider Contracts & Wire Semantics

Thinking preservation splits into six provider contracts (analogous to `cacheContract` / `cacheLayout` in [providerDefinitions.ts](../packages/shared/src/providerDefinitions.ts)):

| Provider / Kind IDs | Wire API | Format | Prefix Binding? | Scope Binding | Mismatch & Telemetry | Native Compaction |
|---|---|---|---|---|---|---|
| **Anthropic Direct** (`anthropic`) | `anthropic-messages` | `thinking` (`signature`), `redacted_thinking` (`data`) | **Yes** on Opus/Sonnet/Haiku 5.5+ & Fable/Mythos 5.1+ ([claudeThinking.ts:97-101](../packages/server/src/providers/claudeThinking.ts#L97-L101)); **No** on Opus/Sonnet/Haiku 4.x–5.4 | Unbroken chain (`prev`) + Model + Org | Default **400**. With beta `thinking-binding-controls-2026-08-01` + `prefix_mismatch_behavior: "drop_block"` → drops & reports `input_transformations` (`thinking_dropped`) | `compact-2026-09-04` (on-demand signed `compaction` block with plaintext `content` + custom `instructions`) |
| **Anthropic (AWS Bedrock)** (`anthropic-bedrock`) | `anthropic-messages` (`InvokeModelWithResponseStream`) | Same | Same | Unbroken chain + Model + AWS Account | Same; betas MUST be in JSON body `anthropic_beta` | `compact-2026-09-04` on `InvokeModel` **[O: live]** |
| **Anthropic (Google Vertex)** (`anthropic-vertex`) | `anthropic-messages` (`:streamRawPredict`) | Same | Same | Unbroken chain + Model + GCP Project | Same; [vertex.ts:163,195-197](../packages/server/src/providers/vertex.ts#L163) forwards `anthropic-beta` header | `compact-2026-09-04` on `:streamRawPredict` **[O: live]** |
| **OpenAI Direct** (`openai`) | `openai-responses` (`store: false`) | `type: "reasoning"` (`id`, `summary`, `encrypted_content`) via `include: ["reasoning.encrypted_content"]` | **GPT-6.2+: Yes** (silent drop); **≤ GPT-6.1 / o-series: No** | Model + Org (+ prefix on GPT-6.2+). `reasoning.context`: `"all_turns"` (default GPT-5.6+) vs `"current_turn"` | GPT-6.2+ silently drops mismatched reasoning items & reports `input_transformations` (`prefix_mismatch`) | `POST /v1/responses/compact` + `context_management` (`compact_threshold`) returning opaque `compaction` item (`encrypted_content`) |
| **OpenAI (AWS Bedrock)** (`openai-responses-bedrock`) | `openai-responses` (`/openai/v1`) | Same Responses API | Follows GPT family | Model + AWS Account | Same Responses semantics | `/openai/v1/responses/compact` **[O: live]** |
| **OpenAI Chat Completions** (`openai-chat`, `openai-chat-bedrock`) | `openai-completions` | None for closed GPT models | N/A | N/A | N/A | None |
| **Google AI Studio** (`google`, `inferhub-google`) | `google-generative-ai` | `thoughtSignature` (opaque base64) on `text`, `thought`, and `functionCall` parts | **Unknown on Gemini 3/4** **[O: live test `L5`]** | Same model & provider; missing `functionCall` signature → **400** unless sentinel `"skip_thought_signature_validator"` is sent | 400 `INVALID_ARGUMENT` on missing/bad `functionCall` signature | None |
| **OpenRouter** (`openrouter`, `openrouter-responses`) | `openai-completions` / `openai-responses` | `reasoning_details[]` or plain `reasoning` | Inherits upstream | **Upstream org binding:** unpinned routing can hop Anthropic ↔ Bedrock ↔ Vertex | No Anthropic `drop_block` beta on Chat Completions | Responses proxy **[O: live]** |
| **Discount Routers** (`unorouter`, `unorouter-anthropic`, `inferhub`, `inferhub-anthropic`, `inferhub-responses`, `naga`, `naga-anthropic`, `naga-responses`) | Messages / Responses / Chat | Same as dialect | Inherits upstream | **Supplier-group / seller org binding:** failover invalidates prior signatures | Upstream org mismatch on hop | Varies by upstream **[O: live]** |
| **DeepSeek** (`deepseek`) | `openai-completions` | Plain `reasoning_content` | **No** | Required inside active tool-call loops (400 if omitted) | 400 if omitted inside tool loop | None (plain text; LCM works freely) |
| **Open-Weight / Local** (`openai-compatible`, GLM, Qwen, Kimi, MiniMax, `llama.cpp`, `vLLM`, `SGLang`) | `openai-completions` | Plain `reasoning_content` / `reasoning` | **No** | None. GLM 4.7–5.3 needs `thinking.clear_thinking: false` (default `false` on GLM 5.4) | No prefix errors; freely compatible with LCM & Constructed Context | None needed (plain text) |

### 2.1 Automatic Wire-Level Reasoning Controls **[D]**
Provider-specific wire switches required to make Dreamspan's thinking-preservation setting take effect are **derived automatically** — no redundant per-provider UI toggles:
- **OpenAI Responses `reasoning.context`:** Send `"all_turns"` whenever cross-turn thinking preservation is active (`Last N` or `All`), and `"current_turn"` when `Off`. Inspect OpenAI's echoed `reasoning.context` on the response so UI telemetry accurately reports if an older model fell back to `"current_turn"`. *(Note: `pi-ai` does not yet expose `reasoning.context` or Responses `input_transformations`; Dreamspan wires these via `onPayload` and `onProviderStreamEvent`.)*
- **GLM `thinking.clear_thinking`:** On GLM reasoning models (GLM-4.7, 5.x), automatically send `clear_thinking: false` when cross-turn thinking preservation is active (and omit / `true` when `Off`).
- **DeepSeek & `openai-compatible`:** Remove the hardcoded blanket cross-turn refusal for `deepseek` in [reasoningReplay.ts:183-187](../packages/server/src/assembler/reasoningReplay.ts#L183-L187) and add `openai-compatible` support (**B8**). Actually send `reasoning_content` when cross-turn thinking preservation is enabled so tool turns and future DeepSeek models work without artificial blocks; verify current DeepSeek models empirically in `L7`.

### 2.2 Multi-Upstream Router Policy **[D]**
- Fix **B7** unconditionally so `connectionStamp` captures the effective serving upstream (`unoRouter?.group`, model-level routing overrides, `options.excludeRoutes`, `inferHub` / `naga` routing, and pinned OpenRouter provider slug) and cleanly drops org-mismatched signatures when routes change. **[P]** On unpinned OpenRouter / InferHub auto / Naga auto where the serving upstream is only returned *after* the response (`outcome.event.upstream`), record the returned upstream alongside `connectionStamp` to complement `drop_block`.
- **Never refuse unpinned routes outright.** When thinking preservation is enabled on an unpinned multi-upstream route (e.g., OpenRouter Anthropic/OpenAI without a pinned provider + `allow_fallbacks: false`, or UnoRouter/InferHub auto-failover), allow requests using `drop_block` / `bindThinking` as the safety net and display a non-blocking Thinking Health warning with a direct link/hint to pin the upstream in routing settings.

---

## 3. Concrete Bugs to Fix (Phase 1 Baseline)

These are verified defects in existing code to fix regardless of product toggles:

- **[B1] Workshops strip `thinkingRecord` and boundary `thinking` across turns** ([workshopHistory.ts:33-34,47-58](../packages/server/src/agent/workshopHistory.ts#L33-L58), [thinkingBinding.ts:519](../packages/server/src/providers/thinkingBinding.ts#L519))
  - `workshopHistory()` reconstructs prior turns' `AssistantMessage`s (lines 47–58) without copying `thinkingRecord`, and lines 33–34 strip all `thinking` blocks on `boundary` (`send_message`/`no_reply`) turns. *(Note: `TextContent.textSignature` already passes through verbatim on `final_text` turns at line 35, and is only lost on `SEND_MESSAGE` toolCall rewrites at lines 38–39 or `workshopEdited` rewrites at [stages.ts:1544](../packages/server/src/assembler/stages.ts#L1544).)*
  - Because `records.get(key)` in [thinkingBinding.ts:519](../packages/server/src/providers/thinkingBinding.ts#L519) (populated at lines 489–498, called from [Providers.ts:3158-3167](../packages/server/src/providers/Providers.ts#L3158-L3167)) is always `undefined`, 100% of signed thinking is wiped between Turn 1 and Turn 2 (currently asserted as legacy behavior in [boundToolRuns.test.ts:407-428](../packages/server/test/boundToolRuns.test.ts#L407-L428)).
  - **Fix:** Preserve `thinkingRecord` in `workshopHistory()`, stop stripping `thinking` on terminal `send_message` turns (pending live verification in `L1`/`L4`/`L5`), and update `boundToolRuns.test.ts`.
- **[B2] Stale 4,000-token `leafInput` cap in Workshop LCM defaults** ([workshopLcm.ts:13](../packages/shared/src/workshopLcm.ts#L13))
  - Commit `19f093411` removed the 4,000-token `leafInput` cap from RP's `LCM_BUILTIN` (`null` so normal passes use the recent band), but missed `workshopLcmSizes`. Whenever unsummarized tokens ahead of `recent.target` exceed 4,000 (`total - recent.target > leafInput` at [lcmPlanning.ts:242-249](../packages/server/src/db/lcmPlanning.ts#L242-L249)), workshop LCM accidentally routes through `backlogChunk` and requests `backlogLength(1200, 32000) = 4,800` output tokens instead of `leafTarget = 1,200`.
  - **Fix:** Remove the stale `Math.min(4000, ...)` cap alongside the Workshop LCM sizing update in §5.5.
- **[B3] Bedrock beta allowlist out of sync with `sdkDefaults.ts`** ([bedrock.ts:219-227](../packages/server/src/providers/bedrock.ts#L219-L227), [sdkDefaults.ts:30-36](../packages/server/src/providers/sdkDefaults.ts#L30-L36))
  - `BEDROCK_BETAS` omits `mid-conversation-output-config-2026-07-01` and `inline-tools-2026-09-15` (and `compact-2026-09-04`), while `sdkDefaults.ts` enables those wire features for `anthropic-bedrock`.
  - **Fix:** Gate `sdkDefaults.ts` against the transport's actual allowed betas (and update `BEDROCK_BETAS` per AWS documentation + unit tests; direct AWS account access is currently unavailable, so Bedrock tests use AWS docs + OpenRouter pinned `amazon-bedrock` where applicable).
- **[B4] `supportsMidConvoEffort` Turn 1 → Turn 2 flip & missing `replayReasoning` in `agent/session.ts`** ([sdkDefaults.ts:34](../packages/server/src/providers/sdkDefaults.ts#L34), [session.ts:1061-1075](../packages/server/src/agent/session.ts#L1061-L1075))
  - On unlisted and Bedrock Claude models (where `pi-ai`'s catalog does not already set `supportsMidConvoEffort: true` on Turn 1), `sdkDefaults.ts:34` enables `supportsMidConvoEffort` only when `hasEffort && hasPriorEffort`, risking a wire-format flip between Turn 1 and Turn 2.
  - `agent/session.ts:1061-1075` never passes `options.replayReasoning` to `providers.stream(...)` (line 1019 only passes it to `rolloutRequest` for background stages), bypassing the guard in [Providers.ts:2997-3003](../packages/server/src/providers/Providers.ts#L2997-L3003) for all agent sessions.
  - **Fix:** Disable `supportsMidConvoEffort` consistently whenever cross-turn replay is active (matching [Providers.ts:2997-3003](../packages/server/src/providers/Providers.ts#L2997-L3003)) or keep wire effort form identical across Turn 1 and Turn 2, and pass `options.replayReasoning` from `agent/session.ts`.
- **[B5] OpenAI Responses prefix binding & `input_transformations` blind spot** ([thinkingBinding.ts:85-94](../packages/server/src/providers/thinkingBinding.ts#L85-L94), [Providers.ts:3043](../packages/server/src/providers/Providers.ts#L3043))
  - `replayTerms` hardcodes `prefix: false` for all `openai-responses` models (line 93), missing GPT-6.2+ prefix binding so Dreamspan's UI falsely claims thinking was sent when OpenAI silently dropped it.
  - `Providers.ts:3043` only checks Anthropic `providerDroppedThinking`, ignoring OpenAI Responses `input_transformations` (`prefix_mismatch`) and echoed `reasoning.context`.
  - **Fix:** Resolve `prefix` via the new `thinkingBinding` capability (§4) including GPT-6.2+, and parse Responses `input_transformations` + echoed `reasoning.context` into request telemetry.
- **[B6] Google Gemini `textSignature` dropped + missing cross-model tool-call sentinel** ([replyStrategy.ts:73-101](../packages/server/src/chat/replyStrategy.ts#L73-L101), [google.ts:190](../packages/server/src/providers/google.ts#L190))
  - Plain chats discard `textSignature` when saving `NativeReasoning` in `replyStrategy.ts:73-101` (even though incoming parsing in [google.ts:252-281](../packages/server/src/providers/google.ts#L252-L281) already captures it).
  - Switching from Claude/OpenAI/DeepSeek to Gemini 3/4 mid-workshop replays historical `functionCall` parts via `google.ts:190` (`convertMessages` in `pi-ai`) and [agent/wire.ts:146-148](../packages/server/src/agent/wire.ts#L146-L148) without Google's documented `"skip_thought_signature_validator"` sentinel → HTTP 400.
  - **Fix:** Persist `textSignature` in `NativeReasoning` (and re-attach it in `assembler/wire.ts` — see B8). Inject `"skip_thought_signature_validator"` on historical foreign-model `functionCall` parts **after** `pi-ai`'s `convertMessages` (around [google.ts:190](../packages/server/src/providers/google.ts#L190) or in a `google-generative-ai` payload transform), because `pi-ai`'s `isValidThoughtSignature` enforces strict base64 (`length % 4 === 0`) and rejects `"skip_thought_signature_validator"` if passed through `block.thoughtSignature`. *(To be live-verified in `L5`.)*
- **[B7] Multi-upstream routers missing serving upstream in `connectionStamp`** ([Providers.ts:2435-2447](../packages/server/src/providers/Providers.ts#L2435-L2447))
  - `prepared.settings` at line 2444 covers connection-level settings, but `connectionStamp` omits model-level routing overrides (`overrides.settings.{routing,unorouter,inferhub,naga}`), `options.excludeRoutes`, and per-attempt `unoRouter?.group` / `inferHub?.routing` / `naga?.routing` (compare `cacheIdentity` at [Providers.ts:3238-3259](../packages/server/src/providers/Providers.ts#L3238-L3259)), allowing org A's signature to be replayed to org B after route/group changes.
  - **Fix:** Include the effective serving upstream identity and model-level routing selection in `connectionStamp`.
- **[B8] Missing `reasoningReplay.ts` rules & `assembler/wire.ts` serialization for Gemini, `openai-compatible`, and DeepSeek** ([reasoningReplay.ts:157-188](../packages/server/src/assembler/reasoningReplay.ts#L157-L188), [assembler/wire.ts:318-337](../packages/server/src/assembler/wire.ts#L318-L337))
  - `reasoningReplay.ts:157-188` currently rejects `google-generative-ai` and `openai-compatible` (`reason: "provider"`) and hard-refuses `deepseek` at lines 183–187 (`reason: "ignored"`).
  - In `assembler/wire.ts:318-337`, `withReplay()` hardcodes `{ ...message, reasoning: ... }` (line 322) for `openai-completions` instead of `reasoning_content` (or preserving the recorded field name as [agent/wire.ts:62-75](../packages/server/src/agent/wire.ts#L62-L75) does), and for `google-generative-ai` (lines 331–337) only prepends `thinkingParts(r)` without re-attaching `textSignature` to the assistant `text` part.
  - **Fix:** Add replay rules for `google-generative-ai` (subject to `L5`), `openai-compatible`, and `deepseek`, and update `assembler/wire.ts` to preserve the recorded reasoning field (`reasoning_content` / `reasoning`) and re-attach Gemini `textSignature`.
- **[B9] `bindThinking` unconditionally forces `prefix: true` on all Workshops and tool runs** ([Providers.ts:2428,3164](../packages/server/src/providers/Providers.ts#L2428), [thinkingBinding.ts:517](../packages/server/src/providers/thinkingBinding.ts#L517))
  - Because Workshops and tool runs do not set `HISTORY_REPLAY` (`history === false`), `Providers.ts:2428` sets `replay = undefined`, and `thinkingBinding.ts:517` falls back to `const terms = input.history ?? { prefix: true }` — unconditionally enforcing prefix binding on **all** tool runs even on unbound models (Claude 4.x–5.4, GPT-5.x–6.1, or a user override marking a model unrestricted).
  - **Fix:** Pass the resolved `terms` (from `thinkingBinding`, §4) to `bindThinking` for tool runs and Workshops too, so unrestricted models keep their signed thinking intact even when Workshop Notes or non-prefix edits occur (required by §1.2 and §6.5).

---

## 4. Model `thinkingBinding` Capability & Certainty UX

Because warnings and signature checks depend on whether a model enforces prefix-bound thinking — and for new or custom models Dreamspan may not know for certain — `thinkingBinding` becomes a first-class resolved model capability alongside `context`, `maxOutput`, `prefill`, and `maxImages` in [providers.ts](../packages/shared/src/providers.ts) and [ModelSettingsEditor.tsx](../packages/client/src/features/connections/ModelSettingsEditor.tsx):

### 4.1 Resolution & Provenance (`Resolved<"prefix_bound" | "unbound">`)
- **[D] Known & ambiguous defaults:**
  - **`"unbound"` (`source: "catalog" | "provider"`):** Known open-weight families (DeepSeek, GLM, Qwen, Kimi, MiniMax, local `openai-compatible`), Claude 4.x–5.4, GPT-5.x–6.1, o-series.
  - **`"prefix_bound"` (`source: "catalog"`):** Known prefix-locked families: **Anthropic Claude Opus/Sonnet/Haiku 5.5+ & Fable/Mythos 5.1+**, **OpenAI GPT-6.2+**.
  - **Ambiguous / Unknown (`source: "unknown"`):** Unrecognized frontier releases, custom router slugs for closed frontier labs, or unverified families → **lean safe and assume `"prefix_bound"`**, explicitly tagged `assumed`.
  - **User override (`source: "user"`):** Explicit user choice (`"prefix_bound"` or `"unbound"`) always wins.
- **[P] Auto-learned (`source: "learned"`):** If a provider returns `input_transformations` (`prefix_mismatch` / `thinking_dropped`) or a prefix-binding 400 error, record `learned: "prefix_bound"` automatically (mirroring learned `context`/`maxOutput`).

### 4.2 Compact UX & Sidebar Actionable Notice **[D]**
Long explanations must not be pasted everywhere:
1. **Model Settings** ([ModelSettingsEditor.tsx](../packages/client/src/features/connections/ModelSettingsEditor.tsx), beside `Prefill`):
   - 3-way selector: **`Auto (known / assumed)`** · **`Prefix-locked`** · **`Unrestricted`**.
   - Compact **`?` / "What's this?"** click button opening a popover/disclosure with a plain-English explanation (what prefix-locked thinking means, why earlier edits/sliding blocks invalidate it) and a concrete list of models known to enforce it (**Anthropic Claude 5.5+ / Fable & Mythos 5.1+**, **OpenAI GPT-6.2+**) vs. models known not to (open-weight models and older Claude/GPT families).
2. **Sidebar Thinking Health (dedicated surface):**
   - When an **ambiguous (`assumed`)** model is selected and thinking preservation is enabled, display a **dismissable notice** right in the sidebar Thinking Health panel explaining that Dreamspan hasn't verified the model yet and is assuming prefix-locked thinking, with **direct call-to-action buttons** (not passive instructions): **`[Mark as unrestricted]`**, **`[Confirm prefix-locked]`**, and **`[What's this?]`**.

---

## 5. Compaction Architecture: Provider-Native Compaction + Tuned LCM

### 5.1 Supported Compaction Engines **[D]**
Workshops (and opt-in Append-Only RP in Phase 2) support at a minimum:
1. **Dreamspan LCM** — always available, universal fallback, editable, inspectable, hierarchical.
2. **Anthropic Native Compaction (`compact-2026-09-04`)** — Direct, Bedrock `InvokeModel` **[O: live]**, and Vertex `:streamRawPredict` **[O: live]**. Sends `messages[0..k]` + Dreamspan's `WORKSHOP_SUMMARY_INSTRUCTION` (preserving `read_run` and Undo references), hits the live KV cache, and returns a **readable plaintext + cryptographically signed `compaction` block**. Uniquely, kept recent turns `k+1..N` keep all of their signed thinking blocks valid across the compaction boundary. *(Anthropic `clear_thinking_20251015` is dropped from v1: irrelevant at compaction time since compaction already resets the prefix cache.)*
3. **OpenAI Native Compaction (`POST /v1/responses/compact`)** — Direct and Bedrock Responses **[O: live]**. Compacts prior assistant/tool history into an opaque `compaction` item (`encrypted_content`) carrying compressed reasoning state alongside recent user messages.
   - **[P] Explicit endpoint vs. inline threshold:** Prefer explicit `POST /v1/responses/compact` at turn boundaries (so Dreamspan controls exact covered slot ranges for `provider_compactions` and Summaries UI) over invisible server-side `context_management.compact_threshold`. *(Note: `pi-ai` currently has no native support for `compact-2026-09-04` or `/v1/responses/compact`; Dreamspan will wire these through its controlled provider transport and update `thinkingBinding.ts`'s `SIGNED_BLOCKS` to recognize Anthropic `compaction` blocks.)*
- **[P] In-run compaction (`workshopCompactor.ts`):** When provider-native compaction is enabled and a single tool-heavy turn outgrows `recentMax` mid-run, invoke the same provider-native compaction endpoint (Anthropic `compact-2026-09-04` / OpenAI `/v1/responses/compact`) so mid-run thinking stays intact; otherwise fall back to KV-cached in-run LCM (§5.5).

### 5.2 Setting Location & Default **[D]**
- Exposed as an on/off toggle in the **Summaries tab** ([LcmFields.tsx](../packages/client/src/features/chat/LcmFields.tsx)), per-chat and in global defaults.
- **Default: On for new Workshops**, **Off for RP**.
- When enabled, Dreamspan uses provider-native compaction **opportunistically** whenever the active model/provider supports it, and falls back/hands off cleanly to LCM whenever the provider doesn't support it or the user disables the toggle.

### 5.3 Cross-Provider Model Switching & Switch-Back
Because Dreamspan always retains the lossless raw transcript as ground truth, provider compaction artifacts are stored **separately** alongside raw messages and LCM summaries — never overwriting history:

- **[D] Scope-keyed storage:** Keyed by the exact provider/binding compatibility scope (`connectionStamp` encoding provider/connection/account/project/upstream seller + `modelId`/family rules + covered slot range & lineage). Switching e.g. Anthropic Direct Claude → AWS Bedrock Claude → Vertex Claude never collides or corrupts signatures.
- **[D] Switching Anthropic (native compacted) → Another model (GPT / Gemini / Open-weight / different Claude org):**
  - **Zero immediate re-compaction.** Pass Anthropic's readable plaintext `content` as an ordinary unsigned `<summary>` message plus the recent turns after it. Only if the conversation keeps growing and crosses a compaction threshold on the new model does the new model run its own compaction (native or LCM).
- **[D] Switching OpenAI (opaque compacted) → Another model:**
  - If the raw transcript fits in the destination model's window → send raw history (skip OpenAI's opaque blob, zero extra LLM call).
  - If raw history exceeds the destination model's window → automatically run handoff compaction **opportunistically into the destination's active strategy** (e.g., Anthropic `compact-2026-09-04` if provider compaction is enabled and supported; LCM if disabled or unsupported).
- **[D] Switching back (e.g., Claude → GPT → Claude, or GPT → Claude → GPT):**
  - Appending non-Anthropic turns (without Anthropic thinking blocks) after earlier Anthropic turns / `compaction_A` is expected not to invalidate `compaction_A` or pre-switch Anthropic signatures (client check in [thinkingBinding.ts:517-552](../packages/server/src/providers/thinkingBinding.ts#L517-L552) to be updated for `compaction` blocks; server behavior **to be live-verified in `L1`/`L4`**).
  - Switching back resumes from that scope's latest valid stored compaction artifact (`compaction_A`) + intervening turns (running at most one incremental native compaction pass if the intervening turns outgrew the window). **[P]** If the intervening gap grew huge and was already summarized by LCM across multiple windows, adopt the newer LCM summary instead of re-compacting multi-window raw history.

### 5.4 Visualization & Handoff UX
- **[D] Inline timeline handoff divider:** Whenever a model switch alters the compaction or thinking chain (dropping thinking, degrading Anthropic's signed compaction to unsigned plaintext, re-compacting from OpenAI's opaque blob, or resuming a prior provider's compaction), render a clear inline divider below the last message explaining what occurred (and surfacing any required re-compaction before send).
- **[D] Summaries UI integration:** Show provider compactions in the same Summaries tab / timeline view as LCM summaries:
  - *Anthropic compaction:* readable summary text, covered message range, expand-to-originals toggle, `Provider compaction (signed)` badge, read-only by default. **[P]** Offering an explicit "Convert to editable summary" action warns that editing strips the cryptographic signature and converts it into a normal editable summary (invalidating kept-turn thinking on prefix-locked models).
  - *OpenAI compaction:* covered message range, token size, `OpenAI encrypted compaction (opaque)` card, no edit action, expand-to-originals still reveals raw messages underneath.
- **[D] Per-block thinking status sync:** Every thinking block's existing **"Sent / Not sent to the model"** indicator ([thinkingStatus.ts](../packages/client/src/features/chat/thinkingStatus.ts), driven by `NextContext.thinking`) must always reflect exact live state — including across tool runs, signed compactions, LCM swaps, model switches, and switch-backs.
  - **[P] Required plumbing:** Currently `CacheWarmth` / `NextRequest` ([assemblyReads.ts:400-402,701-703](../packages/server/src/db/assemblyReads.ts#L400-L402)) do not assemble Workshops with `workshopHistory: true` / `agent: { workshop: true }`, `reasoningReplayStage` ([reasoningReplay.ts:261-275](../packages/server/src/assembler/reasoningReplay.ts#L261-L275)) reads only `version_texts.native_reasoning` (returning early on `toolRun`) whereas Workshop thinking lives in `rollout_payloads.transcript_json`, and `ThinkingSend` ([thinkingSends.ts:39-45](../packages/shared/src/thinkingSends.ts#L39-L45)) is keyed only by `(versionId, part)`. Phase 1 must update `CacheWarmth`/`NextRequest` to assemble workshop context and extend `ThinkingSends` + `reasoningReplayStage` to evaluate workshop rollout thinking blocks cleanly.

### 5.5 Workshop LCM Sizing, Trigger, and KV-Cache Reuse
For non-native providers, OpenRouter, or when provider compaction is toggled off:
- **[D] Fix B2:** Remove the stale `leafInput <= 4000` cap in [workshopLcm.ts:13](../packages/shared/src/workshopLcm.ts#L13).
- **Window sizing:**
  - `recentMax` ("Maximum"): **[D]** raise from `room / 2` to **~75–80% of room**; **[P]** cap the default around **~350–400k tokens** on 1M+ context models (avoiding context rot & cost blowups like Claude Code; freely overridable in the Summaries tab).
  - `recentTarget` ("Target"): **[D]** **small verbatim tail** (preserving the immediate last message verbatim while giving long append-only runway and minimizing thinking-stripped history under LCM, and retaining valid signed thinking under Anthropic `compact-2026-09-04`); **[P]** default size **~10–15% of room**, capped around **~15–20k tokens** (~last 1–2 turns).
- **[P] Background `"after-reply"` trigger:** Raise Workshop's `"after-reply"` planning threshold in [planning.ts:43](../packages/server/src/lcm/planning.ts#L43) from **50%** of the `[recentTarget, recentMax]` band to **~90%** of the band (leaving a ~10% headroom buffer before `recentMax` so background summarization finishes before blocking Send, without cutting steady-state append-only runway in half). Align in-run [workshopCompactor.ts:68-69](../packages/server/src/agent/workshopCompactor.ts#L68-L69) (which currently hardcodes 75% `trigger` and 50% `keep` on top of `settings.recentMax`/`recentTarget`) to the same thresholds.
- **[D] KV-cache reuse (remove bespoke JSON + scrubbing bypass):** Remove the bespoke JSON-wrapper (`{ message, version, text, transcript }`) and `summarySafeText` credential-scrubbing bypass in completed-history Workshop LCM ([lcmPlanning.ts:430-464](../packages/server/src/db/lcmPlanning.ts#L430-L464), [lcm/request.ts:121-145](../packages/server/src/lcm/request.ts#L121-L145)) and in-run [workshopCompactor.ts:188-197,238,296](../packages/server/src/agent/workshopCompactor.ts#L188-L197) (and [compaction.ts:152-171](../packages/server/src/agent/compaction.ts#L152-L171)). Summarize directly on the **live workshop prefix** (which already carries native tool calls/results and hits the hot KV cache!), defaulting to `withPreset: "current"` and honoring the user's `Send with` setting just like RP.
  - **[P] Required implementation sites & wire constraint:**
    1. **Carry live `tools` declarations on workshop summary requests** (with `tool_choice: { type: "none" }` for `style: "direct"`, mirroring [thinkingBinding.ts:149](../packages/server/src/providers/thinkingBinding.ts#L149)): Anthropic hashes `tools` before `system` and `messages` in the prompt cache and returns HTTP 400 if `messages` contain `tool_use`/`tool_result` without `tools`. Likewise, in-run `workshopCompactor.ts` summarizes `prefix + messages[0..through]` + trailing instruction (not an isolated middle slice) to hit the hot cache.
    2. Stop hardcoding `withPreset: "raw"` in [workshopWrites.ts:215](../packages/server/src/db/workshopWrites.ts#L215) (and migrate/handle existing workshops with stored `withPreset: "raw"`).
    3. Update [lcmModelBudget.ts:77,97-98,139](../packages/server/src/db/lcmModelBudget.ts#L77) (remove forced `withPreset: false`, `workshopTranscript: []`, `prefix = 0`), [workshopTranscript.ts:80,88](../packages/server/src/db/workshopTranscript.ts#L80) (and its estimate callers in `lcmPlanning.ts:71` / `lcmEnableReads.ts:177`), [lcm/request.ts:312](../packages/server/src/lcm/request.ts#L312) (select `"workshop"` instruction policy by chat kind rather than `job.workshopTranscript`), and [ThisChatTab.tsx:337](../packages/client/src/features/chat/ThisChatTab.tsx#L337) / [LcmFields.tsx:428-435](../packages/client/src/features/chat/LcmFields.tsx#L428-L435) (stop hiding `Send with` for workshops).

### 5.6 Proposed Storage Schema (SQLite Worker Only) **[P]**
All reads and writes go through `packages/server/src/db/ops.ts` (never SQLite on the main thread; each write is one synchronous transaction). Per [migrations.ts:38-40](../packages/server/src/db/migrations.ts#L38-L40) (enforced by `releasedSchema.test.ts`), `0001_baseline` and released migrations are never modified — add a **new numbered migration only**:
- New table `provider_compactions` (no `fork_id` column, matching `summaries` so child branches forked after a compaction inherit it cleanly):
  - `id`, `chat_id`, `scope_key` (hash of `connectionStamp` + model/family compatibility key), `provider_kind` (`"anthropic-messages" | "openai-responses"`), `model_id`, `first_slot_id`, `last_slot_id`, `slot_count`, `parent_compaction_id` (for chained compactions), `format` (`"anthropic_compaction" | "openai_encrypted"`), `content_text` (plaintext for Anthropic; `null` for OpenAI), `payload_json` (signed block + signature or encrypted item), `token_count`, `input_tokens`, `created_at`.
- New table `provider_compaction_inputs` (mirroring `summary_inputs` and [lcmLayer.ts:75-115](../packages/server/src/db/lcmLayer.ts#L75-L115)):
  - `(compaction_id, ordinal, slot_id, version_id, amend_count)` so lineage validation accurately detects swipes, edits, hidden slots, or inserted slots anywhere within `[first_slot_id, last_slot_id]` and cleanly invalidates stale compactions on that branch without affecting sibling branches.

---

## 6. Workshops: Append-Only Turn Mechanics

1. **Static Workshop Instructions → Static Prefix [D]:** Move static workshop instructions ([workshop.ts:11-20](../packages/server/src/agent/workshop.ts#L11-L20): `IN_VIEW`, tool guidance, `SIDE_CHAT`, `Turned off in this workshop: ...`, and any preset `workshopTurn` override) out of volatile `endOfRequest` ([stages.ts:3204-3228](../packages/server/src/assembler/stages.ts#L3204-L3228)) into the **static system prefix**. *(Toggling capabilities already mutates the `tools` array in the request header anyway, so keeping `Turned off in this workshop` in the prefix introduces zero additional invalidations.)*
2. **Dynamic Per-Turn Notes (`turnNotes`) → Persisted Reminders:**
   - **[D]** The three registered `TurnNote`s ([WorkshopFiles.ts:252-277](../packages/server/src/files/WorkshopFiles.ts#L252-L277) `Working folder`, [changedNote.ts](../packages/server/src/agent/changedNote.ts) `Changed since you last saw it`, [reversalNote.ts](../packages/server/src/agent/reversalNote.ts) `Reverted/Redid`) are rare external-change events. Persist them as immutable `<system-reminder>` blocks attached to the turn's user message (or immediately before the assistant turn on Continue/Regenerate), emitting `Working folder:` only on Turn 1 and whenever the folder changes along the current branch path.
   - **[P] Storage & swipe semantics:** Store persisted turn reminders in a dedicated table/column keyed by the triggering version/slot (never mutating `version_texts.content`, so user prose editing and FTS search stay clean), deduplicating `Working folder:` along the active branch path and preserving branch-causal swipe/regenerate integrity.
   - **[P] Timeline UI:** Render persisted turn reminders in the chat timeline as **expandable notices between turns** (matching workflow/handoff notices) and keep them fully visible in the Request Inspector.
3. **Images & Real Provider `maxImages` Limits [D]:**
   - Separate **real provider/model hard limits** from an **optional token-saving cap** layered on top (useful in RP to drop old images after a few turns, not artificially capping Workshops / Append-Only chats at 4).
   - **[P] Implementation note:** `pi-ai`'s bundled model catalog already carries `inputLimits.images.maxPerRequest` (Anthropic 100 on 4.5 / 600 on 4.6+ & 5.x, OpenAI Responses 1500, Google Gemini 3600), which [catalog.ts:50-69](../packages/server/src/providers/catalog.ts#L50-L69) (`upstreamFromCatalog`) does not yet copy into `ModelUpstream.maxImages`. Wire `maxImages` from the catalog and remove the blanket fallback of `4` across [providers.ts:873](../packages/shared/src/providers.ts#L873), [assembler/images.ts:10](../packages/server/src/assembler/images.ts#L10), and [assemblyReads.ts:442](../packages/server/src/db/assemblyReads.ts#L442) for provider hard limits (reserving any smaller token-saving cap as an explicit optional layer).
   - **Overflow behavior [D]:** Never degrade the newest attached image to path-only or hide it from the model (`appendOnlyImages` in [session.ts:580,1621-1627](../packages/server/src/agent/session.ts#L580) drops newer tool-result images once capped, which is backwards UX and breaks as soon as a tool inspects the image anyway). When hitting the real provider `maxImages` limit would force dropping an older image (which already invalidates KV cache and bound thinking), **trigger compaction first** when Summaries are enabled and there is enough compactable history/images to free slots; fall back to `newestImages` (dropping the oldest image) only when compaction cannot free slots.
4. **Non-LCM Elision When Summaries Are Off [D]:** Keep in-place tool-result elision ([stages.ts:2653-2670](../packages/server/src/assembler/stages.ts#L2653-L2670), `ELIDE_TRIGGER` in [continuity.ts:209](../packages/server/src/agent/continuity.ts#L209)) as the Summaries-Off fallback, raise `ELIDE_TRIGGER` from 75% to **~85–90%**, and surface the resulting thinking reset in Thinking Health and the Request Inspector.
5. **Workshop Notes [D]:** Leave Notes working normally (do not cripple optional features for unrestricted models); only show a Thinking Health warning when a sliding depth note is active alongside a prefix-bound model. **[P]** In Phase 1, editing an existing prefix note in a Workshop edits the prefix and warns in Thinking Health on prefix-locked models; Phase 2 brings full-snapshot mid-epoch `<note updated="true">` appends to Append-Only chats.
6. **One-Turn Direction (`direction`) [D]:** Per-chat setting with a global default (`Ephemeral` = drops only Turn $T$'s thinking while keeping pre-$T$ and post-$T$ thinking valid, **to be live-verified in `L1`**; `Keep in history` = persists inline so Turn $T$'s thinking survives too).
7. **Terminal `send_message` → Plain Text & Last-Message Edits [D / O: live]:** Keep rewriting terminal `send_message` → plain `text` as the normal default (fixing [workshopHistory.ts:33-34](../packages/server/src/agent/workshopHistory.ts#L33-L34) + **B1**). Verify live in `L1`/`L4`/`L5` that editing the last assistant message's text or rewriting `send_message` → `text` after `thinking` preserves the turn's signature; only fall back to verbatim `send_message` replay if a provider's live API requires it (or as an optional setting).

---

## 7. Thinking Preservation Settings, Health & Telemetry UI

1. **Settings Home (`This chat` tab + Global Defaults) [D]:**
   - Add a **Thinking preservation** section to [ThisChatTab.tsx](../packages/client/src/features/chat/ThisChatTab.tsx) with matching global defaults (Workshop and RP defaults independent):
     - **Preserve thinking across turns:** `Off` / `Last N turns` / `All turns` (default: **`All turns`** for Workshops, **`Off`** for RP; legacy preset `reasoning_send_back` in [ReplySectionsSettings.tsx:240](../packages/client/src/features/editor/ReplySectionsSettings.tsx#L240) stays compatible as fallback).
     - **One-turn direction (`direction`):** `Ephemeral` vs. `Keep in history` (unified home for both Workshops and RP).
2. **Thinking Health on `NextContext` (modeled on `CacheWarmth`):**
   - **[D]** Computed alongside [CacheIndicator.tsx](../packages/client/src/features/chat/CacheIndicator.tsx): reports preserved turn/block count, active provider contract + `thinkingBinding` status (`known` / `assumed` / `learned` / `user`), exact reason if the next turn will reset thinking, and actionable blockers/warnings (sliding depth note on prefix-locked model, converted preset with volatile `post_history_instructions`/`GROUP_NUDGE`, unpinned multi-upstream router, model switch, non-LCM elision).
   - **[P] Main chat presentation:** Quiet when healthy; displays a compact warning chip beside `CacheIndicator` when degraded or blocked (alternative: always-on healthy count chip). Full breakdown + dismissable ambiguous-model CTA notice (§4.2) always live in the sidebar Thinking section **[D]**.
3. **Request Inspector & Per-Block Indicator Telemetry [D]:**
   - Display both **client-side** drops (`bindThinking`) and **server-side** drops (`input_transformations` from both Anthropic and OpenAI Responses — fixing **B5**), plus OpenAI's echoed effective `reasoning.context`.
   - Keep each block's **"Sent / Not sent"** button ([thinkingStatus.ts](../packages/client/src/features/chat/thinkingStatus.ts)) driven strictly by `NextContext.thinking` as the single source of truth.

---

## 8. Opt-In In-Distribution RP & Multi-Stage Workflows (Phases 2 & 3)

### 8.1 Phase 2 — Plain & Single-Stage RP (+ Non-Interfering Downstream/Background Stages)
- **[D] Default RP unchanged:** `Per-turn reset` + `Constructed` + `Thinking = Off`.
- **[P] Opt-in packaging:** Chat-level Context discipline toggle (`Constructed (ST)` vs. `Append-Only`) + agentic RP Continuity toggle (`Per-turn reset / Story prose only` vs. `Persistent / Keep tool traces`), accompanied by a code-backed built-in **Append-Only RP preset** (no volatile `post_history_instructions`, prefill, or squash, and lightweight group-cue wording). Enabling `Append-Only` automatically switches lorebooks to append-on-trigger, suppresses disappearing 1-on-1 `GROUP_NUDGE`, enables Thinking preservation (`All turns`), enables provider-native compaction when supported, and surfaces any incompatible preset pieces (e.g., depth regex, `htmlDepth`, moving `newestMessage`, unfrozen volatile macros) in Thinking Health.
- **Feature adaptations in `Append-Only` RP (while `Constructed` RP — including `Persistent` + `Constructed` on unrestricted models — keeps classic ST behavior unchanged):**
  - **Lorebooks [D]:** **Append-on-trigger** — when keyword matching or decision-model lore triggers Entry $E$ on Turn $T$, persist $E$ once as a `<lore>` block attached to Turn $T$'s user message and suppress re-triggering $E$ until Turn $T$ is compacted out of the active epoch.
  - **Notes [P]:** Prefix/HUD/DM notes load at Turn 0 and refresh cleanly at every compaction boundary (surviving compaction; HUD bar stays live immediately). When the *user* edits/toggles a note mid-epoch, append its **full current text** on the next user turn (`<note name="..." updated="true">...</note>`) — no partial-diff reconciliation, no prefix mutation. Sliding depth notes remain untouched for unrestricted models and flag as blockers in Thinking Health on prefix-locked models.
  - **`pin_context` (`<working_context>`) Producer vs. Consumer Rule [P]:**
    - *Consumer:* `<working_context>` is injected **only into `Constructed` stages** (never into `Append-Only` stages).
    - *Producer:* `pin_context` remains active whenever **at least one stage in the chat/workflow is `Constructed`** (e.g., an `Append-Only` Research stage can still pin *for* a `Constructed` Writer; a `Constructed` Research stage feeding an `Append-Only` Writer pins only for Constructed stages and delivers context to Writer via persisted `finish_stage` briefs). When *all* stages are `Append-Only` (including single-stage Append-Only RP), `pin_context` has no consumer and is omitted.
  - **Turn cues (`GROUP_NUDGE`) [P]:** [GROUP_NUDGE](../packages/shared/src/endOfRequest.ts#L7) (entry in `END_OF_REQUEST` at [endOfRequest.ts:45](../packages/shared/src/endOfRequest.ts#L45)) remains a preset prompt (no hardcoded system text). In `Append-Only`, suppress disappearing tail nudges on 1-on-1 user→assistant turns; persist the preset's turn cue on group turns (and on Continue / consecutive assistant turns), with the built-in Append-Only RP preset using lightweight `[Next speaker: {{speaker}}]` wording so older cues do not fight newer ones.
  - **Card Swap (`cards.rotation`), `ownTurnNotes`, Separate Contexts (`context.per_speaker`) [D]:** Compatible via per-speaker thinking streams over shared or separate views; away/rejoin simply appends the gap marker and newly visible messages without mutating earlier turns.
  - **Spawned Subagents (`agent` / `ask_helper` tool) [P]:** Naturally compatible — child subagents run isolated and only their final report enters the parent's append-only trace.
  - **Chat Merges ([CHAT-MERGE.md](CHAT-MERGE.md)) [P]:** Destination owns the live agent stream (source is frozen into join message `J`, so no colliding persistent agents; characters newly arriving from source in `context.per_speaker` start their destination stream at `J`). In `Append-Only` mode, default merges to the existing **`join` layout** ("Block at the join" — 100% append-only, zero thinking loss) and warn in the Merge dialog if **`parallel` layout** is selected on a prefix-locked chat (since `parallel` inserts earlier in history and resets thinking after the span start).
  - **Downstream / background workflow stages** (Image Gen, HUD Sync): Run after Reply without touching Reply's prefix, so they stay `Per-turn reset` + `Constructed` and work seamlessly alongside an `Append-Only` Reply stage in Phase 2.

### 8.2 Phase 3 — Multi-Stage Persistent Workflow Agents (Dedicated Follow-Up Design) **[P / O]**
**Follow-up (2026-12-21).** Stage transcript replay shipped. Independent compaction timelines and their UI remain outstanding. See [Persistent workflow agents](PERSISTENT-AGENTS.md) for the current design.

Deferred to a dedicated follow-up design pass so it reuses Phase 1's append-only agent loop and scope-keyed compaction without delaying Workshops or single-stage RP:
- All three axes (`Continuity`, `Context discipline`, `Thinking preservation`) apply cleanly per stage in [WorkflowStage](../packages/shared/src/docs/workflow.ts#L89-L112).
- A **Persistent** workflow stage runs as an independent role agent (its own tool history, continuity, and compaction timeline; never sees other stages' tool calls or thinking).
- **Prompting model:** Full role instructions sit **once in the system prefix**; each turn appends an incoming user message containing the delta of new visible story events / addressed handoffs + a **short 1-line turn cue**.
- **Persisted handoffs:** Any `<stage_handoff>` handed into an `Append-Only` stage persists on Turn $T$ in that target's stream until compaction. A `Per-turn reset` upstream stage feeding an `Append-Only` target deterministically sees its active persisted briefs still in the target's current compaction epoch (independent of model `thinkingBinding`) so it knows what the target still has in context and when compaction cleared it.
- **Per-stage thinking override & UI:** Inherits from the chat by default; per-stage override (`Inherit` / `Off` / `Last N` / `All`) on persistent stages (and plain constructed Reply on unrestricted models). The single sidebar Thinking Health section expands to a compact **per-stage list** checking each stage's own bound model *and* its own preset.

---

## 9. Live API Verification Suite (`L1`–`L7`)

Before shipping Phase 1 behavior changes, run synthetic-fixture live verification scripts (never reading owner chat logs or real character cards) against real endpoints:

| ID | Endpoint / Account | Key Behaviors & Edge Cases to Verify |
|---|---|---|
| **L1** | **Anthropic Direct** (Claude Opus/Sonnet 5.5, Fable/Mythos 5.2, Claude 4.6) | Cross-turn signed thinking replay; `thinking-binding-controls-2026-08-01` + `drop_block` + `input_transformations`; **`compact-2026-09-04`** (signed compaction keeping `k+1..N` thinking valid); editing last assistant text & rewriting terminal `send_message` → `text` after `thinking`; skipping one turn's thinking (ephemeral `direction` or Claude → GPT → Claude switch-back); resuming `compaction_A` after appending foreign-model turns. |
| **L2** | **Anthropic Vertex** *(once GCP Service Account JSON key is provided)* | First live verification of [vertex.ts](../packages/server/src/providers/vertex.ts) JWT exchange, `:streamRawPredict`, `anthropic-beta` header forwarding, `thinking-binding-controls-2026-08-01`, and `compact-2026-09-04`. |
| **L3** | **Anthropic Bedrock** *(via OpenRouter pinned `amazon-bedrock`; direct AWS account unavailable)* | Upstream Bedrock Claude model thinking-binding behavior; direct `bedrock.ts` `anthropic_beta` JSON body (**B3**) verified against AWS docs + unit tests. |
| **L4** | **OpenAI Responses Direct** (GPT-5.6 / 6.2+) | `include: ["reasoning.encrypted_content"]`; `reasoning.context` (`all_turns` vs `current_turn`) + echoed response mode; GPT-6.2+ `prefix_mismatch` in `input_transformations`; editing last assistant text / rewriting `send_message` → `text`; `POST /v1/responses/compact` + resuming after foreign-model turns. |
| **L5** | **Google AI Studio** (Gemini 2.5 / 3 / 4) | Whether editing an earlier user turn invalidates `thoughtSignature` (determines Gemini's catalog `thinkingBinding`!); `textSignature` round-trip (**B6**, **B8**); post-`convertMessages` `"skip_thought_signature_validator"` cross-model historical `functionCall` replay (**B6**); rewriting `send_message` → `text`. |
| **L6** | **OpenRouter & Discount Routers** (pinned vs. unpinned) | Pinned `anthropic` / `amazon-bedrock` / `google-vertex` vs. unpinned route-hop failure mode; `connectionStamp` isolation (**B7**); OpenRouter Responses compaction proxy behavior. |
| **L7** | **DeepSeek & Open-Weight** (GLM, Qwen, Kimi) | DeepSeek intra-turn tool loop + cross-turn `reasoning_content` handling (**B8**); GLM `"clear_thinking": false` cross-turn preservation; `openai-compatible` plain reasoning replay (**B8**). |

---

## 10. Implementation Phasing & Engineering Constraints

- **Phase 1 — Foundation & Workshops (First):**
  1. Run live API verification (`L1`, `L4`, `L5`, `L6`, `L7`, plus `L2` once Vertex key is available) and lock `[O: live]` contract details.
  2. Fix concrete bugs **B1–B9** with targeted unit/integration tests.
  3. Implement `thinkingBinding` capability (`Resolved`, compact `?` Model Settings UI, dismissable sidebar CTA notice, plus `[P]` auto-learning) and wire real catalog `maxImages` limits (`catalog.ts`).
  4. Implement Workshop append-only turn mechanics (§6: static prefix instructions, persisted `turnNotes` + `[P]` between-turn notices, image-overflow compaction-first, `ELIDE_TRIGGER` bump, `direction` setting).
  5. Implement Workshop compaction (§5: new migration for `provider_compactions` + `provider_compaction_inputs` in SQLite workers, Anthropic `compact-2026-09-04` + OpenAI `/v1/responses/compact`, Summaries-tab toggle defaulting On for Workshops, cross-provider handoff & switch-back, timeline handoff dividers, Summaries UI integration, Workshop LCM sizing + KV-cache live-prefix reuse with carried `tools` + `[P]` 90% trigger / 350–400k 1M+ cap).
  6. Implement Thinking preservation settings section (`ThisChatTab`), workshop-aware `CacheWarmth`/`NextRequest` + Thinking Health on `NextContext`, Request Inspector telemetry, and full `thinkingStatus.ts` sync.
- **Phase 2 — Plain & Single-Stage RP (+ Downstream/Background Workflows):**
  - Chat-level `Constructed` vs. `Append-Only` toggle + agentic RP `Per-turn reset` vs. `Persistent` toggle + built-in Append-Only RP preset + append-on-trigger lorebooks + epoch-refreshed/full-snapshot Notes + `pin_context` producer/consumer rule + group turn cues + `join` default merge layout.
- **Phase 3 — Multi-Stage Persistent Workflow Agents:**
  - Dedicated follow-up spec & implementation for per-stage `Continuity` / `Context discipline` / `Thinking preservation`, persisted `<stage_handoff>` briefs, deterministic active-brief visibility for `Per-turn reset` upstream stages, and per-stage Thinking Health rows.

**Engineering constraints (all phases):**
- Effect 4.x APIs only (`node_modules/effect/AGENTS.md` and sources).
- Zero SQLite on the main thread: all storage ops declared in `packages/server/src/db/ops.ts` and implemented as single synchronous transactions in the writer/reader worker; new schema changes only via new numbered migrations (never modifying `0001_baseline` or released migrations).
- Client styling via semantic tokens only; feature code imports UI primitives from `packages/client/src/ui/` (never Base UI directly).
- Update `ARCHITECTURE.md` in the same commit as implementing code, marking implemented sections of this spec obsolete in the status header when built.
