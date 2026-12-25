// What the history's cut state is valid for, read by lore activation and composition alike.
import { createHash } from "node:crypto"
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { type Assembly, need } from "./pipeline.ts"

// Timers outlive their trigger (including a note switched off since). Keep their namespace
// stable across switches, but separate agents with different access on this branch. Leave
// ordinary chats' receipt and pin keys unchanged.
export const loreAudienceOf = (assembly: Assembly) => {
  const audiences = Object.entries(need(assembly, "state").noteAudiences ?? {})
  if (!audiences.length) return undefined
  const agent = assembly.request.noteAgent
  const access = audiences
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, agents]) => [id, agent !== undefined && agents.includes(agent) ? agents.toSorted() : null])
  return createHash("sha256").update(JSON.stringify(access)).digest("hex")
}

/**
 * What the history's cut state holds for (ARCHITECTURE §15 "Stepped history"): the preset, the
 * model, the chat's settings, the cards, the notes and the lorebooks. Lore pins and admitted
 * examples are dropped when it changes.
 */
export const configurationOf = (assembly: Assembly) =>
  (assembly.configuration ??= createHash("sha256")
    .update(
      JSON.stringify([
        need(assembly, "preset").doc,
        assembly.model,
        need(assembly, "mode"),
        [...need(assembly, "cast").characters, ...need(assembly, "cast").personas].map((c) => [c.entity, c.doc]),
        [
          ...(assembly.notes ?? []),
          ...(assembly.skippedNotes ?? []),
          // In-place replacements have left the placement lists by the time lore is scanned.
          ...[...(assembly.replacements?.values() ?? [])].flatMap(({ note, record }) =>
            record.ownPosition ? [] : [note]
          )
        ].toSorted((a, b) => a.entity.localeCompare(b.entity)),
        assembly.lorebooks,
        ...(assembly.loreAudience ? [assembly.loreAudience] : [])
      ])
    )
    .digest("hex"))

/** The previous context's cut state on this path, when it's from before this message. */
export const previousStart = (assembly: Assembly) =>
  assembly.previousHistoryStart && assembly.previousHistoryStart.depth <= need(assembly, "target").depth
    ? assembly.previousHistoryStart
    : null

/** A start chosen with summaries says nothing about how much of the original chat fits.
 * Refit from scratch on switch-off, including examples and lore pins. For an unmarked start,
 * check the branch's settings history once, even if it already had replies with summaries off. */
export const previousCut = (assembly: Assembly) => {
  const start = previousStart(assembly)
  if (!start || assembly.lcm || assembly.request.legacyHistoryStart) return start
  const wasSummarized =
    start.state?.lcm ??
    (start.depth > 0 &&
      need(assembly, "events").some(({ event: { data } }) =>
        data.key === "lcm.settings"
          ? data.value.enabled
          : data.key === "lcm.stage_settings" &&
            data.value.enabled &&
            stageToken(data.value.workflow, data.value.stageId) === assembly.agentScope
      ))
  return wasSummarized ? null : start
}
