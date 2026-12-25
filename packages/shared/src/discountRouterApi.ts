// RPCs for discount-router health, vetting, balances, and access tokens (spec/UNOROUTER.md).
// Placed in a dedicated RpcGroup to stay well below TypeScript's AppCoreApi instantiation depth.
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { NotFound, ProviderError, ServerError, StaleWrite } from "./errors.ts"
import { InferHubUpstreamStatus } from "./inferhubRouting.ts"
import { NagaRoutingStrategy } from "./nagaRouting.ts"
import { Connection, ConnectionId, ModelId } from "./providers.ts"
import { RouteGuardEntry, RouteGuardSpend, RouteVerdict } from "./routeGuard.ts"
import { UnoRouterBuiltInStatus, UnoRouterGroupInfo, UnoRouterGroupPrice, UnoRouterIssue } from "./unorouterRouting.ts"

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
  builtInStatus: Schema.NullOr(UnoRouterBuiltInStatus),
  ignoredBy: Schema.NullOr(Schema.String),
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

/** InferHub account balance & usage summary (`GET /v1/me/usage`, works with regular API key). */
export const InferHubBalance = Schema.Struct({
  availableUsd: Schema.NullOr(Schema.Number),
  windowSpendUsd: Schema.NullOr(Schema.Number),
  allTimeSpendUsd: Schema.NullOr(Schema.Number),
  allTimeSavedUsd: Schema.NullOr(Schema.Number),
  cacheHitRate: Schema.NullOr(Schema.Number),
  fetchedAt: Schema.Number,
  spendToday: RouteGuardSpend,
  error: Schema.optionalKey(Schema.NullOr(Schema.String))
})
export type InferHubBalance = typeof InferHubBalance.Type

/** Live upstream asks & RouteGuard telemetry for one InferHub model or alias. */
export const InferHubModelHealth = Schema.Struct({
  modelKey: Schema.String,
  modelId: Schema.NullOr(ModelId),
  modelName: Schema.NullOr(Schema.String),
  isAlias: Schema.Boolean,
  fetchedAt: Schema.Number,
  upstreams: Schema.Array(InferHubUpstreamStatus),
  issues: Schema.Array(UnoRouterIssue),
  error: Schema.optionalKey(Schema.NullOr(Schema.String))
})
export type InferHubModelHealth = typeof InferHubModelHealth.Type

/** NagaAI balance & 7-day spend summary (requires optional Provisioning Key). */
export const NagaBalance = Schema.Struct({
  availableUsd: Schema.NullOr(Schema.Number),
  recentSpendUsd: Schema.NullOr(Schema.Number),
  recentRequests: Schema.NullOr(Schema.Int),
  hasProvisioningKey: Schema.Boolean,
  fetchedAt: Schema.Number,
  spendToday: RouteGuardSpend,
  error: Schema.optionalKey(Schema.NullOr(Schema.String))
})
export type NagaBalance = typeof NagaBalance.Type

/** Live pricing, availability, and RouteGuard passive telemetry for one NagaAI model. */
export const NagaModelHealth = Schema.Struct({
  modelKey: Schema.String,
  modelId: Schema.NullOr(ModelId),
  modelName: Schema.NullOr(Schema.String),
  availability: Schema.NullOr(Schema.String),
  strategy: NagaRoutingStrategy,
  price: Schema.NullOr(UnoRouterGroupPrice),
  maxPrice: Schema.NullOr(Schema.Struct({ input: Schema.Number, output: Schema.Number })),
  guard: Schema.NullOr(RouteGuardEntry),
  verdict: RouteVerdict,
  obeysSystem: Schema.NullOr(Schema.Boolean),
  elevatedRefusals: Schema.Boolean,
  issues: Schema.Array(UnoRouterIssue),
  fetchedAt: Schema.Number,
  error: Schema.optionalKey(Schema.NullOr(Schema.String))
})
export type NagaModelHealth = typeof NagaModelHealth.Type

/** Current blocklist status, resolved entries, and inline warnings for one served router route. */
export const RouterBlockState = Schema.Struct({
  router: Schema.Literals(["unorouter", "openrouter", "inferhub"]),
  connectionId: ConnectionId,
  connectionName: Schema.String,
  modelId: Schema.NullOr(ModelId),
  modelKey: Schema.String,
  /** Original serving upstream recorded on the message (e.g. UnoRouter group or OpenRouter provider). */
  route: Schema.String,
  /** Plain human-readable provider/supplier name shown in the dialog and toasts. */
  displayName: Schema.String,
  /** Entry added to or removed from the model-level blocklist. */
  modelEntry: Schema.String,
  /** Entry added to or removed from the connection-wide blocklist. */
  connectionEntry: Schema.String,
  /** Whether this model still exists on the connection (required for model-scoped blocks). */
  hasModel: Schema.Boolean,
  /** Whether `modelEntry` is already present in the model's own blocklist. */
  blockedOnModel: Schema.Boolean,
  builtInStatus: Schema.NullOr(UnoRouterBuiltInStatus),
  /** Whether `connectionEntry` is already present in the connection's blocklist. */
  blockedOnConnection: Schema.Boolean,
  /** Whether the model replaces (rather than extends) the connection blocklist. */
  modelReplacesIgnore: Schema.Boolean,
  /** Inline warnings if blocking at model scope (conflicts, 0 eligible providers, etc.). */
  modelWarnings: Schema.Array(Schema.String),
  /** Inline warnings if blocking at connection scope (replace mode, conflicts, 0 eligible providers, etc.). */
  connectionWarnings: Schema.Array(Schema.String)
})
export type RouterBlockState = typeof RouterBlockState.Type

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
  Rpc.make("SetUnoRouterException", {
    payload: {
      connectionId: ConnectionId,
      modelKey: Schema.String,
      group: Schema.String,
      scope: Schema.Literals(["model", "connection"]),
      allow: Schema.Boolean
    },
    success: Schema.Boolean,
    error: Schema.Union([NotFound, StaleWrite, ServerError])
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
  }),
  /** Inspects current block status, normalized entries, and conflict warnings for a UnoRouter or OpenRouter route. */
  Rpc.make("GetProviderRouteBlockState", {
    payload: {
      connectionId: ConnectionId,
      modelId: Schema.optionalKey(Schema.NullOr(ModelId)),
      modelKey: Schema.String,
      route: Schema.String
    },
    success: RouterBlockState,
    error: Schema.Union([NotFound, ServerError])
  }),
  /** Blocks or unblocks a UnoRouter, OpenRouter, or InferHub provider at model or connection scope (powers dialog + Undo). */
  Rpc.make("SetProviderRouteBlock", {
    payload: {
      connectionId: ConnectionId,
      modelId: Schema.optionalKey(Schema.NullOr(ModelId)),
      modelKey: Schema.String,
      route: Schema.String,
      scope: Schema.Literals(["model", "connection"]),
      action: Schema.Literals(["block", "unblock"]),
      entry: Schema.optionalKey(Schema.String)
    },
    success: Schema.Struct({
      router: Schema.Literals(["unorouter", "openrouter", "inferhub"]),
      entry: Schema.String,
      changed: Schema.Boolean
    }),
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  }),
  /** Reads InferHub USDC balance, spend, savings, and cache hit rate (`/v1/me/usage`, API key only). */
  Rpc.make("GetInferHubBalance", {
    payload: { connectionId: ConnectionId, refresh: Schema.optionalKey(Schema.Boolean) },
    success: InferHubBalance,
    error: Schema.Union([NotFound, ProviderError, ServerError])
  }),
  /** Live upstream asks, discounts, and RouteGuard verdicts for an InferHub model or alias. */
  Rpc.make("GetInferHubModelHealth", {
    payload: {
      connectionId: ConnectionId,
      modelKey: Schema.String,
      refresh: Schema.optionalKey(Schema.Boolean)
    },
    success: InferHubModelHealth,
    error: Schema.Union([NotFound, ProviderError, ServerError])
  }),
  /** Runs an on-demand obedience or full cache probe against one InferHub `prefix/model` route. */
  Rpc.make("VerifyInferHubRoute", {
    payload: {
      connectionId: ConnectionId,
      modelKey: Schema.String,
      routeModelKey: Schema.String,
      mode: Schema.Literals(["obedience", "full"])
    },
    success: InferHubModelHealth,
    error: Schema.Union([NotFound, ProviderError, ServerError])
  }),
  /** Reads NagaAI balance & 7-day activity (uses optional Provisioning Key stored in access_token_enc). */
  Rpc.make("GetNagaBalance", {
    payload: { connectionId: ConnectionId, refresh: Schema.optionalKey(Schema.Boolean) },
    success: NagaBalance,
    error: Schema.Union([NotFound, ProviderError, ServerError])
  }),
  /** Live NagaAI model pricing, availability, and RouteGuard passive telemetry. */
  Rpc.make("GetNagaModelHealth", {
    payload: {
      connectionId: ConnectionId,
      modelKey: Schema.String,
      refresh: Schema.optionalKey(Schema.Boolean)
    },
    success: NagaModelHealth,
    error: Schema.Union([NotFound, ProviderError, ServerError])
  }),
  /** Runs an on-demand obedience or full cache probe against one NagaAI model. */
  Rpc.make("VerifyNagaModel", {
    payload: {
      connectionId: ConnectionId,
      modelKey: Schema.String,
      mode: Schema.Literals(["obedience", "full"])
    },
    success: NagaModelHealth,
    error: Schema.Union([NotFound, ProviderError, ServerError])
  })
) {}
