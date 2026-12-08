// RPCs for discount-router health, vetting, balances, and access tokens (spec/UNOROUTER.md).
// Placed in a dedicated RpcGroup to stay well below TypeScript's AppCoreApi instantiation depth.
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { NotFound, ProviderError, ServerError, StaleWrite } from "./errors.ts"
import { Connection, ConnectionId, ModelId } from "./providers.ts"
import { RouteGuardEntry, RouteGuardSpend, RouteVerdict } from "./routeGuard.ts"
import { UnoRouterGroupInfo, UnoRouterGroupPrice, UnoRouterIssue } from "./unorouterRouting.ts"

/** UnoRouter balance & daily probe spend summary (works with API key alone). */
export const UnoRouterBalance = Schema.Struct({
  availableUsd: Schema.NullOr(Schema.Number),
  accountUsedUsd: Schema.NullOr(Schema.Number),
  keyName: Schema.NullOr(Schema.String),
  keyUsedUsd: Schema.NullOr(Schema.Number),
  keyUnlimited: Schema.NullOr(Schema.Boolean),
  fetchedAt: Schema.Number,
  spendToday: RouteGuardSpend,
  error: Schema.optionalKey(Schema.NullOr(Schema.String))
})
export type UnoRouterBalance = typeof UnoRouterBalance.Type

/** One supplier group row in the UnoRouter console / model routing UI. */
export const UnoRouterGroupStatus = Schema.Struct({
  info: UnoRouterGroupInfo,
  guard: Schema.NullOr(RouteGuardEntry),
  verdict: RouteVerdict,
  obeysSystem: Schema.NullOr(Schema.Boolean),
  unconfirmedObedienceFailure: Schema.Boolean,
  elevatedRefusals: Schema.Boolean,
  supplierWarned: Schema.NullOr(Schema.String),
  eligible: Schema.Boolean,
  reasons: Schema.Array(Schema.String),
  serving: Schema.Boolean,
  pinnedOnKey: Schema.Boolean,
  sticky: Schema.Boolean,
  coolingDown: Schema.Boolean,
  rank: Schema.NullOr(Schema.Int)
})
export type UnoRouterGroupStatus = typeof UnoRouterGroupStatus.Type

/** Full health & pricing snapshot for one UnoRouter model (console card + model editor). */
export const UnoRouterModelHealth = Schema.Struct({
  modelKey: Schema.String,
  modelId: Schema.NullOr(ModelId),
  modelName: Schema.NullOr(Schema.String),
  fetchedAt: Schema.Number,
  isFree: Schema.Boolean,
  online: Schema.Boolean,
  listPrice: Schema.NullOr(UnoRouterGroupPrice),
  currentPrice: Schema.NullOr(UnoRouterGroupPrice),
  currentGroup: Schema.NullOr(Schema.String),
  discountPct: Schema.NullOr(Schema.Number),
  routingMode: Schema.Literals(["managed", "auto"]),
  keyPins: Schema.Array(Schema.String),
  issues: Schema.Array(UnoRouterIssue),
  groups: Schema.Array(UnoRouterGroupStatus),
  error: Schema.optionalKey(Schema.NullOr(Schema.String))
})
export type UnoRouterModelHealth = typeof UnoRouterModelHealth.Type

/** Dynamic connection-wide UnoRouter console overview (used/pinned/inspected models + probe budget). */
export const UnoRouterOverview = Schema.Struct({
  connectionId: ConnectionId,
  checkedAt: Schema.Number,
  hasAccessToken: Schema.Boolean,
  spendToday: RouteGuardSpend,
  maxSmallProbesPerDay: Schema.Int,
  maxFullProbesPerDay: Schema.Int,
  maxProbeUsdPerDay: Schema.Number,
  models: Schema.Array(UnoRouterModelHealth)
})
export type UnoRouterOverview = typeof UnoRouterOverview.Type

export class DiscountRouterApi extends RpcGroup.make(
  /** Sets or clears a connection's optional encrypted Account Access Token (e.g. UnoRouter API access). */
  Rpc.make("SetConnectionAccessToken", {
    payload: {
      connectionId: ConnectionId,
      accessToken: Schema.NullOr(Schema.String),
      /** Copy the connection's configured API key into the Account Access Token slot (for gateway proxies). */
      useApiKey: Schema.optionalKey(Schema.Boolean),
      expectedRowVersion: Schema.Int
    },
    success: Connection,
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  }),
  /** Reads UnoRouter token/account balance (`/api/usage/token/`) and today's probe spend. */
  Rpc.make("GetUnoRouterBalance", {
    payload: { connectionId: ConnectionId, refresh: Schema.optionalKey(Schema.Boolean) },
    success: UnoRouterBalance,
    error: Schema.Union([NotFound, ProviderError, ServerError])
  }),
  /** Live supplier groups, pricing, verdicts, and issues for any single UnoRouter model. */
  Rpc.make("GetUnoRouterModelHealth", {
    payload: {
      connectionId: ConnectionId,
      modelKey: Schema.String,
      refresh: Schema.optionalKey(Schema.Boolean)
    },
    success: UnoRouterModelHealth,
    error: Schema.Union([NotFound, ProviderError, ServerError])
  }),
  /** Dynamic UnoRouter console overview for all recently used, pinned, or guarded models on a connection. */
  Rpc.make("GetUnoRouterOverview", {
    payload: {
      connectionId: ConnectionId,
      refresh: Schema.optionalKey(Schema.Boolean),
      extraModels: Schema.optionalKey(Schema.Array(Schema.String))
    },
    success: UnoRouterOverview,
    error: Schema.Union([NotFound, ProviderError, ServerError])
  }),
  /** Runs an on-demand verification probe (`obedience` ~150t or `full` ~12Kt cold+repeat) against one group. */
  Rpc.make("VerifyUnoRouterGroup", {
    payload: {
      connectionId: ConnectionId,
      modelKey: Schema.String,
      group: Schema.String,
      mode: Schema.Literals(["obedience", "full"])
    },
    success: UnoRouterModelHealth,
    error: Schema.Union([NotFound, ProviderError, ServerError])
  }),
  /** Clears stored vetting verdicts and passive telemetry for one route or all routes of a model. */
  Rpc.make("ResetRouteGuard", {
    payload: {
      connectionId: ConnectionId,
      modelKey: Schema.String,
      routeId: Schema.optionalKey(Schema.NullOr(Schema.String))
    },
    success: Schema.Void,
    error: Schema.Union([NotFound, ServerError])
  }),
  /** 1-click block of a UnoRouter group (on this model) or supplier prefix (across the connection). */
  Rpc.make("BlockUnoRouterRoute", {
    payload: {
      connectionId: ConnectionId,
      modelId: Schema.optionalKey(Schema.NullOr(ModelId)),
      modelKey: Schema.String,
      group: Schema.String,
      scope: Schema.Literals(["group", "supplier"]),
      reason: Schema.optionalKey(Schema.String)
    },
    success: Schema.Struct({ blockedEntry: Schema.String }),
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  })
) {}
