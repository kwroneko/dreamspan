# Agentic RP: Reference Material, Working Context, and TTRPG Support

**Status**: Partially implemented, 2026-12-14 (Units 1–4 plus Preset Narrator Conditions implemented and moved to [ARCHITECTURE.md](../ARCHITECTURE.md); Unit 5 Plugin Static Data Assets and §7 Causal Sandbox Filesystem remain follow-up; legacy `PresetDoc.agent_defaults`, `SplitWorkflowMode`, `PromptPhase`, and `This chat → Tools` configuration sections were superseded on 2026-12-19 by Story Workflows in [ARCHITECTURE.md](../ARCHITECTURE.md), while all runtime primitives remain implemented). Designed from the owner's 2026-12-13 discussion on making Dreamspan's agentic RP practical for complex scenarios—specifically running tabletop RPGs under rules and running published campaign modules—without hardcoding any single game system into Dreamspan core. Everything below remains **[P] Proposed** unless citing an existing **[D]** in [DESIGN.md](DESIGN.md).

---

## 1. Motivation & Design Principles

Dreamspan's Workshops already have a complete agentic loop (`resume_previous`, files, sandboxed commands, subagents, MCP). Story (`rp`) chats deliberately keep rollouts ephemeral (one rollout per reply, tool calls dropped on the next turn) so swipes, branches, LCM summaries, KV-cache stability, and separate per-character contexts stay clean.

Running a real TTRPG or published campaign module exposes five concrete gaps in Story RP:

1. **No honest randomness or spoiler-free DM screen.** LLMs cannot roll unbiased dice, cannot roll hidden DM checks without leaking them in live-expanded Steps, and have no way to keep behind-the-screen notes out of the player's main Notes panel.
2. **Ephemeral rollouts discard retrieved reference material every turn.** If the DM reads a dungeon room or monster stat block on turn 42, it vanishes on turn 43—forcing either hallucination or repeated tool calls.
3. **Notes lack a readable HUD and reliable section updates.** Notes already provide branch-causal mutable state ("one mechanism, many surfaces"), so a separate state engine is unnecessary—but raw textareas are awkward to glance at during play, and exact string `find`/`replace` is fragile on structured trackers.
4. **Story chats have no access to user-supplied reference files or PDFs.** Users supply their own PDFs, Markdown folders, and maps in `/files`, and need a read-only, branch-safe way to attach them to a story chat with fast PDF outline/page/search support.
5. **The story helper (`ask_helper`) cannot call read-only MCP servers or story files.** `subagents.ts` filters strictly on `tool.effect === "read"`, which excludes all MCP tools (`effect: "mcp"`), preventing `ask_helper` from delegating multi-step corpus/compendium research to a cheap/fast model.

**Non-goals for core:**
- No player-triggered mechanical dice/action protocol: the player writes normal RP prose and the DM agent calls `roll_dice` and state tools.
- No hardcoded game rules engine (e.g. D&D 5e action economy) in core. Game-specific compendiums (such as Open 5e SRD) and optional custom UI panels belong in plugins or MCP servers.

---

## 2. Unit 1 — `roll_dice` Tool & Spoiler-Safe Steps (DM Mode) [P]

### 2.1 `roll_dice` tool (`agent/tools/dice.ts`)
- Registered reply tool (`id: "roll_dice"`, `effect: "read"`, **opt-in**: not in `DEFAULT_TOOLS`; listed as a checkbox in This chat → Tools: *"Roll dice (standard notation, public or hidden)"*).
- Uses `node:crypto.randomInt` (cryptographically unbiased server RNG).
- **Parameters:**
  - `expression`: standard tabletop dice formula supporting multiple `+`/`-` terms of `NdS`, keep/drop modifiers (`khM`, `klM`, `dhM`, `dlM`, e.g. `2d20kh1+5`, `4d6dl1`, `2d6+1d4+3`), flat integers, capped cleanly (e.g. ≤ 100 dice per term, 2–1000 sides, ≤ 20 terms).
  - `reason?`: short label (e.g. `"Dexterity saving throw vs DC 15"`).
  - `hidden?`: boolean (default `false`). When `true`, marks the roll as a hidden DM roll.
- **Output:** Structured human-readable summary with each term's kept/dropped die rolls and final total, plus structured `presentation` metadata (`kind: "dice"`) stored on the tool result for clean client rendering.

### 2.2 Spoiler-Safe Steps (`agent.spoiler_safe`)
- Branch-owned state key: `event("agent.spoiler_safe", Schema.Struct({ on: Schema.Boolean }))`.
- Folded to `ChatState.spoilerSafe` and `Cast.spoilerSafe`, updated via `ChangeCast { _tag: "SpoilerSafe", on: boolean }`.
- UI switch in **This chat → Tools**: *"Spoiler-safe steps (DM mode)"* — keeps streaming steps/thinking collapsed under a neutral badge (*"Working… · N steps"*) instead of auto-expanding, and folds finished steps behind *"N steps (hidden) · Click to reveal"*.
- **Public dice rolls stay visible:** Even when `spoilerSafe` is ON, completed `roll_dice` steps with `hidden !== true` render as compact dice badges on the message (e.g. `Dexterity save: 2d20kh1+5 → 18 [13, 4]`), while `hidden: true` rolls remain inside the spoiler-gated Steps.

---

## 3. Unit 2 — Upgraded Notes (DM-Only Visibility, Rendered Read View, Section Edits) [P]

Extends existing branch-causal Notes rather than adding a parallel state system:

- **`NoteDoc.hidden` (`packages/shared/src/docs/note.ts`):** optional boolean (`hidden?: boolean`). Still assembled into the model's context as normal.
- **Note tools (`packages/server/src/agent/tools/notes.ts`):**
  - `write_note`: adds optional `hidden?: boolean` (DM-only / spoiler-hidden), `hud?: boolean` (mutually exclusive with `hidden`, displays the note in the composer-docked player HUD), `summary?: string` (short 1-line glance shown on the collapsed HUD bar/pill), and `scope?: "present" | "turn"` with `for` (defaults to `"present"` / `when: "not_muted"` for `hud=true` notes so party sheets stay in the DM's context and HUD while that character is present and drop out automatically when muted, away, or departed).
  - `edit_note`: adds optional `section?: string` (replaces a Markdown heading section — e.g. `"Combat"` or `"## Combat"` — up to the next heading of the same or higher level, with optional `create_section?: boolean` to append a new `## Section` when missing) plus optional `hidden?: boolean`, `hud?: boolean`, and `summary?: string`.
  - `list_notes`: tags hidden notes as `hidden DM note` and HUD notes as `HUD` (with summary), and accepts optional `note?: string` to read any note's full text on demand (e.g. an away character's sheet or off-by-default note).
- **Composer-Docked Player HUD (`ChatHud.tsx`) & Notes Tab (`ChatNotes.tsx`, `NoteList.tsx`, `notes.tsx`):**
  - The Notes tab stays purely for editing and managing notes; `NoteSettings` offers mutually exclusive **"Show in chat HUD"** (with an optional 1-line **HUD summary** field) and **"Hide in DM notes (spoilers)"** switches, and `NotesTab` collapses `hidden: true` notes under a **"DM notes (N hidden)"** disclosure.
  - Active non-hidden `hud: true` notes appear directly above the composer via `chatComposerNotes` (`ChatHud.tsx`), completely absent in chats without HUD notes. Character-scoped HUD notes automatically drop out when their character is muted, `away`, or departed, and visible pills are ordered **active composer speaker first → chat-wide → other present party members** so switching who you play in the composer brings that character's sheet to slot 1 immediately while keeping allies one tap away. Collapsed, it takes a single row (full-width `Title · summary` bar for 1 note; horizontally scrollable inline-summary pills with an update dot for 2+ notes). Clicking any pill expands that note into a docked rendered-Markdown drawer right above the strip (1 note at a time, capped height, `Escape` or Hide to collapse, plus a quiet **Edit** button that jumps straight to that note in the Notes tab).

---

## 4. Unit 3 — Universal Branch-Causal Working Context (`pin_context` / `unpin_context`) [P]

Solves cross-turn working memory for ephemeral RP rollouts while keeping history KV caches and swipes/branches 100% intact.

### 4.1 State keys (`packages/shared/src/state.ts`)
- `agent.working_pin`: `{ id, title, content, source?, mediaId?, pinnedAtDepth? }` (content capped at 32,000 chars; at most 16 active pins).
- `agent.working_unpin`: `{ id }` (or `{ all: true }`).
- `agent.working_budget`: `{ tokens: number | null }` (1,000–32,000, default `6000`).
- Folded into `ChatState.workingPins` (ordered oldest-first, re-pinning an existing `id` updates in place) and `ChatState.workingBudget`.
- Written via `ApplyRolloutEffect` (version-attached → swiping reverts pins; branching inherits them).

### 4.2 Tools (`agent/tools/workingContext.ts`)
- `pin_context` (`effect: "chat_state"`):
  - Parameters: `title`, `call_id?` (extracts text directly from a tool result in the current rollout's `context.transcript()`, with optional `offset` / `max_chars` — zero output tokens spent copying!), `content?` (explicit text when not pinning a tool call), `id?` (short stable slug; auto-generated `p1`, `p2`, … if omitted), `replace?: string[]` (atomically unpin stale pin IDs in the same call).
  - Enforces the branch token budget (`workingBudget ?? 6000`). Over budget, returns `isError: true` listing every active pin (`id`, `title`, `tokens`, `age`) and prompting the agent to pass `replace: [...]` or call `unpin_context`.
- `unpin_context` (`effect: "chat_state"`):
  - Parameters: `ids?: string[]`, `all?: boolean`.
- Registered as reply tools (listed in This chat → Tools, included when tools are enabled or toggled in Allowed tools — keeping existing non-working-context tests unchanged by making them opt-in checkboxes in Allowed tools or auto-available when enabled).
- Read tools that return substantial data include their `call_id` in `<result_metadata>` / result hints so the model can pin them cleanly without guessing.

### 4.3 Context assembly & UI
- New `working-context` assembler stage renders active pins as a **volatile system message in the tail** (after history, before `end-of-request`), preserving the cached history prefix:
  ```text
  <working_context tokens="3420" budget="6000">
  Pinned working references for the current scene. Keep only what is actively needed; unpin or replace stale items when the scene moves on.

  <pin id="p1" title="CoS p.125-127: Old Bonegrinder" tokens="1850" age="4 turns ago" source="mcp_dnd_read_pages">
  ...
  </pin>
  </working_context>
  ```
- Recorded in the Request Inspector as `{ kind: "assembler", what: "Working context" }`.
- In `NotesTab` (or a collapsible section inside it), shows active working pins (spoiler-gated behind a disclosure when `spoilerSafe` is ON) with token usage and a manual **Unpin** button (`ChangeCast { _tag: "WorkingUnpin", id }`).

---

## 5. Unit 4 — Story Reference Folder, Cached PDF Reader & `ask_helper` Upgrade [P]

### 5.1 Built-in cached PDF reader (`packages/server/src/files/pdfReader.ts`)
- Uses the already-pinned `pdfjs-dist@6.5.438` (`pdfjs-dist/legacy/build/pdf.mjs`) in Node.
- Caches extracted per-page text + PDF outline (bookmarks with resolved 1-based page numbers) in `DATA_DIR/pdf-cache/<sha256>.json` (atomic temp-write + rename, bounded size).
- Extends `read_file` (in **both** Workshops and Story chats) with optional `pages?: string` (e.g. `"1-5"`, `"42"`) and `outline?: boolean` for `.pdf` files, returning clean `--- Page N of M ---` text or the bookmark ToC.
- Extends `search_files` to also search `.pdf` files via the cached extracted text when PDFs exist in the target path, returning matching page numbers and excerpts.

### 5.2 Read-only Story Reference Folder (`story.reference_folder`)
- Branch-owned state key: `event("story.reference_folder", Schema.Struct({ path: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4096))), inode: Schema.NullOr(Schema.Number) }))`.
- Set via `ChangeCast { _tag: "StoryReferenceFolder", path: string | null }`, validated against the user's `/files` via `folderAt` (no-follow walk).
- When set on a story chat with Tools enabled:
  - Offers three **strictly read-only** (`effect: "read"`) story tools: `ref_list_files`, `ref_search_files`, `ref_read_file` — confined to the attached folder (no writes, no `bash`, 100% branch/swipe-safe). Supports text, Markdown, JSON, images (returned as vision blocks when the model supports vision), and cached PDFs (outline, page ranges, search).
  - Injects a compact folder manifest (directory tree + `INDEX.md` excerpt if present, capped at ~800 tokens) into the context so the model knows what chapters, maps, and docs exist without guessing.
- **Client UI:** In **This chat → Tools**, adds a **Reference folder (read-only)** selector reusing the Files folder tree (`WorkshopFolderChoices` / `ListFiles`), with Clear.

### 5.3 `ask_helper` MCP & Reference Files Upgrade
- Because `ref_list_files` / `ref_search_files` / `ref_read_file` have `effect: "read"`, `ask_helper` inherits them automatically.
- Branch-owned state key `agent.mcp_helper`: `Schema.Struct({ connection: McpConnectionId, on: Schema.Boolean })` (explicit opt-in per MCP server per branch in `McpServersFieldset`: *"Also allow in story helper (read-only)"*).
- `subagents.ts` lets `helper` inherit MCP tools whose connection is opted in via `agent.mcp_helper` (plus `read_result` so the helper can page large MCP/corpus outputs).
- Updated `HELPER_INSTRUCTIONS` and `ask_helper` description: delegate multi-step searches/synthesis across reference files, MCP corpora, and chat history to `ask_helper`, and instruct the helper to return concise briefs with exact file paths, page numbers, or book IDs so the DM can pin only the needed excerpt.

---

## 6. Preset Narrator Conditions & `PresetDoc.agent_defaults` [P]

- **Narrator prompt conditions (`as_narrator`, `as_non_narrator`):** Added to `PromptCondition` alongside `always`, `as_character`, `as_user`, and `with_direction`, letting a single TTRPG preset carry separate DM instructions and AI party-member instructions without sending both on every turn.
- **Preset tool defaults (`PresetDoc.agent_defaults`):** Optional preset-level defaults for `enabled`, `tools`, `spoiler_safe`, `output_contract`, `request_cap`, `working_budget`, and instance-local `mcp_servers` (`{ id, enabled, helper? }`, stored by connection id matching `PresetLorebook`, never written to ST preset exports and never imported from untrusted files). Resolved via `resolveAgentSettings` with tri-state per-chat overrides (`null` resets to preset/app default; MCP precedence: branch `agent.mcp` → preset `mcp_servers` → account `Stories` switch). Tools remain chat-wide rather than gated per speaker role.

---

## 7. Future Exploration — Causal `bubblewrap` Sandbox Filesystem [P]

- For scenarios where a DM or agent benefits from real `bash`/Python scripts and structured state files while preserving Dreamspan's branch/swipe causality: attach a content-addressed / git-tree snapshot (`treeHash`) to each version's rollout state, materialize the parent's tree into a scratch `bubblewrap` workspace for the turn, commit the post-turn tree hash on finish, and record the per-turn diff in the version's trace/inspector. Swiping or branching automatically replays from the parent version's tree hash with zero cross-branch state leaks and full per-turn auditability.

---

## 8. Unit 5 — Companion: Plugin Static Data Assets [P]

- Allows plugins to carry read-only static data files (`dataDir` in `dreamspan-plugin.json`, e.g. `"data"`) that bypass `tsc`/`rolldown` compilation and use a higher static-data cap (e.g. 64 MiB total, 32 MiB per file) rather than the 512 KiB / 8 MiB source-code limit in [repo.ts:10](file:///home/admin/projects/rp-harness/packages/server/src/plugins/repo.ts#L10).
- Enables open-license compendium plugins (such as Open 5e SRD) to ship cleanly without bloating core.

---

## 9. Verification Plan

Each unit ships with targeted server/shared/client unit tests covering:
- Dice parser/RNG invariants, invalid formula rejection, hidden vs public step presentation.
- `agent.spoiler_safe`, `agent.working_pin`/`unpin`/`budget`, `story.reference_folder`, `agent.mcp_helper` state folding, `stateKeys.test.ts` ownership/isolation checks, and `ChangeCast` round-trips.
- `write_note(hidden)` / `edit_note(section)` / `list_notes` hidden tags.
- `pin_context(call_id)` / `replace` / budget refusal / branch swipe isolation / tail KV-cache prefix preservation.
- `pdfReader` outline/page/search caching + confined read-only `ref_*` story file tools (traversal/symlink refusal) + `ask_helper` MCP opt-in isolation.
- Full `typecheck`, `lint`, `knip`, targeted Vitest suites, and `npm run build`.
