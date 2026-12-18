import { SearchHighlights } from "../../ui/SearchHighlights.tsx"
import { useSearchHighlights } from "./searchHighlights.ts"
import { usePlaceParam, usePlaceNotice } from "../../usePlaceParam.ts"
// A lorebook's entries as a table, as SillyTavern's World Info editor shows them: one row per
// entry with its switch, title and keys, and the registered columns (strategy, position,
// depth, order, trigger %) edited in place; a row opens to its text and keys, with the rest
// under its Settings (EntryDetails). In the side panel and on a narrow screen a row is a compact
// header instead: the keys under the title and a few badges for what matters most, the columns
// moving into the entry's Settings. Rows are virtualized, so a book of hundreds of entries
// stays fast; the order is fixed when the search, filter or sort changes, so a row never
// jumps away while it's edited.
import { rowActionInsetClass } from "../../ui/rowSpacing.ts"
import type { LorebookDoc, LorebookEntry } from "@dreamspan/shared/docs/lorebook.ts"
import { type FieldPath, getAt, parseField, valueField } from "@dreamspan/shared/editing.ts"
import { useVirtualizer } from "@tanstack/react-virtual"
import {
  memo,
  type ReactNode,
  useContext,
  useId,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type MouseEvent
} from "react"
import type { Registry } from "../../registry.ts"
import { Button } from "../../ui/Button.tsx"
import { Checkbox, Switch } from "../../ui/Choice.tsx"
import { AboutHint } from "../../ui/AboutHint.tsx"
import { Input } from "../../ui/Field.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Menu, MenuItem, MenuSeparator } from "../../ui/Menu.tsx"
import { flashItem, revealAdded, revealIfHidden } from "../../ui/reveal.ts"
import { Segmented } from "../../ui/Segmented.tsx"
import { Select } from "../../ui/Select.tsx"
import { IconButton, iconButtonClass, Tooltip } from "../../ui/Tooltip.tsx"
import { EntryDetails, KeysLine } from "./LorebookEntryDetails.tsx"
import { BlockOptionsToggle } from "../../ui/Block.tsx"
import { EXPLAIN } from "./lorebookExplain.ts"
import { applyMassChange, enableAllEdits } from "./lorebookMass.ts"
import { useOpenChoice } from "./durable.tsx"
import { MassEditDialog } from "./LorebookMassEdit.tsx"
import { useOpenEntries } from "./lorebookOpen.ts"
import {
  addEntry,
  arrangeEntries,
  type EnabledFilter,
  entryPath,
  type LorebookActionProps,
  type LorebookColumn,
  lorebookColumns,
  type LorebookEntryAction,
  type LorebookEntryContext,
  lorebookEntryActions,
  lorebookSorts,
  POSITIONS,
  positionValue,
  entriesScope,
  uidOf
} from "./lorebookTable.ts"
import { SearchNavigation, useSearchMatch } from "./searchNavigation.ts"
import { type EditorStore, useEditorKind, useText, useValue } from "./store.ts"

/**
 * Where an entry revealed gets the cursor; `added`: it was just added (or duplicated), so it's
 * flashed; `landed`: a link from elsewhere opened the book on it, so it's flashed where it is.
 */
interface Focus {
  readonly uid: number
  readonly at: "title" | "keys"
  readonly added?: boolean
  readonly landed?: boolean
}

/** What an opened entry shows with its settings closed. */
const SHOWN: ReadonlySet<string> = new Set(["comment", "keys", "content"])

/** Below this width the cells wrap under the title, labelled, instead of standing in columns. */
const WIDE = 760

const useRegistry = <A extends { readonly id: string; readonly order: number }>(registry: Registry<A>) => {
  const snapshot = useSyncExternalStore(registry.subscribe, registry.snapshot, registry.snapshot)
  return [...snapshot.entries].sort((a, b) => a.order - b.order)
}

/** The nearest ancestor that scrolls: the page's main column, or the chat's editor overlay. */
const scrollParent = (element: HTMLElement | null) => {
  for (let parent = element?.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent)
    if (overflowY === "auto" || overflowY === "scroll") return parent
  }
  return null
}

/** Whether a click in an entry's header belongs to one of its controls rather than the header. */
const ownClick = (target: EventTarget, header: HTMLElement) =>
  target instanceof Element &&
  target.closest("button, input, textarea, select, label, a, [role=switch], [role=checkbox], [data-own-click]") !==
    null &&
  header.contains(target)

const entriesLabel = (count: number) => `${count.toLocaleString()} ${count === 1 ? "entry" : "entries"}`

/**
 * The title, edited in place, and the keys at a glance: closed, a click on them opens the entry
 * at its keys; open, they're edited where they are.
 */
function TitleCell({
  store,
  path,
  entry,
  title,
  uid,
  idPrefix,
  open,
  onKeys,
  badges
}: LorebookEntryContext & { uid: number; idPrefix: string; open: boolean; onKeys: () => void; badges?: ReactNode }) {
  const titlePath = [...path, "comment"]
  const text = useText(store, titlePath)
  const highlights = useSearchHighlights(store, titlePath)
  const match = useSearchMatch(titlePath)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!match) return
    const frame = requestAnimationFrame(() => {
      input.current?.focus()
      input.current?.setSelectionRange(match.at, match.at + match.length)
    })
    return () => cancelAnimationFrame(frame)
  }, [match])
  const keys = entry.keys.join(", ")
  const noKeys = entry.constant
    ? "No keys · always included"
    : entry.vectorized
      ? "No keys · by similarity"
      : "No keys · never matched"
  return (
    <div className="flex min-w-0 flex-col">
      <SearchHighlights value={text} ranges={highlights}>
        <Input
          ref={input}
          id={`${idPrefix}-title-${uid}`}
          aria-label={`Title of ${title}`}
          placeholder="Untitled entry"
          className="h-8! px-2! font-medium"
          value={text}
          onChange={(event) => store.setText(titlePath, event.currentTarget.value)}
          onBlur={() => void store.save(JSON.stringify(titlePath))}
        />
      </SearchHighlights>
      {open ? (
        <KeysLine
          store={store}
          path={[...path, "keys"]}
          id={`${idPrefix}-keys-${uid}`}
          empty={noKeys}
          badges={badges}
        />
      ) : (
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
          <Tooltip label="Its primary keys: one appearing in the chat sends it. Click to open the entry at them.">
            <button
              type="button"
              onClick={onKeys}
              data-layout-name
              className="max-w-full min-w-0 truncate rounded-sm px-2 text-left text-xs text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-focus"
              aria-label={`Keys of ${title}: ${keys || "none"}. Open the entry to edit them.`}
            >
              {keys || noKeys}
            </button>
          </Tooltip>
          {badges}
        </div>
      )}
    </div>
  )
}

/** A short fact about an entry beside its keys, explained on hover. */
function Chip({ label, hint, tone = "muted" }: { label: string; hint: string; tone?: "muted" | "accent" }) {
  return (
    <Tooltip label={hint}>
      <span
        className={`inline-flex h-5 max-w-full shrink-0 items-center truncate rounded-full border px-1.5 text-[0.6875rem] leading-none ${
          tone === "accent" ? "border-accent/40 text-accent" : "border-border text-muted"
        }`}
      >
        {label}
      </span>
    </Tooltip>
  )
}

/**
 * The essentials a compact header shows (owner, 2026-11-01: "minimal and/or clever"): a strategy
 * that isn't the usual key match, where it goes (with its depth and, if not system, its role),
 * a trigger % that isn't 100, and secondary keys only when they're used. Order, matching,
 * groups, recursion and timing wait in the entry's Settings.
 */
function EntryBadges({ entry }: { entry: LorebookEntry }) {
  const position = POSITIONS.find((item) => item.value === positionValue(entry))
  const chips: Array<ReactNode> = []
  if (entry.constant) chips.push(<Chip key="s" label="Constant" tone="accent" hint={EXPLAIN.constant} />)
  else if (entry.vectorized) chips.push(<Chip key="s" label="Vector" tone="accent" hint={EXPLAIN.vectorized} />)
  if (position)
    chips.push(
      <Chip
        key="p"
        label={
          entry.position === "at_depth"
            ? `@D ${entry.depth}${entry.role === "system" ? "" : ` ${entry.role}`}`
            : position.short
        }
        hint={`${position.label}: ${position.description} ${EXPLAIN.position}`}
      />
    )
  if (entry.use_probability && entry.probability < 100)
    chips.push(<Chip key="t" label={`${entry.probability}%`} hint={EXPLAIN.probability} />)
  if (entry.selective && entry.secondary_keys.length > 0)
    chips.push(
      <Chip
        key="k"
        label={`${entry.selective_logic.replace("_", " ").toUpperCase()}: ${entry.secondary_keys.join(", ")}`}
        hint={EXPLAIN.selective_logic}
      />
    )
  return chips.length > 0 ? <>{chips}</> : null
}

/**
 * A row's ⋯ menu. A plain button until first used, then the menu, mounted open: hundreds of
 * rows each holding a menu would make scrolling slow.
 */
function RowActions({
  context,
  actions,
  onPick
}: {
  context: LorebookEntryContext
  actions: ReadonlyArray<LorebookEntryAction>
  onPick: (action: LorebookEntryAction) => void
}) {
  const [mounted, setMounted] = useState(false)
  const label = `More for ${context.title}`
  const button = (
    <Tooltip label="Opens actions for this lorebook entry.">
      <button
        type="button"
        aria-label={label}
        title={label}
        className={iconButtonClass()}
        onClick={() => setMounted(true)}
      >
        <Icon name="more" />
      </button>
    </Tooltip>
  )
  if (!mounted) return button
  return (
    <Menu
      hint="Opens actions for this lorebook entry."
      label={`Actions for ${context.title}`}
      defaultOpen
      onOpenChange={(open) => !open && setMounted(false)}
      trigger={<button type="button" aria-label={label} className={iconButtonClass()} />}
    >
      {actions.map((action, index) => (
        <span key={action.id} className="contents">
          {action.tone === "danger" && index > 0 && <MenuSeparator />}
          <MenuItem
            {...(action.tone ? { tone: action.tone } : {})}
            {...(action.icon ? { icon: action.icon } : {})}
            description={action.description}
            onClick={() => onPick(action)}
          >
            {action.label}
          </MenuItem>
        </span>
      ))}
    </Menu>
  )
}

interface RowProps {
  store: EditorStore
  root: FieldPath
  uid: number
  idPrefix: string
  open: boolean
  /** Its settings are open. */
  settings: boolean
  wide: boolean
  /** A compact header (the side panel, a narrow screen): badges, and the columns in Settings. */
  compact: boolean
  panel: boolean
  card: boolean
  template: string
  columns: ReadonlyArray<LorebookColumn>
  actions: ReadonlyArray<LorebookEntryAction>
  selected: boolean
  onSelect: (uid: number, selected: boolean) => void
  onToggle: (uid: number, open: boolean, focus?: "keys") => void
  onSettings: (uid: number, open: boolean) => void
  onAction: (uid: number, action: LorebookEntryAction) => void
}

/** The row's columns, labelled, where its header doesn't show them: in the entry's Settings. */
function Essentials({ columns, context }: { columns: ReadonlyArray<LorebookColumn>; context: LorebookEntryContext }) {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-2">
      {columns.map((column) => (
        <div key={column.id} className="flex min-w-0 flex-col gap-0.5 text-xs text-muted">
          <span className="flex items-center gap-1">
            {column.header}
            {column.description && <AboutHint heading={column.header}>{column.description}</AboutHint>}
          </span>
          <span style={{ width: column.width }} className="block text-sm text-text">
            <column.cell {...context} />
          </span>
        </div>
      ))}
    </div>
  )
}

const EntryRow = memo(function EntryRow({
  store,
  root,
  uid,
  idPrefix,
  open,
  settings,
  wide,
  compact,
  panel,
  card,
  template,
  columns,
  actions,
  selected,
  onSelect,
  onSettings,
  onToggle,
  onAction
}: RowProps) {
  const path = entryPath(root, uid)
  const entry = useValue<LorebookEntry | undefined>(store, path)
  const typed = useText(store, [...path, "comment"])
  if (!entry) return null
  const title = typed || "Untitled entry"
  const context: LorebookEntryContext = { store, root, entry, path, title }
  const toggleLabel = open ? `Close ${title}` : `Open ${title}`
  // The whole header opens and closes the entry (owner, 2026-11-02), as a preset prompt's does;
  // its controls (title, keys, switch, checkbox, buttons, cells) keep their own clicks. The
  // arrow stays the keyboard's way to it.
  const headerClick = (event: MouseEvent<HTMLDivElement>) => {
    // A click in a popup the header opened (its ⋯ menu's Duplicate) reaches it through React's
    // portal, not the page: it isn't a click on the header.
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return
    if (ownClick(event.target, event.currentTarget)) return
    if (window.getSelection()?.toString()) return
    onToggle(uid, !open)
  }
  const chevron = (
    <Tooltip label={open ? "Close the entry" : "Open the entry: its text, with its keys to edit"}>
      <button
        type="button"
        aria-label={toggleLabel}
        aria-expanded={open}
        className={iconButtonClass()}
        onClick={() => onToggle(uid, !open)}
      >
        <Icon
          name="down"
          className={`transition-transform motion-reduce:transition-none ${open ? "" : "-rotate-90"}`}
        />
      </button>
    </Tooltip>
  )
  // Explained on hover and focus only: a phone would otherwise repeat it under every entry.
  const enabled = (
    <Tooltip label={EXPLAIN.enabled}>
      <span className="inline-flex">
        <Switch
          labelHidden
          checked={entry.enabled}
          onCheckedChange={(next) => store.setValue([...path, "enabled"], next)}
        >
          <span className="sr-only">{`${title} enabled`}</span>
        </Switch>
      </span>
    </Tooltip>
  )
  const select = (
    <Tooltip label="Selects the entry, to edit several entries at once.">
      <span className={`inline-flex w-4 shrink-0 items-center justify-center ${compact ? "mt-1.5" : ""}`}>
        <Checkbox labelHidden checked={selected} onCheckedChange={(next) => onSelect(uid, next)}>
          {`Select ${title}`}
        </Checkbox>
      </span>
    </Tooltip>
  )
  const titleCell = (
    <TitleCell
      {...context}
      uid={uid}
      idPrefix={idPrefix}
      open={open}
      onKeys={() => onToggle(uid, true, "keys")}
      badges={compact ? <EntryBadges entry={entry} /> : undefined}
    />
  )
  const menu = <RowActions context={context} actions={actions} onPick={(action) => onAction(uid, action)} />
  // Like a preset prompt's options button: an opened entry's settings, above its text.
  const settingsToggle = open && (
    <BlockOptionsToggle
      open={settings}
      onToggle={() => onSettings(uid, !settings)}
      label={`Settings of ${title}`}
      hint={
        settings ? "Click to hide the entry's settings" : "Click to show the entry's settings: inclusion and placement"
      }
    />
  )
  return (
    <div
      {...(open ? { role: "group", "aria-label": `Lorebook entry ${uid}` } : {})}
      className={`border-b border-border py-2 ${entry.enabled ? "" : "[&_input]:text-muted"} ${open ? "bg-surface" : ""} ${selected ? "bg-accent/5" : ""}`}
    >
      {!compact ? (
        <div
          data-entry-header
          onClick={headerClick}
          className={`grid cursor-pointer items-start gap-2 ps-2 ${rowActionInsetClass} [--row-action-inset:1rem]`}
          style={{ gridTemplateColumns: template }}
        >
          <div className="mt-0.5 flex items-center gap-2">
            {select}
            {chevron}
            <span className="mt-1">{enabled}</span>
          </div>
          {titleCell}
          {columns.map((column) => (
            <div key={column.id} className="min-w-0">
              <column.cell {...context} />
            </div>
          ))}
          <div className="flex gap-2">
            {settingsToggle}
            {menu}
          </div>
        </div>
      ) : (
        <div
          data-entry-header
          onClick={headerClick}
          className={`flex cursor-pointer items-start gap-2 ps-2 ${rowActionInsetClass} [--row-action-inset:1rem]`}
        >
          {select}
          {chevron}
          <span className="mt-1.5">{enabled}</span>
          <div className="min-w-0 flex-1">{titleCell}</div>
          <div className="flex shrink-0 gap-2">
            {settingsToggle}
            {menu}
          </div>
        </div>
      )}
      {open && (
        <div className="px-2 pt-2 pb-2 sm:px-3">
          <EntryDetails
            store={store}
            root={root}
            uid={uid}
            wide={wide && !compact}
            compact={compact}
            card={card}
            settings={settings}
            essentials={compact ? <Essentials columns={columns} context={context} /> : undefined}
            essentialsAlways={compact && !panel}
          />
        </div>
      )}
    </div>
  )
})

/**
 * The rows in view, positioned by the virtualizer. The virtualizer is a mutable instance the
 * compiler can't memoize, so it lives here, apart from the table's memoized callbacks.
 */
function Rows({
  uids,
  scroller,
  margin,
  focus,
  onFocused,
  searching,
  row,
  opened,
  settings,
  selected
}: {
  uids: ReadonlyArray<number>
  scroller: HTMLElement | null
  margin: number
  focus: Focus | null
  onFocused: () => void
  /** A search visit focuses its own field. */
  searching: boolean
  row: Omit<RowProps, "uid" | "open" | "settings" | "selected">
  opened: ReadonlySet<number>
  /** The opened entries whose settings are open. */
  settings: ReadonlySet<number>
  selected: ReadonlySet<number>
}) {
  "use no memo"
  // URL setters change with their target. Keep row actions stable while calling the latest
  // table handlers, so a focus/expansion update renders only the rows it changes.
  const handlers = useRef(row)
  useLayoutEffect(() => {
    handlers.current = row
  })
  const callbacks = useMemo<Pick<RowProps, "onSelect" | "onToggle" | "onSettings" | "onAction">>(
    () => ({
      onSelect: (uid, selected) => handlers.current.onSelect(uid, selected),
      onToggle: (uid, open, at) => handlers.current.onToggle(uid, open, at),
      onSettings: (uid, open) => handlers.current.onSettings(uid, open),
      onAction: (uid, action) => handlers.current.onAction(uid, action)
    }),
    []
  )
  // eslint-disable-next-line react-hooks/incompatible-library -- mutable instance; memoization is disabled above
  const virtualizer = useVirtualizer({
    count: uids.length,
    getScrollElement: () => scroller,
    estimateSize: () => (row.compact ? 66 : 63),
    overscan: 10,
    scrollMargin: margin,
    getItemKey: (index) => uids[index]!
  })
  // A revealed entry (added, duplicated, a search visit), then focus where it was opened at.
  // It scrolls only if its header or that field isn't in view (owner, 2026-11-02): an entry
  // added at the top usually is. One the list hasn't rendered is scrolled to first.
  useEffect(() => {
    if (!focus) return
    const index = uids.indexOf(focus.uid)
    const titleId = `${row.idPrefix}-title-${focus.uid}`
    if (index >= 0 && document.getElementById(titleId) === null) virtualizer.scrollToIndex(index, { align: "start" })
    let frame = 0
    let tries = 0
    const settle = () => {
      const field = document.getElementById(focus.at === "keys" ? `${row.idPrefix}-keys-${focus.uid}` : titleId)
      const header = document.getElementById(titleId)?.closest<HTMLElement>("[data-entry-header]")
      // Rendered a frame or two after the virtualizer scrolled.
      if (!header && ++tries < 4) return void (frame = requestAnimationFrame(settle))
      // An added entry: wholly in view and flashed (revealAdded); otherwise only if hidden.
      const item = header?.closest<HTMLElement>("[role=listitem]")
      if (focus.added && item)
        revealAdded(item.firstElementChild instanceof HTMLElement ? item.firstElementChild : item)
      else if (header) {
        revealIfHidden(header, [field])
        if (focus.landed && item)
          flashItem(item.firstElementChild instanceof HTMLElement ? item.firstElementChild : item)
      }
      if (!searching) field?.focus({ preventScroll: true })
      onFocused()
    }
    frame = requestAnimationFrame(settle)
    return () => cancelAnimationFrame(frame)
  }, [focus, uids, virtualizer, searching, onFocused, row.idPrefix])
  return (
    <div
      role="list"
      aria-label="Entries"
      className="relative [contain:strict]"
      style={{ height: virtualizer.getTotalSize() }}
    >
      {virtualizer.getVirtualItems().map((item) => (
        <div
          key={item.key}
          role="listitem"
          data-index={item.index}
          ref={virtualizer.measureElement}
          className="absolute top-0 left-0 w-full [contain:layout_style]"
          style={{ transform: `translateY(${item.start - margin}px)` }}
        >
          <EntryRow
            {...row}
            {...callbacks}
            uid={uids[item.index]!}
            open={opened.has(uids[item.index]!)}
            settings={settings.has(uids[item.index]!)}
            selected={selected.has(uids[item.index]!)}
          />
        </div>
      ))}
    </div>
  )
}

/** Entries removed as a draft, with the way back until the book is saved. */
function Removed({ store, root, uids }: { store: EditorStore; root: FieldPath; uids: ReadonlyArray<number> }) {
  if (uids.length === 0) return null
  const saved = (getAt(store.head, [...root, "entries"]) ?? []) as ReadonlyArray<LorebookEntry>
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border px-3 py-2 text-sm"
    >
      <span className="text-muted">Deleted, until you save:</span>
      {uids.map((uid) => {
        const title = saved.find((entry) => entry.uid === uid)?.comment || "Untitled entry"
        return (
          <span key={uid} className="inline-flex items-center gap-1">
            <span className="[overflow-wrap:anywhere]">{title}</span>
            <Button
              variant="ghost"
              className="h-7! px-2!"
              aria-label={`Restore ${title}`}
              hint="Brings the entry back as it was saved."
              onClick={() => void store.discard(valueField(entryPath(root, uid)))}
            >
              Restore
            </Button>
          </span>
        )
      })}
    </div>
  )
}

/** The entries whose fields have changes: dirty drafts under `root`'s entries. */
const changedUids = (store: EditorStore, root: FieldPath) =>
  new Set(
    store.dirtyFields().flatMap((key) => {
      const path = parseField(key)?.path
      if (!path || path.length <= root.length + 1 || path[root.length] !== "entries") return []
      const uid = uidOf(path[root.length + 1])
      return uid === null ? [] : [uid]
    })
  )

export function LorebookTable(props: {
  store: EditorStore
  root: FieldPath
  book: LorebookDoc
  /** An entry added before the table showed (a card's first, which makes its book): shown open. */
  added?: number | null
  /** The side panel's narrow column: compact headers, the toolbar folded tighter. */
  panel?: boolean
  /** The editing row's controls after the save cluster (the panel's Search and replace). */
  tools?: ReactNode
  /** What `tools` open, under the editing row (the Search and replace panel). */
  toolPanel?: ReactNode
  /** Deletes this standalone lorebook to the bin (panel editor's All entries menu). */
  onDeleteBook?: () => void
  /** The save cluster, beside Add entry in the editing row (DESIGN §10.1). */
}) {
  // Parameter defaults currently make React Compiler skip this table and its row callbacks.
  const { store, book, tools, toolPanel, onDeleteBook } = props
  // Some callers recreate this path during URL navigation; equal paths must keep row props stable.
  const rootKey = JSON.stringify(props.root)
  const root = useMemo(() => JSON.parse(rootKey) as FieldPath, [rootKey])
  const added = props.added ?? null
  const panel = props.panel ?? false
  // Both editors can render the same entry UID at once; focus must stay in this table.
  const idPrefix = useId()
  const columns = useRegistry(lorebookColumns)
  const sorts = useRegistry(lorebookSorts)
  const actions = useRegistry(lorebookEntryActions)
  const card = useEditorKind(store) === "card"
  const scope = entriesScope(store.refId, root)
  const [query, changeQuery] = usePlaceParam(`${scope}:q`, "")
  const setQuery = (next: string) => changeQuery(next, true)
  const [enabled, changeEnabled] = usePlaceParam<EnabledFilter>(`${scope}:show`, "all", ["all", "on", "off"])
  const setEnabled = (next: EnabledFilter) => changeEnabled(next, true)
  const [sortId, changeSort] = usePlaceParam(
    `${scope}:sort`,
    "order",
    sorts.map((s) => s.id)
  )
  const setSortId = (next: string) => changeSort(next, true)
  // A URL target belongs to its view: restoring it must not open or focus the other editor.
  const entryScope = panel ? `${scope}:panel` : scope
  const [entryKey, setEntryKey] = usePlaceParam(`${entryScope}:entry`, "")
  const entry = entryKey === "" ? null : Number(entryKey)
  const enteredHere = useRef<number | null>(null)
  const bookUids = useMemo(() => book.entries.map((e) => e.uid), [book.entries])
  const liveUidSet = useMemo(() => new Set(bookUids), [bookUids])
  usePlaceNotice(entry !== null && !liveUidSet.has(entry) ? "This entry is no longer in the lorebook." : null)
  const [opened, setOpened] = useOpenEntries(entryScope, added, bookUids)
  // Opened entries whose settings are open too: closed again with the page.
  const [settings, setSettings] = useState<ReadonlySet<number>>(EMPTY)
  const showSettings = (uid: number, open: boolean) =>
    setSettings((set) => {
      const next = new Set(set)
      if (open) next.add(uid)
      else next.delete(uid)
      return next
    })
  // Entries just added or duplicated lead the table, newest first, until the search, filter
  // or sort changes: a second one doesn't push the first away to its sorted place.
  const [pinned, setPinned] = useState<ReadonlyArray<number>>(added === null ? [] : [added])
  const [focus, setFocus] = useState<Focus | null>(added === null ? null : { uid: added, at: "title", added: true })
  const [dialog, setDialog] = useState<{ uid: number; action: ComponentType<LorebookActionProps> } | null>(null)
  // The selected entries, for editing several at once.
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set())
  // Editing several at once is URL state with the entries it edits, so a reload opens it again on them.
  const [massEdit, setMassEdit] = useOpenChoice(`mass-edit:${store.refId}:${root.join("/")}:`)
  const massSelection =
    massEdit === null
      ? []
      : [
          ...new Set(
            massEdit
              .split(",")
              .filter((uid) => uid.trim() !== "")
              .map(Number)
              .filter(Number.isInteger)
          )
        ]
  const massUids = massSelection.filter((uid) => liveUidSet.has(uid))
  const sort = sorts.find((s) => s.id === sortId) ?? sorts[0]

  // The order is worked out when what decides it changes, not on every edit.
  const signature = bookUids.join(",")
  const orderKey = JSON.stringify([signature, query, enabled, sort?.id, pinned])
  const arrange = () => {
    const changed = changedUids(store, root)
    const hasDrafts = store.hasTextDrafts()
    return arrangeEntries(book.entries, {
      query,
      enabled,
      sort,
      pinned,
      facts: (entry, index) => {
        const comment = typeof entry.comment === "string" ? entry.comment : ""
        const content = typeof entry.content === "string" ? entry.content : ""
        if (!hasDrafts) {
          return {
            index,
            title: comment,
            content,
            changed: changed.has(entry.uid)
          }
        }
        const path = entryPath(root, entry.uid)
        return {
          index,
          title: store.textDraft([...path, "comment"]) ?? comment,
          content: store.textDraft([...path, "content"]) ?? content,
          changed: changed.has(entry.uid)
        }
      }
    })
  }
  const [arranged, setArranged] = useState(() => ({ key: orderKey, uids: arrange() }))
  let uids = arranged.uids
  if (arranged.key !== orderKey) {
    uids = arrange()
    setArranged({ key: orderKey, uids })
  }

  // A search visit to an entry: everything shown again, the entry open and scrolled to.
  const match = useContext(SearchNavigation)
  // Read the current table without replaying a visit on edits or folds. Effect events also
  // avoid dependency suppressions, which disable compilation for the entire table.
  const restoreMatch = useEffectEvent(() => {
    if (!match) return
    const frame = requestAnimationFrame(() => {
      const at = JSON.stringify(match.path.slice(0, root.length + 1)) === JSON.stringify([...root, "entries"])
      const uid = at ? uidOf(match.path[root.length + 1]) : null
      if (uid !== null) {
        enteredHere.current = uid
        setEntryKey(String(uid), true)
        setQuery("")
        setEnabled("all")
        setOpened((set) => new Set(set).add(uid))
        if (!SHOWN.has(String(match.path[root.length + 2]))) showSettings(uid, true)
        setFocus({ uid, at: "title" })
      }
    })
    return () => cancelAnimationFrame(frame)
  })
  // Only a new search visit restores the match; edits and folds must not replay it.
  useEffect(() => restoreMatch(), [match])
  const restoreEntry = useEffectEvent(() => {
    const local = enteredHere.current
    enteredHere.current = null
    if (entry === local || entry === null || !liveUidSet.has(entry)) return
    const frame = requestAnimationFrame(() => {
      setOpened((set) => new Set(set).add(entry))
      // The URL's entry, from a link or a reload: shown where it is, flashed.
      setFocus({ uid: entry, at: "title", landed: true })
    })
    return () => cancelAnimationFrame(frame)
  })
  // Restore only a new URL target, not each edit or fold of that entry.
  useEffect(() => restoreEntry(), [entry])

  // Measured, so the chat's narrow editor overlay gets the narrow layout too.
  const list = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  const [margin, setMargin] = useState(0)
  useLayoutEffect(() => {
    const element = list.current
    if (!element) return
    const scroll = scrollParent(element)
    setScroller(scroll)
    const measure = () => {
      setWidth(element.offsetWidth)
      if (scroll) setMargin(element.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (scroll?.firstElementChild) observer.observe(scroll.firstElementChild)
    measure()
    return () => observer.disconnect()
  }, [])
  const wide = width === 0 ? !panel : width >= WIDE
  const compact = panel || !wide
  const template = `6.25rem minmax(10rem,1fr) ${columns.map((column) => column.width).join(" ")} 4.5rem`

  const toggle = (uid: number, open: boolean, at?: "keys") => {
    enteredHere.current = open ? uid : null
    setEntryKey(open ? String(uid) : "", true)
    setOpened((set) => {
      const next = new Set(set)
      if (open) next.add(uid)
      else next.delete(uid)
      return next
    })
    if (at) setFocus({ uid, at })
  }
  const reveal = (uid: number) => {
    enteredHere.current = uid
    setEntryKey(String(uid), true)
    setQuery("")
    setEnabled("all")
    setPinned((list) => [uid, ...list.filter((other) => other !== uid)])
    setOpened((set) => new Set(set).add(uid))
    setFocus({ uid, at: "title", added: true })
  }
  const runAction = (uid: number, action: LorebookEntryAction) => {
    const path = entryPath(root, uid)
    const entry = store.value(path) as LorebookEntry | undefined
    if (!entry) return
    if (action.dialog) return setDialog({ uid, action: action.dialog })
    const title = store.text([...path, "comment"]) || "Untitled entry"
    action.run?.({ store, root, entry, path, title, book: store.value(root) as LorebookDoc, reveal })
  }
  const select = (uid: number, next: boolean) =>
    setSelected((set) => {
      const copy = new Set(set)
      if (next) copy.add(uid)
      else copy.delete(uid)
      return copy
    })
  /** Every entry's own switch at once: the book itself stays on (owner, 2026-11-01). */
  const switchAll = (on: boolean) => {
    const edits = enableAllEdits(store, root, on)
    const count = new Set(edits.map((edit) => String(edit.path.at(-2)))).size
    applyMassChange(
      store,
      `${on ? "Enabled" : "Disabled"} ${count === book.entries.length ? "all " : ""}${entriesLabel(count)}`,
      edits
    )
  }

  const savedUids = ((getAt(store.head, [...root, "entries"]) ?? []) as ReadonlyArray<LorebookEntry>).map(
    (entry) => entry.uid
  )
  const removed = savedUids.filter((uid) => !liveUidSet.has(uid))
  const dialogEntry = dialog ? book.entries.find((entry) => entry.uid === dialog.uid) : undefined
  const filtered = query.trim() !== "" || enabled !== "all"
  const live = book.entries.filter((entry) => selected.has(entry.uid)).map((entry) => entry.uid)
  const small = panel ? "h-8! px-2!" : "h-8! px-2.5!"

  const shownSelected = uids.filter((uid) => selected.has(uid)).length
  const allShown = uids.length > 0 && shownSelected === uids.length
  const anyOpen = uids.some((uid) => opened.has(uid))
  // The standard checkbox over the rows' checkboxes (owner, 2026-11-02): all of the entries
  // shown, none, or indeterminate while some are selected.
  const selectAll = (
    <Tooltip label={allShown ? "Clears the selection of the entries shown." : "Selects every entry shown."}>
      <span className="inline-flex h-6 w-4 shrink-0 items-center justify-center">
        <Checkbox
          labelHidden
          checked={allShown}
          indeterminate={shownSelected > 0 && !allShown}
          disabled={uids.length === 0}
          onCheckedChange={() =>
            setSelected((set) => {
              if (!allShown) return new Set([...set, ...uids])
              const shownSet = new Set(uids)
              return new Set([...set].filter((uid) => !shownSet.has(uid)))
            })
          }
        >
          Select all entries shown
        </Checkbox>
      </span>
    </Tooltip>
  )
  const selection = live.length > 0 && (
    <span className="flex min-w-0 items-center gap-2">
      <span role="status" className="truncate text-xs font-medium text-text">
        {live.length.toLocaleString()} selected
      </span>
      <Button
        variant="primary"
        className="h-6! px-2! text-xs"
        hint="Edits the settings of every selected entry at once."
        onClick={() => setMassEdit(live.join(","))}
      >
        Edit {entriesLabel(live.length)}
      </Button>
    </span>
  )
  // The list's own actions, at the end of its header row.
  const listActions = (
    <div className="flex shrink-0 items-center justify-end gap-0.5">
      <IconButton
        label={anyOpen ? "Collapse all" : "Expand all"}
        hint={anyOpen ? "Click to collapse every entry to its one-line header." : "Click to expand every entry shown."}
        icon={anyOpen ? "collapseAll" : "expandAll"}
        disabled={uids.length === 0}
        className="size-7!"
        onClick={() => {
          // The "all" mode (later entries open too) only when every entry of the book is shown.
          if (!anyOpen) return setOpened((set) => new Set([...set, ...uids]), uids.length === bookUids.length)
          enteredHere.current = null
          setEntryKey("", true)
          setOpened(new Set())
        }}
      />
      <Menu
        label="All entries"
        hint="Enable or disable every entry."
        trigger={
          <Tooltip label="Opens actions for all lorebook entries.">
            <button type="button" aria-label="More for all entries" className={`${iconButtonClass()} size-7!`}>
              <Icon name="more" />
            </button>
          </Tooltip>
        }
      >
        <MenuItem
          disabled={book.entries.length === 0 || book.entries.every((entry) => entry.enabled)}
          description="Switches every entry on, the hidden ones too."
          onClick={() => switchAll(true)}
        >
          Enable all
        </MenuItem>
        <MenuItem
          disabled={book.entries.length === 0 || book.entries.every((entry) => !entry.enabled)}
          description="Switches every entry off, the hidden ones too. The book stays on."
          onClick={() => switchAll(false)}
        >
          Disable all
        </MenuItem>
        {root.length > 0 && (
          <>
            <MenuSeparator />
            <MenuItem
              icon="trash"
              tone="danger"
              description="Removes the embedded lorebook from this card once you save. Until then, Restore brings it back."
              onClick={() => void store.removeField(root)}
            >
              Remove lorebook
            </MenuItem>
          </>
        )}
        {root.length === 0 && onDeleteBook && (
          <>
            <MenuSeparator />
            <MenuItem
              icon="trash"
              tone="danger"
              description="Moves this lorebook to the bin. Undo or restore it from the bin."
              onClick={onDeleteBook}
            >
              Delete lorebook
            </MenuItem>
          </>
        )}
      </Menu>
    </div>
  )
  const count =
    filtered || card || panel
      ? filtered
        ? `${uids.length.toLocaleString()} of ${entriesLabel(book.entries.length)}`
        : entriesLabel(book.entries.length)
      : null
  const addButton = (
    <Button
      variant="primary"
      className={small}
      hint="Adds an empty entry at the top of the list, open, with its title ready to type."
      onClick={() => {
        const uid = addEntry(store, root, book)
        reveal(uid)
      }}
    >
      <Icon name="insert" />
      Add entry
    </Button>
  )
  // The editing row leads when it holds more than Add entry (the side panel's save cluster and
  // Search and replace); otherwise Add entry leads the filter row.
  const editingRow = tools !== undefined

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* Collapse order (DESIGN §1.3): the filter field takes its own line first, then Find and
          replace drops its label for its icon. Nothing else wraps. */}
      <div data-lorebook-toolbar className="@container flex min-w-0 flex-col gap-2">
        {editingRow && (
          <div role="toolbar" aria-label="Editing" className="flex min-w-0 items-center gap-1.5">
            {addButton}
            {tools && <div className="ml-auto flex shrink-0 items-center">{tools}</div>}
          </div>
        )}
        {toolPanel}
        <div role="group" aria-label="Filter entries" className="flex min-w-0 flex-wrap items-center gap-2">
          {!editingRow && addButton}
          {/* Show and the sort stay together; the sort narrows before anything wraps. */}
          <div className="flex min-w-0 items-center gap-2">
            <Segmented
              label="Show"
              value={enabled}
              onValueChange={(next) => {
                setPinned([])
                setEnabled(next)
              }}
              options={[
                { value: "all", label: "All", description: "Every entry." },
                { value: "on", label: "Enabled", description: "Only entries whose switch is on." },
                { value: "off", label: "Disabled", description: "Only entries whose switch is off." }
              ]}
            />
            <Tooltip label="The order the entries are listed in.">
              <div className="w-40 min-w-24 shrink">
                <Select
                  ariaLabel="Sort entries by"
                  items={sorts.map((s) => ({ value: s.id, label: s.label, description: s.description }))}
                  value={sort?.id ?? null}
                  onValueChange={(next) => {
                    setPinned([])
                    setSortId(next)
                  }}
                  {...(panel ? { className: "h-8!" } : {})}
                />
              </div>
            </Tooltip>
          </div>
          {/* Fills the rest of the row up to a bounded width; with less room than its own
              minimum it takes the next line, filling it up to the same bound. */}
          <div className="flex max-w-sm min-w-44 flex-1 items-start gap-1">
            <div className="relative min-w-0 flex-1">
              <Input
                type="search"
                aria-label="Filter by titles, keys and content"
                placeholder="Filter entries"
                className={`${panel ? "h-8!" : ""} ${count ? "pr-28!" : ""}`}
                value={query}
                onChange={(event) => {
                  setPinned([])
                  setQuery(event.currentTarget.value)
                }}
              />
              {count && (
                <span
                  role="status"
                  data-layout-overlay="The entry count sits inside the filter field's end"
                  className="pointer-events-none absolute inset-y-0 right-8 flex items-center text-xs text-muted"
                >
                  {count}
                </span>
              )}
            </div>
            <AboutHint heading="Filter entries">
              Shows only the entries whose title, keys or text have every word typed.
            </AboutHint>
          </div>
        </div>
        <Removed store={store} root={root} uids={removed} />
      </div>

      <div ref={list} className="min-w-0 rounded-lg border border-border bg-canvas">
        {/* The list's header: the select-all checkbox over the rows' checkboxes, the selection
            and its Edit, and the list's own actions at the end. One row whatever the width. */}
        {!compact ? (
          <div
            className="grid items-center gap-2 border-b border-border py-2 ps-2 pe-4 text-xs font-medium text-muted"
            style={{ gridTemplateColumns: template }}
          >
            <span className="flex items-center gap-1">
              {selectAll}
              <span aria-hidden="true" className="pl-9">
                On
              </span>
            </span>
            <span className="flex min-w-0 items-center pl-2">
              {selection || <span aria-hidden="true">Title · keys</span>}
            </span>
            {columns.map((column) => (
              <span key={column.id} className="flex items-center gap-1 pl-1">
                {column.header}
                {column.description && <AboutHint heading={column.header}>{column.description}</AboutHint>}
              </span>
            ))}
            {listActions}
          </div>
        ) : (
          <div className="flex items-center gap-1 border-b border-border py-2 ps-2 pe-4">
            {selectAll}
            <span className="flex min-w-0 flex-1 items-center pl-1">{selection}</span>
            {listActions}
          </div>
        )}
        {uids.length === 0 ? (
          <p className="p-4 text-sm text-muted">
            {book.entries.length === 0 ? "No entries yet." : "No entry matches."}
          </p>
        ) : (
          <Rows
            uids={uids}
            scroller={scroller}
            margin={margin}
            focus={focus}
            onFocused={() => setFocus(null)}
            searching={match !== null}
            row={{
              idPrefix,
              store,
              root,
              wide,
              compact,
              panel,
              card,
              template,
              columns,
              actions,
              onSelect: select,
              onToggle: toggle,
              onSettings: showSettings,
              onAction: runAction
            }}
            opened={opened}
            settings={settings}
            selected={selected}
          />
        )}
      </div>

      {dialog && dialogEntry && (
        <dialog.action
          store={store}
          root={root}
          entry={dialogEntry}
          path={entryPath(root, dialog.uid)}
          title={store.text([...entryPath(root, dialog.uid), "comment"]) || "Untitled entry"}
          book={store.value(root) as LorebookDoc}
          onClose={() => setDialog(null)}
        />
      )}
      {massEdit !== null && (
        <MassEditDialog
          store={store}
          root={root}
          selection={[...massSelection].sort((a, b) => a - b).join(",")}
          uids={massUids}
          onClose={() => setMassEdit(null)}
        />
      )}
    </div>
  )
}

const EMPTY: ReadonlySet<number> = new Set()
