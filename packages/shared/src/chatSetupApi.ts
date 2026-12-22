import type { BoardIndicator } from "./board.ts"
import { SceneBackground } from "./chatBackgrounds.ts"
import { Draft } from "./drafts.ts"
import { ChatBrowse, ChatFilterCounts } from "./chatBrowse.ts"
// Starting chats from cards, who's in them, their settings, and the send queue (DESIGN
// §2.1, §2.2, §3.5; DATA-MODEL §5.3), merged into AppApi. Every id is the caller's own;
// anything else is NotFound.
import { Schema } from "effect"
import { AvatarCrop } from "./media.ts"
import { JavaScriptMode } from "./javaScriptMode.ts"
import { HtmlDepth, MAX_REQUEST_CAP, MAX_WORKING_BUDGET, MIN_WORKING_BUDGET, WorkingPin } from "./state.ts"
import { RefusalRetryKindConfig } from "./refusalRetry.ts"
import { REPLACEABLE_CARD_FIELDS, ReplaceTarget } from "./docs/note.ts"
import { PresetAgentDefaults } from "./docs/preset.ts"
import { StageTrigger, WorkflowSlug } from "./docs/workflow.ts"
import { Rpc, RpcGroup } from "effect/rpc"
import {
  CastCard,
  Chat,
  ChatId,
  EntityId,
  ForkId,
  ForkSplit,
  PathEntry,
  QueuedMessage,
  SlotId,
  ThreadPlace
} from "./chat.ts"
import { ChatNameInput, GenerationUnavailable } from "./chatApi.ts"
import { NotFound, ServerError, StaleWrite } from "./errors.ts"
import { EditRefused, InvalidDocument } from "./editorApi.ts"
import { Doc, LibraryRef, RefId, RevisionId } from "./library.ts"
import { ConnectionId, ModelId } from "./providers.ts"
import { McpConnectionId } from "./mcp.ts"
import { NoteAudience } from "./noteAudience.ts"
import { TaskEdit, TaskEntry, TaskEntryId, TaskEntryKind, TaskEntryText } from "./workshopTasks.ts"
import { RegexScript } from "./docs/regexScript.ts"
import { GlobalRegex, GlobalScripts } from "./regexScripts.ts"
import { ModelSlotBindingValue, PresetSlotBindingValue, ToolSlotBindingValue } from "./workflowResolution.ts"

/** A card's greetings and the fields its macros read, for a chat that isn't made yet. */
export class CardForChat extends Schema.Class<CardForChat>("CardForChat")({
  card: CastCard,
  /** `first_mes`, then the alternate greetings; empty ones left out. */
  greetings: Schema.Array(Schema.String),
  /** CCv3 group-only greetings, offered only with two or more character cards. */
  groupGreetings: Schema.Array(Schema.String),
  description: Schema.String,
  personality: Schema.String,
  scenario: Schema.String,
  /** Its regex scripts when the user allowed them (`regex_approved`); absent otherwise or without any. */
  regex: Schema.optionalKey(Schema.Array(RegexScript)),
  /** The library entry it was read from, where its approvals change. */
  refId: Schema.optionalKey(RefId),
  /** Its panels run scripts (`html_scripts_approved`) and may use the internet; absent: off. */
  htmlScripts: Schema.optionalKey(Schema.Boolean),
  htmlNetwork: Schema.optionalKey(Schema.Boolean)
}) {}

/**
 * A character on the home grid (DESIGN §2.1): what lists show of it, and how it's been used.
 * Personas aren't characters here; cards in the bin aren't listed.
 */
export class CardUsage extends Schema.Class<CardUsage>("CardUsage")({
  entityId: EntityId,
  /** Its single upstream ref: the editor's `/library/$refId`. */
  refId: RefId,
  /** That ref's head, the definition the card page shows. */
  headRevisionId: RevisionId,
  /** Display name and version from the listed revision’s standard card fields. */
  label: Schema.String,
  subtitle: Schema.String,
  /** Standard display name. */
  name: Schema.String,
  modelName: Schema.optionalKey(Schema.String),
  /** Its avatar, served at `/library/media?id=`; null without one. */
  avatarMediaId: Schema.NullOr(Schema.String),
  /** The avatar's chosen cutout (ARCHITECTURE.md §14.5c); absent: the default. */
  avatarCrop: Schema.optionalKey(AvatarCrop),
  /** Chats it has joined, group chats included; chats in the bin don't count. */
  chats: Schema.Int,
  /**
   * In the shell read (`ShellCard.card`, what the home grid and the library show): the last
   * message the card itself spoke, including human-written persona turns and their retained
   * alternatives. A selected imported persona without its own turn uses the chat's activity.
   * `ListCardUsage` (the legacy character-only read) gives the
   * last message in any of its chats instead. (A card's Recent is
   * `ShellCard.recentAt`.)
   */
  lastMessageAt: Schema.NullOr(Schema.Number),
  /** The one of them with the latest message (else the newest): what Continue opens. */
  latestChatId: Schema.NullOr(ChatId)
}) {}

/**
 * A group on the home grid (DESIGN §2.1; ST's group tiles). There's no group entity: a group
 * is the chats with the same readable name (`chatName`: an ST group's name, or the cast's
 * names for a chat made here) and the same characters the user doesn't play, two or more.
 * Chats in the bin aren't counted.
 */
export class ChatGroup extends Schema.Class<ChatGroup>("ChatGroup")({
  name: Schema.String,
  /** The characters in it (not the ones the user plays), in the latest chat's join order. */
  members: Schema.Array(
    Schema.Struct({
      entityId: EntityId,
      /** Display name from the selected card revision. */
      name: Schema.String,
      label: Schema.String,
      subtitle: Schema.optionalKey(Schema.String),
      avatarMediaId: Schema.NullOr(Schema.String),
      avatarCrop: Schema.optionalKey(AvatarCrop)
    })
  ),
  chats: Schema.Int,
  /** The last message in any of its chats. */
  lastMessageAt: Schema.NullOr(Schema.Number),
  /** The one with the latest message (else the newest): what a click continues, and the group's id in links. */
  latestChatId: ChatId
}) {}

/** Where a card's tile opens: the line it last spoke, else its latest chat's end. */
const ShellOpen = Schema.Struct({
  chatId: ChatId,
  forkId: Schema.String,
  leaf: Schema.NullOr(SlotId),
  slot: Schema.NullOr(SlotId)
})

/** The independent shell's cards and individual fork rows. */
export class ShellCard extends Schema.Class<ShellCard>("ShellCard")({
  /** The shell uses character_version as the subtitle, independent of a legacy ref subtitle. */
  card: CardUsage,
  /**
   * Its Created: CCv3 author creation time when available on a full import, else ST arrival
   * as the earliest evidence of its making. A manual upload or a new card uses now.
   */
  createdAt: Schema.Number,
  /** Its Added: inherited ST arrival for full-folder imports, otherwise when added here. */
  addedAt: Schema.Number,
  /** The user's favourite (`cards.favourites`; an import's ST `fav` until the user sets it here). */
  favourite: Schema.Boolean,
  archivedAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  /** In the persona folder (DESIGN §2.2): card lists offer it under Personas, and mark it where they mix it in. */
  persona: Schema.Boolean,
  /** Null: the card is in no chat yet, and its tile starts one. */
  open: Schema.NullOr(ShellOpen),
  /**
   * Its fork family, when it is a fork or has one: the family's first card (`CardFamily.rootEntityId`),
   * the same for every member, binned ones between them included. Absent for a card on its own.
   */
  family: Schema.optionalKey(EntityId),
  /**
   * Its Recent: the latest activity in any chat it joined (a fork's `recentAt`), imported dates
   * included, as ST's date_last_chat; null while it has none. (`card.lastMessageAt` is its own last turn.)
   */
  recentAt: Schema.NullOr(Schema.Number)
}) {}
export class ShellFork extends Schema.Class<ShellFork>("ShellFork")({
  forkId: Schema.String,
  /** Physical chat for navigation; chat.id is the derived sidebar group. */
  sourceChatId: Schema.optionalKey(ChatId),
  preview: Schema.String,
  messages: Schema.Int,
  /** Only what the rows show; the chat's own record is read when it opens. */
  chat: Schema.Struct({
    id: ChatId,
    kind: Schema.String,
    title: Schema.String,
    createdAt: Schema.optionalKey(Schema.Number),
    /** The chat's own picture (SetChatPicture), a media id; absent: its characters' faces. */
    picture: Schema.optionalKey(Schema.String)
  }),
  leaf: Schema.NullOr(SlotId),
  /** The fork's name, else its chat's. */
  name: Schema.String,
  /** Its chat's readable name: what a row standing for the chat shows. */
  chatName: Schema.String,
  current: Schema.Boolean,
  named: Schema.Boolean,
  pinned: Schema.Boolean,
  /** The chat's global pin, independent of this branch's pin. */
  chatPinned: Schema.Boolean,
  /** The chat's first fork: made from no other. */
  original: Schema.Boolean,
  /** Where it parts from the fork it was made from (`ForkSplit`); null for the original. */
  split: Schema.NullOr(ForkSplit),
  createdAt: Schema.Number,
  /** Chat/group arrival in ST for a full import; otherwise the chat's creation time. */
  addedAt: Schema.optionalKey(Schema.Number),
  /** Its last shown message's time; null without one. */
  endAt: Schema.NullOr(Schema.Number),
  /** Its last shown message (else its chat's start), or its making when it was branched from another. */
  recentAt: Schema.Number,
  /** Its chat's Recent: the latest `recentAt` of the chat's live forks. */
  chatRecentAt: Schema.Number,
  /** How many live forks (branches) its chat has, not counting the forks of parallel threads started from a branch. */
  branches: Schema.Int,
  /** The thread sets it's in that are shown (spec/THREADS.md §4.3), innermost first; absent when none. */
  threads: Schema.optionalKey(Schema.Array(ThreadPlace)),
  /**
   * The thread of its innermost shown set, in every section: its name (null:
   * unnamed) and its characters at the message the threads start from, what an unnamed one is
   * called by.
   */
  thread: Schema.optionalKey(Schema.Struct({ name: Schema.NullOr(Schema.String), cast: Schema.Array(EntityId) })),
  /** Present characters the model writes, by id; `ShellLibrary.people` describes each once. */
  cast: Schema.Array(EntityId),
  /** Characters with participation after the split, absent from its inherited cast. */
  added: Schema.Array(EntityId),
  joined: Schema.Array(EntityId),
  departed: Schema.Array(EntityId),
  activity: Schema.Array(
    Schema.Struct({
      entityId: EntityId,
      at: Schema.Number,
      slot: SlotId,
      category: Schema.Literals(["just", "with", "was"])
    })
  ),
  /**
   * Its walk isn't done yet (a cold library's first pass): only what the fork's own row says is
   * known (its name, pin, chat, when it was made, and `endAt` from its tip, which orders it).
   * Its preview, length, cast, split and threads are empty until it is.
   */
  pending: Schema.optionalKey(Schema.Literal(true))
}) {}
export class ShellLibrary extends Schema.Class<ShellLibrary>("ShellLibrary")({
  cards: Schema.Array(ShellCard),
  forks: Schema.Array(ShellFork),
  /** Every card some fork's cast names, once, rather than repeated in each of 5,000 rows. */
  people: Schema.Array(CastCard),
  pinsCollapsed: Schema.Boolean
}) {}

/** The shell's cards without their forks: what home, the grids and Start a chat read (GetShellCards). */
export class ShellCards extends Schema.Class<ShellCards>("ShellCards")({
  cards: Schema.Array(ShellCard),
  /** Persona usage for library and card details; kept apart from the character grids. */
  personas: Schema.Array(ShellCard),
  archived: Schema.Array(ShellCard),
  pinsCollapsed: Schema.Boolean
}) {}

/**
 * The lists of fork rows a screen shows (GetShellForks): each a part of the forks in the view's
 * scope (a card's chats, one chat's forks, or every chat), matching its search.
 * - `pinned`: globally pinned chats, once each on their current fork, by `sort`;
 * - `chats`: each chat once, by its current fork, the most recent chat first (All chats);
 * - `just`, `with`, `was`: the scope card's chats, once each, by how it is in them, its latest turn first;
 * - `current`: a chat's current fork;
 * - `threads`: the forks in a shown set of parallel threads (spec/THREADS.md §13.6), by their
 *   last message, newest first;
 * - `pinnedBranches`, `peers`, `other`: pinned branches, unpinned named branches, the rest,
 *   each by its last message, newest first, leaving out the forks `threads` lists;
 * - `groups`: chats of two or more characters, once each, by `sort`;
 * - `card`: each chat the scope card joined, once, its latest turn first, then newest;
 * - `all`: every fork in scope, newest first.
 * A chat listed once is its current fork's row when that one is in the list, else its first
 * there; `branches` says how many it has. Recent sorts chats by `chatRecentAt`.
 */
export const ShellSection = Schema.Literals([
  "pinned",
  "chats",
  "just",
  "with",
  "was",
  "current",
  "threads",
  "pinnedBranches",
  "peers",
  "other",
  "groups",
  "card",
  "all"
])
export type ShellSection = typeof ShellSection.Type
export const SHELL_SECTION_LIMIT = 5000
const ShellForkSort = Schema.Literals(["recent", "created", "added", "name"])
export const SHELL_CHAT_IDS_LIMIT = 500
export const ShellForksView = Schema.Struct({
  entity: Schema.NullOr(EntityId),
  chat: Schema.NullOr(ChatId),
  /** Only these chats (a list's rows), when given. */
  chats: Schema.optionalKey(Schema.Array(ChatId).check(Schema.isMaxLength(SHELL_CHAT_IDS_LIMIT))),
  /**
   * Matched against each fork's name and its cast's names, ignoring case; within one `chat`,
   * every word against the branch's own name and its last message (`branchMatches`).
   */
  search: Schema.String,
  sort: ShellForkSort,
  /** Chats tab choices; other surfaces retain their existing ordering. */
  browse: Schema.optionalKey(ChatBrowse),
  /** The sort the other way round from its own: oldest first, or Z to A. */
  reversed: Schema.optionalKey(Schema.Boolean),
  sections: Schema.Array(
    Schema.Struct({
      id: ShellSection,
      limit: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: SHELL_SECTION_LIMIT })),
      offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      /** Include this chat's row in the section, if it matches the scope and filters. */
      through: Schema.optionalKey(ChatId)
    })
  ).check(Schema.isMaxLength(12))
})
export type ShellForksView = typeof ShellForksView.Type
export class ShellForks extends Schema.Class<ShellForks>("ShellForks")({
  /** Counts in scope, before the name search and selected filter. */
  filterCounts: ChatFilterCounts,
  /** In the view's order: each section's requested rows, and its total before pagination. */
  sections: Schema.Array(Schema.Struct({ id: ShellSection, rows: Schema.Array(ShellFork), total: Schema.Int })),
  /** Every card the rows' casts name, once. */
  people: Schema.Array(CastCard),
  /**
   * While some forks in the view's scope are `pending`: how many of its forks are walked. The
   * sections' rows, totals and order are those of every fork in scope, pending ones included,
   * but a search matches pending forks by name only.
   */
  loading: Schema.optionalKey(Schema.Struct({ ready: Schema.Int, total: Schema.Int }))
}) {}

/** Initial snapshots and subsequent changed rows; order also carries removals and page boundaries. */
export const ShellCardsUpdate = Schema.Struct({
  ...ShellCards.fields,
  order: Schema.Struct({
    cards: Schema.Array(EntityId),
    personas: Schema.Array(EntityId),
    archived: Schema.Array(EntityId)
  })
})
export type ShellCardsUpdate = typeof ShellCardsUpdate.Type
export const ShellForksUpdate = Schema.Struct({
  ...ShellForks.fields,
  sections: Schema.Array(
    Schema.Struct({
      id: ShellSection,
      rows: Schema.Array(ShellFork),
      order: Schema.Array(Schema.String),
      total: Schema.Int
    })
  )
})
export type ShellForksUpdate = typeof ShellForksUpdate.Type

/** An open id, resolved against the server's role-projection registry when a context is assembled. */
const RolesProjection = Schema.String

export const RoleProjectionOption = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.optionalKey(Schema.String)
})

/** An active note shown in the composer-docked player HUD (`NoteDoc.hud`, spec/AGENTIC-RP.md §3). */
export class HudNote extends Schema.Class<HudNote>("HudNote")({
  entityId: EntityId,
  refId: RefId,
  revisionId: RevisionId,
  /** Character this HUD note belongs to (card-owned or single-character scoped); absent: chat-wide. */
  card: Schema.optionalKey(EntityId),
  title: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  content: Schema.String
}) {}

/**
 * Who is in a chat, and its settings, at one position: the fold of its state events
 * (DATA-MODEL §5.2), with every card named there.
 */
export class Cast extends Schema.Class<Cast>("Cast")({
  background: Schema.optionalKey(SceneBackground),
  /** The position: state after this slot (null: before the first message). */
  slotId: Schema.NullOr(SlotId),
  /** In join order. */
  participants: Schema.Array(EntityId),
  /** Participants marked absent (DESIGN §3.5). */
  absent: Schema.Array(EntityId),
  /** Away from the scene (`away.set`, spec/CHARACTER-CONTEXT.md §5), narrators left out: not picked to reply; absent: none. */
  away: Schema.optionalKey(Schema.Array(EntityId)),
  /** Cast members' roles (`cast.role`, §6): a narrator sees everything and is never away; absent: none. */
  roles: Schema.optionalKey(Schema.Record(Schema.String, Schema.Literal("narrator"))),
  /** The "played by me" set: the composer's default speaker and `{{user}}` (DESIGN §2.2). */
  playedByMe: Schema.Array(EntityId),
  /** The chat-wide model and preset; the context assembler reads these. */
  model: Schema.NullOr(Schema.Struct({ connection: ConnectionId, model: ModelId })),
  /** The chat's own summary model (a "summarizer"-scoped `model.binding`); absent: the account's, else the chat's model. */
  summaryModel: Schema.optionalKey(Schema.Struct({ connection: ConnectionId, model: ModelId })),
  /** The subagent models this chat keeps (`subagents.models`, locked); absent: the account's picks. */
  subagentModels: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The refusal-retry config locked for this chat (`refusal.retry`); absent: follows model override / kind default. */
  refusalRetry: Schema.optionalKey(RefusalRetryKindConfig),
  preset: Schema.NullOr(RefId),
  presetLocked: Schema.optional(Schema.Boolean),
  /** Per-chat Story Workflow (`workflow.binding`); absent is `builtin:plain`. */
  workflowBinding: Schema.optionalKey(
    Schema.Struct({
      ref: Schema.String,
      revision: Schema.optionalKey(RevisionId)
    })
  ),
  /** Per-chat trigger overrides for background workflow stages (`workflow.stage_trigger`), keyed by `stageId`. */
  stageTriggers: Schema.optionalKey(Schema.Record(Schema.String, StageTrigger)),
  /** Branch-locked workflow Model slot bindings (`slot.model.binding`), keyed by `scopeKey`. */
  slotModelBindings: Schema.optionalKey(Schema.Record(Schema.String, ModelSlotBindingValue)),
  /** Branch-locked workflow Preset slot bindings (`slot.preset.binding`), keyed by `scopeKey`. */
  slotPresetBindings: Schema.optionalKey(Schema.Record(Schema.String, PresetSlotBindingValue)),
  /** Branch-locked workflow Tool slot bindings (`slot.tool.binding`), keyed by `scopeKey`. */
  slotToolBindings: Schema.optionalKey(Schema.Record(Schema.String, ToolSlotBindingValue)),
  lorebooks: Schema.Array(RefId),
  /** Cards whose own lorebook this chat has turned off. */
  cardLorebooksOff: Schema.Array(EntityId),
  /** A card's own book is replaced by this world file while the file is read (ST's link between a card and its world). */
  cardLorebookBindings: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
  /** Every lorebook attached to the chat and not removed, on or off, in the order first attached. */
  listedLorebooks: Schema.Array(Schema.Struct({ ref: RefId, on: Schema.Boolean })),
  /** Lorebook entries only below the history (DESIGN §1.3); on unless the chat turned it off. */
  loreBelowHistory: Schema.Boolean,
  /** Explicit prompt-name pins; an empty string is a pin too. */
  macroBindings: Schema.Record(Schema.String, Schema.String),
  /** Stable preset/chat names, independent of the current speaker. */
  macroNames: Schema.Struct({ user: Schema.String, char: Schema.String }),
  rolesProjection: Schema.NullOr(RolesProjection),
  roleProjections: Schema.Array(RoleProjectionOption),
  /** How merged chats are laid out in the context (`merge.layout`, an open id); absent: the default, parallel span. */
  mergeLayout: Schema.optionalKey(Schema.String),
  /** The merge layouts installed, as the chat's settings offer them (spec/CHAT-MERGE.md §4). */
  mergeLayouts: Schema.optionalKey(Schema.Array(RoleProjectionOption)),
  /** How each reply's history is chosen (`context.per_speaker`, an open id); absent: one shared context. */
  contextPerSpeaker: Schema.optionalKey(Schema.String),
  /** The context views installed, as the chat's Context setting offers them (spec/CHARACTER-CONTEXT.md §9.2 CU1). */
  contextViews: Schema.optionalKey(Schema.Array(RoleProjectionOption)),
  /** Who replies when nobody is picked (`reply.order`, a reply policy's id); absent is the default, natural order. */
  replyOrder: Schema.optionalKey(Schema.String),
  /** True: one reply per user action instead of the reply order's round (`reply.single`); absent is off, as in ST. */
  replySingle: Schema.optionalKey(Schema.Boolean),
  /** Tools and agent instructions (`agent.enabled`); absent is off. */
  agentEnabled: Schema.optionalKey(Schema.Boolean),
  /** True: card-swap, only the speaker's card where the preset puts cards (`cards.rotation`); absent is off. */
  cardsRotation: Schema.optionalKey(Schema.Boolean),
  /** HTML in older messages sent to the model (`context.html_depth`); absent: as written. */
  htmlDepth: Schema.optionalKey(HtmlDepth),
  /**
   * A workshop's working folder on this branch as stored (`workshop.folder`,
   * spec/FILES-AND-ENVIRONMENT.md §2.1); absent: the top of Files.
   */
  workshopFolder: Schema.optionalKey(
    Schema.Struct({
      path: Schema.String,
      inode: Schema.NullOr(Schema.Number),
      /** A folder on the server outside Files (§3.7). */
      host: Schema.optionalKey(Schema.Literal(true))
    })
  ),
  /** A workshop's task list and working notes on this branch (`workshop.task*`); absent: never used. */
  workshopTasks: Schema.optionalKey(Schema.Array(TaskEntry)),
  /** The tools agent replies offer (`agent.tools`); absent: the default list. */
  agentTools: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Whether a reply's send tool says who is present (`agent.send_presence`); absent: it doesn't. */
  sendPresence: Schema.optionalKey(Schema.Literals(["optional", "required"])),
  /** The most model requests an agent reply makes (`agent.request_cap`); absent: the default, 12. */
  requestCap: Schema.optionalKey(Schema.Number),
  /**
   * How an agent reply is given (`output.contract`, spec/REPLY-CONTRACT.md §3.1): absent, the send
   * tool (`send_message`). `several` is a workshop's.
   */
  outputContract: Schema.optionalKey(Schema.Literals(["final_text", "send_message", "both", "several"])),
  /** The decision points this chat turns off (`decision.points`), by id; absent: none. */
  decisionsOff: Schema.optionalKey(Schema.Array(Schema.String)),
  /** MCP servers this branch turns on or off (`agent.mcp`), by connection id; absent: none chosen. */
  agentMcp: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  /** MCP servers opted in for `ask_helper` on this branch (`agent.mcp_helper`); absent: none. */
  agentMcpHelper: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  /** Spoiler-safe steps (DM mode, `agent.spoiler_safe`); absent: off. */
  spoilerSafe: Schema.optionalKey(Schema.Boolean),
  /** A Workshop branch's own JavaScript mode (`agent.javascript`); absent: inherits. */
  javaScript: Schema.optionalKey(JavaScriptMode),
  /** Tool runs follow the account's JavaScript default (`agent.javascript_default`); absent: off, a chat made before the feature. */
  javaScriptFollowsAccount: Schema.optionalKey(Schema.Literal(true)),
  /** Per-branch turn workflow mode lock (`agent.split_mode`); absent: follows preset → account default. */
  splitMode: Schema.optionalKey(Schema.Literals(["single", "agent_writer", "research_writer", "research_agent"])),
  /** Per-branch Prep / tools model lock (`agent.prep_model`); absent: follows preset → account default. */
  prepModel: Schema.optionalKey(Schema.String),
  /** Legacy per-branch post-reply note sync lock (`agent.post_sync`); absent: follows preset → account default. */
  postSync: Schema.optionalKey(Schema.Boolean),
  /** Per-branch Post-reply sync model lock (`agent.post_sync_model`); absent: follows preset → account default. */
  postSyncModel: Schema.optionalKey(Schema.String),
  /** Per-branch default image generation model (`agent.image_model`); absent: follows preset → account default. */
  imageModel: Schema.optionalKey(Schema.String),
  /** Per-branch Sidecar model lock (`agent.sidecar_model`); absent: follows preset → account default. */
  sidecarModel: Schema.optionalKey(Schema.String),
  /** Per-branch Sidecar timing lock (`agent.sidecar_timing`); absent: follows preset → account default. */
  sidecarTiming: Schema.optionalKey(Schema.Literals(["during_write", "after_write"])),
  /** Per-branch Sidecar tool list override (`agent.sidecar_tools`); absent: default media/asset tools. */
  sidecarTools: Schema.optionalKey(Schema.Array(Schema.String)),
  /** MCP servers opted in for the Sidecar phase on this branch (`agent.mcp_sidecar`); absent: none. */
  agentMcpSidecar: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  /** Active pinned working references (`agent.working_pin`); absent: none. */
  workingPins: Schema.optionalKey(Schema.Array(WorkingPin)),
  /** Working context token budget (`agent.working_budget`); absent: default. */
  workingBudget: Schema.optionalKey(Schema.Number),
  /** Read-only reference folder in `/files` attached to a story chat (`story.reference_folder`); absent: none. */
  storyReferenceFolder: Schema.optionalKey(Schema.Struct({ path: Schema.String, inode: Schema.NullOr(Schema.Number) })),
  /** Active non-hidden HUD notes for the composer-docked HUD (`NoteDoc.hud`); absent: none. */
  hudNotes: Schema.optionalKey(Schema.Array(HudNote)),
  /** Optional story agent/tools defaults from the active prompt preset (`PresetDoc.agent_defaults`); absent: none. */
  presetAgentDefaults: Schema.optionalKey(PresetAgentDefaults),
  /** Active and departed cards, including former personas, to retain historical names and portraits. */
  cards: Schema.Array(CastCard),
  /**
   * Cards that wrote a message or swipe on this branch's path and are no longer in the cast
   * (neither a participant nor played), most recent first; their cards are in `cards`. Only
   * GetCast at the display end reads it; absent: none.
   */
  pastMembers: Schema.optionalKey(Schema.Array(EntityId)),
  /** The story's maps, without any of them (spec/BOARDS.md): GetBoards reads them; absent: none. */
  boards: Schema.optionalKey(
    Schema.Struct({
      revision: Schema.String,
      active: Schema.NullOr(Schema.String),
      name: Schema.NullOr(Schema.String)
    }) satisfies Schema.Codec<BoardIndicator>
  ),
  /** Pre-swap card entity IDs mapped to their current replacement on this branch (`card.swap`); absent: none. */
  swappedCards: Schema.optionalKey(Schema.Record(Schema.String, EntityId))
}) {}

import { FirstTurn, StartChatInput } from "./chatStart.ts"
export { FirstTurn }

/** A change to who's in a chat, or to its settings, from a position on. */
export const CastChange = Schema.Union([
  Schema.TaggedStruct("Swap", { entityId: EntityId, replaces: EntityId }),
  Schema.TaggedStruct("Join", { entityId: EntityId }),
  Schema.TaggedStruct("Leave", { entityId: EntityId }),
  Schema.TaggedStruct("Presence", { entityId: EntityId, present: Schema.Boolean }),
  /** Away from the scene or back (`away.set`, apart from Mute; spec/CHARACTER-CONTEXT.md §2.1). */
  Schema.TaggedStruct("Away", { entityId: EntityId, away: Schema.Boolean }),
  /** A cast member's role (`cast.role`): a narrator sees everything; null clears it (§6). */
  Schema.TaggedStruct("Role", { entityId: EntityId, role: Schema.NullOr(Schema.Literal("narrator")) }),
  Schema.TaggedStruct("PlayedByMe", { entityIds: Schema.Array(EntityId) }),
  /**
   * The one persona from here on (DESIGN §2.2, who `{{user}}` is), in one write: the card joins
   * if it isn't in the chat, and a persona-folder card played until now leaves, since it isn't
   * one of the characters.
   */
  Schema.TaggedStruct("Persona", { entityId: EntityId }),
  Schema.TaggedStruct("Model", { connection: ConnectionId, model: ModelId }),
  Schema.TaggedStruct("Preset", { ref: Schema.NullOr(RefId) }),
  /** The chat's own model or preset taken off (`model.unbind`, `preset.unbind`): it uses the default again. */
  Schema.TaggedStruct("DefaultModel", {}),
  Schema.TaggedStruct("DefaultPreset", {}),
  /** Set the chat's story workflow (`workflow.binding` / `workflow.unbind`); null resets to Plain chat. */
  Schema.TaggedStruct("Workflow", {
    ref: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
    revision: Schema.optionalKey(RevisionId)
  }),
  /** Override a background stage's trigger (`auto` / `manual`) for this branch; null follows the workflow default. */
  Schema.TaggedStruct("StageTrigger", {
    stageId: WorkflowSlug,
    trigger: Schema.NullOr(StageTrigger)
  }),
  /** Lock or unlock a workflow Model slot on this branch (`slot.model.binding` / `slot.model.unbind`); picks null unlocks. */
  Schema.TaggedStruct("SlotModel", {
    scopeKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    picks: Schema.NullOr(ModelSlotBindingValue)
  }),
  /** Lock or unlock a workflow Preset slot on this branch (`slot.preset.binding` / `slot.preset.unbind`); ref null unlocks. */
  Schema.TaggedStruct("SlotPreset", {
    scopeKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    ref: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
    revision: Schema.optionalKey(RevisionId)
  }),
  /** Lock or unlock a workflow Tool slot on this branch (`slot.tool.binding` / `slot.tool.unbind`); items null unlocks. */
  Schema.TaggedStruct("SlotTool", {
    scopeKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    items: Schema.NullOr(ToolSlotBindingValue)
  }),
  /**
   * The models this chat's subagents may use, locked for this chat (`subagents.models`, the
   * subagent model chip's lock); null follows the account's picks again.
   */
  Schema.TaggedStruct("SubagentModels", {
    picks: Schema.NullOr(Schema.Array(Schema.String.check(Schema.isMaxLength(300))).check(Schema.isMaxLength(32)))
  }),
  /** Per-chat refusal-retry lock (`refusal.retry`); null unlocks back to model override / kind default. */
  Schema.TaggedStruct("RefusalRetry", { config: Schema.NullOr(RefusalRetryKindConfig) }),
  /** The model that writes this chat's summaries from here on; null follows the account's choice again. */
  Schema.TaggedStruct("SummaryModel", {
    model: Schema.NullOr(Schema.Struct({ connection: ConnectionId, model: ModelId }))
  }),
  /** A stable prompt-name pin; null removes it and follows the cast/personas again. */
  Schema.TaggedStruct("MacroBinding", { name: Schema.Literals(["user", "char"]), value: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct("Roles", { projection: RolesProjection }),
  /** How merged chats are laid out (`merge.layout`): a merge layout's id. */
  Schema.TaggedStruct("MergeLayout", { layout: Schema.String }),
  /** How each reply's history is chosen from here on (`context.per_speaker`): a context view's id. */
  Schema.TaggedStruct("ContextPerSpeaker", { view: Schema.String.check(Schema.isMaxLength(200)) }),
  /** A note on or off (`note.activate`, `note.deactivate`): the chat's own, or a participant card's. */
  Schema.TaggedStruct("Lorebook", { ref: RefId, active: Schema.Boolean }),
  /** A card's own lorebook on or off (`lorebook.embedded`). */
  Schema.TaggedStruct("CardLorebook", { entityId: EntityId, on: Schema.Boolean }),
  /** An attached lorebook taken out of the chat's list (`lorebook.remove`). */
  Schema.TaggedStruct("RemoveLorebook", { ref: RefId }),
  /** Lorebook entries only below the history, or where their positions say (`lorebook.below_history`). */
  Schema.TaggedStruct("LoreBelowHistory", { on: Schema.Boolean }),
  /** HTML in older messages sent to the model from here on (`context.html_depth`). */
  Schema.TaggedStruct("HtmlDepth", { depth: HtmlDepth }),
  /**
   * A workshop's working folder from here on (`workshop.folder`, spec/FILES-AND-ENVIRONMENT.md
   * §2.1): a folder of the user's Files (`/files/…`). The server records its inode, and remembers
   * it for the workshop's assistant card (§2.3).
   */
  Schema.TaggedStruct("WorkshopFolder", {
    path: Schema.String.check(Schema.isMaxLength(4096)),
    /** A folder on the server outside Files, by its real path (§3.7): admins only, under HOST_FOLDERS. */
    host: Schema.optionalKey(Schema.Boolean)
  }),
  /** Who replies when nobody is picked (`reply.order`): a reply policy's id. */
  Schema.TaggedStruct("ReplyOrder", { order: Schema.String.check(Schema.isMaxLength(200)) }),
  /** One reply per user action, or the reply order's whole round as in ST (`reply.single`). */
  Schema.TaggedStruct("ReplySingle", { on: Schema.Boolean }),
  /** Card-swap from here on (`cards.rotation`): only the speaker's card where the preset puts cards. */
  Schema.TaggedStruct("CardsRotation", { on: Schema.Boolean }),
  /** Tools and agent instructions from here on (`agent.enabled`); null follows the preset/app default. */
  Schema.TaggedStruct("AgentEnabled", { on: Schema.NullOr(Schema.Boolean) }),
  /** The tools agent replies offer from here on (`agent.tools`), by id; null follows the app default again. */
  Schema.TaggedStruct("AgentTools", {
    tools: Schema.NullOr(Schema.Array(Schema.String.check(Schema.isMaxLength(200))).check(Schema.isMaxLength(100)))
  }),
  /** Whether a reply's send tool says who is present, from here on (`agent.send_presence`). */
  Schema.TaggedStruct("SendPresence", { mode: Schema.Literals(["off", "optional", "required"]) }),
  /** The most model requests an agent reply makes, from here on (`agent.request_cap`); null: the default. */
  Schema.TaggedStruct("RequestCap", {
    cap: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_REQUEST_CAP })))
  }),
  /** How agent replies are given from here on (`output.contract`); null follows the preset/app default. */
  Schema.TaggedStruct("OutputContract", {
    contract: Schema.NullOr(Schema.Literals(["send_message", "final_text", "both"]))
  }),
  /** The decision points off in this chat from here on (`decision.points`), by id: the whole list. */
  Schema.TaggedStruct("DecisionPoints", {
    off: Schema.Array(Schema.String.check(Schema.isMaxLength(200))).check(Schema.isMaxLength(100))
  }),
  /**
   * Whether agent replies may change a note, or a card's field, in this chat from here on
   * (`agent.permission`), over the note's or card's own setting; null follows that setting again.
   */
  Schema.TaggedStruct("AgentPermission", {
    target: Schema.Union([
      Schema.Struct({ note: EntityId }),
      Schema.Struct({ card: EntityId, field: Schema.Literals(REPLACEABLE_CARD_FIELDS) })
    ]),
    on: Schema.NullOr(Schema.Boolean)
  }),
  /**
   * Whether agent replies on this branch use an MCP server's tools from here on (`agent.mcp`),
   * over the account's Stories switch; null follows that switch again (spec/MCP.md §5.1).
   */
  Schema.TaggedStruct("McpConnection", { connection: McpConnectionId, on: Schema.NullOr(Schema.Boolean) }),
  /** Whether `ask_helper` may also call this MCP server's tools (`agent.mcp_helper`); null follows the preset default. */
  Schema.TaggedStruct("McpHelper", { connection: McpConnectionId, on: Schema.NullOr(Schema.Boolean) }),
  /** Spoiler-safe steps (DM mode, `agent.spoiler_safe`); null follows the preset/app default. */
  Schema.TaggedStruct("SpoilerSafe", { on: Schema.NullOr(Schema.Boolean) }),
  /** A Workshop branch's own JavaScript mode (`agent.javascript`); null inherits. Refused in a story, whose stages choose. */
  Schema.TaggedStruct("JavaScriptMode", { mode: Schema.NullOr(JavaScriptMode) }),
  /** Follow the account's JavaScript default on this branch, or stay off (`agent.javascript_default`). */
  Schema.TaggedStruct("JavaScriptDefault", { follow: Schema.Boolean }),
  /** Per-branch turn workflow mode lock (`agent.split_mode`); null follows preset → account default. */
  Schema.TaggedStruct("SplitMode", {
    mode: Schema.NullOr(Schema.Literals(["single", "agent_writer", "research_writer", "research_agent"]))
  }),
  /** Per-branch Prep / tools model lock (`agent.prep_model`); null follows preset → account default. */
  Schema.TaggedStruct("PrepModel", { pick: Schema.NullOr(Schema.String.check(Schema.isMaxLength(300))) }),
  /** Legacy per-branch post-reply note sync lock (`agent.post_sync`); null follows preset → account default. */
  Schema.TaggedStruct("PostSync", { on: Schema.NullOr(Schema.Boolean) }),
  /** Per-branch Post-reply sync model lock (`agent.post_sync_model`); null follows preset → account default. */
  Schema.TaggedStruct("PostSyncModel", { pick: Schema.NullOr(Schema.String.check(Schema.isMaxLength(300))) }),
  /** Per-branch image generation model lock (`agent.image_model`); null follows preset → account default. */
  Schema.TaggedStruct("ImageModel", { pick: Schema.NullOr(Schema.String.check(Schema.isMaxLength(300))) }),
  /** Per-branch Sidecar model lock (`agent.sidecar_model`); null follows preset → account default. */
  Schema.TaggedStruct("SidecarModel", { pick: Schema.NullOr(Schema.String.check(Schema.isMaxLength(300))) }),
  /** Per-branch Sidecar timing lock (`agent.sidecar_timing`); null follows preset → account default. */
  Schema.TaggedStruct("SidecarTiming", {
    timing: Schema.NullOr(Schema.Literals(["during_write", "after_write"]))
  }),
  /** Per-branch Sidecar tool subset override (`agent.sidecar_tools`); null uses defaults. */
  Schema.TaggedStruct("SidecarTools", {
    tools: Schema.NullOr(Schema.Array(Schema.String.check(Schema.isMaxLength(100))).check(Schema.isMaxLength(64)))
  }),
  /** Opt an MCP server into or out of the Sidecar phase (`agent.mcp_sidecar`). */
  Schema.TaggedStruct("McpSidecar", { connection: McpConnectionId, on: Schema.NullOr(Schema.Boolean) }),
  /** Unpin one or all working references (`agent.working_unpin`). */
  Schema.TaggedStruct("WorkingUnpin", {
    id: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
    all: Schema.optionalKey(Schema.Literal(true))
  }),
  /** Working context token budget (`agent.working_budget`); null uses the default. */
  Schema.TaggedStruct("WorkingBudget", {
    tokens: Schema.NullOr(
      Schema.Int.check(Schema.isBetween({ minimum: MIN_WORKING_BUDGET, maximum: MAX_WORKING_BUDGET }))
    )
  }),
  /** Read-only `/files` reference folder attached to a story chat (`story.reference_folder`); null detaches. */
  Schema.TaggedStruct("StoryReferenceFolder", { path: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4096))) }),
  /** A workshop's task list (`workshop.task*`): the user adds an entry, changes one's fields, or removes one or all. */
  Schema.TaggedStruct("WorkshopTaskAdd", { kind: TaskEntryKind, text: TaskEntryText }),
  Schema.TaggedStruct("WorkshopTaskEdit", { ...TaskEdit.fields, expectedText: Schema.optionalKey(TaskEntryText) }),
  Schema.TaggedStruct("WorkshopTaskRemove", {
    id: Schema.optionalKey(TaskEntryId),
    all: Schema.optionalKey(Schema.Literal(true))
  }),
  Schema.TaggedStruct("Note", { entityId: EntityId, active: Schema.Boolean }),
  /**
   * Who receives a note (`note.audience`, spec/NOTE-AUDIENCES.md): null is all agents. With
   * `expected`, only while the audience is still that one: an old Undo never replaces a newer choice.
   */
  Schema.TaggedStruct("NoteAudience", {
    entityId: EntityId,
    agents: NoteAudience,
    expected: Schema.optionalKey(NoteAudience)
  })
])
export type CastChange = typeof CastChange.Type

/** A preset that lists a lorebook (`PresetDoc.lorebooks`), and whether it's on there. */
export const LorebookPreset = Schema.Struct({ refId: RefId, label: Schema.String, enabled: Schema.Boolean })
export type LorebookPreset = typeof LorebookPreset.Type

/** The shared note a slot links to (DESIGN §4.1): in the bin, the slot sends nothing. */
export const LinkedNote = Schema.Struct({
  refId: RefId,
  entityId: EntityId,
  title: Schema.String,
  binned: Schema.Boolean,
  /** How many slots link to it. */
  usedBy: Schema.Int
})
export type LinkedNote = typeof LinkedNote.Type

/** A stage a note is for, as its workflow names it; no name once the stage or workflow is gone for good. */
export const NoteRecipient = Schema.Struct({
  id: Schema.String,
  name: Schema.NullOr(Schema.String),
  workflow: Schema.NullOr(Schema.String)
})
export type NoteRecipient = typeof NoteRecipient.Type

/**
 * A note a chat can use (DESIGN §4.1): the chat's own, or one of a cast card's (a card the
 * user plays included), by its upstream ref, and whether it's on at the position asked
 * about. A linked slot's `doc.content` is its shared note's text.
 */
export class ChatNote extends Schema.Class<ChatNote>("ChatNote")({
  ref: LibraryRef,
  doc: Doc,
  /** The card whose note it is; null for the chat's own. */
  card: Schema.NullOr(EntityId),
  /** A card's note on in every chat unless the chat switches it off (`on_by_default`). */
  onByDefault: Schema.Boolean,
  linked: Schema.NullOr(LinkedNote),
  active: Schema.Boolean,
  /** The agents it reaches here; null is all of them (spec/NOTE-AUDIENCES.md). */
  agents: NoteAudience,
  /** The names of `agents`, Writer aside: they may belong to a workflow the chat no longer uses. */
  recipients: Schema.optionalKey(Schema.Array(NoteRecipient))
}) {}

/** What a preset does with a card's prompt in place of one of its own (DESIGN §5.0). */
const PromptUse = Schema.Struct({
  /** The preset prompt's name, as the editor shows it. */
  name: Schema.String,
  /** A card's text replaces it; it forbids that; it's off; or the preset has none. */
  state: Schema.Literals(["replaceable", "forbidden", "disabled", "missing"])
})

/**
 * Whether a card's system prompt and post-history instructions are used: in place of the
 * Main Prompt and the post-history prompt of the preset chats use now.
 */
export class CardPromptUse extends Schema.Class<CardPromptUse>("CardPromptUse")({
  preset: Schema.String,
  main: PromptUse,
  jailbreak: PromptUse
}) {}

/** A card's definition as a chat shows it, read-only: the fields ST's character panel shows. */
export class CardDefinition extends Schema.Class<CardDefinition>("CardDefinition")({
  description: Schema.String,
  personality: Schema.String,
  scenario: Schema.String,
  firstMessage: Schema.String,
  exampleDialogue: Schema.String,
  creatorNotes: Schema.String,
  /** How many alternate greetings it has besides the first message. */
  alternateGreetings: Schema.Int
}) {}

/**
 * A card in a chat, as the Cast tab shows it (DESIGN §2.1, §4): the library entry an edit
 * changes and how many chats that reaches, and the definition the next request reads at the position asked about, picked as the
 * context assembler picks it (ARCHITECTURE §library).
 */
export class ChatCard extends Schema.Class<ChatCard>("ChatCard")({
  entityId: EntityId,
  /** The card's single upstream ref. */
  refId: RefId,
  /** Chats a change to that entry reaches ("used by N chats", ARCHITECTURE §14.2). */
  usedByChats: Schema.Int,
  /**
   * The card's latest library revision, or a fixed revision pinned by chat state.
   */
  binding: Schema.Literals(["default", "revision"]),
  definition: CardDefinition
}) {}

const Errors = [NotFound, ServerError] as const

export class ChatSetupApi extends RpcGroup.make(
  /** Every card and every fork row at once: for tools and tests; the app pages it (the two below). */
  Rpc.make("GetShellLibrary", { success: ShellLibrary, error: Schema.Union([...Errors]) }),
  Rpc.make("GetShellCards", { success: ShellCards, error: Schema.Union([...Errors]) }),
  Rpc.make("GetShellForks", { payload: ShellForksView, success: ShellForks, error: Schema.Union([...Errors]) }),
  Rpc.make("SetChatPin", {
    payload: {
      chatId: ChatId,
      leaf: Schema.NullOr(SlotId),
      pinned: Schema.Boolean,
      forkId: Schema.optional(Schema.String)
    },
    success: Schema.Void,
    error: Schema.Union([...Errors])
  }),
  Rpc.make("SetHomePinsCollapsed", {
    payload: { collapsed: Schema.Boolean },
    success: Schema.Void,
    error: Schema.Union([...Errors])
  }),
  /** Marks a card of the user's a favourite or not; an import's ST `fav` no longer changes it. */
  Rpc.make("SetCardFavourite", {
    payload: { entityId: EntityId, favourite: Schema.Boolean },
    success: Schema.Void,
    error: Schema.Union([...Errors])
  }),
  /** Every live card of the user's, by label: the speaker switcher's All cards and Personas. */
  Rpc.make("ListCards", { success: Schema.Array(CastCard), error: ServerError }),
  /** Every live character card of the user's with its use, for the home grid, in one read. */
  Rpc.make("ListCardUsage", { success: Schema.Array(CardUsage), error: ServerError }),
  /** The user's groups (`ChatGroup`), for the home grid, in one read. */
  Rpc.make("ListChatGroups", { success: Schema.Array(ChatGroup), error: ServerError }),
  /** The group a chat is in, with its chats, latest message first; NotFound when it's in none. */
  Rpc.make("ListGroupChats", {
    payload: { chatId: ChatId },
    success: Schema.Struct({ group: ChatGroup, chats: Schema.Array(Chat) }),
    error: Schema.Union([...Errors])
  }),
  /**
   * Names the group `chatId` is in: every chat of it is renamed (as RenameChat), so the group
   * stays one, under its new name, and its new chats take that name. A chat renamed
   * elsewhere meanwhile keeps that name. Returns the group as it is now.
   */
  Rpc.make("RenameGroup", {
    payload: { chatId: ChatId, name: ChatNameInput },
    success: Schema.Struct({ group: ChatGroup, chats: Schema.Array(Chat) }),
    error: Schema.Union([...Errors])
  }),
  /** Puts a card in the persona folder, or takes it out (DESIGN §2.2). */
  Rpc.make("SetPersona", {
    payload: { entityId: EntityId, persona: Schema.Boolean },
    success: CastCard,
    error: Schema.Union([...Errors])
  }),
  /** A card's greetings, for showing it before any chat exists (DESIGN §2.1). */
  Rpc.make("GetCardForChat", {
    payload: { entityId: EntityId },
    success: CardForChat,
    error: Schema.Union([...Errors])
  }),
  /**
   * Makes a chat from cards on its first turn, never before (DESIGN §2.1): the cards and
   * the persona join at the start, the persona is played by the user, and each member's
   * greeting is a message with its card's greetings as versions. Then the first turn:
   * the user's message (the client asks for the reply, as after any send), or a reply.
   */
  Rpc.make("StartChat", {
    payload: StartChatInput,
    success: Schema.Struct({
      entry: PathEntry,
      chat: Chat,
      composer: Draft,
      /**
       * The cards from a card source the first turn added (spec/CARD-SOURCES.md §4.5): each
       * placeholder id in `cards`, and the user's card that took its place (`existing`: they
       * had it already).
       */
      adopted: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({ placeholder: EntityId, entityId: EntityId, name: Schema.String, existing: Schema.Boolean })
        )
      )
    }),
    error: Schema.Union([...Errors, GenerationUnavailable])
  }),
  /** Who's in the chat, and its settings, after `slotId` (null: at the start). */
  Rpc.make("GetCast", {
    payload: { chatId: ChatId, forkId: Schema.optionalKey(Schema.NullOr(ForkId)), slotId: Schema.NullOr(SlotId) },
    success: Cast,
    error: Schema.Union([...Errors])
  }),
  /**
   * GetCast at several positions of one fork, in their order: the casts the messages on screen
   * display with (their macros and display scripts), one request for a page of them.
   */
  Rpc.make("GetCasts", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      slotIds: Schema.Array(Schema.NullOr(SlotId)).check(Schema.isMaxLength(200))
    },
    success: Schema.Array(Cast),
    error: Schema.Union([...Errors])
  }),
  /**
   * These cards as the chat uses them after `slotId` (the Cast tab, at the leaf shown).
   * Another user's chat or slot, or a card that isn't the user's live card, is NotFound.
   */
  Rpc.make("ListChatCards", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      slotId: Schema.NullOr(SlotId),
      entityIds: Schema.Array(EntityId)
    },
    success: Schema.Array(ChatCard),
    error: Schema.Union([...Errors])
  }),
  Rpc.make("ForkCardForChat", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      slotId: Schema.NullOr(SlotId),
      entityId: EntityId,
      name: Schema.String.check(Schema.isMinLength(1)),
      nickname: Schema.String,
      characterVersion: Schema.String
    },
    success: LibraryRef,
    error: Schema.Union([...Errors, EditRefused])
  }),
  /** The user's live presets whose current revision lists the lorebook `ref`, with its switch there. */
  Rpc.make("LorebookPresets", {
    payload: { ref: RefId },
    success: Schema.Array(LorebookPreset),
    error: Schema.Union([...Errors])
  }),
  /** The account's global regex scripts (ST's "Global scripts"), which run in every chat. */
  Rpc.make("GetGlobalRegex", { success: GlobalRegex, error: Schema.Union([...Errors]) }),
  /** Replaces them; StaleWrite unless `expectedRevision` is the revision the caller read. */
  Rpc.make("SetGlobalRegex", {
    payload: { scripts: GlobalScripts, expectedRevision: Schema.Int },
    success: GlobalRegex,
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  }),
  /** What the preset in use does with a card's own prompts, for the card editor. */
  Rpc.make("GetCardPromptUse", { success: CardPromptUse, error: Schema.Union([...Errors]) }),
  /** Changes the cast or a setting from `slotId` on, on that branch (DESIGN §3.4). */
  Rpc.make("ChangeCast", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      slotId: Schema.NullOr(SlotId),
      change: CastChange,
      /**
       * The caller showed the chat pending (its null slot is the start, before the greetings): if
       * a first send started it since, the change goes at its tip instead, after what was said.
       */
      pending: Schema.optionalKey(Schema.Boolean)
    },
    success: Cast,
    // EditRefused: a note's audience that changed elsewhere meanwhile, or can't be limited.
    error: Schema.Union([...Errors, EditRefused])
  }),
  /**
   * The chat's own notes, then each cast card's (the ones the user plays included), each
   * with whether it's on after `slotId` (null: at the start).
   */
  Rpc.make("ListChatNotes", {
    payload: { chatId: ChatId, forkId: Schema.optionalKey(Schema.NullOr(ForkId)), slotId: Schema.NullOr(SlotId) },
    success: Schema.Array(ChatNote),
    error: Schema.Union([...Errors])
  }),
  /**
   * A note of the chat's own, off until the chat turns it on (`ChangeCast` with `Note`); with
   * `link`, a slot showing that shared note.
   */
  Rpc.make("CreateChatNote", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      chatId: ChatId,
      title: Schema.String,
      link: Schema.optionalKey(EntityId),
      /**
       * A note that replaces a preset prompt or card field (DESIGN §4.2; spec/NOTE-OVERRIDES.md §4),
       * starting with this text: the copy of what it replaces, or an agent's changed text.
       */
      replaces: Schema.optionalKey(ReplaceTarget),
      content: Schema.optionalKey(Schema.String),
      /** Turns it on from `slotId` on, for these agents, together with making it. */
      use: Schema.optionalKey(Schema.Struct({ slotId: Schema.NullOr(SlotId), agents: NoteAudience }))
    },
    success: LibraryRef,
    error: Schema.Union([...Errors, InvalidDocument])
  }),
  /** The chat's send queue, in order. */
  Rpc.make("ListQueued", {
    payload: { chatId: ChatId },
    success: Schema.Array(QueuedMessage),
    error: Schema.Union([...Errors])
  }),
  /** Changes a queued message's text or speaker, until it posts. */
  Rpc.make("EditQueued", {
    payload: {
      queuedId: Schema.String,
      content: Schema.String,
      speakerEntityId: Schema.NullOr(EntityId),
      expectedRowVersion: Schema.Int,
      draft: Schema.optionalKey(Schema.Struct({ draftId: Schema.String, session: Schema.Int }))
    },
    success: QueuedMessage,
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  }),
  /**
   * Takes a queued entry back before it posts, as the user last saw it (StaleWrite if
   * another tab changed it since); returns it, so its text can go back to the composer.
   */
  Rpc.make("WithdrawQueued", {
    payload: { queuedId: Schema.String, expectedRowVersion: Schema.Int },
    success: QueuedMessage,
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  })
) {}

/** Streaming shell reads have their own handler layer to bound RPC type expansion. */
export class ShellUpdatesApi extends RpcGroup.make(
  Rpc.make("WatchShellCards", { success: ShellCardsUpdate, error: Schema.Union([...Errors]), stream: true }),
  Rpc.make("WatchShellForks", {
    payload: ShellForksView,
    success: ShellForksUpdate,
    error: Schema.Union([...Errors]),
    stream: true
  })
) {}
