// Who receives each of a chat's notes, changed from the Notes panel or the large editor
// (spec/NOTE-AUDIENCES.md §2): a change shows at once and goes to the server in order; a note the
// tab's agent no longer receives keeps its row, and its editor, until it's collapsed.
import type { ChatNote } from "@dreamspan/shared/chatSetupApi.ts"
import { noteAgentsOf, type NoteAudience, sameAudience } from "@dreamspan/shared/noteAudience.ts"
import { useLayoutEffect, useMemo, useRef, useState } from "react"
import type { AppError } from "../../errors.ts"
import { useWorkflowSelection } from "../pickers/workflowSelection.ts"
import { ALL_NOTES, type KeptNote, keptAfter, namedAgents, receives } from "./noteAudience.ts"
import type { ChatSession } from "./session.ts"

const without = <A>(map: ReadonlyMap<string, A>, id: string): ReadonlyMap<string, A> => {
  if (!map.has(id)) return map
  const next = new Map(map)
  next.delete(id)
  return next
}

export function useNoteAudiences({
  session,
  tab: picked,
  notes,
  refresh
}: {
  session: ChatSession
  /** The agent whose notes are listed, or `ALL_NOTES`. */
  tab: string
  /** The notes as last read; null until they are. */
  notes: ReadonlyArray<ChatNote> | null
  refresh: () => void
}) {
  const workflow = useWorkflowSelection(session)
  const { ref, doc, workshop } = workflow
  const agents = useMemo(() => (workshop || !doc ? [] : namedAgents(noteAgentsOf(ref, doc))), [workshop, ref, doc])
  const tab = agents.length > 1 ? picked : ALL_NOTES
  const fork = workflow.forkId
  /** Chosen here and not read back yet, by note. */
  const [edits, setEdits] = useState<ReadonlyMap<string, NoteAudience>>(new Map())
  const [errors, setErrors] = useState<ReadonlyMap<string, AppError>>(new Map())
  const [kept, setKept] = useState<ReadonlyMap<string, KeptNote>>(new Map())
  /** Changed here: its control stays when it goes back to All agents in a chat with one agent. */
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set())
  /** Each note's last write, so a second click waits for the first and builds on it. */
  const writes = useRef(new Map<string, Promise<boolean>>())
  useLayoutEffect(() => {
    writes.current = new Map()
  }, [fork])
  /** Notes with a write not finished: their choice shows until the list has it. */
  const [writing, setWriting] = useState<ReadonlyMap<string, number>>(new Map())

  const [seen, setSeen] = useState({ notes, tab, fork: workflow.forkId })
  if (seen.notes !== notes || seen.tab !== tab || seen.fork !== workflow.forkId) {
    setSeen({ notes, tab, fork: workflow.forkId })
    if (seen.fork !== fork) {
      setWriting(new Map())
      setEdits(new Map())
      setTouched(new Set())
      setErrors(new Map())
    }
    // Another tab, or branch, starts from what the agent receives there.
    const same = seen.tab === tab && seen.fork === workflow.forkId
    let rows = same ? kept : new Map<string, KeptNote>()
    if (seen.fork === fork && seen.notes !== notes && notes !== null) {
      // Taken from this tab's agent in another pane: what's open here stays under the user's hand.
      if (same && tab !== ALL_NOTES)
        for (const note of notes) {
          const id = note.ref.id
          const before = seen.notes?.find((n) => n.ref.id === id)
          if (before && !rows.has(id) && !edits.has(id) && receives(before.agents, tab) && !receives(note.agents, tab))
            rows = new Map(rows).set(id, { tab, undo: null })
        }
      const waiting = new Map([...edits].filter(([id]) => writing.has(id)))
      if (waiting.size !== edits.size) setEdits(waiting)
    }
    if (rows !== kept) setKept(rows)
  }

  const of = (note: ChatNote): NoteAudience => {
    const edit = edits.get(note.ref.id)
    return edit === undefined ? note.agents : edit
  }
  const write = async (note: ChatNote, agents: NoteAudience, expected: NoteAudience, row: KeptNote | undefined) => {
    const id = note.ref.id
    const queue = writes.current
    const leaf = session.snapshot().leafSlotId
    const currentBranch = () => queue === writes.current && session.snapshot().forkId === fork
    if (!currentBranch()) return
    const settle = (map: ReadonlyMap<string, number>) => {
      const left = (map.get(id) ?? 1) - 1
      return left > 0 ? new Map(map).set(id, left) : without(map, id)
    }
    setEdits((current) => new Map(current).set(id, agents))
    setWriting((current) => new Map(current).set(id, (current.get(id) ?? 0) + 1))
    setErrors((current) => without(current, id))
    setTouched((current) => new Set(current).add(id))
    // A click made on a choice that was then refused goes with it.
    const mine = (writes.current.get(id) ?? Promise.resolve(true)).then(async (ok) => {
      if (!ok || !currentBranch() || session.snapshot().leafSlotId !== leaf) return false
      const outcome = await session.changeCast({ _tag: "NoteAudience", entityId: note.ref.entityId, agents, expected })
      if (!currentBranch()) return false
      if (outcome.ok) return true
      // What the server has shows again, with why; the note's text and place stay.
      setErrors((current) => new Map(current).set(id, outcome.error))
      setEdits((current) => without(current, id))
      setKept((current) => (row ? new Map(current).set(id, { ...row, undo: null }) : without(current, id)))
      return false
    })
    writes.current.set(id, mine)
    await mine
    if (!currentBranch()) return
    setWriting(settle)
    if (writes.current.get(id) === mine) writes.current.delete(id)
    refresh()
  }
  const keep = (id: string, row: KeptNote | undefined) =>
    setKept((current) => (row ? new Map(current).set(id, row) : without(current, id)))
  const change = (note: ChatNote, agents: NoteAudience) => {
    const id = note.ref.id
    const before = of(note)
    if (sameAudience(before, agents)) return
    const row = keptAfter(kept.get(id), tab, before, agents)
    keep(id, row)
    void write(note, agents, before, row ?? kept.get(id))
  }
  const tabAgent = agents.find((agent) => agent.id === tab) ?? null
  const removedRow = (note: ChatNote) => {
    const row = kept.get(note.ref.id)
    return tabAgent && row?.tab === tab && !receives(of(note), tab) ? row : undefined
  }
  return {
    agents,
    /** The tab's agent; null for All, and for one the workflow doesn't have. */
    tabAgent,
    /** Several agents work in this chat, so who receives a note matters. */
    shared: agents.length > 1,
    of,
    change,
    /** Whether the control shows: with several agents, or on a note limited to some. */
    offered: (note: ChatNote) =>
      agents.length > 1 || (agents.length === 1 && (of(note) !== null || touched.has(note.ref.id))),
    /** Whether the tab lists it: one its agent no longer receives, only while it's open. */
    shown: (note: ChatNote, open: boolean) =>
      tabAgent === null || receives(of(note), tab) || (open && removedRow(note) !== undefined),
    /** Its agent was taken off it while this tab showed it, with what Undo does. */
    removed: (note: ChatNote) => {
      const row = removedRow(note)
      if (!row || !tabAgent) return null
      const undo = row.undo
      return {
        agent: tabAgent.name,
        undo:
          undo === null
            ? null
            : () => {
                keep(note.ref.id, undefined)
                void write(note, undo.before, undo.after, row)
              }
      }
    },
    failed: (note: ChatNote) => errors.get(note.ref.id) ?? null,
    /** Collapsed: those kept for being open leave the tab. Says whether any did. */
    release: (ids: ReadonlyArray<string>) => {
      const leaving = ids.filter((id) => {
        const note = notes?.find((n) => n.ref.id === id)
        return note !== undefined && removedRow(note) !== undefined
      })
      if (leaving.length === 0) return false
      setKept((current) => new Map([...current].filter(([id]) => !leaving.includes(id))))
      return true
    }
  }
}
