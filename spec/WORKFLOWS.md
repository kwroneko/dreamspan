# Story Workflows & Slot-Based Agentic Configuration

**Status**: Built; obsolete as an implementation proposal (2026-12-19, moved to [ARCHITECTURE.md](../ARCHITECTURE.md); kept as the design record). Redesigns agentic RP configuration, multi-stage turn orchestration, and story tool/model/preset bindings, superseding the `PresetDoc.agent_defaults`, `SplitWorkflowMode`, `PromptPhase`, `This chat → Tools`, and story `SubagentModelsChip` configuration designs in [AGENTIC-RP.md](AGENTIC-RP.md) and [IMAGE-MODELS-AND-SIDECAR.md](IMAGE-MODELS-AND-SIDECAR.md) (their underlying runtime primitives — dice, notes/HUD, `<working_context>`, reference folder/PDFs, image providers, reusable story assets, non-blocking child rollouts, causal state events, and Request Inspector — remain intact and are reused directly).

Each item is marked:
- **[D] Decided**: explicitly stated or confirmed by the owner (2026-12-19).
- **[P] Proposed**: suggested design detail, not yet confirmed.
- **[O] Open**: needs an owner decision before or during implementation.

---

## 1. Motivation & Scope

### 1.1 Why the Previous Configuration Failed
Over the initial agentic RP and image-generation iterations, configuration drifted into three structural problems:

1. **Prompt Presets and agentic pipelines were conflated.** Folding `agent_defaults`, `prep_prompt`/`post_sync_prompt`/`sidecar_prompt`, `PromptPhase`, and instance-local `prep_model`/`sidecar_model`/`image_model`/`mcp_servers` into `PresetDoc` created a Cartesian product (`{model-specific ST prompt presets} × {plain, TTRPG, illustrated, …}`), forced users to clone presets just to change agentic behavior, and smuggled instance-local connection/model/MCP IDs into portable ST preset documents.
2. **Configuration was scattered across six surfaces.** Users had to coordinate Preset Editor → Tools (4 sub-pages), `This chat → Tools`, the Composer `Turn workflow & subagents` chip (hidden until Tools were toggled on elsewhere), `Settings → Image models`, `Settings → MCP servers`, and hidden `GenerationDefaults` fields with no Settings page.
3. **Simultaneously too rigid and too complex.** The system required users to understand internal multi-phase mechanics and configure many knobs across screens, while still locking them into 4 hardcoded workflow modes (`single`, `agent_writer`, `research_writer`, `research_agent`) with hardcoded tool partitions (`DM_WRITER_TOOL_IDS`, `WRITE_DM_TOOL_IDS`, `POST_SYNC_TOOL_IDS`, `DEFAULT_SIDECAR_TOOL_IDS`) and a single hardcoded `sidecar` slot.

### 1.2 Core Design Goals
- **[D] Workflows are independent of Prompt Presets.** Swapping models or ST prompt presets never breaks your agentic workflow, and switching workflows never alters your main model or main prompt preset.
- **[D] Black-box usability via Slots.** Regular users treat workflows as black boxes — picking a workflow below the composer and binding models, prompt presets, and tools through the familiar composer pickers without ever opening a Workflow Editor.
- **[D] Arbitrary, customizable multi-stage pipelines.** Power users can inspect, duplicate, and build custom multi-stage workflows in a dedicated Workflow Editor (analogous to the Prompt Preset Editor), with unambiguous parallel and background scheduling and flexible stage-to-stage handoffs.
- **[D] Live-updating built-ins.** Built-in workflows and built-in presets are served live from code (not frozen one-time database seeds) so prompt/workflow iterations appear immediately in running deployments without migration or re-seeding.
- **[D] Story chats only.** Workflows govern `rp` (story) chats. Workshops continue to operate like coding agents with their own capabilities and composer subagent selector.

---

## 2. The Four-Layer Separation

Every piece of configuration has one clear home:

| Layer | Responsibility | Portable? | Primary UI |
|---|---|---|---|
| **Model** | Which LLM(s) run (plus per-model sampler/routing settings) | No (local connection) | Composer `Model` chip + sidebar `Model` tab |
| **Prompt Preset** | Pure prompt structure, style, formatting, prefill, thinking tags, regex | Yes (ST-compatible) | Composer `Preset` chip + sidebar `Prompt preset` tab + large editor |
| **Workflow** | Turn stages, execution dependencies, stage instructions, built-in tools, handoff wiring, declared slots, budgets & DM display mode | Yes (Dreamspan library doc) | Composer `Workflow` chip + sidebar `Workflow` tab + large editor |
| **Slot Bindings & Chat Resources** | Which concrete models, prompt presets, and tools fill the active workflow's slots (plus chat-intrinsic resources like reference folder and cast presence) | No (instance-local) | Tabs inside `Model`, `Preset`, and `Tools` composer pickers + sidebar tabs |

---

## 3. Built-in Live Registries (Workflows & Presets) **[D]**

Unlike `workshopSeeds.ts` (which copies once into `entity_revisions` on first use and goes stale across upgrades), story built-in workflows and built-in presets are **code-backed read-only registries** addressed by stable string IDs (`builtin:<id>`):

- **Always live on deploy:** Any chat, account default, or preset slot pointing at `builtin:<id>` reads directly from the server's current built-in registry. Iterating on built-in workflow prompts, stage wiring, slot descriptions, or built-in preset structure immediately takes effect for every user referencing that built-in after deploy.
- **Inspectable & forkable:** Opening a `builtin:<id>` workflow or preset in either the sidebar tab or large main-column editor renders the full editor in read-only mode with a prominent **`Duplicate & customize`** action that creates a real editable Library entry (`entities` + `entity_revisions` with `origin_ref = "builtin:<id>@<docHash>"`) and selects it.
- **Local bindings survive updates:** Any per-workflow custom-slot bindings stored for a built-in workflow are keyed by `builtin:<id>` + `slotId`. As long as a built-in workflow preserves its slot IDs when updated, the user's bound models, presets, and tools remain intact across deploys.
- **Historical Request Inspector integrity:** Every executed rollout continues to snapshot its assembled requests, stage metadata, and workflow summary at run time, so updating a built-in never alters historical inspector views.

### 3.1 Built-in Prompt Presets **[D]**
1. **`builtin:default`** (`Default (built-in)`): the existing built-in story preset, migrated cleanly onto the live code-backed registry alongside user presets.

*(Additional lean built-in presets such as `builtin:minimal-agent` are deferred beyond Unit 1; users who want a lean preset for a secondary Preset slot may duplicate `builtin:default` or create a Library preset — the runtime never substitutes a hidden preset behind the user's back **[D]**.)*

*(Built-in Workflows are specified in §8.)*

---

## 4. The Slot System **[D]**

A workflow never names concrete local connections, model IDs, user preset IDs, or MCP connection IDs. Instead, it declares typed **Slots** — the public interface of the black box. Stages inside the workflow reference these slots by ID.

### 4.1 Slot Kinds

Each slot declaration contains `{ id, kind, scope: "builtin" | "custom", label, description?, required? }`:

1. **Model Slots (`kind: "model"`):**
   - **[D]** Always includes the built-in `main` slot (used by the primary `Reply` stage).
   - **[D]** Supports `cardinality: "single" | "multi"` (default `"single"`):
     - `"single"`: binds one model (used by execution stages). Unset secondary slots default to **`Same as Main`**.
     - `"multi"`: binds a pool of models up to `MAX_PICKS` (used by subagent tools such as `ask_helper`, replacing the legacy story `SubagentModelsChip`). Unset `multi` slots default to **`[Same as Main]`**.
   - **[P]** Multiple internal stages may reference the same Model slot (e.g., both `Prep` and `Post-sync` pointing at `agent`), keeping the user-facing tab count small.

2. **Prompt Preset Slots (`kind: "preset"`):**
   - **[D]** Always includes the built-in `main` slot (used by `Reply`).
   - **[D]** Workflows may declare additional preset slots independently of model slots (e.g., a workflow with `main` + `subagents` models needs only `main` preset; a workflow with `main` + `agent` models may declare `main` + `agent` presets).
   - **[D]** Every stage executes through a real, visible Prompt Preset from its bound slot. Unset secondary preset slots default to **`Same as Main`**.

3. **Tool Slots (`kind: "tool"`):**
   - **[D]** Always multi-select: a single tool slot holds **zero, one, or many** heterogeneous tools, because a workflow capability (such as visual generation, lore research, or game tooling) frequently spans multiple models and tools (e.g., one native image model for sprites, another for backgrounds, plus an MCP server for anime generation or editing).
   - **[P]** Each bound item inside a tool slot is a typed `ToolSlotItem`:
     - `{ kind: "mcp_server", connectionId: McpConnectionId, tools?: ReadonlyArray<string> }` — all allowed tools from an MCP server, or a selected subset of its tools.
     - `{ kind: "image_model", connection: ConnectionId, model: ModelId, label?: string, note?: string }` — binds a native image generation model (`generate_image`). Binding 1 image model uses it directly; binding 2+ image models exposes the model choices (with optional short user notes such as `"transparent sprites"`, `"wide backgrounds"`) in `generate_image`'s schema so the stage can pick the right model per call.
     - `{ kind: "builtin", toolId: string }` — allows opting any built-in story tool or plugin tool into a slot (in addition to built-in tools wired directly onto stages by the workflow author).
   - **[P]** A tool slot may include an optional `suggestedKinds?: ReadonlyArray<"mcp" | "image_model" | "builtin">` hint solely to order/highlight the most relevant section first in the picker UI without restricting what the user can add.
   - **[P]** If `required: true` and the resolved tool slot is empty, the composer `Tools` chip displays an amber setup indicator (`Tools: Setup needed`).

### 4.2 Built-in Shared Slots vs. Custom Per-Workflow Slots **[D]**

- **Built-in shared slots:** Identified by a reserved `builtin` slot ID. A user's selection for a built-in slot **persists across every workflow** that declares that built-in slot (unless locked on a specific chat). `main` (model and preset) is always built-in and never changes when switching workflows.
- **Custom slots:** Declared by a specific workflow with a workflow-local ID (`scope: "custom"`). Selections are stored **per workflow** (keyed by `(userId, workflowKey, slotId)` where `workflowKey` is `EntityId` for Library workflows or `"builtin:<id>"` for built-ins) so unrelated workflows never collide. When a user duplicates a workflow, its local custom-slot bindings may be copied onto the new workflow **[P]**.

#### Built-in Shared Slot Catalog **[D]**
Starting built-in shared slot set (`main/agent/fast/vision/subagents` for Models; `main/agent/fast/vision` for Presets; `research/images/extra` for Tools). A built-in slot tab only appears in the UI when the active workflow actually declares it:

| Kind | ID | Default Label | Cardinality | Typical Use |
|---|---|---|---|---|
| Model | `main` | Main | `single` | Primary Reply stage (always present) |
| Model | `agent` | Agent | `single` | Behind-the-scenes DM / referee / general agent stages |
| Model | `fast` | Fast | `single` | Lightweight research, lookup, or state-sync stages |
| Model | `vision` | Vision | `single` | Multimodal / visual inspection / art-direction stages |
| Model | `subagents` | Subagents | `multi` | Model pool for subagent tools (`ask_helper`) |
| Preset | `main` | Main | `single` | Primary Reply Prompt Preset (always present) |
| Preset | `agent` | Agent | `single` | Prompt Preset for agent / DM stages |
| Preset | `fast` | Fast | `single` | Prompt Preset for lightweight research / sync stages |
| Preset | `vision` | Vision | `single` | Prompt Preset for multimodal / visual stages |
| Tool | `research` | Research & lore | multi | External lore, rulebook, search, or compendium MCP servers |
| Tool | `images` | Image tools | multi | Native image models and/or image-generating/editing MCP servers |
| Tool | `extra` | Extra tools | multi | General user-supplied MCP servers, plugin tools, or extra built-ins |

A workflow using a built-in slot keeps the built-in slot's recognizable name (so users immediately understand why switching workflows preserves that selection) and supplies a workflow-specific `description` explaining how *this* workflow uses the slot **[P]**.

### 4.3 Resolution & Per-Slot Chat Lock **[D]**

Because slot tabs appear at the top of each picker popover and `Lock for this chat` sits inside the active tab's body below the tabs, **chat locks apply per slot**:

- Locking a slot writes a branch-causal `state_events` entry on the current chat branch for that specific slot (unlocking writes the corresponding unbind event).
- While a slot is **unlocked**, changing its selection updates the account-level binding (shared across workflows for a built-in slot; scoped to the current workflow for a custom slot).
- While a slot is **locked**, changing its selection updates only that slot on the current chat branch.
- Tabs whose slot is locked on the current chat display a small lock icon on the tab itself **[P]**.

**Resolution precedence for any slot:**
1. Chat branch lock for `(slotKind, scopeKey)` (where `scopeKey` is `"builtin:<slotId>"` for built-in slots, or `"workflow:<workflowKey>:<slotId>"` for custom slots)
2. Account binding for `(slotKind, scopeKey)`
3. Default fallback:
   - `main` model / `main` preset → existing account default model / `builtin:default` preset (including connection `presetOverrideRefId` for `main` preset as today)
   - Secondary `single` model slot → resolves to effective `main` model
   - Secondary `multi` model slot → resolves to `[effective main model]`
   - Secondary preset slot → resolves to effective `main` preset
   - Tool slot → empty `[]`

**Secondary Model slot tracking options [D]:** Secondary `Model` slot tabs offer only **`Same as Main`** plus concrete user models (no separate `"This chat's summary model"` tracking option).

**Workflow selection itself** follows the exact same `Chat branch lock > Account default > builtin:plain` precedence as `main` model and `main` preset.

### 4.4 Chat-Intrinsic Resources (Never Shared Across Chats) **[P]**
- **Reference folder (`story.reference_folder`):** Remains strictly branch-causal per chat so campaign PDFs/files never leak into unrelated stories. Whenever any enabled stage in the active workflow enables reference-file tools (`ref_list_files`, `ref_search_files`, `ref_read_file`), the chat's Reference folder picker is surfaced cleanly (in `This chat` and, with a `"This chat only"` label, in the `Tools` popover when present).
- **Separate contexts & `Who's in the scene` (`sendPresence`):** Remain on the chat branch alongside Cast / Context settings (`This chat`), since `sendPresence` depends directly on Separate contexts.

---

## 5. Workflow Document Schema & Execution Engine

### 5.1 Library Entity (`kind: "workflow"`) **[P]**
- Extend `EntityKind` (`packages/shared/src/library.ts`) and `storageKinds` (`entities.kind` in `packages/server/src/db/storageKinds.ts`) with `"workflow"`.
- Workflows gain immutable revisions, revision history, protected server-backed drafts, independent forks/variants, archive/unarchive, recycle bin, and portable JSON import/export via the existing Library machinery.
- Exported workflow JSON **never** contains local bindings, connection IDs, model IDs, user preset `RefId`s, MCP server IDs, or file paths. Importing a workflow never grants capabilities or enables external MCP servers automatically.

### 5.2 `WorkflowDoc` Structure **[P]**

```ts
export const WORKFLOW_SCHEMA_VERSION = 1

export type SlotScope = "builtin" | "custom"

export interface WorkflowModelSlot {
  readonly id: string                  // built-in ID (e.g. "main", "agent") or custom slug
  readonly scope: SlotScope
  readonly label: string               // fixed for built-in slots; editable for custom slots
  readonly description?: string
  readonly cardinality: "single" | "multi"
}

export interface WorkflowPresetSlot {
  readonly id: string
  readonly scope: SlotScope
  readonly label: string
  readonly description?: string
}

export interface WorkflowToolSlot {
  readonly id: string
  readonly scope: SlotScope
  readonly label: string
  readonly description?: string
  readonly required?: boolean
  readonly suggestedKinds?: ReadonlyArray<"mcp" | "image_model" | "builtin">
}

export interface StageHandoffTarget {
  readonly to: string                  // downstream StageId
  readonly mode: "required" | "optional"
  readonly allowEmpty?: boolean        // for required targets: allows explicit empty/no-op finish (e.g. Researcher)
}

export interface WorkflowStage {
  readonly id: string                  // stable within workflow (e.g. "reply", "prep", "scribe", "illustrator")
  readonly name: string
  readonly enabled: boolean
  readonly kind: "reply" | "stage"     // exactly one enabled stage has kind === "reply"
  /** Stages that must complete before this stage starts; [] = start of turn. */
  readonly after: ReadonlyArray<string>
  /**
   * When true (default), downstream stages depending on this stage — and the turn's blocking
   * completion — wait for it. When false, the stage runs detached in the background (non-blocking)
   * once its `after` dependencies finish.
   */
  readonly blocking: boolean
  /** Declared ModelSlot id (Reply always uses "main"). */
  readonly modelSlot: string
  /** Declared PresetSlot id (Reply always uses "main"). */
  readonly presetSlot: string
  /** Optional multi-model slot id for subagent tools (`ask_helper`) when enabled on this stage. */
  readonly subagentModelSlot?: string
  /** Built-in story tool IDs wired directly onto this stage by the workflow. */
  readonly builtinTools: ReadonlyArray<string>
  /** Declared ToolSlot IDs whose user-bound tools are offered to this stage. */
  readonly toolSlots: ReadonlyArray<string>
  /** Stage instructions text (macros expanded). Empty uses minimal runtime contract if needed. */
  readonly instructions: string
  /**
   * Outbound handoff connections to downstream stages (non-Reply stages).
   * Empty = effect-only stage (no handoff text emitted).
   */
  readonly handoffs: ReadonlyArray<StageHandoffTarget>
  /** Whether this stage automatically forwards verbatim dice results & state-mutation summaries. */
  readonly includeAutoSummary?: boolean
  /** For stages running after Reply: include writer's private reasoning (native + parsed sections). */
  readonly receiveReplyReasoning?: boolean
  /** For non-Reply stages upstream of Reply: allow short-circuiting the entire turn with pass=true. */
  readonly allowPass?: boolean
  /** Reply stage only: how the visible reply is extracted when tools are offered on Reply. */
  readonly outputContract?: "send_message" | "final_text" | "both"
  /** Reply stage only: custom nudge text when send_message contract ends in plain text. */
  readonly sendNudge?: string
  /** Max LLM requests for this stage (1..MAX_REQUEST_CAP; ignored when Reply has 0 tools). */
  readonly requestCap?: number
}

export interface WorkflowDoc {
  readonly schema_version: 1
  readonly description?: string
  readonly spoiler_safe?: boolean
  readonly working_budget?: number
  readonly slots: {
    readonly models: ReadonlyArray<WorkflowModelSlot>
    readonly presets: ReadonlyArray<WorkflowPresetSlot>
    readonly tools: ReadonlyArray<WorkflowToolSlot>
  }
  readonly stages: ReadonlyArray<WorkflowStage>
}
```

### 5.3 Graph Invariants (Validated on Save & Load) **[D] / [P]**
- **[D]** Every stage explicitly specifies `after: StageId[]` and `blocking: boolean`, eliminating any ambiguity about what runs in parallel with what:
  - Two stages sharing the same `after` run concurrently.
  - A stage listing `after: ["a", "b"]` joins after both `a` and `b` complete.
  - A stage with `after: ["prep"], blocking: false` starts as soon as `prep` completes and runs concurrently alongside `reply` without blocking `reply` or the user.
  - A stage with `after: ["reply"], blocking: false` starts as soon as `reply` completes and runs non-blocking in the background.
  - Multi-stage background chains (`reply → scene_plan [blocking: false] → render [after: ["scene_plan"], blocking: false]`) work with zero special cases.
- **[P]** Structural checks:
  - Exactly one stage has `kind === "reply"` (always enabled, `blocking: true`, `modelSlot: "main"`, `presetSlot: "main"`).
  - The dependency graph defined by `after` over enabled stages is strictly acyclic (DAG).
  - A `blocking: true` stage cannot depend on a `blocking: false` stage (background work never blocks synchronous completion).
  - Every `handoffs[].to` target must be strictly downstream (reachable via `after` dependencies) of the emitting stage, and every `modelSlot`, `presetSlot`, `subagentModelSlot`, and `toolSlots[]` entry must name a declared slot.
  - **[D]** Disabling an intermediate stage transparently skips it during execution, bridging its upstream `after` dependencies straight onto any enabled downstream stages that depended on it (and dropping handoffs whose target is disabled); the editor clearly indicates skipped links.

### 5.4 Stage Communication & Handoffs **[D] / [P]**
Three mechanisms carry information across stages within a turn:

1. **Live causal chat state (automatic):** Notes/HUD, `<working_context>` pins, presence, card edits, story assets, backgrounds, and attachments committed by completed upstream stages are immediately visible to downstream stages.
2. **Visible Reply (+ optional writer reasoning):** Automatically visible to any stage downstream of `reply`.
3. **Explicit turn-scoped stage handoffs:**
   - **[D]** Each non-Reply stage controls both **who** it may address (`handoffs[]`) and whether each target is **`required`** or **`optional`** (solving the core tension between agents forgetting optional notes vs. hallucinating filler when forced):
     - **0 handoff targets (effect-only stage, e.g., State Scribe or Illustrator):** ends with `finish_stage()` (no brief parameters).
     - **1 target (e.g., `Game Master → Reply`):** ends with `finish_stage({ brief, include_call_ids?, pass? })` — `brief` is required when `mode === "required"` (with `allowEmpty: true` explicitly permitting `""` for short-circuiting stages like `Researcher`) and optional when `mode === "optional"`.
     - **Multiple targets (e.g., `Game Master → Reply [required], Illustrator [optional]`):** `finish_stage` exposes named per-target fields (required targets marked required in JSON Schema, optional targets optional) plus `include_call_ids` (per-target or shared) and optional `pass`.
   - **Receiving side:** A stage receives only handoffs addressed to it, wrapped cleanly in `<stage_handoff from="<Stage Name>">...</stage_handoff>` (plus automatic verbatim `roll_dice` outcomes and compact state-change summaries when `includeAutoSummary !== false`).
   - **Lifetime:** Turn-scoped volatile tail only (vanishes on the next turn so history KV cache stays untouched; durable cross-turn memory uses Notes or `<working_context>` pins).

### 5.5 Execution Engine, KV-Cache Sharing, Partial Swipes & Inspector **[P]**
- **Execution:** Topological scheduler over enabled stages:
  - Blocking stages upstream of `reply` execute in dependency waves (parallel within a wave via `Effect.all(..., { concurrency: "unbounded" })`).
  - `reply` runs with 0 tools (plain single request, prefill intact) when its effective tool list is empty, or with the agentic loop when tools are attached.
  - Blocking stages downstream of `reply` run after `reply` commits its version and attach causal `state_events` onto that version.
  - Non-blocking stages (`blocking: false`) launch via the generalized `SidecarRunner` (linked child rollouts `spawned_by_rollout_id`, keyed by `stageId`, with live status & individual Stop controls); any background stage started before `reply` completes is cancelled cleanly if `reply` fails, refuses, or is stopped.
  - **KV-cache preservation:** When two stages resolve to the exact same `(connection, model)` and the exact same Prompt Preset (with `agentInstructions` at default tail placement), they share the exact cached prefix through chat history; stage instructions and handoffs live in the volatile tail.
- **Generalized Partial Swipes (`SplitSwipe` on `MessageVersionApi`):**
  - `rewrite_keep_upstream` (`↻ Rewrite` beside swipe arrows): keeps all completed stages upstream of `reply` (and their causal state & handoffs), drops state/attachments from `reply` and all downstream stages, and re-runs from `reply` onward.
  - `rerun_stage` / `delete_stage` (parameterized by `stageId`): re-runs or clears any individual stage downstream of `reply` (blocking or background) without rewriting prose.
- **Rollout Transcripts & Request Inspector:**
  - Generalize `{ role: "rpSplitPhase", phase }` boundaries to carry `{ role: "rpStage", stageId, stageName, kind }` (retaining read compatibility with legacy `"prep" | "write" | "post" | "sidecar"` transcripts).
  - Request Inspector and chronological metrics popover display one tab/row per executed stage by its human-readable stage name.

---

## 6. Prompt Preset Interaction & Cleanup

### 6.1 Removed from Prompt Presets **[D]**
- Remove `PresetDoc.agent_defaults` (all 16 fields) from the editor and runtime resolution.
- Remove `utility_prompts.prep_prompt`, `utility_prompts.post_sync_prompt`, and `utility_prompts.sidecar_prompt`.
- Remove `PromptPhase` (`all | agentic | prep | write | post | sidecar`) from prompt editing and assembly filtering.
- Remove the `Tools` tab (4 sub-pages: `Tool defaults`, `Workflow`, `Split models`, `Unsent replies`) from [presetPages.ts](../packages/client/src/features/editor/presetPages.ts) and [PresetEditor.tsx](../packages/client/src/features/editor/PresetEditor.tsx).
- Move `sendNudge` ("When the reply wasn't sent") out of Prompt Presets onto the Workflow's `Reply` stage settings.
- **Backward-compatible decoding:** Existing stored `entity_revisions` containing legacy `agent_defaults`, `phase`, or split utility prompts continue to decode safely without error; the fields are simply ignored by the new runtime and omitted on new saves.

### 6.2 `"Agent instructions"` → Pure Placement Marker **[P]**
In [presetOrder.ts](../packages/shared/src/presetOrder.ts), `agentInstructions` currently mixes placement with content override. Under Workflows, every stage owns its own instructions text, so `agentInstructions` in a Prompt Preset becomes a **pure placement marker (`marker: true`)**:

- **Identifier:** Keeps `"agentInstructions"` for compatibility with existing presets; labeled **"Workflow / stage instructions"** in the Prompt Preset Editor.
- **Behavior:**
  - Absent or placed last among enabled prompts (default for imported ST presets): stage instructions are appended at the **volatile tail** at the end of the request (maximizing KV-cache reuse across turns and across stages sharing a model + preset).
  - Moved earlier in the prompt order (e.g., near the top of a dedicated `Agent` Prompt Preset): inserts the active stage's instructions at that exact position. Tooltip explicitly notes that placing it above `Chat history` invalidates prompt caching between stages that share the same model and preset.
  - Carries no editable body text and never overrides or silently suppresses a workflow stage's instructions. (If a user wants extra model-specific instructions inside a dedicated stage Prompt Preset, ordinary prompts in that preset serve that role cleanly.)
- **Optional companion marker (`stageHandoffs`):** A movable marker (**"Stage handoffs"**) that defaults to the volatile tail right before stage instructions unless explicitly placed elsewhere in a preset **[P]**.

---

## 7. End-to-End UI Specification

### 7.1 Composer Strip **[D]**
Below the composer, story chats show:
- **`[Model]`** — Unchanged when the workflow has only `Main`. When the workflow declares >1 Model slot, the popover gains a **slot tab bar at the top**, showing the active slot's description and per-slot `Lock for this chat` below the tabs. Secondary slots default to `Same as Main` (`[Same as Main]` for `multi` slots, which reuse `ModelPicker`'s multi-select checkboxes). When any secondary slot differs from `Main`, the chip displays a quiet indicator (e.g. `Claude Opus · +1`, full slot breakdown on hover).
- **`[Preset]`** — Same tabbed header, description, and per-slot `Lock for this chat` when the workflow declares >1 Preset slot. Secondary slots default to `Same as Main`. Chip indicates when non-Main presets differ.
- **`[Workflow]`** — New chip right beside `Preset` (always visible, including on pending chats; defaults to `Plain chat`). Opens `WorkflowPickerPopover` (matching `PresetPickerPopover`: search, sort, archive, `Lock for this chat`, Built-in + Library workflows, `Edit workflow…` / `New workflow…`).
- **`[Tools]`** — Shown **only when the active workflow declares ≥1 Tool slot** (completely hidden in `Plain chat`). Opens `ToolsPickerPopover` with the exact same **slot tab bar, slot description, and per-slot `Lock for this chat`**! Displays an amber indicator (`Tools: Setup needed`) when any `required` tool slot is empty. Inside each tab, users can add/remove any combination of MCP servers (whole server or individual tools), native image models (1 or multiple, with optional short notes), and extra built-in/plugin tools. When any stage uses reference-file tools, shows the chat's **Reference folder** selector clearly marked *This chat only*.

### 7.2 Sidebar Tabs **[D]**
1. **`Model` tab:** Gains the **Model slot tab strip** at the top whenever >1 Model slot is active. Selecting any slot tab updates both the model dropdown (with per-slot lock) and the `ModelSettingsEditor` below it — allowing direct editing of any slot's model parameters without swapping `Main`. For a `multi` slot with multiple models selected, displays a compact switcher above `ModelSettingsEditor` to inspect/edit each picked model.
2. **`Prompt preset` tab:** Gains the **Preset slot tab strip** at the top whenever >1 Preset slot is active. Selecting any slot tab updates both the preset dropdown (with per-slot lock) and the inline `PresetEditor` below it (and opening the large editor opens *that slot's* preset in a workbench tab) — without swapping `Main`. When a secondary slot is currently `Same as Main`, shows a clear `Following Main (<name>)` banner with quick actions to choose a different preset or duplicate `Main` so users never edit `Main` accidentally. Built-in presets render read-only with **`Duplicate & customize`**.
3. **New `Workflow` tab** (registered in [registerPanels.tsx](../packages/client/src/features/chat/registerPanels.tsx) right after `Prompt preset`, supporting both saved and pending chats):
   - Top: `WorkflowTabPicker` (dropdown + `New` button, matching `PresetTabPicker`).
   - Body (`layout="column"`): Compact Workflow Editor (for Library workflows) or read-only inspector + **`Duplicate & customize`** (for built-ins), displaying declared slots (with live readout of what's currently bound in this chat), expandable stage cards, and a button to open the large editor.

### 7.3 Large Main-Column Workflow Editor (`layout="document"`) **[D]**
Opens in a workbench tab beside the chat via [PresetWorkspace.tsx](../packages/client/src/features/editor/PresetWorkspace.tsx) (sharing the exact same `EditorStore`, protected drafts, undo/revert, and live chat context as the sidebar `Workflow` tab) and directly at `/library/<refId>`:

- **Top navigation / sections:**
  - **Stages (primary view):** Topological row layout of stages — sequential stages top-to-bottom, parallel stages sharing the same `after` rendered **side-by-side** in the same row, with clear dependency badges/connectors, `Background` badges for non-blocking stages, and `+ Stage after` / `+ Parallel stage` actions. Clicking/expanding a stage edits its name, enable switch, `Runs after` dependencies, `Blocking / Background` switch, bound Model / Preset / Tool slots, direct built-in tools (organized in collapsible capability groups with every individual tool checkable), full `CodeEditor` for stage instructions, outbound handoff targets (`Required` / `Optional`), and limits.
  - **Slots:** Manage the workflow's declared Model, Preset, and Tool slots — toggle built-in shared slots on/off (with workflow-specific descriptions) or add custom per-workflow slots (with label, description, `single`/`multi` for models, `required` for tools).
  - **Options:** Workflow description, `Spoiler-safe steps (DM mode)`, and `Working context budget`.
- **New workflow starter template [D]:** Creating a new workflow pre-populates familiar starter stages (`Prep` [off], `Reply` [on], `Post-sync` [off], `Sidecar` [off]) so configuring standard patterns takes a few toggles while remaining fully customizable.
- Supports Search & Replace, Revision History, Save/Revert, and portable JSON import/export.

### 7.4 Legacy UI Removal **[D]**
- Remove `ToolsSection.tsx` and `McpServersFieldset.tsx` from `This chat` (keeping `Who's in the scene / sendPresence` beside `Separate contexts`, and keeping chat-scoped Reference folder accessible).
- Remove `StorySubagentModelsChip` from story composers (`SavedSubagentModelsChip` remains untouched for Workshops).
- Remove `AgentDefaultsSettings.tsx` and the `Tools` tab from `PresetEditor`.
- `Settings → Chats` holds clean defaults: Default model (`main`), Default preset (`main`), Default workflow (`builtin:plain`), Refusal judge, Summaries. `Settings → Connections`, `Settings → Image models` (provider image sources & account fallback), and `Settings → MCP servers` (server connections & security allowlists) stay focused on connecting resources rather than per-chat workflow logic.

---

## 8. Built-in Starter Workflows **[P]**

All built-in workflows live in code (`packages/shared/src/builtins/workflows.ts`) and update automatically on deploy:

| ID | Label | Declared Slots | Stages | Notes |
|---|---|---|---|---|
| `builtin:plain` | **Plain chat** *(default)* | Models: `main` · Presets: `main` · Tools: *(none)* | `Reply` (0 tools) | Standard ST-compatible chat; zero agentic UI overhead |
| `builtin:story-tools` | **Story tools** | Models: `main`, `subagents` · Presets: `main` · Tools: `extra` | `Reply` (history, lore, notes, pins, ref files, `ask_helper` + `extra`) | Classic single-model agentic RP |
| `builtin:research-writer` | **Research + Writer** | Models: `main`, `fast` · Presets: `main`, `fast` · Tools: `research` | `Researcher` (`fast`, read/lore/history/pins/ref + `research`, required allow-empty handoff → `Reply`) → `Reply` (0 tools) | Cheap/fast research pass; clean 0-tool prose Writer |
| `builtin:ttrpg-gm` | **TTRPG (GM + Writer)** | Models: `main`, `agent` · Presets: `main`, `agent` · Tools: `research` | `Game Master` (`agent`, all DM tools: dice, lore, notes/HUD, history, pins, ref + `research`, required → `Reply`) → `Reply` (0 tools) → `State Scribe` (`agent`, edit notes/HUD, presence, unpin, effect-only) | `spoiler_safe: true`; Writer keeps full prefill & prose focus |
| `builtin:ttrpg-research-gm` | **TTRPG (Research + GM Writer)** | Models: `main`, `fast` · Presets: `main`, `fast` · Tools: `research` | `Researcher` (`fast`, read/lore/history/pins/ref + `research`, required allow-empty → `Reply`) → `Reply` (dice, notes/HUD, presence, cards) | `spoiler_safe: true`; offloads corpus/MCP clutter to Researcher while Writer owns DM rolls & notes |
| `builtin:illustrated` | **Illustrated RP** | Models: `main`, `vision` · Presets: `main`, `vision` · Tools: `images` *(required)* | `Reply` (0 tools) → `Illustrator` (`vision`, `blocking: false`, visual assets + `images`, effect-only) | Non-blocking background illustrations & scene backgrounds |
| `builtin:ttrpg-illustrated` | **TTRPG + Illustrated** | Models: `main`, `agent`, `vision` · Presets: `main`, `agent`, `vision` · Tools: `research`, `images` *(required)* | `Game Master` (`agent`, required → `Reply`, optional → `Illustrator`) → `Reply` (0 tools) → `State Scribe` (`agent`, blocking) + `Illustrator` (`vision`, `blocking: false`, `after: ["reply"]`) | Full TTRPG pipeline + background illustrations |

---

## 9. Storage, RPCs & Security Invariants **[P]**

- **SQLite worker isolation:** All reads/writes stay in `packages/server/src/db/ops.ts` + reader/writer workers (never main-thread SQLite).
- **Storage layout (no breaking schema migrations needed):**
  - Library workflows live in `entities` (`kind = "workflow"`) + `entity_revisions` via `storageKinds`.
  - Account-level default workflow (`workflow: WorkflowRef`) and account slot bindings live in the existing `settings` table (`user` scope):
    - `workflow.default`: `"builtin:plain" | RefId`
    - `workflow.slot_bindings`: structured JSON map of built-in slot bindings (`builtin:<kind>:<slotId>`) and per-workflow custom slot bindings (`custom:<workflowKey>:<kind>:<slotId>`).
  - Per-chat locks live in branch-causal `state_events`:
    - `workflow.binding` / `workflow.unbind` (`ref: RefId | BuiltinId`, optional `revision`)
    - `slot.model.binding` / `slot.model.unbind` (`scopeKey`, `picks: ModelChoice[]` / `"same"`)
    - `slot.preset.binding` / `slot.preset.unbind` (`scopeKey`, `ref: RefId | BuiltinId`, optional `revision`)
    - `slot.tool.binding` / `slot.tool.unbind` (`scopeKey`, `items: ToolSlotItem[]`)
    - Existing `model.binding` / `model.unbind` and `preset.binding` / `preset.unbind` map directly to the `main` model and `main` preset slots for seamless backward compatibility with all existing chats!
- **RPC group discipline (TS2589):** Place new workflow/slot-binding RPCs in a dedicated `WorkflowApi` group merged into `AppApi` (never expanding `AppCoreApi` / `ChatApi` / `InspectorApi`), with cross-user isolation tests for every RPC.
- **Security & isolation:**
  - Every bound `connectionId`, `modelId`, `RefId`, and `McpConnectionId` in account or branch slot bindings is validated against the authenticated user's own owned resources on both write and execution time.
  - Imported workflows cannot reference local connections, presets, MCP servers, or files, and cannot auto-enable external network/MCP capabilities.
  - Existing SSRF route guards, MCP security allowlists, rollout media holds, and `media_generations` metadata remain unchanged.

---

## 10. Phased Implementation Plan **[P]**

Each slice is independently testable with targeted server/client checks and leaves the repository clean and deployable:

1. **Unit 1 — Shared Schemas, Built-in Registries & Storage Foundation:**
   - `WorkflowDoc` schema + DAG/slot validators (`packages/shared/src/docs/workflow.ts`).
   - Built-in code registries for workflows (`packages/shared/src/builtins/workflows.ts`) and presets (`packages/shared/src/builtins/presets.ts`).
   - Add `"workflow"` to `EntityKind` and `storageKinds`; add branch `state_events` & account `settings` ops for workflow + slot bindings (`WorkflowApi` RPC group + isolation tests).
   - Pure slot-resolution engine (`packages/shared/src/workflowResolution.ts`) with full unit tests (built-in shared vs. custom per-workflow, per-slot chat locks, `Same as Main` fallbacks, multi-model & multi-tool slots).
2. **Unit 2 — Server DAG Execution Engine & Generalized Swipes/Inspector:**
   - Generalized stage scheduler in `ContextGenerator.ts` + generalized `SidecarRunner` supporting N non-blocking stages keyed by `stageId`.
   - Generalized `finish_stage` handoff tool builder (0 / 1 / N targets, `required` vs. `optional`, `allowEmpty`, `include_call_ids`).
   - Multi-image-model support in `generate_image` when a tool slot binds >1 native image model, plus per-stage MCP loading (`planToolLoading`).
   - Convert `agentInstructions` into pure placement marker (+ optional `stageHandoffs` marker); drop `PromptPhase` & `PresetDoc.agent_defaults` runtime reads while keeping old revisions decodable.
   - Generalize `SplitSwipe` (`rewrite_keep_upstream`, `rerun_stage`, `delete_stage`) and Request Inspector stage tabs.
3. **Unit 3 — Composer Chips & Tabbed Slot Pickers:**
   - `WorkflowChip` + `WorkflowPickerPopover`.
   - Tabbed slot UI + per-slot `ChatLock` in `ModelPicker` (supporting both `single` and `multi` model slots) and `PresetPicker`.
   - Conditional `ToolsChip` + tabbed `ToolsPickerPopover` (MCP servers/tools, 1+ native image models with notes, extra built-ins, chat-only Reference folder).
   - Wire both saved and pending chats; remove story `SubagentModelsChip` and `ToolsSection` / `McpServersFieldset` from `This chat`.
4. **Unit 4 — Sidebar Tabs & Workflow Editors:**
   - Add slot tab strips to sidebar `Model` and `Prompt preset` tabs (plus `"Following Main"` banner and read-only built-in view + `Duplicate & customize`).
   - Add sidebar `Workflow` tab (`WorkflowTabPicker` + `layout="column"` editor/inspector).
   - Build large main-column `WorkflowEditor` (`layout="document"` in workbench tab & `/library/<refId>`) with topological row layout, slot management, stage editor, Search & Replace, revisions, and JSON import/export; add Workflows to Library views.
   - Remove `PresetEditor` `Tools` tab, `AgentDefaultsSettings.tsx`, and legacy `GenerationDefaults` split fields; update `ARCHITECTURE.md` and mark superseded sections of `spec/AGENTIC-RP.md` and `spec/IMAGE-MODELS-AND-SIDECAR.md`.

---

## 11. Settled Decisions **[D]**

1. **Built-in shared slot catalog (§4.2) — [D]:** Confirmed starting built-in shared slot set: `main / agent / fast / vision / subagents` for Models; `main / agent / fast / vision` for Presets; `research / images / extra` for Tools.
2. **Disabled stage dependency handling (§5.3) — [D]:** Disabled intermediate stages are transparently skipped during execution, bridging upstream dependencies straight onto downstream enabled stages.
3. **Secondary model slot tracking options (§4.3) — [D]:** Secondary `Model` slot tabs offer only `Same as Main` + concrete models (no `"This chat's summary model"` tracking option).
4. **Built-in presets (§3.1) — [D]:** Keep the live code-backed built-in presets registry with `builtin:default` (`Default (built-in)`) for now (`builtin:minimal-agent` dropped from Unit 1).
