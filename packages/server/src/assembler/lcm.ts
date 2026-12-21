import { Effect } from "effect"
import type { Summary } from "@dreamspan/shared/lcm.ts"
import { resolveLcm } from "@dreamspan/shared/lcmSettings.ts"
import { AssemblySources, nativeStageId, need, type AssemblerStage } from "./pipeline.ts"
import { historyLeafOf } from "./types.ts"
import { layerKnown } from "./knowledge.ts"
import { STRETCH_VIEW } from "@dreamspan/shared/knowledge.ts"
import {
  compactionScopeForModel,
  selectActiveCompaction,
  selectPredecessorCompaction,
  type ActiveProviderCompaction
} from "../providers/compaction.ts"
import type { SummaryId, SummaryRevisionId } from "@dreamspan/shared/lcm.ts"
import type { ChatId, SlotId } from "@dreamspan/shared/chat.ts"

/** One summary as its own message's text (DESIGN §8: separate blocks placed like the history). */
export const summaryBlock = (s: Pick<Summary, "level" | "from" | "to" | "content">) =>
  `<summary level="${s.level}" from="${s.from}" to="${s.to}">\n${s.content}\n</summary>`

const makeHandoffSummary = (chatId: string, active: ActiveProviderCompaction, compDepth: number): Summary =>
  ({
    id: active.id as typeof SummaryId.Type,
    chatId: chatId as ChatId,
    level: 1,
    from: 1,
    to: compDepth + 1,
    firstSlotId: active.firstSlotId as SlotId,
    lastSlotId: active.lastSlotId as SlotId,
    slotCount: active.slotCount,
    status: "complete",
    revisionId: active.id as typeof SummaryRevisionId.Type,
    revisionNumber: 1,
    origin: "generated",
    content: active.contentText!,
    tokenCount: active.tokenCount ?? Math.ceil(active.contentText!.length / 4),
    inputTokenCount: null,
    fresh: true,
    rowVersion: 1,
    createdAt: 0,
    inputs: [],
    children: []
  }) as unknown as Summary

export const lcmStage: AssemblerStage = {
  id: "lcm",
  run: (assembly) =>
    Effect.gen(function* () {
      // A rewrite (a text through its scripts, as a reply streams) uses no summaries.
      if (!need(assembly, "state").lcm?.enabled || assembly.request.rewrite) return assembly
      const sources = yield* AssemblySources
      assembly.lcmSettings = resolveLcm(
        need(assembly, "state").lcm,
        sources.lcmDefaults ? yield* sources.lcmDefaults() : null
      )
      const leaf = historyLeafOf(need(assembly, "target"))
      // A separate context reads its own view's layer (spec/CHARACTER-CONTEXT.md §2.3, unit C7);
      // a character's reply in one shared context its stretch view's (spec/THREADS.md §7.3, TH7),
      // the shared layer where no separate join is on the path.
      const viewer = assembly.knowledge?.viewer ?? null
      const stretch = assembly.knowledge?.stretch
      const hasRestrictedView =
        viewer !== null ||
        Boolean(stretch && (stretch.stored || (stretch.ranges !== undefined && stretch.ranges.length > 0)))
      const identities =
        viewer !== null
          ? (assembly.knowledge?.aliases ?? [viewer])
          : stretch
            ? [...new Set([...(stretch.aliases ?? [stretch.viewer]), STRETCH_VIEW])]
            : undefined
      const scopeKey = assembly.model ? compactionScopeForModel(assembly.model) : null
      // A persistent stage reads its own history (spec/PERSISTENT-AGENTS.md §3): the summaries it shares
      // with the story, then its own.
      const agent = assembly.agentScope
      // A manual rerun or swipe can change routing on the target itself, beyond the
      // history leaf. Even an empty map is authoritative when an edit restores All.
      const noteAudiences = need(assembly, "state").noteAudiences ?? {}
      let layer = yield* sources.summaryLayer(
        leaf,
        agent === undefined ? identities : [...(identities ?? []), agent],
        scopeKey,
        noteAudiences
      )
      // Provider-native compaction (Anthropic signed / OpenAI encrypted) + cross-provider handoff & switch-back.
      // Disabled whenever speaker-specific visibility (`hasRestrictedView`) is active so a shared compaction
      // can never disclose messages a character was excluded from.
      if (!assembly.request.summarizing && !hasRestrictedView && sources.providerCompactions && assembly.model) {
        const compStageId = nativeStageId(assembly)
        const {
          compactions: rawCompactions,
          slotDepths,
          firstVisibleDepth = 0
        } = yield* sources.providerCompactions(leaf, compStageId, assembly.request.noteAgent, noteAudiences)
        const leafDepth = leaf !== null ? (slotDepths.get(leaf) ?? -1) : -1
        // Never select an inline compaction that covers all the way through `leaf` (that only
        // occurs when swiping/regenerating the reply that triggered inline compaction — the swipe
        // must see the pre-swipe history and trigger inline compaction fresh if still over threshold).
        const compactions =
          leafDepth >= 0
            ? rawCompactions.filter(
                (c) => c.triggerKind !== "inline" || (slotDepths.get(c.lastSlotId) ?? -1) < leafDepth
              )
            : rawCompactions
        const chatId = need(assembly, "target").chatId
        const firstLcmFrom = layer.summaries[0]?.from
        const needsPredecessor = firstLcmFrom !== undefined && firstLcmFrom > firstVisibleDepth + 1
        if (needsPredecessor) {
          // LCM layer continued past an earlier compaction covering [1 .. firstLcmFrom - 1].
          // First see if a deeper same-scope native compaction supersedes some or all of the LCM layer;
          // otherwise attach the exact predecessor compaction so turns 1..k are never lost.
          const targetLastDepth = firstLcmFrom - 2
          const candidate = selectActiveCompaction(
            compactions,
            scopeKey!,
            slotDepths,
            layer.cursorDepth,
            40,
            firstVisibleDepth
          )
          const active =
            candidate && (slotDepths.get(candidate.lastSlotId) ?? -1) >= targetLastDepth
              ? candidate
              : selectPredecessorCompaction(compactions, scopeKey!, slotDepths, targetLastDepth, firstVisibleDepth)
          const activeDepth = active ? (slotDepths.get(active.lastSlotId) ?? -1) : -1
          if (active && activeDepth >= targetLastDepth) {
            assembly.providerCompaction = active
            const remainingSummaries = layer.summaries.filter(
              (s) => (slotDepths.get(s.firstSlotId) ?? -1) > activeDepth
            )
            if (active.degraded && active.contentText) {
              const handoffSummary = makeHandoffSummary(chatId, active, activeDepth)
              layer = {
                ...layer,
                summaries: [handoffSummary, ...remainingSummaries],
                cursor: activeDepth >= layer.cursorDepth ? active.lastSlotId : layer.cursor,
                cursorDepth: Math.max(layer.cursorDepth, activeDepth)
              }
            } else {
              layer = {
                ...layer,
                summaries: remainingSummaries,
                cursor: activeDepth >= layer.cursorDepth ? active.lastSlotId : layer.cursor,
                cursorDepth: Math.max(layer.cursorDepth, activeDepth)
              }
            }
          } else {
            // Defensive guard: never emit an orphaned LCM layer starting past slot 1 with no usable predecessor.
            layer = { ...layer, summaries: [], cursor: null, cursorDepth: -1 }
          }
        } else if (compactions.length > 0) {
          const active = selectActiveCompaction(
            compactions,
            scopeKey!,
            slotDepths,
            layer.cursorDepth,
            40,
            firstVisibleDepth
          )
          if (active) {
            const compDepth = slotDepths.get(active.lastSlotId) ?? layer.cursorDepth
            assembly.providerCompaction = active
            if (active.degraded && active.contentText) {
              // Cross-provider Anthropic handoff: inject readable summary text directly (zero extra call).
              const handoffSummary = makeHandoffSummary(chatId, active, compDepth)
              layer = {
                ...layer,
                summaries: [
                  handoffSummary,
                  ...layer.summaries.filter((s) => (slotDepths.get(s.firstSlotId) ?? -1) > compDepth)
                ],
                cursor: compDepth >= layer.cursorDepth ? active.lastSlotId : layer.cursor,
                cursorDepth: Math.max(layer.cursorDepth, compDepth)
              }
            } else {
              // Same-provider native compaction: advance cursor past compacted turns so kept turns
              // k+1..N follow the signed/encrypted compaction block with their signatures intact.
              layer = {
                ...layer,
                summaries: layer.summaries.filter((s) => (slotDepths.get(s.firstSlotId) ?? -1) > compDepth),
                cursor: compDepth >= layer.cursorDepth ? active.lastSlotId : layer.cursor,
                cursorDepth: Math.max(layer.cursorDepth, compDepth)
              }
            }
          }
        }
      } else if (
        !assembly.request.summarizing &&
        layer.summaries.length > 0 &&
        layer.summaries[0]!.from > 1 &&
        !hasRestrictedView
      ) {
        // Without a providerCompactions source (e.g. legacy fixture), never emit an orphaned layer starting > 1.
        layer = { ...layer, summaries: [], cursor: null, cursorDepth: -1 }
      }
      // A source without views (a fixture) gives the shared layer: withheld where it covers what
      // the speaker missed.
      if (
        !sources.viewLayers &&
        layer.cursor !== null &&
        ((assembly.knowledge?.viewer != null && layer.summaries.some((s) => !s.fresh)) ||
          !(yield* layerKnown(assembly, leaf, layer.cursorDepth)))
      ) {
        assembly.issues.push({
          kind: "summaries_withheld",
          message:
            "Summaries aren't used for this reply: they cover messages its speaker wasn't present for, or their earlier inputs can no longer be verified. The messages it was present for are sent instead, as far as they fit."
        })
        return assembly
      }
      assembly.lcm = layer
      assembly.lcmPieces = assembly.lcm.summaries.map((summary) => {
        assembly.pieces.push({
          id: `summary:${summary.firstSlotId}:${summary.lastSlotId}`,
          source: {
            kind: "summary",
            id: summary.id,
            revision: summary.revisionId,
            revisionNumber: summary.revisionNumber,
            level: summary.level,
            from: summary.from,
            to: summary.to,
            stale: !summary.fresh
          },
          text: summary.content,
          messages: []
        })
        return assembly.pieces.length - 1
      })
      const ranges: Array<{ from: number; to: number }> = []
      for (const failure of assembly.lcm.failures ?? []) {
        const last = ranges.at(-1)
        if (last && failure.from <= last.to) last.to = Math.max(last.to, failure.to)
        else ranges.push({ from: failure.from, to: failure.to })
      }
      assembly.lcmFailurePieces = ranges.map((range) => {
        const piece = assembly.pieces.length
        assembly.pieces.push({
          id: `lcm:failed:${range.from}:${range.to}`,
          source: { kind: "assembler", what: "Failed summary" },
          text: `[Messages ${range.from}–${range.to} could not be summarized.]`,
          messages: []
        })
        return { ...range, piece }
      })
      return assembly
    })
}
