// A summary's edit (ARCHITECTURE §16, "Summary UI"), the one component both places that edit a
// summary render: the Summaries tab's row (`box`) and the summary in the chat's Summaries view
// (`inPlace`, owner, 2026-11-30: "editable in place, not only from the sidebar"). Either way it's
// the same server draft (summaryDraft.ts, one `SummaryDraft` per summary and branch on the page,
// so both places typing at once show one text), the same browser copy, Save as a new revision,
// Revert, the draft's edit history and the comparison with the text in use. Only where its parts
// sit differs:
//
// - `box`: a text box with its edit history in the strip inside its border, how the draft stands
//   under it and the comparison a disclosure under that; Save and Revert in the host's header.
// - `inPlace`: as a message's edit (InPlaceEdit.tsx), the box takes the rendered text's place, as
//   tall as the text was when it opened and with its metrics (`bare`, `.message-edit-text`), so
//   nothing moves as it opens or closes; the edit history, the comparison and Save and Revert all
//   go in the host's header row. Under the text only what needs saying: a draft the server hasn't
//   got, an older base, text put back.
import type { LcmSummary } from "@dreamspan/shared/lcm.ts"
import { type KeyboardEvent, Suspense, useEffect, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import type { AppError } from "../../errors.ts"
import { useSession } from "../../session.ts"
import { SlotOutlet } from "../../slots.tsx"
import { Button } from "../../ui/Button.tsx"
import type { EditCaret } from "../../ui/editCaret.ts"
import { popupOpen } from "../../ui/openPopups.ts"
import { SaveControls } from "../../ui/SaveControls.tsx"
import { summaryTabHref } from "../editor/fieldTab.ts"
import { useFieldTabLink } from "../editor/openFieldTab.ts"
import { summaryEditorStrip, summaryEditorTools, summaryTextEditor } from "./editorHistory.tsx"
import type { ChatSession } from "./session.ts"
import { draftTarget, type SummaryDraftSubject, useSharedSummaryDraft } from "./summaryDraft.ts"
import { SummaryDraftStatus, summaryTabLabel, summaryTextLabel, useSummaryBase } from "./summaryEdit.tsx"

export function Problem({ error }: { error: AppError | null }) {
  return error ? (
    <p role="alert" className="text-sm text-danger">
      {error.message}
    </p>
  ) : null
}

/** What an edit needs of its summary: its draft's subject, its range, and whether its messages changed. */
export type EditedSummary = SummaryDraftSubject & Pick<LcmSummary, "from" | "to" | "fresh">

/**
 * The text of a summary being edited, saved as a draft while typing and as a revision on Save.
 * Save and Revert are the editors' revision cluster (`ui/SaveControls`), put in the host's header
 * (`controls`) as a note has them in its own, so what opens below never moves them.
 */
export function SummaryEditor({
  session,
  summary,
  controls,
  onDone,
  layout = "box",
  height = null,
  focus = true,
  onShown,
  caret
}: {
  /**
   * In place: the box takes the focus as it opens. Only when the reader opened it just now: a
   * row the list mounts again (a switch to Messages and back, scrolling, a reload) keeps its
   * edit open without taking the focus, which would scroll the list to it (owner, 2026-11-30).
   */
  focus?: boolean
  session: ChatSession
  summary: EditedSummary
  /** Where Save and Revert go (and, in place, the edit's history and comparison): the host's header. */
  controls: HTMLElement | null
  onDone: () => void
  layout?: "box" | "inPlace"
  /** In place: the rendered text's height as the edit opened, which the box holds until the text changes. */
  height?: number | null
  /** In place: the box has drawn its text, before the frame is painted, so the rendered text can go. */
  onShown?: () => void
  /**
   * In place: where the caret opens (an offset in the text) and the screen y its line had, which
   * the editor keeps it at: focusing it never scrolls the chat (owner, 2026-11-30). A double-click's
   * spot, or Edit's end of the text where it was drawn.
   */
  caret?: EditCaret | undefined
}) {
  const userId = useSession().user.id
  // The same draft as the summary's own tab and its other place, when those are open.
  const store = useSharedSummaryDraft(session, userId, summary)
  const view = useSyncExternalStore(store.subscribe, store.snapshot)
  useEffect(() => store.update(summary), [store, summary])
  const { base, problem: comparisonError, retry } = useSummaryBase(session, store)
  const label = summaryTextLabel(summary)
  const tab = useFieldTabLink(
    summaryTabHref({
      chatId: session.id,
      ...draftTarget(session),
      summaryId: summary.id,
      label: summaryTabLabel(summary)
    })
  )
  const [pending, setPending] = useState(false)
  const blocked = view.text.trim() === "" ? "A summary can't be empty: type its text to save it." : null
  const save = async () => {
    setPending(true)
    const outcome = await store.commit()
    setPending(false)
    // Text typed while the revision was being saved keeps the edit open.
    const done = outcome.ok && outcome.value.done
    if (done) onDone()
    return done
  }
  // Ends the edit unsaved: the text goes back to the saved revision, what was typed one step
  // back in the edit's history. Text typed meanwhile keeps the edit open.
  const revert = async () => {
    const outcome = await store.discard()
    if (outcome.ok) onDone()
  }
  const inPlace = layout === "inPlace"
  // Where it opened: the editor takes the caret once, as it mounts.
  const [initialCaret] = useState(caret)
  // In place, typing hasn't changed the text yet: the box is exactly the text's height.
  const [opened, setOpened] = useState<string | null>(view.loading ? null : view.text)
  if (opened === null && !view.loading) setOpened(view.text)
  const [typed, setTyped] = useState(false)
  if (!typed && opened !== null && view.text !== opened) setTyped(true)
  const held = inPlace && height !== null && !typed
  // In place, the box comes once its text is read: until then the rendered text stays.
  const ready = !view.loading && base !== null
  // Or with why it can't come: the text gives way to that, and its Retry.
  const stuck = !ready && (comparisonError !== null || (view.loading && view.error !== null))
  useEffect(() => {
    if (inPlace && stuck) onShown?.()
  }, [inPlace, stuck, onShown])
  const cluster = (
    <SaveControls
      place={`summary:${summary.id}`}
      changed={view.changed}
      pending={pending}
      blocked={blocked}
      message={false}
      explain={{
        save: `Uses this text for the summary from now on, as a new revision${inPlace ? " (Ctrl+Enter)" : ""}.${
          inPlace && !summary.fresh ? " Once saved, it stays as you write it, though its messages changed." : ""
        }`,
        revert: "Goes back to the text in use and closes the editor. What you typed stays in the text's edit history.",
        clean: "No changes to the text in use."
      }}
      onSave={save}
      onRevert={revert}
    />
  )
  // In place: Ctrl+Enter saves (before the editor's own Mod+Enter), Escape closes, keeping the draft.
  const keys = inPlace
    ? {
        onKeyDownCapture: (event: KeyboardEvent) => {
          if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return
          event.preventDefault()
          event.stopPropagation()
          if (view.changed && !pending && blocked === null) void save()
        },
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key === "Escape" && !event.defaultPrevented && !popupOpen()) onDone()
        }
      }
    : {}
  return (
    <div className="flex flex-col gap-2" data-summary-editor={layout} {...keys}>
      {controls &&
        createPortal(
          inPlace ? (
            <>
              <SlotOutlet slot={summaryEditorStrip} props={{ draft: store, size: "row" }} />
              {base !== null && <SlotOutlet slot={summaryEditorTools} props={{ draft: store, base, layout: "row" }} />}
              {cluster}
            </>
          ) : (
            cluster
          ),
          controls
        )}
      {inPlace ? (
        <div
          data-summary-edit-text
          className="message-edit-text rounded-sm outline-1 outline-offset-2 outline-border focus-within:outline-2 focus-within:outline-focus"
          style={
            height === null
              ? undefined
              : { minHeight: height, ...(held ? { maxHeight: height, overflowY: "auto" as const } : {}) }
          }
        >
          {ready && (
            <Suspense fallback={null}>
              <SlotOutlet
                slot={summaryTextEditor}
                props={{
                  label,
                  value: view.text,
                  base,
                  bare: true,
                  autoFocus: focus,
                  ...(initialCaret
                    ? { caret: Math.min(initialCaret.offset, view.text.length), caretTop: initialCaret.top }
                    : {}),
                  suspend: true,
                  ...(onShown ? { onReady: onShown } : {}),
                  onChange: (value) => store.setText(value)
                }}
              />
            </Suspense>
          )}
        </div>
      ) : (
        <SlotOutlet
          slot={summaryTextEditor}
          props={{
            label,
            value: view.text,
            base: base ?? "",
            readOnly: view.loading || base === null,
            onChange: (value) => store.setText(value),
            expandTab: tab,
            messageField: "message",
            tools: <SlotOutlet slot={summaryEditorStrip} props={{ draft: store }} />
          }}
        />
      )}
      <SummaryDraftStatus view={view} fresh={summary.fresh} quiet={inPlace} />
      {!inPlace && base !== null && <SlotOutlet slot={summaryEditorTools} props={{ draft: store, base }} />}
      {base === null && comparisonError && (
        <>
          <Problem error={comparisonError} />
          <Button hint="Reads the saved text again, to compare the draft with it." onClick={retry}>
            Retry saved text
          </Button>
        </>
      )}
      <Problem error={view.error} />
    </div>
  )
}
