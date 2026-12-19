import { DuplicateWorkflowItem, WorkflowActions } from "./WorkflowActions.tsx"
import { ArchiveControl } from "../characters/CardArchive.tsx"
// The library's own item actions. Each is a separate registration, so a plugin can replace
// or disable one (`library.chat`, `.edit`, `.archive`, `.persona`, `.update`, `.export`, `.delete`).
import { Link } from "@tanstack/react-router"
import { useAction } from "../../actions.tsx"
import { buttonClass } from "../../ui/Button.tsx"
import { MenuCheckboxItem, MenuItem, MenuLinkItem } from "../../ui/Menu.tsx"
import { showToast } from "../../ui/Toast.tsx"
import { IconButton, Tooltip } from "../../ui/Tooltip.tsx"
import { useDeletedToast } from "../bin/deleted.ts"
import { ExportMenu } from "../cardExport/CardExport.tsx"
import { PERSONA_FOLDER_HINT, useSetPersona } from "../characters/personaFolder.tsx"
import { flushOpenEditors } from "../editor/openEditors.ts"
import { libraryItemActions, type LibraryItemProps } from "./itemActions.tsx"

const compact = "h-8! px-2.5!"

function ChatAction({ entry, description }: LibraryItemProps) {
  const link = (
    <Tooltip label={description ?? "Starts a chat with this card."}>
      <Link
        to="/cards/$entityId/chat"
        params={{ entityId: entry.entityId }}
        aria-label={`Start a chat with ${entry.label}`}
        className={`${buttonClass("primary")} ${compact}`}
      >
        Chat
      </Link>
    </Tooltip>
  )
  return link
}

function EditAction({ entry }: LibraryItemProps) {
  return (
    <Tooltip label="Opens this item’s editor.">
      <Link
        to="/library/$refId"
        params={{ refId: entry.id }}
        aria-label={`Edit ${entry.label}`}
        className={`${buttonClass("secondary")} ${compact}`}
      >
        Edit
      </Link>
    </Tooltip>
  )
}

/** The same action as the Persona switch in a card's header (`personaFolder.tsx`). */
function PersonaItem({ entry, persona, description }: LibraryItemProps) {
  const { set } = useSetPersona()
  return (
    <MenuCheckboxItem
      checked={persona}
      description={description}
      onCheckedChange={(next) => void set(entry.entityId, next)}
    >
      Persona
    </MenuCheckboxItem>
  )
}

function UpdateItem({ entry, description }: LibraryItemProps) {
  return (
    <MenuLinkItem
      icon="regenerate"
      description={description}
      render={<Link to="/import" search={{ into: entry.id }} />}
    >
      Update from file…
    </MenuLinkItem>
  )
}

/**
 * A preset's archive button, as in the preset pickers: archived, it leaves these lists for the
 * Archived view, nothing deleted; there, the same place takes it back out.
 */
function ArchiveAction({ entry }: LibraryItemProps) {
  const action = useAction()
  const archived = entry.archivedAt != null
  if (entry.kind === "card") return <ArchiveControl refId={entry.id} name={entry.label} archived={archived} />
  return (
    <IconButton
      label={`${archived ? "Unarchive" : "Archive"} ${entry.label}`}
      hint={archived ? "Click to unarchive: show in the lists again" : "Click to archive: hide from the lists"}
      icon={archived ? "unarchive" : "archive"}
      disabled={action.pending}
      onClick={() =>
        void action
          .run((client) => client("SetRefArchived", { refId: entry.id, archived: !archived }), ["library"])
          .then(
            (result) =>
              !result.ok &&
              showToast({
                title: archived ? `Couldn’t unarchive ${entry.label}` : `Couldn’t archive ${entry.label}`,
                description: result.error.message
              })
          )
      }
    />
  )
}

function ExportItems({ entry, exportFormats }: LibraryItemProps) {
  const formats = exportFormats.filter((format) => format.kind === entry.kind)
  return <ExportMenu refId={entry.id} label={entry.label} kind={entry.kind} formats={formats} />
}

function DeleteLorebookItem({ entry, description }: LibraryItemProps) {
  const action = useAction()
  const deleted = useDeletedToast()
  const remove = async () => {
    if (action.pending) return
    await flushOpenEditors().catch(() => undefined)
    const result = await action.run((client) => client("DeleteLorebook", { refId: entry.id }), ["library", "bin"])
    if (result.ok) deleted(result.value)
    else showToast({ title: `Couldn’t delete ${entry.label}`, description: result.error.message })
  }
  return (
    <MenuItem
      icon="trash"
      tone="danger"
      disabled={action.pending}
      description={description}
      onClick={() => void remove()}
    >
      Delete
    </MenuItem>
  )
}

export const registerItemActions = () => [
  libraryItemActions.register({
    id: "library.chat",
    order: 10,
    available: ({ entry }) => entry.kind === "card",
    direct: ChatAction,
    description: "Opens a new chat with them at their greeting. Nothing is saved until you send."
  }),
  libraryItemActions.register({
    id: "library.edit",
    order: 20,
    // Every kind's editor is its own page (`/library/$refId`).
    direct: EditAction
  }),
  libraryItemActions.register({
    id: "library.archive",
    order: 25,
    available: ({ entry }) => entry.kind === "workflow" || entry.kind === "preset" || entry.kind === "card",
    direct: ArchiveAction
  }),
  libraryItemActions.register({
    id: "library.persona",
    order: 30,
    available: ({ entry }) => entry.kind === "card",
    menu: PersonaItem,
    description: PERSONA_FOLDER_HINT
  }),
  libraryItemActions.register({
    id: "library.duplicate-workflow",
    order: 35,
    available: ({ entry }) => entry.kind === "workflow",
    menu: DuplicateWorkflowItem
  }),
  libraryItemActions.register({
    id: "library.delete-workflow",
    order: 60,
    available: ({ entry }) => entry.kind === "workflow",
    menu: ({ entry }) => <WorkflowActions entry={entry} menu />
  }),
  libraryItemActions.register({
    id: "library.update",
    order: 40,
    // Original presets and lorebooks merge a new version of their file (a variant takes its
    // original's through Merge); a card takes one wholesale
    // through "Import a new version…" (features/cardImport), until cards have a merge too.
    available: ({ entry }) => entry.kind !== "card" && entry.parentEntityId === null,
    menu: UpdateItem,
    description: "Imports a new version of its file, merged with your own edits."
  }),
  libraryItemActions.register({
    id: "library.export",
    order: 50,
    available: ({ entry, exportFormats }) => exportFormats.some((format) => format.kind === entry.kind),
    menu: ExportItems
  }),
  libraryItemActions.register({
    id: "library.delete",
    order: 60,
    available: ({ entry }) => entry.kind === "lorebook",
    menu: DeleteLorebookItem,
    description: "Moves this lorebook to the bin. Undo or restore it from the bin."
  })
]
