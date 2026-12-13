import { savedToolResult } from "../toolData.ts"
import { listNotes as listNotesPart, switchNote as switchNotePart } from "./notesPart.ts"
// The note tools (spec/AGENTIC.md §4.5): what notes the chat has at the position; switching one
// on or off, writing a new one and editing one, each from the next message on, attached to the
// reply being written so a swipe takes it back. Changing a note is something the user allows
// (DESIGN §4.1a [D]): a note marked agent-editable, one the agent wrote, or one the chat allows
// (`agent.permission`), never one the chat forbids.
import { Type } from "@earendil-works/pi-ai"
import type { EntityId } from "@dreamspan/shared/chat.ts"
import { NOTE_SCHEMA_VERSION, readNoteCondition } from "@dreamspan/shared/docs/note.ts"
import type { Doc, RevisionId } from "@dreamspan/shared/library.ts"
import { type ChatState, foldState, noteSwitches, permissionKey } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import type { RolloutTool, ToolContext } from "../tools.ts"
import { safely } from "./history.ts"

export interface NoteView {
  readonly entity: EntityId
  readonly title: string
  readonly owner: string
  /** The card whose note it is; null for the chat's own. */
  readonly card: EntityId | null
  readonly active: boolean
  readonly editable: boolean
  /** It shows a shared note's text, which only its own editor changes. */
  readonly linked: boolean
  /** Hidden from the main Notes list behind a DM-notes spoiler disclosure (spec/AGENTIC-RP.md §3). */
  readonly hidden: boolean
  /** Shown in the live composer-docked player HUD (spec/AGENTIC-RP.md §3). */
  readonly hud: boolean
  /** Optional short 1-line glance summary shown on the HUD pill/bar. */
  readonly summary: string | undefined
  readonly content: string
  /** The note's document and revision as the position shows them: what an edit starts from. */
  readonly doc: Doc
  readonly revision: RevisionId
}

/** Normalizes an optional HUD pill summary to a single trimmed line (max 120 chars). */
const normalizeSummary = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const clean = value.replace(/\s+/g, " ").trim().slice(0, 120)
  return clean ? clean : undefined
}

/** Whether the chat lets agent replies change a note: its own override, else the note's flag. */
const noteEditable = (state: ChatState, entity: string, doc: Doc) =>
  state.agentPermissions[permissionKey({ note: entity })!] ?? doc["agent_editable"] === true

/**
 * Where notes are read: where a reply is being written (a tool's context), or the position the
 * chat's settings show (`displayEnd`, as the Notes list reads it).
 */
export type NotesPosition = Pick<ToolContext, "userId" | "chatId" | "forkId" | "reader"> & {
  readonly slotId: ToolContext["slotId"] | null
  readonly displayEnd?: boolean
  readonly viewers?: ToolContext["viewers"]
  readonly speaker?: ToolContext["speaker"]
}

/**
 * The notes the assembler reads at the position, as the chat's notes list shows them: a note an
 * agent reply wrote only where that reply is shown.
 */
export const notesAt = (context: NotesPosition) =>
  Effect.gen(function* () {
    const { userId, chatId, reader, displayEnd } = context
    const position = { userId, chatId, forkId: context.forkId, slotId: context.slotId }
    // During a rollout, stay at the reply being written, including its own effects so far.
    const { events, slotId, forkId } = displayEnd
      ? yield* reader.StateAtDisplayPosition(position)
      : { ...position, events: yield* reader.StateEventsAt(position) }
    const state = foldState(events)
    const cards = [...state.participants, ...state.playedByMe.filter((e) => !state.participants.includes(e))]
    const switches = noteSwitches(events)
    const entries = yield* reader.ChatNoteEntries({
      userId,
      chatId,
      forkId,
      slotId,
      cards: cards as Array<EntityId>
    })
    const names = cards.length
      ? new Map(
          (yield* reader.CastCards({ userId, entityIds: cards as Array<EntityId> })).map((c) => [
            c.entityId as string,
            c.modelName ?? c.name
          ])
        )
      : new Map<string, string>()
    const notes = yield* Effect.forEach(entries, (entry) =>
      Effect.gen(function* () {
        const bound = state.noteRevisions[entry.ref.entityId] as RevisionId | undefined
        // A card's note is the revision the chat binds; a chat's note comes resolved at the position.
        const revision = entry.card !== null && bound ? bound : entry.ref.headRevisionId
        const doc =
          entry.card !== null && bound
            ? yield* reader.GetRevisionDoc({ userId, refId: entry.ref.id, revisionId: bound })
            : entry.doc
        const onByDefault = entry.card !== null && doc["on_by_default"] === true
        return {
          entity: entry.ref.entityId,
          title: String(doc["title"] ?? entry.ref.label),
          owner: entry.card === null ? "the chat" : (names.get(entry.card) ?? "a character"),
          card: entry.card,
          active: switches.get(entry.ref.entityId) ?? onByDefault,
          editable: noteEditable(state, entry.ref.entityId, doc),
          linked: entry.linked !== null,
          hidden: doc["hidden"] === true,
          hud: doc["hud"] === true && doc["hidden"] !== true,
          summary: doc["hud"] === true && doc["hidden"] !== true ? normalizeSummary(doc["summary"]) : undefined,
          content: String(entry.linked ? entry.doc["content"] : (doc["content"] ?? "")),
          doc,
          revision
        } satisfies NoteView
      })
    )
    const groupedSwitches = noteSwitches(events, notes)
    const viewers = context.viewers
    return {
      notes: notes
        .map((note) => ({ ...note, active: groupedSwitches.get(note.entity) ?? note.active }))
        .filter((n) => {
          const condition = readNoteCondition(n.doc["condition"])
          const placement = n.doc.placement as { mode?: string; section?: string } | undefined
          const own =
            condition.when === "own_turn" || (placement?.mode === "section" && placement.section === "own_turn")
          // No speaker on user-facing note lists; agent calls always supply it. The user's
          // workshop/side-chat assistant may read all notes in its owned library.
          if (own && "speaker" in context && !context.speaker) return false
          if (own && context.speaker !== undefined) return n.card === context.speaker
          if (viewers == null) return true
          return own
            ? n.card !== null && viewers.includes(n.card)
            : condition.when !== "turn" || condition.cards.some((card) => viewers.includes(card))
        }),
      state,
      events
    }
  })

/** The one note called `title` (case and spaces aside), or the error the model sees. */
const named = (notes: ReadonlyArray<NoteView>, title: string) => {
  const wanted = title.trim().toLowerCase()
  const found = notes.filter((n) => n.title.trim().toLowerCase() === wanted)
  if (found.length === 1) return found[0]!
  return {
    text: found.length ? `Several notes are called “${title}”.` : `No note is called “${title}”.`,
    isError: true
  }
}

/** Why the agent may not change a note, or null when it may. */
export const noteRefusal = (note: NoteView) =>
  !note.editable
    ? `You may not change “${note.title}”.`
    : note.linked
      ? `“${note.title}” shows a shared note, which only its editor changes.`
      : null

export const notesContextV1 = (
  context: ToolContext,
  enabled: () => boolean = () => true
): import("../../../../plugin-api/src/server.ts").NotesContextV1 => {
  const live = Effect.sync(() => {
    if (!enabled()) throw new Error("Plugin is disabled")
  })
  const notes = Effect.gen(function* () {
    yield* live
    const read = yield* notesAt(context)
    yield* live
    return Object.freeze(
      read.notes.map((n) =>
        Object.freeze({
          entity: n.entity,
          title: n.title,
          owner: n.owner,
          active: n.active,
          editable: n.editable,
          linked: n.linked,
          ...(n.hidden ? { hidden: true } : {}),
          ...(n.hud ? { hud: true } : {}),
          ...(n.summary ? { summary: n.summary } : {}),
          content: n.content
        })
      )
    )
  })
  return Object.freeze({
    notes,
    switch: (entity: string, on: boolean, result: string) =>
      Effect.gen(function* () {
        const visible = yield* notes
        if (
          typeof on !== "boolean" ||
          typeof result !== "string" ||
          result.length > 15000 ||
          !visible.some((n) => n.entity === entity && n.editable)
        )
          return yield* Effect.fail(new Error("Invalid note switch"))
        yield* live
        const saved = yield* context.writer.ApplyRolloutEffect({
          userId: context.userId,
          rolloutId: context.rolloutId,
          toolCallId: context.toolCallId,
          events: [{ key: on ? "note.activate" : "note.deactivate", value: { note: entity as EntityId } }],
          result: savedToolResult(context, result)
        })
        return saved.result
      })
  })
}
export const notesReadContextV1 = (context: ToolContext, enabled: () => boolean = () => true) =>
  Object.freeze({ notes: notesContextV1(context, enabled).notes })
const wrapNotes = <A>(part: import("../../../../plugin-api/src/server.ts").NoteToolV1<A>): RolloutTool<A> => ({
  ...part,
  parameters: part.parameters as RolloutTool["parameters"],
  execute: (context, args) =>
    safely(
      part.id,
      part.id === "list_notes"
        ? part.execute(notesReadContextV1(context), args)
        : part.execute(notesContextV1(context), args)
    )
})
export const listNotes = wrapNotes(listNotesPart)
export const switchNote = wrapNotes(switchNotePart)

/** The card named `character` among the chat's cast, by its in-chat name. */
export const castMember = (context: ToolContext, state: ChatState, character: string) =>
  Effect.gen(function* () {
    const ids = [...new Set([...state.participants, ...state.playedByMe])] as Array<EntityId>
    const cards = ids.length ? yield* context.reader.CastCards({ userId: context.userId, entityIds: ids }) : []
    const wanted = character.trim().toLowerCase()
    const card = cards.find((c) => [c.modelName, c.name].some((n) => n?.trim().toLowerCase() === wanted))
    if (card) return { ok: true as const, card, name: card.modelName ?? card.name }
    return {
      ok: false as const,
      error: {
        text: `No character called “${character}” is in the chat. In it: ${cards.map((c) => c.modelName ?? c.name).join(", ") || "nobody"}.`,
        isError: true
      }
    }
  })

/** The most a note the agent writes holds. */
const NOTE_CHARS = 8_000

export const writeNote: RolloutTool<{
  readonly title: string
  readonly content: string
  readonly depth?: number
  readonly for?: string
  readonly scope?: "present" | "turn"
  readonly hidden?: boolean
  readonly hud?: boolean
  readonly summary?: string
}> = {
  source: import.meta.url,
  id: "write_note",
  label: "Wrote a note",
  explanation: "Write new notes for this chat",
  effect: "chat_state",
  description:
    "Writes a new note for the chat, on from the next message on: a lasting fact the story should keep (an injury, an outfit, a promise, where someone is, or structured campaign state). It goes at the end of your context unless you give a depth. Set hud=true (with an optional short 1-line summary) for player-facing live trackers (character sheet, party status, combat, quests) so they appear in the player's HUD bar above the composer; pair with for='<character>' for a party member's sheet so it stays in context and in the HUD while that character is present (and drops out when they are away). Set hidden=true for behind-the-screen DM/GM notes (secrets, traps, NPC motives) that stay spoiler-gated from the player. Use edit_note to change a note that exists rather than writing another.",
  parameters: Type.Object({
    title: Type.String({ description: "A short title, unique among the notes." }),
    content: Type.String({ description: "The note's text (Markdown tables and headings supported)." }),
    depth: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 100, description: "Place it this many messages from the end instead." })
    ),
    for: Type.Optional(
      Type.String({
        description:
          "A character's name. With hud=true (or scope='present'), applies whenever that character is present in the scene (including on DM turns) and ties the HUD pill to them. Otherwise applies only on that character's turns."
      })
    ),
    scope: Type.Optional(
      Type.Union([Type.Literal("present"), Type.Literal("turn")], {
        description:
          "With for: 'present' includes the note whenever the character is present in the scene (default for hud=true); 'turn' includes it only on that character's own turns (default for non-HUD notes)."
      })
    ),
    hidden: Type.Optional(
      Type.Boolean({
        description: "True for a spoiler-gated DM-only note hidden from the player (mutually exclusive with hud)."
      })
    ),
    hud: Type.Optional(
      Type.Boolean({
        description:
          "True to display this note in the player's live HUD bar above the composer (mutually exclusive with hidden)."
      })
    ),
    summary: Type.Optional(
      Type.String({
        description:
          "Short glanceable 1-line status shown on the collapsed HUD pill (aim for ≤ 40 chars, e.g. 'HP 24/32 · Slots 2/4' or 'Rd 3 · 2 wolves'). Used with hud=true."
      })
    )
  }),
  summarize: ({ title }) => `“${title}”`,
  execute: (context, args) =>
    safely(
      "write_note",
      Effect.gen(function* () {
        const title = args.title.trim().slice(0, 200)
        if (!title) return { text: "Give the note a title.", isError: true }
        if (args.content.length > NOTE_CHARS)
          return { text: `A note holds at most ${NOTE_CHARS} characters.`, isError: true }
        if (args.hidden === true && args.hud === true)
          return { text: "A note can't be both hidden (DM-only) and shown in the player HUD.", isError: true }
        const { notes, state } = yield* notesAt(context)
        if (notes.some((n) => n.title.trim().toLowerCase() === title.toLowerCase()))
          return { text: `A note called “${title}” exists: change it with edit_note.`, isError: true }
        const found = args.for === undefined ? null : yield* castMember(context, state, args.for)
        if (found && !found.ok) return found.error
        const member = found
        const hud = args.hud === true
        const summary = hud ? normalizeSummary(args.summary) : undefined
        const forWhen: "not_muted" | "turn" =
          args.scope === "present" || (args.scope === undefined && hud) ? "not_muted" : "turn"
        const doc: Doc = {
          schema_version: NOTE_SCHEMA_VERSION,
          title,
          content: args.content,
          placement:
            args.depth === undefined
              ? { mode: "tail", role: "system" }
              : { mode: "depth", depth: args.depth, role: "system" },
          exportable: false,
          // A note the agent wrote is one it may change again [P]; the user can turn that off.
          agent_editable: true,
          ...(args.hidden === true ? { hidden: true } : {}),
          ...(hud ? { hud: true } : {}),
          ...(summary ? { summary } : {}),
          ...(member ? { condition: { when: forWhen, cards: [member.card.entityId] } } : {})
        }
        const { result } = yield* context.writer.ApplyRolloutEffect({
          userId: context.userId,
          rolloutId: context.rolloutId,
          toolCallId: context.toolCallId,
          events: [],
          notes: [{ create: doc }],
          result: savedToolResult(
            context,
            `Wrote ${args.hidden === true ? "hidden DM note " : hud ? "HUD note " : ""}“${title}”: it's on from the next message on.`
          )
        })
        return { text: result }
      })
    )
}

/** `text` with the one occurrence of `find` replaced, or why it can't be. */
export const replaceOnce = (text: string, find: string, replace: string) => {
  if (!find) return { error: "Give the passage to find." }
  const at = text.indexOf(find)
  if (at < 0) return { error: "The passage isn't in it: give it exactly as it stands." }
  if (text.indexOf(find, at + 1) >= 0) return { error: "The passage is in it more than once: give more of it." }
  return { text: text.slice(0, at) + replace + text.slice(at + find.length) }
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/

/**
 * Replaces the body of a Markdown heading section (`## Combat`, etc.) up to the next heading of
 * the same or higher level. When `createIfMissing` is true and no heading matches, appends a new
 * `## <section>` block.
 */
export const replaceMarkdownSection = (
  text: string,
  section: string,
  body: string,
  createIfMissing = false
): { readonly text: string } | { readonly error: string } => {
  const clean = section.replace(/^#+\s*/, "").trim()
  if (!clean) return { error: "Give a section heading name." }
  const wanted = clean.toLowerCase()
  const lines = text.split("\n")
  const matches: Array<{ readonly line: number; readonly level: number }> = []
  for (let i = 0; i < lines.length; i++) {
    const m = HEADING_RE.exec(lines[i]!)
    if (m && m[2]!.trim().toLowerCase() === wanted) matches.push({ line: i, level: m[1]!.length })
  }
  if (matches.length > 1) return { error: `Several sections are called “${clean}”.` }
  if (matches.length === 0) {
    if (!createIfMissing)
      return { error: `No section called “${clean}” is in it. Pass create_section: true to add it.` }
    const prefix = text.trimEnd()
    const block = body.trim() ? `## ${clean}\n${body.trimEnd()}` : `## ${clean}`
    return { text: prefix ? `${prefix}\n\n${block}` : block }
  }
  const { line: start, level } = matches[0]!
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    const m = HEADING_RE.exec(lines[i]!)
    if (m && m[1]!.length <= level) {
      end = i
      break
    }
  }
  const replacementLines = body === "" ? [] : body.replace(/^\n+|\n+$/g, "").split("\n")
  const before = lines.slice(0, start + 1)
  const after = lines.slice(end)
  const next = [...before, ...replacementLines, ...(after.length > 0 ? ["", ...after] : [])]
  return { text: next.join("\n") }
}

export const editNote: RolloutTool<{
  readonly note: string
  readonly find?: string
  readonly replace?: string
  readonly section?: string
  readonly create_section?: boolean
  readonly content?: string
  readonly hidden?: boolean
  readonly hud?: boolean
  readonly summary?: string
}> = {
  source: import.meta.url,
  id: "edit_note",
  label: "Changed a note",
  explanation: "Change the notes you let it change",
  effect: "chat_state",
  description:
    "Changes a note's text from the next message on, by its title: update a single Markdown section (section + content, preferred for structured sheets/trackers), replace one exact passage (find + replace), or give the whole new text as content. You may also update hud, summary (short 1-line HUD pill status), or hidden. Only notes you may change.",
  parameters: Type.Object({
    note: Type.String({ description: "The note's title." }),
    section: Type.Optional(
      Type.String({
        description:
          "Markdown heading name to replace (e.g. 'Combat' or '## Combat'). Provide new section body in content."
      })
    ),
    create_section: Type.Optional(
      Type.Boolean({ description: "With section: append a new '## <section>' block if the heading doesn't exist yet." })
    ),
    find: Type.Optional(Type.String({ description: "The passage to change, exactly as it stands, once in the note." })),
    replace: Type.Optional(Type.String({ description: "What it becomes; empty removes it." })),
    content: Type.Optional(
      Type.String({ description: "The section's new body (when section is set) or the note's whole new text." })
    ),
    hidden: Type.Optional(
      Type.Boolean({ description: "Optionally mark or unmark this note as a spoiler-gated hidden DM note." })
    ),
    hud: Type.Optional(
      Type.Boolean({
        description: "Optionally show or remove this note from the player's live HUD bar above the composer."
      })
    ),
    summary: Type.Optional(
      Type.String({
        description: "Short glanceable 1-line status for the HUD pill (aim for ≤ 40 chars; empty string clears it)."
      })
    )
  }),
  summarize: ({ note, section }) => (section ? `“${note}” (${section})` : `“${note}”`),
  execute: (context, args) =>
    safely(
      "edit_note",
      Effect.gen(function* () {
        if (args.hidden === true && args.hud === true)
          return { text: "A note can't be both hidden (DM-only) and shown in the player HUD.", isError: true }
        const target = named((yield* notesAt(context)).notes, args.note)
        if ("isError" in target) return target
        const refused = noteRefusal(target)
        if (refused) return { text: refused, isError: true }
        const hasTextEdit =
          args.section !== undefined ||
          args.content !== undefined ||
          args.find !== undefined ||
          args.replace !== undefined
        const next = !hasTextEdit
          ? { text: target.content }
          : args.section !== undefined
            ? replaceMarkdownSection(
                target.content,
                args.section,
                args.content ?? args.replace ?? "",
                args.create_section === true
              )
            : args.content !== undefined
              ? { text: args.content }
              : replaceOnce(target.content, args.find ?? "", args.replace ?? "")
        if ("error" in next) return { text: `${next.error} (“${target.title}”)`, isError: true }
        if (next.text.length > NOTE_CHARS)
          return { text: `A note holds at most ${NOTE_CHARS} characters.`, isError: true }
        const nextHidden = args.hidden !== undefined ? args.hidden : args.hud === true ? false : target.hidden
        const nextHud = args.hud !== undefined ? args.hud : args.hidden === true ? false : target.hud
        const nextSummary = !nextHud
          ? undefined
          : args.summary !== undefined
            ? normalizeSummary(args.summary)
            : target.summary
        if (
          next.text === target.content &&
          nextHidden === target.hidden &&
          nextHud === target.hud &&
          nextSummary === target.summary
        )
          return { text: `“${target.title}” already says that.` }
        const { hidden: _prevHidden, hud: _prevHud, summary: _prevSummary, ...restDoc } = target.doc
        const nextDoc: Doc = {
          ...restDoc,
          content: next.text,
          ...(nextHidden ? { hidden: true } : {}),
          ...(nextHud ? { hud: true } : {}),
          ...(nextSummary ? { summary: nextSummary } : {})
        }
        const { result } = yield* context.writer.ApplyRolloutEffect({
          userId: context.userId,
          rolloutId: context.rolloutId,
          toolCallId: context.toolCallId,
          events: [],
          notes: [{ revise: { note: target.entity, parent: target.revision, doc: nextDoc } }],
          result: savedToolResult(context, `Changed “${target.title}” from the next message on.`)
        })
        return { text: result }
      })
    )
}
