# Image Models, Reusable Story Assets, and the Sidecar Agent Phase

**Status**: Built; obsolete as an implementation proposal (2026-12-19, Units 1–4 plus OpenRouter `/images` API, per-user `media_generations` / `variation_of`, MCP image metadata & Sidecar MCP skills, and Workshop image generation / `/files/generated/` auto-save moved to [ARCHITECTURE.md](../ARCHITECTURE.md); kept as the design record; legacy `PresetDoc.agent_defaults`, `SplitWorkflowMode`, `PromptPhase`, and `This chat → Tools` configuration sections are superseded by Story Workflows in [ARCHITECTURE.md](../ARCHITECTURE.md), while all runtime primitives remain implemented). Owner-confirmed requirements are marked **[D]**; design details are marked **[P]**.

---

## 1. Motivation & Design Philosophy

Dreamspan already supports multi-phase agentic RP (`Prep → Write → Post-sync` across 4 turn workflows) and branch-causal state (`state_events`, Notes/HUD, `<working_context>` pins, `chat.background`, `version_attachments`). Adding visual/media capabilities—and running slow side-effects like image generation in parallel with prose—follows Dreamspan's core principle: **general-purpose composable primitives, not a rigid single-purpose extension**.

Rather than building a bespoke hardcoded "auto-illustrator" engine, we add four orthogonal primitives that compose naturally:

1. **Unified Image-Model Connections & Adapters (Unit 1):** Existing LLM connections that already carry image models (OpenRouter, UnoRouter, Naga, InferHub, OpenAI, Google Gemini, Vertex, OpenAI-compatible) surface their image models automatically in image pickers without duplicate setup, paired with per-connection opt-out toggles and dedicated image-only providers (**NovelAI V5/V4.5** and **fal.ai**).
2. **Self-Describing Reusable Story Assets & Media Tools (Unit 2):** Tool-returned images (native *or* MCP) persist to `media_assets` with addressable `mediaId` handles. Reusable backgrounds and story assets carry `name`, `kind`, and `description` in branch-causal `state_events` alongside standard **CCv3 `data.assets[]`** card assets, surfaced via a compact volatile-tail manifest so agents actually know what already exists across turns.
3. **General-Purpose 4th Role — Sidecar Agent Phase (Unit 3):** A configurable linked child rollout (`spawned_by_rollout_id`) that runs either **in parallel with Write** (right after Prep) or **non-blocking after Write** (alongside `post_sync`), sharing the Prep/Write model's KV-cache prefix when configured on the same model.
4. **Client UI & Defaults (Unit 4):** Settings for Image Models & per-connection opt-out, a 3rd `Sidecar` tab in the Turn Workflow popover, live non-blocking status pill + Stop button, editable asset/background descriptions, and an editable starter `sidecar_prompt`.

---

## 2. Unit 1 — Image Models & Providers

### 2.1 Capability Tagging on Models & Connections **[D]**
- `ModelUpstream` and `ModelOverrides` (`packages/shared/src/providers.ts`) add optional fields:
  - `imageGen?: boolean`: the model can generate images.
  - `imageOnly?: boolean`: the model generates images only (never chat text); automatically excluded from all text LLM model pickers and refused for chat completions.
  - `imageWire?: ImageWireKind`: `"openai-images" | "openrouter" | "google-gemini" | "google-imagen" | "novelai" | "fal"`.
- `ProviderKindInfo` and `ProviderDefinition` add optional:
  - `imageOnly?: boolean`: dedicated image-generation provider (excluded from text LLM pickers, like `decisions: true`).
  - `imageCapable?: boolean`: provider kind may list image-generation models alongside text models.
- `ProviderSettings` adds optional `imageModelsDisabled?: boolean`:
  - Existing image-capable LLM connections expose their image models automatically when `imageModelsDisabled !== true` **[D]**.
  - Users can toggle any connection off as an image model source from **Settings → Image models** (or connection settings) without disabling its text models **[D]**.
- Account & branch defaults:
  - `GenerationDefaults.imageModel?: ModelChoice | null` (account default image generation model).
  - Branch-causal `agent.image_model` state key (optional per-chat override, lockable like Prep/Post-sync).

### 2.2 Automatic Discovery on Existing LLM Connections **[D]**
- **OpenRouter** (`modelLists.ts`): read `architecture.output_modalities`; models whose output modalities include `"image"` receive `imageGen: true`, `imageOnly: !outputModalities.includes("text")`, `imageWire: "openrouter"`.
- **UnoRouter** (`unorouter.ts`): instead of dropping `tags.has("image")` / `endpoints.has("image-generation")`, retain them with `imageGen: true`, `imageOnly: true`, `imageWire: "openai-images"` (and `price.perRequest` when `fixedPrice != null`). Non-image non-chat types (`embedding`, `tts`, `stt`, `video`, `audio`, `rerank`, `moderation`, `music`, `midjourney`, `suno`) stay filtered out.
- **Naga** (`naga.ts`): instead of dropping `image` kind / output modality, retain image models with `imageGen: true`, `imageOnly: !isChatText`, `imageWire: "openai-images"`.
- **InferHub** (`inferhub.ts`): retain `outputModality === "image"` entries with `imageGen: true`, `imageOnly: true`, `imageWire: "openai-images"`.
- **OpenAI & OpenAI-compatible** (`modelLists.ts`): detect `gpt-image-*`, `dall-e-*`, and models reporting `output_modalities` containing `"image"` as `imageGen: true`, `imageWire: "openai-images"` (`imageOnly: true` for dedicated image models).
- **Google Gemini** (`modelLists.ts`): retain `imagen-*` (`supportedGenerationMethods` containing `"predict"`, `imageGen: true`, `imageOnly: true`, `imageWire: "google-imagen"`) and flag `gemini-*-image*` (`generateContent`, `imageGen: true`, `imageWire: "google-gemini"`).

### 2.3 Dedicated Image-Only Providers **[D]**
- **NovelAI (`novelai`, required first-class):**
  - Default base URL: `https://image.novelai.net`, API key bearer auth (`Authorization: Bearer <token>`), `imageOnly: true`, `listsCatalog: true`.
  - Built-in catalog:
    - **V5 (primary, `params_version: 4`):** `nai-diffusion-5-full`, `nai-diffusion-5-full-medium`, `nai-diffusion-5-curated`.
    - **V4.5 (`params_version: 3`):** `nai-diffusion-4-5-full`, `nai-diffusion-4-5-curated`.
  - Endpoint: `POST /ai/generate-image` returning a ZIP archive decoded via existing `packages/server/src/formats/zip.ts` (`readZip` + `extract`) with full zip-bomb protection.
  - Supports base + negative prompt (`uc`), aspect ratio → NAI bucket width/height, `steps`, `scale`, `sampler`, `seed`, `transparent` (V5 native alpha), and **Precise Character/Style/Outfit Reference** (`director_reference_images`, up to 4 references, multipart binary blobs on V5 `params_version: 4` and base64 arrays on V4.5 `params_version: 3`, never mixed with Vibe Transfer).
- **fal.ai (`fal`, built-in):**
  - Default base URL: `https://fal.run` (key auth `Authorization: Key <token>`), `imageOnly: true`, `listsCatalog: true` (plus arbitrary `fal-ai/...` model IDs via Add Model).
  - Curated catalog of popular models (Flux Pro/Dev, Flux Kontext Pro/Max, Seedream, Recraft V3, Nano Banana / Edit) with reference image data-URI / URL support (`image_url` / `image_urls`).
- **Extensible `ImageGenerator` registry (`ProviderRegistry.imageGenerators`):**
  - Normalized request: `{ prompt, negativePrompt?, references?: Array<{ bytes, mime, role?, caption?, strength? }>, aspectRatio?, width?, height?, seed?, transparent? }`.
  - All HTTP requests route through `Network` (proxy + SSRF `routeGuard`), connection concurrency/rate limiters, and record into `llm_requests` (purpose `"image_gen"`) so `GetChatCost` / `HeaderChatCost` includes image generation spend.

---

## 3. Unit 2 — Self-Describing Reusable Assets, Card Standards & Story Media Tools

### 3.1 Rollout-Held Media Handles **[P]**
- Any image produced by a tool during a rollout — both native `generate_image` and MCP image blocks (`mcp.ts`) — is persisted into `media_assets` via a writer operation (`RecordRolloutMedia`) and linked to the rollout in a lightweight `rollout_media` table (`rollout_id`, `media_id`, `owner_user_id`, `created_at`).
- Tool outputs include `[image N, mediaId: "<id>"]` alongside the vision block (for vision-capable models), so agents can inspect drafts, reroll, pass drafts as references, attach, or save them as backgrounds/assets by `mediaId`.
- `discardUnheldMedia` checks `rollout_media`; when a rollout is purged or its uncommitted drafts expire during media GC (after the rollout finishes and nothing else references the `media_id`), orphaned rejected drafts are swept cleanly.

### 3.2 Reusable Assets & Card Standards **[D]**
- **Existing card standards (no proprietary card format):**
  - Present cast cards automatically expose their `avatar_media_id` (`kind: "portrait"`, `name: "main"`) and every embedded **CCv3 `data.assets[]`** entry (`icon`, `user_icon`, `emotion`, `background`, `other`) with its `mediaId`, `type`, `name`, and optional `description` (preserved in `CardAsset` / gallery metadata without breaking CCv3 export).
  - If a card includes ST's `extensions.sd_character_prompt` (`{ positive, negative }`), `list_assets` surfaces it as a read-only appearance hint.
- **Self-describing chat backgrounds & branch-causal reusable assets:**
  - `ChatBackgroundEntry` (`chatBackgrounds.ts`) gains optional `description?: string` so uploaded and generated chat backgrounds carry human- and agent-readable descriptions.
  - Branch-causal state key `chat.asset` (`state.ts`) stores reusable per-branch story assets (`{ id, mediaId, name, kind: "background" | "character_ref" | "location" | "other", description, characterIds?, prompt? }`) and `chat.asset_remove` (`{ id }`). Swiping or branching automatically reverts/isolates generated locations and character reference sheets!
  - **Volatile-tail asset manifest (`working-context` stage):** When any media/background tool (`set_chat_background`, `generate_image`, `attach_image`, `save_asset`, `list_assets`) is enabled for the turn, append a compact bounded `<story_assets>` block to the volatile tail (preserving the cached history prefix) listing:
    1. Currently active scene background (`name`, `mediaId`, `description`),
    2. Saved branch & chat backgrounds/assets (capped inline at ~16 entries with 1-line descriptions; overflow directs agent to `list_assets`),
    3. Present cast card portrait / CCv3 gallery summary (`card name → portrait mediaId + asset counts`).

### 3.3 Story Media Tools **[P]**
All tools are opt-in story reply tools (`effect: "read"` or `"chat_state"`):
- **`list_assets`** (`effect: "read"`): lists reusable assets across cast cards (CCv3 + main portrait + optional `sd_character_prompt`), chat/global backgrounds, branch saved assets, and recent branch `version_attachments` (including LLM-excluded illustrations) with `mediaId`, `name`, `kind`, `description`, and `source`. Filterable by `kind`, `character`, or `query`.
- **`inspect_image`** (`effect: "read"`): loads a specified `mediaId` (owned/reachable by the user in this chat/library) into the agent's vision context on demand.
- **`generate_image`** (`effect: "read"`): generates an image via the configured default image model (or optional `model` override), accepting `prompt`, `negative_prompt?`, `reference_media_ids?` (or structured `references: [{ media_id, role?: "character" | "style" | "outfit", caption? }]`), `aspect_ratio?` (`"1:1" | "16:9" | "9:16" | "4:3" | "3:4" | "3:2" | "2:3"`), `transparent?`, `seed?`. Enforces a per-rollout safety cap (default `3`, configurable). Returns `mediaId`, dimensions, and attaches the image block to the tool result for vision QA.
- **`attach_image`** (`effect: "chat_state"`): attaches a `mediaId` (with optional `alt_text` and `include_in_context?: boolean`, **default `false`**) to the current reply version's `version_attachments`. When `include_in_context !== true`, automatically inserts an `image_exclusions` choice on the branch so generated illustrations never bloat future Writer/Prep prompts or break text-only Writers. Publishes a live chat update immediately.
- **`set_chat_background`** (`effect: "chat_state"`, upgraded): accepts an existing gallery image name/mediaId, `"solid"`, `"default"`, `"list"`, **or** a rollout/chat `mediaId` + `name` + `description`, automatically registering the image into the chat-local background gallery (with description) and emitting `chat.background`.
- **`save_asset`** (`effect: "chat_state"`): registers a `mediaId` as a named, described branch-causal asset (`kind: "background" | "character_ref" | "location" | "other"`, `name`, `description`, optional `character_ids`) so future turns can reuse it for continuity or references.

---

## 4. Unit 3 — General-Purpose 4th Role: Sidecar Agent Phase

### 4.1 Settings & Resolution **[P]**
Same precedence as `prepModel` / `postSyncModel` (Chat branch lock > Preset `agent_defaults` > Account `GenerationDefaults` > App default `"off"`):
- `sidecarModel`: `"off" | "prep" | "write" | "summary" | "<connection> <model>"`
- `sidecarTiming`: `"during_write" | "after_write"` (default `"after_write"`; `"during_write"` starts right after Prep in parallel with Write and automatically falls back to `"after_write"` in `single` mode where no Prep phase runs).
- `sidecarTools`: optional explicit tool ID list for the sidecar (defaults to enabled media/asset tools: `list_assets`, `inspect_image`, `generate_image`, `attach_image`, `set_chat_background`, `save_asset`, plus any branch-opted-in MCP servers via `agent.mcp_sidecar` — fully user-configurable for non-visual uses too).
- `PromptPhase` adds `"sidecar"` (`"all" | "agentic" | "prep" | "write" | "post" | "sidecar"`).
- `UtilityPrompts` adds `sidecar_prompt?: string` (portable in `PresetDoc`, editable in Preset Editor).
- `PresetAgentDefaults` adds portable `sidecar?: boolean`, `sidecar_timing?: "during_write" | "after_write"`, `sidecar_tools?: string[]`, and instance-local `sidecar_model?: string` (never exported to ST presets).

### 4.2 Execution, Non-Blocking Lifecycle & KV-Cache Sharing **[D]**
- Runs as a **linked child rollout** (`spawned_by_rollout_id` = turn's main `rolloutId`, `role = "sidecar"`), giving it its own `rollout_payloads.transcript_json`, `llm_requests` rows, and step list while `ApplyRolloutEffect` / `AttachRolloutImage` attribute `state_events` and `version_attachments` directly to the parent turn's `versionId`.
- **Non-blocking completion:** Write finishes and unlocks the message immediately. If the sidecar is still running (whether started `during_write` or `after_write`), a tracked sidecar fiber continues updating live status on the version until it finishes or the user clicks Stop.
- **Abort semantics:** If Write fails, is refused, or is stopped by the user while a `during_write` sidecar is in flight, the sidecar fiber is interrupted cleanly.
- **KV-cache prefix sharing:**
  - All sidecar-specific instructions (`sidecar_prompt`, `<turn_prep>`, and in `after_write` mode `writtenReply` + `<writer_reasoning>`) are injected strictly in the **volatile tail** after the history cache breakpoint.
  - Pre-history preset prompts use the shared prefix (`phase: "all"` and `"prep"`-compatible prompts; `"sidecar"`-only prompts go in the volatile tail).
  - When `sidecarModel` resolves to the exact same `(connection, model)` as Prep (or Write in `single` mode), the sidecar reuses the **aligned tool declaration prefix** (declaring the shared tool prefix first and appending any sidecar-only tools only when unavoidable, or sharing the same declared tool list and enforcing sidecar permissions in the tail instructions + execution gate) so providers that hash `tools` ahead of `system`/`messages` achieve a warm KV-cache hit across the full conversation history.

### 4.3 `SplitSwipe` & Observability **[P]**
- Extend `SplitSwipe` (on `MessageVersionApi`, keeping `AppCoreApi` under TS2589) with:
  - `run_sidecar`: triggers or re-runs the sidecar phase on an existing completed version (even if sidecar was off during the original turn — doubles as manual *"Run sidecar"*).
  - `delete_sidecar`: drops sidecar-attributed `state_events` and `version_attachments` on a new version copy.
- `GetRunContext` & `GetRunTranscript` include the linked sidecar child rollout as a 4th `"sidecar"` phase in the Request Inspector and chronological metrics popover.

---

## 5. Unit 4 — Client UI & Starter Defaults

- **Settings → Image models** (`settings.imageModels`): default account image model picker (showing all enabled image-capable connections + NovelAI + fal.ai), plus per-connection **"Use for image models"** switches and quick Add Connection link for NovelAI / fal.ai.
- **Connections UI:** NovelAI and fal.ai appear in the Add Connection provider picker (clearly marked image-only); existing image-capable connections display their image-model toggle.
- **Composer Turn Workflow popover (`SubagentModelsChip.tsx`):** adds a 3rd tab (`Prep` | `Post-sync` | `Sidecar`) reusing `ModelPicker`, plus timing selector (`During write` / `After write`) and per-chat default image model selector in **This chat → Tools**.
- **Message UI:** quiet live *"Sidecar · Working…"* badge with a Stop button while a sidecar is running on a version; quick actions on generated attachments (*Set as background*, *Toggle model visibility*, *Remove*); inline *Run sidecar* / *Clear sidecar* controls alongside Post-sync controls.
- **Asset descriptions UI:** editable description field on chat backgrounds and card gallery assets.
- **Starter `sidecar_prompt`:** concise default instructions demonstrating asset lookup, reusing matching backgrounds, using card portraits/refs, optional vision QA, and skipping generation when the scene hasn't meaningfully changed.

---

## 6. Verification Plan
- Unit tests for image-model discovery & filtering across OpenRouter, UnoRouter, Naga, InferHub, OpenAI, Google, NovelAI V5/V4.5, and fal.ai (mock HTTP servers via `Network`).
- Unit tests for NovelAI V5 multipart + ZIP extraction, V4.5 base64 refs, and fal.ai requests + error/SSRF handling.
- Unit tests for rollout media persistence & GC, `list_assets` (including CCv3 card assets), `inspect_image`, `generate_image`, `attach_image` (default `image_exclusions`), `save_asset`, upgraded `set_chat_background`, and `<story_assets>` tail manifest.
- Unit tests for Sidecar child-rollout execution (`during_write` and `after_write`), Write-abort cancellation, KV-cache prefix alignment, `SplitSwipe` (`run_sidecar` / `delete_sidecar`), and Inspector phase separation.
- Static verification: `tsc --noEmit` (shared, server, client), ESLint, Prettier, `npm run build`, and targeted Vitest suites.
