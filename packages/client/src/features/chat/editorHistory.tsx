import { usePlaceParam } from "../../usePlaceParam.ts"
import { editorKey } from "./messageDraft.ts"
import { type ComponentType, useCallback, useEffect, useState, useSyncExternalStore } from "react"
import { EditHistory, type Loaded } from "../../ui/EditHistory.tsx"
import { chromeButton } from "../../ui/FieldFrame.tsx"
import { makeRegistry } from "../../registry.ts"
import type { ChatSession } from "./session.ts"
import type { MessageImages, PathEntry, Version } from "@dreamspan/shared/chat.ts"
import type { DraftState } from "@dreamspan/shared/drafts.ts"
import type { VersionAmendment } from "@dreamspan/shared/chatApi.ts"
import type { CodeEditorProps } from "../../ui/CodeEditor.tsx"
import { MessageTextEditor } from "../../ui/MessageTextEditor.tsx"
import { RevisionComparison, RevisionDiff } from "../../ui/RevisionDiff.tsx"
import { defineSlot } from "../../slots.tsx"
import { Button } from "../../ui/Button.tsx"
import { Dialog } from "../../ui/Dialog.tsx"
import { Menu, MenuItem } from "../../ui/Menu.tsx"
import { IconButton, iconButtonClass, Tooltip } from "../../ui/Tooltip.tsx"
import { HistoryIcon } from "./icons.tsx"
import type { MessageDraft } from "./messageDraft.ts"
import type { SummaryDraft } from "./summaryDraft.ts"
import { messageActions, viewOf, type MessageActionProps } from "./messageActions.tsx"

export const messageEditorTools = defineSlot<{
  draft: MessageDraft
  base: string
  /** The images the version saved starts from: the edited source's, or the shown version's for one the user writes. */
  images: MessageImages
  session: ChatSession
  entry: PathEntry
  /** The version an edit edits, once read; absent for a version the user writes. */
  source?: Version | undefined
}>("message.editor.tools")
/**
 * What a summary edit offers beside its text (the comparison with the text in use): under its box
 * (`layout` absent), or in a row of buttons where the edit sits in place of the text (`"row"`,
 * SummaryEditor.tsx), with the row's sized buttons and nothing under the text.
 */
export const summaryEditorTools = defineSlot<{ draft: SummaryDraft; base: string; layout?: "row" | undefined }>(
  "summary.editor.tools"
)
/**
 * A summary edit's controls in its box's strip, beside the text actions (`CodeEditor` `tools`), or
 * in the header row of an edit in place of the text (`size: "row"`), as tall as that row's buttons.
 */
export const summaryEditorStrip = defineSlot<{ draft: SummaryDraft; size?: "row" | undefined }>("summary.editor.strip")

/**
 * More ways to save an edit of a message, beside its Save (spec/PLUGINS.md §8): threads' "Save in
 * both" for a message sent to several (spec/THREADS.md §6.3). While one is offered, Save reads as
 * its `here` label ("Save here"). `save` saves as Save does, then runs `after` with the text saved.
 */
export interface MessageSaveOption {
  readonly id: string
  readonly order: number
  readonly offers: (entry: PathEntry) => { readonly here: string } | null
  readonly component: ComponentType<{
    readonly entry: PathEntry
    readonly session: ChatSession
    readonly disabled: boolean
    readonly save: (after: (text: string) => Promise<void>) => void
  }>
}
export const messageSaveOptions = makeRegistry<MessageSaveOption>()

/** The save options offered for an edit of `entry`, in order. */
export const useMessageSaveOptions = (entry: PathEntry) => {
  const { entries } = useSyncExternalStore(
    messageSaveOptions.subscribe,
    messageSaveOptions.snapshot,
    messageSaveOptions.snapshot
  )
  return [...entries]
    .sort((a, b) => a.order - b.order)
    .flatMap((option) => {
      const offered = option.offers(entry)
      return offered === null ? [] : [{ option, here: offered.here }]
    })
}

export const messageTextEditor = defineSlot<CodeEditorProps>("message.text-editor")
export const summaryTextEditor = defineSlot<CodeEditorProps>("summary.text-editor")

const EARLIER_DRAFTS =
  "Every earlier state of this text as you typed it, from before its saves too, to restore one. Restoring makes it the newest state."
/** How many states a page of the history lists. */
const HISTORY_PAGE = 100

function CurrentChanges({
  draft,
  base,
  layout
}: {
  draft: MessageDraft | SummaryDraft
  base: string
  layout?: "row" | undefined
}) {
  const text = useSyncExternalStore(draft.subscribe, () => draft.snapshot().text)
  const [open, setOpen] = useState(false)
  if (layout !== "row") return <RevisionComparison label="Compare with saved text" before={base} after={text} />
  // In a row of buttons: one that opens the comparison, as a message edit's history menu does.
  const same = text === base
  return (
    <>
      <IconButton
        icon="compare"
        label="Compare with saved text"
        hint={
          same
            ? "Nothing to compare yet: the text matches the one in use."
            : "Compare with saved text: this edit beside the text in use, its changes marked."
        }
        disabled={same}
        focusableWhenDisabled
        onClick={() => setOpen(true)}
      />
      <Dialog
        open={open && !same}
        onOpenChange={setOpen}
        wide
        title="Compare with saved text"
        description="The text in use, and this edit as it is now."
      >
        {open && !same && <RevisionDiff before={base} after={text} beforeLabel="Saved" afterLabel="This edit" />}
      </Dialog>
    </>
  )
}

/** What a call gave, as `ui/EditHistory` takes it. */
const loaded = <A,>(
  result:
    { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: { readonly message: string } }
): Loaded<A> => (result.ok ? result : { ok: false, error: { message: result.error.message } })

/**
 * A summary edit's history in its box's strip, as a note field has it (`ui/EditHistory`): every
 * state the draft had, from any device and past its saves; picking one puts it in the box.
 */
function SummaryEditHistory({ draft, size }: { draft: SummaryDraft; size?: "row" | undefined }) {
  const load = useCallback(async (before?: number) => loaded(await draft.history(before, 50)), [draft])
  const read = useCallback(async (seq: number) => loaded(await draft.stateText(seq)), [draft])
  const restore = useCallback(
    async (seq: number): Promise<Loaded<unknown>> =>
      (await draft.restoreState(seq))
        ? { ok: true, value: null }
        : {
            ok: false,
            error: {
              message:
                draft.snapshot().error?.message ?? "Couldn't put this text in the box: it changed meanwhile. Try again."
            }
          },
    [draft]
  )
  return (
    <EditHistory
      label="Summary text"
      load={load}
      read={read}
      restore={restore}
      className={size === "row" ? "" : chromeButton}
    />
  )
}

/** The draft's earlier states, read as it opens (it's mounted only while open); any can be restored. */
function DraftHistoryDialog({ draft, onClose }: { draft: MessageDraft; onClose: () => void }) {
  const [states, setStates] = useState<ReadonlyArray<DraftState> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // The history outlives saves (owner, 2026-11-02), so it comes in pages.
  const [more, setMore] = useState(false)
  useEffect(() => {
    let live = true
    void draft.history(undefined, HISTORY_PAGE).then((result) => {
      if (!live) return
      if (result.ok) {
        setStates(result.value)
        setMore(result.value.length >= HISTORY_PAGE)
      } else setError(result.error.message)
    })
    return () => {
      live = false
    }
  }, [draft])
  const earlier = async () => {
    if (!states?.length) return
    setBusy(true)
    const result = await draft.history(states.at(-1)!.seq, HISTORY_PAGE)
    setBusy(false)
    if (!result.ok) return setError(result.error.message)
    setStates([...states, ...result.value])
    setMore(result.value.length >= HISTORY_PAGE)
  }
  return (
    <Dialog
      open
      onOpenChange={(next) => !next && onClose()}
      title="Earlier draft text"
      description="Restore any earlier text and images you typed for this message. Restoring keeps the current text in this list."
    >
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {states === null ? (
        <p>{error ? "History unavailable." : "Loading…"}</p>
      ) : states.length < 2 ? (
        <p>No earlier text yet.</p>
      ) : (
        <ol className="flex flex-col gap-3 overflow-auto">
          {states.slice(1).map((state) => (
            <li key={state.seq} className="rounded-md border border-border p-3">
              <p className="text-sm text-muted">
                {new Date(state.at).toLocaleString()} · {state.length} characters
              </p>
              <p className="whitespace-pre-wrap break-words text-sm">
                {state.kind === "initial" ? "Initial text" : `Changed “${state.removed}” to “${state.inserted}”`}
              </p>
              <Button
                disabled={busy}
                hint="Loads this text into the message editor."
                onClick={async () => {
                  setBusy(true)
                  const restored = await draft.restoreState(state.seq)
                  setBusy(false)
                  if (restored) onClose()
                  else
                    setError(
                      "Couldn't restore this text. Keep any pending text on the server and reopen History to try again."
                    )
                }}
              >
                Restore draft text
              </Button>
            </li>
          ))}
        </ol>
      )}
      {more && (
        <Button pending={busy} hint="Lists the states before these." onClick={() => void earlier()}>
          Earlier states
        </Button>
      )}
    </Dialog>
  )
}

/**
 * A message editor's history, out of the way in one small menu beside Save: the draft's
 * earlier text, and the text as it is against the saved text, once it differs.
 */
function EditHistoryMenu({ draft, base }: { draft: MessageDraft; base: string }) {
  const [place, setPlace] = usePlaceParam(`editHistory:${editorKey(draft.target)}`, "", ["", "drafts", "changes"])
  const open = place || null
  const setOpen = (next: "drafts" | "changes" | null) => setPlace(next ?? "")
  const text = useSyncExternalStore(draft.subscribe, () => draft.snapshot().text)
  return (
    <>
      <Menu
        side="top"
        label="History of this edit"
        trigger={
          <Tooltip label="Shows earlier text of this message, or compares it with the saved text.">
            <button type="button" aria-label="History of this edit" className={iconButtonClass()}>
              <HistoryIcon />
            </button>
          </Tooltip>
        }
      >
        <MenuItem description={EARLIER_DRAFTS} onClick={() => setOpen("drafts")}>
          Earlier draft text…
        </MenuItem>
        <MenuItem
          disabled={text === base}
          description={
            text === base
              ? "Nothing to compare yet: the edit matches the saved text."
              : "This edit beside the saved text, its changes marked."
          }
          onClick={() => setOpen("changes")}
        >
          Compare with saved text…
        </MenuItem>
      </Menu>
      {open === "drafts" && <DraftHistoryDialog draft={draft} onClose={() => setOpen(null)} />}
      <Dialog
        open={open === "changes"}
        onOpenChange={(next) => setOpen(next ? "changes" : null)}
        wide
        title="Compare with saved text"
        description="The saved text, and this edit as it is now."
      >
        {open === "changes" && <RevisionDiff before={base} after={text} beforeLabel="Saved" afterLabel="This edit" />}
      </Dialog>
    </>
  )
}

function Amendments({ session, entry, closeDialog, report }: MessageActionProps) {
  const [states, setStates] = useState<ReadonlyArray<VersionAmendment> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [base] = useState(() => ({ version: entry.version, forkId: session.snapshot().forkId }))
  useEffect(() => {
    let live = true
    void session
      .call((client) => client("VersionAmendments", { versionId: base.version.id }))
      .then((result) => {
        if (!live) return
        if (result.ok) setStates(result.value)
        else setError(result.error.message)
      })
    return () => {
      live = false
    }
  }, [session, base])
  return (
    <Dialog
      open
      wide
      onOpenChange={(open) => !open && closeDialog()}
      title="Saved amendment history"
      description="Choose earlier saved text and images for this message."
    >
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {states === null ? (
        <p>{error ? "History unavailable." : "Loading…"}</p>
      ) : states.length === 0 ? (
        <p>No saved amendments yet.</p>
      ) : (
        <ol className="flex flex-col gap-3 overflow-auto">
          {states.map((state) => (
            <li key={state.id} className="rounded-md border border-border p-3">
              <p className="text-sm text-muted">
                {new Date(state.at).toLocaleString()}
                {state.images !== undefined && ` · ${state.images.length} image${state.images.length === 1 ? "" : "s"}`}
              </p>
              <RevisionComparison label="Compare with saved text" before={state.content} after={base.version.content} />
              <Button
                hint="Restores this saved message text."
                disabled={busy}
                onClick={async () => {
                  const forkId = base.forkId
                  if (forkId === null) return
                  setBusy(true)
                  const result = await session.call((client) =>
                    client("RestoreVersionAmendment", {
                      versionId: base.version.id,
                      amendmentId: state.id,
                      forkId,
                      expectedRowVersion: base.version.rowVersion
                    })
                  )
                  setBusy(false)
                  report(result)
                  if (result.ok) closeDialog()
                  else setError(result.error.message)
                }}
              >
                Restore saved text
              </Button>
            </li>
          ))}
        </ol>
      )}
    </Dialog>
  )
}

export const registerEditorHistory = () => [
  messageTextEditor.register({ id: "message.code-editor", order: 10, component: MessageTextEditor }),
  // Styled as the chat shows the summary (its quotes, emphasis), as a message's edit is (owner, 2026-11-30).
  summaryTextEditor.register({ id: "summary.code-editor", order: 10, component: MessageTextEditor }),
  summaryEditorTools.register({ id: "summary.current-changes", order: 20, component: CurrentChanges }),
  messageEditorTools.register({ id: "message.edit-history", order: 10, component: EditHistoryMenu }),
  summaryEditorStrip.register({ id: "summary.draft-history", order: 10, component: SummaryEditHistory }),
  messageActions.register({
    id: "message.amendments",
    order: 15,
    group: "change",
    available: ({ entry }) => entry.version.writer === "human",
    disabled: ({ generating }) =>
      generating ? "Wait for this message to finish before reading its amendments." : null,
    describe: viewOf(({ openDialog }) => ({
      label: "Saved amendment history",
      icon: "history",
      hint: "The texts this message had before each saved edit changed it in place.",
      onSelect: () => openDialog("message.amendments")
    })),
    dialog: Amendments,
    dialogInUrl: true
  })
]
