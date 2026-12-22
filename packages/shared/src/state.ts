import { SceneBackground } from "./chatBackgrounds.ts"
import { LcmSettings, StageLcmSettings, type StageLcmFields } from "./lcmSettings.ts"
import { JavaScriptMode } from "./javaScriptMode.ts"
import { ThinkingPreservationSettings } from "./thinkingPreservation.ts"
import type { RefusalRetryKindConfig } from "./refusalRetry.ts"
// Chat state on the graph (DESIGN §3.4, DATA-MODEL §5). Every change to chat state is
// an event at a position; the state at a slot is the fold of the events on the path
// to it. The fold is a pure function so the server and the client agree on it.
import { Data, Effect, Schema, type SchemaAST, Scope } from "effect"
import { ChatId, EntityId } from "./chat.ts"
import { REPLACEABLE_CARD_FIELDS } from "./docs/note.ts"
import { BuiltinToolId, StageTrigger, WorkflowSlug, type ToolSlotItem } from "./docs/workflow.ts"
import { FunctionId, FunctionName, FunctionRevisionId } from "./functions.ts"
import { ID_TABLE, idSchema } from "./id.ts"
import { type EntityKind, RefId, RevisionId } from "./library.ts"
import { McpConnectionId } from "./mcp.ts"
import { NoteAgentId, NoteAudience } from "./noteAudience.ts"
import { ConnectionId, ModelId } from "./providers.ts"
import { applyTaskEvent, TaskEdit, TaskEntry, TaskEntryId } from "./workshopTasks.ts"
import { makeRegistry, type Registry } from "./registry.ts"

import {
  DEFAULT_REQUEST_CAP,
  DEFAULT_WORKING_BUDGET,
  MAX_REQUEST_CAP,
  MAX_WORKING_BUDGET,
  MAX_WORKING_PINS,
  MIN_WORKING_BUDGET
} from "./agentLimits.ts"

export {
  DEFAULT_REQUEST_CAP,
  DEFAULT_WORKING_BUDGET,
  MAX_REQUEST_CAP,
  MAX_WORKING_BUDGET,
  MAX_WORKING_PINS,
  MIN_WORKING_BUDGET
}

/** One branch-causal pinned working reference injected into the tail (spec/AGENTIC-RP.md §4.1). */
export const WorkingPin = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  content: Schema.String.check(Schema.isMaxLength(32_000)),
  source: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  pinnedAtDepth: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
})
export type WorkingPin = typeof WorkingPin.Type

const event = <K extends string, V extends Schema.Top>(key: K, value: V) =>
  Schema.Struct({ key: Schema.Literal(key), value })

/**
 * "HTML in older messages sent to the model" (`context.html_depth`, spec/HTML-MESSAGES.md §3.6):
 * as written, as ST sends it; or from `n` messages back, text only (tags removed, text kept), or
 * that without document blocks ("panels").
 */
export const HtmlDepth = Schema.Struct({
  mode: Schema.Literals(["as_written", "text", "panels"]),
  n: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))
})
export type HtmlDepth = typeof HtmlDepth.Type
/** Without an event: as written (owner, 2026-11-07), with 4 ready for the other choices. */
export const DEFAULT_HTML_DEPTH: HtmlDepth = { mode: "as_written", n: 4 }

/** A fork of the story a workshop is beside: the writer checks it against `workshop.attached`. */
const StoryForkId = idSchema("ForkId", "storyFork")
/** A message of the story a workshop is beside. */
const StorySlotId = idSchema("SlotId", "storySlot")

/**
 * The core's typed state-event keys (DATA-MODEL §5.3). Ids use the id schemas, never a
 * plain string, so `stateKeyProblems` can find them. A plugin's keys (`<plugin>/<key>`)
 * are registered through the same API as these built-ins.
 */
export const SidecarTiming = Schema.Literals(["during_write", "after_write"])
export type SidecarTiming = typeof SidecarTiming.Type

export const StoryAssetKind = Schema.Literals(["background", "character_ref", "location", "other"])
export type StoryAssetKind = typeof StoryAssetKind.Type

/** Branch-causal reusable story visual asset (spec/IMAGE-MODELS-AND-SIDECAR.md §3.2). */
export const StoryAsset = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  mediaId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  kind: StoryAssetKind,
  description: Schema.String.check(Schema.isMaxLength(1000)),
  characterIds: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(100))).check(Schema.isMaxLength(16))
  ),
  prompt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000)))
})
export type StoryAsset = typeof StoryAsset.Type

export const MAX_STORY_ASSETS = 64

/**
 * Unbranded `ToolSlotItem` shape for branch `slot.tool.binding` events (matching `refusal.retry`):
 * nested connection/model/MCP IDs cannot carry top-level `ID_TABLE` annotations for `stateKeyProblems`,
 * and are validated against the acting user's own resources in `checkStateReferences`.
 */
const StateToolSlotItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("mcp_server"),
    connectionId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    tools: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(Schema.isMaxLength(200))
    )
  }),
  Schema.Struct({
    kind: Schema.Literal("image_model"),
    connection: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
    note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300)))
  }),
  Schema.Struct({
    kind: Schema.Literal("builtin"),
    toolId: BuiltinToolId
  })
])

const ScopeKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

export const StateEventData = Schema.Union([
  event("chat.background", SceneBackground),
  event("chat.asset", StoryAsset),
  event("chat.asset_remove", Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)) })),
  event("lcm.settings", LcmSettings),
  /** A persistent workflow agent's own summary settings over the chat's (spec/PERSISTENT-AGENTS.md §4). */
  event("lcm.stage_settings", StageLcmSettings),
  event("thinking.settings", ThinkingPreservationSettings),
  event("card.swap", Schema.Struct({ entity: EntityId, replaces: EntityId })),
  event("participant.join", Schema.Struct({ entity: EntityId })),
  event("participant.leave", Schema.Struct({ entity: EntityId })),
  event(
    "presence.set",
    Schema.Struct({
      entity: EntityId,
      present: Schema.Boolean,
      /** Set by the presence decision point (spec/AGENTIC.md §7); absent when the user or a tool set it. */
      source: Schema.optionalKey(Schema.Literal("decision"))
    })
  ),
  /**
   * Away from the scene, apart from Mute (spec/CHARACTER-CONTEXT.md §2.1, §9.1): an away
   * character isn't there and doesn't know what's said there; a muted one only doesn't talk.
   * `source: "decision"` when the scene check set it; absent when the user or a tool did.
   */
  event(
    "away.set",
    Schema.Struct({ entity: EntityId, away: Schema.Boolean, source: Schema.optionalKey(Schema.Literal("decision")) })
  ),
  /** A cast member's role (spec/CHARACTER-CONTEXT.md §6): a narrator sees everything and is never away; null clears it. */
  event("cast.role", Schema.Struct({ entity: EntityId, role: Schema.NullOr(Schema.Literal("narrator")) })),
  /**
   * Context per speaker (spec/CHARACTER-CONTEXT.md §2): one shared context, every reply seeing
   * the whole path, or separate contexts, each reply seeing what its speaker was present for.
   * Absent is shared. An open id, a registered context view's (server `assembler/knowledge.ts`), resolved at use.
   */
  event("context.per_speaker", Schema.String),
  event("played_by_me.set", Schema.Struct({ entities: Schema.Array(EntityId) })),
  event(
    "card.binding",
    Schema.Struct({ entity: EntityId, ref: Schema.optional(RefId), revision: Schema.optional(RevisionId) })
  ),
  event("note.activate", Schema.Struct({ note: EntityId })),
  event("note.deactivate", Schema.Struct({ note: EntityId })),
  event("note.binding", Schema.Struct({ note: EntityId, revision: RevisionId })),
  /** The agents that receive a note from this point on (spec/NOTE-AUDIENCES.md); null, or no event, is all of them. */
  event("note.audience", Schema.Struct({ note: EntityId, agents: NoteAudience })),
  event("preset.binding", Schema.Struct({ ref: Schema.optional(RefId), revision: Schema.optional(RevisionId) })),
  event("preset_overlay.binding", Schema.Struct({ overlay: EntityId, on: Schema.Boolean })),
  event("model.binding", Schema.Struct({ connection: ConnectionId, model: ModelId })),
  /** The scope's `preset.binding` or `model.binding` taken off: it follows the default again. */
  event("preset.unbind", Schema.Struct({})),
  event("model.unbind", Schema.Struct({})),
  /** Story workflow lock (`ref`: Library `RefId` or `"builtin:<id>"`, optional pinned `revision`). */
  event(
    "workflow.binding",
    Schema.Struct({
      ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      revision: Schema.optional(RevisionId)
    })
  ),
  event("workflow.unbind", Schema.Struct({})),
  /** Per-chat trigger override for a background workflow stage (`null` clears back to workflow default). */
  event(
    "workflow.stage_trigger",
    Schema.Struct({
      stageId: WorkflowSlug,
      trigger: Schema.NullOr(StageTrigger)
    })
  ),
  /** Per-slot Model lock on this branch (`picks`: `"same"` or `"<connectionId> <modelId>"`). */
  event(
    "slot.model.binding",
    Schema.Struct({
      scopeKey: ScopeKey,
      picks: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))).check(
        Schema.isMaxLength(32)
      )
    })
  ),
  event("slot.model.unbind", Schema.Struct({ scopeKey: ScopeKey })),
  /** Per-slot Preset lock on this branch (`ref`: `"same"`, `"builtin:<id>"`, or Library `RefId`). */
  event(
    "slot.preset.binding",
    Schema.Struct({
      scopeKey: ScopeKey,
      ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      revision: Schema.optional(RevisionId)
    })
  ),
  event("slot.preset.unbind", Schema.Struct({ scopeKey: ScopeKey })),
  /** Per-slot Tool lock on this branch (`items`: heterogeneous `ToolSlotItem[]`). */
  event(
    "slot.tool.binding",
    Schema.Struct({
      scopeKey: ScopeKey,
      items: Schema.Array(StateToolSlotItem).check(Schema.isMaxLength(100))
    })
  ),
  event("slot.tool.unbind", Schema.Struct({ scopeKey: ScopeKey })),
  /**
   * The models this chat's subagents may use, locked for this chat (spec/SUBAGENTS.md §5.1a): the
   * subagent model chip's picks (`same`, `summary`, `<connection> <model>`); null follows the
   * account's again, as `model.unbind` does for the model chip. Ids here are checked at use, by the
   * owner's own connections.
   */
  event(
    "subagents.models",
    Schema.Struct({
      picks: Schema.NullOr(Schema.Array(Schema.String.check(Schema.isMaxLength(300))).check(Schema.isMaxLength(32)))
    })
  ),
  /**
   * Optional per-chat lock for refusal auto-retry (spec/REFUSAL-RETRY.md); null unlocks.
   * Uses unbranded strings for nested connection/model ids in the event payload (matching
   * `subagents.models`): ids are validated against the user's own connections at write & use time.
   */
  event(
    "refusal.retry",
    Schema.Struct({
      config: Schema.NullOr(
        Schema.Struct({
          enabled: Schema.Boolean,
          primaryRetries: Schema.Int,
          fallbacks: Schema.Array(
            Schema.Struct({
              connection: Schema.String,
              model: Schema.String,
              attempts: Schema.Int
            })
          ),
          softRefusal: Schema.Struct({
            enabled: Schema.Boolean,
            detector: Schema.NullOr(Schema.Struct({ connection: Schema.String, model: Schema.String })),
            threshold: Schema.Number,
            maxTokens: Schema.NullOr(Schema.Int)
          })
        })
      )
    })
  ),
  event("layout.cards", Schema.Literals(["concat", "swap_tail"])),
  /** An open id: the built-ins are `by_writer`, `alternate` and `perspective`; a plugin registers others (resolved at use). */
  event("roles.projection", Schema.String),
  /** How merged chats reach the model (spec/CHAT-MERGE.md §4): an open id, `parallel` and `join` built in. */
  event("merge.layout", Schema.String),
  event("macro.binding", Schema.Struct({ name: Schema.String, value: Schema.String })),
  event("macro.unbind", Schema.Struct({ name: Schema.String })),
  event("agent.enabled", Schema.Struct({ on: Schema.NullOr(Schema.Boolean) })),
  /** Who replies when nobody is picked: a reply policy's id (built-ins `natural`, `list`, `pooled`, `manual`; resolved at use). */
  event("reply.order", Schema.String),
  /** On: one reply per user action, where ST replies with the reply order's whole round (DESIGN §2.3). */
  event("reply.single", Schema.Struct({ on: Schema.Boolean })),
  event("output.contract", Schema.NullOr(Schema.Literals(["final_text", "send_message", "both", "several"]))),
  /**
   * Card-swap (DESIGN §5.2; spec/CHARACTER-CONTEXT.md §4.1): on, the preset's card places hold only
   * the speaking character's card. A card-layout setting, with or without tools; absent is off.
   */
  event("cards.rotation", Schema.Struct({ on: Schema.Boolean })),
  /** The tools an agent reply offers, by id, in place of the default list (spec/AGENTIC.md §6). */
  /** `tools` null: this chat follows the app default list again. */
  event("agent.tools", Schema.Struct({ tools: Schema.NullOr(Schema.Array(Schema.String)) })),
  /**
   * Whether an agent reply's `send_message` says who is in the scene for the message it sends
   * (DESIGN §3.5 [D], §7.2; spec/AGENTIC.md §4.5): `optional`, the tool takes `present`;
   * `required`, it must give it, and the reply is asked for through the tool. `off` (or no
   * event): the tool is as it was, with only `message`.
   */
  event("agent.send_presence", Schema.Struct({ mode: Schema.Literals(["off", "optional", "required"]) })),
  /**
   * The most model requests one agent reply makes (owner, 2026-11-17: "a single agentic rollout
   * with 12 requests, or 12 steps, not 12 turns. This should be configurable"): 1 to 100; null
   * (or no event) is the default, `DEFAULT_REQUEST_CAP`. Story replies only: a workshop has none.
   */
  event(
    "agent.request_cap",
    Schema.Struct({
      cap: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_REQUEST_CAP })))
    })
  ),
  /**
   * Decision points this chat turns off (spec/AGENTIC.md §7, §9), by id, over what a decision
   * connection has on: the whole list, replaced by each event. A point listed here asks nothing
   * and sends nothing in this chat from here on; the chat can never turn one on that no
   * connection has on (provider sends stay opt-in per connection).
   */
  event("decision.points", Schema.Struct({ off: Schema.Array(Schema.String) })),
  /**
   * Whether agent replies may change a note, or a card's field (as a note replacing it), in this
   * chat (spec/AGENTIC.md §4.3): over the note's `agent_editable` or the card's
   * `agent_editable_fields`. One of `note`, or `card` with `field`. `on: null` drops the chat's
   * choice: the note's or card's own setting holds again.
   */
  event(
    "agent.permission",
    Schema.Struct({
      note: Schema.optional(EntityId),
      card: Schema.optional(EntityId),
      field: Schema.optional(Schema.Literals(REPLACEABLE_CARD_FIELDS)),
      on: Schema.NullOr(Schema.Boolean)
    })
  ),
  /**
   * Whether agent replies on this branch use an MCP server's tools (spec/MCP.md §5.1), over the
   * account's Stories switch. `on: null` drops the chat's choice: the account's holds again.
   */
  event("agent.mcp", Schema.Struct({ connection: McpConnectionId, on: Schema.NullOr(Schema.Boolean) })),
  /**
   * Whether the story helper subagent (`ask_helper`) may also call this MCP server's tools
   * (spec/AGENTIC-RP.md §5.3). Explicit per-branch opt-in/off for read-only MCP corpora/compendiums;
   * `on: null` drops the branch choice to follow the active preset's default again.
   */
  event("agent.mcp_helper", Schema.Struct({ connection: McpConnectionId, on: Schema.NullOr(Schema.Boolean) })),
  /**
   * Spoiler-safe steps (DM mode, spec/AGENTIC-RP.md §2.2): keep live streaming steps collapsed
   * and hide step titles behind an explicit reveal click, while showing public dice rolls.
   * `on: null` drops the branch choice to follow the active preset's default again.
   */
  event("agent.spoiler_safe", Schema.Struct({ on: Schema.NullOr(Schema.Boolean) })),
  /**
   * A Workshop branch's own JavaScript mode (spec/JAVASCRIPT.md §3); null inherits again.
   * Branch-owned, so neither a message's position nor a swipe changes it.
   */
  event("agent.javascript", Schema.Struct({ mode: Schema.NullOr(JavaScriptMode) })),
  /**
   * Whether the branch's tool runs follow the account's JavaScript default. Written on when a chat
   * is made; a chat without it was made before the feature and stays off. Branch-owned, so the
   * branches made from any of its messages keep the choice.
   */
  event("agent.javascript_default", Schema.Struct({ on: Schema.Boolean })),
  /**
   * Per-branch Prep / tools model lock for split-model agentic RP (spec/AGENTIC-RP.md):
   * `"same"`, `"summary"`, or `"<connection> <model>"`; null unlocks to follow preset → account default.
   * Connection/model ids are checked at use against the owner's own connections (matching `subagents.models`).
   */
  event(
    "agent.split_mode",
    Schema.Struct({
      mode: Schema.NullOr(Schema.Literals(["single", "agent_writer", "research_writer", "research_agent"]))
    })
  ),
  event(
    "agent.prep_model",
    Schema.Struct({
      pick: Schema.NullOr(Schema.String.check(Schema.isMaxLength(300)))
    })
  ),
  /**
   * Per-branch post-reply note sync lock for split-model agentic RP (spec/AGENTIC-RP.md);
   * null unlocks to follow preset → account default (off). Legacy boolean; superseded by `agent.post_sync_model`.
   */
  event("agent.post_sync", Schema.Struct({ on: Schema.NullOr(Schema.Boolean) })),
  /**
   * Per-branch Post-reply sync model lock (`"off"`, `"prep"`, `"write"`, `"summary"`, or
   * `"<connection> <model>"`); null unlocks to follow preset → account default.
   */
  event(
    "agent.post_sync_model",
    Schema.Struct({
      pick: Schema.NullOr(Schema.String.check(Schema.isMaxLength(300)))
    })
  ),
  /** Per-branch default image generation model (`"<connection> <model>"` or null to follow account default). */
  event(
    "agent.image_model",
    Schema.Struct({
      pick: Schema.NullOr(Schema.String.check(Schema.isMaxLength(300)))
    })
  ),
  /** Per-branch Sidecar phase model lock (`"off"`, `"prep"`, `"write"`, `"summary"`, or `"<connection> <model>"`). */
  event(
    "agent.sidecar_model",
    Schema.Struct({
      pick: Schema.NullOr(Schema.String.check(Schema.isMaxLength(300)))
    })
  ),
  /** Per-branch Sidecar trigger timing lock (`"during_write"` or `"after_write"`); null follows preset/account default. */
  event(
    "agent.sidecar_timing",
    Schema.Struct({
      timing: Schema.NullOr(SidecarTiming)
    })
  ),
  /** Per-branch Sidecar tool list override; null uses the default sidecar tool set. */
  event(
    "agent.sidecar_tools",
    Schema.Struct({
      tools: Schema.NullOr(Schema.Array(Schema.String.check(Schema.isMaxLength(100))).check(Schema.isMaxLength(64)))
    })
  ),
  /** Per-branch MCP server opt-in for the Sidecar phase. */
  event("agent.mcp_sidecar", Schema.Struct({ connection: McpConnectionId, on: Schema.NullOr(Schema.Boolean) })),
  /** Branch-causal pinned working reference injected at the tail (spec/AGENTIC-RP.md §4.1). */
  event("agent.working_pin", WorkingPin),
  /** Removes one or all pinned working references from this point on (spec/AGENTIC-RP.md §4.1). */
  event(
    "agent.working_unpin",
    Schema.Struct({
      id: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
      all: Schema.optionalKey(Schema.Literal(true))
    })
  ),
  /** Token budget for pinned working references on this branch; null uses `DEFAULT_WORKING_BUDGET`. */
  event(
    "agent.working_budget",
    Schema.Struct({
      tokens: Schema.NullOr(
        Schema.Int.check(Schema.isBetween({ minimum: MIN_WORKING_BUDGET, maximum: MAX_WORKING_BUDGET }))
      )
    })
  ),
  /**
   * Read-only reference folder in `/files` attached to a story chat (spec/AGENTIC-RP.md §5.2):
   * null detaches it. Read-only, so swiping and branching stay strictly causal.
   */
  event(
    "story.reference_folder",
    Schema.Struct({
      path: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4096))),
      inode: Schema.NullOr(Schema.Number)
    })
  ),
  event("rollout.continuity", Schema.Literals(["fork", "resume_previous"])),
  event("lorebook.binding", Schema.Struct({ entity: EntityId, ref: Schema.NullOr(RefId) })),
  event("lorebook.attach", Schema.Struct({ ref: RefId })),
  /** Turns an attached lorebook off; it stays listed until `lorebook.remove`. */
  event("lorebook.detach", Schema.Struct({ ref: RefId })),
  /** Takes a lorebook out of the chat's list, on or off. */
  event("lorebook.remove", Schema.Struct({ ref: RefId })),
  /** A card's own lorebook (`character_book`) used or not; on unless a chat turns it off. */
  event("lorebook.embedded", Schema.Struct({ entity: EntityId, on: Schema.Boolean })),
  /** Lorebook entries only below the history, whatever their position; absent is on (DESIGN §1.3). */
  event("lorebook.below_history", Schema.Struct({ on: Schema.Boolean })),
  /** HTML in older messages sent to the model; absent is as written. */
  event("context.html_depth", HtmlDepth),
  event("var.set", Schema.Struct({ name: Schema.String, value: Schema.Unknown })),
  /**
   * The branch's stored functions (spec/JAVASCRIPT.md §9; functions.ts). Only the function
   * operations write these (db/functionWrites.ts), after checking the revision they replace:
   * a name bound to an exact revision (bound again to restore an older one), taken away, or
   * archived; and a library revision attached under an alias, for one agent or all (null).
   */
  event("function.bind", Schema.Struct({ name: FunctionName, function: FunctionId, revision: FunctionRevisionId })),
  event("function.remove", Schema.Struct({ name: FunctionName })),
  event("function.archive", Schema.Struct({ name: FunctionName, archived: Schema.Boolean })),
  event(
    "function.attach",
    Schema.Struct({
      alias: FunctionName,
      function: FunctionId,
      revision: FunctionRevisionId,
      agent: Schema.NullOr(NoteAgentId)
    })
  ),
  event("function.detach", Schema.Struct({ alias: FunctionName, agent: Schema.NullOr(NoteAgentId) })),
  /**
   * The branch's maps (spec/BOARDS.md). Only the map operations write these (db/boardWrites.ts), after
   * checking the revision they replace: a map as it stands from here on (`doc`, its document's key in
   * `story_boards`, never the document), taken away, or the one the player sees (null: none).
   */
  event("board.put", Schema.Struct({ board: Schema.String, name: Schema.String, doc: Schema.String })),
  event("board.remove", Schema.Struct({ board: Schema.String })),
  event("board.active", Schema.Struct({ board: Schema.NullOr(Schema.String) })),
  /**
   * A workshop beside a story (spec/WORKSHOP.md §4): chat-wide in the workshop, naming the story
   * it talks about. Only `CreateWorkshop { attachTo }` writes it; nothing is written in the story.
   */
  event("workshop.attached", Schema.Struct({ chat: ChatId })),
  /**
   * The story branch this workshop branch goes with (spec/WORKSHOP-BRANCHES.md §2.1). Branch-owned,
   * so the workshop's own branches made from it later inherit it. Only `CreateWorkshop` and the
   * story-fork hook (db/workshopForks.ts) write it.
   */
  event("workshop.paired", Schema.Struct({ fork: StoryForkId })),
  /**
   * Where the story stood when this workshop message's version was written (§2.2): its paired
   * branch's newest message then. Version-scoped; only the writer's version insert writes it.
   */
  event("workshop.story_at", Schema.Struct({ leaf: Schema.NullOr(StorySlotId) })),
  /**
   * Where a workshop's commands start and its relative paths resolve, on this branch
   * (spec/FILES-AND-ENVIRONMENT.md §2.1): a path inside the sandbox (`/files/thesis`) and the
   * folder's inode when it was chosen, to find it again after a rename. Absent: the top of Files.
   * `host`: a folder on the server outside Files by its real path (§3.7), an admin's only.
   */
  event(
    "workshop.folder",
    Schema.Struct({
      path: Schema.String.check(Schema.isMaxLength(4096)),
      inode: Schema.NullOr(Schema.Number),
      host: Schema.optionalKey(Schema.Literal(true))
    })
  ),
  /** The workshop's task list (workshopTasks.ts): an entry added, one entry's fields changed, one or all removed. */
  event("workshop.task", TaskEntry),
  event("workshop.task_edit", TaskEdit),
  event(
    "workshop.task_remove",
    Schema.Struct({ id: Schema.optionalKey(TaskEntryId), all: Schema.optionalKey(Schema.Literal(true)) })
  )
])
export type StateEventData = typeof StateEventData.Type

/**
 * What an id in a state value names. `entity`, `ref` and `connection` name another field
 * of the same value: a ref or revision of that entity, a revision of that ref's entity, a
 * model of that connection.
 */
/** `chatOwned` checks owner.chat when present; `required` permits only this chat's own notes. */
type IdField<F extends string> =
  | {
      readonly table: "entity"
      readonly kind: EntityKind
      readonly chatOwned?: true | "required"
      readonly allowDeleted?: true
    }
  | { readonly table: "ref"; readonly kind: EntityKind; readonly entity?: F }
  | { readonly table: "revision"; readonly kind: EntityKind; readonly entity?: F; readonly ref?: F }
  | { readonly table: "connection" }
  /** An MCP server the acting user can use (spec/MCP.md §5.1). */
  | { readonly table: "mcp_connection" }
  | { readonly table: "model"; readonly connection: F }
  /** Another live chat of the acting user's (not in the bin), never the chat itself. */
  | { readonly table: "chat" }
  /** A live fork of the story this workshop's `workshop.attached` names. */
  | { readonly table: "storyFork" }
  /** A message of the story this workshop's `workshop.attached` names. */
  | { readonly table: "storySlot" }
  /** A stored function: this chat's own (`local`), or a live one of the acting user's library. */
  | { readonly table: "function"; readonly local: boolean }
  /** A revision of the function another field names. */
  | { readonly table: "functionRevision"; readonly function: F }

/** The fields of a value that can hold ids: strings and arrays of strings. */
type IdFieldName<V> = {
  [F in keyof V & string]-?: NonNullable<V[F]> extends string | ReadonlyArray<string> ? F : never
}[keyof V & string]

/**
 * The id fields of a key's value, which the writer checks against the acting user
 * (db/stateRefs.ts). A key that `removes` something may name a deleted thing.
 * `stateKeyProblems` checks a declaration against its value schema.
 */
export interface StateKeyIds<V> {
  readonly ids: { readonly [F in IdFieldName<V>]?: IdField<IdFieldName<V>> }
  readonly removes?: true
}

type ValueOf<K extends StateEventData["key"]> = Extract<StateEventData, { readonly key: K }>["value"]

/** Every core key's id fields; a new key doesn't compile until it's listed. */
export const stateKeyIds: { readonly [K in StateEventData["key"]]: StateKeyIds<ValueOf<K>> } = {
  "lcm.settings": { ids: { preset: { table: "ref", kind: "preset" } }, removes: true },
  "lcm.stage_settings": {
    ids: {
      preset: { table: "ref", kind: "preset" },
      connection: { table: "connection" },
      model: { table: "model", connection: "connection" }
    },
    removes: true
  },
  "thinking.settings": { ids: {} },
  "participant.join": { ids: { entity: { table: "entity", kind: "card" } } },
  "participant.leave": { ids: { entity: { table: "entity", kind: "card" } }, removes: true },
  "presence.set": { ids: { entity: { table: "entity", kind: "card" } }, removes: true },
  "away.set": { ids: { entity: { table: "entity", kind: "card" } }, removes: true },
  "cast.role": { ids: { entity: { table: "entity", kind: "card" } }, removes: true },
  "context.per_speaker": { ids: {} },
  "played_by_me.set": { ids: { entities: { table: "entity", kind: "card" } } },
  "card.swap": {
    ids: { entity: { table: "entity", kind: "card" }, replaces: { table: "entity", kind: "card", allowDeleted: true } }
  },
  "card.binding": {
    ids: {
      entity: { table: "entity", kind: "card" },
      ref: { table: "ref", kind: "card", entity: "entity" },
      revision: { table: "revision", kind: "card", entity: "entity" }
    }
  },
  "note.activate": { ids: { note: { table: "entity", kind: "note", chatOwned: true } } },
  "note.deactivate": { ids: { note: { table: "entity", kind: "note", chatOwned: true } }, removes: true },
  "note.binding": {
    ids: {
      note: { table: "entity", kind: "note", chatOwned: true },
      revision: { table: "revision", kind: "note", entity: "note" }
    }
  },
  "note.audience": { ids: { note: { table: "entity", kind: "note", chatOwned: true } } },
  "preset.binding": {
    ids: { ref: { table: "ref", kind: "preset" }, revision: { table: "revision", kind: "preset", ref: "ref" } }
  },
  "preset_overlay.binding": { ids: { overlay: { table: "entity", kind: "preset_overlay" } } },
  "model.binding": {
    ids: { connection: { table: "connection" }, model: { table: "model", connection: "connection" } }
  },
  "preset.unbind": { ids: {} },
  "model.unbind": { ids: {} },
  "workflow.binding": { ids: { revision: { table: "revision", kind: "workflow", ref: "ref" } } },
  "workflow.unbind": { ids: {} },
  "workflow.stage_trigger": { ids: {} },
  "slot.model.binding": { ids: {} },
  "slot.model.unbind": { ids: {} },
  "slot.preset.binding": { ids: { revision: { table: "revision", kind: "preset", ref: "ref" } } },
  "slot.preset.unbind": { ids: {} },
  "slot.tool.binding": { ids: {} },
  "slot.tool.unbind": { ids: {} },
  "subagents.models": { ids: {} },
  "refusal.retry": { ids: {} },
  "layout.cards": { ids: {} },
  "roles.projection": { ids: {} },
  "merge.layout": { ids: {} },
  "macro.binding": { ids: {} },
  "macro.unbind": { ids: {} },
  "agent.enabled": { ids: {} },
  "reply.order": { ids: {} },
  "reply.single": { ids: {} },
  "output.contract": { ids: {} },
  "cards.rotation": { ids: {} },
  "agent.tools": { ids: {} },
  "agent.send_presence": { ids: {} },
  "agent.request_cap": { ids: {} },
  "decision.points": { ids: {} },
  "agent.permission": {
    ids: { note: { table: "entity", kind: "note", chatOwned: true }, card: { table: "entity", kind: "card" } }
  },
  "agent.mcp": { ids: { connection: { table: "mcp_connection" } } },
  "agent.mcp_helper": { ids: { connection: { table: "mcp_connection" } } },
  "agent.spoiler_safe": { ids: {} },
  "agent.javascript": { ids: {} },
  "agent.javascript_default": { ids: {} },
  "agent.split_mode": { ids: {} },
  "agent.prep_model": { ids: {} },
  "agent.post_sync": { ids: {} },
  "agent.post_sync_model": { ids: {} },
  "agent.image_model": { ids: {} },
  "agent.sidecar_model": { ids: {} },
  "agent.sidecar_timing": { ids: {} },
  "agent.sidecar_tools": { ids: {} },
  "agent.mcp_sidecar": { ids: { connection: { table: "mcp_connection" } } },
  "agent.working_pin": { ids: {} },
  "agent.working_unpin": { ids: {} },
  "agent.working_budget": { ids: {} },
  "story.reference_folder": { ids: {} },
  "rollout.continuity": { ids: {} },
  "lorebook.binding": { ids: { entity: { table: "entity", kind: "card" }, ref: { table: "ref", kind: "lorebook" } } },
  "lorebook.attach": { ids: { ref: { table: "ref", kind: "lorebook" } } },
  "lorebook.detach": { ids: { ref: { table: "ref", kind: "lorebook" } }, removes: true },
  "lorebook.remove": { ids: { ref: { table: "ref", kind: "lorebook" } }, removes: true },
  "lorebook.embedded": { ids: { entity: { table: "entity", kind: "card" } } },
  "lorebook.below_history": { ids: {} },
  "context.html_depth": { ids: {} },
  "var.set": { ids: {} },
  "function.bind": {
    ids: {
      function: { table: "function", local: true },
      revision: { table: "functionRevision", function: "function" }
    }
  },
  "function.remove": { ids: {} },
  "function.archive": { ids: {} },
  "function.attach": {
    ids: {
      function: { table: "function", local: false },
      revision: { table: "functionRevision", function: "function" }
    }
  },
  "function.detach": { ids: {} },
  "board.put": { ids: {} },
  "board.remove": { ids: {} },
  "board.active": { ids: {} },
  "chat.background": { ids: {} },
  "chat.asset": { ids: {} },
  "chat.asset_remove": { ids: {} },
  "workshop.attached": { ids: { chat: { table: "chat" } } },
  "workshop.paired": { ids: { fork: { table: "storyFork" } } },
  "workshop.story_at": { ids: { leaf: { table: "storySlot" } } },
  "workshop.folder": { ids: {} },
  "workshop.task": { ids: {} },
  "workshop.task_edit": { ids: {} },
  "workshop.task_remove": { ids: {} }
}

/**
 * Where ids sit in a schema: `field`, `field[]`, or deeper (`.<key>` for a record's keys),
 * with the table each names. Where ids can't be found, `hidden` says why.
 */
type Position = { readonly path: string; readonly table: string } | { readonly path: string; readonly hidden: string }

const idPositions = (ast: SchemaAST.AST, path: string): ReadonlyArray<Position> => {
  const table = ast.annotations?.[ID_TABLE]
  if (typeof table === "string") return [{ path, table }]
  switch (ast._tag) {
    case "Union":
      return ast.types.flatMap((member) => idPositions(member, path))
    case "Arrays":
      return [...ast.elements, ...ast.rest].flatMap((element) => idPositions(element, `${path}[]`))
    case "Objects":
      return [
        ...ast.propertySignatures.flatMap((p) =>
          idPositions(p.type, path === "" ? String(p.name) : `${path}.${String(p.name)}`)
        ),
        ...ast.indexSignatures.flatMap((index) => [
          ...idPositions(index.parameter, `${path}.<key>`),
          ...idPositions(index.type, `${path}.*`)
        ])
      ]
    case "Declaration":
      return ast.typeParameters.flatMap((parameter) => idPositions(parameter, path))
    case "TemplateLiteral":
      return ast.parts.some((part) => idPositions(part, path).length > 0)
        ? [{ path, hidden: "an id inside a template literal can't be checked" }]
        : []
    case "Suspend":
      return [{ path, hidden: "a suspended schema isn't searched" }]
    default:
      return []
  }
}

/**
 * What's wrong with a key's declaration, given its value schema; empty when nothing is.
 * Every id in the value must sit in a top-level field (or an array in one), be declared
 * there with the table its schema names, and every declared field must hold one. An id
 * typed as a plain string isn't seen.
 */
export const stateKeyProblems = (
  value: SchemaAST.AST,
  declared: StateKeyIds<Readonly<Record<string, string | ReadonlyArray<string>>>>
): ReadonlyArray<string> => {
  const positions = idPositions(value, "")
  const problems: Array<string> = []
  for (const position of positions) {
    const { path } = position
    if ("hidden" in position) {
      problems.push(`"${path}": ${position.hidden}`)
      continue
    }
    const { table } = position
    const field = /^[^.[\]*<>]+(\[\])?$/.test(path) ? path.replace("[]", "") : undefined
    const declaration = field === undefined ? undefined : declared.ids[field]
    if (field === undefined) problems.push(`${table} id at "${path}" isn't in a top-level field`)
    else if (declaration === undefined) problems.push(`${table} id in "${field}" isn't declared`)
    else if (declaration.table !== table) {
      problems.push(`"${field}" holds ${table} ids but is declared as ${declaration.table}`)
    }
  }
  for (const field of Object.keys(declared.ids)) {
    if (!positions.some(({ path }) => path === field || path === `${field}[]`)) {
      problems.push(`"${field}" is declared as an id but its schema isn't an id schema`)
    }
  }
  return problems
}

/** A declaration as the writer reads it, whoever's the key is. */
export type StateKeyDeclaration = StateKeyIds<Readonly<Record<string, string | ReadonlyArray<string>>>>

/**
 * A state key: a built-in id or `<plugin>/<key>` for a new key. `ids` is checked by the writer against the acting user, like a core key's.
 * `scope` is where its events live: `positional` events sit at a message position and
 * follow the path; `branch` events belong to the fork whatever position is read, as
 * `card.swap` does (and carry no version or scope). `reduce` folds an event into the key's
 * value in `ChatState.plugin[id]`; without it the last event's value stands.
 */
export interface PluginStateKey {
  readonly id: string
  readonly value: Schema.Top
  readonly ids: StateKeyDeclaration
  readonly scope: "positional" | "branch"
  readonly reduce?: (current: unknown, value: unknown, scope: string | null) => unknown
  /** Built-ins project into ChatState; plugins can wrap or replace that projection too. */
  readonly apply?: (state: ChatState, value: unknown, scope: string | null) => ChatState
}

export class StateKeyRegistrationError extends Data.TaggedError("StateKeyRegistrationError")<{
  readonly id: string
  readonly problems: ReadonlyArray<string>
}> {}

const entries = makeRegistry<PluginStateKey & { readonly accepts: (value: unknown) => boolean }>()

const PLUGIN_KEY = /^[a-z0-9][a-z0-9-]*\/[A-Za-z0-9_.-]+$/

/**
 * Registers a state key for as long as the scope is open. New names must be
 * `<plugin>/<key>`; built-in ids can be overridden. The declaration must pass `stateKeyProblems` for the value schema;
 * otherwise nothing is registered. Closing the scope unregisters it: events already
 * stored stay in the database; a missing implementation is skipped by the fold.
 */
export const registerStateKey = (
  key: PluginStateKey,
  // A trusted module bridge can compile with the module's Effect runtime. Bundles have
  // a separate schema interpreter; refinement parser results are private to each copy.
  accepts = Schema.is(key.value as Schema.Schema<unknown>)
): Effect.Effect<void, StateKeyRegistrationError, Scope.Scope> => {
  const problems = [
    ...(PLUGIN_KEY.test(key.id) || Object.hasOwn(stateKeyIds, key.id) ? [] : [`"${key.id}" isn't <plugin>/<key>`]),
    ...stateKeyProblems(key.value.ast, key.ids)
  ]
  return problems.length > 0
    ? Effect.fail(new StateKeyRegistrationError({ id: key.id, problems }))
    : entries.register({ ...key, accepts })
}

/** Built-ins and plugins share overrides, disablement and scoped restoration. */
export const stateKeys: Omit<
  Registry<PluginStateKey & { readonly accepts: (value: unknown) => boolean }>,
  "register"
> & {
  readonly register: typeof registerStateKey
} = { ...entries, register: registerStateKey }

/** The active declaration, including overrides and disablement of built-ins. */
export const stateKeyDeclaration = (key: string): StateKeyDeclaration | undefined => stateKeys.get(key)?.ids

const pluginEvent = Schema.Struct({
  key: Schema.TemplateLiteral([Schema.String, "/", Schema.String]),
  value: Schema.Unknown
})

/** A plugin event on write: its key must be registered and its value fit the key's schema. */
const RegisteredStateEvent = Schema.Union([StateEventData, pluginEvent]).check(
  Schema.makeFilter((e) => {
    const key = stateKeys.get(e.key)
    if (key === undefined) return `state key "${e.key}" is unavailable (unregistered or disabled)`
    return key.accepts(e.value) ? undefined : `the value doesn't fit "${e.key}"`
  })
)

/** What can be written: a core key, or a plugin key that is registered now. */
export const WritableStateEvent = RegisteredStateEvent
export type WritableStateEvent = typeof WritableStateEvent.Type

/** What is read: any plugin key, registered or not, so a removed plugin never breaks a chat. */
export const StoredStateEventData = Schema.Union([StateEventData, pluginEvent])

/** The roles an event can be scoped to (DATA-MODEL §5.3). */
const StateRole = Schema.Literals(["narrator", "summarizer"])
export const isStateRole = Schema.is(StateRole)

/**
 * What an event applies to, when not the whole chat: a role, or a participant, which is a
 * card of the user's. A participant is checked like a value's ids (`scopeIds`).
 */
const StateScope = Schema.Union([StateRole, EntityId])
export const scopeIds: StateKeyIds<{ readonly scope: EntityId }> = {
  ids: { scope: { table: "entity", kind: "card" } }
}

/** A state event as the fold sees it: its data plus the optional scope. */
export const FoldableEvent = Schema.Struct({ scope: Schema.NullOr(StateScope), data: StoredStateEventData })
export type FoldableEvent = typeof FoldableEvent.Type

/** Whether a key is written only by the function operations, never as a plain state change. */
export const isFunctionKey = (key: string) => key.startsWith("function.")

/** The same for the map operations' keys. */
export const isBoardKey = (key: string) => key.startsWith("board.")

/** The maps at a position, in the order made: which documents they are, not what they hold. */
export interface StoryBoards {
  readonly active: string | null
  readonly list: ReadonlyArray<{ readonly id: string; readonly name: string; readonly doc: string }>
}

/** A name of the branch's own functions: the revision it had last, and whether it can be called. */
export interface FunctionBinding {
  readonly function: string
  readonly revision: string
  readonly status: "active" | "archived" | "removed"
}
/** A library function's exact revision in reach of one agent, or of all (null). */
export interface FunctionAttachment {
  readonly alias: string
  readonly function: string
  readonly revision: string
  readonly agent: string | null
}

interface Binding {
  readonly ref?: string | undefined
  readonly revision?: string | undefined
}

export interface ChatState {
  readonly background: SceneBackground | null
  readonly lcm: typeof LcmSettings.Type | null
  /** `lcm.stage_settings`: persistent agents' own settings by `stageLcmKey`; read through `stageLcm.ts`. */
  readonly stageLcm?: Readonly<Record<string, StageLcmFields>>
  readonly thinkingSettings: ThinkingPreservationSettings | null
  /** In join order. */
  readonly participants: ReadonlyArray<string>
  /** Muted (`presence.set`): never picked to reply automatically; still there and knowing. */
  readonly absent: ReadonlyArray<string>
  /** Away from the scene (`away.set`): not there, so not knowing what's said there. */
  readonly away: ReadonlyArray<string>
  /** Cast members' roles (`cast.role`): only `narrator` today. */
  readonly roles: Readonly<Record<string, "narrator">>
  /** `context.per_speaker`; null (no event) is shared. */
  readonly contextPerSpeaker: string | null
  /** Zero or one persona; the last selected ID wins. */
  readonly playedByMe: ReadonlyArray<string>
  readonly activeNotes: ReadonlyArray<string>
  readonly noteRevisions: Readonly<Record<string, string>>
  /** `note.audience`: the agents each restricted note reaches; a note not named reaches all of them. */
  readonly noteAudiences?: Readonly<Record<string, ReadonlyArray<string>>>
  readonly cardBindings: Readonly<Record<string, Binding>>
  /** Keyed by scope (a role such as "narrator" or "summarizer"), "" for the chat default. */
  readonly presetBindings: Readonly<Record<string, Binding>>
  readonly presetOverlays: Readonly<Record<string, boolean>>
  readonly modelBindings: Readonly<Record<string, { readonly connection: string; readonly model: string }>>
  /** `workflow.binding` / `workflow.unbind`: branch-locked story workflow (`"builtin:<id>"` or Library `RefId`). */
  readonly workflowBinding?: { readonly ref: string; readonly revision?: string | undefined }
  /** `workflow.stage_trigger`: per-chat background stage trigger overrides keyed by `stageId`. */
  readonly stageTriggers?: Readonly<Record<string, StageTrigger>>
  /** `slot.model.binding` / `slot.model.unbind`: branch-locked model slot picks keyed by `scopeKey`. */
  readonly slotModelBindings?: Readonly<Record<string, ReadonlyArray<string>>>
  /** `slot.preset.binding` / `slot.preset.unbind`: branch-locked preset slot bindings keyed by `scopeKey`. */
  readonly slotPresetBindings?: Readonly<
    Record<string, { readonly ref: string; readonly revision?: string | undefined }>
  >
  /** `slot.tool.binding` / `slot.tool.unbind`: branch-locked tool slot items keyed by `scopeKey`. */
  readonly slotToolBindings?: Readonly<Record<string, ReadonlyArray<ToolSlotItem>>>
  readonly layoutCards: "concat" | "swap_tail" | null
  readonly rolesProjection: string | null
  /** The merge layout's id; null (no event) is `parallel`. */
  readonly mergeLayout: string | null
  readonly macroBindings: Readonly<Record<string, string>>
  /** Tools and agent instructions; absent is off. */
  readonly agentEnabled: boolean | null
  /** The reply policy picking who replies when nobody is picked; null (no event) is the default. */
  readonly replyOrder: string | null
  /** One reply per user action instead of a round; null (no event) is off, as in ST. */
  readonly replySingle: boolean | null
  readonly outputContract: "final_text" | "send_message" | "both" | "several" | null
  /** `cards.rotation`: only the speaker's card where the preset puts cards; null (no event) is off. */
  readonly cardsRotation: boolean | null
  /** `agent.tools`: offered tools; null: the default list. */
  readonly agentTools: ReadonlyArray<string> | null
  /** `agent.send_presence`: `send_message` says who is present; absent (no event, or off): it doesn't. */
  readonly sendPresence?: "optional" | "required"
  /** `agent.request_cap`: the most model requests an agent reply makes; absent: `DEFAULT_REQUEST_CAP`. */
  readonly requestCap?: number
  /** `subagents.models`: the subagent models this chat keeps; absent: the account's. */
  readonly subagentModels?: ReadonlyArray<string>
  /** `refusal.retry`: per-chat locked refusal-retry config; absent: follows model override / kind default. */
  readonly refusalRetry?: RefusalRetryKindConfig
  /** `decision.points`: the decision points turned off here; absent (no event) or empty: none. */
  readonly decisionsOff?: ReadonlyArray<string>
  /** `agent.permission`s by `permissionKey`: on or off, over the note's or card's own. */
  readonly agentPermissions: Readonly<Record<string, boolean>>
  /** `agent.mcp`: MCP servers this branch turns on or off, by connection id; absent: none chosen. */
  readonly agentMcp?: Readonly<Record<string, boolean>>
  /** `agent.mcp_helper`: MCP servers opted in for `ask_helper` on this branch; absent: none. */
  readonly agentMcpHelper?: Readonly<Record<string, boolean>>
  /** `agent.spoiler_safe`: spoiler-safe steps (DM mode); absent or false: normal step display. */
  readonly spoilerSafe?: boolean
  /** `agent.javascript`: a Workshop branch's own JavaScript mode; absent inherits. */
  readonly javaScript?: JavaScriptMode
  /** `agent.javascript_default`: tool runs follow the account's JavaScript default; absent is the compatibility Off. */
  readonly javaScriptFollowsAccount?: true
  /** `agent.split_mode`: per-branch turn workflow mode lock. */
  readonly splitMode?: "single" | "agent_writer" | "research_writer" | "research_agent"
  /** `agent.prep_model`: per-branch Prep / tools model lock (`"same"`, `"summary"`, or `"<connection> <model>"`). */
  readonly prepModel?: string
  /** `agent.post_sync`: legacy per-branch boolean post-reply note sync lock. */
  readonly postSync?: boolean
  /** `agent.post_sync_model`: per-branch Post-reply sync model lock (`"off"`, `"prep"`, `"write"`, `"summary"`, or `"<connection> <model>"`). */
  readonly postSyncModel?: string
  /** `agent.image_model`: per-branch image generation model lock (`"<connection> <model>"`). */
  readonly imageModel?: string
  /** `agent.sidecar_model`: per-branch Sidecar model lock (`"off"`, `"prep"`, `"write"`, `"summary"`, or `"<connection> <model>"`). */
  readonly sidecarModel?: string
  /** `agent.sidecar_timing`: per-branch Sidecar timing lock (`"during_write"` | `"after_write"`). */
  readonly sidecarTiming?: SidecarTiming
  /** `agent.sidecar_tools`: per-branch Sidecar tool list override. */
  readonly sidecarTools?: ReadonlyArray<string>
  /** `agent.mcp_sidecar`: MCP servers opted in for the Sidecar phase on this branch. */
  readonly agentMcpSidecar?: Readonly<Record<string, boolean>>
  /** `chat.asset` / `chat.asset_remove`: branch-causal reusable story visual assets. */
  readonly storyAssets?: ReadonlyArray<StoryAsset>
  /** `agent.working_pin` / `agent.working_unpin`: active pinned working references, oldest first. */
  readonly workingPins?: ReadonlyArray<WorkingPin>
  /** `agent.working_budget`: token budget for working pins; absent: `DEFAULT_WORKING_BUDGET`. */
  readonly workingBudget?: number
  /** `story.reference_folder`: read-only `/files` folder attached to a story chat; absent: none. */
  readonly storyReferenceFolder?: { readonly path: string; readonly inode: number | null }
  readonly rolloutContinuity: "fork" | "resume_previous" | null
  readonly lorebookBindings: Readonly<Record<string, string | null>>
  /** The attached lorebooks that are on, in listed order. */
  readonly lorebooks: ReadonlyArray<string>
  /** Every lorebook attached and not removed, on or off, in the order first attached. */
  readonly listedLorebooks: ReadonlyArray<{ readonly ref: string; readonly on: boolean }>
  /** Cards whose own lorebook is turned off (false) or back on; absent is on. */
  readonly embeddedLorebooks: Readonly<Record<string, boolean>>
  /** Whether lorebook entries go only below the history; null (no event) is on. */
  readonly loreBelowHistory: boolean | null
  /** HTML in older messages sent to the model; null (no event) is as written. */
  readonly htmlDepth: HtmlDepth | null
  readonly vars: Readonly<Record<string, unknown>>
  /** `function.bind`, `.archive`, `.remove`: the branch's own functions by name, removed ones too; absent: never any. */
  readonly functions?: Readonly<Record<string, FunctionBinding>>
  /** `function.attach`, `.detach`: library functions in reach, in the order attached; absent: none. */
  readonly functionAttachments?: ReadonlyArray<FunctionAttachment>
  /** `board.put`, `.remove`, `.active`: the story's maps; absent: none. */
  readonly boards?: StoryBoards
  /** `workshop.attached`: the story a side chat talks about; absent in every other chat. */
  readonly workshopAttached?: string
  /** `workshop.paired`: the story branch this workshop branch goes with. */
  readonly workshopPaired?: string
  /** `workshop.folder`: the branch's working folder; absent is the top of Files. */
  readonly workshopFolder?: {
    readonly path: string
    readonly inode: number | null
    /** A folder on the server outside Files, by its real path (§3.7): an admin's only. */
    readonly host?: true
  }
  /** `workshop.task*`: the branch's task list and notes; absent until it's first used, empty once cleared. */
  readonly workshopTasks?: ReadonlyArray<TaskEntry>
  /** Plugin keys' values by key id (`<plugin>/<key>`); absent until a registered key has an event. */
  readonly plugin?: Readonly<Record<string, unknown>>
}

const emptyChatState: ChatState = {
  background: null,
  lcm: null,
  thinkingSettings: null,
  participants: [],
  absent: [],
  away: [],
  roles: {},
  contextPerSpeaker: null,
  playedByMe: [],
  activeNotes: [],
  noteRevisions: {},
  cardBindings: {},
  presetBindings: {},
  presetOverlays: {},
  modelBindings: {},
  layoutCards: null,
  rolesProjection: null,
  mergeLayout: null,
  macroBindings: {},
  agentEnabled: null,
  replyOrder: null,
  replySingle: null,
  outputContract: null,
  cardsRotation: null,
  agentTools: null,
  agentPermissions: {},
  rolloutContinuity: null,
  lorebookBindings: {},
  lorebooks: [],
  listedLorebooks: [],
  embeddedLorebooks: {},
  loreBelowHistory: null,
  htmlDepth: null,
  vars: {}
}

/** An `agent.permission`'s target as `ChatState.agentPermissions` keys it; null when it names none. */
export const permissionKey = (target: {
  readonly note?: string | undefined
  readonly card?: string | undefined
  readonly field?: string | undefined
}): string | null =>
  target.note !== undefined
    ? `note:${target.note}`
    : target.card !== undefined && target.field !== undefined
      ? `card:${target.card}:${target.field}`
      : null

const add = (list: ReadonlyArray<string>, item: string) => (list.includes(item) ? list : [...list, item])
const remove = (list: ReadonlyArray<string>, item: string) => list.filter((x) => x !== item)

const withListed = (state: ChatState, listedLorebooks: ChatState["listedLorebooks"]): ChatState => ({
  ...state,
  listedLorebooks,
  lorebooks: listedLorebooks.flatMap((book) => (book.on ? [book.ref] : []))
})

/** Sets a lorebook on or off, appending it to the list if new and keeping its place if listed. */
const listLorebook = (state: ChatState, ref: string, on: boolean): ChatState =>
  withListed(
    state,
    state.listedLorebooks.some((book) => book.ref === ref)
      ? state.listedLorebooks.map((book) => (book.ref === ref ? { ref, on } : book))
      : [...state.listedLorebooks, { ref, on }]
  )

/** Where an agent's settings sit in `ChatState.stageLcm`: a stage id means something only in its workflow. */
export const stageLcmKey = (workflow: string, stageId: string) => JSON.stringify([workflow, stageId])

const applyCore = (
  state: ChatState,
  { data, scope }: { readonly data: StateEventData; readonly scope: string | null }
): ChatState => {
  const at = scope ?? ""
  switch (data.key) {
    case "lcm.settings":
      return { ...state, lcm: data.value }
    case "lcm.stage_settings": {
      const { workflow, stageId, ...own } = data.value
      const { [stageLcmKey(workflow, stageId)]: _gone, ...kept } = state.stageLcm ?? {}
      const next = Object.keys(own).length > 0 ? { ...kept, [stageLcmKey(workflow, stageId)]: own } : kept
      const { stageLcm: _old, ...rest } = state
      return Object.keys(next).length > 0 ? { ...rest, stageLcm: next } : rest
    }
    case "thinking.settings":
      return { ...state, thinkingSettings: data.value }
    case "participant.join":
      return {
        ...state,
        participants: add(state.participants, data.value.entity),
        absent: remove(state.absent, data.value.entity),
        away: remove(state.away, data.value.entity)
      }
    case "participant.leave":
      return { ...state, participants: remove(state.participants, data.value.entity) }
    case "presence.set":
      return {
        ...state,
        absent: data.value.present ? remove(state.absent, data.value.entity) : add(state.absent, data.value.entity)
      }
    case "away.set":
      return {
        ...state,
        away: data.value.away ? add(state.away, data.value.entity) : remove(state.away, data.value.entity)
      }
    case "cast.role": {
      const { [data.value.entity]: _was, ...roles } = state.roles
      return { ...state, roles: data.value.role === null ? roles : { ...roles, [data.value.entity]: data.value.role } }
    }
    case "context.per_speaker":
      return { ...state, contextPerSpeaker: data.value }
    case "played_by_me.set":
      return { ...state, playedByMe: data.value.entities.slice(-1) }
    case "card.swap": {
      const { entity, replaces } = data.value
      if (!state.participants.includes(replaces) || entity === replaces) return state
      const swap = (items: ReadonlyArray<string>) => [...new Set(items.map((id) => (id === replaces ? entity : id)))]
      const move = <V>(items: Readonly<Record<string, V>>) => {
        const { [replaces]: value, ...rest } = items
        return value === undefined ? rest : { ...rest, [entity]: value }
      }
      return {
        ...state,
        participants: swap(state.participants),
        absent: swap(state.absent),
        away: swap(state.away),
        roles: move(state.roles),
        playedByMe: swap(state.playedByMe),
        lorebookBindings: move(state.lorebookBindings),
        embeddedLorebooks: move(state.embeddedLorebooks),
        ...(state.storyAssets
          ? {
              storyAssets: state.storyAssets.map((a) =>
                a.characterIds ? { ...a, characterIds: swap(a.characterIds) } : a
              )
            }
          : {})
      }
    }
    case "card.binding":
      return {
        ...state,
        cardBindings: {
          ...state.cardBindings,
          [data.value.entity]: { ref: data.value.ref, revision: data.value.revision }
        }
      }
    case "note.activate":
      return { ...state, activeNotes: add(state.activeNotes, data.value.note) }
    case "note.deactivate":
      return { ...state, activeNotes: remove(state.activeNotes, data.value.note) }
    case "note.binding":
      return { ...state, noteRevisions: { ...state.noteRevisions, [data.value.note]: data.value.revision } }
    case "note.audience": {
      const { [data.value.note]: _, ...others } = state.noteAudiences ?? {}
      return {
        ...state,
        noteAudiences: data.value.agents === null ? others : { ...others, [data.value.note]: data.value.agents }
      }
    }
    case "preset.binding":
      return {
        ...state,
        presetBindings: { ...state.presetBindings, [at]: { ref: data.value.ref, revision: data.value.revision } }
      }
    case "preset_overlay.binding":
      return { ...state, presetOverlays: { ...state.presetOverlays, [data.value.overlay]: data.value.on } }
    case "model.binding":
      return { ...state, modelBindings: { ...state.modelBindings, [at]: data.value } }
    case "preset.unbind": {
      const { [at]: _gone, ...presetBindings } = state.presetBindings
      return { ...state, presetBindings }
    }
    case "model.unbind": {
      const { [at]: _gone, ...modelBindings } = state.modelBindings
      return { ...state, modelBindings }
    }
    case "workflow.binding":
      return {
        ...state,
        workflowBinding: {
          ref: data.value.ref,
          ...(data.value.revision === undefined ? {} : { revision: data.value.revision })
        }
      }
    case "workflow.unbind": {
      const { workflowBinding: _gone, ...rest } = state
      return rest
    }
    case "workflow.stage_trigger": {
      if (data.value.trigger === null) {
        const { [data.value.stageId]: _gone, ...kept } = state.stageTriggers ?? {}
        const { stageTriggers: _old, ...rest } = state
        return Object.keys(kept).length > 0 ? { ...rest, stageTriggers: kept } : rest
      }
      return {
        ...state,
        stageTriggers: { ...state.stageTriggers, [data.value.stageId]: data.value.trigger }
      }
    }
    case "slot.model.binding":
      return {
        ...state,
        slotModelBindings: { ...state.slotModelBindings, [data.value.scopeKey]: data.value.picks }
      }
    case "slot.model.unbind": {
      const { [data.value.scopeKey]: _gone, ...kept } = state.slotModelBindings ?? {}
      const { slotModelBindings: _old, ...rest } = state
      return Object.keys(kept).length > 0 ? { ...rest, slotModelBindings: kept } : rest
    }
    case "slot.preset.binding":
      return {
        ...state,
        slotPresetBindings: {
          ...state.slotPresetBindings,
          [data.value.scopeKey]: {
            ref: data.value.ref,
            ...(data.value.revision === undefined ? {} : { revision: data.value.revision })
          }
        }
      }
    case "slot.preset.unbind": {
      const { [data.value.scopeKey]: _gone, ...kept } = state.slotPresetBindings ?? {}
      const { slotPresetBindings: _old, ...rest } = state
      return Object.keys(kept).length > 0 ? { ...rest, slotPresetBindings: kept } : rest
    }
    case "slot.tool.binding":
      return {
        ...state,
        slotToolBindings: {
          ...state.slotToolBindings,
          [data.value.scopeKey]: data.value.items as ReadonlyArray<ToolSlotItem>
        }
      }
    case "slot.tool.unbind": {
      const { [data.value.scopeKey]: _gone, ...kept } = state.slotToolBindings ?? {}
      const { slotToolBindings: _old, ...rest } = state
      return Object.keys(kept).length > 0 ? { ...rest, slotToolBindings: kept } : rest
    }
    case "layout.cards":
      return { ...state, layoutCards: data.value }
    case "roles.projection":
      return { ...state, rolesProjection: data.value }
    case "merge.layout":
      return { ...state, mergeLayout: data.value }
    case "macro.unbind": {
      const { [data.value.name]: _gone, ...macroBindings } = state.macroBindings
      return { ...state, macroBindings }
    }
    case "macro.binding":
      return { ...state, macroBindings: { ...state.macroBindings, [data.value.name]: data.value.value } }
    case "agent.enabled":
      return { ...state, agentEnabled: data.value.on }
    case "reply.order":
      return { ...state, replyOrder: data.value }
    case "reply.single":
      return { ...state, replySingle: data.value.on }
    case "output.contract":
      return { ...state, outputContract: data.value }
    case "cards.rotation":
      return { ...state, cardsRotation: data.value.on }
    case "agent.tools":
      return { ...state, agentTools: data.value.tools }
    case "agent.send_presence": {
      const { sendPresence: _was, ...rest } = state
      return data.value.mode === "off" ? rest : { ...rest, sendPresence: data.value.mode }
    }
    case "agent.request_cap": {
      const { requestCap: _was, ...rest } = state
      return data.value.cap === null ? rest : { ...rest, requestCap: data.value.cap }
    }
    case "subagents.models": {
      const { subagentModels: _was, ...rest } = state
      return data.value.picks === null ? rest : { ...rest, subagentModels: data.value.picks }
    }
    case "refusal.retry": {
      const { refusalRetry: _was, ...rest } = state
      return data.value.config === null ? rest : { ...rest, refusalRetry: data.value.config as RefusalRetryKindConfig }
    }
    case "decision.points": {
      const { decisionsOff: _was, ...rest } = state
      return data.value.off.length === 0 ? rest : { ...rest, decisionsOff: [...new Set(data.value.off)] }
    }
    case "agent.permission": {
      const key = permissionKey(data.value)
      if (key === null) return state
      if (data.value.on !== null)
        return { ...state, agentPermissions: { ...state.agentPermissions, [key]: data.value.on } }
      const { [key]: _dropped, ...rest } = state.agentPermissions
      return { ...state, agentPermissions: rest }
    }
    case "agent.mcp": {
      const { [data.value.connection]: _was, ...kept } = state.agentMcp ?? {}
      const agentMcp = data.value.on === null ? kept : { ...kept, [data.value.connection]: data.value.on }
      const { agentMcp: _old, ...rest } = state
      return Object.keys(agentMcp).length ? { ...rest, agentMcp } : rest
    }
    case "agent.mcp_helper": {
      const { [data.value.connection]: _was, ...kept } = state.agentMcpHelper ?? {}
      const agentMcpHelper = data.value.on === null ? kept : { ...kept, [data.value.connection]: data.value.on }
      const { agentMcpHelper: _old, ...rest } = state
      return Object.keys(agentMcpHelper).length ? { ...rest, agentMcpHelper } : rest
    }
    case "agent.spoiler_safe": {
      const { spoilerSafe: _was, ...rest } = state
      return data.value.on === null ? rest : { ...rest, spoilerSafe: data.value.on }
    }
    case "agent.javascript": {
      const { javaScript: _was, ...rest } = state
      return data.value.mode === null ? rest : { ...rest, javaScript: data.value.mode }
    }
    case "agent.javascript_default": {
      const { javaScriptFollowsAccount: _was, ...rest } = state
      return data.value.on ? { ...rest, javaScriptFollowsAccount: true } : rest
    }
    case "agent.split_mode": {
      const { splitMode: _was, ...rest } = state
      return data.value.mode === null ? rest : { ...rest, splitMode: data.value.mode }
    }
    case "agent.prep_model": {
      const { prepModel: _was, ...rest } = state
      return data.value.pick === null ? rest : { ...rest, prepModel: data.value.pick }
    }
    case "agent.post_sync": {
      const { postSync: _was, ...rest } = state
      return data.value.on === null ? rest : { ...rest, postSync: data.value.on }
    }
    case "agent.post_sync_model": {
      const { postSyncModel: _was, ...rest } = state
      return data.value.pick === null ? rest : { ...rest, postSyncModel: data.value.pick }
    }
    case "agent.image_model": {
      const { imageModel: _was, ...rest } = state
      return data.value.pick === null ? rest : { ...rest, imageModel: data.value.pick }
    }
    case "agent.sidecar_model": {
      const { sidecarModel: _was, ...rest } = state
      return data.value.pick === null ? rest : { ...rest, sidecarModel: data.value.pick }
    }
    case "agent.sidecar_timing": {
      const { sidecarTiming: _was, ...rest } = state
      return data.value.timing === null ? rest : { ...rest, sidecarTiming: data.value.timing }
    }
    case "agent.sidecar_tools": {
      const { sidecarTools: _was, ...rest } = state
      return data.value.tools === null ? rest : { ...rest, sidecarTools: data.value.tools }
    }
    case "agent.mcp_sidecar": {
      const { [data.value.connection]: _was, ...kept } = state.agentMcpSidecar ?? {}
      const agentMcpSidecar = data.value.on === null ? kept : { ...kept, [data.value.connection]: data.value.on }
      const { agentMcpSidecar: _old, ...rest } = state
      return Object.keys(agentMcpSidecar).length ? { ...rest, agentMcpSidecar } : rest
    }
    case "agent.working_pin": {
      const existing = state.workingPins ?? []
      const idx = existing.findIndex((p) => p.id === data.value.id)
      const next =
        idx >= 0
          ? existing.map((p, i) => (i === idx ? data.value : p))
          : [...existing, data.value].slice(-MAX_WORKING_PINS)
      return { ...state, workingPins: next }
    }
    case "agent.working_unpin": {
      const { workingPins: existing, ...rest } = state
      if (!existing?.length || data.value.all) return rest
      const next = data.value.id ? existing.filter((p) => p.id !== data.value.id) : existing
      return next.length > 0 ? { ...rest, workingPins: next } : rest
    }
    case "agent.working_budget": {
      const { workingBudget: _was, ...rest } = state
      return data.value.tokens === null ? rest : { ...rest, workingBudget: data.value.tokens }
    }
    case "story.reference_folder": {
      const { storyReferenceFolder: _was, ...rest } = state
      return data.value.path === null
        ? rest
        : { ...rest, storyReferenceFolder: { path: data.value.path, inode: data.value.inode } }
    }
    case "rollout.continuity":
      return { ...state, rolloutContinuity: data.value }
    case "lorebook.binding":
      return { ...state, lorebookBindings: { ...state.lorebookBindings, [data.value.entity]: data.value.ref } }
    case "lorebook.attach":
      return listLorebook(state, data.value.ref, true)
    case "lorebook.detach":
      return state.listedLorebooks.some((book) => book.ref === data.value.ref)
        ? listLorebook(state, data.value.ref, false)
        : state
    case "lorebook.remove":
      return withListed(
        state,
        state.listedLorebooks.filter((book) => book.ref !== data.value.ref)
      )
    case "lorebook.embedded":
      return { ...state, embeddedLorebooks: { ...state.embeddedLorebooks, [data.value.entity]: data.value.on } }
    case "lorebook.below_history":
      return { ...state, loreBelowHistory: data.value.on }
    case "context.html_depth":
      return { ...state, htmlDepth: data.value }
    case "chat.background":
      return { ...state, background: data.value }
    case "chat.asset": {
      const existing = state.storyAssets ?? []
      const idx = existing.findIndex((a) => a.id === data.value.id)
      const next =
        idx >= 0
          ? existing.map((a, i) => (i === idx ? data.value : a))
          : [...existing, data.value].slice(-MAX_STORY_ASSETS)
      return { ...state, storyAssets: next }
    }
    case "chat.asset_remove": {
      const { storyAssets: existing, ...rest } = state
      if (!existing?.length) return rest
      const next = existing.filter((a) => a.id !== data.value.id)
      return next.length > 0 ? { ...rest, storyAssets: next } : rest
    }
    case "var.set":
      return { ...state, vars: { ...state.vars, [data.value.name]: data.value.value } }
    case "function.bind": {
      const { name, function: id, revision } = data.value
      return { ...state, functions: { ...state.functions, [name]: { function: id, revision, status: "active" } } }
    }
    case "function.remove":
    case "function.archive": {
      const { name } = data.value
      const held = state.functions
      if (held === undefined || !Object.hasOwn(held, name)) return state
      const status = data.key === "function.remove" ? "removed" : data.value.archived ? "archived" : "active"
      return { ...state, functions: { ...held, [name]: { ...held[name]!, status } } }
    }
    case "function.attach": {
      const { alias, agent } = data.value
      const held = state.functionAttachments ?? []
      const at = held.findIndex((one) => one.alias === alias && one.agent === agent)
      return {
        ...state,
        functionAttachments: at < 0 ? [...held, data.value] : held.map((one, i) => (i === at ? data.value : one))
      }
    }
    case "function.detach": {
      const { functionAttachments, ...rest } = state
      const kept = functionAttachments?.filter(
        (one) => one.alias !== data.value.alias || one.agent !== data.value.agent
      )
      return kept?.length ? { ...rest, functionAttachments: kept } : rest
    }
    case "board.put": {
      const { board: id, name, doc } = data.value
      const { active, list } = state.boards ?? { active: null, list: [] }
      const next = { id, name, doc }
      return {
        ...state,
        boards: {
          active,
          list: list.some((one) => one.id === id) ? list.map((one) => (one.id === id ? next : one)) : [...list, next]
        }
      }
    }
    case "board.remove": {
      const { boards, ...rest } = state
      const list = boards?.list.filter((one) => one.id !== data.value.board) ?? []
      if (boards === undefined || list.length === 0) return rest
      return { ...rest, boards: { active: boards.active === data.value.board ? null : boards.active, list } }
    }
    case "board.active": {
      const { boards } = state
      if (boards === undefined) return state
      const active = boards.list.some((one) => one.id === data.value.board) ? data.value.board : null
      return { ...state, boards: { ...boards, active } }
    }
    case "workshop.attached":
      return { ...state, workshopAttached: data.value.chat }
    case "workshop.paired":
      return { ...state, workshopPaired: data.value.fork }
    // A record of where the story stood, read by the fork hook's cut: no state of its own.
    case "workshop.story_at":
      return state
    case "workshop.folder":
      return { ...state, workshopFolder: data.value }
    case "workshop.task":
    case "workshop.task_edit":
    case "workshop.task_remove":
      return { ...state, workshopTasks: applyTaskEvent(state.workshopTasks ?? [], data) }
  }
}

// The base registrations live for this module's lifetime. Their installation uses exactly
// the public API, including declaration validation; scoped overrides restore these entries.
const BRANCH_KEYS: ReadonlySet<StateEventData["key"]> = new Set([
  "card.swap",
  "workshop.paired",
  "agent.javascript",
  "agent.javascript_default"
])
const builtinScope = Effect.runSync(Scope.make())
for (const member of StateEventData.members) {
  const id = member.fields.key.literal
  Effect.runSync(
    Scope.provide(
      registerStateKey({
        id,
        value: member.fields.value,
        ids: stateKeyIds[id] as StateKeyDeclaration,
        scope: BRANCH_KEYS.has(id) ? "branch" : "positional",
        apply: (state, value, scope) => applyCore(state, { data: { key: id, value } as StateEventData, scope })
      }),
      builtinScope
    )
  )
}

const apply = (state: ChatState, { data, scope }: FoldableEvent): ChatState => {
  const key = stateKeys.get(data.key)
  // Removed entries and older values that no longer fit an overridden schema stay stored.
  if (key === undefined || !key.accepts(data.value)) return state
  if (key.apply) return key.apply(state, data.value, scope)
  const next = key.reduce ? key.reduce(state.plugin?.[data.key], data.value, scope) : data.value
  return { ...state, plugin: { ...state.plugin, [data.key]: next } }
}

/**
 * The notes the events turned on or off, as they last left each (DESIGN §4.1). With notes
 * supplied, a moved group follows its last explicit switch, including later members. A note
 * without a switch keeps its default: a card’s `on_by_default`, otherwise off.
 */
export const noteSwitches = (
  events: Iterable<FoldableEvent>,
  notes: Iterable<{
    readonly entity: string
    readonly doc: Readonly<Record<string, unknown>>
  }> = []
) => {
  const groups = new Map<string, string[]>()
  const groupOf = new Map<string, string>()
  for (const { entity, doc } of notes) {
    const owner = doc.owner as { readonly card?: unknown } | null | undefined
    if (typeof owner?.card !== "string" || typeof doc.move_group !== "string") continue
    const key = JSON.stringify([owner.card, doc.move_group])
    const members = groups.get(key) ?? []
    members.push(entity)
    groups.set(key, members)
    groupOf.set(entity, key)
  }
  const last = new Map<string, boolean>()
  const grouped = new Map<string, boolean>()
  for (const { data } of events) {
    if (data.key !== "note.activate" && data.key !== "note.deactivate") continue
    const group = groupOf.get(data.value.note)
    if (group === undefined) last.set(data.value.note, data.key === "note.activate")
    else grouped.set(group, data.key === "note.activate")
  }
  // A switch belongs to the card-scoped group, including passages moved later. Project
  // once after folding, so repeated group events remain linear in events plus members.
  for (const [key, on] of grouped) for (const entity of groups.get(key)!) last.set(entity, on)
  return last
}

/** Folds events, given in path order (position, then seq), into the state after them. */
export const foldState = (events: Iterable<FoldableEvent>, initial: ChatState = emptyChatState): ChatState => {
  let state = initial.playedByMe.length > 1 ? { ...initial, playedByMe: initial.playedByMe.slice(-1) } : initial
  for (const e of events) state = apply(state, e)
  return state
}

/** These keys belong to the fork, independently of the message position being read. */
export const branchOwned: { readonly has: (key: string) => boolean } = {
  has: (key) => stateKeys.get(key)?.scope === "branch"
}

/** The card writing a new turn after the fork's swaps; existing messages keep their author. */
export const swappedCard = (events: Iterable<FoldableEvent>, entity: string | null): string | null => {
  let state = emptyChatState
  let current = entity
  for (const event of events) {
    const { data } = event
    if (data.key === "card.swap" && state.participants.includes(data.value.replaces) && current === data.value.replaces)
      current = data.value.entity
    state = apply(state, event)
  }
  return current
}
