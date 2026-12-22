// Editable note policy. Ownership, audience, effects and receipts stay in the host.
import {
  Effect,
  Type,
  type NoteReadToolV1,
  type NoteSwitchToolV1,
  type NoteViewV1,
  type StoryToolResultV1
} from "../../../../plugin-api/src/server.ts"
const safely = <E>(_tool: string, run: Effect.Effect<StoryToolResultV1, E>) => run
const named = (notes: ReadonlyArray<NoteViewV1>, title: string) => {
  const wanted = title.trim().toLowerCase()
  const found = notes.filter((n) => n.title.trim().toLowerCase() === wanted)
  if (found.length === 1) return found[0]!
  return {
    text: found.length ? `Several notes are called “${title}”.` : `No note is called “${title}”.`,
    isError: true
  }
}

/** What the listing says of a note, for scripts: its text only when read in full. */
const noteData = (n: NoteViewV1) => ({
  id: n.entity,
  title: n.title,
  owner: n.owner,
  active: n.active,
  editable: n.editable && !n.linked,
  hidden: n.hidden === true,
  hud: n.hud === true && n.hidden !== true,
  ...(n.hud && !n.hidden && n.summary ? { summary: n.summary } : {})
})

export const listNotes: NoteReadToolV1<{ readonly note?: string }> = {
  source: import.meta.url,
  id: "list_notes",
  label: "Looked at the notes",
  explanation: "List or read this chat's notes",
  effect: "read",
  description:
    "List active/editable notes, or pass `note` to read an active note in full (e.g. an away character's sheet).",
  parameters: Type.Object({
    note: Type.Optional(Type.String({ description: "Title of one active note to read in full." }))
  }),
  summarize: (args) => (args.note ? `“${args.note}”` : ""),
  execute: (context, args) =>
    safely(
      "list_notes",
      Effect.gen(function* () {
        // Disabled non-editable notes are intentionally out of this chat and hidden from the model.
        const notes = (yield* context.notes).filter((n) => n.active || n.editable)
        if (args.note && args.note.trim()) {
          const target = named(notes, args.note)
          if ("isError" in target) return target
          if (!target.active)
            return { text: `“${target.title}” is off for this chat and cannot be read while disabled.`, isError: true }
          const flags = [
            `${target.owner}'s`,
            "on",
            ...(target.hidden
              ? ["hidden DM note"]
              : target.hud
                ? [`HUD${target.summary ? `: ${target.summary}` : ""}`]
                : []),
            ...(target.editable && !target.linked ? ["you may change it"] : [])
          ].join("; ")
          return {
            text: `“${target.title}” (${flags})\n\n${target.content}`,
            data: { note: { ...noteData(target), content: target.content } }
          }
        }
        if (notes.length === 0) return { text: "The chat has no notes.", data: { notes: [] } }
        return {
          text: notes
            .map(
              (n) =>
                `“${n.title}” (${n.owner}'s; ${n.active ? "on" : "off"}${n.hidden ? "; hidden DM note" : n.hud ? `; HUD${n.summary ? `: ${n.summary}` : ""}` : ""}${n.editable && !n.linked ? "; you may change it" : ""})`
            )
            .join("\n"),
          data: { notes: notes.map(noteData) }
        }
      })
    )
}

export const switchNote: NoteSwitchToolV1<{ readonly note: string; readonly on: boolean }> = {
  source: import.meta.url,
  id: "switch_note",
  label: "Switched a note",
  explanation: "Switch the notes you let it change",
  effect: "chat_state",
  description: "Toggle an editable note on or off from the next message on.",
  parameters: Type.Object({
    note: Type.String({ description: "Note title." }),
    on: Type.Boolean({ description: "True to enable." })
  }),
  summarize: ({ note, on }) => `“${note}”: ${on ? "on" : "off"}`,
  execute: (context, { note, on }) =>
    safely(
      "switch_note",
      Effect.gen(function* () {
        const target = named(yield* context.notes, note)
        if ("isError" in target) return target
        if (!target.editable) return { text: `You may not change “${target.title}”.`, isError: true }
        const result = yield* context.switch(
          target.entity,
          on,
          `“${target.title}” is ${on ? "on" : "off"} from the next message on.`
        )
        return { text: result, data: { note: { id: target.entity, title: target.title, active: on } } }
      })
    )
}
