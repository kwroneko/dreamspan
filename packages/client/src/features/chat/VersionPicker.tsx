// The version picker (DESIGN §3.1): a message's versions, built for dozens. Each one has a
// compact preview (its start, who wrote it or with which model, when), a star and a hide;
// hidden ones leave the arrows' cycle and are listed apart. A filter shows only the starred,
// and two can be compared side by side. A text filter finds versions by what they say and a
// sort orders them (written, newest, longest, shortest, starred first); both are this tab's
// while the message is on screen, never stored. The counter `k/n` opens it: a popover on a
// wide screen, a sheet on a phone.
import { Atom } from "effect/reactivity"
import { useAtomValue } from "@effect/atom-react"
import type { Version } from "@dreamspan/shared/chat.ts"
import { type ReactNode, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { Button, buttonClass } from "../../ui/Button.tsx"
import { Dialog } from "../../ui/Dialog.tsx"
import { Input } from "../../ui/Field.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Markdown } from "../../ui/Markdown.tsx"
import { Menu, MenuCheckboxItem } from "../../ui/Menu.tsx"
import { Popover } from "../../ui/Popover.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Sheet } from "../../ui/Sheet.tsx"
import { Badge } from "../../ui/Surface.tsx"
import { rowActionInsetClass } from "../../ui/rowSpacing.ts"
import { IconButton, Tooltip } from "../../ui/Tooltip.tsx"
import { ValueDiff } from "../editor/diff.tsx"
import { formatWhen } from "./chatTitle.ts"
import { liveText } from "./session.ts"

const NARROW = "(max-width: 639px)"
const subscribeNarrow = (listener: () => void) => {
  const query = matchMedia(NARROW)
  query.addEventListener("change", listener)
  return () => query.removeEventListener("change", listener)
}
/** A phone-sized screen: lists open as sheets there. */
export const useNarrow = () => useSyncExternalStore(subscribeNarrow, () => matchMedia(NARROW).matches)

const fullTime = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "short" })

/** A version's text as plain words: Markdown's marks would only take room in two lines. */
export const plain = (text: string) =>
  text
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/\[([^\[\]]*)\]\([^()]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/(^|\s)\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?(?=\s|$)/g, " ")
    .replace(/[*_`~|]+/g, "")
    .replace(/\s+/g, " ")
    .trim()

/** A version's start as plain words. */
const preview = (text: string) => {
  const flat = plain(text)
  return flat === "" ? "(empty)" : flat.length > 240 ? `${flat.slice(0, 240)}…` : flat
}

/** Where `query` (lower case) is in `text`, ignoring case; -1 when it isn't. */
const findIn = (text: string, query: string) => text.toLowerCase().indexOf(query)

/** The match's bounds in the original text, including any character that expanded. */
const matchRange = (text: string, query: string): readonly [number, number] | null => {
  const lower = text.toLowerCase()
  const match = lower.indexOf(query)
  if (match < 0) return null
  const end = match + query.length
  if (lower.length === text.length) return [match, end]

  let start = 0
  let original = 0
  let folded = 0
  for (const character of text) {
    if (folded <= match) start = original
    original += character.length
    folded += character.toLowerCase().length
    if (folded >= end) return [start, original]
  }
  return null
}

/** The plain words around the first place `query` is in them, with it marked; the start when it isn't there. */
function Found({ text, query }: { text: string; query: string }) {
  const flat = plain(text)
  const found = query === "" ? null : matchRange(flat, query)
  if (found === null) return <>{preview(text)}</>
  const [at, through] = found
  const start = Math.max(0, at - 60)
  const end = Math.min(flat.length, start + 240)
  return (
    <>
      {start > 0 && "…"}
      {flat.slice(start, at)}
      <mark className="rounded-sm bg-warning/30 text-text">{flat.slice(at, through)}</mark>
      {flat.slice(through, end)}
      {end < flat.length && "…"}
    </>
  )
}

const VERSION_SORTS = ["written", "newest", "longest", "shortest", "starred"] as const
type VersionSort = (typeof VERSION_SORTS)[number]
const SORTS: Record<VersionSort, { label: string; hint: string }> = {
  written: { label: "Order written", hint: "Lists swipes in the order they were written" },
  newest: { label: "Newest first", hint: "Lists the latest swipes first" },
  longest: { label: "Longest first", hint: "Lists the longest swipes first" },
  shortest: { label: "Shortest first", hint: "Lists the shortest swipes first" },
  starred: { label: "Starred first", hint: "Lists starred swipes first, then the rest in the order written" }
}

/** What the list shows of a message's versions: those with the text (any case), in the sort's order. */
export const arrange = (
  versions: ReadonlyArray<Version>,
  query: string,
  sort: VersionSort,
  textOf: (version: Version) => string = (version) => version.content
): ReadonlyArray<Version> => {
  const needle = query.trim().toLowerCase()
  const order = new Map(versions.map((v, i) => [v.id, i]))
  const found = needle === "" ? [...versions] : versions.filter((v) => findIn(textOf(v), needle) >= 0)
  const written = (a: Version, b: Version) => order.get(a.id)! - order.get(b.id)!
  const by: Record<VersionSort, (a: Version, b: Version) => number> = {
    written,
    newest: (a, b) => b.createdAt - a.createdAt || written(a, b),
    longest: (a, b) => textOf(b).length - textOf(a).length || written(a, b),
    shortest: (a, b) => textOf(a).length - textOf(b).length || written(a, b),
    starred: (a, b) => Number(b.starred) - Number(a.starred) || written(a, b)
  }
  return found.sort(by[sort])
}

/** The picker's text filter and sort: kept while the message is on screen in this tab. */
interface PickerView {
  readonly query: string
  readonly sort: VersionSort
}

/** Who wrote a version, or with which model: what tells versions apart besides their text. */
export type Describe = (version: Version, numberOf: (id: Version["id"]) => number | undefined) => string

const writerOf: Describe = (version: Version, numberOf: (id: Version["id"]) => number | undefined) => {
  if (version.origin === "edited") {
    const source = version.sourceVersionId === null ? undefined : numberOf(version.sourceVersionId)
    return source === undefined ? "Edited by you" : `Edited from #${source}`
  }
  if (version.origin === "greeting") return "Greeting"
  if (version.writer === "human") return version.origin === "imported" ? "Imported, written by you" : "Written by you"
  const model = version.model ?? (version.origin === "imported" ? "Imported, by a model" : "Model not recorded")
  // A resumed agent reply says which one it carried on (spec/AGENTIC.md §5.2).
  const resumed = version.origin === "resumed" && version.sourceVersionId !== null
  const source = resumed ? numberOf(version.sourceVersionId!) : undefined
  return source === undefined ? model : `${model}, resumed from #${source}`
}

function StatusBadges({ version }: { version: Version }) {
  return (
    <>
      {version.status === "generating" && <Badge tone="accent">generating</Badge>}
      {(version.status === "stopped" || version.status === "interrupted") && (
        <Badge tone="warning">{version.status}</Badge>
      )}
      {version.status === "failed" && <Badge tone="danger">failed</Badge>}
      {version.mark === "refused" && <Badge tone="warning">refused</Badge>}
    </>
  )
}

type Flags = { readonly starred?: boolean; readonly hidden?: boolean }

/**
 * What the picker lists: a message's versions, or a summary's swipes shaped as versions
 * (spec/LCM-SWIPES.md §7), which have no star or hide (`flags` false) and say who wrote them
 * their own way (`describe`).
 */
interface PickerProps {
  /** The swipe shown, which the list marks. */
  readonly shownId: string
  readonly versions: ReadonlyArray<Version> | null
  readonly flags?: boolean | undefined
  readonly describe?: Describe | undefined
  readonly onPick: (version: Version) => void
  readonly onFlag: (version: Version, flags: Flags) => void
}

/** One version in the list: pick it, star it, hide it (or show it again); or tick it to compare. */
function Row({
  version,
  query,
  number,
  current,
  writer,
  comparing,
  ticked,
  flags,
  onPick,
  onTick,
  onFlag
}: {
  version: Version
  query: string
  number: number
  current: boolean
  writer: string
  comparing: boolean
  ticked: boolean
  flags: boolean
  onPick: () => void
  onTick: () => void
  onFlag: (flags: Flags) => void
}) {
  const text = useAtomValue(liveText(version.id)) ?? version.content
  const body = (
    <>
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted">
        <span className="font-semibold text-text tabular-nums">#{number}</span>
        <span data-layout-name className="min-w-0 truncate" title={writer}>
          {writer}
        </span>
        <span aria-hidden="true">·</span>
        <time dateTime={new Date(version.createdAt).toISOString()} title={fullTime.format(version.createdAt)}>
          {formatWhen(version.createdAt)}
        </time>
        {current && <span className="font-medium text-accent">shown</span>}
        {comparing && version.starred && (
          <span className="text-warning" role="img" aria-label="Starred">
            <Icon name="star" size={12} filled />
          </span>
        )}
        <StatusBadges version={version} />
      </span>
      <span className="line-clamp-2 text-sm [overflow-wrap:anywhere]">
        <Found text={text} query={query} />
      </span>
    </>
  )
  return (
    <li
      data-version={version.id}
      data-layout-audit-ignore="inset: A list row whose thin border only marks the shown or ticked version, and its pick button, star and hide fill the row"
      className={`flex items-start gap-1 rounded-md border ${
        current ? "border-accent bg-accent/5" : ticked ? "border-focus" : "border-transparent hover:bg-surface-raised"
      }`}
    >
      {comparing ? (
        <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 px-2 py-1.5">
          <input
            type="checkbox"
            className="mt-0.5 size-4 shrink-0 accent-accent"
            checked={ticked}
            onChange={onTick}
            aria-label={`Compare swipe ${number}`}
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">{body}</span>
        </label>
      ) : (
        <Tooltip label="Shows this swipe.">
          <button
            type="button"
            aria-current={current || undefined}
            aria-label={`Swipe ${number}, ${writer}${current ? ", shown" : ""}: ${preview(text).slice(0, 80)}`}
            className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-focus"
            onClick={onPick}
          >
            {body}
          </button>
        </Tooltip>
      )}
      {!comparing && flags && (
        <div className={`flex shrink-0 items-center py-0.5 ${rowActionInsetClass}`}>
          <IconButton
            label={version.starred ? `Unstar swipe ${number}` : `Star swipe ${number}`}
            hint={`Click to ${version.starred ? "unstar" : "star"} swipe ${number}`}
            icon="star"
            filled={version.starred}
            aria-pressed={version.starred}
            className={version.starred ? "text-warning! hover:text-warning!" : ""}
            onClick={() => onFlag({ starred: !version.starred })}
          />
          <IconButton
            label={version.hidden ? `Show swipe ${number} in the arrows again` : `Hide swipe ${number} from the arrows`}
            hint={`Click to ${version.hidden ? "show" : "hide"} swipe ${number} ${version.hidden ? "in" : "from"} the arrows`}
            icon={version.hidden ? "eye" : "ghost"}
            onClick={() => onFlag({ hidden: !version.hidden })}
          />
        </div>
      )}
    </li>
  )
}

/** The picker's content: the filter, the list with its hidden part, and picking two to compare. */
function PickerBody({
  shownId,
  versions,
  flags = true,
  describe = writerOf,
  onPick,
  onFlag,
  onCompare,
  open,
  view,
  onView
}: PickerProps & {
  onCompare: (pair: readonly [Version["id"], Version["id"]]) => void
  open: boolean
  view: PickerView
  onView: (view: PickerView) => void
}) {
  // Subscribe here as well as in rows: a filtered-out streaming row must enter the results
  // when its new text matches, and length sorts must follow that same visible text.
  const live = useAtomValue(
    useMemo(
      () =>
        Atom.make(
          (get) =>
            new Map(
              (versions ?? [])
                .filter((v) => v.status === "generating")
                .map((v) => [v.id, get(liveText(v.id)) ?? v.content])
            )
        ),
      [versions]
    )
  )
  const [filter, setFilter] = useState<"all" | "starred" | "hidden">("all")
  const [lockedHeight, setLockedHeight] = useState<number | null>(null)
  // Typing stays quick with fifty long versions: the list follows a moment behind.
  const query = useDeferredValue(view.query)
  const needle = query.trim().toLowerCase()
  const [ticked, setTicked] = useState<ReadonlyArray<Version["id"]> | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const lockHeight = () => {
    const height = list.current?.getBoundingClientRect().height ?? 0
    if (height > 0) setLockedHeight((prev) => Math.max(prev ?? 0, Math.ceil(height)))
  }
  // Opened, it scrolls to the version that's shown, in the middle of the list.
  useEffect(() => {
    if (!open || versions === null) return
    const frame = requestAnimationFrame(() => {
      const box = list.current
      const row = box?.querySelector<HTMLElement>(`[data-version="${shownId}"]`)
      if (box && row) box.scrollTop = row.offsetTop - (box.clientHeight - row.offsetHeight) / 2
    })
    return () => cancelAnimationFrame(frame)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once the list is there
  }, [open, versions === null])
  if (versions === null) return <p className="px-1 py-2 text-sm text-muted">Loading the swipes…</p>
  const numbers = new Map(versions.map((v, i) => [v.id, i + 1]))
  const numberOf = (id: Version["id"]) => numbers.get(id)
  const visibleCount = versions.filter((v) => !v.hidden).length
  const starred = versions.filter((v) => v.starred).length
  const hiddenCount = versions.filter((v) => v.hidden).length
  const ordered = arrange(versions, needle, view.sort, (v) => live.get(v.id) ?? v.content)
  const shown = !flags
    ? ordered
    : ordered.filter((v) => (filter === "starred" ? v.starred : filter === "hidden" ? v.hidden : !v.hidden))
  const comparing = ticked !== null
  const tick = (id: Version["id"]) => {
    if (ticked === null) return
    const next = ticked.includes(id) ? ticked.filter((t) => t !== id) : [...ticked, id]
    if (next.length < 2) return setTicked(next)
    const pair = next.map((t) => versions.find((v) => v.id === t)!).sort((a, b) => a.ordinal - b.ordinal)
    setTicked(null)
    onCompare([pair[0]!.id, pair[1]!.id])
  }
  const row = (version: Version) => (
    <Row
      key={version.id}
      version={version}
      query={needle}
      number={numbers.get(version.id)!}
      current={version.id === shownId}
      writer={describe(version, numberOf)}
      comparing={comparing}
      ticked={ticked?.includes(version.id) ?? false}
      flags={flags}
      onPick={() => onPick(version)}
      onTick={() => tick(version.id)}
      onFlag={(flags) => onFlag(version, flags)}
    />
  )
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {flags ? (
          <Segmented
            label="Show"
            value={filter}
            onValueChange={(next) => {
              lockHeight()
              setFilter(next)
            }}
            options={[
              { value: "all", label: `All ${visibleCount}` },
              {
                value: "starred",
                label: (
                  <>
                    <Icon name="star" size={14} filled={starred > 0} />
                    Starred {starred}
                  </>
                )
              },
              {
                value: "hidden",
                label: (
                  <>
                    <Icon name="ghost" size={14} />
                    Hidden {hiddenCount}
                  </>
                )
              }
            ]}
          />
        ) : (
          <span className="text-sm text-muted">{versions.length} swipes</span>
        )}
        <span className="flex-1" />
        {comparing ? (
          <Button
            hint="Closes this dialog without applying changes."
            variant="ghost"
            className="h-8"
            onClick={() => setTicked(null)}
          >
            Cancel
          </Button>
        ) : (
          <Button
            hint="Compares the selected swipes."
            className="h-8"
            disabled={versions.length < 2}
            onClick={() => setTicked([])}
          >
            <Icon name="compare" />
            Compare
          </Button>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <Input
          type="search"
          aria-label="Find in swipes"
          placeholder="Find in swipes"
          className="h-8 min-w-0 flex-1"
          value={view.query}
          onChange={(e) => {
            lockHeight()
            onView({ ...view, query: e.currentTarget.value })
          }}
        />
        <Menu
          label="Sort swipes"
          hint="Chooses how swipes are ordered"
          align="end"
          trigger={
            <Button
              hint="Chooses how swipes are ordered."
              variant="ghost"
              className="h-8 shrink-0 gap-1 px-2"
              aria-label={`Sort swipes: ${SORTS[view.sort].label}`}
            >
              {SORTS[view.sort].label}
              <Icon name="down" />
            </Button>
          }
        >
          {VERSION_SORTS.filter((sort) => flags || sort !== "starred").map((sort) => (
            <MenuCheckboxItem
              key={sort}
              checked={sort === view.sort}
              onCheckedChange={() => onView({ ...view, sort })}
              description={SORTS[sort].hint}
            >
              {SORTS[sort].label}
            </MenuCheckboxItem>
          ))}
        </Menu>
      </div>
      {comparing && (
        <p className="text-sm text-muted" role="status">
          Tick two swipes to compare them side by side{ticked.length === 1 ? ": one more" : "."}
        </p>
      )}
      <div
        ref={list}
        style={lockedHeight !== null ? { minHeight: lockedHeight } : undefined}
        className="relative -mx-1 min-h-0 flex-1 overflow-y-auto px-1"
      >
        {shown.length === 0 && needle !== "" ? (
          <p className="py-2 text-sm text-muted">
            No {filter === "starred" ? "starred " : filter === "hidden" ? "hidden " : ""}swipe has “{query.trim()}”.
          </p>
        ) : shown.length === 0 && filter === "starred" ? (
          <p className="py-2 text-sm text-muted">No starred swipes yet. Star one with its ☆ button.</p>
        ) : shown.length === 0 && filter === "hidden" ? (
          <p className="py-2 text-sm text-muted">No hidden swipes. Hide one from the arrows with its hide button.</p>
        ) : shown.length === 0 ? (
          <p className="py-2 text-sm text-muted">All swipes are hidden. Check the Hidden tab to show one again.</p>
        ) : (
          <ol className="flex flex-col gap-0.5" aria-label={filter === "hidden" ? "Hidden swipes" : "Swipes"}>
            {shown.map(row)}
          </ol>
        )}
      </div>
    </>
  )
}

/** Two versions side by side, or what changed between them, with a way to show either. */
function Compare({
  pair,
  numberOf,
  describe,
  onClose,
  onPick
}: {
  pair: readonly [Version, Version]
  numberOf: (id: Version["id"]) => number | undefined
  describe: Describe
  onClose: () => void
  onPick: (version: Version) => void
}) {
  const [view, setView] = useState<"side" | "changes">("side")
  const firstText = useAtomValue(liveText(pair[0].id)) ?? pair[0].content
  const secondText = useAtomValue(liveText(pair[1].id)) ?? pair[1].content
  const column = (version: Version, index: number) => {
    const number = numberOf(version.id) ?? 0
    return (
      <section key={version.id} aria-label={`Swipe ${number}`} className="flex min-w-0 flex-col gap-2">
        <header className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          <span className="font-semibold tabular-nums">#{number}</span>
          <span className="min-w-0 text-xs text-muted [overflow-wrap:anywhere]">{describe(version, numberOf)}</span>
          <span className="text-xs text-muted">{formatWhen(version.createdAt)}</span>
          {version.starred && (
            <span className="text-warning" role="img" aria-label="Starred">
              <Icon name="star" size={14} filled />
            </span>
          )}
          <StatusBadges version={version} />
          <span className="flex-1" />
          <Button hint="Shows this swipe." className="h-8" onClick={() => onPick(version)}>
            Show #{number}
          </Button>
        </header>
        <div className="max-h-[60vh] overflow-y-auto rounded-md border border-border p-3 max-sm:max-h-none">
          <Markdown text={index === 0 ? firstText : secondText} streaming={version.status === "generating"} />
        </div>
      </section>
    )
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      wide
      title={`Swipe ${numberOf(pair[0].id)} and swipe ${numberOf(pair[1].id)}`}
    >
      <>
        <div>
          <Segmented
            label="Compare as"
            value={view}
            onValueChange={setView}
            options={[
              { value: "side", label: "Both texts" },
              { value: "changes", label: "What changed" }
            ]}
          />
        </div>
        {view === "side" ? (
          <div className="grid gap-4 sm:grid-cols-2">{pair.map(column)}</div>
        ) : (
          <div className="flex flex-col gap-1">
            <p className="text-sm text-muted">
              From #{numberOf(pair[0].id)} to #{numberOf(pair[1].id)}: complete texts with changes marked.
            </p>
            <ValueDiff before={firstText} after={secondText} rich />
          </div>
        )}
      </>
    </Dialog>
  )
}

/**
 * Counter text and aria label between `‹` and `›`: counts only visible (non-hidden) swipes so
 * the arrows step 1, 2, …, N without gaps and reaching N/N always matches generating a new swipe.
 * A currently shown hidden swipe displays "Hidden" instead of an out-of-sequence index.
 */
export const swipeCounter = ({
  versions,
  position,
  shownId,
  count,
  shownHidden = false
}: {
  readonly versions: ReadonlyArray<Version> | null
  readonly position: number
  readonly shownId: string
  readonly count: number
  readonly shownHidden?: boolean | undefined
}): { readonly text: string; readonly label: string } => {
  if (versions !== null && position >= 0) {
    const visible = versions.filter((v) => !v.hidden)
    const hiddenCount = versions.length - visible.length
    const shown = versions[position]
    const hiddenNote = hiddenCount > 0 ? `, ${hiddenCount} hidden` : ""
    if (shown?.hidden) {
      return {
        text: "Hidden",
        label: `Hidden swipe (${visible.length} visible${hiddenNote}): choose a swipe`
      }
    }
    const visibleIndex = visible.findIndex((v) => v.id === shownId)
    const visibleTotal = visible.length
    if (visibleIndex >= 0) {
      return {
        text: `${visibleIndex + 1}/${visibleTotal}`,
        label:
          (visibleTotal === 1 ? "Swipe 1 of 1" : `Swipe ${visibleIndex + 1} of ${visibleTotal}`) +
          `${hiddenNote}: choose a swipe`
      }
    }
  }
  if (shownHidden) {
    return { text: "Hidden", label: "Hidden swipe: choose a swipe" }
  }
  return {
    text: count === 1 ? "1/1" : `${count}`,
    label: (count === 1 ? "Swipe 1 of 1" : `${count} swipes`) + ": choose a swipe"
  }
}

/**
 * `‹ 3/7 ›`'s counter: it opens the picker. Hidden swipes are excluded from the visible count
 * between the arrows so stepping never skips numbers or generates before N/N.
 */
export function VersionPicker({
  shownId,
  shownHidden = false,
  count,
  title,
  flags,
  describe,
  versions,
  position,
  onOpen,
  onPick,
  onFlag
}: PickerProps & {
  /** Whether the currently shown swipe is hidden (used before `versions` loads). */
  shownHidden?: boolean | undefined
  /** How many swipes there are, before the list is read. */
  count: number
  /** The list's title: "Swipes of message #4". */
  title: string
  position: number
  onOpen: () => void
}) {
  const narrow = useNarrow()
  const [open, setOpen] = useState(false)
  const [pairIds, setPairIds] = useState<readonly [Version["id"], Version["id"]] | null>(null)
  const [view, setView] = useState<PickerView>({ query: "", sort: "written" })
  // Keep identities, not snapshots: completion replaces content and metadata in the list.
  const first = versions?.find((version) => version.id === pairIds?.[0])
  const second = versions?.find((version) => version.id === pairIds?.[1])
  const pair = first && second ? ([first, second] as const) : null
  const { text: counter, label } = swipeCounter({ versions, position, shownId, count, shownHidden })
  const openChange = (next: boolean) => {
    setOpen(next)
    if (next) onOpen()
  }
  const numbers = new Map(versions?.map((v, i) => [v.id, i + 1]) ?? [])
  const body = (
    <PickerBody
      shownId={shownId}
      versions={versions}
      flags={flags}
      describe={describe}
      open={open}
      view={view}
      onView={setView}
      onPick={(version) => {
        setOpen(false)
        onPick(version)
      }}
      onFlag={onFlag}
      onCompare={(next) => {
        setOpen(false)
        setPairIds(next)
      }}
    />
  )
  const counterClass =
    "h-8! min-w-9 px-1! text-xs! rounded-md px-1 text-xs text-muted tabular-nums outline-none hover:bg-hover hover:text-text focus-visible:ring-2 focus-visible:ring-focus data-popup-open:bg-hover"
  let picker: ReactNode
  if (narrow)
    picker = (
      <>
        <Tooltip label={count < 2 ? "No other swipes yet." : "Choose a swipe"}>
          <Button
            variant="ghost"
            disabled={count < 2}
            focusableWhenDisabled
            aria-label={label}
            className={counterClass}
            onClick={() => openChange(true)}
          >
            {counter}
          </Button>
        </Tooltip>
        <Sheet open={open} onOpenChange={openChange} title={title}>
          <div className="flex min-h-0 flex-1 flex-col gap-2 px-4 py-3">{body}</div>
        </Sheet>
      </>
    )
  else
    picker = (
      <Popover
        open={open}
        onOpenChange={openChange}
        trigger={counter}
        triggerLabel={label}
        triggerClassName={`${buttonClass("ghost")} ${counterClass}`}
        triggerDisabled={count < 2}
        hint={count < 2 ? "No other swipes yet." : "Choose a swipe"}
        title={title}
        side="top"
        align="end"
        wide
      >
        {body}
      </Popover>
    )
  return (
    <>
      {picker}
      {pair && (
        <Compare
          pair={pair}
          numberOf={(id) => numbers.get(id)}
          describe={describe ?? writerOf}
          onClose={() => setPairIds(null)}
          onPick={(version) => {
            setPairIds(null)
            onPick(version)
          }}
        />
      )}
    </>
  )
}
