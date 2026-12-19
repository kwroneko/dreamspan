// Layered, versioned library documents (DESIGN §4, DATA-MODEL §3): cards, presets,
// lorebooks, notes and preset overlays. Revisions are immutable snapshots; refs are the
// movable pointers users pick. One mechanism serves all kinds.
import { Schema } from "effect"
import { idSchema } from "./id.ts"
import { ChatId, EntityId } from "./chat.ts"

export const EntityKind = Schema.Literals(["card", "preset", "lorebook", "note", "preset_overlay", "workflow"])
export type EntityKind = typeof EntityKind.Type

export const RefId = idSchema("RefId", "ref")
export type RefId = typeof RefId.Type
export const RevisionId = idSchema("RevisionId", "revision")
export type RevisionId = typeof RevisionId.Type

/** A library document: any JSON object. Per-kind schemas arrive with the importers. */
export const Doc = Schema.Record(Schema.String, Schema.Unknown)
export type Doc = typeof Doc.Type

export class LibraryRef extends Schema.Class<LibraryRef>("LibraryRef")({
  id: RefId,
  entityId: EntityId,
  kind: EntityKind,
  /**
   * The entry it was forked from (a fork is an entity of its own, spec/LIBRARY-FORKS.md);
   * null for an original. A preset's or lorebook's fork is a "variant" on screen.
   */
  parentEntityId: Schema.NullOr(EntityId),
  /** For cards, label and subtitle derive from this revision’s name and character_version. */
  label: Schema.String,
  subtitle: Schema.String,
  /** For cards, the saved nickname with its display-name fallback. */
  modelName: Schema.optionalKey(Schema.String),
  /** For lorebooks, how many entries its head revision has. */
  lorebookEntries: Schema.optionalKey(Schema.Int),
  /** For lorebooks imported from a file, the file's name (what a card's world is matched against). */
  lorebookSource: Schema.optionalKey(Schema.String),
  filterData: Schema.optionalKey(Schema.Struct({ name: Schema.String, tags: Schema.Array(Schema.String) })),
  headRevisionId: RevisionId,
  /** What it merges from (its own imports, else a preset's or lorebook's parent) moved on since the last merge. */
  updateAvailable: Schema.Boolean,
  /** Whether this entry has an import line to update from a file. */
  hasImport: Schema.optionalKey(Schema.Boolean),
  rowVersion: Schema.Int,
  /** When its head last moved or it was renamed: the picker's "edited 3 days ago". */
  updatedAt: Schema.Number,
  /** ST arrival on full-folder imports, otherwise this ref's creation time. */
  addedAt: Schema.optionalKey(Schema.Number),
  /** When the user archived it (hidden from lists, nothing deleted); null while it isn't. */
  archivedAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  /** When a reply was last generated with it (a preset), null if never since this was recorded. */
  lastUsedAt: Schema.optionalKey(Schema.NullOr(Schema.Number))
}) {}

/**
 * The reply or summary a `generation` revision was cut for (owner, 2026-11-01): the text it used had
 * changed since the last revision. `message` is the reply's number in its chat, from 1.
 */
export const RevisionUse = Schema.Struct({
  chatId: Schema.String,
  /** The chat's title as it is now; null when the chat is gone or has none. */
  chatTitle: Schema.NullOr(Schema.String),
  forkId: Schema.NullOr(Schema.String),
  slotId: Schema.String,
  /** The version a reply wrote; null for a summary. */
  versionId: Schema.NullOr(Schema.String),
  message: Schema.Int,
  /** A summary request: the messages it covered, by number (`slotId` the last). */
  summary: Schema.optionalKey(Schema.Struct({ from: Schema.Int, to: Schema.Int }))
})
export type RevisionUse = typeof RevisionUse.Type

/** The entry a revision on a fork's History belongs to, when that's an entry it was forked from. */
export const RevisionEntry = Schema.Struct({
  entityId: EntityId,
  /** Null when the entry is in the bin or gone. */
  refId: Schema.NullOr(RefId),
  label: Schema.String,
  subtitle: Schema.String
})
export type RevisionEntry = typeof RevisionEntry.Type

export class Revision extends Schema.Class<Revision>("Revision")({
  id: RevisionId,
  parents: Schema.Array(RevisionId),
  /** `generation`: cut when a reply used text changed since the last revision (`usedBy`). */
  origin: Schema.Literals(["import", "user", "agent", "changeset", "merge", "generation"]),
  /** A label, not content: added or changed later with `SetRevisionMessage`. */
  message: Schema.NullOr(Schema.String),
  docHash: Schema.String,
  createdAt: Schema.Number,
  /**
   * Its place along the ref's line, from 1 for the first revision: the first-parent line, run on
   * through the revisions a fork was forked from (owner, 2026-11-06).
   */
  number: Schema.optionalKey(Schema.Int),
  /**
   * On a fork's History, a revision it inherited: the entry it belongs to, one this fork (or a
   * fork it was forked from) was forked from. Restoring it makes a new revision of the fork.
   */
  entry: Schema.optionalKey(RevisionEntry),
  /** A fork's first revision: the revision it was forked from, the next one down its History. */
  forkedFrom: Schema.optionalKey(Schema.Struct({ revisionId: RevisionId, ...RevisionEntry.fields })),
  usedBy: Schema.optionalKey(RevisionUse),
  /**
   * A chat's own note's revision listed at a position: where it took effect, by message number
   * (null: before the first message), and whether on the branch shown or another one.
   */
  changedAt: Schema.optionalKey(
    Schema.Array(Schema.Struct({ message: Schema.NullOr(Schema.Int), thisBranch: Schema.Boolean }))
  )
}) {}

export const MergeOutcome = Schema.Literals(["up_to_date", "fast_forward", "merged", "conflicts"])
export type MergeOutcome = typeof MergeOutcome.Type

/** A conflict's value on each side; a side with no value there (added or deleted) has none. */
export class MergeConflictInfo extends Schema.Class<MergeConflictInfo>("MergeConflictInfo")({
  path: Schema.Array(Schema.Union([Schema.String, Schema.Number])),
  base: Schema.optionalKey(Schema.Unknown),
  ours: Schema.optionalKey(Schema.Unknown),
  theirs: Schema.optionalKey(Schema.Unknown)
}) {}

/** What merging a ref with the one it follows would do, for the resolver UI. */
export class MergePreview extends Schema.Class<MergePreview>("MergePreview")({
  outcome: MergeOutcome,
  /** The merged document: the clean changes merged, and ours at each conflict. */
  merged: Doc,
  conflicts: Schema.Array(MergeConflictInfo),
  /** The followed ref's head that this preview merged in. */
  theirsRevisionId: RevisionId
}) {}

/** Where a card stands: in the library (live or archived), in the bin, or deleted for good. */
export const FamilyMemberState = Schema.Literals(["live", "archived", "binned", "purged"])
export type FamilyMemberState = typeof FamilyMemberState.Type

/** One card of a family (spec/CARD-FORKS.md surface 4): connected to the others by forking. */
export class FamilyMember extends Schema.Class<FamilyMember>("FamilyMember")({
  entityId: EntityId,
  /** The card it was forked from (or marked a fork of); null for the family's root. */
  parentEntityId: Schema.NullOr(EntityId),
  /** The ref it opens in, the card's library entry; null once deleted for good. */
  refId: Schema.NullOr(RefId),
  /** Display name and version, from its head's standard card fields; empty once deleted for good. */
  label: Schema.String,
  subtitle: Schema.String,
  state: FamilyMemberState,
  /** The parent's revision it copied; null when marked a fork of an existing card, or that revision is gone. */
  forkedFromRevisionId: Schema.NullOr(RevisionId),
  /** The chat it was forked for, while that chat exists. */
  forkedInChatId: Schema.NullOr(ChatId),
  forkedAt: Schema.NullOr(Schema.Number),
  /** The user's live chats it joined, and the last message among them. */
  chats: Schema.Int,
  lastMessageAt: Schema.NullOr(Schema.Number)
}) {}

/** Every card connected to one by forking, the same from any member, oldest first. */
export class CardFamily extends Schema.Class<CardFamily>("CardFamily")({
  rootEntityId: EntityId,
  members: Schema.Array(FamilyMember)
}) {}
