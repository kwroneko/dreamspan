// Whose summaries a request may read and change (spec/PERSISTENT-AGENTS.md §3, §5, §7). A
// persistent workflow agent has summaries of its own: rows whose audience holds its reserved
// `@agent:` member. It also has the chat's shared ones from before its work and the chat's
// diverged, which it never changes: changing one writes the agent a copy of the swipe group, and
// summary_sources records the original group. A copy's rows are pinned swipes
// (`swipe_pinned`), so only the branch that picked them, and branches made from it, use them.
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { Summary } from "@dreamspan/shared/lcm.ts"
import { agentToken, characterIds } from "@dreamspan/shared/agentAudience.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { effectiveOverride, viewAt, writeOverride } from "./forkState.ts"
import { lastShown, onForkPath } from "./forks.ts"
import { audienceIds, audienceKey } from "./lcmAudience.ts"
import { pickSwipe } from "./lcmFork.ts"
import type { LayerView } from "./lcmLayer.ts"
import { readSummary } from "./lcmReads.ts"
import { NotFound } from "./ops.ts"
import { firstStagePosition, stageContexts, stageStateAt, stageView } from "./stageAudience.ts"

/** The newest message shown on the fork in view, including trailing insertions. */
export const summaryTip = (sql: SqlClient.SqlClient, chatId: string) =>
  Effect.gen(function* () {
    const fork = yield* viewAt(sql, chatId, null)
    const [row] = yield* sql<{
      id: string
      tip_slot_id: string | null
    }>`SELECT id, tip_slot_id FROM forks WHERE id=${fork}`
    return row ? yield* lastShown(sql, chatId, row) : null
  })

/**
 * The view `stageId` reads at `leaf` (null: the fork's newest message): the character's `view`,
 * with the agent's member when that stage keeps a history of its own. Absent and `""` are the
 * Writer. A per-turn stage reads what the chat does; a stage the workflow doesn't have is
 * NotFound, never the Writer's in its place. Inside a fork scope (`inFork`).
 */
export const stageScope = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  chatId: string,
  leaf: string | null,
  stageId: string | undefined,
  view?: LayerView
) {
  if (agentToken(view?.identities) !== undefined) return yield* new NotFound({ entity: "summary viewer", id: chatId })
  const at = leaf ?? (yield* summaryTip(sql, chatId))
  const scoped = yield* stageView(sql, userId, chatId, at, stageId ?? "", view)
  if (stageId && agentToken(scoped?.identities) === undefined) {
    const state = yield* stageStateAt(sql, chatId, at)
    if (state.workflowBinding && !(yield* stageContexts(sql, userId, state)).some((c) => c.stageId === stageId))
      return yield* new NotFound({ entity: "workflow agent", id: stageId })
  }
  return scoped
})

/** The rows (alias `alias`) of one history: an agent's own, or with no `token` those of no agent. */
export const ownedBy = (sql: SqlClient.SqlClient, alias: string, token: string | undefined) =>
  token === undefined
    ? sql`(${sql.literal(alias)}.audience_json IS NULL OR NOT EXISTS (
        SELECT 1 FROM json_each(${sql.literal(alias)}.audience_json) m WHERE substr(m.value, 1, 7) = '@agent:'))`
    : sql`(${sql.literal(alias)}.audience_json IS NOT NULL AND EXISTS (
        SELECT 1 FROM json_each(${sql.literal(alias)}.audience_json) m WHERE m.value = ${token}))`

/** Resolve both endpoints against this fork, never against a fork inferred from the target id. */
const targetFork = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  chatId: string,
  row: { first_slot_id: string; last_slot_id: string }
) {
  const [fork] = yield* sql<{ id: string; tip_slot_id: string | null }>`SELECT id, tip_slot_id FROM forks
    WHERE id=${yield* viewAt(sql, chatId, null)} AND chat_id=${chatId} AND deleted_at IS NULL AND purged_at IS NULL`
  if (
    !fork?.tip_slot_id ||
    !(yield* onForkPath(sql, chatId, fork, row.first_slot_id)) ||
    !(yield* onForkPath(sql, chatId, fork, row.last_slot_id))
  )
    return undefined
  const leaf = yield* lastShown(sql, chatId, fork)
  return leaf === null ? undefined : { id: fork.id, leaf }
})

/** Resolve the picked member of this exact source group and character history. Equal ranges
 * alone also match independent generations and copies for other characters. */
export const existingCopy = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  fork: string,
  root: string,
  audience: string
) {
  const rows = yield* sql<{ id: string }>`SELECT s.id FROM summary_sources src
    JOIN fork_overrides o ON o.id=${effectiveOverride(sql, "summary_swipe", fork, "src.root_id")}
    JOIN summaries s ON s.id=o.value_id
    WHERE src.copied_from=${root} AND s.audience_json=${audience}
      AND s.sealed=1 AND s.status IN ('complete','truncated')`
  for (const { id } of rows) if ((yield* readSummary(sql, userId, id)).status !== "superseded") return id
  return undefined
})

/** A by-id operation starts from a row in the selected history. A selected group can still
 * list and pick its other swipes. A superseded part can still be opened for expansion. */
const summaryAccess = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  summaryId: string,
  stageId: string | undefined,
  writing: boolean
) {
  const [row] = yield* sql<{
    chat_id: string
    first_slot_id: string
    last_slot_id: string
    root: string
    pinned_root: number
    audience_json: string | null
  }>`SELECT s.chat_id, s.first_slot_id, s.last_slot_id, g.id AS root, g.swipe_pinned AS pinned_root, s.audience_json
    FROM summaries s JOIN summaries g ON g.id=coalesce(s.swipe_of,s.id) WHERE s.id=${summaryId} AND s.sealed=1`
  const missing = () => new NotFound({ entity: "summary", id: summaryId })
  if (!row) return yield* missing()
  const token = agentToken((yield* stageScope(sql, userId, row.chat_id, null, stageId))?.identities)
  const audience = row.audience_json === null ? undefined : audienceIds(row.audience_json)
  const owner = agentToken(audience)
  if ((writing && stageId && !token) || (owner !== undefined && owner !== token)) return yield* missing()
  const inherited = token !== undefined && owner === undefined
  let copy: string | undefined
  // Ordinary unpinned summaries retain their historical by-id reads from earlier fork points.
  if (token !== undefined || row.pinned_root || writing || stageId) {
    const fork = yield* targetFork(sql, row.chat_id, row)
    if (!fork) return yield* missing()
    if (token === undefined && !row.pinned_root) return { token, inherited, copy }
    const summary = yield* readSummary(sql, userId, summaryId)
    if (summary.status === "superseded" && (writing || !summary.fresh)) return yield* missing()
    if (owner && !summary.fresh) {
      const [sibling] = yield* sql`SELECT 1 FROM summarization_jobs
        WHERE result_summary_id=${summaryId} AND fork_id IS NOT NULL AND fork_id<>${fork.id}`
      if (sibling) return yield* missing()
    }
    if (inherited && token !== undefined) {
      if (!summary.fresh || summary.status === "failed") return yield* missing()
      const privateFrom = yield* firstStagePosition(sql, row.chat_id, fork.leaf, token)
      if (privateFrom !== null && summary.to > privateFrom) return yield* missing()
      copy = yield* existingCopy(sql, userId, fork.id, row.root, audienceKey([...(audience ?? []), token]))
      if (copy && !writing) return yield* missing()
    }
  }
  return { token, inherited, copy }
})

export const requireReadable = (sql: SqlClient.SqlClient, userId: UserId, summaryId: string, stageId?: string) =>
  summaryAccess(sql, userId, summaryId, stageId, false)

export const summaryTarget = (sql: SqlClient.SqlClient, userId: UserId, summaryId: string, stageId?: string) =>
  summaryAccess(sql, userId, summaryId, stageId, true)

/** Even with an omitted selector the Writer may be persistent and cannot retry a shared job. */
export const requireOwnJob = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  chatId: string,
  jobId: string,
  stageId: string | undefined
) {
  const [row] = yield* sql<{
    first_slot_id: string
    last_slot_id: string
    audience_json: string | null
    fork_id: string | null
  }>`SELECT first_slot_id, last_slot_id, audience_json, fork_id FROM summarization_jobs
    WHERE id=${jobId} AND chat_id=${chatId}`
  const fork = row && (yield* targetFork(sql, chatId, row))
  if (!row || !fork || (row.fork_id !== null && row.fork_id !== fork.id))
    return yield* new NotFound({ entity: "summary target", id: jobId })
  const owner = agentToken(row.audience_json === null ? undefined : audienceIds(row.audience_json))
  const token = agentToken((yield* stageScope(sql, userId, chatId, fork.leaf, stageId))?.identities)
  if ((stageId && token === undefined) || token !== owner)
    return yield* new NotFound({ entity: "summary target", id: jobId })
})

/**
 * Copies an inherited summary's swipe group into the agent's own history, showing the text this
 * fork shows, and picks it here. Inputs, parts and each swipe's generation stay referenced, so
 * freshness, expansion and the recorded requests are the original's. `copied` maps summaries
 * already copied in the same write, so a copied condensation reads its copied parts. Returns
 * the copy's row and its revision of each original one.
 */
export const copyToAgent = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  summaryId: string,
  token: string,
  copied: ReadonlyMap<string, { readonly id: string; readonly revisionId: string }> = new Map()
) {
  const shown = yield* readSummary(sql, userId, summaryId)
  const fork = { id: (yield* viewAt(sql, shown.chatId, null))!, chatId: shown.chatId }
  const members = yield* sql<{
    id: string
    root: string
    first_slot_id: string
    audience_json: string | null
    shown_revision: string
  }>`SELECT s.id, coalesce(s.swipe_of, s.id) AS root, s.first_slot_id, s.audience_json,
      coalesce(o.value_id, s.selected_revision_id) AS shown_revision
    FROM summaries s LEFT JOIN fork_overrides o ON o.id=${effectiveOverride(sql, "summary_revision", fork.id, "s.id")}
    WHERE coalesce(s.swipe_of, s.id)=(SELECT coalesce(swipe_of, id) FROM summaries WHERE id=${summaryId})
      AND s.sealed=1 AND s.status <> 'failed'
    ORDER BY s.swipe_of IS NOT NULL, s.rowid`
  const target = members.find((m) => m.id === summaryId)
  if (!target || members[0]!.id !== target.root) return yield* new NotFound({ entity: "summary", id: summaryId })
  const audience = audienceKey([
    ...(characterIds(target.audience_json === null ? undefined : audienceIds(target.audience_json)) ?? []),
    token
  ])
  const now = Date.now()
  const ids = new Map(members.map((m) => [m.id, uuidv7()]))
  const revisions = new Map<string, string>()
  for (const member of members) {
    const id = ids.get(member.id)!
    // One swipe each, holding the text this fork shows for it: the row's shown one for its swipe.
    const swipes = yield* sql<{ swipe: string; text_id: string }>`SELECT w.id AS swipe,
        CASE WHEN w.id=(SELECT coalesce(amends_revision_id, id) FROM summary_revisions WHERE id=${member.shown_revision})
          THEN ${member.shown_revision} ELSE coalesce(o.value_id, w.id) END AS text_id
      FROM summary_revisions w
      LEFT JOIN fork_overrides o ON o.id=${effectiveOverride(sql, "summary_replace", fork.id, "w.id")}
      WHERE w.summary_id=${member.id} AND w.amends_revision_id IS NULL ORDER BY w.seq`
    for (const { swipe, text_id } of swipes) {
      const revision = uuidv7()
      yield* sql`INSERT INTO summary_revisions (id, summary_id, content, rollout_id, token_count, origin, created_at)
        SELECT ${revision}, ${id}, t.content, w.rollout_id, t.token_count, t.origin, t.created_at
        FROM summary_revisions t JOIN summary_revisions w ON w.id=${swipe} WHERE t.id=${text_id}`
      revisions.set(swipe, revision)
      revisions.set(text_id, revision)
    }
    yield* sql`INSERT INTO summaries (id, chat_id, level, selected_revision_id, first_slot_id, last_slot_id, slot_count,
        status, rollout_id, batch_id, created_at, images_json, audience_json, input_token_count, swipe_of, swipe_pinned, note_ids_json)
      SELECT ${id}, chat_id, level, ${revisions.get(member.shown_revision)!}, first_slot_id, last_slot_id, slot_count,
        CASE status WHEN 'superseded' THEN 'complete' ELSE status END, rollout_id, NULL, ${now}, images_json,
        ${audience}, input_token_count, ${member.id === target.root ? null : ids.get(target.root)!}, 1, note_ids_json
      FROM summaries WHERE id=${member.id}`
    yield* sql`INSERT INTO summary_inputs (summary_id, ordinal, slot_id, version_id, amend_count)
      SELECT ${id}, ordinal, slot_id, version_id, amend_count FROM summary_inputs WHERE summary_id=${member.id}`
    for (const part of yield* sql<{ ordinal: number; parent_id: string; parent_revision_id: string }>`
      SELECT ordinal, parent_id, parent_revision_id FROM summary_parents WHERE summary_id=${member.id} ORDER BY ordinal`) {
      const own = copied.get(part.parent_id)
      yield* sql`INSERT INTO summary_parents ${sql.insert({
        summary_id: id,
        ordinal: part.ordinal,
        parent_id: own?.id ?? part.parent_id,
        parent_revision_id: own?.revisionId ?? part.parent_revision_id
      })}`
    }
    yield* sql`UPDATE summaries SET sealed=1 WHERE id=${id}`
  }
  yield* sql`INSERT INTO summary_sources(root_id, copied_from) VALUES (${ids.get(target.root)!}, ${target.root})`
  const id = ids.get(summaryId)!
  const revisionId = revisions.get(shown.revisionId)!
  yield* pickSwipe(
    sql,
    shown.chatId,
    { root: ids.get(target.root)!, first_slot_id: target.first_slot_id },
    id,
    revisionId
  )
  // The agent's own condensations of the original no longer hold what it reads there.
  const above = yield* sql<{ id: string; first_slot_id: string }>`WITH RECURSIVE up(id) AS (
      SELECT value FROM json_each(${JSON.stringify(members.map((m) => m.id))})
      UNION SELECT p.summary_id FROM summary_parents p JOIN up ON p.parent_id=up.id
    ) SELECT s.id, s.first_slot_id FROM up JOIN summaries s ON s.id=up.id WHERE s.sealed=1 AND ${ownedBy(sql, "s", token)}`
  for (const parent of above) {
    const summary = yield* readSummary(sql, userId, parent.id)
    if (summary.status === "superseded" || summary.origin === "user" || summary.origin === "imported") continue
    yield* writeOverride(sql, fork, {
      kind: "summary_superseded",
      targetId: parent.id,
      slotId: parent.first_slot_id,
      valueId: id,
      flag: null
    })
  }
  return { id, revisionId, revisions }
})

/**
 * The inherited summaries among `rows` an agent doesn't use because one of its own stands over
 * some of the same messages, except the parts its own were condensed from.
 */
export const displacedByOwn = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, rows: ReadonlyArray<Summary>) {
  const own = rows.filter(
    (s) =>
      agentToken(s.audience) !== undefined &&
      (s.status === "complete" || s.status === "truncated") &&
      (s.fresh || s.origin === "user" || s.origin === "imported")
  )
  const inherited = rows.filter((s) => agentToken(s.audience) === undefined)
  if (own.length === 0 || inherited.length === 0) return new Set<string>()
  const parts = new Set(
    (yield* sql<{ top: string; id: string }>`WITH RECURSIVE parts(top, id) AS (
        SELECT value, value FROM json_each(${JSON.stringify(own.map((s) => s.id))})
        UNION SELECT parts.top, p.parent_id FROM summary_parents p JOIN parts ON p.summary_id=parts.id
      ) SELECT top, id FROM parts`).map((r) => `${r.top}\u0000${r.id}`)
  )
  return new Set(
    inherited
      .filter((s) => own.some((p) => p.from <= s.to && s.from <= p.to && !parts.has(`${p.id}\u0000${s.id}`)))
      .map((s) => s.id)
  )
})

/**
 * What an agent's lists show of `rows`: its own, and the inherited ones it can use, which end
 * before its first private exchange, still match the story and aren't displaced by its own. The
 * chat's failures are the chat's to retry.
 */
export const agentRows = Effect.fnUntraced(function* <S extends Summary>(
  sql: SqlClient.SqlClient,
  chatId: string,
  leaf: string,
  token: string,
  rows: ReadonlyArray<S>,
  own: ReadonlyArray<Summary>
) {
  const privateFrom = yield* firstStagePosition(sql, chatId, leaf, token)
  const displaced = yield* displacedByOwn(sql, [...own, ...rows.filter((s) => agentToken(s.audience) === undefined)])
  return rows.filter(
    (s) =>
      agentToken(s.audience) !== undefined ||
      (s.fresh && s.status !== "failed" && (privateFrom === null || s.to <= privateFrom) && !displaced.has(s.id))
  )
})
