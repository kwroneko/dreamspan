// The stored-function writes (spec/JAVASCRIPT.md §9; ops.ts, FunctionWriteOps). A revision is
// immutable. A branch's functions are `function.*` state events naming exact revisions, so forks,
// swipes and restores follow the state graph; the library's current revisions are rows. Every
// change names the revision it replaces, checked in the transaction that replaces it.
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { canonicalJson } from "@dreamspan/shared/editing.ts"
import {
  type AgentLibraryFunctionChange,
  type BranchFunctionChange,
  FunctionChanged,
  type FunctionDefinition,
  type FunctionId,
  FunctionRefused,
  type FunctionRevisionId,
  functionUses,
  type LibraryFunctionChange,
  MAX_BRANCH_ATTACHMENTS,
  MAX_BRANCH_FUNCTIONS,
  MAX_BRANCH_SIGNATURE_BYTES,
  MAX_LIBRARY_FUNCTIONS
} from "@dreamspan/shared/functions.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import type { StateEventData } from "@dreamspan/shared/state.ts"
import { EffectUndoRefused, type RolloutEffect } from "@dreamspan/shared/workshopApi.ts"
import { Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import type { Bin } from "./bin.ts"
import {
  type Branch,
  type LibraryRow,
  makeFunctionQueries,
  toDefinition,
  toFrozen,
  toLibraryFunction
} from "./functions.ts"
import { makeGraphWrites } from "./graphWrites.ts"
import { NotFound, type WriteOps } from "./ops.ts"
import { effectRef, rolloutTarget } from "./rolloutEffects.ts"
import { transaction } from "./tx.ts"

type By = { readonly origin: "user" | "agent"; readonly ref: string | null }
const USER: By = { origin: "user", ref: null }

const refuse = (reason: FunctionRefused["reason"], message: string, currentRevision?: string | null) =>
  new FunctionRefused({ reason, message, ...(currentRevision === undefined ? {} : { currentRevision }) })

/** The caller must have read what it replaces: `current` is the revision in force, null when there is none. */
const checkExpected = (name: string, expected: string | null, current: string | null) =>
  expected === current
    ? Effect.void
    : Effect.fail(
        current === null
          ? refuse("missing", `There is no function "${name}" here. Save it with expectedRevision null.`, null)
          : expected === null
            ? refuse("exists", `A function "${name}" exists already. Read it, then give its revision.`, current)
            : refuse("stale", `"${name}" changed since that revision. Read it again before changing it.`, current)
      )

/** What the model reads of a change, and so the call's receipt: a replay rebuilds the rest from it. */
const Answer = Schema.fromJsonString(
  Schema.Struct({
    action: FunctionChanged.fields.action,
    name: Schema.String,
    revision: FunctionChanged.fields.revisionId,
    previousRevision: FunctionChanged.fields.previousRevisionId,
    callable: Schema.Boolean
  })
)
const decodeAnswer = Schema.decodeUnknownOption(Answer)
const answerText = (changed: FunctionChanged) =>
  JSON.stringify({
    action: changed.action,
    name: changed.name,
    revision: changed.revisionId,
    previousRevision: changed.previousRevisionId,
    callable: changed.binding !== null
  } satisfies typeof Answer.Type)

/** A library function's standing, which an undo compares and puts back. */
interface Standing {
  readonly head: string
  readonly archived: boolean
  readonly deleted: boolean
}
const standing = (row: LibraryRow): Standing => ({
  head: row.head_revision_id,
  archived: row.archived_at !== null,
  deleted: row.deleted_at !== null
})
const sameStanding = (a: Standing, b: Standing) =>
  a.head === b.head && a.archived === b.archived && a.deleted === b.deleted

export const makeFunctionWrites = (sql: SqlClient.SqlClient, drafts: Bin["drafts"]) => {
  const graph = makeGraphWrites(sql, drafts, false, true)
  const { revisions, revisionOf, libraryRow, branchAt } = makeFunctionQueries(sql)

  const insertRevision = Effect.fnUntraced(function* (
    functionId: string,
    definition: FunctionDefinition,
    by: By,
    from: { readonly parent?: string | null; readonly copied?: string; readonly message?: string } = {},
    id: string = uuidv7()
  ) {
    yield* sql`INSERT INTO js_function_revisions ${sql.insert({
      id,
      function_id: functionId,
      parent_revision_id: from.parent ?? null,
      copied_from_revision_id: from.copied ?? null,
      name: definition.name,
      description: definition.description,
      group_name: definition.group ?? null,
      parameters_json: JSON.stringify(definition.parameters),
      result_json: definition.result === undefined ? null : JSON.stringify(definition.result),
      requires_json: definition.requires === undefined ? null : JSON.stringify(definition.requires),
      uses_json: JSON.stringify(functionUses(definition)),
      source_bytes: Buffer.byteLength(definition.body, "utf8"),
      origin: by.origin,
      origin_ref: by.ref,
      message: from.message ?? null,
      created_at: Date.now(),
      body: definition.body
    })}`
    return id
  })

  const sameAs = (functionId: string, revisionId: string, definition: FunctionDefinition) =>
    Effect.map(
      revisionOf(functionId, revisionId),
      (row) => canonicalJson(toDefinition(row, row.body)) === canonicalJson(definition)
    )

  // --- A branch's own functions, and what is attached to it

  /** Room for one more callable name: how many there are, and their signatures together. */
  const checkRoom = (branch: Branch, name: string, bytes: number) =>
    Effect.gen(function* () {
      const others = [...branch.functions].filter(([other, one]) => other !== name && one.status !== "removed")
      if (others.length >= MAX_BRANCH_FUNCTIONS)
        return yield* refuse("limit", `A branch holds at most ${MAX_BRANCH_FUNCTIONS} functions. Remove some first.`)
      let total = bytes
      for (const [, one] of others) {
        const row = one.status === "active" ? branch.rows.get(one.revision) : undefined
        if (row) total += signatureBytes(row)
      }
      if (total > MAX_BRANCH_SIGNATURE_BYTES)
        return yield* refuse("limit", "This branch's function descriptions and schemas are full. Archive some first.")
    })
  const signatureBytes = (row: { description: string; parameters_json: string; result_json: string | null }) =>
    Buffer.byteLength(row.description) +
    Buffer.byteLength(row.parameters_json) +
    Buffer.byteLength(row.result_json ?? "")

  const changeBranch = Effect.fnUntraced(function* (
    userId: UserId,
    at: {
      readonly chatId: ChatId
      readonly forkId: ForkId | null
      readonly slotId?: SlotId
      readonly versionId?: VersionId
    },
    change: BranchFunctionChange,
    by: By
  ) {
    const branch = yield* branchAt(userId, at)
    const write = (data: StateEventData, versionId: VersionId | null = at.versionId ?? null) =>
      graph.insertStateEvent(
        userId,
        at.chatId,
        branch.slotId,
        versionId,
        null,
        data,
        branch.forkId,
        by.origin === "agent" ? { origin: "rollout", ref: by.ref } : { origin: "user", ref: null }
      )
    const answer = (
      action: FunctionChanged["action"],
      name: string,
      revisionId: string | null,
      previous: string | null,
      source: "local" | "attached" | null
    ) =>
      Effect.gen(function* () {
        const row = source === null ? undefined : (yield* revisions([revisionId!])).get(revisionId!)
        return {
          action,
          name,
          revisionId: revisionId as FunctionRevisionId | null,
          previousRevisionId: previous as FunctionRevisionId | null,
          binding: row === undefined ? null : toFrozen(row, name, source!)
        } satisfies FunctionChanged
      })

    if (change._tag === "Attach" || change._tag === "Detach") {
      const { alias, agent, expectedRevision } = change
      const same = branch.attachments.filter((one) => one.alias === alias)
      const pinned = same.find((one) => one.agent === agent)
      yield* checkExpected(alias, expectedRevision, pinned?.revision ?? null)
      if (change._tag === "Detach") {
        yield* write({ key: "function.detach", value: { alias, agent } })
        return yield* answer("detached", alias, null, pinned!.revision, null)
      }
      const { functionId, revisionId } = change
      // One agent would have the name twice: its own attachment and everyone's.
      if (same.some((one) => one !== pinned && (one.agent === null || agent === null)))
        return yield* refuse("name_conflict", `Another function is attached as "${alias}". Detach it or pick a name.`)
      const local = branch.functions.get(alias)
      if (local !== undefined && local.status !== "removed")
        return yield* refuse("name_conflict", `This chat has its own function "${alias}". Pick another name.`)
      const original = yield* libraryRow(userId, functionId)
      if (original.deleted_at !== null) return yield* new NotFound({ entity: "function", id: functionId })
      yield* revisionOf(functionId, revisionId)
      if (pinned?.function === functionId && pinned.revision === revisionId)
        return yield* answer("unchanged", alias, revisionId, revisionId, "attached")
      if (pinned === undefined && branch.attachments.length >= MAX_BRANCH_ATTACHMENTS)
        return yield* refuse("limit", `At most ${MAX_BRANCH_ATTACHMENTS} functions can be attached.`)
      yield* write({ key: "function.attach", value: { alias, function: functionId, revision: revisionId, agent } })
      return yield* answer("attached", alias, revisionId, pinned?.revision ?? null, "attached")
    }

    const name = change._tag === "Save" ? change.definition.name : change.name
    const held = branch.functions.get(name)
    const current = held === undefined || held.status === "removed" ? null : held.revision
    yield* checkExpected(name, change.expectedRevision, current)
    // What a swipe of this message made or changed, the user changes in that swipe: another swipe
    // never had it. A name set anywhere else changes at the message, as every user's change does.
    const writeName = (data: StateEventData) => write(data, at.versionId ?? branch.setHere.get(name) ?? null)
    const checkAlias = Effect.suspend(() =>
      branch.attachments.some((one) => one.alias === name)
        ? Effect.fail(refuse("name_conflict", `A library function is attached as "${name}". Pick another name.`))
        : Effect.void
    )
    switch (change._tag) {
      case "Save": {
        const { definition } = change
        yield* checkAlias
        if (held?.status === "archived")
          return yield* refuse("archived", `"${name}" is archived. Take it out of the archive first.`, current)
        if (held && current !== null && (yield* sameAs(held.function, current, definition)))
          return yield* answer("unchanged", name, current, current, "local")
        yield* checkRoom(
          branch,
          name,
          signatureBytes({
            description: definition.description,
            parameters_json: JSON.stringify(definition.parameters),
            result_json: definition.result === undefined ? null : JSON.stringify(definition.result)
          })
        )
        // A removed name's new function goes on with its history on this branch.
        const functionId = held?.function ?? uuidv7()
        if (held === undefined) {
          const now = Date.now()
          yield* sql`INSERT INTO js_functions ${sql.insert({
            id: functionId,
            owner_user_id: userId,
            chat_id: at.chatId,
            name,
            head_revision_id: null,
            created_at: now,
            updated_at: now
          })}`
        }
        const revision = yield* insertRevision(functionId, definition, by, { parent: held?.revision ?? null })
        yield* writeName({
          key: "function.bind",
          value: { name, function: functionId as FunctionId, revision: revision as FunctionRevisionId }
        })
        return yield* answer(current === null ? "created" : "updated", name, revision, current, "local")
      }
      case "Remove":
        yield* writeName({ key: "function.remove", value: { name } })
        return yield* answer("removed", name, null, current, null)
      case "Archive": {
        const { archived } = change
        if ((held!.status === "archived") === archived)
          return yield* answer("unchanged", name, current, current, archived ? null : "local")
        if (!archived) {
          yield* checkAlias
          yield* checkRoom(branch, name, signatureBytes(branch.rows.get(current!)!))
        }
        yield* writeName({ key: "function.archive", value: { name, archived } })
        return yield* answer(archived ? "archived" : "unarchived", name, current, current, archived ? null : "local")
      }
      case "Restore": {
        yield* checkAlias
        const earlier = branch.had.get(name)?.find((one) => one.revision === change.revisionId)
        if (earlier === undefined) return yield* new NotFound({ entity: "function revision", id: change.revisionId })
        if (held!.status === "active" && current === earlier.revision)
          return yield* answer("unchanged", name, current, current, "local")
        yield* checkRoom(branch, name, signatureBytes(yield* revisionOf(earlier.function, earlier.revision)))
        yield* writeName({
          key: "function.bind",
          value: {
            name,
            function: earlier.function as FunctionId,
            revision: earlier.revision as FunctionRevisionId
          }
        })
        return yield* answer("restored", name, earlier.revision, current, "local")
      }
    }
  })

  // --- The user's library

  /** A live entry's name is the user's once. */
  const checkFree = (userId: UserId, name: string, except: string | null = null) =>
    Effect.gen(function* () {
      const [taken] = yield* sql<{ head_revision_id: string }>`SELECT head_revision_id FROM js_functions
        WHERE owner_user_id = ${userId} AND chat_id IS NULL AND deleted_at IS NULL AND name = ${name}
          AND id IS NOT ${except}`
      if (taken)
        return yield* refuse("exists", `Your library has a function "${name}" already.`, taken.head_revision_id)
    })
  const setLibrary = (
    id: string,
    set: Partial<Record<"name" | "head_revision_id", string>> & {
      readonly archived_at?: number | null
      readonly deleted_at?: number | null
    }
  ) => sql`UPDATE js_functions SET ${sql.update({ ...set, updated_at: Date.now() })} WHERE id = ${id}`

  const createLibrary = Effect.fnUntraced(function* (
    userId: UserId,
    definition: FunctionDefinition,
    by: By,
    copied?: string
  ) {
    yield* checkFree(userId, definition.name)
    const [count] = yield* sql<{ n: number }>`SELECT count(*) AS n FROM js_functions
      WHERE owner_user_id = ${userId} AND chat_id IS NULL AND deleted_at IS NULL`
    if (count!.n >= MAX_LIBRARY_FUNCTIONS)
      return yield* refuse("limit", `The library holds at most ${MAX_LIBRARY_FUNCTIONS} functions.`)
    const id = uuidv7()
    const head = uuidv7()
    const now = Date.now()
    yield* sql`INSERT INTO js_functions ${sql.insert({
      id,
      owner_user_id: userId,
      chat_id: null,
      name: definition.name,
      head_revision_id: head,
      created_at: now,
      updated_at: now
    })}`
    yield* insertRevision(id, definition, by, copied === undefined ? {} : { copied }, head)
    return id
  })

  const reviseLibrary = Effect.fnUntraced(function* (
    userId: UserId,
    row: LibraryRow,
    definition: FunctionDefinition,
    by: By,
    from: { readonly copied?: string; readonly message?: string } = {}
  ) {
    if (yield* sameAs(row.id, row.head_revision_id, definition)) return
    yield* checkFree(userId, definition.name, row.id)
    const revision = yield* insertRevision(row.id, definition, by, { ...from, parent: row.head_revision_id })
    yield* setLibrary(row.id, { name: definition.name, head_revision_id: revision })
  })

  /** Makes the change and says which entry it was, and how that stood before (null: it's new). */
  const changeLibrary = Effect.fnUntraced(function* (
    userId: UserId,
    change: LibraryFunctionChange | AgentLibraryFunctionChange,
    by: By
  ) {
    const live = (functionId: string, expected: string) =>
      Effect.gen(function* () {
        const row = yield* libraryRow(userId, functionId)
        if (row.deleted_at !== null) return yield* new NotFound({ entity: "function", id: functionId })
        yield* checkExpected(row.name, expected, row.head_revision_id)
        return row
      })
    switch (change._tag) {
      case "Create":
        return { id: yield* createLibrary(userId, change.definition, by), before: null }
      case "Revise": {
        const row = yield* live(change.functionId, change.expectedRevision)
        yield* reviseLibrary(
          userId,
          row,
          change.definition,
          by,
          change.message === undefined ? {} : { message: change.message.replace(/\p{Cc}+/gu, " ").trim() }
        )
        return { id: row.id, before: standing(row) }
      }
      case "SetArchived": {
        const row = yield* live(change.functionId, change.expectedRevision)
        if ((row.archived_at !== null) !== change.archived)
          yield* setLibrary(row.id, { archived_at: change.archived ? Date.now() : null })
        return { id: row.id, before: standing(row) }
      }
      case "Duplicate": {
        const row = yield* libraryRow(userId, change.functionId)
        if (row.deleted_at !== null) return yield* new NotFound({ entity: "function", id: change.functionId })
        const source = yield* revisionOf(row.id, change.revisionId)
        const definition = { ...toDefinition(source, source.body), name: change.name }
        return { id: yield* createLibrary(userId, definition, by, source.id), before: null }
      }
      case "Publish": {
        const branch = yield* branchAt(userId, { chatId: change.chatId, forkId: change.forkId })
        const had = branch.had.get(change.name)?.find((one) => one.revision === change.revisionId)
        if (had === undefined) return yield* new NotFound({ entity: "function revision", id: change.revisionId })
        const source = yield* revisionOf(had.function, had.revision)
        const definition = { ...toDefinition(source, source.body), name: change.as }
        if (change.into === undefined)
          return { id: yield* createLibrary(userId, definition, by, source.id), before: null }
        const row = yield* live(change.into.functionId, change.into.expectedRevision)
        yield* reviseLibrary(userId, row, definition, by, { copied: source.id })
        return { id: row.id, before: standing(row) }
      }
      case "RestoreRevision": {
        const row = yield* live(change.functionId, change.expectedRevision)
        const earlier = yield* revisionOf(row.id, change.revisionId)
        yield* checkFree(userId, earlier.name, row.id)
        yield* setLibrary(row.id, { name: earlier.name, head_revision_id: earlier.id })
        return { id: row.id, before: standing(row) }
      }
      case "Delete": {
        const row = yield* live(change.functionId, change.expectedRevision)
        yield* setLibrary(row.id, { deleted_at: Date.now() })
        return { id: row.id, before: standing(row) }
      }
      case "Undelete": {
        const row = yield* libraryRow(userId, change.functionId)
        if (row.deleted_at !== null) {
          yield* checkFree(userId, row.name, row.id)
          yield* setLibrary(row.id, { deleted_at: null })
        }
        return { id: row.id, before: standing(row) }
      }
      case "Purge": {
        const row = yield* libraryRow(userId, change.functionId)
        if (row.deleted_at === null) return yield* refuse("invalid", `Delete "${row.name}" before erasing it for good.`)
        yield* sql`DELETE FROM js_functions WHERE id = ${row.id}`
        return { id: null, before: standing(row) }
      }
    }
  })

  const libraryFunction = (userId: UserId, id: string) =>
    Effect.gen(function* () {
      const row = yield* libraryRow(userId, id)
      return toLibraryFunction(row, yield* revisionOf(id, row.head_revision_id))
    })

  /** A workshop's change, for `receipted` (workshopEffects.ts): what the model reads, and its undo. */
  const agentLibraryChange = Effect.fnUntraced(function* (
    userId: UserId,
    change: AgentLibraryFunctionChange,
    ref: string
  ) {
    const { id, before } = yield* changeLibrary(userId, change, { origin: "agent", ref })
    const row = yield* libraryRow(userId, id!)
    const after = standing(row)
    const unchanged = before !== null && sameStanding(before, after)
    const did =
      before === null ? "Created" : before.head !== after.head ? "Edited" : after.archived ? "Archived" : "Unarchived"
    return {
      result: JSON.stringify({
        id,
        name: row.name,
        revision: row.head_revision_id,
        ...(unchanged ? { unchanged } : {})
      }),
      effects: unchanged
        ? []
        : [
            {
              kind: "function.change",
              targetKind: "function",
              targetId: row.id,
              title: `${did} the function ${row.name}`,
              undo: { before, after }
            }
          ]
    }
  })

  const handlers = {
    ChangeBranchFunction: ({ userId, chatId, forkId, change }) =>
      changeBranch(userId, { chatId, forkId }, change, USER).pipe(transaction(sql, "ChangeBranchFunction")),

    ApplyFunctionEffect: ({ userId, rolloutId, toolCallId, change }) =>
      Effect.gen(function* () {
        const target = yield* rolloutTarget(sql, userId, rolloutId)
        const [receipt] = yield* sql<{ readonly result_json: string }>`
          SELECT result_json FROM rollout_receipts WHERE rollout_id = ${rolloutId} AND tool_call_id = ${toolCallId}`
        if (receipt) {
          const text: unknown = JSON.parse(receipt.result_json)
          const first = decodeAnswer(text)
          if (first._tag === "None")
            return yield* refuse("invalid", "This call id already belongs to another tool's result.")
          const { action, name, revision, previousRevision, callable } = first.value
          const row = callable && revision !== null ? (yield* revisions([revision])).get(revision) : undefined
          return {
            text: text as string,
            changed: {
              action,
              name,
              revisionId: revision,
              previousRevisionId: previousRevision,
              binding: row === undefined ? null : toFrozen(row, name, "local")
            },
            replayed: true
          }
        }
        if (target.status !== "running" && target.status !== "created")
          return yield* new NotFound({ entity: "running rollout", id: rolloutId })
        // A story's helper only reads (agent/subagents.ts), whatever tool it was offered.
        if (target.role === "subagent" && chatKinds.get(target.chat_kind)?.allowsOutside !== true)
          return yield* refuse("read_only", "A story's helper can read functions, not change them.")
        const ref = effectRef(rolloutId, toolCallId)
        const changed = yield* changeBranch(
          userId,
          {
            chatId: target.chat_id as ChatId,
            forkId: target.fork_id as ForkId | null,
            slotId: target.slot_id as SlotId,
            versionId: target.version_id as VersionId
          },
          change,
          { origin: "agent", ref }
        )
        const text = answerText(changed)
        yield* sql`INSERT INTO rollout_receipts ${sql.insert({
          rollout_id: rolloutId,
          tool_call_id: toolCallId,
          result_json: JSON.stringify(text),
          created_at: Date.now()
        })}`
        return { text, changed, replayed: false }
      }).pipe(transaction(sql, "ApplyFunctionEffect")),

    ChangeLibraryFunction: ({ userId, change }) =>
      Effect.gen(function* () {
        const { id } = yield* changeLibrary(userId, change, USER)
        return id === null ? null : yield* libraryFunction(userId, id)
      }).pipe(transaction(sql, "ChangeLibraryFunction"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>

  return { handlers, agentLibraryChange }
}

const recipe = (effect: RolloutEffect) =>
  effect.undo as unknown as { readonly before: Standing | null; readonly after: Standing }

/** By time, then as every list of effects breaks a tie. */
const inOrder = (a: RolloutEffect, b: RolloutEffect) =>
  a.createdAt - b.createdAt || compare(a.rolloutId, b.rolloutId) || compare(a.toolCallId, b.toolCallId) || a.seq - b.seq
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Undo of a workshop's library change: puts back how the entry stood, unless it changed since. */
export const functionUndoer = {
  id: "function.change",
  /**
   * Whether the entry stands as this change and the run's later ones to it left it, each starting
   * where the one before ended: anyone else's change in between or since breaks the chain. In
   * order, since taking a function out of the archive brings back a standing it had before.
   */
  unchanged: (sql: SqlClient.SqlClient, userId: UserId, effect: RolloutEffect, effects: ReadonlyArray<RolloutEffect>) =>
    makeFunctionQueries(sql)
      .libraryRow(userId, effect.targetId)
      .pipe(
        Effect.map((row) => {
          let left = recipe(effect).after
          const later = effects.filter(
            (one) =>
              one.kind === effect.kind &&
              one.targetId === effect.targetId &&
              one.undo !== null &&
              inOrder(one, effect) > 0
          )
          for (const { before, after } of later.sort(inOrder).map(recipe)) {
            if (before === null || !sameStanding(before, left)) return false
            left = after
          }
          return sameStanding(standing(row), left)
        }),
        Effect.catchTag("NotFound", () => Effect.succeed(false))
      ),
  run: (ctx: { readonly sql: SqlClient.SqlClient; readonly userId: UserId }, effect: RolloutEffect) =>
    Effect.gen(function* () {
      const { sql, userId } = ctx
      const queries = makeFunctionQueries(sql)
      const row = yield* queries.libraryRow(userId, effect.targetId)
      const { before, after } = recipe(effect)
      if (!sameStanding(standing(row), after))
        return yield* new EffectUndoRefused({
          message: "This function changed since; open its history before undoing this change."
        })
      const now = Date.now()
      if (before === null) {
        yield* sql`UPDATE js_functions SET deleted_at = ${now}, updated_at = ${now} WHERE id = ${row.id}`
        return { deleted: true }
      }
      const { name } = yield* queries.revisionOf(row.id, before.head)
      const [taken] = yield* sql`SELECT 1 FROM js_functions WHERE owner_user_id = ${userId} AND chat_id IS NULL
        AND deleted_at IS NULL AND name = ${name} AND id <> ${row.id}`
      if (taken)
        return yield* new EffectUndoRefused({ message: `Another function is called "${name}" now; rename it first.` })
      yield* sql`UPDATE js_functions SET name = ${name}, head_revision_id = ${before.head},
        archived_at = ${before.archived ? now : null}, updated_at = ${now} WHERE id = ${row.id}`
      return { restoredRevision: before.head }
    })
}
