import { Effect } from "effect"
import type { Summary } from "@dreamspan/shared/lcm.ts"
import { resolveLcm } from "@dreamspan/shared/lcmSettings.ts"
import { AssemblySources, need, type AssemblerStage } from "./pipeline.ts"
import { historyLeafOf } from "./types.ts"
import { layerKnown } from "./knowledge.ts"
import { STRETCH_VIEW } from "@dreamspan/shared/knowledge.ts"
import { compactionScopeKey, selectActiveCompaction } from "../providers/compaction.ts"
import type { SummaryId, SummaryRevisionId } from "@dreamspan/shared/lcm.ts"
import type { ChatId, SlotId } from "@dreamspan/shared/chat.ts"

/** One summary as its own message's text (DESIGN §8: separate blocks placed like the history). */
export const summaryBlock = (s: Pick<Summary, "level" | "from" | "to" | "content">) =>
  `<summary level="${s.level}" from="${s.from}" to="${s.to}">\n${s.content}\n</summary>`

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
      const identities =
        viewer !== null
          ? (assembly.knowledge?.aliases ?? [viewer])
          : stretch
            ? [...new Set([...(stretch.aliases ?? [stretch.viewer]), STRETCH_VIEW])]
            : undefined
      let layer = yield* sources.summaryLayer(leaf, identities)
      // Provider-native compaction (Anthropic signed / OpenAI encrypted) + cross-provider handoff & switch-back.
      if (!assembly.request.summarizing && sources.providerCompactions && assembly.model) {
        const { compactions, slotDepths } = yield* sources.providerCompactions(leaf, assembly.request.agent?.stageId)
        if (compactions.length > 0) {
          const scopeKey = compactionScopeKey({
            kind: assembly.model.kind,
            provider: assembly.model.provider,
            api: assembly.model.api,
            connectionId: assembly.model.connectionId,
            key: assembly.model.key
          })
          const active = selectActiveCompaction(compactions, scopeKey, slotDepths, layer.cursorDepth)
          if (active) {
            const compDepth = slotDepths.get(active.lastSlotId) ?? layer.cursorDepth
            assembly.providerCompaction = active
            if (active.degraded && active.contentText) {
              // Cross-provider Anthropic handoff: inject readable summary text directly (zero extra call).
              const handoffSummary: Summary = {
                id: active.id as typeof SummaryId.Type,
                chatId: need(assembly, "target").chatId as ChatId,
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
                content: active.contentText,
                tokenCount: active.tokenCount ?? Math.ceil(active.contentText.length / 4),
                inputTokenCount: null,
                fresh: true,
                rowVersion: 1,
                createdAt: 0,
                inputs: [],
                children: []
              } as unknown as Summary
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
