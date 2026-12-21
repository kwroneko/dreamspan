import { noteAccessAt, type NoteSource } from "./lcmNotes.ts"
import { firstStagePosition } from "./stageAudience.ts"
import { agentToken, characterIds } from "@dreamspan/shared/agentAudience.ts"
import { displacedByOwn } from "./lcmStage.ts"
import { pathSegments } from "./pathSegments.ts"
import { summaryChoices } from "./lcmFork.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { Summary } from "@dreamspan/shared/lcm.ts"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { readSummary, SummaryReads, primeSummaryReads } from "./lcmReads.ts"
import { audienceIds, audienceKey, audienceScope, firstUnknownPosition, inputsKnown } from "./lcmAudience.ts"
import { slotDeletedIn, viewAt } from "./forkState.ts"
import { activePathSlots, validCompactionsOnPath } from "./thinkingPreservation.ts"

import {
  followsInDisplay,
  insertedOnPath,
  pathView,
  placesOf,
  positionIn,
  seamStale,
  type LcmView
} from "./lcmDisplay.ts"
import { Summary as SummaryClass } from "@dreamspan/shared/lcm.ts"

/** A summary as a layer walk sees it at a seam: covering the gap after it (or before it), stale. */
const extend = (s: Summary, change: Partial<Summary>) => new SummaryClass({ ...s, ...change })

/**
 * Recheck stored lineage before freshness recursion or advancing past originals. With a view of
 * a fork that shows inserted slots, a summary's range is a stretch of that fork's display path
 * (spec/MESSAGE-INSERT.md §3.4): its inputs, or its parts, follow one another there in order with
 * only inserted slots between them, which makes it stale, not inconsistent. A summary with an
 * input the fork doesn't show is inconsistent there and ignored.
 */
export const lineageValidator = (sql: SqlClient.SqlClient, userId: UserId, view?: LcmView) => {
  const memo = new Map<string, boolean>()
  const valid = (id: string): Effect.Effect<boolean, import("effect/sql").SqlError.SqlError> =>
    Effect.gen(function* () {
      if (memo.has(id)) return memo.get(id)!
      // Without inserted slots in view, the check is structural: the same in every fork.
      const kept = view?.pieces ? null : yield* SummaryReads
      const known = kept?.valid.get(id)
      if (known !== undefined) {
        memo.set(id, known)
        return known
      }
      const answer = yield* check(id)
      kept?.valid.set(id, answer)
      return answer
    })
  const check = (id: string): Effect.Effect<boolean, import("effect/sql").SqlError.SqlError> =>
    Effect.gen(function* () {
      memo.set(id, false)
      const [summary] = yield* sql<{
        chat_id: string
        level: number
        first_slot_id: string
        last_slot_id: string
        slot_count: number
        selected_revision_id: string
      }>`
      SELECT s.* FROM summaries s JOIN chats c ON c.id=s.chat_id
      WHERE s.id=${id} AND c.owner_user_id=${userId} AND c.deleted_at IS NULL AND s.sealed=1
        AND EXISTS(SELECT 1 FROM summary_revisions r WHERE r.id=s.selected_revision_id AND r.summary_id=s.id)`
      if (!summary) return false
      if (view?.pieces) {
        const ok = yield* displayValid({ ...summary, id })
        if (ok) memo.set(id, true)
        return ok
      }
      const chain = yield* sql<{ id: string; parent_slot_id: string | null }>`
      WITH RECURSIVE chain(id,parent_slot_id,n) AS (
        SELECT id,parent_slot_id,1 FROM slots WHERE id=${summary.last_slot_id} AND chat_id=${summary.chat_id}
        UNION ALL SELECT s.id,s.parent_slot_id,c.n+1 FROM slots s JOIN chain c ON s.id=c.parent_slot_id
          WHERE c.n<${summary.slot_count} AND s.chat_id=${summary.chat_id}
      ) SELECT id,parent_slot_id FROM chain ORDER BY n DESC`
      if (chain.length !== summary.slot_count || chain[0]?.id !== summary.first_slot_id) return false
      const inputs = yield* sql<{ ordinal: number; slot_id: string; version_valid: number }>`
      SELECT i.ordinal,i.slot_id,i.version_id IS NULL OR EXISTS(SELECT 1 FROM versions v WHERE v.id=i.version_id AND v.slot_id=i.slot_id) AS version_valid
      FROM summary_inputs i WHERE i.summary_id=${id} ORDER BY i.ordinal`
      const children = yield* sql<{
        ordinal: number
        parent_id: string
        level: number
        first_slot_id: string
        last_slot_id: string
        slot_count: number
        chat_id: string
        status: string
        revision_valid: number
      }>`
      SELECT p.ordinal,p.parent_id,c.level,c.first_slot_id,c.last_slot_id,c.slot_count,c.chat_id,c.status,
        EXISTS(SELECT 1 FROM summary_revisions r WHERE r.id=p.parent_revision_id AND r.summary_id=c.id) AS revision_valid
      FROM summary_parents p LEFT JOIN summaries c ON c.id=p.parent_id WHERE p.summary_id=${id} ORDER BY p.ordinal`
      if (summary.level === 1) {
        if (
          children.length ||
          inputs.length !== chain.length ||
          inputs.some((i, n) => i.ordinal !== n || i.slot_id !== chain[n]!.id || !i.version_valid)
        )
          return false
      } else {
        if (inputs.length || !children.length) return false
        let at = 0
        for (const [n, child] of children.entries()) {
          if (
            child.ordinal !== n ||
            child.level >= summary.level ||
            child.chat_id !== summary.chat_id ||
            child.status === "failed" ||
            !child.revision_valid ||
            child.first_slot_id !== chain[at]?.id ||
            child.last_slot_id !== chain[at + child.slot_count - 1]?.id ||
            !(yield* valid(child.parent_id))
          )
            return false
          at += child.slot_count
        }
        if (at !== chain.length) return false
      }
      memo.set(id, true)
      return true
    })
  const displayValid = (summary: {
    id: string
    chat_id: string
    level: number
    first_slot_id: string
    last_slot_id: string
    slot_count: number
  }) =>
    Effect.gen(function* () {
      const pieces = view!.pieces!
      const facts = (yield* SummaryReads)?.facts.find((f) => f.fork === view!.fork && f.rows.has(summary.id))
      const inputs =
        facts?.inputs.get(summary.id) ??
        (yield* sql<{ ordinal: number; slot_id: string; version_valid: number }>`
        SELECT i.ordinal, i.slot_id, i.version_id IS NULL OR EXISTS(SELECT 1 FROM versions v WHERE v.id=i.version_id AND v.slot_id=i.slot_id) AS version_valid
        FROM summary_inputs i WHERE i.summary_id=${summary.id} ORDER BY i.ordinal`)
      const children =
        facts?.children.get(summary.id) ??
        (yield* sql<{
          ordinal: number
          parent_id: string
          level: number
          first_slot_id: string
          last_slot_id: string
          slot_count: number
          chat_id: string
          status: string
          revision_valid: number
        }>`
        SELECT p.ordinal,p.parent_id,c.level,c.first_slot_id,c.last_slot_id,c.slot_count,c.chat_id,c.status,
          EXISTS(SELECT 1 FROM summary_revisions r WHERE r.id=p.parent_revision_id AND r.summary_id=c.id) AS revision_valid
        FROM summary_parents p LEFT JOIN summaries c ON c.id=p.parent_id WHERE p.summary_id=${summary.id} ORDER BY p.ordinal`)
      const places = yield* placesOf(sql, summary.chat_id, [
        summary.first_slot_id,
        summary.last_slot_id,
        ...inputs.map((i) => i.slot_id),
        ...children.flatMap((c) => (c.first_slot_id ? [c.first_slot_id, c.last_slot_id] : []))
      ])
      const at = (slot: string) => positionIn(pieces, places.get(slot))
      const start = at(summary.first_slot_id),
        end = at(summary.last_slot_id)
      if (summary.level === 1)
        return (
          !children.length &&
          inputs.length === summary.slot_count &&
          inputs.every((i, n) => i.ordinal === n && i.version_valid) &&
          inputs[0]?.slot_id === summary.first_slot_id &&
          inputs.at(-1)?.slot_id === summary.last_slot_id &&
          followsInDisplay(
            pieces,
            inputs.map((i) => [at(i.slot_id), at(i.slot_id)] as const),
            start,
            end
          )
        )
      if (inputs.length || !children.length) return false
      let count = 0
      for (const [n, child] of children.entries()) {
        if (
          child.ordinal !== n ||
          child.level >= summary.level ||
          child.chat_id !== summary.chat_id ||
          child.status === "failed" ||
          !child.revision_valid ||
          !(yield* valid(child.parent_id))
        )
          return false
        count += child.slot_count
      }
      return (
        count === summary.slot_count &&
        followsInDisplay(
          pieces,
          children.map((c) => [at(c.first_slot_id), at(c.last_slot_id)] as const),
          start,
          end
        )
      )
    })
  return valid
}

/**
 * A separate context's view of the summaries (spec/CHARACTER-CONTEXT.md §2.3): its character's
 * identities. Its layer is the shared summaries ending before its first message it didn't know,
 * then summaries whose audience is among its identities. Absent: the shared summaries only.
 */
export interface LayerView {
  readonly identities: ReadonlyArray<string>
  /** A summary chunk uses its planning view even when the chunk ends before its join. */
  readonly unknownFrom?: number | null
  /** Only a planner under pressure can advance an established shared prefix. */
  readonly adoptShared?: boolean
}

const selectLayer = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  chatId: string,
  leaf: string | null,
  partialBatch = false,
  view?: LayerView,
  excludeDeletedInputs = false,
  compactionScope?: string | null,
  noteSource: NoteSource = leaf,
  pinLeaf: string | null = leaf
) =>
  Effect.gen(function* () {
    const [any] = yield* sql<{
      present: number
    }>`SELECT EXISTS(SELECT 1 FROM summaries s JOIN chats c ON c.id = s.chat_id WHERE s.chat_id = ${chatId} AND c.owner_user_id = ${userId} AND c.deleted_at IS NULL AND s.sealed = 1 AND s.status IN ('complete', 'truncated')) AS present`
    if (!any?.present) return { summaries: [], cursor: null, cursorDepth: -1 }
    if (leaf !== null) yield* primeSummaryReads(sql, userId, chatId, leaf)
    // In a fork that shows inserted slots, the path is its display path, and the numbers are positions.
    const shown = yield* pathView(sql, chatId, leaf)
    const candidates = yield* sql<{
      id: string
      note_ids_json: string | null
    }>`${pathSegments(sql, chatId, leaf, null)}, path(id) AS MATERIALIZED (
      SELECT p.id FROM segments g CROSS JOIN slots p ON p.chain_id=g.chain_id AND p.depth BETWEEN g.lo AND g.hi ORDER BY p.depth DESC
    ) SELECT s.id, s.note_ids_json FROM ${shown ? sql`(SELECT id FROM path UNION SELECT value FROM json_each(${insertedOnPath(shown)})) path` : sql`path`}
      CROSS JOIN summaries s INDEXED BY summaries_last_slot ON s.last_slot_id = path.id
      WHERE s.chat_id = ${chatId} AND s.sealed = 1 AND s.status IN ('complete', 'truncated')
        AND (${partialBatch ? 1 : 0} OR s.batch_id IS NULL OR NOT EXISTS (SELECT 1 FROM summarization_jobs j INDEXED BY summarization_jobs_batch
          WHERE j.chat_id = s.chat_id AND j.batch_id = s.batch_id AND j.status IN ('pending', 'processing')))
        AND ${audienceScope(sql, "s", view?.identities)}`

    const token = agentToken(view?.identities)
    const privateFrom = token && leaf && candidates.length ? yield* firstStagePosition(sql, chatId, leaf, token) : null
    const valid = lineageValidator(sql, userId, shown ?? undefined)
    const memo = new Map<string, Summary>()
    const found: Array<Summary> = []
    // A view (db/lcmAudience.ts): the shared summaries end before its first message it didn't know.
    const unknownFrom =
      view === undefined || leaf === null
        ? null
        : view.unknownFrom !== undefined
          ? view.unknownFrom
          : yield* firstUnknownPosition(sql, chatId, leaf, view.identities)
    const sharedEnds =
      unknownFrom === null
        ? null
        : new Map(
            (yield* sql<{
              id: string
              depth: number
              chain_id: string
              slot: string
            }>`SELECT s.id, b.depth, b.chain_id, b.id AS slot FROM json_each(${JSON.stringify(candidates.map((c) => c.id))}) c
              JOIN summaries s ON s.id = c.value JOIN slots b ON b.id = s.last_slot_id WHERE s.audience_json IS NULL`).map(
              (row) =>
                [
                  row.id,
                  shown
                    ? (positionIn(shown.pieces, { id: row.slot, chainId: row.chain_id, depth: row.depth }) ?? -1)
                    : row.depth
                ] as const
            )
          )
    const kept = yield* SummaryReads
    const fork = yield* viewAt(sql, chatId, leaf)
    // Keep the last accepted common prefix until this context, independently, needs to compact.
    // A summary job reads a shorter prefix, but its pins and note access come from the planning leaf.
    let inherited: Map<string, string> | undefined
    if (token && view && !view.adoptShared && leaf && candidates.length) {
      const [pin] = yield* sql<{ parts: string }>`${pathSegments(sql, chatId, pinLeaf, null)},
        path AS (SELECT p.id,p.depth FROM segments g CROSS JOIN slots p ON p.chain_id=g.chain_id AND p.depth BETWEEN g.lo AND g.hi)
        SELECT json_extract(v.value,'$.inherited') AS parts FROM path
        JOIN lcm_reply_maintenance m ON m.leaf_slot_id=path.id JOIN json_each(m.pins_json,'$.views') v
        WHERE m.chat_id=${chatId} AND m.fork_id IS ${fork} AND v.key=${audienceKey(view.identities)}
        AND json_type(v.value,'$.inherited')='array' ORDER BY path.depth DESC LIMIT 1`
      if (pin) inherited = new Map(JSON.parse(pin.parts) as [string, string][])
    }
    const allowed = yield* noteAccessAt(sql, chatId, noteSource, view?.identities)
    for (const candidate of candidates) {
      if (!allowed(candidate.note_ids_json)) continue
      if (sharedEnds !== null && (sharedEnds.get(candidate.id) ?? -1) >= unknownFrom!) continue
      const checked = shown ? undefined : kept?.valid.get(candidate.id)
      if (!(checked ?? (yield* valid(candidate.id)))) continue
      const pinned = inherited?.get(candidate.id)
      const summary = pinned
        ? yield* readSummary(sql, userId, candidate.id, pinned, new Map(), shown ?? undefined)
        : (kept?.projections.get(`${fork}\u0000${candidate.id}`) ??
          (yield* readSummary(sql, userId, candidate.id, undefined, memo, shown ?? undefined)))
      if (token) {
        if (inherited && !agentToken(summary.audience) && !pinned) continue
        // A shared summary cannot replace a private exchange, even when its story version is identical.
        if (!summary.fresh || (!agentToken(summary.audience) && privateFrom !== null && summary.to > privateFrom))
          continue
        if (unknownFrom !== null && !characterIds(summary.audience) && summary.to > unknownFrom) continue
      }
      memo.set(candidate.id, summary)
      if (
        summary.status === "superseded" ||
        (shown
          ? summary.to - summary.from + 1 < summary.slotCount
          : summary.to - summary.from + 1 !== summary.slotCount) ||
        (summary.content === "" && !summary.fresh)
      )
        continue
      // Planning still sees stale summaries so it can refresh them. A request must not
      // reuse their text after a branch deletes any source, including below a condensation.
      if (excludeDeletedInputs && !summary.fresh) {
        const fork = yield* viewAt(sql, chatId, leaf)
        const [deleted] = yield* sql`WITH RECURSIVE sources(id) AS (
          SELECT ${summary.id}
          UNION SELECT p.parent_id FROM summary_parents p JOIN sources s ON p.summary_id = s.id
        ) SELECT 1 FROM sources source JOIN summary_inputs i ON i.summary_id = source.id
          JOIN slots input ON input.id = i.slot_id
          WHERE i.version_id IS NOT NULL AND ${slotDeletedIn(sql, fork, "input")} LIMIT 1`
        if (deleted) continue
      }
      // A stale one only when the view knew every message it was written from.
      if (
        view !== undefined &&
        !summary.fresh &&
        !(yield* inputsKnown(sql, summary.id, view.identities, yield* viewAt(sql, chatId, leaf)))
      )
        continue
      found.push(summary)
    }
    const ending = new Map<number, Array<Summary>>()
    // An agent's own summary stands in place of the chat's over the same messages (db/lcmStage.ts).
    const displaced = agentToken(view?.identities) ? yield* displacedByOwn(sql, found) : new Set<string>()
    const usable = displaced.size ? found.filter((s) => !displaced.has(s.id)) : found
    for (const summary of shown ? seamStale(usable, shown.pieces, shown.end + 1, extend) : usable) {
      if (token && !summary.fresh) continue
      const options = ending.get(summary.to) ?? []
      options.push(summary)
      ending.set(summary.to, options)
    }
    const choices = yield* summaryChoices(sql, chatId)
    const redirects = new Map(choices.map((c) => [c.summary_id, c.chosen_id]))
    const activeChoice = (id: string): string => {
      const seen = new Set<string>()
      while (redirects.has(id) && redirects.get(id)! !== id && !seen.has(id)) {
        seen.add(id)
        id = redirects.get(id)!
      }
      return id
    }
    const chosen = new Set(choices.filter((c) => c.summary_id !== c.chosen_id).map((c) => activeChoice(c.chosen_id)))
    const dismissed = new Set(choices.filter((c) => c.summary_id !== c.chosen_id).map((c) => c.summary_id))
    if (dismissed.size)
      for (const [end, options] of ending) {
        const allowed = options.filter((s) => !dismissed.has(s.id))
        if (allowed.length) ending.set(end, allowed)
        else ending.delete(end)
      }
    const protectedChoice = (s: Summary) => !dismissed.has(s.id) && (s.origin === "user" || s.origin === "imported")
    const protectedSummaries = [...ending.values()].flat().filter(protectedChoice)
    const includesChoice = (s: Summary, manual: Summary): boolean =>
      s.children.some((child) =>
        child.summaryId === manual.id
          ? child.revisionId === manual.revisionId
          : memo.has(child.summaryId) && includesChoice(memo.get(child.summaryId)!, manual)
      )
    if (protectedSummaries.length)
      for (const [end, options] of ending) {
        const allowed = options.filter(
          (s) =>
            !protectedSummaries.some(
              (manual) =>
                s.id !== manual.id &&
                s.origin === "generated" &&
                s.level >= manual.level &&
                s.from <= manual.from &&
                s.to >= manual.to &&
                !includesChoice(s, manual)
            )
        )
        if (allowed.length) ending.set(end, allowed)
        else ending.delete(end)
      }
    for (const options of ending.values())
      options.sort(
        (a, b) =>
          Number(protectedChoice(b)) - Number(protectedChoice(a)) ||
          Number(chosen.has(b.id)) - Number(chosen.has(a.id)) ||
          Number(b.fresh) - Number(a.fresh) ||
          b.level - a.level ||
          b.id.localeCompare(a.id)
      )
    let selected: Array<Summary> = []
    let expected: number | undefined
    for (const [end, options] of [...ending].sort(([a], [b]) => b - a)) {
      if (expected !== undefined && end > expected) continue
      if (expected !== undefined && end < expected) selected = []
      const summary = options[0]!
      selected.unshift(summary)
      expected = summary.from - 1
    }
    if (expected !== 0) {
      // Allow an LCM layer to seamlessly continue right after an active, usable root
      // provider-native compaction covering [1..expected] (never in speaker-restricted views).
      let coveredByCompaction = false
      if (expected !== undefined && expected > 0 && leaf !== null && !characterIds(view?.identities)) {
        const compPath = yield* activePathSlots(sql, chatId, leaf)
        const comps = yield* validCompactionsOnPath(sql, chatId, compPath, {
          stageId: token ?? "",
          activeOnly: true,
          noteSource
        })
        if (comps.length > 0) {
          const posBySlot = new Map(compPath.map((p) => [p.slotId, p.position]))
          const firstVisiblePos = compPath.find((p) => p.visibleVersionId !== null)?.position ?? 0
          coveredByCompaction = comps.some((c) => {
            const cFirst = posBySlot.get(c.first_slot_id)
            const cLast = posBySlot.get(c.last_slot_id)
            if (cFirst === undefined || cLast === undefined) return false
            if (cFirst > firstVisiblePos) return false
            if (cLast + 1 !== expected) return false
            if (compactionScope !== undefined) {
              const readable = c.format === "anthropic_compaction" && Boolean(c.content_text?.trim())
              return readable || (compactionScope !== null && c.scope_key === compactionScope)
            }
            return true
          })
        }
      }
      if (!coveredByCompaction) selected = []
    }
    // Candidate projections omit L1 inputs; expose only complete summary DTOs to consumers.
    selected = yield* Effect.forEach(selected, (s) =>
      Effect.map(readSummary(sql, userId, s.id, inherited?.get(s.id), undefined, shown ?? undefined), (full) =>
        s === full
          ? full
          : extend(full, {
              firstSlotId: s.firstSlotId,
              lastSlotId: s.lastSlotId,
              from: s.from,
              to: s.to,
              fresh: s.fresh
            })
      )
    )
    const newest = selected.at(-1)
    // `cursorDepth` is the cursor's position on the display path: its depth in a fork without insertions.
    return { summaries: selected, cursor: newest?.lastSlotId ?? null, cursorDepth: newest ? newest.to - 1 : -1 }
  })

/** All consumers in one read transaction share the same selected layer, including its order. */
export const selectSummaryLayer: typeof selectLayer = (...args) =>
  Effect.gen(function* () {
    const kept = yield* SummaryReads
    const [
      ,
      userId,
      chatId,
      leaf,
      partial = false,
      view,
      excludeDeleted = false,
      compactionScope,
      noteSource = leaf,
      pinLeaf = leaf
    ] = args
    const fork = yield* viewAt(args[0], chatId, leaf)
    const key = JSON.stringify([
      userId,
      chatId,
      leaf,
      fork,
      partial,
      view ?? null,
      excludeDeleted,
      compactionScope ?? null,
      noteSource,
      pinLeaf
    ])
    const hit = kept?.layers.get(key)
    if (hit) return hit
    if (partial && kept?.facts.some((f) => f.fork === fork && [...f.rows.values()].every((r) => r.batch_id === null))) {
      const shared = kept.layers.get(
        JSON.stringify([
          userId,
          chatId,
          leaf,
          fork,
          false,
          view ?? null,
          excludeDeleted,
          compactionScope ?? null,
          noteSource
        ])
      )
      if (shared) return shared
    }
    const layer = yield* selectLayer(...args)
    kept?.layers.set(key, layer)
    return layer
  })

/**
 * A rerun or absorption can name parts below the selected layer. Only the selected hierarchy
 * grants access to another audience's parts, at the exact revisions its edges pin. Resolve
 * again before assembly in case a pick, a visibility change or a new attempt displaced it.
 */
export const condensationParts = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  chatId: string,
  leaf: string,
  audience: string | null,
  ids: readonly string[]
) {
  const identities = audience === null ? undefined : audienceIds(audience)
  const token = agentToken(identities)
  const pins = new Map<string, string>()
  if (token && identities) {
    const layer = yield* selectSummaryLayer(sql, userId, chatId, leaf, true, { identities }, true)
    for (const s of layer.summaries) pins.set(s.id, s.revisionId)
    if (ids.some((id) => !pins.has(id)) && layer.summaries.some((s) => s.children.length)) {
      const descendants = yield* sql<{ id: string; revision: string }>`WITH RECURSIVE parts(id,revision) AS (
          SELECT p.parent_id,p.parent_revision_id FROM json_each(${JSON.stringify([...pins.keys()])}) root
            JOIN summary_parents p ON p.summary_id=root.value
          UNION SELECT p.parent_id,p.parent_revision_id FROM parts JOIN summary_parents p ON p.summary_id=parts.id
        ) SELECT parts.* FROM parts JOIN summaries s ON s.id=parts.id
          WHERE parts.id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
            AND s.chat_id=${chatId} AND ${audienceScope(sql, "s", identities)}`
      for (const part of descendants) pins.set(part.id, part.revision)
    }
  }
  const children: Summary[] = []
  let privateFrom: number | null | undefined
  for (const id of ids) {
    const pin = pins.get(id)
    const child = yield* readSummary(sql, userId, id, pin)
    if (token && !child.fresh) return null
    if ((child.audience ? audienceKey(child.audience) : null) !== audience) {
      if (!token || !identities || pin !== child.revisionId) return null
      if (!agentToken(child.audience)) {
        if (privateFrom === undefined) privateFrom = yield* firstStagePosition(sql, chatId, leaf, token)
        if (privateFrom !== null && child.to > privateFrom) return null
      }
      if (!(yield* inputsKnown(sql, child.id, identities, yield* viewAt(sql, chatId, leaf)))) return null
    }
    children.push(child)
  }
  return children
})

/** Failures only stand while their declared inputs still match the viewed path. */
export const selectFailedRanges = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  chatId: string,
  leaf: string | null,
  cursorDepth: number,
  audience: string | null = null
) =>
  Effect.gen(function* () {
    const [any] = yield* sql<{ present: number }>`SELECT EXISTS(SELECT 1 FROM summaries s JOIN chats c ON c.id=s.chat_id
      WHERE s.chat_id=${chatId} AND c.owner_user_id=${userId} AND c.deleted_at IS NULL AND s.sealed=1 AND s.level=1 AND s.status='failed') AS present`
    if (!any?.present) return []
    const shown = yield* pathView(sql, chatId, leaf)
    const rows = yield* sql<{ id: string }>`WITH RECURSIVE path(id) AS (
      SELECT s.id FROM slots s JOIN chats c ON c.id=s.chat_id
        WHERE s.id=${leaf} AND c.id=${chatId} AND c.owner_user_id=${userId} AND c.deleted_at IS NULL
      UNION ALL SELECT s.parent_slot_id FROM slots s JOIN path p ON s.id=p.id WHERE s.parent_slot_id IS NOT NULL
    ) SELECT s.id FROM ${shown ? sql`(SELECT id FROM path UNION SELECT value FROM json_each(${insertedOnPath(shown)})) path` : sql`path`}
      CROSS JOIN summaries s INDEXED BY summaries_last_slot ON s.last_slot_id=path.id
      WHERE s.chat_id=${chatId} AND s.sealed=1 AND s.level=1 AND s.status='failed' AND s.audience_json IS ${audience}`
    const valid = lineageValidator(sql, userId, shown ?? undefined),
      failures: Array<{ id: string; revision: string; from: number; to: number }> = []
    for (const row of rows) {
      if (!(yield* valid(row.id))) continue
      const summary = yield* readSummary(sql, userId, row.id, undefined, undefined, shown ?? undefined)
      if (summary.fresh && summary.from > cursorDepth + 1)
        failures.push({ id: summary.id, revision: summary.revisionId, from: summary.from, to: summary.to })
    }
    return failures.sort((a, b) => a.from - b.from || a.to - b.to || a.id.localeCompare(b.id))
  })
