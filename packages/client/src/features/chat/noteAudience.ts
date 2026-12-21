// What the Notes panel works out about who receives a note (spec/NOTE-AUDIENCES.md): the audience
// a click makes, how it's named, and which rows an agent's tab keeps after they left it.
import type { NoteRecipient } from "@dreamspan/shared/chatSetupApi.ts"
import { MAX_NOTE_AGENTS, type NoteAgent, type NoteAudience } from "@dreamspan/shared/noteAudience.ts"

/** The tab that lists every note, whoever receives it. */
export const ALL_NOTES = "all"

/** The agents with names that tell them apart: a repeated one says which stage it is. */
export const namedAgents = (agents: ReadonlyArray<NoteAgent>): ReadonlyArray<NoteAgent> =>
  agents.map((agent) =>
    agents.some((other) => other.id !== agent.id && other.name === agent.name)
      ? { ...agent, name: `${agent.name} (${agent.id.slice(agent.id.lastIndexOf("/") + 1)})` }
      : agent
  )

export const receives = (audience: NoteAudience, agent: string) => audience === null || audience.includes(agent)

/** Every agent there is now, each chosen: unlike All agents, one added later isn't in it. */
export const everyAgent = (agents: ReadonlyArray<NoteAgent>): NoteAudience =>
  agents.slice(0, MAX_NOTE_AGENTS).map((agent) => agent.id)

/**
 * The audience with `agent` ticked or not. Unticking one of All agents leaves the others; the last
 * one stays (null: nothing to change), since a note for no one is a note switched off.
 */
export const withAgent = (
  audience: NoteAudience,
  agents: ReadonlyArray<NoteAgent>,
  agent: string,
  on: boolean
): NonNullable<NoteAudience> | null => {
  const chosen = audience ?? everyAgent(agents)!
  const next = on ? (chosen.includes(agent) ? chosen : [...chosen, agent]) : chosen.filter((id) => id !== agent)
  return next.length === 0 || next.length > MAX_NOTE_AGENTS ? null : next
}

interface AudienceView {
  /** For the note's header: "All agents", "Writer, Director", "Writer + 2 more". */
  readonly label: string
  /** Everyone, in full. */
  readonly full: string
  /** Chosen agents this chat's workflow doesn't have, by name. */
  readonly gone: ReadonlyArray<{ readonly id: string; readonly name: string }>
  /** None of them is in the workflow: nobody receives the note. */
  readonly nobody: boolean
}

export const audienceView = (
  audience: NoteAudience,
  agents: ReadonlyArray<NoteAgent>,
  recipients: ReadonlyArray<NoteRecipient> = []
): AudienceView => {
  if (audience === null) return { label: "All agents", full: "All agents", gone: [], nobody: false }
  const here = agents.filter((agent) => audience.includes(agent.id)).map((agent) => agent.name)
  const gone = audience
    .filter((id) => !agents.some((agent) => agent.id === id))
    .map((id) => {
      const known = recipients.find((recipient) => recipient.id === id)
      const name = known?.name ?? id.slice(id.lastIndexOf("/") + 1)
      return { id, name: known?.workflow ? `${name} (${known.workflow})` : name }
    })
  const label =
    here.length === 0
      ? "No agent here"
      : here.length <= 2
        ? here.join(", ")
        : `${here[0]} + ${here.length - 1} more`
  return { label, full: [...here, ...gone.map(({ name }) => name)].join(", "), gone, nobody: here.length === 0 }
}

/** An agent's tab still shows a note it no longer receives, until the note is collapsed. */
export interface KeptNote {
  /** The tab it left; another tab starts without it. */
  readonly tab: string
  /** What Undo puts back, and the audience it replaces; null when it was changed elsewhere. */
  readonly undo: { readonly before: NoteAudience; readonly after: NoteAudience } | null
}

/** The row kept, or not, after the user changes a note's audience in `tab`. */
export const keptAfter = (
  kept: KeptNote | undefined,
  tab: string,
  before: NoteAudience,
  after: NoteAudience
): KeptNote | undefined => {
  if (tab === ALL_NOTES || receives(after, tab)) return undefined
  // Changed again while it's kept: Undo still goes back to when the tab's agent had it.
  if (kept?.tab === tab && kept.undo && !receives(before, tab))
    return { tab, undo: { before: kept.undo.before, after } }
  return receives(before, tab) ? { tab, undo: { before, after } } : kept
}
