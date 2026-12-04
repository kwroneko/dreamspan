// The decision-model settings RPCs (spec/AGENTIC.md §7), in a group of their own: AppCoreApi is
// at TypeScript's instantiation depth (TS2589).
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { ConnectionDecisions, DecisionPointSetting, DecisionPointInfo } from "./decisions.ts"
import { NotFound, ServerError } from "./errors.ts"
import { ConnectionId, ModelId } from "./providers.ts"
import { RefusalChatKind, RefusalRetryChain, RefusalRetryKindConfig, RefusalRetrySettings } from "./refusalRetry.ts"

export const RefusalRetryPatch = Schema.Union([
  Schema.TaggedStruct("Kind", { kind: RefusalChatKind, config: RefusalRetryKindConfig }),
  Schema.TaggedStruct("ModelOverride", {
    kind: RefusalChatKind,
    connection: ConnectionId,
    model: ModelId,
    chain: Schema.NullOr(RefusalRetryChain)
  })
])
export type RefusalRetryPatch = typeof RefusalRetryPatch.Type

export class DecisionApi extends RpcGroup.make(
  /** The registered decision points, in order. */
  Rpc.make("ListDecisionPoints", { success: Schema.Array(DecisionPointInfo), error: ServerError }),
  /** The user's decision settings, one entry per connection that has any; others send nothing. */
  Rpc.make("GetDecisionSettings", { success: Schema.Array(ConnectionDecisions), error: ServerError }),
  /**
   * A connection's decision settings, replacing what it had. NotFound when the connection, or
   * the model (which must be the connection's), isn't the user's.
   */
  Rpc.make("SetDecisionSettings", {
    payload: {
      connectionId: ConnectionId,
      model: Schema.NullOr(ModelId),
      points: Schema.Record(Schema.String, DecisionPointSetting)
    },
    success: Schema.Array(ConnectionDecisions),
    error: Schema.Union([NotFound, ServerError])
  }),
  /**
   * Centralized assignment of a single decision point (Settings → Decisions): sets one
   * connection/model + confidence threshold for that point and turns it off on all other
   * connections atomically, or clears it everywhere when `assignment` is null.
   */
  Rpc.make("SetDecisionPoint", {
    payload: {
      pointId: Schema.String,
      assignment: Schema.NullOr(
        Schema.Struct({
          connectionId: ConnectionId,
          modelId: ModelId,
          threshold: Schema.Number.check(Schema.isBetween({ minimum: 0.5, maximum: 1 }))
        })
      )
    },
    success: Schema.Array(ConnectionDecisions),
    error: Schema.Union([NotFound, ServerError])
  }),
  /** The user's refusal auto-retry settings (Stories, Workshops, and per-model overrides). */
  Rpc.make("GetRefusalRetrySettings", { success: RefusalRetrySettings, error: ServerError }),
  /** Update one kind's default refusal-retry config or one per-model override. */
  Rpc.make("SetRefusalRetrySettings", {
    payload: { patch: RefusalRetryPatch },
    success: RefusalRetrySettings,
    error: Schema.Union([NotFound, ServerError])
  })
) {}
