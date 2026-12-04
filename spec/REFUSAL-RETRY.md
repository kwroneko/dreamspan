# Refusal auto-retry, fallback chains, and centralized decision settings

**Status**: Obsolete (implemented 2026-12-04; see `ARCHITECTURE.md` under *Refusal auto-retry, centralized decisions, and chat keyboard navigation*). Kept for historical design context; only the maintainer deletes specs.

Each item is marked **[D]** (owner decided/confirmed) or **[P]** (proposed implementation detail, awaiting owner judgment in production).

---

## 1. Goals

1. **[D]** Add a quick-access **Refusal retry** control in the next-reply strip below the composer so users can quickly enable/disable refusal auto-retry, adjust retry counts, manage fallback models, and toggle soft-refusal detection.
2. **[D]** Keep refusal-retry settings **completely separate between Stories (RP) and Workshops** — enabling or changing one never affects the other.
3. **[D]** Support **ordered fallback chains** (each entry with its own attempt count), with a per-kind default chain, optional **per-model overrides** (scoped per kind, editable from Model settings and from the composer popover), and an optional **per-chat lock**.
4. **[D]** Adopt **Mikuswarm's mid-rollout refusal fallback mechanism** (`REFUSAL-HANDLING.md` §8–§9) for Workshops (and agentic rollouts with tools) so irreversible side effects are never lost or duplicated.
5. **[D]** Support **soft-refusal detection** (refusals that do not set a provider refusal stop reason) via either a **System-One decision model (Jev)** or a **chat-model Refusal Judge**, inspecting **stripped visible output body only** (excluding native provider reasoning and preset-configured thinking tags), with an optional **token-length heuristic** and treating **empty visible body** as a refusal.
6. **[D]** Centralize decision-model configuration on a dedicated **Settings → Decisions** page (migrating `next`, `presence`, `lore`, and unifying refusal detection).

---

## 2. Settings model and scoping

### 2.1 Chat-kind separation and precedence
- **[D]** Stored under user setting `refusal.retry` with two independent kind configurations (`rp`, `workshop`) and per-kind model overrides (`modelOverrides.rp`, `modelOverrides.workshop`).
- **[D]** Each kind configuration holds:
  - `enabled: boolean` (default `false`)
  - `primaryRetries: 0..10` (default `2`; `0` means try the primary model once and fall back immediately on refusal)
  - `fallbacks: Array<{ connection, model, attempts: 1..10 }>` (max 16 entries)
  - `softRefusal`:
    - `enabled: boolean` (default `false`)
    - `detector: { connection, model } | null` (any System-One decision model or chat model)
    - `threshold: 0.5..1.0` (default `0.75`; used when `detector` is a System-One model)
    - `maxTokens: 1..100000 | null` (default `null` = check every reply; when set, optional token-length heuristic)
- **[D]** Optional per-chat lock via state event `refusal.retry` (`{ config: RefusalRetryKindConfig | null }`, where `null` unlocks).
- **[P]** Precedence for the active chat's effective chain:
  1. Chat lock (if locked on this branch)
  2. Active model's per-model override for this chat kind (if configured)
  3. Kind default (`rp` or `workshop`)
- **[P]** Soft-refusal detector settings live on the kind config (and chat lock when locked); per-model overrides govern `enabled`, `primaryRetries`, and `fallbacks` for that model so switching models swaps the retry/fallback chain without resetting the user's refusal detector.

### 2.2 Composer strip popover UX
- **[D]** Registered in `placement: "strip"` below the composer for both Stories and Workshops.
- **[P]** *(Owner: will judge in production)* Scope controls inside the popover:
  - Top `Lock for this chat` switch (`PickerLockRow`). While locked, a banner shows `Locked to this chat` and default/model scope tabs are hidden.
  - While unlocked, a 2-tab scope bar shows `Stories default` (or `Workshops default`) and `<ActiveModel>` (with an active indicator when overridden). Opening the popover lands on whichever scope is currently active.
  - The `<ActiveModel>` tab has a `Use custom chain for <ActiveModel>` switch with a `?` help popover explaining that enabling it copies the default chain onto that model and switches the editor to that model's chain; turning it off returns `<ActiveModel>` to the kind default.
  - The default tab stays editable even while `<ActiveModel>` has an override, showing a muted banner noting that `<ActiveModel>` currently uses its own chain.

---

## 3. Recovery mechanics

### 3.1 Attempt plan
- **[D]** Given a primary model and resolved chain `{ enabled, primaryRetries, fallbacks }`:
  - Attempt `0` is the initial generation on `primary`.
  - Retries `1..primaryRetries` retry `primary`.
  - Then each fallback entry runs up to `entry.attempts` times in order.
  - **[P]** Any fallback entry matching `primary` or an already-planned earlier fallback is skipped automatically.

### 3.2 Plain RP replies, Regenerate, and Continue
- **[D]** Covers normal sends, empty-send replies, Regenerate swipes (`›`), and **Continue**.
- **[D]** Each retry/fallback creates and selects a **new swipe** (new version on the same slot), keeping the refused swipe preserved in history.
- **[D]** A fallback model applies to that turn only; the chat stays on its primary model for the next turn.
- **[P]** Turn settlement (`continueQueue`, `decisions.afterReply`, `summaries.afterReply`, `ReplyFinished` notice) waits until an attempt passes, the chain is exhausted, or the user stops the generation (which cancels all remaining retries).

### 3.3 Workshops and agentic rollouts (Mikuswarm mechanism)
- **[D]** Adopts Mikuswarm's mid-rollout refusal fallback mechanism (`REFUSAL-HANDLING.md` §8–§9):
  - **Hard refusal mid-rollout:** Re-issue that LLM request in-rollout on the next retry/fallback attempt without discarding any prior tool calls or results.
  - **Soft refusal / empty body at an outgoing-post or ending checkpoint:** Hold delivery until judged (fail-open deadline: 5 s for outgoing posts, 15 s for endings), then **discard and fork** back to the **fork point** — the later of the last delivered message (`rpPosted`) and the last irreversible tool call (`EffectClass !== "read"`).
  - **Sibling tool calls:** Wait for in-flight siblings; if any sibling is irreversible, keep that assistant message with its irreversible siblings and results, strip the refused send call + its result + refused text/thinking, and continue from those tool results.
  - **Sticky fallback within the rollout:** Once a rollout switches to a fallback model, all remaining requests in that rollout stay pinned to it; incompatible thinking blocks from the previous model are dropped on replay. The next user turn starts on the normal model again. Same-model tries count per refusal point.
  - **Discarded branches & exhaustion:** Discarded spans are preserved in the rollout transcript and shown as collapsible `Refused by … → retried on …` branch entries in **Steps**. On exhaustion, the last soft-refused attempt commits (marked `refused`) or a hard refusal parks failed-resumable with all prior tool work intact.

---

## 4. Soft-refusal detection

- **[D]** Unified detector supports both **System-One decision models (Jev)** (`noul` probability compared against `threshold`) and **chat-model Refusal Judge** (`REFUSED` / `OK` prompt).
- **[D]** Input sent is **stripped visible reply body only** (`written.content`, excluding native provider reasoning and preset-configured `reply_sections` thinking tags). For **Continue**, only the newly generated continuation text is measured and checked.
- **[D]** **Empty visible body** (after stripping native reasoning and thinking tags, excluding intentional `no_reply` / `silent` passes and `length_cutoff` failures) counts directly as a refusal.
- **[D]** **Optional token-length heuristic:** Always measured in **tokens** using Dreamspan's local `TextTokens` counter (`localOnly: true`) on the stripped visible body only. When unset (`null`), every reply is checked; when set to `N`, replies longer than `N` visible tokens skip the soft-refusal detector call.
- **[D]** Covers agentic unsent-reply refusals (`contract` endings / `judgeEndings`) and `no_reply` endings in rollouts.
- **[P]** Detector errors and timeouts fail open (reply is kept, no spurious retries).

---

## 5. Centralized Settings → Decisions page

- **[D]** Dedicated **Settings → Decisions** page (`/settings/decisions`) under the Models settings group.
- **[D]** Configures all decision points centrally (`Who replies next`, `Who is in the scene`, `Lorebook relevance`, plus **Refusal detection & retry defaults** for Stories, Workshops, and Summaries).
- **[P]** Assigning a decision point writes atomically so only one connection/model owns each point (eliminating alphabetical tie-breaking). A System-One connection's detail page links to **Settings → Decisions** and shows which points use it.
- **[P]** Creating a new `Decision model (System-One)` connection allows entering an optional initial model ID (e.g. `typesafe/jev-1.13`) directly on the creation form, and supports `?kind=system-one` pre-selection from links in Decisions / composer popovers.
