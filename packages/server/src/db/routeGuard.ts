// SQLite worker handlers for discount-router RouteGuard vetting, probe spend,
// recent model activity, stickiness lookup, and exact-cost reconciliation (spec/UNOROUTER.md §2.2).
import {
  CacheProbeRecord,
  emptyPassiveStats,
  ObedienceRecord,
  PassiveRouteStats,
  type RouteGuardEntry,
  type RouteGuardSpend,
  RouteVerdict
} from "@dreamspan/shared/routeGuard.ts"
import { Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"
import type { ReadOps, WriteOps } from "./ops.ts"
import { makeProviderQueries } from "./providers.ts"
import { query, transaction } from "./tx.ts"

interface RouteGuardRow {
  readonly model_key: string
  readonly route_id: string
  readonly supplier_key: string | null
  readonly verdict: string
  readonly reason: string | null
  readonly obedience_json: string | null
  readonly cache_probe_json: string | null
  readonly passive_json: string
  readonly updated_at: number
}

const decodeVerdict = Schema.decodeUnknownSync(RouteVerdict)
const decodeObedience = Schema.decodeUnknownSync(ObedienceRecord)
const decodeCacheProbe = Schema.decodeUnknownSync(CacheProbeRecord)
const decodePassive = Schema.decodeUnknownSync(PassiveRouteStats)

const toRouteGuardEntry = (row: RouteGuardRow): RouteGuardEntry => {
  let passive = emptyPassiveStats()
  try {
    passive = decodePassive(JSON.parse(row.passive_json))
  } catch {
    passive = emptyPassiveStats()
  }
  let obedience: RouteGuardEntry["obedience"] = null
  if (row.obedience_json !== null) {
    try {
      obedience = decodeObedience(JSON.parse(row.obedience_json))
    } catch {
      obedience = null
    }
  }
  let cacheProbe: RouteGuardEntry["cacheProbe"] = null
  if (row.cache_probe_json !== null) {
    try {
      cacheProbe = decodeCacheProbe(JSON.parse(row.cache_probe_json))
    } catch {
      cacheProbe = null
    }
  }
  return {
    modelKey: row.model_key,
    routeId: row.route_id,
    supplierKey: row.supplier_key,
    verdict: decodeVerdict(row.verdict),
    reason: row.reason,
    obedience,
    cacheProbe,
    passive,
    updatedAt: row.updated_at
  }
}

export const makeRouteGuardReadHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const { ownedConnection } = makeProviderQueries(sql)

  const handlers = {
    ListRouteGuardEntries: ({ userId, connectionId, modelKey }) =>
      Effect.gen(function* () {
        yield* ownedConnection(userId, connectionId)
        const rows =
          modelKey != null
            ? yield* sql<RouteGuardRow>`
                SELECT model_key, route_id, supplier_key, verdict, reason, obedience_json,
                       cache_probe_json, passive_json, updated_at
                FROM route_guard_entries
                WHERE user_id = ${userId} AND connection_id = ${connectionId} AND model_key = ${modelKey}
                ORDER BY updated_at DESC`
            : yield* sql<RouteGuardRow>`
                SELECT model_key, route_id, supplier_key, verdict, reason, obedience_json,
                       cache_probe_json, passive_json, updated_at
                FROM route_guard_entries
                WHERE user_id = ${userId} AND connection_id = ${connectionId}
                ORDER BY updated_at DESC`
        return rows.map(toRouteGuardEntry)
      }).pipe(query("ListRouteGuardEntries")),

    GetRouteGuardSpend: ({ userId, connectionId, dayUtc }) =>
      Effect.gen(function* () {
        yield* ownedConnection(userId, connectionId)
        const [row] = yield* sql<{
          day_utc: string
          small_probes: number
          full_probes: number
          spend_usd_micros: number
        }>`SELECT day_utc, small_probes, full_probes, spend_usd_micros
           FROM route_guard_spend
           WHERE user_id = ${userId} AND connection_id = ${connectionId} AND day_utc = ${dayUtc}`
        const result: RouteGuardSpend = row
          ? {
              dayUtc: row.day_utc,
              smallProbes: row.small_probes,
              fullProbes: row.full_probes,
              spendUsdMicros: row.spend_usd_micros
            }
          : { dayUtc, smallProbes: 0, fullProbes: 0, spendUsdMicros: 0 }
        return result
      }).pipe(query("GetRouteGuardSpend")),

    ListConnectionRecentModels: ({ userId, connectionId, limit }) =>
      Effect.gen(function* () {
        yield* ownedConnection(userId, connectionId)
        const capped = Math.max(1, Math.min(200, limit))
        const rows = yield* sql<{ model_key: string }>`
          SELECT model_key FROM (
            SELECT model_key, MAX(started_at) AS last_at
            FROM llm_requests
            WHERE owner_user_id = ${userId} AND connection_id = ${connectionId} AND purpose <> 'image_gen'
            GROUP BY model_key
            UNION ALL
            SELECT model_key, MAX(updated_at) AS last_at
            FROM route_guard_entries
            WHERE user_id = ${userId} AND connection_id = ${connectionId}
            GROUP BY model_key
          )
          GROUP BY model_key
          ORDER BY MAX(last_at) DESC
          LIMIT ${capped}`
        return rows.map((r) => r.model_key)
      }).pipe(query("ListConnectionRecentModels")),

    GetLastChatUpstream: ({ userId, connectionId, modelKey, chatId }) =>
      sql<{ upstream: string; ended_at: number }>`
        SELECT upstream, ended_at FROM llm_requests
        WHERE owner_user_id = ${userId}
          AND connection_id = ${connectionId}
          AND model_key = ${modelKey}
          AND chat_id = ${chatId}
          AND status = 'complete'
          AND upstream IS NOT NULL
          AND ended_at IS NOT NULL
        ORDER BY ended_at DESC
        LIMIT 1`.pipe(
        Effect.map(([row]) => (row ? { upstream: row.upstream, endedAt: row.ended_at } : null)),
        query("GetLastChatUpstream")
      )
  } satisfies Partial<Parameters<typeof ReadOps.of>[0]>

  return handlers
})

export const makeRouteGuardWriteHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const { ownedConnection } = makeProviderQueries(sql)

  const handlers = {
    UpsertRouteGuardEntry: ({ userId, connectionId, entry }) =>
      Effect.gen(function* () {
        yield* ownedConnection(userId, connectionId)
        yield* sql`
          INSERT INTO route_guard_entries (
            user_id, connection_id, model_key, route_id, supplier_key,
            verdict, reason, obedience_json, cache_probe_json, passive_json, updated_at
          ) VALUES (
            ${userId},
            ${connectionId},
            ${entry.modelKey},
            ${entry.routeId},
            ${entry.supplierKey},
            ${entry.verdict},
            ${entry.reason},
            ${entry.obedience === null ? null : JSON.stringify(entry.obedience)},
            ${entry.cacheProbe === null ? null : JSON.stringify(entry.cacheProbe)},
            ${JSON.stringify(entry.passive)},
            ${entry.updatedAt}
          )
          ON CONFLICT(user_id, connection_id, model_key, route_id) DO UPDATE SET
            supplier_key = excluded.supplier_key,
            verdict = excluded.verdict,
            reason = excluded.reason,
            obedience_json = excluded.obedience_json,
            cache_probe_json = excluded.cache_probe_json,
            passive_json = excluded.passive_json,
            updated_at = excluded.updated_at`
      }).pipe(transaction(sql, "UpsertRouteGuardEntry")),

    DeleteRouteGuardEntries: ({ userId, connectionId, modelKey, routeId }) =>
      Effect.gen(function* () {
        yield* ownedConnection(userId, connectionId)
        if (routeId != null) {
          yield* sql`
            DELETE FROM route_guard_entries
            WHERE user_id = ${userId} AND connection_id = ${connectionId}
              AND model_key = ${modelKey} AND route_id = ${routeId}`
        } else {
          yield* sql`
            DELETE FROM route_guard_entries
            WHERE user_id = ${userId} AND connection_id = ${connectionId} AND model_key = ${modelKey}`
        }
      }).pipe(transaction(sql, "DeleteRouteGuardEntries")),

    AddRouteGuardSpend: ({ userId, connectionId, dayUtc, smallProbes, fullProbes, spendUsdMicros, now }) =>
      Effect.gen(function* () {
        yield* ownedConnection(userId, connectionId)
        yield* sql`
          INSERT INTO route_guard_spend (
            user_id, connection_id, day_utc, small_probes, full_probes, spend_usd_micros, updated_at
          ) VALUES (
            ${userId}, ${connectionId}, ${dayUtc}, ${smallProbes}, ${fullProbes}, ${spendUsdMicros}, ${now}
          )
          ON CONFLICT(user_id, connection_id, day_utc) DO UPDATE SET
            small_probes = small_probes + excluded.small_probes,
            full_probes = full_probes + excluded.full_probes,
            spend_usd_micros = spend_usd_micros + excluded.spend_usd_micros,
            updated_at = excluded.updated_at`
        const [row] = yield* sql<{
          day_utc: string
          small_probes: number
          full_probes: number
          spend_usd_micros: number
        }>`SELECT day_utc, small_probes, full_probes, spend_usd_micros
           FROM route_guard_spend
           WHERE user_id = ${userId} AND connection_id = ${connectionId} AND day_utc = ${dayUtc}`
        return {
          dayUtc: row!.day_utc,
          smallProbes: row!.small_probes,
          fullProbes: row!.full_probes,
          spendUsdMicros: row!.spend_usd_micros
        } satisfies RouteGuardSpend
      }).pipe(transaction(sql, "AddRouteGuardSpend")),

    ReconcileLlmRequestCost: ({ userId, requestId, costUsd, upstream, inputUncached, cacheRead, cacheWrite }) =>
      Effect.gen(function* () {
        const rows = yield* sql<{ id: string }>`
          UPDATE llm_requests SET
            reported_cost = ${costUsd},
            cost = ${costUsd},
            cost_currency = 'USD',
            cost_formula = 'reported',
            cost_rates_json = NULL,
            upstream = COALESCE(${upstream}, upstream),
            input_uncached = COALESCE(${inputUncached ?? null}, input_uncached),
            cache_read = COALESCE(${cacheRead ?? null}, cache_read),
            cache_write = COALESCE(${cacheWrite ?? null}, cache_write)
          WHERE id = ${requestId} AND owner_user_id = ${userId} AND status <> 'running'
          RETURNING id`
        return rows.length > 0
      }).pipe(transaction(sql, "ReconcileLlmRequestCost"))
  } satisfies Partial<Parameters<typeof WriteOps.of>[0]>

  return handlers
})
