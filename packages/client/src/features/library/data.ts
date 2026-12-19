import type { EntityKind } from "@dreamspan/shared/library.ts"
import { libraryListAtom } from "./queries.ts"
// What the library screens read. An import makes the `library` key stale.
import { allOf } from "../../actions.tsx"
import { AppClient } from "../../rpc.ts"

const listAtom = libraryListAtom

/** The kinds the library screen lists, in order. */
export const LISTED = [
  { kind: "card", title: "Cards" },
  { kind: "lorebook", title: "Lorebooks" },
  { kind: "preset", title: "Presets" },
  { kind: "workflow", title: "Workflows" },
  { kind: "note", title: "Notes" }
] as const satisfies ReadonlyArray<{ kind: EntityKind; title: string }>

/** Cards as chats see them: which are in the persona folder. */
const castCardsAtom = AppClient.query("ListCards", undefined, { reactivityKeys: ["library"] })

export const libraryAtom = allOf({
  card: listAtom("card"),
  lorebook: listAtom("lorebook"),
  preset: listAtom("preset"),
  workflow: listAtom("workflow"),
  archivedWorkflows: listAtom("workflow", true),
  archivedPresets: libraryListAtom("preset", true),
  castCards: castCardsAtom,
  exportFormats: AppClient.query("ListExportFormats", undefined, { reactivityKeys: ["library"] })
})

export const libraryNotesAtom = listAtom("note")
