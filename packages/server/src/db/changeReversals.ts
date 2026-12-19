// Revert and Redo of a workshop's library changes (spec/WORKSHOP-CARDS.md §8.1). A revert takes a
// change (B, A) back on the item as it is now (H), field by field (`changeReversal.ts`), as a new
// revision of the user's; a conflict writes nothing. Each is an append-only record in
// `change_reversals` with the changes it covers (`change_reversal_effects`), from which an effect's
// state is derived: `undone_at` stays one-shot Undo's. A card file's revert runs on the files host
// (it's on disk) and records here through `RecordFileReversal`.
import { sqlHasSent, sqlSnapshotMeta } from "./rolloutPayloadCodec.ts"
import {
  CARD_SKILLS_UNIT,
  PORTRAIT_UNIT,
  changedUnits,
  docOfUnits,
  matchesReversalHead,
  pickedUnits,
  planGroupedReversal,
  planReversal,
  portraitReversalUnit,
  type ReversalPatch,
  revertedFields,
  type ReversalPlan,
  unitKey,
  valuesOfUnits
} from "@dreamspan/shared/changeReversal.ts"
import type { ChatId } from "@dreamspan/shared/chat.ts"
import { validateDoc } from "@dreamspan/shared/editing.ts"
import type { Doc, RefId } from "@dreamspan/shared/library.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { EffectUndoRefused, type ReversalOutcome, type RolloutEffect } from "@dreamspan/shared/workshopApi.ts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import type { Rpc } from "effect/rpc"
import { makeLibraryQueries } from "./library.ts"
import { NotFound, type ReadOps, type WriteOps } from "./ops.ts"
import type { OpsOf } from "./opsOf.ts"
import { query, transaction } from "./tx.ts"
import { toRolloutEffect } from "./workshopEffects.ts"
import { guarded } from "./agentDocuments.ts"
import { previousRevisionSql, revisionOnLine } from "./revisionNumbers.ts"

type Handlers = Parameters<typeof WriteOps.of>[0]
type ReadHandlers = Parameters<typeof ReadOps.of>[0]
type EditRefRpc = Extract<OpsOf<typeof WriteOps>, { readonly _tag: "EditRef" }>
type EditRef = (
  input: Parameters<Handlers["EditRef"]>[0]
) => Effect.Effect<Rpc.Success<EditRefRpc>, Rpc.Error<EditRefRpc> | import("effect/sql").SqlError.SqlError>

interface EffectKey {
  readonly rolloutId: string
  readonly toolCallId: string
  readonly seq: number
}
type EffectRow = Parameters<typeof toRolloutEffect>[0]
interface ReversalRow {
  readonly id: string
  readonly chat_id: string | null
  readonly target_kind: "entity" | "file"
  readonly target_id: string
  readonly label: string
  readonly action: "revert" | "redo"
  readonly reverses_id: string | null
  readonly head_before: string | null
  readonly head_after: string | null
  readonly fields_json: string
  readonly before_json: string
  readonly after_json: string
  readonly created_at: number
}

const refuse = (message: string) => new EffectUndoRefused({ message })
const oldestFirst = (a: EffectRow, b: EffectRow) =>
  a.created_at - b.created_at ||
  a.rollout_id.localeCompare(b.rollout_id) ||
  a.tool_call_id.localeCompare(b.tool_call_id) ||
  a.seq - b.seq

/** The workshop's own changes of the account, by key; one that isn't the account's is not found. */
const ownedEffects = (sql: SqlClient.SqlClient, userId: UserId, keys: ReadonlyArray<EffectKey>) =>
  Effect.gen(function* () {
    const rows: Array<EffectRow & { chat_id: string }> = []
    for (const key of keys) {
      const [row] = yield* sql<EffectRow & { chat_id: string }>`SELECT e.*, r.chat_id FROM rollout_effects e
        JOIN rollouts r ON r.id = e.rollout_id JOIN chats c ON c.id = r.chat_id
        WHERE e.rollout_id = ${key.rolloutId} AND e.tool_call_id = ${key.toolCallId} AND e.seq = ${key.seq}
          AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL`
      if (!row)
        return yield* new NotFound({ entity: "rollout effect", id: `${key.rolloutId}:${key.toolCallId}:${key.seq}` })
      if (
        !rows.some((r) => r.rollout_id === row.rollout_id && r.tool_call_id === row.tool_call_id && r.seq === row.seq)
      )
        rows.push(row)
    }
    return rows.sort(oldestFirst)
  })

/** Each effect's fields: those of its own change, and those of it this record covers. */
export interface CoveredEffect extends EffectKey {
  readonly of: ReadonlyArray<string>
  readonly fields: ReadonlyArray<string>
}

/** Writes one reversal record and its effects (inside the caller's transaction). */
export const insertReversal = (
  sql: SqlClient.SqlClient,
  record: {
    readonly userId: UserId
    readonly chatId: string | null
    readonly targetKind: "entity" | "file"
    readonly targetId: string
    readonly label: string
    readonly action: "revert" | "redo"
    readonly reversesId: string | null
    readonly headBefore: string | null
    readonly headAfter: string | null
    readonly plan: Pick<ReversalPlan, "fields" | "before" | "after">
    readonly effects: ReadonlyArray<CoveredEffect>
  }
) =>
  Effect.gen(function* () {
    const id = uuidv7()
    yield* sql`INSERT INTO change_reversals (id, user_id, chat_id, target_kind, target_id, label, action, reverses_id,
        head_before, head_after, fields_json, before_json, after_json, created_at)
      VALUES (${id}, ${record.userId}, ${record.chatId}, ${record.targetKind}, ${record.targetId}, ${record.label},
        ${record.action}, ${record.reversesId}, ${record.headBefore}, ${record.headAfter},
        ${JSON.stringify(record.plan.fields)}, ${JSON.stringify(record.plan.before)}, ${JSON.stringify(record.plan.after)}, ${Date.now()})`
    for (const effect of record.effects) {
      const fields = effect.fields.filter((f) => record.plan.fields.includes(f))
      if (fields.length === 0) continue
      yield* sql`INSERT INTO change_reversal_effects (reversal_id, rollout_id, tool_call_id, seq, fields_json, of_json)
        VALUES (${id}, ${effect.rolloutId}, ${effect.toolCallId}, ${effect.seq}, ${JSON.stringify(fields)}, ${JSON.stringify(effect.of)})`
    }
    return id
  })

const reversalUnits = (kind: string, fields: ReadonlyArray<string>): ReadonlyArray<string> =>
  kind === "entity" ? [...new Set(fields.map(portraitReversalUnit))] : fields

/**
 * The effects with their reversal state (`reversion`), from their records oldest first: the
 * fields whose latest record is a revert, all their fields, and the reverts holding those.
 */
export const withReversions = (sql: SqlClient.SqlClient, effects: ReadonlyArray<RolloutEffect>) =>
  Effect.gen(function* () {
    const relevant = effects.filter((e) => e.kind === "library.revise" || e.kind === "file.edit")
    if (relevant.length === 0) return effects
    const rows = yield* sql<{
      rollout_id: string
      tool_call_id: string
      seq: number
      fields_json: string
      of_json: string
      id: string
      action: "revert" | "redo"
    }>`SELECT e.rollout_id, e.tool_call_id, e.seq, e.fields_json, e.of_json, r.id, r.action
      FROM change_reversal_effects e JOIN change_reversals r ON r.id = e.reversal_id
      WHERE e.rollout_id IN ${sql.in([...new Set(relevant.map((e) => e.rolloutId))])}
      ORDER BY r.created_at, r.rowid`
    if (rows.length === 0) return effects
    return effects.map((effect) => {
      const own = rows.filter(
        (r) => r.rollout_id === effect.rolloutId && r.tool_call_id === effect.toolCallId && r.seq === effect.seq
      )
      if (own.length === 0) return effect
      const records = own.map((r) => ({
        id: r.id,
        action: r.action,
        fields: reversalUnits(effect.targetKind, JSON.parse(r.fields_json) as Array<string>)
      }))
      const standing = revertedFields(records)
      // The revert each standing field's latest record is, newest first.
      const holding = new Set<string>()
      for (const field of standing) {
        const last = records.findLast((r) => r.fields.includes(field))
        if (last) holding.add(last.id)
      }
      return {
        ...effect,
        reversion: {
          fields: [...standing],
          of: reversalUnits(effect.targetKind, JSON.parse(own.at(-1)!.of_json) as Array<string>),
          reversals: records
            .filter((r) => holding.has(r.id))
            .map((r) => r.id)
            .reverse()
        }
      }
    })
  })

/** Each covered field whose latest action on this effect is still this particular revert. */
const standingCoverage = (sql: SqlClient.SqlClient, record: ReversalRow, selected?: EffectKey) =>
  Effect.gen(function* () {
    const rows = yield* sql<{
      rollout_id: string
      tool_call_id: string
      seq: number
      of_json: string
      fields_json: string
    }>`SELECT x.rollout_id, x.tool_call_id, x.seq, x.of_json, json_group_array(field.value) AS fields_json
      FROM change_reversal_effects x JOIN rollout_effects e USING (rollout_id, tool_call_id, seq)
      JOIN change_reversals original ON original.id = x.reversal_id
      CROSS JOIN json_each(x.fields_json) field
      WHERE x.reversal_id = ${record.id} AND e.undone_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM change_reversal_effects y JOIN change_reversals newer ON newer.id = y.reversal_id
        CROSS JOIN json_each(y.fields_json) taken
        WHERE y.rollout_id = x.rollout_id AND y.tool_call_id = x.tool_call_id AND y.seq = x.seq
          AND (newer.created_at, newer.rowid) > (original.created_at, original.rowid)
          AND (taken.value = field.value OR (
            original.target_kind = 'entity'
            AND taken.value IN ${sql.in([unitKey(["avatar_media_id"]), unitKey(["avatar_crop"]), PORTRAIT_UNIT])}
            AND field.value IN ${sql.in([unitKey(["avatar_media_id"]), unitKey(["avatar_crop"]), PORTRAIT_UNIT])}
          ))
      )
      GROUP BY x.rollout_id, x.tool_call_id, x.seq`
    const effects = rows.map((row): CoveredEffect => ({
      rolloutId: row.rollout_id,
      toolCallId: row.tool_call_id,
      seq: row.seq,
      of: reversalUnits(record.target_kind, JSON.parse(row.of_json) as Array<string>),
      fields: reversalUnits(record.target_kind, JSON.parse(row.fields_json) as Array<string>)
    }))
    const chosen = selected
      ? effects.filter(
          (e) => e.rolloutId === selected.rolloutId && e.toolCallId === selected.toolCallId && e.seq === selected.seq
        )
      : effects
    const covered = new Set(chosen.flatMap((effect) => effect.fields))
    const fields = reversalUnits(record.target_kind, JSON.parse(record.fields_json) as Array<string>).filter((field) =>
      covered.has(field)
    )
    return { fields, effects }
  })

/** Exact Undo of an assistant revert puts back any original edits the revert still covers. */
export const recordAssistantRevertUndo = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  effect: RolloutEffect,
  headBefore: string,
  headAfter: string
) =>
  Effect.gen(function* () {
    const undo = effect.undo!
    const identity =
      typeof undo.reversalId === "string"
        ? sql`id = ${undo.reversalId}`
        : sql`head_before = ${String(undo.before)} AND head_after = ${String(undo.head)}`
    const [record] = yield* sql<ReversalRow>`SELECT * FROM change_reversals
      WHERE user_id = ${userId} AND target_kind = 'entity' AND target_id = ${effect.targetId}
        AND action = 'revert' AND ${identity}`
    if (!record) return
    const { fields, effects } = yield* standingCoverage(sql, record)
    if (fields.length === 0) return
    const lib = makeLibraryQueries(sql)
    yield* insertReversal(sql, {
      userId,
      chatId: record.chat_id,
      targetKind: "entity",
      targetId: effect.targetId,
      label: record.label,
      action: "redo",
      reversesId: record.id,
      headBefore,
      headAfter,
      plan: {
        fields,
        before: valuesOfUnits(yield* lib.loadDoc(headBefore), fields),
        after: valuesOfUnits(yield* lib.loadDoc(headAfter), fields)
      },
      effects
    })
  })

interface Options {
  readonly fields?: ReadonlyArray<string> | undefined
  readonly choices?: Readonly<Record<string, "now" | "before">> | undefined
  readonly expectedHead?: string | undefined
  readonly dryRun?: boolean | undefined
  readonly message?: string | undefined
}

const outcome = (plan: ReversalPlan, head: string, reversalId: string | null = null): ReversalOutcome => ({
  reversalId,
  head,
  fields: plan.fields,
  conflicts: plan.conflicts.map((c) => ({
    field: c.field,
    ...(c.now === undefined ? {} : { now: c.now }),
    ...(c.before === undefined ? {} : { before: c.before })
  }))
})

/**
 * The assistant's revert of one revision's change (spec/WORKSHOP-CARDS.md §9 `revert_change`): the
 * change from its first parent to it, planned on the item as it is now, and the workshop's own
 * changes that made exactly that revision (so their rows say Reverted). Read-only: the caller
 * writes, in its own transaction.
 */
export const revisionReversal = (
  sql: SqlClient.SqlClient,
  rolloutId: string,
  ref: { readonly id: string; readonly entity_id: string; readonly head_revision_id: string },
  revisionId: string,
  names: ReadonlyArray<string> | undefined
) =>
  Effect.gen(function* () {
    if (!(yield* revisionOnLine(sql, ref.head_revision_id, revisionId)))
      return yield* new NotFound({ entity: "revision", id: revisionId })
    const [revision] = yield* sql<{ previous: string | null; doc_json: string }>`
      SELECT ${sql.literal(previousRevisionSql("r"))} AS previous, r.doc_json
      FROM entity_revisions r WHERE r.id = ${revisionId}`
    if (!revision) return yield* new NotFound({ entity: "revision", id: revisionId })
    const parent = revision.previous
    if (parent === null) return yield* refuse("That's the item's first revision: it has no change to take back.")
    const [before] = yield* sql<{ doc_json: string }>`SELECT doc_json FROM entity_revisions WHERE id = ${parent}`
    if (!before) return yield* refuse("Its earlier revision is gone.")
    const [head] = yield* sql<{ doc_json: string; chat_id: ChatId }>`SELECT h.doc_json, r.chat_id
      FROM entity_revisions h CROSS JOIN rollouts r WHERE h.id = ${ref.head_revision_id} AND r.id = ${rolloutId}`
    const original = JSON.parse(before.doc_json) as Doc
    const changed = JSON.parse(revision.doc_json) as Doc
    const units = changedUnits(original, changed)
    const selected = pickedUnits(units, names)
    const plan = planReversal({
      original,
      changed,
      now: JSON.parse(head!.doc_json) as Doc,
      fields: selected
    })
    const made = yield* sql<EffectRow>`SELECT e.* FROM rollout_effects e JOIN rollouts r ON r.id = e.rollout_id
      WHERE r.chat_id = ${head!.chat_id} AND e.kind = 'library.revise' AND e.target_id = ${ref.entity_id} AND e.undone_at IS NULL
        AND json_extract(e.undo_json, '$.head') = ${revisionId} AND json_extract(e.undo_json, '$.before') = ${parent}`
    const covered: Array<CoveredEffect> = made.map((row) => ({
      rolloutId: row.rollout_id,
      toolCallId: row.tool_call_id,
      seq: row.seq,
      of: units,
      fields: units
    }))
    return { plan, selected, covered, chatId: head!.chat_id }
  })

export const makeChangeReversalWriteHandlers = (ops: { readonly EditRef: EditRef }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const lib = makeLibraryQueries(sql)
    const revisionDoc = (entityId: string, revisionId: unknown) =>
      Effect.gen(function* () {
        if (typeof revisionId !== "string") return yield* refuse("This change has no earlier revision to go back to.")
        const [row] = yield* sql<{
          doc_json: string
        }>`SELECT doc_json FROM entity_revisions WHERE id = ${revisionId} AND entity_id = ${entityId}`
        if (!row) return yield* refuse("Its earlier revision is gone.")
        return JSON.parse(row.doc_json) as Doc
      })

    /** Takes `plan` into the item as a new revision and records it; a dry run or conflict writes nothing. */
    const apply = (
      userId: UserId,
      ref: Effect.Success<ReturnType<typeof lib.ownedRef>>,
      plan: ReversalPlan,
      options: Options,
      record: Omit<
        Parameters<typeof insertReversal>[1],
        "userId" | "targetKind" | "targetId" | "label" | "headBefore" | "headAfter" | "plan"
      >,
      defaultMessage: string
    ) =>
      Effect.gen(function* () {
        const headId = ref.head_revision_id
        if (
          plan.doc === null ||
          options.dryRun === true ||
          plan.fields.length === 0 ||
          !matchesReversalHead(headId, options)
        )
          return outcome(plan, headId)
        const head = yield* lib.loadDoc(ref.head_revision_id)
        const valid = validateDoc(ref.kind, guarded(ref.kind, head, plan.doc as Doc))
        if (!valid.ok) return yield* refuse(`It can't be reverted: ${valid.problems.join(" ")}`)
        const change = yield* ops
          .EditRef({
            userId,
            refId: ref.id as RefId,
            expectedRowVersion: ref.row_version,
            doc: valid.doc,
            message: options.message?.trim() || defaultMessage,
            commitDraft: null
          })
          .pipe(
            Effect.catchTag(["StaleWrite", "InvalidDocument"], () =>
              Effect.fail(refuse("It changed while reverting. Try again."))
            )
          )
        const id = yield* insertReversal(sql, {
          ...record,
          userId,
          targetKind: "entity",
          targetId: ref.entity_id,
          label: change.ref.label,
          headBefore: ref.head_revision_id,
          headAfter: change.ref.headRevisionId,
          plan
        })
        return outcome(plan, headId, id)
      })

    return {
      RevertLibraryChange: ({ userId, effects: keys, ...options }) =>
        Effect.gen(function* () {
          const rows = (yield* ownedEffects(sql, userId, keys)).filter((r) => r.undone_at === null)
          if (rows.length === 0) return yield* refuse("This change was undone already.")
          const first = rows[0]!
          if (rows.some((r) => r.kind !== "library.revise" || r.target_id !== first.target_id))
            return yield* refuse("Only edits of one library item are reverted together.")
          const effects = rows.map(toRolloutEffect)
          const refId = String(effects[0]!.undo?.refId)
          const ref = yield* lib.ownedRef(userId, refId)
          if (ref.entity_id !== first.target_id) return yield* new NotFound({ entity: "ref", id: refId })
          if (effects.some((effect) => effect.undo?.refId !== refId))
            return yield* refuse("Only edits of one library ref are reverted together.")
          // The ref version orders its writes even when two effect timestamps tie.
          const ordered = effects.toSorted((a, b) => Number(a.undo!.rowVersion) - Number(b.undo!.rowVersion))
          const standing = yield* withReversions(sql, ordered)
          const covered: Array<CoveredEffect> = []
          const patches: Array<ReversalPatch> = []
          const selected = options.fields?.map(portraitReversalUnit)
          for (const effect of standing) {
            const original = yield* revisionDoc(ref.entity_id, effect.undo!.before)
            const changed = yield* revisionDoc(ref.entity_id, effect.undo!.head)
            const of = changedUnits(original, changed)
            const reverted = effect.reversion?.fields ?? []
            const fields = of.filter(
              (unit) =>
                !reverted.includes(unit) &&
                !(unit === CARD_SKILLS_UNIT && reverted.includes(unitKey(["extensions"]))) &&
                (!selected || selected.includes(unit))
            )
            patches.push({ original, changed, fields })
            covered.push({ rolloutId: effect.rolloutId, toolCallId: effect.toolCallId, seq: effect.seq, of, fields })
          }
          const plan = planGroupedReversal(
            patches.reverse(),
            yield* lib.loadDoc(ref.head_revision_id),
            matchesReversalHead(ref.head_revision_id, options) ? options.choices : undefined
          )
          return yield* apply(
            userId,
            ref,
            plan,
            options,
            { chatId: first.chat_id, action: "revert", reversesId: null, effects: covered },
            "Reverted the assistant's change"
          )
        }).pipe(transaction(sql, "RevertLibraryChange")),

      RedoLibraryChange: ({ userId, reversalId, effect, ...options }) =>
        Effect.gen(function* () {
          const [record] = yield* sql<ReversalRow>`SELECT * FROM change_reversals
            WHERE id = ${reversalId} AND user_id = ${userId} AND action = 'revert' AND target_kind = 'entity'`
          if (!record) return yield* new NotFound({ entity: "revert", id: reversalId })
          // The ref the reverted changes edited, as their recipes name it.
          const [ref] = yield* sql<{ id: string | null }>`SELECT json_extract(e.undo_json, '$.refId') AS id
            FROM change_reversal_effects x JOIN rollout_effects e
              ON e.rollout_id = x.rollout_id AND e.tool_call_id = x.tool_call_id AND e.seq = x.seq
            WHERE x.reversal_id = ${record.id} LIMIT 1`
          if (!ref?.id) return yield* new NotFound({ entity: "ref", id: record.target_id })
          const head = yield* lib.ownedRef(userId, ref.id)
          if (head.entity_id !== record.target_id) return yield* new NotFound({ entity: "ref", id: ref.id })
          const coverage = yield* standingCoverage(sql, record, effect)
          const selected = options.fields?.map(portraitReversalUnit)
          const fields = selected ? coverage.fields.filter((field) => selected.includes(field)) : coverage.fields
          const plan = planReversal({
            original:
              record.head_before === null
                ? docOfUnits(JSON.parse(record.before_json) as Record<string, unknown>)
                : yield* revisionDoc(record.target_id, record.head_before),
            changed:
              record.head_after === null
                ? docOfUnits(JSON.parse(record.after_json) as Record<string, unknown>)
                : yield* revisionDoc(record.target_id, record.head_after),
            now: yield* lib.loadDoc(head.head_revision_id),
            fields,
            ...(options.choices && matchesReversalHead(head.head_revision_id, options)
              ? { choices: options.choices }
              : {})
          })
          return yield* apply(
            userId,
            head,
            plan,
            options,
            {
              chatId: record.chat_id,
              action: "redo",
              reversesId: record.id,
              effects: coverage.effects
            },
            "Redid the assistant's change"
          )
        }).pipe(transaction(sql, "RedoLibraryChange")),

      // The files host wrote the card file back; this records what it took back, in one transaction.
      RecordFileReversal: ({
        userId,
        path,
        label,
        action,
        reversesId,
        headBefore,
        headAfter,
        fields,
        before,
        after,
        effects
      }) =>
        Effect.gen(function* () {
          const rows = yield* ownedEffects(sql, userId, effects)
          if (rows.some((r) => r.kind !== "file.edit" || r.target_id !== path))
            return yield* refuse("Only edits of one card file are reverted together.")
          if (reversesId !== null) {
            const [reverted] = yield* sql`SELECT 1 FROM change_reversals
              WHERE id = ${reversesId} AND user_id = ${userId} AND action = 'revert' AND target_kind = 'file' AND target_id = ${path}`
            if (!reverted) return yield* new NotFound({ entity: "revert", id: reversesId })
          }
          return yield* insertReversal(sql, {
            userId,
            chatId: rows[0]?.chat_id ?? null,
            targetKind: "file",
            targetId: path,
            label,
            action,
            reversesId,
            headBefore,
            headAfter,
            plan: { fields, before, after },
            effects
          })
        }).pipe(transaction(sql, "RecordFileReversal"))
    } satisfies Pick<Handlers, "RevertLibraryChange" | "RedoLibraryChange" | "RecordFileReversal">
  })

export const makeChangeReversalReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return {
    /** One revert of the account's card file, with the changes it covers: the host's Redo reads it. */
    FileReversal: ({ userId, reversalId, effect }) =>
      Effect.gen(function* () {
        const [record] = yield* sql<ReversalRow>`SELECT * FROM change_reversals
          WHERE id = ${reversalId} AND user_id = ${userId} AND action = 'revert'`
        if (!record) return yield* new NotFound({ entity: "revert", id: reversalId })
        const [host] = yield* sql<{ host: number | null }>`SELECT json_extract(e.undo_json, '$.host') AS host
          FROM change_reversal_effects x JOIN rollout_effects e USING (rollout_id, tool_call_id, seq)
          WHERE x.reversal_id = ${record.id} LIMIT 1`
        return {
          id: record.id,
          targetKind: record.target_kind,
          targetId: record.target_id,
          host: host?.host === 1,
          label: record.label,
          before: JSON.parse(record.before_json) as Record<string, unknown>,
          after: JSON.parse(record.after_json) as Record<string, unknown>,
          ...(yield* standingCoverage(sql, record, effect))
        }
      }).pipe(query("FileReversal")),
    /**
     * The workshop's reversals and bins still unseen by a dispatched request (spec/WORKSHOP-CARDS.md §8.2):
     * what the next turn's tail line tells the assistant, once.
     */
    ChatReversalsSince: ({ userId, chatId }) =>
      Effect.gen(function* () {
        // Preserve the pre-upgrade cutoff for old replies. Later untracked runs, including
        // subagents, must not hide an event that no tracked request has sent.
        const [legacy] = yield* sql<{ at: number | null }>`
          WITH first_tracked AS (
            SELECT min(r.created_at) AS at FROM rollouts r JOIN rollout_payloads p ON p.rollout_id = r.id
            WHERE r.chat_id = ${chatId} AND json_type(${sql.literal(sqlSnapshotMeta("p"))}, '$.turnEvents') = 'array'
          )
          SELECT max(r.completed_at) AS at FROM rollouts r
          JOIN chats c ON c.id = r.chat_id LEFT JOIN rollout_payloads p ON p.rollout_id = r.id
          CROSS JOIN first_tracked f
          WHERE r.chat_id = ${chatId} AND c.owner_user_id = ${userId} AND r.spawned_by_rollout_id IS NULL
            AND json_type(${sql.literal(sqlSnapshotMeta("p"))}, '$.turnEvents') IS NULL
            AND (f.at IS NULL OR r.completed_at < f.at)`
        const seen = sql`SELECT j.value FROM rollouts r JOIN chats c ON c.id = r.chat_id
          JOIN rollout_payloads p ON p.rollout_id = r.id
          CROSS JOIN json_each(${sql.literal(sqlSnapshotMeta("p"))}, '$.turnEvents') j
          WHERE r.chat_id = ${chatId} AND c.owner_user_id = ${userId} AND ${sql.literal(sqlHasSent("p"))} AND j.type = 'text'`
        const rows = yield* sql<ReversalRow & { kind: string }>`SELECT r.*,
            coalesce((SELECT e.kind FROM entities e WHERE e.id = r.target_id AND r.target_kind = 'entity'), 'card') AS kind
          FROM change_reversals r
          WHERE r.user_id = ${userId} AND r.chat_id = ${chatId} AND r.created_at > ${legacy?.at ?? 0}
            AND r.id NOT IN (${seen})
            -- The assistant's own revert_change is in its transcript already, not the user's to tell.
            AND NOT EXISTS (SELECT 1 FROM entity_revisions v WHERE v.id = r.head_after AND v.origin = 'agent')
          ORDER BY r.created_at, r.rowid`
        // Items the reply made that Undo moved to the bin since.
        const binned = yield* sql<{ id: string; title: string }>`
          SELECT 'bin:' || json_array(e.rollout_id, e.tool_call_id, e.seq) AS id, e.title FROM rollout_effects e
          JOIN rollouts r ON r.id = e.rollout_id JOIN chats c ON c.id = r.chat_id
          WHERE r.chat_id = ${chatId} AND c.owner_user_id = ${userId} AND e.kind = 'library.create'
            AND e.undone_at > ${legacy?.at ?? 0}
            AND ('bin:' || json_array(e.rollout_id, e.tool_call_id, e.seq)) NOT IN (${seen})
          ORDER BY e.undone_at`
        return {
          reversals: rows.map((r) => ({
            id: r.id,
            action: r.action,
            targetKind: r.target_kind,
            kind: r.kind,
            label: r.label,
            fields: reversalUnits(r.target_kind, JSON.parse(r.fields_json) as Array<string>)
          })),
          binned: binned.flatMap((b) => {
            const name = /^Created the (?:card|lorebook|preset) (.*)$/s.exec(b.title)?.[1]
            return name ? [{ id: b.id, name }] : []
          })
        }
      }).pipe(query("ChatReversalsSince"))
  } satisfies Pick<ReadHandlers, "FileReversal" | "ChatReversalsSince">
})
