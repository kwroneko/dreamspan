// The selected layer in the timeline, with lazy, recursive expansion. ReadPath stays
// paged even for an imported summary spanning thousands of original messages.
import { positionOf } from "./position.ts"
import type { PathEntry, SlotId } from "@dreamspan/shared/chat.ts"
import type { LcmSummary, Summary } from "@dreamspan/shared/lcm.ts"
import {
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore
} from "react"
import { SlotOutlet } from "../../slots.tsx"
import { Button } from "../../ui/Button.tsx"
import { contextOffset } from "../../ui/caretContext.ts"
import { caretSpotAt, type CaretSpot, type EditCaret } from "../../ui/editCaret.ts"
import { Icon } from "../../ui/Icon.tsx"
import { Markdown } from "../../ui/Markdown.tsx"
import { IconButton, Tooltip } from "../../ui/Tooltip.tsx"
import { canEditFrom, locateSpot, SAME_SPOT_PX, selectingText, TRIPLE_CLICK_MS } from "./editGesture.ts"
import { rangeText, tokensText } from "./lcm.ts"
import { summaryPreviews } from "./presentation.tsx"
import type { ChatSession } from "./session.ts"
import { Problem, SummaryEditor } from "./SummaryEditor.tsx"
import type { AppError } from "../../errors.ts"
import { LevelBadge, SummaryBadges } from "./summaryParts.tsx"
import { revealSummary } from "./summaryReveal.ts"
import { summaryScope } from "./summaryScope.ts"
import { SummarySwipes } from "./SummarySwipes.tsx"

type Row = Pick<
  LcmSummary,
  | "id"
  | "level"
  | "from"
  | "to"
  | "content"
  | "fresh"
  | "firstSlotId"
  | "lastSlotId"
  | "revisionId"
  | "origin"
  | "status"
  | "tokens"
  | "rowVersion"
  | "slotCount"
> &
  Partial<Pick<LcmSummary, "swipeNumber" | "swipeCount" | "writing">> & {
    /** What it condenses, a level down (ids, or as its parent pinned them): counted for its toggle. */
    readonly children: ReadonlyArray<unknown>
  }
/** A summary a level down, as its parent condensed it: `pinned` when that's an earlier text than the one in use. */
interface Child {
  readonly summary: Summary
  readonly pinned: boolean
}

interface Expansion {
  readonly target: PathEntry | null
  readonly open: boolean
}
/** Which summaries the viewer opened, and at which link, per chat session. */
const remembered = new WeakMap<ChatSession, Map<string, Expansion>>()
const expansions = (session: ChatSession) => {
  let map = remembered.get(session)
  if (!map) remembered.set(session, (map = new Map()))
  return map
}

/**
 * Whose edits are open, per chat session, so a row the list drops and mounts again comes back
 * editing. Not in the URL: a new history entry made the chat place its list again, moving the
 * summary under the reader (owner, 2026-11-30); a message's edit isn't in it either.
 */
const openEdits = new WeakMap<ChatSession, Set<string>>()
const editsOf = (session: ChatSession) => {
  let set = openEdits.get(session)
  if (!set) openEdits.set(session, (set = new Set()))
  return set
}

/**
 * Keeps `element` at the screen y it has now for a moment, while the list measures the rows
 * around it again (an edit opening or closing, a summary's sources unfolding below it): what the
 * reader clicked stays under the pointer. The reader scrolling or pressing takes over at once.
 */
function holdInPlace(element: HTMLElement | null) {
  let list = element?.parentElement ?? null
  while (list && !/(auto|scroll)/.test(getComputedStyle(list).overflowY)) list = list.parentElement
  if (!element || !list) return
  const scroller = list
  const top = element.getBoundingClientRect().top
  const until = performance.now() + 800
  let held = true
  const inputs = ["wheel", "touchmove", "pointerdown"] as const
  const release = () => {
    held = false
    for (const event of inputs) scroller.removeEventListener(event, release)
  }
  for (const event of inputs) scroller.addEventListener(event, release, { passive: true })
  const hold = () => {
    if (!held || !element.isConnected) return release()
    const drift = element.getBoundingClientRect().top - top
    if (Math.abs(drift) > 0.5) scroller.scrollTop += drift
    if (performance.now() < until) requestAnimationFrame(hold)
    else release()
  }
  requestAnimationFrame(hold)
}

/**
 * Where Edit (the pencil) puts the caret: somewhere on screen, as a double-click does, so the
 * editor taking focus scrolls nothing (owner, 2026-11-30: a long summary's end, far below the
 * window, scrolled the chat to it). The end of the text when its last line shows, else the
 * start of the first line that shows; with its line's y now.
 */
function caretOnScreen(text: HTMLElement | null, source: string): EditCaret | undefined {
  if (!text) return undefined
  let list = text.parentElement
  while (list && !/(auto|scroll)/.test(getComputedStyle(list).overflowY)) list = list.parentElement
  const view = list?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight }
  const range = document.createRange()
  range.selectNodeContents(text)
  const lines = [...range.getClientRects()].filter((rect) => rect.height > 0)
  const last = lines.at(-1)
  if (last && last.top >= view.top && last.bottom <= view.bottom) return { offset: source.length, top: last.top }
  const first = lines.find((rect) => rect.top >= view.top + 8)
  if (!first) return undefined
  return caretIn(text, caretSpotAt(first.left + 1, first.top + first.height / 2), source) ?? undefined
}

/** Where a double-click in the rendered text puts the caret: the message's locators, else the words around it. */
function caretIn(text: HTMLElement, spot: CaretSpot | null, source: string): EditCaret | undefined {
  if (!spot || !text.contains(spot.point.node)) return undefined
  const located = locateSpot(spot, source)
  if (located) return located
  const before = document.createRange()
  before.selectNodeContents(text)
  const after = before.cloneRange()
  before.setEnd(spot.point.node, spot.point.offset)
  after.setStart(spot.point.node, spot.point.offset)
  return { offset: contextOffset(source, before.toString(), after.toString()), top: spot.top }
}

interface TimelineSummaryProps {
  session: ChatSession
  summary: Row
  target?: PathEntry | null
  renderMessage: (entry: PathEntry) => ReactNode
  /** Opens this summary in the Summaries tab. */
  onOpen?: (summaryId: string) => void
  /** False for a part shown as its parent condensed it, an earlier text than the one in use: editing would edit another text. */
  editable?: boolean
}

export function TimelineSummary(props: TimelineSummaryProps) {
  const scope = useSyncExternalStore(props.session.subscribe, () => summaryScope(props.session, props.summary.id))
  return <SummaryRow key={scope} {...props} scope={scope} />
}

function SummaryRow({
  scope,
  session,
  summary,
  renderMessage,
  target: linked = null,
  onOpen,
  editable = true
}: TimelineSummaryProps & { scope: string }) {
  // Each summary starts folded and opens only when the reader opens it (owner, 2026-11-30):
  // a link to, or the reading position at, a message it holds never opens it. The link only
  // picks the window of messages shown when the reader does, and stays the one shown when the
  // window moves on (a later page read around the anchor, a refresh). The choice outlives this
  // row's mount: the list drops rows scrolled far off and mounts them again, and a summary
  // opened or folded by hand comes back that way.
  const [expansion, setLocal] = useState<Expansion>(() => {
    const was = expansions(session).get(scope)
    return { target: linked ?? was?.target ?? null, open: was?.open ?? false }
  })
  const setExpansion = (next: Expansion) => {
    expansions(session).set(scope, next)
    setLocal(next)
  }
  if (linked !== null && linked.slotId !== expansion.target?.slotId) setExpansion({ ...expansion, target: linked })
  const target = expansion.target
  const targetId = target?.slotId ?? null
  const open = expansion.open
  const pathRevision = useSyncExternalStore(session.subscribe, () => session.snapshot().pathRevision)
  // Keep every page already expanded when an edit, swipe, hide or reconnect invalidates it.
  const loaded = useRef<{ first: number; last: SlotId; targetId: SlotId | null } | null>(null)
  // Advances whenever a read starts or replaces the rows: a page response from before
  // (another link's window, or rows since refreshed) mustn't land in the current rows.
  const generation = useRef(0)
  const [children, setChildren] = useState<ReadonlyArray<Child> | null>(null)
  const [messages, setMessages] = useState<ReadonlyArray<PathEntry> | null>(null)
  const [before, setBefore] = useState<PathEntry["slotId"] | null>(null)
  const [after, setAfter] = useState<SlotId | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [retry, setRetry] = useState(0)
  const [swipeError, setSwipeError] = useState<AppError | null>(null)
  const range = rangeText(summary.from, summary.to)

  // Its edit, in place of its text (owner, 2026-11-30), as a message's (InPlaceEdit.tsx), open
  // per chat session (`openEdits`). The same draft as the Summaries tab's edit of it
  // (SummaryEditor.tsx), apart from whether that one is open. Opening, closing and saving keep
  // the summary where it is on screen (`holdInPlace`), and the caret opens where its line was
  // drawn (`caret`), so the editor taking focus scrolls nothing.
  const section = useRef<HTMLElement>(null)
  const [edit, setEditOpen] = useState(() => editsOf(session).has(scope))
  const [caret, setCaret] = useState<EditCaret | undefined>(undefined)
  const editing = editable && edit
  /** The reader opened the edit in this row just now: only then does its box take the focus. */
  const [openedHere, setOpenedHere] = useState(false)
  const textBox = useRef<HTMLDivElement>(null)
  // The text a save wrote arrives with the layer read after it, which can take longer than the
  // hold: a new text within a few seconds of the edit is held in place too.
  const settling = useRef(0)
  useLayoutEffect(() => {
    if (performance.now() < settling.current) holdInPlace(section.current)
  }, [summary.content])
  const setEdit = useCallback(
    (next: boolean, at?: EditCaret) => {
      holdInPlace(section.current)
      settling.current = performance.now() + 5000
      if (next) editsOf(session).add(scope)
      else editsOf(session).delete(scope)
      setCaret(next ? (at ?? caretOnScreen(textBox.current, summary.content ?? "")) : undefined)
      setOpenedHere(next)
      setEditOpen(next)
    },
    [session, scope, summary.content]
  )
  // A double-click on the text opens the edit with the caret where it landed, as on a message
  // (Message.tsx, editGesture.ts): not on a link or control, it waits out a triple-click, and a
  // selection spanning words (a double-click drag) is the reader copying, not editing.
  const pressed = useRef<{ x: number; y: number; caret: EditCaret | undefined } | null>(null)
  const pendingEdit = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => clearTimeout(pendingEdit.current ?? undefined), [])
  const onTextMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.detail <= 1 && !editing && textBox.current)
      pressed.current = {
        x: event.clientX,
        y: event.clientY,
        caret: caretIn(textBox.current, caretSpotAt(event.clientX, event.clientY), summary.content ?? "")
      }
    if (pendingEdit.current === null) return
    clearTimeout(pendingEdit.current)
    pendingEdit.current = null
  }
  const onTextDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!editable || editing || !textBox.current || !canEditFrom(event.target)) return
    const first = pressed.current
    const at =
      first && Math.hypot(first.x - event.clientX, first.y - event.clientY) <= SAME_SPOT_PX
        ? first.caret
        : caretIn(textBox.current, caretSpotAt(event.clientX, event.clientY), summary.content ?? "")
    clearTimeout(pendingEdit.current ?? undefined)
    pendingEdit.current = setTimeout(() => {
      pendingEdit.current = null
      if (selectingText()) return
      window.getSelection()?.removeAllRanges()
      setEdit(true, at)
    }, TRIPLE_CLICK_MS)
  }
  // Where the edit puts its history, comparison, Save and Revert: the header, while editing.
  const [controls, setControls] = useState<HTMLSpanElement | null>(null)
  // The box is as tall as the text was when it opened: its height is read in the layout of the
  // render that opens it, before the box is drawn, and the text stays mounted under it, hidden,
  // to show again as it was when the edit closes. Opened with the row (a reload), it has none.
  const [held, setHeld] = useState<{ readonly height: number | null } | null>(() => (editing ? { height: null } : null))
  if (!editing && held !== null) setHeld(null)
  useLayoutEffect(() => {
    if (editing && held === null) setHeld({ height: textBox.current?.getBoundingClientRect().height ?? null })
  }, [editing, held])
  // The text stays on screen until the box has drawn its text (which may wait for the editor's
  // code): until then the box lies over it, unseen, and both swap in the frame it's drawn.
  const [shown, setShown] = useState(false)
  const showEditor = useCallback(() => setShown(true), [])
  if (held === null && shown) setShown(false)
  // Closing takes away the edit (and Close) that had focus: focus goes to the pencil back in its
  // place, without scrolling, rather than to the page.
  const refocus = useRef(false)
  const closeEdit = useCallback(() => {
    const within = section.current?.contains(document.activeElement) ?? false
    refocus.current = within
    setEdit(false)
  }, [setEdit])
  useEffect(() => {
    if (editing || !refocus.current) return
    refocus.current = false
    section.current
      ?.querySelector<HTMLElement>('[aria-label^="Edit the summary"]')
      ?.focus({ preventScroll: true, focusVisible: false } as FocusOptions)
  }, [editing])

  useEffect(() => {
    if (!open) return
    let live = true
    generation.current++
    const target = session.lcmTarget()
    const load = async () => {
      setError(null)
      if (summary.level > 1) {
        const result = await session.call((client) =>
          client("GetSummary", { ...target, summaryId: summary.id })
        )
        if (!live) return
        if (!result.ok) return setError(result.error.message)
        const results = await Promise.all(
          result.value.children.map(async (child) => {
            const current = await session.call((client) =>
              client("GetSummary", { ...target, summaryId: child.summaryId })
            )
            if (!current.ok) return current
            if (current.value.revisionId === child.revisionId)
              return { ok: true as const, value: { summary: current.value, pinned: false } }
            // Condensation pins its inputs. An edit of a child must not rewrite what
            // this parent actually condensed when the user expands its provenance.
            const revisions = await session.call((client) =>
              client("ListSummaryRevisions", { ...target, summaryId: child.summaryId })
            )
            if (!revisions.ok) return revisions
            const pinned = revisions.value.find((revision) => revision.id === child.revisionId)
            if (!pinned) return { ok: false as const, error: { message: "The condensed revision is unavailable." } }
            return {
              ok: true as const,
              value: {
                summary: {
                  ...current.value,
                  content: pinned.content,
                  tokens: pinned.tokens,
                  revisionId: pinned.id,
                  revisionNumber: pinned.number,
                  fresh: false
                },
                pinned: true
              }
            }
          })
        )
        if (!live) return
        const failed = results.find((r) => !r.ok)
        if (failed && !failed.ok) return setError(failed.error.message)
        setChildren(results.flatMap((r) => (r.ok ? [r.value] : [])))
      } else {
        const previous = loaded.current?.targetId === targetId ? loaded.current : null
        const rows: PathEntry[] = []
        let from = previous?.last ?? summary.lastSlotId
        let firstPage = true
        let older: SlotId | null = null
        do {
          const result = await session.call((client) =>
            client("ReadPath", {
              chatId: session.id,
              leafSlotId: summary.lastSlotId,
              range:
                firstPage && previous === null && targetId !== null
                  ? { _tag: "Around", slot: targetId }
                  : { _tag: "Older", from },
              limit: 100
            })
          )
          if (!live) return
          if (!result.ok) return setError(result.error.message)
          rows.unshift(
            ...result.value.entries.filter((e) => positionOf(e) >= summary.from - 1 && positionOf(e) < summary.to)
          )
          older =
            (result.value.entries[0] ? positionOf(result.value.entries[0]) : -1) > summary.from - 1
              ? result.value.older
              : null
          if (older === null || previous === null || (rows[0] ? positionOf(rows[0]) : -1) <= previous.first) break
          from = older
          firstPage = false
        } while (true)
        const first = rows[0]
        const last = rows.at(-1)
        if (first && last) loaded.current = { first: positionOf(first), last: last.slotId, targetId }
        generation.current++
        setMessages(rows)
        setBefore(older)
        // A refresh reads backwards from the last loaded original, so its window has no
        // forward cursor of its own; the next page starts after that original either way.
        setAfter(last && positionOf(last) < summary.to - 1 ? last.slotId : null)
      }
    }
    void load()
    return () => {
      live = false
    }
  }, [
    session,
    summary.id,
    summary.revisionId,
    summary.level,
    summary.from,
    summary.to,
    summary.lastSlotId,
    open,
    retry,
    pathRevision,
    targetId
  ])

  const page = async (direction: "earlier" | "later") => {
    const from = direction === "earlier" ? before : after
    if (from === null) return
    const revision = session.snapshot().pathRevision
    const current = generation.current
    setPending(true)
    const result = await session.call((client) =>
      client("ReadPath", {
        chatId: session.id,
        leafSlotId: summary.lastSlotId,
        range: direction === "earlier" ? { _tag: "Older", from } : { _tag: "Newer", after: from },
        limit: 100
      })
    )
    // Pending disables both buttons, so this is the only page request in flight.
    setPending(false)
    if (generation.current !== current || session.snapshot().pathRevision !== revision) return
    if (!result.ok) return setError(result.error.message)
    const entries = result.value.entries.filter((e) => positionOf(e) >= summary.from - 1 && positionOf(e) < summary.to)
    const bounds = loaded.current
    if (bounds && entries.length > 0) {
      if (direction === "earlier") bounds.first = positionOf(entries[0]!)
      else bounds.last = entries.at(-1)!.slotId
    }
    setMessages((rows) => (direction === "earlier" ? [...entries, ...(rows ?? [])] : [...(rows ?? []), ...entries]))
    if (direction === "earlier")
      setBefore(
        (result.value.entries[0] ? positionOf(result.value.entries[0]) : -1) > summary.from - 1
          ? result.value.older
          : null
      )
    else
      setAfter(
        (result.value.entries.at(-1) ? positionOf(result.value.entries.at(-1)!) : summary.to) < summary.to - 1
          ? result.value.newer
          : null
      )
  }
  const toggle = () => setExpansion({ target, open: !open })
  // Folding from the end of a long expansion brings the summary back into view. Its header
  // stays where it was in the list; the list itself keeps its distance from the end as a row
  // above shrinks, and may drop the row meanwhile, so the scroll position is set on the list.
  const collapseFromEnd = () => {
    const element = section.current
    let list = element?.parentElement ?? null
    while (list && !/(auto|scroll)/.test(getComputedStyle(list).overflowY)) list = list.parentElement
    const at =
      element && list
        ? list.scrollTop + element.getBoundingClientRect().top - list.getBoundingClientRect().top - 8
        : null
    toggle()
    if (list === null || at === null) return
    // Held for a moment, while the list measures the rows around it again; the reader
    // scrolling takes over at once.
    const scroller = list
    const until = performance.now() + 800
    let held = true
    const release = () => {
      held = false
      for (const event of inputs) scroller.removeEventListener(event, release)
    }
    const inputs = ["wheel", "touchmove", "keydown", "pointerdown"] as const
    for (const event of inputs) scroller.addEventListener(event, release, { passive: true })
    const hold = () => {
      if (!held) return
      if (Math.abs(scroller.scrollTop - Math.max(0, at)) > 2) scroller.scrollTop = Math.max(0, at)
      if (performance.now() < until) requestAnimationFrame(hold)
      else release()
    }
    requestAnimationFrame(hold)
  }
  const what = summary.level > 1 ? "the summaries it condenses" : "its messages"
  // The toggle under its text: "Show the 48 messages", "Show the 3 summaries".
  const parts = summary.level > 1 ? summary.children.length : summary.slotCount
  const sources =
    summary.level > 1
      ? parts === 1
        ? "the summary"
        : `the ${parts.toLocaleString()} summaries`
      : parts === 1
        ? "the message"
        : `the ${parts.toLocaleString()} messages`
  return (
    <section
      ref={section}
      data-timeline-summary={summary.id}
      data-level={summary.level}
      aria-label={`Level ${summary.level} summary: ${range}`}
      className="@container/summary flex flex-col gap-2 rounded-md border border-accent/40 bg-accent/5 px-3 py-2"
    >
      <div className="flex items-start gap-1 @max-[40rem]/summary:flex-wrap">
        {/* What it is, explained on hover; its sources open from under its text (below). */}
        <Tooltip label={`The model reads this summary in place of ${what}: ${tokensText(summary.tokens)}.`}>
          <span
            tabIndex={0}
            className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-1 py-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            {/* "Summary" after its range: among messages, a bare range reads as messages (owner,
                2026-11-30). The Summaries tab, all summaries, shows the range alone. */}
            <span className="font-medium">{range} Summary</span>
            <span className="text-xs text-muted">{tokensText(summary.tokens)}</span>
          </span>
        </Tooltip>
        <div className="flex min-w-0 flex-wrap items-center gap-1 py-1">
          <LevelBadge level={summary.level} />
          <SummaryBadges summary={summary} />
        </div>
        {/* Its buttons side by side with no gap, one square each, as a message's actions are. In a
            narrow row (a phone) they have a line of their own from the start, as a message's footer
            row: the edit's controls fill room that's there, and the range and badges never wrap for them. */}
        <div className="ml-auto flex shrink-0 items-center @max-[40rem]/summary:w-full @max-[40rem]/summary:justify-end">
          {/* Editing, its history, comparison, Save and Revert, then Close in Edit's place, as a
              message's Save and Cancel take its actions' place (InPlaceEdit.tsx). */}
          {/* Its swipes, as a message's (spec/LCM-SWIPES.md): the layer's summaries have them, the
              parts a condensation pinned don't. */}
          {editable && summary.swipeCount !== undefined && summary.swipeNumber !== undefined && (
            <SummarySwipes
              session={session}
              summary={{
                ...summary,
                swipeCount: summary.swipeCount,
                swipeNumber: summary.swipeNumber
              }}
              onError={setSwipeError}
            />
          )}
          {editing && <span ref={setControls} className="inline-flex h-8 items-center [&>[role=group]]:gap-0" />}
          {editing ? (
            <Button
              variant="ghost"
              className="h-8! px-2 @max-[40rem]/summary:w-8 @max-[40rem]/summary:px-0"
              aria-label={`Close the edit of the summary of ${range.toLowerCase()}`}
              hint="Closes the editor (Esc). What you typed stays as a draft, there when you edit it again."
              onClick={closeEdit}
            >
              <Icon name="close" />
              <span className="@max-[40rem]/summary:sr-only">Close</span>
            </Button>
          ) : (
            editable && (
              <IconButton
                icon="edit"
                label={`Edit the summary of ${range.toLowerCase()}`}
                hint="Edit the text here (or double-click it)"
                onClick={() => setEdit(true)}
              />
            )
          )}
          <SlotOutlet slot={summaryPreviews} props={{ summary, session }} />
          {onOpen && (
            <IconButton
              icon="summary"
              label={`Open the summary of ${range.toLowerCase()} in the Summaries tab`}
              hint="Show it in the Summaries tab, among the chat's other summaries"
              onClick={() => {
                revealSummary(session, summary.id)
                onOpen(summary.id)
              }}
            />
          )}
        </div>
      </div>
      <Problem error={swipeError} />
      {/* While its edit's box is being drawn, one cell holds both (above). */}
      <div className={held !== null && !shown ? "grid *:min-w-0 *:[grid-area:1/1]" : "contents"}>
        {held !== null && (
          <div className={shown ? "contents" : "pointer-events-none opacity-0"}>
            <SummaryEditor
              key={session.snapshot().forkId}
              layout="inPlace"
              session={session}
              summary={summary}
              controls={controls}
              height={held.height}
              caret={caret}
              focus={openedHere}
              onShown={showEditor}
              onDone={closeEdit}
            />
          </div>
        )}
        <div
          ref={textBox}
          data-summary-text
          hidden={held !== null && shown}
          onMouseDown={onTextMouseDown}
          onDoubleClick={onTextDoubleClick}
        >
          <Markdown text={summary.content ?? ""} streaming={false} />
        </div>
      </div>
      {/* Its sources open from here, under its text, where they unfold (owner, 2026-11-30): this
          stays where it was clicked. */}
      <Button
        hint={open ? `Hide ${what} again` : `Show ${what} under this summary`}
        variant="ghost"
        aria-expanded={open}
        aria-controls={`summary-sources-${summary.id}`}
        className="h-7 self-start px-2 text-xs"
        onClick={(event) => {
          holdInPlace(event.currentTarget)
          toggle()
        }}
      >
        <Icon
          name="right"
          size={14}
          className={`transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
        />
        {open ? "Hide" : "Show"} {sources}
      </Button>
      {open && (
        <div
          role="region"
          id={`summary-sources-${summary.id}`}
          aria-label={`Contents of ${range.toLowerCase()}`}
          className="flex min-w-0 flex-col gap-2 border-l-2 border-accent/40 pl-2"
        >
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}{" "}
              <Button hint="Retries loading this summary’s contents." onClick={() => setRetry(retry + 1)}>
                Retry
              </Button>
            </p>
          )}
          {summary.level > 1 ? (
            children === null ? (
              !error && <p className="text-sm text-muted">Loading summaries…</p>
            ) : (
              children.map(({ summary: child, pinned }) => (
                <TimelineSummary
                  key={child.id}
                  session={session}
                  summary={child}
                  renderMessage={renderMessage}
                  editable={!pinned}
                  {...(onOpen ? { onOpen } : {})}
                  target={
                    target && positionOf(target) >= child.from - 1 && positionOf(target) < child.to ? target : null
                  }
                />
              ))
            )
          ) : messages === null ? (
            !error && <p className="text-sm text-muted">Loading messages…</p>
          ) : (
            <>
              {before !== null && (
                <Tooltip label="Show the 100 messages before these, inside this summary.">
                  <Button className="self-center" pending={pending} onClick={() => void page("earlier")}>
                    Earlier messages
                  </Button>
                </Tooltip>
              )}
              {messages.map((entry) => (
                <div key={entry.slotId}>{renderMessage(entry)}</div>
              ))}
              {after !== null && (
                <Tooltip label="Show the 100 messages after these, inside this summary.">
                  <Button className="self-center" pending={pending} onClick={() => void page("later")}>
                    Later messages
                  </Button>
                </Tooltip>
              )}
            </>
          )}
          <Tooltip label={`Hide ${what} again`}>
            <Button variant="ghost" className="h-7 self-start px-2 text-xs" onClick={collapseFromEnd}>
              <Icon name="down" size={14} className="rotate-180" />
              Collapse {range.toLowerCase()}
            </Button>
          </Tooltip>
        </div>
      )}
    </section>
  )
}
