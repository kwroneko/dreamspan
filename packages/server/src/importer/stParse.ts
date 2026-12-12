// The format worker's side of the ST data folder import (ARCHITECTURE.md §13): reading a
// chat part, settings.json, a group, or one of the folder's library files, and building a
// persona's card. Like every parse, nothing here throws on a file's content: a file that
// can't be read is a report with an error.
import { mapLorebookFilters } from "../formats/lorebookFilters.ts"
import type { LorebookDoc } from "@dreamspan/shared/docs/lorebook.ts"
import type { StLoreMapping } from "./ops.ts"
import { sourceTime } from "../formats/sourceTime.ts"
import { docHash, searchText } from "../db/documents.ts"
import { CardDoc } from "@dreamspan/shared/docs/card.ts"
import { NOTE_SCHEMA_VERSION, noteDepth, type NoteDoc, type Placement } from "@dreamspan/shared/docs/note.ts"
import { ImportReport, ReportBuilder } from "@dreamspan/shared/importReport.ts"
import type { EntityKind } from "@dreamspan/shared/library.ts"
import { Effect, Schema } from "effect"
import type { AuthorNoteLore } from "../formats/lorebook.ts"
import { attempt } from "../formats/safety.ts"
import { AuthorNoteLorePlace } from "../formats/worldInfo.ts"
import { parseStChatPart, stChatLimits } from "../formats/stChat.ts"
import { parseStGroup, parseStSettings, personaCard, stRole } from "../formats/stData.ts"
import { failed, type Imported, parseFile, parsedFile, sha256 } from "./importers.ts"
import { ParsedFile, StChatPart, StGroup, type StPersona, StLibraryFile, StSettings } from "./ops.ts"

const parseChatPart = (input: {
  readonly bytes: Uint8Array
  readonly first: boolean
  readonly firstIndex: number
  readonly carryAt: number | null
  readonly fallbackAt?: number
}) => {
  const issues = new ReportBuilder()
  return attempt(() => parseStChatPart(input.bytes, input, issues)).pipe(
    Effect.map((part) => new StChatPart({ ...part, report: issues.build("st-chat"), sha256: sha256(input.bytes) })),
    Effect.catchTag("FormatError", (error) =>
      Effect.succeed(unreadChatPart(input.bytes, input.carryAt, failed("st-chat", error.code, error.message)))
    )
  )
}

/** A chat part that gave nothing: only the report says why. */
export const unreadChatPart = (
  bytes: Uint8Array,
  carryAt: number | null,
  report = failed("st-chat", "st.parser_disabled", "The chat parser is disabled.")
) =>
  new StChatPart({
    report,
    sha256: sha256(bytes),
    header: null,
    batches: [],
    messages: 0,
    userTurns: 0,
    lastUserSpeaker: null,
    leadingHidden: 0,
    speakers: [],
    greeting: null,
    summaries: [],
    firstAt: null,
    lastAt: carryAt
  })

const unreadFile = (bytes: Uint8Array, format: string) =>
  new ParsedFile({
    report: disabled(format),
    sha256: sha256(bytes),
    library: null,
    media: []
  })

export const unreadLibraryFile = (bytes: Uint8Array) =>
  new StLibraryFile({ parsed: unreadFile(bytes, "library-file"), card: null })

export const unreadPersona = (bytes: Uint8Array) => unreadFile(bytes, "persona")

const parseSettings = (bytes: Uint8Array) => {
  const issues = new ReportBuilder()
  return attempt(() => new StSettings(parseStSettings(bytes, issues))).pipe(
    Effect.map((settings) => ({ report: issues.build("st-settings"), settings })),
    Effect.catchTag("FormatError", (error) =>
      Effect.succeed({ report: failed("st-settings", error.code, error.message), settings: null })
    )
  )
}

const parseGroup = (bytes: Uint8Array, fileName: string) => {
  const issues = new ReportBuilder()
  return attempt(() => new StGroup(parseStGroup(bytes, fileName, issues))).pipe(
    Effect.map((group) => ({ report: issues.build("st-group"), group })),
    Effect.catchTag("FormatError", (error) =>
      Effect.succeed({ report: failed("st-group", error.code, error.message), group: null })
    )
  )
}

/** A card, World Info file or preset, refused when it isn't what its folder holds. */
const parseLibraryFile = (
  bytes: Uint8Array,
  fileName: string,
  expect: EntityKind,
  textSwitches?: StSettings["textSwitches"],
  authorNoteLore?: AuthorNoteLore,
  loreMapping?: StLoreMapping
) =>
  Effect.map(
    authorNoteLore
      ? Effect.provideService(parseFile(bytes, fileName), AuthorNoteLorePlace, authorNoteLore)
      : parseFile(bytes, fileName),
    (file) => {
      let parsed = file
      if (parsed.library && loreMapping && (expect === "lorebook" || expect === "card")) {
        const doc = JSON.parse(parsed.library.docJson)
        const mapped =
          expect === "lorebook"
            ? mapLorebookFilters(doc as LorebookDoc, loreMapping)
            : {
                ...doc,
                tags: [
                  ...doc.tags,
                  ...new Set(
                    (loreMapping.cardTags ?? [])
                      .map((id) => loreMapping.tags[id] ?? id)
                      .filter((tag) => !doc.tags.includes(tag))
                  )
                ],
                ...(doc.character_book ? { character_book: mapLorebookFilters(doc.character_book, loreMapping) } : {})
              }
        const docJson = JSON.stringify(mapped)
        if (docJson !== parsed.library.docJson)
          parsed = new ParsedFile({
            ...parsed,
            library: { ...parsed.library, docJson, docHash: docHash(mapped), searchText: searchText(mapped) },
            sha256: sha256(new TextEncoder().encode(JSON.stringify([parsed.sha256, mapped])))
          })
      }
      // A book whose entries went where the folder's default author's note is changes with it.
      if (authorNoteLore && parsed.report.issues.some((issue) => issue.code === "lorebook.author_note_entries"))
        parsed = new ParsedFile({
          ...parsed,
          sha256: sha256(new TextEncoder().encode(JSON.stringify([parsed.sha256, authorNoteLore])))
        })
      if (expect === "preset" && parsed.library?.kind === "preset" && textSwitches) {
        // Global in ST, prompt-local here. Both content and reimport hashes must
        // include the copied settings, including when only settings.json changed.
        const { reply_prefix, ...topSwitches } = textSwitches
        const base = JSON.parse(parsed.library.docJson) as Record<string, unknown>
        const prefill = base.prefill as
          { assistant?: string; include_in_reply?: boolean; hide_in_chat?: boolean } | undefined
        const withPrefill =
          reply_prefix && prefill && !prefill.assistant
            ? {
                prefill: {
                  ...prefill,
                  assistant: reply_prefix.assistant,
                  include_in_reply: true,
                  ...(reply_prefix.hide_in_chat ? { hide_in_chat: true } : {})
                }
              }
            : {}
        const doc = { ...base, ...topSwitches, ...withPrefill }
        parsed = new ParsedFile({
          ...parsed,
          library: {
            ...parsed.library,
            docJson: JSON.stringify(doc),
            docHash: docHash(doc),
            searchText: searchText(doc)
          },
          sha256: sha256(new TextEncoder().encode(JSON.stringify([parsed.sha256, textSwitches])))
        })
      }
      if (parsed.library !== null && parsed.library.kind !== expect) {
        return new StLibraryFile({
          parsed: {
            ...parsed,
            library: null,
            media: [],
            report: failed(parsed.report.format, "st.wrong_kind", `This is a ${parsed.library.kind}, not a ${expect}.`)
          },
          card: null
        })
      }
      if (parsed.library?.kind !== "card") return new StLibraryFile({ parsed, card: null })
      const card = Schema.decodeUnknownSync(CardDoc)(JSON.parse(parsed.library.docJson))
      const world = card.extensions.world
      return new StLibraryFile({
        parsed,
        card: {
          name: card.name,
          ...(typeof card.creation_date === "number" &&
          card.creation_date > 0 &&
          sourceTime(card.creation_date * 1000) !== null
            ? { authoredAt: sourceTime(card.creation_date * 1000)! }
            : {}),
          greetings: [card.first_mes, ...card.alternate_greetings, ...card.group_only_greetings]
            .filter((greeting) => greeting.trim() !== "")
            .map((greeting) => greeting.slice(0, stChatLimits.maxGreetingChars)),
          world: typeof world === "string" && world !== "" ? world : null,
          book: card.character_book !== undefined
        }
      })
    }
  )

/**
 * Where ST put a persona's description (`persona_description_positions`) when not at the
 * prompt's persona description: an ordinary note on the persona's card at that place, which
 * then holds the only copy of the text (DESIGN §4.1, owner 2026-10-28). At the top or bottom of
 * the author's note it's `authorNote`, the concrete place of the folder's default author's
 * note (owner, 2026-11-01). Null for the prompt's persona description, where the card's
 * description goes.
 */
const personaNote = (persona: StPersona, authorNote: Placement): Omit<NoteDoc, "owner"> | null => {
  const placement: NoteDoc["placement"] | null =
    persona.position === 2 || persona.position === 3
      ? authorNote
      : persona.position === 4
        ? { mode: "depth", depth: noteDepth(persona.depth), role: stRole(persona.role) }
        : persona.position === 9
          ? { mode: "none" }
          : null
  return (
    placement && {
      schema_version: NOTE_SCHEMA_VERSION,
      title: "Persona description",
      content: persona.description,
      placement,
      exportable: true,
      // ST sends it in every chat with the persona (DESIGN §4.1).
      on_by_default: true
    }
  )
}

export const buildPersona = (
  bytes: Uint8Array,
  fileName: string,
  persona: StPersona | null,
  // ST's default author's note place: in the chat at depth 4 as the system.
  authorNote: Placement = { mode: "depth", depth: 4, role: "system" }
) => {
  const named: StPersona = persona ?? {
    avatar: fileName,
    name: fileName.replace(/\.[^.]*$/, ""),
    description: "",
    position: 0,
    depth: 2,
    role: 0
  }
  const note = personaNote(named, authorNote)
  // One copy of the text: the note's, when ST placed it anywhere but the persona description.
  const doc = note ? { ...personaCard(named), description: "" } : personaCard(named)
  const imported: Imported = {
    report: new ImportReport({ format: "st-persona", issues: [] }),
    library: {
      kind: "card",
      label: named.name.trim() === "" ? "Unnamed persona" : named.name,
      doc,
      schemaVersion: doc.schema_version,
      note
    },
    files: [{ role: "avatar", uri: "ccdefault:", bytes }]
  }
  // The persona's settings count as its file too, so a re-import notices a changed description.
  const source = Buffer.concat([bytes, Buffer.from(JSON.stringify(persona))])
  return Effect.succeed(parsedFile(imported, sha256(source)))
}

/** The ST import's parsing steps, by the id their registry entries carry. */
export interface StParsers {
  /** One part of a chat file: its messages, mapped to the batches the writer stores. */
  readonly "chat-part": typeof parseChatPart
  readonly settings: typeof parseSettings
  readonly group: typeof parseGroup
  readonly "library-file": typeof parseLibraryFile
  readonly persona: typeof buildPersona
}

/** Implementations supplied by the built-in worker module. Plugins may import these to wrap them. */
export const builtinParsers: StParsers = {
  "chat-part": parseChatPart,
  settings: parseSettings,
  group: parseGroup,
  "library-file": parseLibraryFile,
  persona: buildPersona
}

/** A disabled parser reads nothing: the file is reported, not imported. */
export const disabled = (id: string) => failed(`st-${id}`, "st.parser_disabled", `The ${id} parser is disabled.`)
