// The notes the context assembler reads at a position: the chat's own and its characters'.
// One read for the Notes panel (`ListChatNotes`) and for the workshop tools that name a note there.
import type { ChatId, EntityId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import { ChatNote } from "@dreamspan/shared/chatSetupApi.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { RevisionId } from "@dreamspan/shared/library.ts"
import { isMoveCompanion } from "@dreamspan/shared/noteAudience.ts"
import { foldState, noteSwitches } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import type { Reader } from "../db/Database.ts"

export const chatNotesAt = (
  reader: Reader["Service"],
  id: UserId,
  at: { readonly chatId: ChatId; readonly slotId: SlotId | null; readonly forkId?: ForkId | null | undefined }
) =>
  Effect.gen(function* () {
    const { chatId } = at
    const { events, slotId, forkId } = yield* reader.StateAtDisplayPosition({
      userId: id,
      chatId,
      slotId: at.slotId,
      forkId: at.forkId ?? null
    })
    const state = foldState(events)
    const audiences = state.noteAudiences ?? {}
    // Every card of the cast, the ones the user plays included: a persona note is a card's note.
    const cards = [...state.participants, ...state.playedByMe.filter((e) => !state.participants.includes(e))]
    const switches = noteSwitches(events)
    const entries = yield* reader.ChatNoteEntries({
      userId: id,
      chatId,
      forkId,
      slotId,
      cards: cards as Array<EntityId>
    })
    const notes = yield* Effect.forEach(entries, (entry) =>
      Effect.gen(function* () {
        const revisionId = state.noteRevisions[entry.ref.entityId] as RevisionId | undefined
        const pinned =
          entry.card !== null && revisionId
            ? yield* reader.GetRevisionDoc({ userId: id, refId: entry.ref.id, revisionId })
            : null
        const resolved = pinned
          ? {
              ref: { ...entry.ref, headRevisionId: revisionId! },
              // A linked slot keeps showing its shared note's text.
              doc: entry.linked ? { ...pinned, content: entry.doc["content"] } : pinned
            }
          : entry
        const onByDefault = entry.card !== null && resolved.doc["on_by_default"] === true
        return new ChatNote({
          ...entry,
          ...resolved,
          onByDefault,
          active: switches.get(entry.ref.entityId) ?? onByDefault,
          agents: null
        })
      })
    )
    const grouped = noteSwitches(
      events,
      notes.map((note) => ({ entity: note.ref.entityId, doc: note.doc }))
    )
    const agentsOf = (note: ChatNote) => (isMoveCompanion(note.doc) ? null : (audiences[note.ref.entityId] ?? null))
    const named = [...new Set(notes.flatMap((note) => agentsOf(note) ?? []))]
    const recipients = new Map(
      (named.length === 0 ? [] : yield* reader.NoteRecipients({ userId: id, agents: named })).map((r) => [r.id, r])
    )
    return notes.map((note) => {
      const agents = agentsOf(note)
      return new ChatNote({
        ...note,
        active: grouped.get(note.ref.entityId) ?? note.active,
        agents,
        ...(agents === null ? {} : { recipients: agents.flatMap((agent) => recipients.get(agent) ?? []) })
      })
    })
  })
