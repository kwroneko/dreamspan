import { historyFork } from "./historyShared.ts"
import { onForkPath } from "./forks.ts"
import { generatingIn, slotDeletedIn, writeOverride } from "./forkState.ts"
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
// Worker-only undo policies for operation exposures. No non-database work in a transaction.
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { makeRegistry } from "@dreamspan/shared/registry.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { User } from "@dreamspan/shared/domain.ts"
import type { ChatId, SlotId, ForkId } from "@dreamspan/shared/chat.ts"
import { type ChatState, type FoldableEvent, foldState } from "@dreamspan/shared/state.ts"
import { settingsRegistry, readSetting, USER_ONLY_SETTINGS, writeSetting } from "./settings.ts"
import { displayEndOf } from "./displayPath.ts"
import { originalCards, stateEventsThrough, stateWritesThrough } from "./stateRead.ts"
import { NotFound, RefOperationRefused, type WriteOps } from "./ops.ts"
import type { Rpc } from "effect/rpc"
import type { OpsOf } from "./opsOf.ts"
import type { Doc, RefId, RevisionId } from "@dreamspan/shared/library.ts"
import { docHash } from "./documents.ts"
import { entityDraftTarget } from "@dreamspan/shared/drafts.ts"
import { noteHere } from "./noteAt.ts"
import type { StoredStateEventData } from "@dreamspan/shared/state.ts"
import { EffectUndoRefused } from "@dreamspan/shared/workshopApi.ts"
import { makeLibraryQueries } from "./library.ts"
import {
  DEFAULT_LCM,
  DEFAULT_MODEL,
  DEFAULT_PERSONA,
  DEFAULT_PRESET,
  DEFAULT_THINKING,
  DEFAULT_WORKFLOW,
  orderProblem
} from "./generationSettings.ts"
import { checkStateReferences } from "./stateRefs.ts"
import { defaultUses, lockedTo } from "./itemUses.ts"

export const refuseOperation = (message: string) => new EffectUndoRefused({ message })
/** A library operation's own refusal, as the one an operation or its Undo gives. */
export const worded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.mapError(effect, (error) => (error instanceof RefOperationRefused ? refuseOperation(error.reason) : error))
type Handlers = Parameters<typeof WriteOps.of>[0]
type WriteRpc<K> = Extract<OpsOf<typeof WriteOps>, { readonly _tag: K }>
type Input<K extends keyof Handlers> = Rpc.Payload<WriteRpc<K>>
export type OperationHandlers = {
  [K in keyof Handlers]: (input: Input<K>) => Effect.Effect<Rpc.Success<WriteRpc<K>>, unknown>
}
interface Policy<I, B> {
  readonly id: string
  readonly capability: string
  readonly label: string
  /** What this change is, where the policy covers several; the label otherwise. */
  readonly title?: (input: I, after: B) => string
  /**
   * Where in the story the change applies from, as its row says: the position it was made at
   * (`position`, the default), its branch's latest message, or no one branch (`everywhere`).
   */
  readonly applies?: "position" | "latest" | "everywhere"
  readonly kind: string
  readonly targetKind: string
  readonly target: (input: I, after: B) => string
  readonly before: (sql: SqlClient.SqlClient, userId: UserId, input: I) => Effect.Effect<B, unknown>
  /** Compare saved target state; a policy may exclude metadata that ordinary use updates. */
  readonly matches?: (current: B, expected: B) => boolean
  /**
   * Whether Undo may still put the earlier state back though the target isn't as the change left it:
   * a chat's whole setup changes with anything done there. Fails with the reason. Absent: it may not.
   * `others`: the assistant's other changes of the same target, under this check too.
   */
  readonly stands?: (
    sql: SqlClient.SqlClient,
    userId: UserId,
    input: I,
    before: B,
    after: B,
    others: ReadonlyArray<OtherChange>
  ) => Effect.Effect<void, unknown>
  /** What Undo calls a change like this one, where a later one has to be undone first. */
  readonly noun?: string
  /** Whether a later change began where this one ended; absent: when their snapshots are the same. */
  readonly follows?: (prior: B, after: B) => boolean
  /** Its value alone can't tell a newer write: a later change of the same thing that stands counts as one. */
  readonly inOrder?: boolean
  /** Why Undo is refused, for the user, where the policy can tell. */
  readonly refusal?: (
    sql: SqlClient.SqlClient,
    userId: UserId,
    input: I,
    current: B,
    after: B
  ) => Effect.Effect<string, unknown>
  readonly undo: (
    sql: SqlClient.SqlClient,
    ops: OperationHandlers,
    userId: UserId,
    input: I,
    before: B,
    /** The state now, as it was checked. */
    after: B,
    /** The state as the change left it. */
    made: B
  ) => Effect.Effect<unknown, unknown>
}
/** Another change of the assistant's to the same target: its recipe, and what its Undo left; null while it stands. */
export interface OtherChange {
  readonly recipe: Readonly<Record<string, unknown>>
  readonly result: Readonly<Record<string, unknown>> | null
  /** Made after the change that is being undone. */
  readonly later?: boolean
  /** Its side chat isn't deleted, so the user can still find it there and undo it. */
  readonly reachable?: boolean
}
const NEWER_STAYS = "This was changed again since, so the newer choice stays."
const WENT_ON = "The story has gone on since. Change it back in the chat instead."
/** Said only where undoing the assistant's own later changes lets this one be undone. */
export const undoFirst = (noun: string) => `Undo the later ${noun} first.`
// Each policy stays typed. Only the heterogeneous registry erases its input and snapshot types.
export type OperationPolicy = Policy<never, never>
const policy = <I, B>(entry: Policy<I, B>): OperationPolicy => entry as unknown as OperationPolicy
export const operationSnapshotMatches = (entry: OperationPolicy, current: unknown, expected: unknown) =>
  entry.matches
    ? entry.matches(current as never, expected as never)
    : JSON.stringify(current) === JSON.stringify(expected)
interface ChatSnapshot {
  id: ChatId
  title: string
  kind: string
  title_source: string
  row_version: number
  state_seq: number
  current_fork_id: ForkId | null
  active_leaf_slot_id: SlotId | null
}
const snapshotChat = (sql: SqlClient.SqlClient, userId: UserId, chatId: string) =>
  Effect.gen(function* () {
    const [row] =
      yield* sql<ChatSnapshot>`SELECT id, title, kind, title_source, row_version, state_seq, current_fork_id, active_leaf_slot_id
    FROM chats WHERE id = ${chatId} AND owner_user_id = ${userId} AND deleted_at IS NULL`
    if (!row) return yield* new NotFound({ entity: "chat", id: chatId })
    return row
  })
const settingRows = (sql: SqlClient.SqlClient, userId: UserId, keys: readonly string[]) =>
  Effect.forEach(keys, (key) => readSetting(sql, "user", userId, key).pipe(Effect.map((row) => ({ key, ...row }))))
type SettingRows = Effect.Success<ReturnType<typeof settingRows>>
/** By the settings a change kept: one recorded before a setting was kept has no row for it. */
const settingsMatch = (current: SettingRows, expected: SettingRows) =>
  expected.every((row) => JSON.stringify(current.find((r) => r.key === row.key)) === JSON.stringify(row))
type SettingRow = SettingRows[number]
type Fields = Readonly<Record<string, unknown>>
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
/** Settings that hold several defaults, each chosen by itself: the summaries' fields, and each kind's kept thinking. */
const SEVERAL: ReadonlySet<string> = new Set([DEFAULT_LCM, DEFAULT_THINKING])
const fieldsOf = (row: SettingRow | undefined) => (row?.value ?? {}) as Fields
const rowOf = (rows: SettingRows, key: string) => rows.find((row) => row.key === key)
/** One default a change wrote: a setting, or a field of one that holds several. */
interface Written {
  readonly key: string
  readonly field: string | null
}
const written = (before: SettingRows, after: SettingRows): ReadonlyArray<Written> =>
  before.flatMap((prior): ReadonlyArray<Written> => {
    const { key } = prior
    const next = rowOf(after, key)
    if (next === undefined || next.revision === prior.revision) return []
    if (!SEVERAL.has(key)) return [{ key, field: null }]
    const [was, is] = [fieldsOf(prior), fieldsOf(next)]
    return [...new Set([...Object.keys(was), ...Object.keys(is)])]
      .filter((field) => !same(was[field], is[field]))
      .map((field) => ({ key, field }))
  })
/** A setting as saved, with its revision; a field of one by its value, the only thing that is kept of it. */
const valueIn = (rows: SettingRows, { key, field }: Written) =>
  field === null ? rowOf(rows, key) : (fieldsOf(rowOf(rows, key))[field] ?? null)
const defaultNouns: Readonly<Record<string, string>> = {
  [DEFAULT_PERSONA]: "default persona change",
  [DEFAULT_MODEL]: "default model change",
  [DEFAULT_PRESET]: "default preset change",
  [DEFAULT_WORKFLOW]: "default workflow change",
  [DEFAULT_LCM]: "summary settings change",
  [DEFAULT_THINKING]: "kept thinking change"
}
/**
 * A change of settings can be undone while each one it wrote is as it left it, whatever else was
 * chosen since. It follows the assistant's own later changes of the same one from there: undone, they
 * are out of the way; one that still stands has to be undone first, where it can be; anything else is the user's.
 */
const settingsStand = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  _input: unknown,
  before: SettingRows,
  after: SettingRows,
  others: ReadonlyArray<OtherChange>
) =>
  Effect.gen(function* () {
    const now = yield* settingRows(
      sql,
      userId,
      after.map((row) => row.key)
    )
    let first: string | undefined
    for (const one of written(before, after)) {
      const { key } = one
      const from = rowOf(after, key)!.revision
      const later = others.flatMap(({ recipe, result, reachable }) => {
        const [prior, next] = [recipe.prior as SettingRows, recipe.next as SettingRows]
        const left = result === null ? next : (result.restoredSnapshot as SettingRows | undefined)
        if (!left || !written(prior, next).some((other) => same(other, one))) return []
        if (rowOf(prior, key)!.revision < from) return []
        return [{ prior: valueIn(prior, one), left: valueIn(left, one), stands: result === null, reachable }]
      })
      let expected = valueIn(after, one)
      let held = false
      for (;;) {
        const at = later.findIndex((change) => same(change.prior, expected))
        if (at < 0) break
        const [change] = later.splice(at, 1)
        expected = change!.left
        if (!change!.stands) continue
        held = true
        if (!change!.reachable) return yield* refuseOperation(NEWER_STAYS)
      }
      if (!same(expected, valueIn(now, one)) || later.some((change) => change.stands))
        return yield* refuseOperation(NEWER_STAYS)
      if (held) first ??= undoFirst(defaultNouns[key] ?? "settings change")
    }
    if (first !== undefined) return yield* refuseOperation(first)
  })
const restoreSettings = (sql: SqlClient.SqlClient, userId: UserId, before: SettingRows, after: SettingRows) =>
  Effect.gen(function* () {
    const changed = written(before, after)
    for (const row of before) {
      const { key } = row
      const next = rowOf(after, key)
      if (next === undefined || next.revision === row.revision) continue
      const current = { key, ...(yield* readSetting(sql, "user", userId, key)) }
      let value = row.value
      // Others of its fields were chosen since: only its own go back.
      if (SEVERAL.has(key) && !same(current, next)) {
        const fields: Record<string, unknown> = { ...fieldsOf(current) }
        for (const { field } of changed.filter((one) => one.key === key)) {
          const was = fieldsOf(row)[field!]
          if (was === undefined) delete fields[field!]
          else fields[field!] = was
        }
        if (key === DEFAULT_LCM && orderProblem(fields) !== null)
          return yield* refuseOperation(
            "The earlier value doesn't fit the summary settings chosen since. Change it in Settings."
          )
        value = Object.keys(fields).length > 0 ? fields : row.value === null ? null : {}
      }
      if (row.revision === 0 && value === null)
        yield* sql`DELETE FROM settings WHERE scope = 'user' AND scope_id = ${userId} AND key = ${key}`
      else yield* writeSetting(sql, "user", userId, key, value, current.revision)
    }
    return {}
  })
/** The setting a change of the defaults writes that a row recorded before it was kept knows nothing of. */
const KEPT_LATER = { workflow: DEFAULT_WORKFLOW, thinkingDefaults: DEFAULT_THINKING } as const
/**
 * `added`: settings it kept only later. They aren't in its target, by which Undo finds the other
 * changes of the same settings, those recorded before included.
 */
const settingsPolicy = (
  id: string,
  keys: readonly string[],
  capability = "settings",
  label = "Changed settings",
  added: readonly string[] = []
): OperationPolicy =>
  policy<{ key?: string; change?: { workflow?: unknown; thinkingDefaults?: unknown } }, SettingRows>({
    id,
    capability,
    label,
    kind: "setting.set",
    targetKind: "setting",
    target: (input) => input.key ?? keys.join(", "),
    before: (sql, userId, input) => settingRows(sql, userId, keys.length ? [...keys, ...added] : [input.key!]),
    matches: settingsMatch,
    stands: settingsStand,
    undo: (sql, _ops, userId, input, before, _after, made) =>
      (Object.keys(KEPT_LATER) as Array<keyof typeof KEPT_LATER>).some(
        (name) => input.change?.[name] !== undefined && rowOf(before, KEPT_LATER[name]) === undefined
      )
        ? Effect.fail(refuseOperation("The earlier default wasn't kept. Choose it in Settings."))
        : restoreSettings(sql, userId, before, made)
  })
const refSnapshot = (sql: SqlClient.SqlClient, userId: UserId, input: { refId: RefId }) =>
  Effect.gen(function* () {
    const ref = yield* makeLibraryQueries(sql).ownedRef(userId, input.refId)
    const [entity] = yield* sql<{
      archived_at: number | null
    }>`SELECT archived_at FROM entities WHERE id = ${ref.entity_id}`
    return { ref, archived: entity!.archived_at }
  })
type RefSnapshot = Effect.Success<ReturnType<typeof refSnapshot>>
const refSnapshotMatches = (current: RefSnapshot, expected: RefSnapshot) => {
  // Keep complete snapshots in the receipt. Using a preset updates this timestamp
  // without changing its document or version, and Undo must retain that usage record.
  const target = (snapshot: RefSnapshot) => ({ ...snapshot, ref: { ...snapshot.ref, last_used_at: null } })
  return JSON.stringify(target(current)) === JSON.stringify(target(expected))
}
const ENTRY_CHANGED = "The library entry changed since. Open its history."
/** A known change of an entry: what it began from and left, each a saved revision and version. */
interface EntryStep {
  readonly from: readonly [head: unknown, version: unknown]
  readonly to: readonly [head: unknown, version: unknown]
  /** The assistant's, not undone yet; `reachable`: and the user can still undo it. */
  readonly stands: boolean
  readonly reachable: boolean
}
const entryAt = (snapshot: { readonly ref: { head_revision_id: string; row_version: number } }) =>
  [snapshot.ref.head_revision_id, snapshot.ref.row_version] as const
/** The assistant's changes of an entry, their Undos, and the reverts: every version not the user's own. */
const entrySteps = (sql: SqlClient.SqlClient, entityId: string) =>
  Effect.gen(function* () {
    const rows = yield* sql<{ undo_json: string; undo_result_json: string | null; reachable: number }>`
      SELECT x.undo_json, x.undo_result_json, c.deleted_at IS NULL AS reachable
      FROM rollout_effects x JOIN rollouts r ON r.id = x.rollout_id JOIN chats c ON c.id = r.chat_id
      WHERE x.target_kind = 'entity' AND x.target_id = ${entityId} AND x.kind = 'library.revise'
        AND x.undo_json IS NOT NULL`
    return rows.flatMap((row): ReadonlyArray<EntryStep> => {
      const undo = JSON.parse(row.undo_json) as Readonly<Record<string, unknown>>
      const result = JSON.parse(row.undo_result_json ?? "null") as Readonly<Record<string, unknown>> | null
      const known = { stands: result === null, reachable: row.reachable === 1 }
      const step: EntryStep =
        undo.operation === undefined
          ? { ...known, from: [undo.before, undo.beforeRowVersion], to: [undo.head, undo.rowVersion] }
          : { ...known, from: entryAt(undo.prior as RefSnapshot), to: entryAt(undo.next as RefSnapshot) }
      if (typeof result?.restoredHead !== "string") return [step]
      const from = (result.restoredFrom as EntryStep["from"] | undefined) ?? step.to
      return [step, { ...known, from, to: [result.restoredHead, result.restoredRowVersion] }]
    })
  })
/** The steps that lead from one version of an entry to a later one, if only those and reverts (null) do. */
const knownSince = (sql: SqlClient.SqlClient, from: RefSnapshot, now: RefSnapshot) =>
  Effect.gen(function* () {
    const reverts = yield* sql<{ head_before: string; head_after: string }>`SELECT head_before, head_after
      FROM change_reversals WHERE target_kind = 'entity' AND target_id = ${now.ref.entity_id}
        AND head_before IS NOT NULL AND head_after IS NOT NULL`
    const steps = yield* entrySteps(sql, now.ref.entity_id)
    const taken: Array<EntryStep | null> = []
    let [head, version] = entryAt(from) as readonly [unknown, unknown]
    while (Number(version) < now.ref.row_version) {
      const step = steps.find(({ from: [h, v], to }) => h === head && v === version && Number(to[1]) > Number(version))
      const revert = step ? undefined : reverts.find((one) => one.head_before === head)
      if (!step && !revert) return null
      taken.push(step ?? null)
      ;[head, version] = step ? step.to : [revert!.head_after, Number(version) + 1]
    }
    return head === now.ref.head_revision_id && version === now.ref.row_version ? taken : null
  })
const entryDoc = (sql: SqlClient.SqlClient, revisionId: string) =>
  Effect.map(
    sql<{ doc_json: string }>`SELECT doc_json FROM entity_revisions WHERE id = ${revisionId}`,
    ([row]) => row?.doc_json ?? null
  )
/**
 * A library entry's name, archive mark or restored text can go back though the entry was changed
 * since, if all of that was the assistant's and is out of the way, or was of something else. One of
 * the same kind that still stands goes first, if they follow on from this one and can be undone.
 */
const entryStands =
  (id: string) =>
  (
    sql: SqlClient.SqlClient,
    userId: UserId,
    input: { refId: RefId },
    before: RefSnapshot,
    after: RefSnapshot,
    others: ReadonlyArray<OtherChange>
  ) =>
    Effect.gen(function* () {
      const now = yield* refSnapshot(sql, userId, input)
      const mine = ({ ref, archived }: RefSnapshot) =>
        id === "SetRefArchived" ? [archived] : [ref.label, ref.subtitle]
      /** Nothing of the user's own came between two states of it. */
      const follows = (from: RefSnapshot, to: RefSnapshot) =>
        !same(mine(from), mine(to))
          ? Effect.succeed(false)
          : // The mark is the time it was made, and no part of the entry's version: it tells by itself.
            id === "SetRefArchived"
            ? Effect.succeed(true)
            : Effect.map(knownSince(sql, from, to), (steps) => steps !== null)
      const later = others.filter(
        ({ recipe, result, later: after }) => result === null && after === true && recipe.operation === id
      )
      if (later.length > 0) {
        let reached = after
        for (const { recipe, reachable } of later) {
          if (!reachable || !(yield* follows(reached, recipe.prior as RefSnapshot)))
            return yield* refuseOperation(ENTRY_CHANGED)
          reached = recipe.next as RefSnapshot
        }
        return yield* refuseOperation((yield* follows(reached, now)) ? undoFirst("change to it") : ENTRY_CHANGED)
      }
      if (!same(mine(now), mine(after))) return yield* refuseOperation(ENTRY_CHANGED)
      if (id === "SetRefArchived") return
      const since = yield* knownSince(sql, after, now)
      if (since === null) return yield* refuseOperation(ENTRY_CHANGED)
      // Its text goes back with it: a later edit that stands would go too.
      if (before.ref.head_revision_id === after.ref.head_revision_id) return
      const [is, made] = [
        yield* entryDoc(sql, now.ref.head_revision_id),
        yield* entryDoc(sql, after.ref.head_revision_id)
      ]
      if (is === null || made === null || docHash(JSON.parse(is)) !== docHash(JSON.parse(made))) {
        const standing = since.filter((step) => step === null || step.stands)
        return yield* refuseOperation(
          standing.length > 0 && standing.every((step) => step?.reachable) ? undoFirst("change to it") : ENTRY_CHANGED
        )
      }
    })
/** Refuses to take back what makes a card one that can be a default, or a character's, while it is one. */
const stillDefault = (sql: SqlClient.SqlClient, userId: UserId, entityId: string) =>
  Effect.gen(function* () {
    const [use] = yield* defaultUses(sql, userId, [entityId])
    if (use) return yield* refuseOperation(`It's ${use} now. Choose another in Settings first.`)
    const lock = (yield* lockedTo(sql, entityId)).find((one) => !one.binned)
    if (lock) return yield* refuseOperation(`It's locked to “${lock.label}” now. Clear that lock first.`)
  })
/** Undo may restore only an immutable revision of this owned entry, even if a
 * stored recipe is malformed. The caller already checks the current saved head. */
export const previousLibraryDocument = (sql: SqlClient.SqlClient, userId: UserId, refId: string, revisionId: string) =>
  sql<{ doc_json: string }>`SELECT v.doc_json FROM entity_revisions v
    JOIN entity_refs r ON r.entity_id = v.entity_id JOIN entities e ON e.id = r.entity_id
    WHERE r.id = ${refId} AND v.id = ${revisionId} AND e.owner_user_id = ${userId} AND e.deleted_at IS NULL`.pipe(
    Effect.flatMap(([row]) =>
      row
        ? Effect.succeed(JSON.parse(row.doc_json) as Doc)
        : Effect.fail(refuseOperation("The previous document is unavailable for this entry."))
    )
  )
const refPolicy = (id: string): OperationPolicy =>
  policy<{ refId: RefId }, Effect.Success<ReturnType<typeof refSnapshot>>>({
    id,
    label:
      (
        {
          RenameRef: "Renamed a library entry",
          SetRefArchived: "Changed a library entry's archive status",
          RestoreRevision: "Restored a library revision",
          UnlinkNote: "Unlinked a note from its shared note"
        } as Record<string, string>
      )[id] ?? "Changed a library entry",
    capability: "library.write",
    kind: "library.revise",
    targetKind: "entity",
    target: (_input, after) => after.ref.entity_id,
    before: refSnapshot,
    matches: refSnapshotMatches,
    // An archive mark switched there and back leaves the entry as it was.
    inOrder: true,
    stands: entryStands(id),
    undo: (sql, ops, userId, input, before, after, made) =>
      Effect.gen(function* () {
        const now = yield* refSnapshot(sql, userId, input)
        if (!refSnapshotMatches(now, after)) return yield* refuseOperation(ENTRY_CHANGED)
        if (before.archived !== made.archived && before.archived !== null)
          yield* stillDefault(sql, userId, before.ref.entity_id)
        if (before.ref.head_revision_id !== made.ref.head_revision_id)
          if (before.ref.kind === "preset" || before.ref.kind === "lorebook")
            yield* ops.EditRef!({
              userId,
              refId: input.refId,
              expectedRowVersion: now.ref.row_version,
              doc: yield* previousLibraryDocument(sql, userId, input.refId, before.ref.head_revision_id),
              message: "Undid a workshop change",
              commitDraft: null
            })
          else
            yield* ops.RestoreRevision!({
              userId,
              refId: input.refId,
              revisionId: before.ref.head_revision_id as never,
              expectedRowVersion: now.ref.row_version,
              preserveDrafts: true
            })
        const { label, subtitle } =
          id === "SetRefArchived" ? yield* makeLibraryQueries(sql).ownedRef(userId, input.refId) : before.ref
        yield* sql`UPDATE entity_refs SET label = ${label}, subtitle = ${subtitle},
      row_version = row_version + 1, updated_at = ${Date.now()} WHERE id = ${input.refId}`
        if (before.archived !== made.archived)
          yield* sql`UPDATE entities SET archived_at = ${before.archived} WHERE id = ${before.ref.entity_id}`
        const restored = yield* makeLibraryQueries(sql).ownedRef(userId, input.refId)
        return {
          restoredHead: restored.head_revision_id,
          restoredRowVersion: restored.row_version,
          restoredFrom: entryAt(now)
        }
      })
  })
type StateInput = {
  displayEnd?: boolean
  chatId: ChatId
  slotId: SlotId | null
  forkId: ForkId | null
  /** A role's own setting (the summary model's "summarizer"); undo restores only chat-wide ones. */
  scope?: string | null
  data: typeof StoredStateEventData.Type | ReadonlyArray<typeof StoredStateEventData.Type>
}
const stateSnapshot = (sql: SqlClient.SqlClient, userId: UserId, input: StateInput) =>
  Effect.gen(function* () {
    const chat = yield* snapshotChat(sql, userId, input.chatId)
    const rows = yield* stateEventsThrough(sql, input.chatId, input.slotId, input.forkId)
    return {
      chat,
      state: foldState(
        rows.map((r) => ({ scope: r.scope, data: { key: r.key, value: JSON.parse(r.value_json) } })) as never
      )
    }
  })
type StateSnapshot = Effect.Success<ReturnType<typeof stateSnapshot>>
const castKeys = new Set([
  "participant.join",
  "participant.leave",
  "played_by_me.set",
  "presence.set",
  "away.set",
  "card.swap"
])
/**
 * The one setting an event writes and how a state has it: Undo goes by that alone. The cast is one
 * setting, since Undo puts all of it back.
 */
const settingOf = (
  { key, value }: { readonly key: string; readonly value: unknown },
  scope: string | null = null
): { readonly id: string; readonly noun: string; readonly of: (state: ChatState) => unknown } => {
  const at = scope ?? ""
  const { ref, entity, note, scopeKey } = (value ?? {}) as Readonly<Record<string, string>>
  if (castKeys.has(key))
    return {
      id: "cast",
      noun: "cast",
      of: (s) => [s.participants, s.playedByMe, [...s.absent].sort(), [...s.away].sort()]
    }
  switch (key) {
    case "model.binding":
    case "model.unbind":
      return { id: `model:${at}`, noun: "model", of: (s) => s.modelBindings[at] }
    case "preset.binding":
    case "preset.unbind":
      return { id: `preset:${at}`, noun: "preset", of: (s) => s.presetBindings[at] }
    case "workflow.binding":
    case "workflow.unbind":
      return { id: "workflow", noun: "workflow", of: (s) => s.workflowBinding }
    case "slot.preset.binding":
    case "slot.preset.unbind":
      return { id: `slot.preset:${scopeKey}`, noun: "stage preset", of: (s) => s.slotPresetBindings?.[scopeKey!] }
    case "lorebook.attach":
    case "lorebook.detach":
    case "lorebook.remove":
      return {
        id: `lorebook:${ref}`,
        noun: "lorebook",
        of: (s) => s.listedLorebooks.find((book) => book.ref === ref)?.on
      }
    case "lorebook.embedded":
      return { id: `lorebook.embedded:${entity}`, noun: "lorebook", of: (s) => s.embeddedLorebooks[entity!] }
    case "note.activate":
    case "note.deactivate":
      return { id: `note:${note}`, noun: "note", of: (s) => s.activeNotes.includes(note!) }
    case "agent.enabled":
      return { id: key, noun: "tools", of: (s) => s.agentEnabled }
    case "agent.tools":
      return { id: key, noun: "tools", of: (s) => s.agentTools }
    case "cards.rotation":
      return { id: key, noun: "card swap", of: (s) => s.cardsRotation }
    case "reply.order":
      return { id: key, noun: "reply order", of: (s) => s.replyOrder }
    default:
      return { id: `other:${key}`, noun: "settings", of: () => undefined }
  }
}
/** Whether a branch no longer has a message: deleted there, or no longer on its path. */
const messageGone = (
  sql: SqlClient.SqlClient,
  chatId: ChatId,
  fork: { readonly id: string; readonly tip_slot_id: string | null },
  slotId: string
) =>
  Effect.gen(function* () {
    const [slot] = yield* sql<{ gone: number }>`SELECT ${slotDeletedIn(sql, fork.id, "s")} AS gone
      FROM slots s WHERE s.id = ${slotId}`
    return slot?.gone !== 0 || !(yield* onForkPath(sql, chatId, fork, slotId))
  })
/** Every state write on a branch as it stands, with the chat's count of them at each. */
const branchWrites = (sql: SqlClient.SqlClient, userId: UserId, chatId: ChatId, forkId: string) =>
  Effect.gen(function* () {
    const fork = yield* historyFork(sql, userId, chatId, forkId)
    const end = (yield* displayEndOf(sql, chatId, fork)) as SlotId | null
    const rows = (yield* stateWritesThrough(sql, chatId, end, fork.id)).map((row) => ({
      id: row.id,
      slotId: row.slot_id,
      scope: row.scope,
      seq: row.fork_seq ?? 0,
      data: { key: row.key, value: JSON.parse(row.value_json) as unknown }
    }))
    return { fork, end, rows }
  })
type BranchWrites = Effect.Success<ReturnType<typeof branchWrites>>["rows"]
/** The card that holds a place in the cast now, by the card its events are stored under. */
const cardNow = (rows: BranchWrites, stored: string) => {
  const places = originalCards(rows as unknown as ReadonlyArray<FoldableEvent>)
  return [...places].find(([, original]) => original === stored)?.[0] ?? stored
}
/** The branch a change was made on, for one that named none: the chat's current one then. */
const forkOf = (input: StateInput, at: StateSnapshot) => input.forkId ?? (at.chat.current_fork_id as ForkId | null)
/** What a swap did, by the cast it was made in: nothing, or take out a card that was there already. */
const swapFault = (state: ChatState, { entity, replaces }: { readonly entity: string; readonly replaces: string }) =>
  !state.participants.includes(replaces) || entity === replaces
    ? "nothing"
    : state.participants.includes(entity)
      ? "merged"
      : null
type StoredWrite = { readonly id: string; readonly key: string; readonly value: unknown; readonly seq: number }
/** The events a change wrote on its branch, as stored: a card's by the card its place was made for. */
const writtenEvents = (sql: SqlClient.SqlClient, input: StateInput, before: StateSnapshot, after: StateSnapshot) =>
  Effect.map(
    sql<{ id: string; key: string; value_json: string; seq: number }>`SELECT id, key, value_json, fork_seq AS seq
      FROM state_events WHERE chat_id = ${input.chatId} AND fork_id = ${forkOf(input, before)}
        AND fork_seq > ${before.chat.state_seq} AND fork_seq <= ${after.chat.state_seq} ORDER BY fork_seq`,
    (rows): ReadonlyArray<StoredWrite> =>
      rows.map(({ value_json, ...row }) => ({ ...row, value: JSON.parse(value_json) }))
  )
/**
 * A change to a chat's setup can be undone while the settings it wrote are still as it left them and
 * the story hasn't gone on. A newer write of one counts even if its value is the same, unless it was
 * another change's here and has been undone since. If only such changes that still stand are newer,
 * it says to undo those first, where that would help: the story is still where this one was made, and
 * the side chats those are in aren't deleted.
 */
const stateStands = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  input: StateInput,
  before: StateSnapshot,
  after: StateSnapshot,
  others: ReadonlyArray<OtherChange>
) =>
  Effect.gen(function* () {
    const { fork, end, rows } = yield* branchWrites(sql, userId, input.chatId, String(forkOf(input, after)))
    // With its message went the setting: nobody chose it again.
    if (input.slotId !== null && (yield* messageGone(sql, input.chatId, fork, input.slotId)))
      return yield* refuseOperation("The message it was made at is gone. Change it back in the chat instead.")
    const now = foldState(rows as never)
    const taken: Array<{
      ids: ReadonlySet<string>
      from: number
      through: number
      stands: boolean
      reachable: boolean
    }> = []
    for (const { recipe, result, reachable } of others) {
      const theirs = recipe.input as StateInput
      const from = recipe.prior as StateSnapshot
      const next = recipe.next as StateSnapshot
      const left = (result === null ? next : result.restoredSnapshot) as StateSnapshot | undefined
      if (!left || theirs.chatId !== input.chatId || forkOf(theirs, from) !== fork.id) continue
      const faults = stateChanges(theirs).flatMap((change) =>
        change.key === "card.swap" ? [swapFault(from.state, change.value)] : []
      )
      // One that took a card out for good can't be undone, so nobody is told to.
      if (result === null && faults.includes("merged")) continue
      taken.push({
        ids: new Set((yield* writtenEvents(sql, theirs, from, next)).map((row) => settingOf(row, theirs.scope).id)),
        from: from.chat.state_seq,
        through: left.chat.state_seq,
        stands: result === null && !faults.includes("nothing"),
        reachable: reachable === true
      })
    }
    const own = yield* writtenEvents(sql, input, before, after)
    let first: string | undefined
    for (const change of stateChanges(input)) {
      const setting = settingOf(change, input.scope)
      const stored = own.find((row) => row.key === change.key) ?? change
      const { id } = settingOf(stored, input.scope)
      const here =
        change.key === "lorebook.embedded"
          ? now.embeddedLorebooks[cardNow(rows, (stored.value as { entity: string }).entity)]
          : setting.of(now)
      const by = (stands: boolean, seq: number) =>
        taken.some(
          (one) =>
            one.stands === stands &&
            (one.reachable || !stands) &&
            one.ids.has(id) &&
            seq > one.from &&
            seq <= one.through
        )
      const newer = rows.filter(
        ({ scope, seq, data }) => seq > after.chat.state_seq && settingOf(data, scope).id === id && !by(false, seq)
      )
      if (newer.length > 0 && newer.every(({ seq }) => by(true, seq))) first ??= undoFirst(`${setting.noun} change`)
      else if (newer.length > 0 || !same(here, setting.of(after.state))) return yield* refuseOperation(NEWER_STAYS)
    }
    if (input.slotId !== end && input.slotId !== fork.tip_slot_id) return yield* refuseOperation(WENT_ON)
    if (first !== undefined) return yield* refuseOperation(first)
  })
/** The choices Undo brings back, as events, to check that what each names is still there. */
const broughtBack = (changes: ReadonlyArray<typeof StoredStateEventData.Type>, old: ChatState, now: ChatState) => {
  const data: Array<{ readonly key: string; readonly value: unknown }> = []
  const push = (key: string, value: unknown) => {
    if (value) data.push({ key, value })
  }
  for (const { key, value } of changes) {
    if (key.startsWith("model.")) push("model.binding", old.modelBindings[""])
    if (key.startsWith("preset.")) push("preset.binding", old.presetBindings[""])
    if (key.startsWith("workflow.")) push("workflow.binding", old.workflowBinding)
    if (key.startsWith("slot.preset.")) {
      const { scopeKey } = value as { scopeKey: string }
      const chosen = old.slotPresetBindings?.[scopeKey]
      push("slot.preset.binding", chosen && { scopeKey, ...chosen })
    }
    if (castKeys.has(key)) {
      const here = new Set([...now.participants, ...now.playedByMe])
      for (const entity of new Set([...old.participants, ...old.playedByMe]))
        if (!here.has(entity)) push("participant.join", { entity })
    }
  }
  return data as unknown as ReadonlyArray<typeof StoredStateEventData.Type>
}
const allowedStateKeys = new Set([
  "participant.join",
  "participant.leave",
  "played_by_me.set",
  "model.binding",
  "model.unbind",
  "preset.binding",
  "preset.unbind",
  "workflow.binding",
  "workflow.unbind",
  "slot.preset.binding",
  "slot.preset.unbind",
  "lorebook.attach",
  "lorebook.detach",
  "lorebook.embedded",
  "agent.enabled",
  "agent.tools",
  "cards.rotation",
  "reply.order",
  "card.swap",
  "note.activate",
  "note.deactivate"
])
/** What a change row calls a change to the chat's setup; the policy's label for any other. */
const stateTitles: Readonly<Record<string, string>> = {
  "model.binding": "Changed the chat's model",
  "model.unbind": "Unlocked the chat's model",
  "preset.binding": "Changed the chat's preset",
  "preset.unbind": "Unlocked the chat's preset",
  "workflow.binding": "Changed the chat's workflow",
  "workflow.unbind": "Changed the chat's workflow",
  "slot.preset.binding": "Changed a stage's preset",
  "slot.preset.unbind": "Unlocked a stage's preset"
}
const stateChanges = (input: StateInput) =>
  (Array.isArray(input.data) ? input.data : [input.data]) as ReadonlyArray<typeof StoredStateEventData.Type>
const statePolicy = (id: string): OperationPolicy =>
  policy<StateInput, StateSnapshot>({
    id,
    label: "Changed a chat's cast or settings",
    title: (input) => {
      const changes = stateChanges(input)
      return (changes.length === 1 && stateTitles[changes[0]!.key]) || "Changed a chat's cast or settings"
    },
    capability: "chats.setup",
    kind: "chat.change",
    targetKind: "chat",
    target: (input) => input.chatId,
    before: (sql, userId, input) =>
      Effect.gen(function* () {
        const changes = stateChanges(input)
        if (changes.some((c) => !allowedStateKeys.has(c.key)) || (input.scope ?? null) !== null)
          return yield* refuseOperation("This chat change is not exposed to tools.")
        return yield* stateSnapshot(sql, userId, input)
      }),
    stands: stateStands,
    // The branch goes on as if the change had never been made: the events it wrote no longer apply
    // there. Nothing is written in their place, so what was unset is unset again, and a card
    // swapped back has its own settings, whatever the other version had.
    undo: (sql, _ops, userId, input, before, _after, made) =>
      Effect.gen(function* () {
        const changes = stateChanges(input)
        for (const change of changes)
          if (change.key === "card.swap") {
            const fault = swapFault(before.state, change.value)
            if (fault)
              return yield* refuseOperation(
                fault === "nothing"
                  ? "This swap changed nothing, so there is nothing to undo."
                  : "Both versions were in the chat before this swap. Change the cast in the chat instead."
              )
          }
        const { fork, rows } = yield* branchWrites(sql, userId, input.chatId, String(forkOf(input, before)))
        const own = yield* writtenEvents(sql, input, before, made)
        const doubt = "This can't be put back exactly. Change it back in the chat instead."
        if (changes.some((change) => !own.some((row) => row.key === change.key))) return yield* refuseOperation(doubt)
        const now = foldState(rows as never)
        for (const data of broughtBack(changes, before.state, now))
          yield* checkStateReferences(sql, userId, input.chatId, data, null)
        const ids = new Set(own.map((row) => settingOf(row, input.scope).id))
        // Newer events of these settings are only what earlier Undos wrote (`stands`).
        for (const row of rows)
          if (row.seq > before.chat.state_seq && ids.has(settingOf(row.data, row.scope).id))
            yield* writeOverride(
              sql,
              { id: fork.id, chatId: input.chatId },
              { kind: "suppress_event", targetId: row.id, slotId: row.slotId, valueId: null, flag: 1 }
            )
        const { rows: left } = yield* branchWrites(sql, userId, input.chatId, fork.id)
        const restored = foldState(left as never)
        for (const row of own) {
          const { of } = settingOf(row, input.scope)
          if (row.key !== "lorebook.embedded" && !same(of(restored), of(before.state)))
            return yield* refuseOperation(doubt)
        }
        return {}
      })
  })
/** A card slot's link to a shared note, as a saved edit of that slot: Undo restores its revision. */
const unlinkPolicy = (): OperationPolicy => {
  const {
    title: _title,
    stands: _stands,
    refusal: _refusal,
    ...base
  } = refPolicy("UnlinkNote") as unknown as Policy<{ refId: RefId }, RefSnapshot>
  const at = (input: Input<"UnlinkNote">) => ({ refId: input.noteRefId })
  const elsewhere = "Unlink a chat's own note in that chat's Notes."
  return policy<Input<"UnlinkNote">, RefSnapshot>({
    ...base,
    target: (input, after) => base.target(at(input), after),
    before: (sql, userId, input) =>
      Effect.gen(function* () {
        // A chat's own note is unlinked on one branch by a branch-local revision, which this
        // library undo cannot put back.
        if (input.chatNote !== undefined) return yield* refuseOperation(elsewhere)
        const snapshot = yield* refSnapshot(sql, userId, at(input))
        if (snapshot.ref.kind !== "note") return yield* new NotFound({ entity: "note", id: input.noteRefId })
        const [owner] = yield* sql<{ chat: string | null }>`SELECT json_extract(doc_json, '$.owner.chat') AS chat
          FROM entity_revisions WHERE id = ${snapshot.ref.head_revision_id}`
        if (owner?.chat) return yield* refuseOperation(elsewhere)
        return snapshot
      }),
    undo: (sql, ops, userId, input, before, after, made) => base.undo(sql, ops, userId, at(input), before, after, made)
  })
}
/** `chat`: the chat whose own note it must be; absent, a chat's own note is refused. */
const noteBinSnapshot = (sql: SqlClient.SqlClient, userId: UserId, input: { entityId: string; chat?: string }) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{
      kind: string
      deleted_at: number | null
      refId: string
      head: string
      row_version: number
      label: string
      chat: string | null
    }>`SELECT e.kind, e.deleted_at, r.id AS refId, r.head_revision_id AS head, r.row_version, r.label,
        json_extract(h.doc_json, '$.owner.chat') AS chat
      FROM entities e JOIN entity_refs r ON r.entity_id = e.id JOIN entity_revisions h ON h.id = r.head_revision_id
      WHERE e.id = ${input.entityId} AND e.owner_user_id = ${userId} AND e.purged_at IS NULL ORDER BY r.id LIMIT 1`
    if (!row || row.kind !== "note") return yield* new NotFound({ entity: "note", id: input.entityId })
    if (input.chat !== undefined && row.chat !== input.chat)
      return yield* new NotFound({ entity: "note", id: input.entityId })
    // Branches are independent: a chat's own note is in every branch of its chat.
    if (input.chat === undefined && row.chat)
      return yield* refuseOperation("A chat's own note is in every branch of that chat. Use delete_chat_note.")
    const [item] = yield* sql<{ id: string }>`SELECT id FROM bin_items
      WHERE user_id = ${userId} AND kind = 'entity' AND target_id = ${input.entityId} ORDER BY id DESC LIMIT 1`
    return {
      entityId: input.entityId,
      refId: row.refId,
      label: row.label,
      deleted: row.deleted_at !== null,
      head: row.head,
      rowVersion: row.row_version,
      item: item?.id ?? null
    }
  })
/** Why a note's delete can't be undone, once the user took it out of the bin themselves. */
const restoredNote = (
  _sql: SqlClient.SqlClient,
  _userId: UserId,
  _input: unknown,
  current: Effect.Success<ReturnType<typeof noteBinSnapshot>>
) =>
  Effect.succeed(
    current.deleted
      ? "The note was deleted again since. Restore it from the bin."
      : "The note was already restored from the bin."
  )
const chatNoteBinSnapshot = (sql: SqlClient.SqlClient, userId: UserId, input: Input<"DeleteChatNote">) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{ entity_id: string }>`SELECT entity_id FROM entity_refs WHERE id = ${input.refId}`
    if (!row) return yield* new NotFound({ entity: "note", id: input.refId })
    return yield* noteBinSnapshot(sql, userId, { entityId: row.entity_id, chat: input.chatId })
  })
/** A chat's own note as its editor has it on that branch now, unsaved changes included. */
const chatNoteSnapshot = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  { refId, chatId, forkId, slotId }: Pick<Input<"ReviseChatNote">, "refId" | "chatId" | "forkId" | "slotId">
) =>
  Effect.gen(function* () {
    const lib = makeLibraryQueries(sql)
    const { ref, doc, scope } = yield* noteHere(sql, lib, userId, yield* lib.ownedRef(userId, refId), {
      chatId,
      forkId,
      slotId
    })
    const drafts = yield* sql<{ id: string; row_version: number }>`SELECT id, row_version FROM drafts
      WHERE user_id = ${userId} AND target_kind = 'entity_field' AND target_id = ${entityDraftTarget(refId, scope)}
        AND status = 'active' ORDER BY id`
    return { refId, title: String(doc.title ?? ref.label), revision: ref.head_revision_id, hash: docHash(doc), drafts }
  })
type ChatNoteSnapshot = Effect.Success<ReturnType<typeof chatNoteSnapshot>>
const personaSnapshot = (sql: SqlClient.SqlClient, userId: UserId, input: { entityId: string }) =>
  Effect.gen(function* () {
    const [card] = yield* sql<{ id: RefId }>`SELECT r.id FROM entity_refs r JOIN entities e ON e.id = r.entity_id
      WHERE e.id = ${input.entityId} AND e.owner_user_id = ${userId} AND e.kind = 'card' AND e.deleted_at IS NULL
      ORDER BY r.id LIMIT 1`
    if (!card) return yield* new NotFound({ entity: "card", id: input.entityId })
    const snapshot = yield* refSnapshot(sql, userId, { refId: card.id })
    const tagged = yield* sql`SELECT 1 FROM entity_tags WHERE entity_id = ${input.entityId} AND tag = 'persona'`
    return { ...snapshot, persona: tagged.length > 0 }
  })
type PersonaSnapshot = Effect.Success<ReturnType<typeof personaSnapshot>>
/** By the mark alone: it is no part of the card's text. */
const personaMatches = (current: PersonaSnapshot, expected: PersonaSnapshot) => current.persona === expected.persona
const ownTurnSnapshot = (sql: SqlClient.SqlClient, userId: UserId, input: { cardRefId: RefId }) =>
  Effect.gen(function* () {
    const card = yield* refSnapshot(sql, userId, { refId: input.cardRefId })
    const notes = yield* sql<{
      id: string
      head: string
      row_version: number
      draft: string
    }>`SELECT r.id, r.head_revision_id AS head, r.row_version,
      (SELECT coalesce(json_group_array(json_array(id, row_version)), '[]') FROM
        (SELECT id, row_version FROM drafts WHERE user_id = ${userId} AND target_id = r.id AND target_kind = 'entity_field' AND status = 'active' ORDER BY id)) AS draft
      FROM entity_refs r JOIN entities e ON e.id = r.entity_id JOIN entity_revisions h ON h.id = r.head_revision_id
      WHERE e.owner_user_id = ${userId} AND e.kind = 'note' AND e.deleted_at IS NULL
        AND json_extract(h.doc_json, '$.owner.card') = ${card.ref.entity_id} ORDER BY r.id`
    const edits = yield* sql<{ id: string }>`SELECT DISTINCT i.group_id AS id FROM library_edit_items i
      JOIN entity_refs r ON r.id = i.ref_id JOIN entities e ON e.id = r.entity_id
      JOIN entity_revisions h ON h.id = r.head_revision_id JOIN entity_revisions a ON a.id = i.after_revision_id
      WHERE e.owner_user_id = ${userId} AND json_extract(h.doc_json, '$.owner.card') = ${card.ref.entity_id}
        AND json_extract(CASE WHEN json_valid(a.origin_ref) THEN a.origin_ref ELSE '{}' END, '$.ownTurnMove') = i.group_id ORDER BY i.group_id`
    return { card, notes, edits }
  })

export const operationPolicies = makeRegistry<OperationPolicy>([
  policy<Input<"MoveToOwnTurnNote">, Effect.Success<ReturnType<typeof ownTurnSnapshot>>>({
    id: "MoveToOwnTurnNote",
    label: "Moved card text to an own-turn note",
    capability: "library.write",
    kind: "changeset.apply",
    targetKind: "entity",
    target: (_input, after) => after.card.ref.entity_id,
    before: ownTurnSnapshot,
    undo: (_sql, ops, userId, _input, before, after) =>
      Effect.gen(function* () {
        for (const edit of after.edits.filter((edit) => !before.edits.some((old) => old.id === edit.id))) {
          const result = yield* ops.UndoLibraryEdit({ userId, editId: edit.id })
          if (result.kept.length) return yield* refuseOperation("A moved note changed since. Open its History.")
        }
        return {}
      })
  }),
  settingsPolicy("SetAgentSetting", []),
  statePolicy("AddStateEvent"),
  statePolicy("AddStateEvents"),
  settingsPolicy(
    "ChangeGenerationDefaults",
    [
      "chat.persona",
      "generation.model",
      "generation.split_mode",
      "generation.prep_model",
      "generation.prep_post_sync",
      "generation.post_sync_model",
      "generation.image_model",
      "generation.sidecar_model",
      "generation.sidecar_timing",
      "generation.preset",
      "generation.judge",
      "generation.judge_endings",
      "generation.lcm"
    ],
    undefined,
    undefined,
    [DEFAULT_WORKFLOW, DEFAULT_THINKING]
  ),
  settingsPolicy("SetCardFavourite", ["cards.favourites"], "library.write", "Changed card favourites"),
  refPolicy("RenameRef"),
  refPolicy("SetRefArchived"),
  refPolicy("RestoreRevision"),
  unlinkPolicy(),
  policy<Input<"DeleteEntity">, Effect.Success<ReturnType<typeof noteBinSnapshot>>>({
    id: "DeleteEntity",
    label: "Moved a note to the bin",
    title: (_input, after) => `Moved the note ${after.label} to the bin`,
    capability: "library.write",
    kind: "library.delete",
    targetKind: "entity",
    target: (input) => input.entityId,
    before: noteBinSnapshot,
    refusal: restoredNote,
    undo: (_sql, ops, userId, _input, _before, after) =>
      after.item === null
        ? Effect.fail(refuseOperation("This note is no longer in the bin."))
        : ops.RestoreBinItem!({ userId, itemId: after.item }).pipe(Effect.as({}))
  }),
  policy<Input<"ReviseChatNote">, ChatNoteSnapshot>({
    id: "ReviseChatNote",
    label: "Edited a chat's note",
    title: (_input, after) => `Edited the note ${after.title}`,
    applies: "latest",
    capability: "chats.setup",
    kind: "chat.change",
    targetKind: "chat",
    target: (input) => input.chatId,
    before: chatNoteSnapshot,
    // By its revision: the same text typed again is a newer choice. The one an Undo of a later
    // edit wrote stands for this edit's (`follows`).
    matches: (current, expected) =>
      current.revision === expected.revision && JSON.stringify(current.drafts) === JSON.stringify(expected.drafts),
    follows: (prior, after) => prior.revision === after.revision,
    refusal: (sql, userId, input, current, expected) =>
      Effect.gen(function* () {
        if (current.revision === expected.revision)
          return "You have unsaved text in this note. Discard it before undoing this change."
        const [bound] = yield* sql<{
          fork_id: string
          slot_id: string | null
        }>`SELECT fork_id, slot_id FROM state_events
          WHERE chat_id = ${input.chatId} AND key = 'note.binding'
            AND json_extract(value_json, '$.revision') = ${expected.revision}`
        if (bound?.slot_id) {
          const fork = yield* historyFork(sql, userId, input.chatId, input.forkId ?? bound.fork_id)
          if (yield* messageGone(sql, input.chatId, fork, bound.slot_id))
            return "The message it was made at is gone, and the edit with it."
        }
        return "The note was edited since. Its history has the earlier text."
      }),
    undo: (sql, ops, userId, input, before) =>
      Effect.gen(function* () {
        const now = yield* chatNoteSnapshot(sql, userId, input)
        const { content } = yield* previousLibraryDocument(sql, userId, input.refId, before.revision)
        const { chatId, forkId, slotId, refId } = input
        yield* ops.ReviseChatNote!({
          userId,
          chatId,
          forkId,
          slotId,
          refId,
          revisionId: now.revision as RevisionId,
          content: String(content ?? ""),
          message: "Undid a workshop change"
        }).pipe(worded)
        return {}
      })
  }),
  policy<Input<"DeleteChatNote">, Effect.Success<ReturnType<typeof chatNoteBinSnapshot>>>({
    id: "DeleteChatNote",
    label: "Moved a chat's note to the bin",
    title: (_input, after) => `Moved the note ${after.label} to the bin`,
    applies: "everywhere",
    capability: "chats.setup",
    kind: "library.delete",
    targetKind: "entity",
    target: (_input, after) => after.entityId,
    before: chatNoteBinSnapshot,
    refusal: restoredNote,
    undo: (_sql, ops, userId, _input, _before, after) =>
      after.item === null
        ? Effect.fail(refuseOperation("This note is no longer in the bin."))
        : ops.RestoreBinItem!({ userId, itemId: after.item }).pipe(Effect.as({}))
  }),
  policy<Input<"SetPersona">, PersonaSnapshot>({
    id: "SetPersona",
    label: "Changed whether a card is a persona",
    capability: "library.write",
    kind: "library.revise",
    targetKind: "entity",
    target: (input) => input.entityId,
    before: personaSnapshot,
    matches: personaMatches,
    inOrder: true,
    noun: "change of it",
    refusal: () => Effect.succeed(NEWER_STAYS),
    undo: (sql, ops, userId, input, before) =>
      Effect.gen(function* () {
        if (!before.persona) yield* stillDefault(sql, userId, input.entityId)
        yield* ops.SetPersona!({ userId, entityId: input.entityId, persona: before.persona })
        // The flag is a tag: the card's document and head stay as they are.
        const now = yield* personaSnapshot(sql, userId, input)
        return { restoredHead: now.ref.head_revision_id, restoredRowVersion: now.ref.row_version }
      })
  }),
  policy<Input<"RenameChats">, Effect.Success<ReturnType<typeof snapshotChat>>>({
    id: "RenameChats",
    label: "Renamed a chat",
    capability: "chats.setup",
    kind: "chat.change",
    targetKind: "chat",
    target: (input) => input.chats[0]!.chatId,
    before: (sql, userId, input) =>
      Effect.gen(function* () {
        if (input.chats.length !== 1) return yield* refuseOperation("Rename one chat at a time so it can be undone.")
        return yield* snapshotChat(sql, userId, input.chats[0]!.chatId)
      }),
    // By its name alone: the rest of the row changes with every message and setting.
    matches: (current, expected) => current.title === expected.title && current.title_source === expected.title_source,
    inOrder: true,
    noun: "rename",
    refusal: () => Effect.succeed("The chat was renamed again since."),
    undo: (sql, _ops, _userId, _input, before) =>
      Effect.gen(function* () {
        yield* sql`UPDATE chats SET title = ${before.title}, title_source = ${before.title_source}, row_version = row_version + 1 WHERE id = ${before.id}`
        return {}
      })
  }),
  policy<
    Input<"ApplyHistoryEdits">,
    Array<{ chat: ChatSnapshot; records: ReadonlyArray<{ id: string; status: string }> }>
  >({
    id: "ApplyHistoryEdits",
    label: "Renamed text in history",
    capability: "chats.rewrite",
    kind: "changeset.apply",
    targetKind: "chat",
    target: (input) => input.applications[0]!.chatId,
    before: (sql, userId, input) =>
      Effect.forEach(input.applications, (application) =>
        Effect.gen(function* () {
          const chat = yield* snapshotChat(sql, userId, application.chatId)
          const running = yield* sql`SELECT 1 FROM ${generatingIn(sql, chat.id)}`
          if (running.length) return yield* refuseOperation("That chat is writing a reply. Try again when it finishes.")
          const records = yield* sql<{
            id: string
            status: string
          }>`SELECT id, status FROM changesets WHERE chat_id = ${chat.id} AND fork_id = ${application.forkId} ORDER BY id`
          return { chat, records }
        })
      ),
    undo: (_sql, ops, userId, input, before, after) =>
      Effect.gen(function* () {
        for (let i = 0; i < after.length; i++)
          for (const record of after[i]!.records) {
            if (before[i]!.records.some((r) => r.id === record.id)) continue
            const result = yield* ops.UndoHistoryEdit!({
              userId,
              chatId: input.applications[i]!.chatId,
              forkId: input.applications[i]!.forkId,
              changesetId: record.id
            })
            if (result.conflicts.length)
              return yield* refuseOperation("Some history changed since. Open History edits to undo it.")
          }
        return {}
      })
  }),
  policy<Input<"SendOrQueue">, ChatSnapshot>({
    id: "SendOrQueue",
    label: "Generated a reply",
    capability: "generate",
    kind: "reply.generate",
    targetKind: "chat",
    target: (input) => input.chatId,
    before: (sql, userId, input) =>
      Effect.gen(function* () {
        if (input.kind !== "generate" || input.branch || input.round?.length || input.autoPick)
          return yield* refuseOperation("Only one explicit reply in the chosen chat is allowed.")
        const chat = yield* snapshotChat(sql, userId, input.chatId)
        if (chatKinds.get(chat.kind)?.allowsOutside !== false)
          return yield* refuseOperation("Replies in another workshop or an unavailable chat kind are not allowed.")
        const queued = yield* sql`SELECT 1 FROM queued_messages WHERE chat_id = ${chat.id}
          AND (fork_id IS ${input.forkId ?? chat.current_fork_id} OR fork_id IS NULL) LIMIT 1`
        if (queued.length)
          return yield* refuseOperation(
            "That chat has queued messages or a saved round. Finish or clear it there before asking for a reply; Undo cannot restore its queue."
          )
        return chat
      }),
    // Strict on purpose: whatever was chosen since is stored at the reply, and would go with it.
    refusal: (sql, userId, input, current, after) =>
      Effect.gen(function* () {
        if (current.current_fork_id !== after.current_fork_id)
          return "The story was switched to another branch since this reply."
        const fork = yield* historyFork(sql, userId, input.chatId, String(after.current_fork_id))
        const leaf = after.active_leaf_slot_id
        if (leaf !== null && (yield* messageGone(sql, input.chatId, fork, leaf)))
          return "This reply was already deleted."
        return current.active_leaf_slot_id !== leaf
          ? "The story has gone on since this reply."
          : "The chat was changed after this reply, and undoing it could lose that change."
      }),
    undo: (sql, ops, userId, input, before, after) =>
      Effect.gen(function* () {
        const [version] =
          yield* sql`SELECT id FROM versions WHERE slot_id = ${after.active_leaf_slot_id} AND status = 'generating'`
        if (version) return yield* refuseOperation("That reply is still being written. Stop it before undoing.")
        yield* ops.DeleteMessage!({ userId, slotId: after.active_leaf_slot_id!, forkId: after.current_fork_id })
        return { note: "The reply is in the bin. The provider request cannot be unsent." }
      })
  }),
  policy<Input<"SetChatPin">, boolean>({
    id: "SetChatPin",
    label: "Changed a chat pin",
    noun: "pin change",
    // A pin is there or not: only the order tells the user's own from one of these.
    inOrder: true,
    refusal: () => Effect.succeed(NEWER_STAYS),
    capability: "chats.setup",
    kind: "chat.change",
    targetKind: "chat",
    target: (input) => input.chatId,
    before: (sql, userId, input) =>
      Effect.gen(function* () {
        yield* snapshotChat(sql, userId, input.chatId)
        return (yield* sql`SELECT 1 FROM chat_pins WHERE user_id = ${userId} AND chat_id = ${input.chatId}`).length > 0
      }),
    undo: (_sql, ops, userId, input, before) =>
      ops.SetChatPin!({ userId, chatId: input.chatId, pinned: before, leaf: input.leaf }).pipe(Effect.as({}))
  })
])

export const operationInfo = (
  sql: SqlClient.SqlClient,
  input: { userId: UserId; chatId?: ChatId; storyAt?: import("@dreamspan/shared/chat.ts").StoryAt }
) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{
      id: string
      handle: string
      display_name: string
      role: "user" | "admin"
    }>`SELECT id, handle, display_name, role FROM users WHERE id = ${input.userId} AND disabled_at IS NULL`
    if (!row) return yield* new NotFound({ entity: "user", id: input.userId })
    const settings = yield* Effect.forEach(
      settingsRegistry.list().filter((e) => e.scope === "user" && e.agent && !USER_ONLY_SETTINGS.has(e.id)),
      (entry) =>
        readSetting(sql, "user", input.userId, entry.id).pipe(
          Effect.map((value) => ({ key: entry.id, description: entry.agent!.description, ...value }))
        )
    )
    let proof: unknown = null
    if (input.chatId) {
      const chat = yield* snapshotChat(sql, input.userId, input.chatId)
      if (input.storyAt) {
        const at = input.storyAt
        const fork = yield* historyFork(sql, input.userId, input.chatId, at.forkId)
        if (
          at.chatId !== input.chatId ||
          (at.leafSlotId !== null && !(yield* onForkPath(sql, input.chatId, fork, at.leafSlotId)))
        )
          return yield* new NotFound({ entity: "story position", id: at.forkId })
      }
      const rows = yield* stateEventsThrough(
        sql,
        input.chatId,
        input.storyAt ? input.storyAt.leafSlotId : (chat.active_leaf_slot_id as SlotId | null),
        input.storyAt ? input.storyAt.forkId : chat.current_fork_id
      )
      const state = foldState(
        rows.map((r) => ({ scope: r.scope, data: { key: r.key, value: JSON.parse(r.value_json) } })) as never
      )
      const chosen = (state.modelBindings[""] ??
        (yield* readSetting(sql, "user", input.userId, "generation.model")).value) as {
        readonly connection: string
        readonly model: string
      } | null
      const [provider] = chosen
        ? yield* sql`SELECT c.row_version AS connectionRevision, c.cache_revision AS connectionCacheRevision,
          m.row_version AS modelRevision FROM connections c JOIN models m ON m.connection_id = c.id
          WHERE c.id = ${chosen.connection} AND m.id = ${chosen.model} AND c.owner_user_id = ${input.userId}
          AND c.deleted_at IS NULL AND c.purged_at IS NULL`
        : []
      proof = { ...chat, model: chosen, provider: provider ?? null }
    }
    return {
      user: new User({ id: input.userId, handle: row.handle, displayName: row.display_name, role: row.role }),
      settings,
      proof
    }
  })
