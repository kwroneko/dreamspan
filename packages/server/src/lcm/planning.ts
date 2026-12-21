import { leafThresholds } from "./leafThresholds.ts"
import { tokensOf } from "../assembler/st.ts"
// Pure policies called by reader workers. Ownership, admission and writes stay in db/.
import type { LcmSlot } from "../db/lcmPath.ts"
import { slotInput } from "../db/lcmPath.ts"
import { MAX_CHUNK_SLOTS } from "../db/lcmLimits.ts"
import { planMaintenance } from "./maintenance.ts"
import type { MaintenanceInput, Maintenance } from "./maintenance.ts"

interface LeafPlanningInput {
  readonly raw: ReadonlyArray<LcmSlot>
  readonly recent: { readonly target: number; readonly maximum: number }
  readonly leafInput: number
  readonly target: number
  readonly covered: ReadonlySet<string>
  readonly held: ReadonlySet<string>
  /** Slots a chunk ends before: where a separate context's view diverges (unit C7). */
  readonly cuts?: ReadonlySet<string>
  readonly limit: number
  /** Override the ordinary chunk trigger (workshops use 90% of the recent band). */
  readonly triggerFraction?: number
  /**
   * Keep `(human, model)` turn pairs intact across chunk boundaries so provider-native compaction
   * never ends on an unanswered user message or splits a kept reply from its `clear_at` anchor.
   */
  readonly keepTurnPairs?: boolean
  /**
   * Size and summary length for older history, selected by `leafThresholds`.
   */
  readonly backlog?: { readonly leafInput: number; readonly target: number }
}
interface LeafChunk {
  readonly inputs: ReturnType<typeof slotInput>[]
  readonly target: number
  readonly clipTokens: number
}
export interface LeafPlanner {
  readonly id: string
  readonly plan: (input: LeafPlanningInput) => ReadonlyArray<LeafChunk>
}
export interface MaintenancePlanner {
  readonly id: string
  readonly plan: (input: MaintenanceInput) => Maintenance
}
export const slotCost = (s: LcmSlot) =>
  s.stageTokens === undefined ? tokensOf(s) : s.stageTokens + tokensOf({ content: "", images: s.images })

export const defaultLeafPlanner: LeafPlanner = {
  id: "leaf",
  plan: ({
    raw,
    recent,
    leafInput,
    target,
    covered,
    held,
    cuts,
    limit,
    triggerFraction,
    keepTurnPairs = false,
    backlog
  }) => {
    const thresholds = leafThresholds(recent.target, recent.maximum, leafInput, triggerFraction)
    if (raw.reduce((n, s) => n + slotCost(s), 0) < thresholds.start) return []
    let keep = 0,
      end = raw.length
    while (end > 0 && keep < recent.target) keep += slotCost(raw[--end]!)
    if (keepTurnPairs && end > 0 && end < raw.length && raw[end]?.writer === "model") {
      let back = end
      while (back > 0 && raw[back - 1]!.writer !== "model") back--
      if (back > 0) {
        end = back
      } else if (end + 1 < raw.length) {
        end = end + 1
      } else {
        end = 0
      }
    }
    if (end <= 0) return []
    // The tokens still to summarize from each slot to the kept part.
    const left: Array<number> = new Array(end + 1).fill(0)
    for (let at = end - 1; at >= 0; at--)
      left[at] = left[at + 1]! + (covered.has(raw[at]!.id) || held.has(raw[at]!.id) ? 0 : slotCost(raw[at]!))
    const steady = { leafInput, target }
    const chunks: LeafChunk[] = []
    let chunk: LcmSlot[] = [],
      tokens = 0,
      size = steady
    const flush = () => {
      if (chunk.length)
        chunks.push({
          inputs: chunk.map(slotInput),
          target: size.target,
          clipTokens: Math.max(1, Math.floor(size.leafInput * 1.5))
        })
      chunk = []
      tokens = 0
    }
    for (const [at, s] of raw.slice(0, end).entries()) {
      if (chunks.length >= limit) break
      if (covered.has(s.id) || held.has(s.id)) {
        flush()
        continue
      }
      if (s.generating) break
      if (cuts?.has(s.id)) flush()
      if (chunks.length >= limit) break
      if (!chunk.length) {
        // Leave the excess from a reply crossing the maximum for the next round.
        // Keep whole messages even if the first chunk falls a little short.
        if (thresholds.fullBand && chunks.length && keep + left[at]! < thresholds.start) break
        size = backlog && left[at]! >= thresholds.backlog ? backlog : steady
      }
      chunk.push(s)
      tokens += slotCost(s)
      const next = raw[at + 1]
      const splitsPair =
        keepTurnPairs &&
        s.writer !== "model" &&
        at + 1 < end &&
        next?.writer === "model" &&
        !covered.has(next.id) &&
        !held.has(next.id) &&
        !cuts?.has(next.id)
      if (
        chunk.length >= MAX_CHUNK_SLOTS ||
        (!splitsPair && (tokens >= size.leafInput || (s.children >= 2 && tokens >= size.leafInput / 4)))
      )
        flush()
    }
    if (chunks.length < limit) flush()
    return chunks
  }
}
export const defaultMaintenancePlanner: MaintenancePlanner = { id: "maintenance", plan: planMaintenance }
