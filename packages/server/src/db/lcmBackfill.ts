import { agentToken } from "@dreamspan/shared/agentAudience.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { NotFound } from "@dreamspan/shared/errors.ts"
import { stageScope } from "./lcmStage.ts"
import { viewAt } from "./forkState.ts"
// The backfill of a chat that LCM was enabled on (spec/LCM.md §2.11): a `jobs` row of kind
// `lcm-backfill` holding what the user approved, and the rules that stop summarizing at 150% of
// it until they continue. Spending is read from the usage ledger: the summarization requests
// attributed to that history since the user approved. The row says nothing about progress; what is
// left is estimated again from the chat when it is shown.
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import type { BoundRates } from "@dreamspan/shared/lcm.ts"
import { requestInputTokens } from "./requestInput.ts"

export const BACKFILL_KIND = "lcm-backfill"

/** Resolve the UI selector inside the chosen fork. A named stage cannot mutate the ordinary history. */
export const backfillTokenAt = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: UserId,
  chatId: string,
  leaf: string | null,
  stageId?: string
) {
  const token = agentToken((yield* stageScope(sql, userId, chatId, leaf, stageId))?.identities)
  if (stageId && token === undefined) return yield* new NotFound({ entity: "workflow agent", id: stageId })
  return token
})

/** Where spending stops, as a share of what the user approved. */
const CAP_SHARE = 1.5

export interface BackfillPayload {
  readonly chatId: string
  readonly forkId?: string | null
  /** The workflow-qualified agent member. Legacy and ordinary histories have none. */
  readonly stageToken?: string
  readonly leafSlotId: string
  readonly choice: "adopt" | "scratch"
  readonly startedAt: number
  /** Enabled, and waiting for the next reply or "Summarize now" to begin. */
  readonly armed: boolean
  readonly paused: boolean
  readonly capped: boolean
  /** "Summarize now" was pressed: the work goes on without waiting for each reply. */
  readonly drive: boolean
  /** Billed tokens (input, cache and output) and money approved for the work. */
  readonly approvedTokens: number
  readonly approvedCost: number | null
  readonly currency: string | null
  /** Where spending since `startedAt` stops, in the same measures. */
  readonly capTokens: number
  readonly capCost: number | null
  /**
   * What one request of the approved work is expected to bill: the estimate's tokens and money
   * shared over its requests (`expectedPerRequest`). A request in flight counts this much against
   * the cap, or its reservation when that is less, until it settles with its usage. Absent on
   * backfills recorded before (2026-11-29), which count reservations.
   */
  readonly expectedTokens?: number
  readonly expectedCost?: number | null
  /**
   * The summarizing model's bound rates when `expectedCost` was priced (`BoundRates`). The money
   * share is at those prices; a request dispatched at dearer ones counts it scaled by how much
   * dearer (`priceFactor`). Absent or null: in-flight money counts reservations.
   */
  readonly expectedRates?: BoundRates | null
}

/** The estimate's share per request, for counting requests in flight against the cap. */
export const expectedPerRequest = (approved: {
  readonly jobs: number
  readonly tokens: number
  readonly cost: number | null
  readonly currency: string | null
  readonly rates?: BoundRates | null | undefined
}) => ({
  expectedTokens: Math.ceil(approved.tokens / Math.max(1, approved.jobs)),
  expectedCost: approved.cost === null ? null : approved.cost / Math.max(1, approved.jobs),
  expectedRates: approved.rates && approved.rates.currency === approved.currency ? approved.rates : null
})

/**
 * How many times dearer a request's prices (`now`) are than those its share was priced at
 * (`then`): the largest ratio of any rate, so whatever mix of input, output and requests the
 * share holds, it costs at most this much more. Infinite when either is unknown, the currencies
 * differ, or a rate that was free no longer is.
 */
const priceFactor = (then: BoundRates | null | undefined, now: BoundRates | null | undefined) => {
  if (!then || !now || then.currency !== now.currency) return Number.POSITIVE_INFINITY
  let factor = 0
  for (const key of ["input", "output", "request"] as const) {
    const [a, b] = [then[key], now[key]]
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) return Number.POSITIVE_INFINITY
    if (b === 0) continue
    if (a === 0) return Number.POSITIVE_INFINITY
    factor = Math.max(factor, b / a)
  }
  return factor
}

export interface BackfillRow extends BackfillPayload {
  readonly id: string
  readonly ownerUserId: string
  readonly status: "processing" | "complete"
}

interface Raw {
  readonly id: string
  readonly owner_user_id: string
  readonly status: "processing" | "complete" | "pending" | "failed"
  readonly payload_json: string
}

const rowOf = (raw: Raw): BackfillRow => ({
  ...(JSON.parse(raw.payload_json) as BackfillPayload),
  id: raw.id,
  ownerUserId: raw.owner_user_id,
  status: raw.status === "complete" ? "complete" : "processing"
})

/**
 * The history’s newest backfill, live or done; null when it never had one. The kind is written out
 * in the SQL: a partial index (`jobs_lcm_backfill`) is used only when the query names its kind.
 */
export const backfillOf = (sql: SqlClient.SqlClient, chatId: string, forkId?: string | null, token?: string) =>
  Effect.gen(function* () {
    const fork = forkId ?? (yield* viewAt(sql, chatId, null))
    const [raw] = yield* sql<Raw>`SELECT id,owner_user_id,status,payload_json FROM jobs
    WHERE kind='lcm-backfill' AND json_extract(payload_json,'$.chatId')=${chatId}
      AND coalesce(json_extract(payload_json,'$.forkId'),(SELECT current_fork_id FROM chats WHERE id=${chatId})) IS ${fork}
    AND json_extract(payload_json,'$.stageToken') IS ${token ?? null}
    ORDER BY created_at DESC,id DESC LIMIT 1`
    return raw ? rowOf(raw) : null
  })

/** Every character view of a history draws on the same allowance. */
const tokenSql = (audience: string) =>
  `(SELECT m.value FROM json_each(${audience}) m WHERE substr(m.value,1,7)='@agent:' LIMIT 1)`

// The attempt survives a retry, release or reset that clears the job's current rollout.
// In-run requests instead carry their own token. Untagged legacy requests with no
// attempt belong to the ordinary story.
const attemptToken = (rollout: string) =>
  `(SELECT ${tokenSql("sj.audience_json")} FROM summary_attempts sa
    JOIN summarization_jobs sj ON sj.id=sa.job_id WHERE sa.rollout_id=${rollout})`

/** Summary rollouts include their judge requests, but never narrator decisions. Interrupted or
 * unreported requests retain their reservation: a restart cannot prove they were free. */
export const spentSince = (
  sql: SqlClient.SqlClient,
  chatId: string,
  since: number,
  forkId?: string | null,
  token?: string
) =>
  sql<{ tokens: number; cost: number | null; currency: string | null }>`
    SELECT coalesce(sum(CASE WHEN reserved_tokens IS NOT NULL AND usage_source IS NOT 'reported' THEN reserved_tokens
      ELSE ${requestInputTokens(sql)} + coalesce(output, 0) END), 0) AS tokens,
      sum(CASE WHEN reserved_cost IS NOT NULL AND usage_source IS NOT 'reported' THEN reserved_cost ELSE coalesce(cost, reserved_cost) END) AS cost, max(coalesce(cost_currency, reserved_currency)) AS currency
    FROM llm_requests WHERE chat_id = ${chatId} AND started_at >= ${since}
      AND (${forkId ?? null} IS NULL OR EXISTS(SELECT 1 FROM rollouts fr WHERE fr.id=llm_requests.rollout_id AND (fr.fork_id IS NULL OR fr.fork_id=${forkId ?? null}))) AND status <> 'running'
      AND coalesce(summary_stage_token, ${sql.literal(attemptToken("llm_requests.rollout_id"))}) IS ${token ?? null}
      AND (summary_stage_token IS NOT NULL OR purpose IN ('summarize', 'condense') OR (purpose = 'decision' AND EXISTS (
        SELECT 1 FROM rollouts r WHERE r.id = llm_requests.rollout_id AND r.kind IN ('summarize', 'condense'))))`.pipe(
    Effect.map(([row]) => row!)
  )

/**
 * Admission and reservation happen in OpenLlmRequest's transaction, shared by every dispatch.
 * The cap follows actual spending: settled requests count their usage (`spentSince`), and each
 * request in flight, the new one included, counts the estimate's share per request or its
 * reservation (payload bytes and the whole output limit, thinking room included) when that is
 * less. The reservation is the worst case, kept for a request that never reports its usage; a
 * request's settled usage replaces it. So at high reasoning effort a run is held only once actual
 * spending nears the cap, and the first request of a run always fits its approved estimate.
 *
 * The money share was priced when the work was approved; the reservation is priced as the
 * request will be billed. When the prices at dispatch are dearer (a changed price rule, a route
 * override, another model), the share scales by `priceFactor`, and when they can't be compared
 * the reservation counts. So a price change never admits a request at the old prices.
 */
export const admitRequest = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  userId: string,
  request: {
    chatId: string | null
    rolloutId: string | null
    purpose: string
    summaryStageToken?: string
    reservation?: {
      tokens: number
      cost: number | null
      currency: string | null
      rates?: BoundRates | null | undefined
    }
  }
) {
  if (!request.chatId) return { allowed: true, backfillId: null }
  if (request.purpose !== "summarize" && request.purpose !== "condense" && request.purpose !== "decision")
    return { allowed: true, backfillId: null }
  const [rollout] = yield* sql<{ fork_id: string | null; kind: string; token: string | null }>`
    SELECT r.fork_id, r.kind, ${sql.literal(attemptToken("r.id"))} AS token FROM rollouts r WHERE r.id=${request.rolloutId}`
  if (
    request.purpose === "decision" &&
    request.summaryStageToken === undefined &&
    rollout?.kind !== "summarize" &&
    rollout?.kind !== "condense"
  )
    return { allowed: true, backfillId: null }
  const token = request.summaryStageToken ?? rollout?.token ?? undefined
  const row = yield* backfillOf(sql, request.chatId, rollout?.fork_id, token)
  if (!row || row.status === "complete" || row.ownerUserId !== userId) return { allowed: true, backfillId: null }
  if (row.paused || row.capped) return { allowed: false, backfillId: row.id }
  const spent = yield* spentSince(sql, row.chatId, row.startedAt, row.forkId, row.stageToken)
  const bound = request.reservation
  const shareTokens = row.expectedTokens ?? Number.MAX_SAFE_INTEGER
  const factor = priceFactor(row.expectedRates, bound?.rates)
  const scaled = row.expectedCost == null || !Number.isFinite(factor) ? Number.MAX_VALUE : row.expectedCost * factor
  const shareCost = Number.isFinite(scaled) ? scaled : Number.MAX_VALUE
  const [pending] = yield* sql<{
    tokens: number
    cost: number
  }>`SELECT coalesce(sum(min(reserved_tokens, ${shareTokens})), 0) AS tokens,
    coalesce(sum(min(reserved_cost, ${shareCost})), 0) AS cost FROM llm_requests WHERE backfill_id = ${row.id} AND status = 'running'`
  if (
    !bound ||
    spent.tokens + pending!.tokens + Math.min(bound.tokens, shareTokens) > row.capTokens ||
    (row.capCost !== null &&
      (bound.cost === null ||
        bound.currency !== row.currency ||
        (spent.cost ?? 0) + pending!.cost + Math.min(bound.cost, shareCost) > row.capCost))
  ) {
    const { id, ownerUserId: _owner, status: _status, ...payload } = row
    yield* sql`UPDATE jobs SET payload_json = ${JSON.stringify({ ...payload, capped: true })}, updated_at = ${Date.now()} WHERE id = ${id}`
    return { allowed: false, backfillId: row.id }
  }
  return { allowed: true, backfillId: row.id }
})

/** Whether the spending has reached the cap, by tokens or, when both are known, by money. */
export const overCap = (row: BackfillPayload, spent: { tokens: number; cost: number | null }) =>
  spent.tokens >= row.capTokens || (row.capCost !== null && spent.cost !== null && spent.cost >= row.capCost)

/** A cap of 150% of `approved`, counted from what has been spent. */
export const capFor = (
  approved: { readonly tokens: number; readonly cost: number | null },
  spent: { readonly tokens: number; readonly cost: number | null }
) => ({
  capTokens: spent.tokens + Math.ceil(approved.tokens * CAP_SHARE),
  capCost: approved.cost === null ? null : (spent.cost ?? 0) + approved.cost * CAP_SHARE
})

/**
 * Stops the live backfills of a user's chats that have reached their caps. Run before jobs are
 * claimed, so a cap holds however the work was started; a chat stays stopped until Continue.
 */
export const enforceCaps = (sql: SqlClient.SqlClient, userId: string) =>
  Effect.gen(function* () {
    const live = yield* sql<Raw>`SELECT id, owner_user_id, status, payload_json FROM jobs
      WHERE kind = ${BACKFILL_KIND} AND status = 'processing' AND owner_user_id = ${userId}`
    for (const raw of live) {
      const row = rowOf(raw)
      if (row.capped || row.paused) continue
      if (!overCap(row, yield* spentSince(sql, row.chatId, row.startedAt, row.forkId, row.stageToken))) continue
      const { id: _id, ownerUserId: _owner, status: _status, ...payload } = row
      yield* sql`UPDATE jobs SET payload_json = ${JSON.stringify({ ...payload, capped: true })}, updated_at = ${Date.now()}
        WHERE id = ${row.id}`
    }
  })

/** Match both the fork and the agent of the queued job, including character-specific work. */
const liveFor = (job: string) => `SELECT 1 FROM jobs bf WHERE bf.kind = '${BACKFILL_KIND}'
  AND bf.status = 'processing' AND json_extract(bf.payload_json, '$.chatId') = ${job}.chat_id
  AND coalesce(json_extract(bf.payload_json,'$.forkId'),(SELECT current_fork_id FROM chats WHERE id=${job}.chat_id))
    IS coalesce(${job}.fork_id,(SELECT current_fork_id FROM chats WHERE id=${job}.chat_id))
  AND json_extract(bf.payload_json,'$.stageToken') IS ${tokenSql(`${job}.audience_json`)}`

export const heldSql = (job: string) =>
  `EXISTS (${liveFor(job)} AND (json_extract(bf.payload_json, '$.paused') = 1 OR json_extract(bf.payload_json, '$.capped') = 1))`

export const drivenSql = (job: string) =>
  `EXISTS (${liveFor(job)} AND json_extract(bf.payload_json, '$.drive') = 1)`
