import { backgroundSetup, backgroundUndo } from "./backgroundSetup.ts"
import { functionUndoer, makeFunctionWrites } from "./functionWrites.ts"
import { checkStoryWrite } from "./storyWriteScope.ts"
import { displayEndOf, displayLength } from "./displayPath.ts"
import type { ChatId, StoryAt } from "@dreamspan/shared/chat.ts"
import { safeAgentDocument, validateAgentDocument } from "./agentDocuments.ts"
import { historyCurrent, historyFork } from "./historyShared.ts"
import { chatNoteChange } from "./chatNoteChanges.ts"
import { itemUses } from "./itemUses.ts"
import { nextReceiptTime, pendingOperationResult, unwrapOperationResult } from "./operationReceipts.ts"
import { isDeepStrictEqual } from "node:util"
import {
  operationPolicies,
  operationInfo,
  previousLibraryDocument,
  operationSnapshotMatches,
  refuseOperation,
  undoFirst,
  worded,
  type OperationHandlers
} from "./operationPolicies.ts"
import { settingsRegistry, USER_ONLY_SETTINGS, writeSetting } from "./settings.ts"
import { Schema } from "effect"
// Setup tools compose the same typed user operations in one outer writer transaction.
// The receipt and all undo recipes commit with them. No external work occurs here.
import { EffectUndoRefused, type RolloutEffect } from "@dreamspan/shared/workshopApi.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import { newCardDoc, validateDoc, withoutGrantedAgentEdits, withHtmlApprovals } from "@dreamspan/shared/editing.ts"
import { InvalidDocument } from "@dreamspan/shared/editorApi.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { FunctionRefused } from "@dreamspan/shared/functions.ts"
import type { Rpc } from "effect/rpc"
import type { OpsOf } from "./opsOf.ts"
import type { Doc, EntityKind, RefId, RevisionId } from "@dreamspan/shared/library.ts"
import { encodeLibraryDoc } from "./libraryWrites.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { makeRegistry } from "@dreamspan/shared/registry.ts"
import { DraftKey } from "@dreamspan/shared/drafts.ts"
import { toBinItem, type Bin } from "./bin.ts"
import { type LibraryOpened, type LibraryWriteSight, NotFound, WriteOps } from "./ops.ts"
import { adoptedKind } from "./cardOrigins.ts"
import { makeLibraryQueries } from "./library.ts"
import { transaction } from "./tx.ts"
import { workshopLimits as limits } from "../workshopLimits.ts"
import {
  capabilityDefaults,
  classOfKind,
  libraryClassMode,
  resolveMode,
  workshopCapabilities
} from "../agent/capabilities.ts"
import { visibleDoc } from "../agent/libraryView.ts"
import { markWorkshopMediaCharged, workshopMediaCharge } from "./workshopImportMedia.ts"
import { authorizePluginTool } from "./workshopGrants.ts"
import { insertReversal, recordAssistantRevertUndo, revisionReversal } from "./changeReversals.ts"
import { CARD_SKILLS_UNIT, changedUnits, unitName, unitPath, valuesOfUnits } from "@dreamspan/shared/changeReversal.ts"
import { sharedNote } from "./sharedNotes.ts"
import { libraryAccess, mayOpenFunction } from "./workshopSight.ts"

/** The assistant's message for a revision it writes, on one line; none when it gave none. */
const agentMessage = (message: string | undefined) => message?.replace(/\p{Cc}+/gu, " ").trim() || undefined

type Handlers = Parameters<typeof WriteOps.of>[0]
type OperationName =
  | "CreateEntity"
  | "RecordMessageImage"
  | "EditRef"
  | "ForkCard"
  | "RestoreRevision"
  | "StartGreetingChat"
  | "AddStateEvents"
  | "RenameChats"
  | "RenameRef"
  | "SetRefArchived"
  | "SetCardFavourite"
  | "SetChatPin"
  | "ChangeGenerationDefaults"
  | "AddStateEvent"
  | "ForkWithDrafts"
  | "ApplyHistoryEdits"
  | "UndoHistoryEdit"
  | "SendOrQueue"
  | "DeleteMessage"
  | "RestoreBinItem"
  | "SetPersona"
  | "AdoptRemoteCard"
type OperationRpc<K> = Extract<OpsOf<typeof WriteOps>, { readonly _tag: K }>
type Operations = {
  [K in OperationName]: (
    input: Parameters<Handlers[K]>[0]
  ) => Effect.Effect<Rpc.Success<OperationRpc<K>>, Rpc.Error<OperationRpc<K>> | import("effect/sql").SqlError.SqlError>
}
type Key = {
  readonly userId: UserId
  readonly rolloutId: string
  readonly toolCallId: string
  readonly approvalDigest?: string
  readonly refId?: RefId
  readonly librarySight?: LibraryWriteSight
  readonly opened?: LibraryOpened
  readonly backgroundFile?: true
  readonly backgroundMedia?: true
  readonly cardFileImport?: { readonly maxAddedBytes: number }
  readonly portrait?: { readonly maxAddedBytes: number; readonly fromMedia?: boolean }
  readonly expectedRefs?: ReadonlyArray<{
    readonly refId: RefId
    readonly rowVersion: number
    readonly archivedAt?: number | null
  }>
}
interface EffectRow {
  rollout_id: string
  tool_call_id: string
  seq: number
  kind: string
  target_kind: string
  target_id: string
  title: string
  undo_json: string | null
  undo_result_json: string | null
  undone_at: number | null
  created_at: number
}
export const toRolloutEffect = (row: EffectRow): RolloutEffect => ({
  rolloutId: row.rollout_id,
  toolCallId: row.tool_call_id,
  seq: row.seq,
  kind: row.kind,
  targetKind: row.target_kind,
  targetId: row.target_id,
  title: row.title,
  undo: row.undo_json === null ? null : JSON.parse(row.undo_json),
  undoResult: row.undo_result_json === null ? null : JSON.parse(row.undo_result_json),
  undoneAt: row.undone_at,
  createdAt: row.created_at
})

/**
 * Whether a change that couldn't be taken back still uses an item an older change of the reply made:
 * it named the item, or what it changed or made does now. The item stays with it.
 */
const usedByKept = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  made: RolloutEffect,
  kept: ReadonlyArray<RolloutEffect>
) {
  const ids = [made.targetId, String(made.undo?.refId ?? made.targetId)]
  for (const one of kept) {
    if (one.targetId === made.targetId) continue
    const input = JSON.stringify(one.undo?.input ?? null)
    if (ids.some((id) => input.includes(id))) return one
    if (one.targetKind !== "entity") continue
    const [uses] = yield* sql`SELECT 1 FROM entity_refs r JOIN entity_revisions h ON h.id = r.head_revision_id
      WHERE r.entity_id = ${one.targetId} AND (instr(h.doc_json, ${ids[0]!}) OR instr(h.doc_json, ${ids[1]!})) LIMIT 1`
    if (uses) return one
  }
  return null
})

/**
 * From effects already ordered newest first, each at its place: what uses a made item is tried
 * before the item, which takes the reply's edits of its text with it. A change of anything else of it
 * (its name, archive or persona mark) is one by itself.
 */
export const groupCreationUndos = <A extends { kind: string }>(
  rows: ReadonlyArray<A>,
  targetId: (row: A) => string,
  ofOperation: (row: A) => boolean
) => {
  type Group = { effect: A; edits: Array<A> }
  const made = new Set(rows.flatMap((row) => (row.kind === "library.create" ? [targetId(row)] : [])))
  const edits = new Map<string, Array<A>>()
  const groups: Array<Group> = []
  for (const row of rows) {
    const id = targetId(row)
    if (row.kind === "library.revise" && !ofOperation(row) && made.has(id))
      edits.set(id, [...(edits.get(id) ?? []), row])
    else groups.push({ effect: row, edits: row.kind === "library.create" ? (edits.get(id) ?? []) : [] })
  }
  return groups
}

// Undo policies are replaceable worker registrations; the transaction/ownership boundary is kernel.
interface Undoer {
  readonly id: string
  /** Optional read-only state proof for carrying a saved tool success into a new turn. */
  readonly unchanged?: (
    sql: SqlClient.SqlClient,
    userId: UserId,
    effect: RolloutEffect,
    effects: ReadonlyArray<RolloutEffect>
  ) => Effect.Effect<boolean, import("effect/sql").SqlError.SqlError>
  readonly run: (
    context: UndoContext,
    effect: RolloutEffect
  ) => Effect.Effect<
    Record<string, unknown>,
    | NotFound
    | EffectUndoRefused
    | import("@dreamspan/shared/errors.ts").StaleWrite
    | import("@dreamspan/shared/editorApi.ts").InvalidDocument
    | import("./ops.ts").RefOperationRefused
    | import("./ops.ts").StorageError
    | import("effect/sql").SqlError.SqlError
  >
}
interface UndoContext {
  readonly userId: UserId
  readonly sql: SqlClient.SqlClient
  readonly ops: Operations
  readonly bin: Bin
  /** A made item goes to the bin though it changed since (the user was asked, WORKSHOP-CARDS §8.1). */
  readonly binAnyway?: boolean
  readonly creationEdits?: ReadonlyArray<RolloutEffect>
  /** What goes back together with a made item, so that none of it counts as a use of it. */
  readonly apart?: ReadonlyArray<string>
}
/** The refusal that sends an Undo to the files host (api/workshop.ts). */
export const FILE_UNDO_ON_HOST = "File undo must run through the host."
const refuse = (message = "Changed since; open its history before undoing this change.") =>
  new EffectUndoRefused({ message })
/** Operations whose whole effect is new library entries, with the capability each needs: Undo bins them. */
const creations: Readonly<Record<string, string>> = {
  CreateEntity: "library.write",
  ForkWithDrafts: "library.write",
  CreateCardNote: "library.write",
  CreateSharedNote: "library.write",
  CreateChatNote: "chats.setup",
  ImportFile: "library.write",
  // Add to my cards from a card source (cardextools1): its Undo bins the added card.
  AdoptRemoteCard: "library.write"
}

/** The version an operation on an entry found, or left, as an edit's recipe keeps it. */
const operationStep = (snapshot: unknown) => {
  const { ref } = snapshot as { ref: { id: string; head_revision_id: string; row_version: number } }
  return {
    refId: ref.id as unknown,
    before: ref.head_revision_id as unknown,
    beforeRowVersion: ref.row_version as unknown
  }
}
// A reverse-order undo restores content through new revisions. Only those known restores
// may advance a previous effect's expected head; a user's intervening edit still refuses.
const checkedRef = (ctx: Pick<UndoContext, "sql" | "userId" | "creationEdits">, effect: RolloutEffect) =>
  Effect.gen(function* () {
    const undo = effect.undo!
    const ref = yield* makeLibraryQueries(ctx.sql).ownedRef(ctx.userId, String(undo.refId))
    let head = String(undo.head)
    let version = Number(undo.rowVersion)
    const edits = ctx.creationEdits?.filter((e) => e.targetId === effect.targetId).map((e) => e.undo!) ?? []
    const restored = yield* ctx.sql<{
      undo_json: string
      undo_result_json: string
    }>`SELECT undo_json, undo_result_json FROM rollout_effects
    WHERE target_kind = 'entity' AND target_id = ${effect.targetId} AND kind = 'library.revise'
      AND undone_at IS NOT NULL AND undo_json IS NOT NULL AND undo_result_json IS NOT NULL
    ORDER BY undone_at, created_at DESC`
    const edges = [
      ...edits.map((edit) =>
        edit.operation === undefined
          ? edit
          : {
              ...operationStep(edit.prior),
              head: operationStep(edit.next).before,
              rowVersion: operationStep(edit.next).beforeRowVersion
            }
      ),
      ...restored.flatMap((r) => {
        const undone = JSON.parse(r.undo_json) as Record<string, unknown>
        const result = JSON.parse(r.undo_result_json) as Record<string, unknown> | null
        const left = { head: result?.restoredHead, rowVersion: result?.restoredRowVersion }
        if (undone.operation === undefined) {
          const { refId, before, beforeRowVersion } = undone
          return [{ refId, before, beforeRowVersion, ...left }]
        }
        // Its Undo may have come after other changes: each is a step of its own.
        const [prior, next] = [operationStep(undone.prior), operationStep(undone.next)]
        const [before, beforeRowVersion] = (result?.restoredFrom as readonly [unknown, unknown] | undefined) ?? [
          next.before,
          next.beforeRowVersion
        ]
        return [
          { ...prior, head: next.before, rowVersion: next.beforeRowVersion },
          { refId: prior.refId, before, beforeRowVersion, ...left }
        ]
      })
    ]
    // Recorded Undo can land on the starting point of another standing edit in the reply.
    for (;;) {
      const edge = edges.find(
        (r): r is { head: string; rowVersion: number } =>
          r.refId === ref.id &&
          r.before === head &&
          r.beforeRowVersion === version &&
          typeof r.head === "string" &&
          typeof r.rowVersion === "number" &&
          r.rowVersion > version
      )
      if (!edge) break
      head = edge.head
      version = edge.rowVersion
    }
    if (undo.exactDocument === true && ref.archived_at !== undo.archivedAt) return yield* refuse()
    if (ref.entity_id !== effect.targetId || ref.head_revision_id !== head || ref.row_version !== version)
      return yield* refuse()
    return ref
  })

const checkedCreation = (ctx: Pick<UndoContext, "sql" | "userId" | "creationEdits">, effect: RolloutEffect) =>
  Effect.gen(function* () {
    const ref = yield* checkedRef(ctx, effect)
    const undo = effect.undo!
    const [meta] = yield* ctx.sql<{ archived_at: number | null; tags: string; lineage: string }>`SELECT e.archived_at,
      (SELECT coalesce(json_group_array(tag), '[]') FROM (SELECT tag FROM entity_tags WHERE entity_id = e.id ORDER BY tag)) AS tags,
      json_array(e.forked_from_entity_id, e.forked_from_revision_id, e.forked_in_chat_id, e.forked_at) AS lineage
      FROM entities e WHERE e.id = ${effect.targetId}`
    if (!meta || meta.archived_at !== undo.archivedAt || meta.tags !== undo.tags || meta.lineage !== undo.lineage)
      return yield* refuse()
    const [draftStamp] = yield* ctx.sql<{
      stamp: string
    }>`SELECT coalesce(json_group_array(json_array(id, row_version)), '[]') AS stamp FROM (SELECT id, row_version FROM drafts WHERE target_kind = 'entity_field' AND target_id = ${ref.id} ORDER BY id)`
    if (draftStamp!.stamp !== undo.draftStamp)
      return yield* refuse("Unsaved text on the new item changed since; open its editor first.")
    const noteChanged = yield* chatNoteChange(ctx.sql, ctx.userId, ref, effect.rolloutId)
    if (noteChanged) return yield* refuse(noteChanged)
    return ref
  })

const libraryUnchanged: NonNullable<Undoer["unchanged"]> = Effect.fnUntraced(function* (sql, userId, effect, effects) {
  const undo = effect.undo!
  let head = undo.head
  let version = undo.rowVersion
  const remaining = effects
    .filter((e) => e.kind === "library.revise" && e.targetId === effect.targetId)
    .map((e) => e.undo!)
  for (;;) {
    const at = remaining.findIndex((r) => r.refId === undo.refId && r.before === head && r.beforeRowVersion === version)
    if (at < 0) break
    const edge = remaining.splice(at, 1)[0]!
    head = edge.head
    version = edge.rowVersion
  }
  const [ref] = yield* sql`SELECT 1 FROM entity_refs r JOIN entities e ON e.id = r.entity_id
    WHERE r.id = ${String(undo.refId)} AND e.id = ${effect.targetId} AND e.owner_user_id = ${userId}
      AND e.deleted_at IS NULL AND r.head_revision_id = ${String(head)} AND r.row_version = ${Number(version)}`
  return !!ref
})

export const standingForSwipe = (effect: RolloutEffect) =>
  effect.undo !== null &&
  effect.undoneAt === null &&
  !effect.swipe?.autoBinned &&
  !(effect.reversion && effect.reversion.of.every((field) => effect.reversion!.fields.includes(field)))

/**
 * The changes with the chat each made note belongs to, for Open (`chatNote`). A creation keeps it
 * with its branch (`creation`); one recorded before it did has only the chat its note names.
 */
export const withNoteChats = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  effects: ReadonlyArray<RolloutEffect>
) {
  const older = effects.filter((e) => e.kind === "library.create" && e.undo !== null && !("chatNote" in e.undo))
  if (older.length === 0) return effects
  const rows = yield* sql<{ id: string; chat: string }>`
    SELECT e.id, json_extract(h.doc_json, '$.owner.chat') AS chat FROM entities e
      JOIN entity_refs r ON r.entity_id = e.id JOIN entity_revisions h ON h.id = r.head_revision_id
    WHERE e.id IN ${sql.in(older.map((e) => e.targetId))} AND e.kind = 'note' AND chat IS NOT NULL`
  const chats = new Map(rows.map((row) => [row.id, row.chat]))
  return effects.map((effect) => {
    const chatId = older.includes(effect) ? chats.get(effect.targetId) : undefined
    return chatId === undefined ? effect : { ...effect, undo: { ...effect.undo, chatNote: { chatId } } }
  })
})

/** The items a reply made: a retry takes all of them back at once. */
export const madeBy = (effects: ReadonlyArray<RolloutEffect>) =>
  effects.flatMap((effect) => (effect.kind === "library.create" ? [effect.targetId] : []))

/** Read the live heads with the effects, so the warning and Restore use the same provenance. */
export const withSwipeState = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  effects: ReadonlyArray<RolloutEffect>
) {
  const lib = makeLibraryQueries(sql)
  return yield* Effect.forEach(effects, (effect) =>
    Effect.gen(function* () {
      if (!effect.undo) return effect
      if (effect.kind !== "library.revise" && effect.kind !== "library.create")
        return { ...effect, swipe: { clean: false, reason: "Its current state needs review." } }
      const refId = String(effect.undo.refId)
      const [entry] = yield* sql<{
        bin: string | null
        deleted: number | null
        auto_binned: number
      }>`SELECT e.deleted_at AS deleted,
      (SELECT b.id FROM bin_items b WHERE b.id=e.bin_item_id AND b.user_id=${userId}) AS bin,
      EXISTS(SELECT 1 FROM bin_items b WHERE b.id=e.bin_item_id AND b.user_id=${userId}
        AND json_extract(b.origin_json,'$.workshopSwipe')=1) AS auto_binned
      FROM entities e WHERE e.id=${effect.targetId} AND e.owner_user_id=${userId} AND e.purged_at IS NULL`
      if (!entry || entry.deleted !== null)
        return {
          ...effect,
          swipe: {
            clean: false,
            ...(entry?.bin
              ? { binItemId: entry.bin, autoBinned: !!entry.auto_binned, reason: "Moved to the bin." }
              : { reason: "The item is no longer available." })
          }
        }
      const ref = yield* lib.ownedRef(userId, refId).pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
      if (!ref) return { ...effect, swipe: { clean: false, reason: "The item is no longer available." } }
      const [provenance] = yield* sql<{ manual: number; chat: string | null; fork: string | null; origin: string }>`
      SELECT h.origin, r.chat_id AS chat, r.fork_id AS fork,
        EXISTS(SELECT 1 FROM entity_revisions newer JOIN entity_revisions earlier ON earlier.id=${String(effect.undo.head)}
          WHERE newer.entity_id=h.entity_id AND newer.seq > earlier.seq AND newer.seq <= h.seq
            AND newer.origin='user'
            AND NOT EXISTS(SELECT 1 FROM change_reversals c WHERE c.head_after=newer.id AND c.head_before IS NOT c.head_after)
            AND NOT EXISTS(SELECT 1 FROM rollout_effects e WHERE e.undo_result_json IS NOT NULL AND json_extract(e.undo_result_json,'$.restoredHead')=newer.id)
        ) AS manual
      FROM entity_revisions h LEFT JOIN rollouts r ON r.id=CASE WHEN json_valid(h.origin_ref)
        THEN json_extract(h.origin_ref,'$.rollout') ELSE substr(h.origin_ref, 1, instr(h.origin_ref || ':', ':') - 1) END
      WHERE h.id=${ref.head_revision_id}`
      const [source] = yield* sql<{ chat: string; fork: string | null }>`
      SELECT chat_id AS chat, fork_id AS fork FROM rollouts WHERE id=${effect.rolloutId}`
      const remaining = effects.filter(standingForSwipe)
      const sameHead = yield* libraryUnchanged(sql, userId, effect, remaining)
      const editedBy = provenance?.manual
        ? "You edited this item since this reply."
        : provenance?.chat && provenance.chat !== source?.chat
          ? "Another chat's assistant edited this item."
          : provenance?.fork && provenance.fork !== source?.fork
            ? "An assistant on another branch edited this item."
            : provenance?.origin === "agent"
              ? "A later reply edited this item."
              : "This item changed since this reply."
      let reason = sameHead ? undefined : editedBy
      if (sameHead && effect.kind === "library.create") {
        const { names } = yield* itemUses(sql, userId, ref, madeBy(remaining))
        if (names.length > 0) reason = `Still in use: ${names.join(", ")}.`
        else {
          const checked = yield* checkedCreation(
            {
              sql,
              userId,
              creationEdits: remaining.filter((e) => e.kind === "library.revise" && e.targetId === effect.targetId)
            },
            effect
          ).pipe(Effect.catchTag(["EffectUndoRefused", "NotFound"], () => Effect.succeed(null)))
          if (!checked) reason = "The new item's properties or drafts changed since this reply."
        }
      }
      return {
        ...effect,
        swipe: {
          clean: reason === undefined,
          ...(reason === undefined ? {} : { reason }),
          head: ref.head_revision_id,
          rowVersion: ref.row_version,
          manualSince: !!provenance?.manual
        }
      }
    })
  )
})

/**
 * Refuses while a made card has other notes than those it came with, naming one added since: the
 * assistant's own to be undone first, unless its side chat is in the bin, where that can't be done.
 */
const checkedNotes = (ctx: Pick<UndoContext, "sql" | "userId">, card: string, active: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const live = yield* ctx.sql<{ id: string; label: string; made: number }>`SELECT e.id, r.label,
        EXISTS (SELECT 1 FROM rollout_effects x JOIN rollouts o ON o.id = x.rollout_id JOIN chats c ON c.id = o.chat_id
          WHERE x.target_kind = 'entity' AND x.target_id = e.id AND x.kind = 'library.create' AND x.undone_at IS NULL
            AND c.deleted_at IS NULL) AS made
      FROM entities e JOIN entity_refs r ON r.entity_id = e.id JOIN entity_revisions h ON h.id = r.head_revision_id
      WHERE e.owner_user_id = ${ctx.userId} AND e.kind = 'note' AND e.deleted_at IS NULL
        AND json_extract(h.doc_json, '$.owner.card') = ${card} ORDER BY made, e.id DESC`
    const [added] = live.filter((note) => !active.includes(note.id))
    if (added)
      return yield* refuse(
        added.made
          ? `Undo the note “${added.label}” first.`
          : `The note “${added.label}” was added to this card since. Move it to the bin first.`
      )
    if (live.length !== active.length)
      return yield* refuse("Notes on this card changed since; open its editor before undoing it.")
  })

const createUndoer: Undoer = {
  id: "library.create",
  unchanged: libraryUnchanged,
  run: (ctx, effect) =>
    Effect.gen(function* () {
      const lib = makeLibraryQueries(ctx.sql)
      const undo = effect.undo!
      const ref = yield* lib.ownedRef(ctx.userId, String(undo.refId))
      if (ref.entity_id !== effect.targetId) return yield* refuse()
      const siblings = yield* ctx.sql<EffectRow>`SELECT * FROM rollout_effects
        WHERE rollout_id = ${effect.rolloutId} AND tool_call_id = ${effect.toolCallId} AND kind = 'library.create'`
      const active = ((undo.notes ?? []) as ReadonlyArray<string>).filter(
        (id) => !siblings.some((row) => row.target_id === id && row.undone_at !== null)
      )
      // Before any question: moving the card to the bin anyway would not get past its notes.
      if (ref.kind === "card") yield* checkedNotes(ctx, effect.targetId, active)
      if (!ctx.binAnyway) {
        const uses = yield* itemUses(ctx.sql, ctx.userId, ref, ctx.apart)
        const changed = yield* checkedCreation(ctx, effect).pipe(
          Effect.as(null),
          Effect.catchTag("EffectUndoRefused", Effect.succeed)
        )
        if (changed || uses.names.length > 0)
          return yield* new EffectUndoRefused({
            message:
              changed?.message ??
              `Still in use: ${uses.names.join(", ")}. Use this item's Undo to confirm moving it to the bin.`,
            binConfirmation: { changed: changed !== null, chats: uses.chats, uses: uses.names }
          })
      }
      for (const id of ref.kind === "card" ? active : []) {
        const sibling = siblings.find((row) => row.target_id === id)
        if (!sibling) return yield* refuse()
        yield* checkedCreation(ctx, toRolloutEffect(sibling))
      }
      // Drafts moved by ForkCard are restored with their history intact. Refuse if either end
      // was typed on since the tool moved it. The copied drafts stay with the binned copy.
      const carries = (undo.carries ?? []) as Array<{
        id: string
        content: string
        base: string | null
        afterVersion: number
      }>
      for (const carry of carries) {
        const [row] = yield* ctx.sql<{
          target_id: string
          field: string
        }>`SELECT target_id, field FROM drafts WHERE id = ${carry.id} AND user_id = ${ctx.userId} AND row_version = ${carry.afterVersion}`
        if (!row) return yield* refuse("Unsaved source text changed since; restore it from its history.")
        const draft = yield* ctx.bin.drafts.find(
          ctx.userId,
          new DraftKey({ targetKind: "entity_field", targetId: row.target_id, field: row.field })
        )
        if (!draft) return yield* refuse()
        yield* ctx.bin.drafts
          .save({
            userId: ctx.userId,
            key: new DraftKey({ targetKind: "entity_field", targetId: draft.target_id, field: draft.field }),
            draftId: draft.id,
            content: carry.content,
            base: { rowVersion: draft.row_version, session: draft.session },
            baseRevision: carry.base,
            checkTarget: Effect.void
          })
          .pipe(Effect.catchTag("DraftTooLarge", () => Effect.fail(refuse())))
      }
      // Use the bin's ordinary delete, without capacity eviction: undo never purges history.
      return { binItemId: yield* ctx.bin.deleteEntity(ctx.userId, ref.entity_id) }
    })
}
// Older assistant revert recipes predate a flag that distinguishes them from other card edits.
const assistantRevert = (effect: RolloutEffect) =>
  typeof effect.undo?.reversalId === "string" || effect.title.startsWith("Reverted a change to the ")

const reviseUndoer: Undoer = {
  id: "library.revise",
  unchanged: libraryUnchanged,
  run: (ctx, effect) =>
    Effect.gen(function* () {
      const ref = yield* checkedRef(ctx, effect)
      const reverted = assistantRevert(effect)
      // Explicit user Undo restores the recorded document exactly, including its prior
      // approvals, and leaves active drafts alone. This is never tool-reachable approval.
      const change =
        effect.undo!.exactDocument === true || reverted
          ? yield* ctx.ops.EditRef({
              userId: ctx.userId,
              refId: ref.id as RefId,
              expectedRowVersion: ref.row_version,
              doc: yield* previousLibraryDocument(ctx.sql, ctx.userId, ref.id, String(effect.undo!.before)),
              message: "Undid a workshop edit",
              commitDraft: null
            })
          : yield* ctx.ops.RestoreRevision({
              userId: ctx.userId,
              refId: ref.id as RefId,
              revisionId: String(effect.undo!.before) as RevisionId,
              expectedRowVersion: ref.row_version,
              preserveDrafts: true
            })
      if (reverted)
        yield* recordAssistantRevertUndo(ctx.sql, ctx.userId, effect, ref.head_revision_id, change.ref.headRevisionId)
      return { restoredHead: change.ref.headRevisionId, restoredRowVersion: change.ref.rowVersion }
    })
}
const chatStamp = (sql: SqlClient.SqlClient, userId: UserId, chatId: string) =>
  sql<{
    stamp: string
  }>`SELECT json_array(c.title, c.status, c.title_source, c.cover_media_id, c.row_version, c.state_seq, c.active_leaf_slot_id, c.current_fork_id,
    (SELECT coalesce(json_group_array(json_array(id, updated_at, content, reasoning, status, deleted_at, hidden, starred, mark)), '[]')
      FROM (SELECT * FROM version_records WHERE slot_id IN (SELECT id FROM slots WHERE chat_id = c.id) ORDER BY id)),
    (SELECT coalesce(json_group_array(json_array(id, row_version, selected_version_id, context_excluded, deleted_at)), '[]')
      FROM (SELECT * FROM slots WHERE chat_id = c.id ORDER BY id)),
    (SELECT coalesce(json_group_array(json_array(id, row_version, tip_slot_id, deleted_at)), '[]')
      FROM (SELECT * FROM forks WHERE chat_id = c.id ORDER BY id)),
    (SELECT count(*) FROM state_events WHERE chat_id = c.id),
    (SELECT count(*) FROM fork_overrides WHERE chat_id = c.id),
    (SELECT coalesce(json_group_array(json_array(id, row_version)), '[]') FROM (SELECT id, row_version FROM drafts WHERE target_id = c.id ORDER BY id)),
    (SELECT count(*) FROM chat_pins WHERE chat_id = c.id)) AS stamp
    FROM chats c WHERE c.id = ${chatId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`

const chatUndoer: Undoer = {
  id: "chat.create",
  unchanged: Effect.fnUntraced(function* (sql, userId, effect) {
    const [chat] = yield* chatStamp(sql, userId, effect.targetId)
    return !!chat && chat.stamp === effect.undo!.stamp
  }),
  run: (ctx, effect) =>
    Effect.gen(function* () {
      const [chat] = yield* chatStamp(ctx.sql, ctx.userId, effect.targetId)
      if (!chat || chat.stamp !== effect.undo!.stamp) return yield* refuse()
      yield* ctx.bin.deleteChat(ctx.userId, effect.targetId)
      return {}
    })
}
const operationUndo: Undoer = {
  id: "chat.change",
  unchanged: (sql, userId, effect) =>
    Effect.gen(function* () {
      const recipe = effect.undo!
      if (typeof recipe.changesetId === "string") {
        const fork = yield* historyFork(sql, userId, String(recipe.chatId), String(recipe.forkId))
        const items = yield* sql<{
          target_kind: "version_replace" | "summary_revision" | "state_event"
          target_id: string
          after_json: string
        }>`SELECT target_kind,target_id,after_json FROM changeset_items WHERE changeset_id=${recipe.changesetId}`
        if (!items.length) return false
        for (const item of items) {
          const current = yield* historyCurrent(sql, fork, { kind: item.target_kind, targetId: item.target_id })
          const after = JSON.parse(item.after_json)
          if (current?.id !== after.id || current?.content !== after.content) return false
        }
        return true
      }
      const policy = operationPolicies.get(String(recipe.operation))
      if (!policy) return false
      const current = yield* policy.before(sql, userId, recipe.input as never)
      return operationSnapshotMatches(policy, current, recipe.next)
    }).pipe(Effect.orElseSucceed(() => false)),
  run: (ctx, effect) =>
    Effect.gen(function* () {
      const recipe = effect.undo!
      if (typeof recipe.changesetId === "string") {
        const result = yield* ctx.ops.UndoHistoryEdit({
          userId: ctx.userId,
          chatId: recipe.chatId as never,
          forkId: recipe.forkId as never,
          changesetId: recipe.changesetId
        })
        if (result.conflicts.length) return yield* refuse("Some history changed since. Open History edits to undo it.")
        return { undone: result.undone }
      }
      const policy = operationPolicies.get(String(recipe.operation))
      if (!policy) return yield* refuse("This operation no longer has an undo policy.")
      // A newer operation may have been undone through a fresh state write/revision.
      // Follow only exact recorded restore edges; an intervening user write still
      // fails the final policy proof, even if its visible value happens to be equal.
      const restored = yield* ctx.sql<{
        undo_json: string
        undo_result_json: string
      }>`SELECT undo_json, undo_result_json
        FROM rollout_effects WHERE target_kind = ${effect.targetKind} AND target_id = ${effect.targetId}
          AND undone_at IS NOT NULL AND undo_json IS NOT NULL AND undo_result_json IS NOT NULL`
      const undone = restored.map((row) => ({
        recipe: JSON.parse(row.undo_json),
        result: JSON.parse(row.undo_result_json)
      }))
      const edges = undone.filter(
        (edge) => edge.recipe.operation === recipe.operation && Object.hasOwn(edge.result, "restoredSnapshot")
      )
      const follows = policy.follows ?? isDeepStrictEqual
      const current = yield* policy.before(ctx.sql, ctx.userId, recipe.input as never)
      let expected = recipe.next
      // One that checks its own settings can be undone out of order, so what an Undo left may hold
      // a newer write: it reads the restores itself (`stands`).
      while (!policy.stands && !operationSnapshotMatches(policy, current, expected)) {
        const at = edges.findIndex((edge) => follows(edge.recipe.prior as never, expected as never))
        if (at < 0) break
        expected = edges.splice(at, 1)[0]!.result.restoredSnapshot
      }
      const [later] = policy.inOrder
        ? yield* ctx.sql`SELECT 1 FROM rollout_effects
            WHERE target_kind = ${effect.targetKind} AND target_id = ${effect.targetId} AND undone_at IS NULL
              AND created_at > ${effect.createdAt} AND json_extract(undo_json, '$.operation') = ${policy.id} LIMIT 1`
        : []
      if (later || !operationSnapshotMatches(policy, current, expected)) {
        // A chat's or a setting's change has no history to open.
        const settings = policy.kind === "chat.change" || policy.kind === "setting.set"
        // The assistant's other changes of it that still stand: what they left can be undone, too.
        const standing = (yield* ctx.sql<{
          undo_json: string
          created_at: number
          reachable: number
        }>`SELECT x.undo_json, x.created_at, c.deleted_at IS NULL AS reachable
          FROM rollout_effects x JOIN rollouts r ON r.id = x.rollout_id JOIN chats c ON c.id = r.chat_id
          WHERE x.target_kind = ${effect.targetKind} AND x.target_id = ${effect.targetId}
            AND x.undone_at IS NULL AND x.undo_json IS NOT NULL
            AND NOT (x.rollout_id = ${effect.rolloutId} AND x.tool_call_id = ${effect.toolCallId} AND x.seq = ${effect.seq})
          ORDER BY x.created_at, x.seq`).map((row) => ({
          recipe: JSON.parse(row.undo_json),
          result: null,
          later: row.created_at > effect.createdAt,
          reachable: row.reachable === 1
        }))
        if (!policy.stands) {
          let reached = expected
          let held = false
          // One in a deleted side chat can't be reached to undo it.
          let reachable = true
          for (const { recipe: later, later: after, reachable: here } of standing)
            if (
              policy.noun !== undefined &&
              later.operation === policy.id &&
              after &&
              operationSnapshotMatches(policy, later.prior, reached)
            ) {
              reached = later.next
              held = true
              reachable &&= here
            }
          if (held && reachable && operationSnapshotMatches(policy, current, reached))
            return yield* refuse(undoFirst(policy.noun!))
          return yield* refuse(
            policy.refusal
              ? yield* policy.refusal(ctx.sql, ctx.userId, recipe.input as never, current as never, expected as never)
              : settings
                ? "This was changed again since, so it can't be undone."
                : undefined
          )
        }
        yield* policy.stands(
          ctx.sql,
          ctx.userId,
          recipe.input as never,
          recipe.prior as never,
          recipe.next as never,
          [...undone, ...standing].filter(
            (other) => operationPolicies.get(String(other.recipe.operation))?.stands === policy.stands
          )
        )
        expected = current
      }
      const result = yield* policy
        .undo(
          ctx.sql,
          ctx.ops as OperationHandlers,
          ctx.userId,
          recipe.input as never,
          recipe.prior as never,
          expected as never,
          recipe.next as never
        )
        .pipe(
          // What it changed was just read, so what's missing is what it had before.
          Effect.mapError((error) =>
            (error as { readonly _tag?: string })._tag === "NotFound" && policy.kind !== "library.delete"
              ? refuse("What was there before is gone, so this can't be undone.")
              : error
          )
        )
      return {
        ...(result as Record<string, unknown>),
        restoredSnapshot: yield* policy.before(ctx.sql, ctx.userId, recipe.input as never)
      }
    }).pipe(
      Effect.mapError((error) =>
        refuse(
          (error as { readonly _tag?: string })._tag === "NotFound"
            ? effect.kind === "library.delete"
              ? "This is no longer in the bin, so it can't be restored."
              : "What this changed is gone, so it can't be undone."
            : (error instanceof Error && error.message) || "This change cannot be undone safely."
        )
      )
    )
}
export const rolloutUndoers = makeRegistry<Undoer>([
  createUndoer,
  backgroundUndo,
  {
    ...reviseUndoer,
    unchanged: (sql, userId, effect, effects) =>
      effect.undo?.operation
        ? operationUndo.unchanged!(sql, userId, effect, effects)
        : libraryUnchanged(sql, userId, effect, effects),
    run: (ctx, effect) => (effect.undo?.operation ? operationUndo.run(ctx, effect) : reviseUndoer.run(ctx, effect))
  },
  chatUndoer,
  operationUndo,
  { ...operationUndo, id: "setting.set" },
  { ...operationUndo, id: "library.delete" },
  { ...operationUndo, id: "reply.generate" },
  { ...operationUndo, id: "changeset.apply" },
  functionUndoer
])

/** A carried transcript includes all ancestors' successful changes. Revalidate their final
 * saved state in the reader worker; never replay a success after its undo or a user edit. */
export const continuityEffectsReason = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  rolloutId: string
) {
  const rows = yield* sql<EffectRow>`WITH RECURSIVE runs(id, parent_rollout_id) AS (
    SELECT id, parent_rollout_id FROM rollouts WHERE id = ${rolloutId}
    UNION
    SELECT r.id, r.parent_rollout_id FROM rollouts r JOIN runs p ON r.id = p.parent_rollout_id
  ) SELECT e.* FROM runs JOIN rollout_effects e ON e.rollout_id = runs.id`
  if (rows.some((e) => e.undone_at !== null))
    return "A previous change was undone, so this request was put together again from the messages."
  const changed =
    "The library or a chat changed after the previous run, so this request was put together again from the messages."
  const effects = rows.map(toRolloutEffect)
  for (const effect of effects) {
    const unchanged = rolloutUndoers.get(effect.kind)?.unchanged
    if (!effect.undo || !unchanged || !(yield* unchanged(sql, userId, effect, effects))) return changed
  }
  return null
})

export const makeWorkshopEffectHandlers = (ops: Operations, bin: Bin) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const lib = makeLibraryQueries(sql)
    const functions = makeFunctionWrites(sql, bin.drafts)
    const owned = (key: Key) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{
          chat_id: ChatId
          status: string
          chat_kind: string
          kind: string
        }>`SELECT r.chat_id, r.status, c.kind AS chat_kind, r.kind FROM rollouts r JOIN chats c ON c.id = r.chat_id
      WHERE r.id = ${key.rolloutId} AND c.owner_user_id = ${key.userId} AND r.kind = 'workshop' AND c.deleted_at IS NULL`
        if (!row) return yield* new NotFound({ entity: "workshop rollout", id: key.rolloutId })
        const profile = chatKinds.get(row.chat_kind)
        if (!profile?.allowsOutside || profile.rolloutKind !== row.kind)
          return yield* new NotFound({ entity: "workshop rollout", id: key.rolloutId })
        return row
      })
    /**
     * One effect's undo, inside the caller's transaction; one already undone stays as it is. `kept`:
     * the newer changes of its reply that Revert all couldn't take back.
     */
    const undoRow = (
      userId: UserId,
      row: EffectRow,
      binAnyway = false,
      recordUndo = true,
      kept: ReadonlyArray<RolloutEffect> = [],
      apart: ReadonlyArray<string> = []
    ) =>
      Effect.gen(function* () {
        if (row.kind.startsWith("plugin.")) return yield* refuse("Plugin file undo must run through the host.")
        // Files are on disk, outside SQLite: the files host puts them back (agent/tools/files.ts).
        if (row.kind.startsWith("file.")) return yield* refuse(FILE_UNDO_ON_HOST)
        if (row.undone_at !== null) return [toRolloutEffect(row)]
        const undoer = rolloutUndoers.get(row.kind)
        if (!undoer || row.undo_json === null)
          return yield* new EffectUndoRefused({ message: "This change cannot be undone here." })
        const user = row.kind === "library.create" ? yield* usedByKept(sql, toRolloutEffect(row), kept) : null
        if (user) return yield* refuse(`Another change that stays uses it: ${user.title}.`)
        const creationEdits =
          row.kind === "library.create"
            ? (yield* sql<EffectRow>`
          WITH reply AS (
            SELECT coalesce(spawned_by_rollout_id, id) AS id FROM rollouts WHERE id = ${row.rollout_id}
          )
          SELECT e.* FROM rollout_effects e JOIN rollouts r ON r.id = e.rollout_id CROSS JOIN reply
          WHERE (r.id = reply.id OR r.spawned_by_rollout_id = reply.id)
            AND e.target_kind = 'entity' AND e.target_id = ${row.target_id}
            AND e.kind = 'library.revise' AND e.undo_json IS NOT NULL AND e.undone_at IS NULL
          ORDER BY e.created_at DESC, e.rollout_id DESC, e.tool_call_id DESC, e.seq DESC
        `).map(toRolloutEffect)
            : []
        const undoResult = yield* undoer
          .run(
            { sql, userId, ops, bin, binAnyway: binAnyway && row.kind === "library.create", creationEdits, apart },
            toRolloutEffect(row)
          )
          .pipe(Effect.catchTag(["StaleWrite", "InvalidDocument", "RefOperationRefused"], () => Effect.fail(refuse())))
        if (!recordUndo) return [{ ...toRolloutEffect(row), undoResult }]
        const at = Math.max(Date.now(), row.created_at)
        yield* sql`UPDATE rollout_effects SET undone_at = ${at}, undo_result_json = ${JSON.stringify(undoResult)} WHERE rollout_id = ${row.rollout_id} AND tool_call_id = ${row.tool_call_id} AND seq = ${row.seq}`
        const done = [toRolloutEffect({ ...row, undone_at: at, undo_result_json: JSON.stringify(undoResult) })]
        for (const edit of creationEdits) {
          const undoneAt = Math.max(at, edit.createdAt)
          const undoResult = { binnedWithCreation: true }
          yield* sql`UPDATE rollout_effects SET undone_at = ${undoneAt}, undo_result_json = ${JSON.stringify(undoResult)}
            WHERE rollout_id = ${edit.rolloutId} AND tool_call_id = ${edit.toolCallId} AND seq = ${edit.seq}`
          done.push({ ...edit, undoneAt, undoResult })
        }
        return done
      })
    const receipted = <R, E>(
      key: Key,
      capability: string,
      body: Effect.Effect<
        {
          result: R
          effects: ReadonlyArray<
            Omit<RolloutEffect, "rolloutId" | "toolCallId" | "seq" | "undoResult" | "undoneAt" | "createdAt">
          >
        },
        E
      >
    ) =>
      Effect.gen(function* () {
        const rollout = yield* owned(key)
        const [receipt] = yield* sql<{
          result_json: string
        }>`SELECT result_json FROM rollout_receipts WHERE rollout_id = ${key.rolloutId} AND tool_call_id = ${key.toolCallId}`
        if (receipt) return JSON.parse(receipt.result_json) as R
        if (!["running", "created"].includes(rollout.status))
          return yield* new EffectUndoRefused({ message: "This workshop run is no longer running." })
        // Check the current permission in the same transaction as the change. An Off choice
        // or a new Ask-first choice in another tab cannot race the main-thread permit.
        const needsFiles = Boolean(
          (key.portrait && !key.portrait.fromMedia) || key.cardFileImport || key.backgroundFile
        )
        if (key.portrait || key.cardFileImport || key.backgroundFile || key.backgroundMedia) {
          yield* authorizePluginTool(sql, {
            userId: key.userId,
            rolloutId: key.rolloutId,
            toolCallId: key.toolCallId,
            capability,
            ...(needsFiles ? { requireFiles: true as const } : {}),
            requireApproval: key.cardFileImport !== undefined,
            ...(key.approvalDigest === undefined ? {} : { digest: key.approvalDigest })
          }).pipe(
            Effect.catchTag("ApprovalRefused", (error) =>
              Effect.fail(new EffectUndoRefused({ message: error.message }))
            )
          )
        } else {
          const grants = yield* sql<{ capability: string; mode: "off" | "ask" | "allow" }>`SELECT capability, mode
            FROM workshop_grants WHERE chat_id = (SELECT chat_id FROM rollouts WHERE id = ${key.rolloutId})
              AND owner_user_id = ${key.userId} AND target = '' AND (expires_at IS NULL OR expires_at > ${Date.now()})`
          const mode = resolveMode(
            { workshopCapabilities, capabilityDefaults },
            new Map(grants.map((g) => [g.capability, g.mode])),
            capability,
            "library"
          )
          if (mode === "off")
            return yield* new EffectUndoRefused({ message: "This capability is turned off in this workshop." })
          if (mode === "ask") {
            const [approval] = yield* sql`SELECT 1 FROM tool_approvals WHERE rollout_id = ${key.rolloutId}
              AND tool_call_id = ${key.toolCallId} AND capability = ${capability}
              AND digest = ${key.approvalDigest ?? null} AND status = 'used'`
            if (!approval)
              return yield* new EffectUndoRefused({ message: "This change needs a current approval. Ask again." })
          }
        }
        for (const expected of key.expectedRefs ?? []) {
          const ref = yield* lib.ownedRef(key.userId, expected.refId)
          if (
            ref.row_version !== expected.rowVersion ||
            ("archivedAt" in expected && ref.archived_at !== expected.archivedAt)
          )
            return yield* new EffectUndoRefused({
              message: "The saved item changed while waiting. Read it again before making this change."
            })
        }
        if (key.librarySight) {
          const subject = yield* lib.ownedRef(key.userId, key.librarySight.refId)
          if (key.refId !== subject.id) {
            if (key.refId === undefined || subject.kind !== "card")
              return yield* refuseOperation("The approved library item changed.")
            // edit_card_note takes its sight from the owning card.
            const note = yield* lib.ownedRef(key.userId, key.refId)
            const { owner } = yield* lib.loadDoc(note.head_revision_id)
            if (note.kind !== "note" || (owner as { card?: string } | undefined)?.card !== subject.entity_id)
              return yield* refuseOperation("The approved library item changed.")
          }
          const access = yield* libraryAccess(sql, {
            ...key.librarySight,
            userId: key.userId,
            chatId: rollout.chat_id,
            rolloutId: key.rolloutId
          })
          if (
            !access.inView.includes(subject.entity_id) &&
            libraryClassMode({ workshopCapabilities, capabilityDefaults }, access, classOfKind(subject.kind)) !==
              "allow"
          )
            return yield* refuseOperation("The workshop no longer has access to this library item.")
        }
        if (key.opened && key.opened.refIds.length > 0) {
          const access = yield* libraryAccess(sql, {
            ...key.opened,
            userId: key.userId,
            chatId: rollout.chat_id,
            rolloutId: key.rolloutId
          })
          for (const refId of key.opened.refIds) {
            const ref = yield* lib.ownedRef(key.userId, refId)
            if (
              !access.inView.includes(ref.entity_id) &&
              libraryClassMode({ workshopCapabilities, capabilityDefaults }, access, classOfKind(ref.kind)) !== "allow"
            )
              return yield* refuseOperation(
                "The workshop no longer has access to a library item this change uses or opens."
              )
          }
        }
        const [used] = yield* sql<{ n: number }>`SELECT count(*) AS n FROM rollout_receipts
          WHERE rollout_id = ${key.rolloutId} AND is_error = 0
            -- A script's own receipt is its result; the changes its calls made are counted themselves.
            AND tool_call_id NOT IN (SELECT receipt_id FROM script_runs WHERE rollout_id = ${key.rolloutId})`
        if (used!.n >= limits.calls)
          return yield* new EffectUndoRefused({
            message: `This run has reached its limit of ${limits.calls} changes. Start another turn to continue.`
          })
        const { result, effects } = yield* body
        const [recorded] = yield* sql<{
          n: number
        }>`SELECT count(*) AS n FROM rollout_effects WHERE rollout_id = ${key.rolloutId}`
        if (recorded!.n + effects.length > limits.effects)
          return yield* new EffectUndoRefused({
            message: `This run can change at most ${limits.effects} items. Start another turn to continue.`
          })
        const at = yield* nextReceiptTime(sql, key.rolloutId)
        yield* sql`INSERT INTO rollout_receipts ${sql.insert({ rollout_id: key.rolloutId, tool_call_id: key.toolCallId, result_json: JSON.stringify(result), created_at: at })}`
        for (const [seq, effect] of effects.entries())
          yield* sql`INSERT INTO rollout_effects ${sql.insert({ rollout_id: key.rolloutId, tool_call_id: key.toolCallId, seq, kind: effect.kind, target_kind: effect.targetKind, target_id: effect.targetId, title: effect.title, undo_json: effect.undo === null ? null : JSON.stringify(effect.undo), created_at: at })}`
        return result
      }).pipe(transaction(sql, "WorkshopEffect"))
    const recordPortrait = Effect.fnUntraced(function* (
      userId: UserId,
      portrait: NonNullable<Parameters<Handlers["AgentCreateEntity"]>[0]["portrait"]>
    ) {
      const addedBytes = yield* workshopMediaCharge(sql, userId, [portrait])
      if (addedBytes > portrait.maxAddedBytes)
        return yield* refuseOperation("Available Files storage changed while saving the portrait. Try again.")
      const avatar_media_id = yield* ops.RecordMessageImage({
        userId,
        media: portrait,
        verifiedImage: true
      })
      yield* markWorkshopMediaCharged(sql, userId, [portrait.sha256])
      return { avatar_media_id, addedBytes }
    })
    /** `forkId`: the branch a chat's own note was made on, where its row opens it. */
    const creation = (refId: RefId, forkId?: unknown) =>
      Effect.gen(function* () {
        const ref = (yield* lib.refsWhere("r.id = ?", [refId]))[0]!
        const [meta] = yield* sql<{
          archived_at: number | null
          tags: string
          lineage: string
          draftStamp: string
          chat: string | null
        }>`SELECT e.archived_at,
      (SELECT json_extract(doc_json, '$.owner.chat') FROM entity_revisions
        WHERE id = ${ref.head_revision_id} AND e.kind = 'note') AS chat,
      (SELECT coalesce(json_group_array(tag), '[]') FROM (SELECT tag FROM entity_tags WHERE entity_id = e.id ORDER BY tag)) AS tags,
      json_array(e.forked_from_entity_id, e.forked_from_revision_id, e.forked_in_chat_id, e.forked_at) AS lineage,
      (SELECT coalesce(json_group_array(json_array(id, row_version)), '[]') FROM (SELECT id, row_version FROM drafts WHERE target_kind = 'entity_field' AND target_id = ${refId} ORDER BY id)) AS draftStamp
      FROM entities e WHERE e.id = ${ref.entity_id}`
        const notes =
          ref.kind !== "card"
            ? []
            : yield* sql<{ id: string }>`SELECT e.id FROM entities e
          JOIN entity_refs r ON r.entity_id = e.id JOIN entity_revisions h ON h.id = r.head_revision_id
          WHERE e.owner_user_id = (SELECT owner_user_id FROM entities WHERE id = ${ref.entity_id})
            AND e.kind = 'note' AND e.deleted_at IS NULL AND json_extract(h.doc_json, '$.owner.card') = ${ref.entity_id}`
        return {
          kind: "library.create",
          targetKind: "entity",
          targetId: ref.entity_id,
          title: `Created the ${ref.kind} ${ref.label}`,
          undo: {
            refId,
            head: ref.head_revision_id,
            rowVersion: ref.row_version,
            archivedAt: meta!.archived_at,
            tags: meta!.tags,
            lineage: meta!.lineage,
            draftStamp: meta!.draftStamp,
            notes: notes.map((note) => note.id),
            ...(meta!.chat === null
              ? {}
              : { chatNote: { chatId: meta!.chat, ...(typeof forkId === "string" ? { forkId } : {}) } })
          }
        }
      })
    const binForSwipe = Effect.fnUntraced(function* (
      userId: UserId,
      effect: RolloutEffect,
      apart: ReadonlyArray<string>
    ) {
      const [row] = yield* sql<EffectRow>`SELECT * FROM rollout_effects WHERE rollout_id=${effect.rolloutId}
        AND tool_call_id=${effect.toolCallId} AND seq=${effect.seq} AND kind='library.create' AND undone_at IS NULL`
      if (!row) return yield* refuse("The created item is no longer available.")
      const [done] = yield* undoRow(userId, row, false, false, [], apart)
      const id = done?.undoResult?.binItemId
      if (typeof id !== "string") return yield* refuse("The new item could not be moved to the bin.")
      yield* sql`UPDATE bin_items SET origin_json=json_set(origin_json,'$.workshopSwipe',1) WHERE id=${id}`
      return id
    })
    const handlers = {
      AgentSetBackground: (input) =>
        receipted(
          {
            ...input,
            ...(input.imported
              ? input.imported.media.fromMedia
                ? { backgroundMedia: true as const }
                : { backgroundFile: true as const }
              : {})
          },
          "chats.setup",
          backgroundSetup(sql, input)
        ),

      RunWorkshopOperation: (input) =>
        Effect.gen(function* () {
          const policy = operationPolicies.get(input.operation)
          const creates = Object.hasOwn(creations, input.operation)
          if ((!policy && !creates) || input.capability !== (policy?.capability ?? creations[input.operation]))
            return yield* refuseOperation("This operation has no safe undo recipe, so it wasn't done.")
          const value = input.payload as Record<string, unknown>
          if (input.cardFileImport && (input.operation !== "ImportFile" || value?.kind !== "card"))
            return yield* refuseOperation("The card file import requires a character card.")
          const rpc = WriteOps.requests.get(input.operation as never)
          if ((!rpc && input.operation !== "SetAgentSetting") || !value || value.userId !== input.userId)
            return yield* refuseOperation("Invalid operation owner.")
          // The user's own choice (spec/JAVASCRIPT.md §3), so its write has no undo recipe either.
          if (
            input.operation === "ChangeGenerationDefaults" &&
            (value.change as { javaScript?: unknown } | undefined)?.javaScript !== undefined
          )
            return yield* refuseOperation("Only the user can change how agents call their tools.")
          const payload = yield* Schema.decodeUnknownEffect(
            rpc?.payloadSchema ??
              Schema.Struct({
                userId: Schema.String,
                key: Schema.String,
                value: Schema.Unknown,
                expectedRevision: Schema.Int
              })
          )(value).pipe(Effect.mapError(() => refuseOperation("Invalid operation arguments.")))
          const handler = (ops as unknown as Record<string, (input: unknown) => Effect.Effect<unknown, unknown>>)[
            input.operation
          ]
          return unwrapOperationResult(
            yield* receipted(
              input,
              input.capability,
              Effect.gen(function* () {
                const expected = input.expected as { payload?: Record<string, unknown>; proof?: unknown }
                const storyAt = (expected?.proof as { storyAt?: StoryAt } | undefined)?.storyAt
                let storyPosition: Effect.Success<ReturnType<typeof checkStoryWrite>> = undefined
                const chatTargets =
                  typeof value.chatId === "string"
                    ? [value.chatId]
                    : Array.isArray(value.chats)
                      ? value.chats.map((c: { chatId: string }) => c.chatId)
                      : Array.isArray(value.applications)
                        ? value.applications.map((c: { chatId: string }) => c.chatId)
                        : []
                for (const chatId of chatTargets) {
                  storyPosition = yield* checkStoryWrite(sql, input.userId, input.rolloutId, chatId, storyAt)
                  if (storyPosition) {
                    if (input.operation === "AddStateEvent" || input.operation === "AddStateEvents") {
                      value.displayEnd = false
                      ;(payload as Record<string, unknown>).displayEnd = false
                    }
                    if ("forkId" in value && value.forkId !== storyAt!.forkId)
                      return yield* refuseOperation("This change names another story branch.")
                    for (const field of ["slotId", "parentSlotId", "leaf"])
                      if (field in value && value[field] !== storyAt!.leafSlotId)
                        return yield* refuseOperation("This change must use the story tab’s position.")
                    if (
                      input.operation === "SendOrQueue" &&
                      (yield* displayEndOf(sql, chatId, storyPosition.fork)) !== storyAt!.leafSlotId
                    )
                      return yield* refuseOperation("Open the end of this branch before asking for a reply there.")
                  }
                }
                if (expected?.proof) {
                  const proof = expected.proof as {
                    storyAt?: StoryAt
                    chat?: { id: import("@dreamspan/shared/chat.ts").ChatId }
                    chats?: ReadonlyArray<{ id: import("@dreamspan/shared/chat.ts").ChatId }>
                    historyTargets?: ReadonlyArray<{ chatId: string; forkId: string }>
                    refs?: Array<{ refId: string; rowVersion: number; archivedAt?: number | null }>
                  }
                  for (const expectedRef of proof.refs ?? []) {
                    const current = yield* lib.ownedRef(input.userId, expectedRef.refId)
                    if (
                      current.row_version !== expectedRef.rowVersion ||
                      ("archivedAt" in expectedRef && current.archived_at !== expectedRef.archivedAt)
                    )
                      return yield* refuseOperation("The saved library item changed while waiting. Read it again.")
                  }
                  for (const chat of proof.chats ?? []) {
                    const current = yield* operationInfo(sql, { userId: input.userId, chatId: chat.id })
                    if (JSON.stringify(current.proof) !== JSON.stringify(chat))
                      return yield* refuseOperation(
                        "The saved chat changed while waiting. Read it again and ask again."
                      )
                  }
                  if (input.operation === "ApplyHistoryEdits" && proof.historyTargets) {
                    const applications = value.applications as ReadonlyArray<{ chatId: string; forkId: string }>
                    if (
                      applications.some(
                        (application) =>
                          !proof.historyTargets!.some(
                            (target) => target.chatId === application.chatId && target.forkId === application.forkId
                          )
                      )
                    )
                      return yield* refuseOperation(
                        "The saved history targets changed while waiting. Read them again and ask again."
                      )
                  }
                  const current = proof.chat
                    ? yield* operationInfo(sql, {
                        userId: input.userId,
                        chatId: proof.chat.id,
                        ...(proof.storyAt ? { storyAt: proof.storyAt } : {})
                      })
                    : null
                  if (proof.chat && JSON.stringify(current!.proof) !== JSON.stringify(proof.chat))
                    return yield* refuseOperation("The saved chat changed while waiting. Read it again and ask again.")
                }
                if (creates && input.operation === "AdoptRemoteCard") {
                  // The user's Add to my cards, with the same rule as a file the assistant imports:
                  // nothing in it grants a permission, and scripts and HTML stay off.
                  const file = value.file as Record<string, unknown>
                  const kind = adoptedKind(String(file.docJson))
                  const safe = yield* Effect.try({
                    try: () => {
                      const doc = JSON.parse(String(file.docJson)) as Doc
                      const ours = (doc.extensions as { dreamspan?: { skills?: unknown } } | undefined)?.dreamspan
                      if (ours?.skills !== undefined) return null
                      return encodeLibraryDoc(
                        safeAgentDocument(
                          kind,
                          {},
                          withHtmlApprovals(
                            {},
                            {
                              ...withoutGrantedAgentEdits(kind, {}, doc),
                              ...(kind === "lorebook" ? {} : { regex_approved: false })
                            }
                          )
                        )
                      )
                    },
                    catch: () => refuseOperation("This card can't be added here. Add it from its page.")
                  })
                  if (safe === null)
                    return yield* refuseOperation("This card carries its own skills. Add it from its page.")
                  const result = (yield* handler!({
                    ...(payload as object),
                    file: { ...file, docJson: safe.json, docHash: safe.hash, searchText: safe.searchText }
                  })) as { entityId: string; refId: RefId; existing: boolean }
                  // A card the user has from there already: nothing was added, so nothing to undo.
                  if (result.existing) return { result: pendingOperationResult(input.operation, result), effects: [] }
                  const first = yield* creation(result.refId)
                  const effects = [first]
                  for (const note of first.undo.notes) {
                    const [ref] = yield* sql<{ id: RefId }>`SELECT id FROM entity_refs WHERE entity_id = ${note}
                      ORDER BY id LIMIT 1`
                    effects.push(yield* creation(ref!.id))
                  }
                  return { result: pendingOperationResult(input.operation, result), effects }
                }
                if (creates) {
                  if (input.operation === "ForkWithDrafts" && value.moveDrafts !== false)
                    return yield* refuseOperation(
                      "Moving unsaved drafts cannot be undone by this tool. Set moveDrafts to false."
                    )
                  // These also write a note slot or a branch's revision, which binning the
                  // new note would not put back.
                  if (
                    (input.operation === "CreateSharedNote" && value.fromNoteRefId !== undefined) ||
                    (["CreateSharedNote", "CreateCardNote"].includes(input.operation) && value.chatNote !== undefined)
                  )
                    return yield* refuseOperation("Make this note from the note's own editor.")
                  // A file may only add a new entry here: a new version of an existing one
                  // merges into it and its followers, which binning a creation cannot undo. Its
                  // pictures come only from server code that stored them first: the card file
                  // tool's (agent/tools/cardFiles.ts); the text import has none.
                  if (
                    input.operation === "ImportFile" &&
                    (value.intoRefId !== null ||
                      value.replace !== undefined ||
                      value.stageMerge !== undefined ||
                      value.arrival !== undefined ||
                      value.recognized !== undefined ||
                      value.presetLorebooks !== undefined)
                  )
                    return yield* refuseOperation("Import this file from the library page.")
                  if (
                    input.operation === "ImportFile" &&
                    !input.cardFileImport &&
                    Array.isArray(value.media) &&
                    value.media.length > 0
                  )
                    return yield* refuseOperation("Use the card file import for files with pictures.")
                  // A file the assistant imports is its own writing: as with its edits, changed
                  // scripts and HTML stay off and nothing in it grants a permission.
                  let imported: Record<string, unknown> = {}
                  if (input.operation === "ImportFile") {
                    const kind = value.kind as EntityKind
                    const note = (json: unknown) =>
                      typeof json === "string"
                        ? JSON.stringify(withoutGrantedAgentEdits("note", {}, JSON.parse(json) as Doc))
                        : null
                    const safe = yield* Effect.try({
                      try: () => {
                        const file = JSON.parse(String(value.docJson)) as Doc
                        const ours = (file.extensions as { dreamspan?: { skills?: unknown } } | undefined)?.dreamspan
                        if (kind === "note" || ours?.skills !== undefined) return null
                        const whole = kind === "preset" ? (JSON.parse(encodeLibraryDoc(file).json) as Doc) : file
                        return encodeLibraryDoc(
                          safeAgentDocument(
                            kind,
                            {},
                            withHtmlApprovals(
                              {},
                              {
                                ...withoutGrantedAgentEdits(kind, {}, whole),
                                ...(kind === "lorebook" ? {} : { regex_approved: false })
                              }
                            )
                          )
                        )
                      },
                      catch: () => refuseOperation("This file can't be imported here. Import it from the library page.")
                    })
                    if (safe === null)
                      return yield* refuseOperation(
                        "This file is a note or a card with its own skills. Import it from the library page."
                      )
                    imported = {
                      docJson: safe.json,
                      docHash: safe.hash,
                      searchText: safe.searchText,
                      noteDocJson: note(value.noteDocJson),
                      ...(value.notesDocJson === undefined
                        ? {}
                        : { notesDocJson: (value.notesDocJson as ReadonlyArray<unknown>).map(note) })
                    }
                  }
                  const chargedMedia = input.cardFileImport
                    ? (payload as Parameters<Handlers["ImportFile"]>[0]).media
                    : []
                  const addedBytes = input.cardFileImport
                    ? yield* workshopMediaCharge(sql, input.userId, chargedMedia)
                    : 0
                  if (input.cardFileImport && addedBytes > input.cardFileImport.maxAddedBytes)
                    return yield* refuseOperation("Available Files storage changed while importing. Try again.")
                  const origin = `${input.rolloutId}:${input.toolCallId}`
                  const result = yield* handler!({
                    ...(payload as object),
                    ...imported,
                    ...(input.operation === "CreateEntity" ? { origin: "agent", originRef: origin } : {}),
                    ...(["CreateCardNote", "CreateChatNote", "CreateSharedNote"].includes(input.operation)
                      ? { agentOriginRef: origin }
                      : {})
                  })
                  const made = (
                    input.operation === "CreateEntity" || input.operation === "ImportFile"
                      ? (result as { ref: unknown }).ref
                      : result
                  ) as { id: RefId }
                  if (input.operation === "ImportFile" && (result as { created: boolean }).created !== true)
                    return yield* refuseOperation("Import this file from the library page.")
                  yield* markWorkshopMediaCharged(
                    sql,
                    input.userId,
                    chargedMedia.map((file) => file.sha256)
                  )
                  const first = yield* creation(made.id, value.forkId)
                  const effects = [first]
                  // A card's Undo answers for the notes that came with it (`createUndoer`).
                  for (const note of input.operation === "ImportFile" ? first.undo.notes : []) {
                    const [ref] = yield* sql<{ id: RefId }>`SELECT id FROM entity_refs WHERE entity_id = ${note}
                      ORDER BY id LIMIT 1`
                    effects.push(yield* creation(ref!.id))
                  }
                  return {
                    result: pendingOperationResult(
                      input.operation,
                      input.cardFileImport ? { ...(result as object), addedBytes } : result
                    ),
                    effects
                  }
                }
                if (input.operation === "SendOrQueue") {
                  const running = yield* sql`SELECT 1 FROM versions v JOIN slots s ON s.id = v.slot_id
              WHERE s.chat_id = ${String(value.chatId)} AND v.status = 'generating' AND v.deleted_at IS NULL`
                  if (running.length)
                    return yield* refuseOperation("That chat is writing a reply. Wait until it finishes.")
                }
                if (input.operation === "RestoreRevision") {
                  const ref = yield* lib.ownedRef(input.userId, String(value.refId))
                  const old = yield* lib.loadDoc(ref.head_revision_id)
                  const [revision] =
                    yield* sql`SELECT 1 FROM entity_revisions WHERE id = ${String(value.revisionId)} AND entity_id = ${ref.entity_id}`
                  if (!revision) return yield* new NotFound({ entity: "revision", id: String(value.revisionId) })
                  const next = yield* lib.loadDoc(String(value.revisionId))
                  // Content restores are sanitized below. Permission-only restores retain
                  // W6's explicit refusal rather than claiming to change a user's grant.
                  const presetPermissionChange =
                    ref.kind === "preset" &&
                    ((isDeepStrictEqual(old.regex, next.regex) &&
                      (next.regex_approved === true) !== (old.regex_approved === true)) ||
                      ([
                        "regex",
                        "prompts",
                        "order",
                        "utility_prompts",
                        "prefill",
                        "reply_sections",
                        "lorebooks",
                        "extensions",
                        "unsupported"
                      ].every((key) => isDeepStrictEqual(old[key], next[key])) &&
                        ["html_scripts_approved", "html_network_approved"].some(
                          (key) => (old[key] === true) !== (next[key] === true)
                        )))
                  if (
                    presetPermissionChange ||
                    (ref.kind !== "preset" &&
                      ref.kind !== "lorebook" &&
                      (!isDeepStrictEqual(withoutGrantedAgentEdits(ref.kind, old, next), next) ||
                        !isDeepStrictEqual(withoutGrantedAgentEdits(ref.kind, next, old), old) ||
                        !isDeepStrictEqual(withHtmlApprovals(old, next), next) ||
                        (next.regex_approved === true) !== (old.regex_approved === true)))
                  )
                    return yield* refuseOperation(
                      "Restoring this revision would change permissions. Restore it yourself from History."
                    )
                }
                const before = yield* policy!.before(sql, input.userId, value as never)
                if (input.operation === "UnlinkNote") {
                  const checked = (expected?.proof as { shared?: { entityId: string; revisionId: string | null } })
                    ?.shared
                  const slot = before as { ref: { head_revision_id: string } }
                  const doc = yield* lib.loadDoc(slot.ref.head_revision_id)
                  const link = typeof doc.link === "string" ? doc.link : null
                  const source = link === null ? null : yield* sharedNote(sql, input.userId, link)
                  if (
                    !checked ||
                    checked.entityId !== link ||
                    checked.revisionId !== (source?.head ?? null) ||
                    (source !== null && source.scope !== "global")
                  )
                    return yield* refuseOperation(
                      "The linked shared note changed. Read the note again before unlinking it."
                    )
                }
                let result: unknown
                if (input.operation === "SetAgentSetting") {
                  const entry = settingsRegistry.get(String(value.key))
                  if (
                    !entry?.agent ||
                    entry.scope !== "user" ||
                    USER_ONLY_SETTINGS.has(entry.id) ||
                    !entry.accepts(value.value)
                  )
                    return yield* refuseOperation("This setting is not agent-changeable, or its value is invalid.")
                  result = yield* writeSetting(
                    sql,
                    "user",
                    input.userId,
                    entry.id,
                    value.value,
                    Number(value.expectedRevision)
                  )
                } else if (input.operation === "RestoreRevision") {
                  const ref = yield* lib.ownedRef(input.userId, String(value.refId))
                  // Assistant restores are saved edits; unlike the user's History action,
                  // they must never settle or replace active drafts.
                  if (ref.kind === "preset" || ref.kind === "lorebook")
                    result = yield* ops.EditRef({
                      userId: input.userId,
                      refId: ref.id as RefId,
                      expectedRowVersion: Number(value.expectedRowVersion),
                      doc: safeAgentDocument(
                        ref.kind,
                        yield* lib.loadDoc(ref.head_revision_id),
                        yield* lib.loadDoc(String(value.revisionId))
                      ),
                      message:
                        agentMessage(typeof value.message === "string" ? value.message : undefined) ??
                        "Restored in the workshop",
                      commitDraft: null,
                      agentOriginRef: `${input.rolloutId}:${input.toolCallId}`
                    })
                  else result = yield* handler!(payload)
                } else if (input.operation === "DeleteEntity") {
                  // The bin's own delete, as Undo of a creation uses it: a tool's delete
                  // never pushes older items out of a full bin.
                  const itemId = yield* bin.deleteEntity(input.userId, String(value.entityId))
                  result = toBinItem(yield* bin.loadItem(input.userId, itemId))
                } else if (input.operation === "ReviseChatNote")
                  result = yield* handler!({
                    ...(payload as object),
                    message: "Edited in the workshop",
                    agentOriginRef: `${input.rolloutId}:${input.toolCallId}`
                  }).pipe(worded)
                else result = yield* handler!(payload)
                const after = yield* policy!.before(sql, input.userId, value as never)
                // Named as the change was made: what it names may be renamed later.
                const named = (expected?.proof as { title?: string } | undefined)?.title
                const label = named ?? policy!.title?.(value as never, after as never) ?? policy!.label
                // The position its row names, if the change is one branch's.
                const position = policy!.applies === "everywhere" ? undefined : storyPosition
                const from =
                  position && policy!.applies === "latest" ? displayLength(position.pieces) : (position?.upTo ?? 0)
                const priorRef = before as { ref?: { id: string; head_revision_id: string; row_version: number } }
                const nextRef = after as { ref?: { id: string; head_revision_id: string; row_version: number } }
                return {
                  result: pendingOperationResult(input.operation, result ?? null),
                  effects: [
                    {
                      kind: policy!.kind,
                      targetKind: policy!.targetKind,
                      targetId: policy!.target(value as never, after as never),
                      title: position ? `${label} · ${position.label} · from message ${from}` : label,
                      undo: {
                        operation: input.operation,
                        ...(position
                          ? {
                              storyAt,
                              storyScope: { branch: position.naming, first: from, last: from, from: true },
                              scopeTitle: label
                            }
                          : {}),
                        input: value,
                        prior: before,
                        next: after,
                        ...(policy!.kind === "library.revise"
                          ? {
                              refId: nextRef.ref!.id,
                              head: nextRef.ref!.head_revision_id,
                              rowVersion: nextRef.ref!.row_version,
                              before: priorRef.ref!.head_revision_id,
                              beforeRowVersion: priorRef.ref!.row_version
                            }
                          : {}),
                        // Open leads to the note once Undo has taken it back out of the bin.
                        ...(policy!.kind === "library.delete" ? { refId: (after as { refId: string }).refId } : {})
                      }
                    }
                  ]
                }
              })
            )
          ) as unknown
        }).pipe(
          Effect.mapError((error) =>
            error instanceof EffectUndoRefused || error instanceof NotFound || error instanceof InvalidDocument
              ? error
              : refuse(error instanceof Error ? error.message : "This operation could not be saved.")
          )
        ),
      AgentCreateEntity: (input) => {
        let addedBytes = 0
        return receipted(
          input,
          "library.write",
          Effect.gen(function* () {
            const valid = validateDoc(
              input.kind,
              withHtmlApprovals(
                {},
                {
                  ...withoutGrantedAgentEdits(
                    input.kind,
                    input.kind === "card" ? newCardDoc(input.label) : {},
                    input.doc
                  ),
                  regex_approved: false
                }
              )
            )
            if (!valid.ok) return yield* new InvalidDocument({ problems: valid.problems })
            const doc = { ...safeAgentDocument(input.kind, {}, valid.doc) }
            if (input.portrait) {
              const picture = yield* recordPortrait(input.userId, input.portrait)
              doc.avatar_media_id = picture.avatar_media_id
              addedBytes = picture.addedBytes
            }
            const { ref } = yield* ops.CreateEntity({
              userId: input.userId,
              kind: input.kind,
              label: input.label,
              subtitle: "",
              schemaVersion: Number(valid.doc.schema_version ?? 1),
              doc,
              origin: "agent",
              originRef: `${input.rolloutId}:${input.toolCallId}`,
              sourcePath: null,
              tags: input.tags
            })
            const message = agentMessage(input.message)
            if (message) yield* sql`UPDATE entity_revisions SET message = ${message} WHERE id = ${ref.headRevisionId}`
            return {
              result: JSON.stringify({ id: ref.id, entityId: ref.entityId, revision: ref.headRevisionId }),
              effects: [yield* creation(ref.id)]
            }
          })
        ).pipe(Effect.map((text) => ({ text, addedBytes })))
      },
      AgentChangeLibraryFunction: (input) =>
        receipted(
          input,
          "library.write",
          Effect.gen(function* () {
            const { userId, rolloutId, change } = input
            const { chat_id: chatId } = yield* owned(input)
            const mayOpen = (row: { readonly id: string; readonly head_revision_id: string }) =>
              mayOpenFunction(sql, { userId, chatId, rolloutId, sight: input.functionSight }, row)
            if (change._tag !== "Create" && !(yield* mayOpen(yield* functions.libraryRow(userId, change.functionId))))
              return yield* new EffectUndoRefused({
                message: "The workshop no longer has access to this library function."
              })
            if ("definition" in change) {
              const { name } = change.definition
              const taken = yield* functions.named(userId, name, change._tag === "Create" ? null : change.functionId)
              // Said without what the user's other function is: the assistant hasn't been let to look.
              if (taken && !(yield* mayOpen(taken)))
                return yield* new FunctionRefused({
                  reason: "name_conflict",
                  message: `"${name}" can't be used as a name in the library. Pick another name.`
                })
            }
            return yield* functions.agentLibraryChange(userId, change, `${rolloutId}:${input.toolCallId}`)
          })
        ),
      AgentReviseEntity: (input) => {
        let addedBytes = 0
        return receipted(
          input,
          "library.write",
          Effect.gen(function* () {
            const before = yield* lib.ownedRef(input.userId, input.refId)
            const doc = { ...input.doc }
            if (input.portrait) {
              const picture = yield* recordPortrait(input.userId, input.portrait)
              doc.avatar_media_id = picture.avatar_media_id
              delete doc.avatar_crop
              addedBytes = picture.addedBytes
            }
            const change = yield* ops.EditRef({
              userId: input.userId,
              refId: input.refId,
              doc,
              expectedRowVersion: input.expectedRowVersion,
              message: agentMessage(input.message) ?? "Edited in the workshop",
              commitDraft: null,
              agentOriginRef: `${input.rolloutId}:${input.toolCallId}`
            })
            return {
              result: JSON.stringify({ id: change.ref.id, revision: change.ref.headRevisionId }),
              effects:
                change.ref.headRevisionId === before.head_revision_id
                  ? []
                  : [
                      {
                        kind: "library.revise",
                        targetKind: "entity",
                        targetId: before.entity_id,
                        title: `Edited the ${before.kind} ${before.label}`,
                        undo: {
                          refId: before.id,
                          before: before.head_revision_id,
                          exactDocument: before.kind === "preset" || before.kind === "lorebook",
                          archivedAt: before.archived_at,
                          beforeRowVersion: before.row_version,
                          head: change.ref.headRevisionId,
                          rowVersion: change.ref.rowVersion
                        }
                      }
                    ]
            }
          })
        ).pipe(Effect.map((text) => ({ text, addedBytes })))
      },
      AgentRevertRevision: (input) =>
        receipted(
          input,
          "library.write",
          Effect.gen(function* () {
            const before = yield* lib.ownedRef(input.userId, input.refId)
            const { plan, selected, covered, chatId } = yield* revisionReversal(
              sql,
              input.rolloutId,
              before,
              input.revisionId,
              input.fields
            )
            if (before.kind === "card" && selected.some((field) => unitPath(field)[0] === "character_book")) {
              const access = input.librarySight
                ? yield* libraryAccess(sql, {
                    ...input.librarySight,
                    userId: input.userId,
                    chatId,
                    rolloutId: input.rolloutId
                  })
                : null
              if (
                access === null ||
                (!access.inView.includes(before.entity_id) &&
                  libraryClassMode({ workshopCapabilities, capabilityDefaults }, access, "library.lorebooks") !==
                    "allow")
              )
                return yield* refuseOperation("The workshop no longer has access to this card's lorebook.")
            }
            const unchanged = {
              result: JSON.stringify({ reverted: false, note: "That change has nothing left to take back." }),
              effects: []
            }
            const conflictValue = (field: string, value: unknown) => {
              if (before.kind !== "card" || unitPath(field)[0] !== "extensions") return value ?? null
              return field === CARD_SKILLS_UNIT ? null : (visibleDoc("card", { extensions: value }).extensions ?? null)
            }
            if (plan.conflicts.length > 0)
              return {
                ...unchanged,
                result: JSON.stringify({
                  reverted: false,
                  note: "Nothing was written: these fields were changed since in the same places. Edit them yourself if they should change.",
                  conflicts: plan.conflicts.map((c) => ({
                    field: unitName(c.field),
                    now: conflictValue(c.field, c.now),
                    before_the_change: conflictValue(c.field, c.before)
                  }))
                })
              }
            if (plan.doc === null || plan.fields.length === 0) return unchanged
            const head = yield* lib.loadDoc(before.head_revision_id)
            const valid = validateAgentDocument(before.kind, head, plan.doc)
            if (!valid.ok) return yield* new InvalidDocument({ problems: valid.problems })
            const change = yield* ops.EditRef({
              userId: input.userId,
              refId: input.refId,
              doc: plan.doc,
              expectedRowVersion: before.row_version,
              message: agentMessage(input.message) ?? "Reverted a change",
              commitDraft: null,
              agentOriginRef: `${input.rolloutId}:${input.toolCallId}`
            })
            if (change.ref.headRevisionId === before.head_revision_id) return unchanged
            const saved = yield* lib.loadDoc(change.ref.headRevisionId)
            const fields = [...new Set([...plan.fields, ...changedUnits(head, saved)])]
            const reversalId = yield* insertReversal(sql, {
              userId: input.userId,
              chatId,
              targetKind: "entity",
              targetId: before.entity_id,
              label: change.ref.label,
              action: "revert",
              reversesId: null,
              headBefore: before.head_revision_id,
              headAfter: change.ref.headRevisionId,
              plan: { fields, before: valuesOfUnits(head, fields), after: valuesOfUnits(saved, fields) },
              effects: covered
            })
            return {
              result: JSON.stringify({
                reverted: true,
                id: change.ref.id,
                revision: change.ref.headRevisionId,
                fields: fields.map(unitName)
              }),
              effects: [
                {
                  kind: "library.revise",
                  targetKind: "entity",
                  targetId: before.entity_id,
                  title: `Reverted a change to the ${before.kind} ${before.label}`,
                  undo: {
                    refId: before.id,
                    before: before.head_revision_id,
                    exactDocument: true,
                    reversalId,
                    archivedAt: before.archived_at,
                    beforeRowVersion: before.row_version,
                    head: change.ref.headRevisionId,
                    rowVersion: change.ref.rowVersion
                  }
                }
              ]
            }
          })
        ),
      AgentCloneCard: (input) =>
        receipted(
          input,
          "library.write",
          Effect.gen(function* () {
            const source = yield* lib.ownedRef(input.userId, input.refId)
            const old = yield* sql<{
              id: string
              content: string
              base_revision: string | null
              row_version: number
            }>`SELECT id, content, base_revision, row_version FROM drafts WHERE user_id = ${input.userId} AND target_kind = 'entity_field' AND status = 'active'
        AND target_id IN (SELECT r.id FROM entity_refs r JOIN entities e ON e.id = r.entity_id JOIN entity_revisions h ON h.id = r.head_revision_id
          WHERE e.owner_user_id = ${input.userId} AND (e.id = ${source.entity_id} OR (e.kind = 'note' AND json_extract(h.doc_json, '$.owner.card') = ${source.entity_id})))`
            const { message: given, ...fork } = input
            const ref = yield* ops.ForkCard(fork)
            const message = agentMessage(given)
            if (message) yield* sql`UPDATE entity_revisions SET message = ${message} WHERE id = ${ref.headRevisionId}`
            const made = yield* sql<{
              id: RefId
              entity_id: string
            }>`SELECT r.id, r.entity_id FROM entity_refs r JOIN entities e ON e.id = r.entity_id JOIN entity_revisions h ON h.id = r.head_revision_id WHERE e.owner_user_id = ${input.userId}
        AND (e.id = ${ref.entityId} OR (e.kind = 'note' AND json_extract(h.doc_json, '$.owner.card') = ${ref.entityId})) ORDER BY e.kind = 'card' DESC, e.id`
            const effects = []
            for (const row of made) {
              effects.push(yield* creation(row.id))
            }
            const carries = []
            for (const draft of old) {
              const [now] = yield* sql<{ row_version: number }>`SELECT row_version FROM drafts WHERE id = ${draft.id}`
              if (now && now.row_version !== draft.row_version)
                carries.push({
                  id: draft.id,
                  content: draft.content,
                  base: draft.base_revision,
                  afterVersion: now.row_version
                })
            }
            if (effects[0]) Object.assign(effects[0].undo, { carries })
            return {
              result: JSON.stringify({ id: ref.id, entityId: ref.entityId, revision: ref.headRevisionId }),
              effects
            }
          })
        ),
      AgentStartChat: (input) =>
        receipted(
          input,
          "chats.setup",
          Effect.gen(function* () {
            // The cast is the call's own argument; the greetings are the cards' own, as many and as
            // long as the cards hold, exactly as the library's start would post them.
            if (input.cards.length > limits.castCards || input.greeters.length > limits.castCards)
              return yield* new EffectUndoRefused({
                message: `A chat set up here can have at most ${limits.castCards} cards. Start this chat from the library instead.`
              })
            const chat = yield* ops.StartGreetingChat(input)
            let binding: {
              connection: import("@dreamspan/shared/providers.ts").ConnectionId
              model: import("@dreamspan/shared/providers.ts").ModelId
            } | null = null
            if (input.model !== null) {
              const [row] = yield* sql<{
                connection_id: import("@dreamspan/shared/providers.ts").ConnectionId
              }>`SELECT m.connection_id FROM models m JOIN connections c ON c.id = m.connection_id WHERE m.id = ${input.model} AND c.owner_user_id = ${input.userId} AND c.deleted_at IS NULL`
              if (!row) return yield* new NotFound({ entity: "model", id: input.model })
              binding = { connection: row.connection_id, model: input.model }
            }
            const events = [
              ...(input.preset === null ? [] : [{ key: "preset.binding" as const, value: { ref: input.preset } }]),
              ...(binding === null ? [] : [{ key: "model.binding" as const, value: binding }])
            ]
            if (events.length)
              yield* ops.AddStateEvents({ userId: input.userId, chatId: chat.id, slotId: null, data: events })
            const [stamp] = yield* chatStamp(sql, input.userId, chat.id)
            return {
              result: JSON.stringify({ chatId: chat.id }),
              effects: [
                {
                  kind: "chat.create",
                  targetKind: "chat",
                  targetId: chat.id,
                  title: `Started the chat ${chat.title}`,
                  undo: { stamp: stamp!.stamp }
                }
              ]
            }
          })
        ),
      CompletePluginUndo: (input) =>
        Effect.gen(function* () {
          yield* owned(input)
          const [row] =
            yield* sql<EffectRow>`SELECT * FROM rollout_effects WHERE rollout_id = ${input.rolloutId} AND tool_call_id = ${input.toolCallId} AND seq = ${input.seq}`
          if (!row || !row.kind.startsWith("plugin.")) return yield* refuse("That plugin change is unavailable.")
          if (row.undone_at === null)
            yield* sql`UPDATE rollout_effects SET undone_at = ${Date.now()}, undo_result_json = ${JSON.stringify(input.result)}
            WHERE rollout_id = ${input.rolloutId} AND tool_call_id = ${input.toolCallId} AND seq = ${input.seq}`
          const [done] =
            yield* sql<EffectRow>`SELECT * FROM rollout_effects WHERE rollout_id = ${input.rolloutId} AND tool_call_id = ${input.toolCallId} AND seq = ${input.seq}`
          return toRolloutEffect(done!)
        }).pipe(transaction(sql, "CompletePluginUndo")),
      UndoRolloutEffect: (input) =>
        Effect.gen(function* () {
          yield* owned(input)
          const [row] =
            yield* sql<EffectRow>`SELECT * FROM rollout_effects WHERE rollout_id = ${input.rolloutId} AND tool_call_id = ${input.toolCallId} AND seq = ${input.seq}`
          if (!row)
            return yield* new NotFound({
              entity: "rollout effect",
              id: `${input.rolloutId}:${input.toolCallId}:${input.seq}`
            })
          const kept: Array<RolloutEffect> = []
          for (const key of input.kept ?? []) {
            yield* owned({ ...key, userId: input.userId })
            const [one] =
              yield* sql<EffectRow>`SELECT * FROM rollout_effects WHERE rollout_id = ${key.rolloutId} AND tool_call_id = ${key.toolCallId} AND seq = ${key.seq}`
            if (one) kept.push(toRolloutEffect(one))
          }
          return (yield* undoRow(input.userId, row, input.binAnyway === true, true, kept))[0]!
        }).pipe(transaction(sql, "UndoRolloutEffect")),
      // "Revert all of this reply": one transaction, newest change first. Each undo runs in its own
      // savepoint, so a refused one leaves nothing half done, and the rest go on: an older change
      // a kept newer one built on is refused by its own check of what it changed, and an item one
      // still uses by `usedByKept`.
      UndoRolloutEffects: (input) =>
        Effect.gen(function* () {
          yield* owned({ userId: input.userId, rolloutId: input.rolloutId, toolCallId: "" })
          const [inChat] =
            yield* sql`SELECT 1 FROM rollouts WHERE id = ${input.rolloutId} AND chat_id = ${input.chatId}`
          if (!inChat) return yield* new NotFound({ entity: "workshop rollout", id: input.rolloutId })
          // The reply's own changes and its subagents' (spec/SUBAGENTS.md §8), newest first.
          const rows = yield* sql<EffectRow>`SELECT * FROM rollout_effects
            WHERE (rollout_id = ${input.rolloutId}
                OR rollout_id IN (SELECT id FROM rollouts WHERE spawned_by_rollout_id = ${input.rolloutId}))
              AND undone_at IS NULL
            ORDER BY created_at DESC, rollout_id DESC, tool_call_id DESC, seq DESC`
          const groups = groupCreationUndos(
            rows,
            (row) => row.target_id,
            (row) => JSON.parse(row.undo_json ?? "{}").operation !== undefined
          )
          const completed = new Map<string, RolloutEffect>()
          const key = (rollout: string, call: string, seq: number) => JSON.stringify([rollout, call, seq])
          const undone = () =>
            rows.flatMap((row) => {
              const done = completed.get(key(row.rollout_id, row.tool_call_id, row.seq))
              return done ? [done] : []
            })
          const refused: Array<{ effect: RolloutEffect; reason: string }> = []
          for (const { effect: row } of groups) {
            const kept = refused.map((one) => one.effect)
            const outcome = yield* sql.withTransaction(undoRow(input.userId, row, false, true, kept)).pipe(
              Effect.map((effect) => ({ effect }) as const),
              Effect.catchTag(["EffectUndoRefused", "NotFound"], (error) =>
                Effect.succeed({
                  reason: error._tag === "NotFound" ? "What it changed is gone." : (error as EffectUndoRefused).message
                } as const)
              )
            )
            if ("effect" in outcome) {
              for (const effect of outcome.effect)
                completed.set(key(effect.rolloutId, effect.toolCallId, effect.seq), effect)
              continue
            }
            refused.push({ effect: toRolloutEffect(row), reason: outcome.reason })
          }
          return { undone: undone(), refused }
        }).pipe(transaction(sql, "UndoRolloutEffects"))
    } satisfies Pick<
      Handlers,
      | "RunWorkshopOperation"
      | "AgentCreateEntity"
      | "AgentChangeLibraryFunction"
      | "AgentSetBackground"
      | "AgentReviseEntity"
      | "AgentCloneCard"
      | "AgentRevertRevision"
      | "AgentStartChat"
      | "CompletePluginUndo"
      | "UndoRolloutEffect"
      | "UndoRolloutEffects"
    >
    return { handlers, binForSwipe }
  })
