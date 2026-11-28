import { useSession } from "../../session.ts"
import { usePresetWorkspace } from "./PresetWorkspace.tsx"
import type { ComponentProps } from "react"
import { lorebookEditorSections } from "./cardSections.ts"
import { useCaller } from "./caller.ts"
import { addedTo } from "./StandaloneLorebook.tsx"
import type { ReactNode } from "react"
import { SlotOutlet } from "../../slots.tsx"
import { PanelVariantNavigation, panelEditorActions } from "./panelActions.tsx"
import { editorNotices } from "./editorSlots.ts"
import { SearchReplaceButton } from "../../ui/SearchReplace.tsx"
// One lorebook, edited in a narrow column (owner, 2026-11-01): the side panel's Lorebooks tab
// opens the book picked in its list here, below the list, and the card editor can show a
// card's own book the same way. It takes one book: a store and where the book is in its
// document (`[]` for a library lorebook, `["character_book"]` for a card's own). Its entries
// are the table's compact headers (LorebookTable `panel`), each opening to its text and keys,
// its settings a level further down. What's typed is used as it's typed; Save cuts a revision.
import type { LorebookDoc } from "@dreamspan/shared/docs/lorebook.ts"
import { type FieldPath, getAt } from "@dreamspan/shared/editing.ts"
import { useEffect, useRef, useState } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { InlineRename } from "../../ui/InlineRename.tsx"
import { showToast } from "../../ui/Toast.tsx"
import { IconButton, IconLink } from "../../ui/Tooltip.tsx"
import { useDeletedToast } from "../bin/deleted.ts"
import { RecoveredNotice, RestoredNotice } from "./controls.tsx"
import { RefVariants } from "./RefVariants.tsx"
import { BookSettings, RemovedBookNotice } from "./LorebookForm.tsx"
import { LorebookTable } from "./LorebookTable.tsx"
import { RefName } from "./RefDialogs.tsx"
import { SaveRevision } from "./SaveRevision.tsx"
import { SearchDialog } from "./SearchDialog.tsx"
import { type SearchMatch, SearchNavigation } from "./searchNavigation.ts"
import { lorebookScopes } from "./searchScopes.ts"
import { EditorStore, useEditorState, useLeaveGuard, useText, useValue } from "./store.ts"

/**
 * The book's name, renamed in place with the pencil. A library lorebook's is its library name,
 * and its document's `name` takes it too (exports carry it); a card's own book's is the
 * `character_book.name` field of the card.
 */
export function BookName({
  store,
  root,
  fallback,
  children
}: {
  store: EditorStore
  root: FieldPath
  fallback: string
  children?: ReactNode
}) {
  const typed = useText(store, [...root, "name"])?.trim()
  if (root.length === 0)
    return (
      <RefName store={store} onRenamed={(label) => store.setText(["name"], label)}>
        {children}
      </RefName>
    )
  const shown = typed || fallback
  return (
    <InlineRename
      place={`book-name:${store.refId}:${root.join("/")}`}
      value={typed ?? ""}
      label={shown}
      onRename={(next) => store.setText([...root, "name"], next)}
    >
      {children ?? <span className="min-w-0 [overflow-wrap:anywhere]">{shown}</span>}
    </InlineRename>
  )
}

export function LorebookPanelEditor(props: ComponentProps<typeof LorebookPanelBody>) {
  const [selected, setSelected] = useState<EditorStore | null>(null)
  const workspace = usePresetWorkspace()
  const call = useCaller()
  const userId = useSession().user.id
  const select = (ref: import("@dreamspan/shared/library.ts").RefId) =>
    setSelected(workspace?.store(ref) ?? new EditorStore(ref, userId, call))
  const store = selected ?? props.store
  return (
    <PanelVariantNavigation value={select}>
      <LorebookPanelBody
        {...props}
        key={store.refId}
        store={store}
        fallbackName={props.root.length === 0 ? (store.snapshot?.ref.label ?? props.fallbackName) : props.fallbackName}
        {...(selected && workspace
          ? { onOpenLarge: () => workspace.open(store.refId), largeHref: workspace.href(store.refId) }
          : {})}
      />
    </PanelVariantNavigation>
  )
}

function LorebookPanelBody({
  store,
  root,
  fallbackName,
  note,
  onClose,
  onOpenLarge,
  largeHref,
  saveControls = true
}: {
  store: EditorStore
  root: FieldPath
  /** Its own Save and Revert; off inside an editor that has them already (a card's Lorebook tab). */
  saveControls?: boolean
  /** The name shown when the book has none: "Aria's lorebook". */
  fallbackName: string
  /** One line on what an edit reaches: "Part of Aria's card: saving it saves the card." */
  note?: string
  onClose?: () => void
  /** The book in the large editor, in a tab beside the chat; `largeHref` is that tab's link. */
  onOpenLarge?: () => void
  largeHref?: string
}) {
  const call = useCaller()
  const deleteAction = useAction()
  const deleted = useDeletedToast()
  const state = useEditorState(store)
  const book = useValue<LorebookDoc | undefined>(store, root)
  const [searching, setSearching] = useState(false)
  const findButton = useRef<HTMLButtonElement>(null)
  const [match, setMatch] = useState<SearchMatch | null>(null)
  useEffect(() => {
    if (store.snapshot === null) void store.load()
  }, [store])
  useLeaveGuard(store)
  if (state.loadError) return <ErrorAlert error={state.loadError} />
  if (!state.snapshot) return <p role="status">Loading the lorebook…</p>
  const deleteBook = async () => {
    if (deleteAction.pending) return
    await store.flush()
    const result = await deleteAction.run(
      (client) => client("DeleteLorebook", { refId: store.refId }),
      ["library", "bin"]
    )
    if (result.ok) {
      deleted(result.value)
      onClose?.()
    } else {
      showToast({
        title: `Couldn’t delete ${state.snapshot?.ref.label ?? fallbackName}`,
        description: result.error.message
      })
    }
  }
  return (
    <SearchNavigation value={match}>
      <section
        aria-label={`Lorebook ${root.length === 0 ? state.snapshot.ref.label : fallbackName}`}
        className="flex min-w-0 flex-col gap-3"
      >
        <div data-editor-header className="flex items-start gap-1">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="font-medium">
              <BookName store={store} root={root} fallback={fallbackName} />
            </span>
            {note && <p className="text-xs text-muted">{note}</p>}
          </div>
          {onClose && (
            <IconButton label="Close the lorebook" hint="Closes this lorebook." icon="close" onClick={onClose} />
          )}
          {saveControls && <SaveRevision store={store} />}
          {onOpenLarge &&
            (largeHref ? (
              <IconLink
                label="Large editor"
                hint="Large editor: opens the lorebook beside the chat, its entries in a table with their columns."
                icon="expand"
                href={largeHref}
                onOpen={onOpenLarge}
              />
            ) : (
              <IconButton
                label="Large editor"
                hint="Large editor: opens the lorebook beside the chat, its entries in a table with their columns."
                icon="expand"
                onClick={onOpenLarge}
              />
            ))}
        </div>
        {state.saveError && (
          <ErrorAlert
            error={{ ...state.saveError, message: `A change couldn't be kept: ${state.saveError.message}` }}
          />
        )}
        {saveControls && (
          <>
            <RestoredNotice count={state.restored} />
            <RecoveredNotice store={store} />
          </>
        )}
        {root.length === 0 && (
          <>
            <RefVariants store={store} />
            <SlotOutlet slot={editorNotices} props={{ store }} />
            <p className="text-sm text-muted">{addedTo(state.snapshot.usedByChats)}</p>
            <SlotOutlet slot={lorebookEditorSections} only="lorebook.use" props={{ store, call }} />
          </>
        )}
        {book && (
          <div className="flex min-w-0 flex-wrap items-start gap-2">
            <div className="min-w-0 flex-1 basis-52">
              <BookSettings store={store} root={root} entries={book.entries.length} />
            </div>
            {root.length > 0 && (
              <Button
                variant="ghost"
                className="h-8! shrink-0 px-2! text-danger hover:text-danger"
                hint="Removes the embedded lorebook from this card once you save. Until then, Restore brings it back."
                onClick={() => void store.removeField(root)}
              >
                <Icon name="trash" />
                Remove lorebook
              </Button>
            )}
          </div>
        )}
        {book ? (
          <LorebookTable
            store={store}
            root={root}
            book={book}
            panel
            {...(root.length === 0 ? { onDeleteBook: () => void deleteBook() } : {})}
            tools={
              // gap-1: Add entry and five icon actions fit the panel's 1024 px width with its scrollbar.
              <div className="flex items-center gap-1">
                <SearchReplaceButton
                  ref={findButton}
                  className="@max-[30rem]:w-8 @max-[30rem]:px-0! @max-[30rem]:[&>span]:hidden"
                  open={searching}
                  controls="panel-lore-search"
                  onClick={() => setSearching(!searching)}
                />
                <SlotOutlet slot={panelEditorActions} props={{ store }} />
              </div>
            }
            toolPanel={
              searching && (
                <SearchDialog
                  store={store}
                  inline
                  idPrefix="panel-lore-search"
                  scopes={lorebookScopes(root)}
                  onReveal={setMatch}
                  onClose={() => {
                    setSearching(false)
                    findButton.current?.focus()
                  }}
                />
              )
            }
          />
        ) : root.length > 0 && getAt(store.head, root) !== undefined ? (
          <RemovedBookNotice store={store} root={root} />
        ) : (
          <p className="text-sm text-muted">This book has no entries.</p>
        )}
      </section>
    </SearchNavigation>
  )
}
