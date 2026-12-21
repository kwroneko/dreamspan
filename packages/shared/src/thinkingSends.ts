// Which replies' thinking the next request sends back (owner, 2026-11-23): the assembler's own
// decision, recorded as it builds the request, so a thinking panel's "Sent to the model" can
// never disagree with what is sent. Also carries `ThinkingHealth` (spec/THINKING-PRESERVATION.md
// §7.2) so the sidebar Thinking section, next-reply warning chip, and Request Inspector all read
// one canonical server-computed source of truth.
import { Schema } from "effect"
import { EntityId, ThinkingPart, VersionId } from "./chat.ts"
import { ModelId, ThinkingBindingCapability } from "./providers.ts"

const BindingSource = Schema.Literals(["user", "learned", "provider", "catalog", "upstream", "unknown"])
import { ContinuityMode, ThinkingPreservationMode } from "./thinkingPreservation.ts"

/**
 * Why a reply's thinking is or isn't in the next request:
 * - `sent`: within the last N, and the provider takes it;
 * - `hidden`: the user left it out (SetThinkingHidden);
 * - `changed`: something before it changed since it was written, so the provider would refuse
 *   its signature (an earlier one changed, for every one after it too), on a model that binds
 *   reasoning to what preceded it;
 * - `end`: the same, where what's missing is only the end-of-request text that followed then,
 *   which the history doesn't keep;
 * - `chain`: such a model takes earlier reasoning only as an unbroken run, and the reasoning of
 *   a later reply that followed it isn't sent;
 * - `model`: written by another model or connection, whose signature this one refuses;
 * - `provider`: this provider doesn't take earlier replies' reasoning;
 * - `ignored`: this provider takes it but ignores it, so it isn't sent;
 * - `unrecorded`: no provider record to send: edited, continued, imported or written in a tool run;
 * - `merged`: its message is joined with others in the request, so it can't carry it;
 * - `user_role`: its message is sent as a user/non-assistant turn, which can't carry thinking on any provider API;
 * - `speaker`: another character wrote it (used by ST tagged `<think>` reply sections).
 */
export const ThinkingSendReason = Schema.Literals([
  "sent",
  "hidden",
  "changed",
  "end",
  "chain",
  "model",
  "provider",
  "ignored",
  "unrecorded",
  "merged",
  "user_role",
  "speaker"
])
export type ThinkingSendReason = typeof ThinkingSendReason.Type

export const ThinkingSend = Schema.Struct({
  versionId: VersionId,
  part: ThinkingPart,
  sent: Schema.Boolean,
  reason: ThinkingSendReason
})
export type ThinkingSend = typeof ThinkingSend.Type

export const ThinkingHealthBlockerCode = Schema.Literals([
  "ambiguous_binding",
  "sliding_note",
  "lore_above_history",
  "volatile_tail",
  "unpinned_router",
  "compaction_handoff",
  "non_lcm_elision",
  "summaries_off",
  "lcm_forced",
  "reasoning_disabled",
  "threshold_clamped_50k",
  "non_persistent_tool_stage",
  "thinking_dropped",
  "thinking_reset_history",
  "incompatible_preset"
])
export type ThinkingHealthBlockerCode = typeof ThinkingHealthBlockerCode.Type

export const ThinkingHealthBlocker = Schema.Struct({
  code: ThinkingHealthBlockerCode,
  severity: Schema.Literals(["info", "warning", "error"]),
  message: Schema.String
})
export type ThinkingHealthBlocker = typeof ThinkingHealthBlocker.Type

export const DepthNoteRef = Schema.Struct({
  entity: EntityId,
  title: Schema.String,
  depth: Schema.Int,
  role: Schema.Literals(["system", "user", "assistant"])
})
export type DepthNoteRef = typeof DepthNoteRef.Type

export const StageThinkingHealth = Schema.Struct({
  stageId: Schema.String,
  stageName: Schema.String,
  continuity: ContinuityMode,
  mode: ThinkingPreservationMode,
  modelKey: Schema.NullOr(Schema.String),
  binding: ThinkingBindingCapability,
  bindingSource: BindingSource,
  healthy: Schema.Boolean,
  note: Schema.NullOr(Schema.String)
})
export type StageThinkingHealth = typeof StageThinkingHealth.Type

export const ThinkingHealth = Schema.Struct({
  mode: ThinkingPreservationMode,
  lastN: Schema.Int,
  continuity: ContinuityMode,
  preservedCount: Schema.Int,
  totalCount: Schema.Int,
  /** 1-based message number where the current unbroken preserved run starts after an earlier reset, if any. */
  preservedSinceNumber: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  /** Older dropped turns strictly before the active preserved run (informational, not a live warning). */
  historicalDroppedCount: Schema.optionalKey(Schema.Int),
  binding: ThinkingBindingCapability,
  bindingSource: BindingSource,
  modelId: Schema.NullOr(ModelId),
  modelKey: Schema.NullOr(Schema.String),
  providerKind: Schema.NullOr(Schema.String),
  compactionActive: Schema.Literals(["none", "native", "degraded", "lcm"]),
  compactionNote: Schema.NullOr(Schema.String),
  /** Whether Summaries are currently enabled on this chat (for 1-click Enable CTA). */
  summariesEnabled: Schema.optionalKey(Schema.Boolean),
  /** Whether lorebook entries are kept below history (`loreBelowHistory`, for 1-click CTA). */
  loreBelowHistory: Schema.optionalKey(Schema.Boolean),
  /** Active `depth > 0` notes on this turn (for 1-click Move to tail CTA). */
  depthNotes: Schema.optionalKey(Schema.Array(DepthNoteRef)),
  blockers: Schema.Array(ThinkingHealthBlocker),
  stages: Schema.optionalKey(Schema.Array(StageThinkingHealth))
})
export type ThinkingHealth = typeof ThinkingHealth.Type

export const ThinkingSends = Schema.Struct({
  /** The preset's last N for tagged thinking and for the provider's reasoning, as this request used them. */
  sections: Schema.Int,
  reasoning: Schema.Int,
  /** Resolved thinking-preservation mode (`"off" | "last_n" | "all"`). */
  mode: Schema.optionalKey(ThinkingPreservationMode),
  /** The next reply is a tool run: it starts from the replies' text, so no reasoning is sent back. */
  toolRun: Schema.optionalKey(Schema.Boolean),
  items: Schema.Array(ThinkingSend),
  /** Server-computed Thinking Health summary (spec/THINKING-PRESERVATION.md §7.2). */
  health: Schema.optionalKey(ThinkingHealth)
})
export type ThinkingSends = typeof ThinkingSends.Type
