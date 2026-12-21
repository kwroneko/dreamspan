// What the history's cut state is valid for, read by lore activation and composition alike.
import { createHash } from "node:crypto"
import { type Assembly, need } from "./pipeline.ts"

// Timers outlive their trigger (including a note switched off since). Keep their namespace
// stable across switches, but separate agents with different access on this branch. Leave
// ordinary chats' receipt and pin keys unchanged.
export const loreAudienceOf = (assembly: Assembly) => {
  const audiences = Object.entries(need(assembly, "state").noteAudiences ?? {})
  if (!audiences.length) return undefined
  const agent = assembly.request.noteAgent
  const access = audiences.sort(([a], [b]) => a.localeCompare(b)).map(([id, agents]) => [
    id,
    agent !== undefined && agents.includes(agent) ? agents.toSorted() : null
  ])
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
