// The list of functions: grouped by purpose with counts, each group read as it's opened, or a
// search over names, groups and descriptions. Hundreds of rows mount only what's on screen.
import type { BranchFunction, LibraryFunction } from "@dreamspan/shared/functions.ts"
import { type ReactNode, type Ref, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { ErrorAlert } from "../../actions.tsx"
import { AutoLoadMore } from "../../ui/AutoLoadMore.tsx"
import { Button } from "../../ui/Button.tsx"
import { Input } from "../../ui/Field.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Loading } from "../../ui/Spinner.tsx"
import { Badge, EmptyState } from "../../ui/Surface.tsx"
import { WindowedList } from "../../ui/WindowedList.tsx"
import { agentName, type Branch, type FunctionsContext, useSettled } from "./data.ts"
import { FunctionPages, type ListAsk, type ListPage, listRows, openSections } from "./pages.ts"
import { type FunctionItem, type FunctionsPlace, formatPlace } from "./place.ts"
import { agentProblem, agentStanding } from "./reach.ts"
import type { ActionResult } from "../../actions.tsx"

type Listed = BranchFunction | LibraryFunction

const itemOf = (row: Listed): FunctionItem =>
  !("source" in row)
    ? { source: "library", functionId: row.functionId }
    : row.source === "local"
      ? { source: "local", name: row.name }
      : { source: "attached", name: row.name, agent: row.agent }
const rowKey = (row: Listed) => {
  const item = itemOf(row)
  return formatPlace({ view: item.source === "library" ? "library" : "chat", item })
}

type RowBadge = { readonly text: string; readonly tone?: "accent" }
/** What a row says beside its name: where it comes from, whom it's for, and a newer revision. */
const rowBadges = (row: Listed, branch: Branch | null): ReadonlyArray<RowBadge> =>
  !("source" in row)
    ? []
    : [
        ...(row.source === "attached" ? [{ text: "Library" }] : []),
        ...(row.agent === null ? [] : [{ text: agentName(branch, row.agent) }]),
        ...(row.updateAvailable ? [{ text: "Update available", tone: "accent" as const }] : [])
      ]
/** Why calling it fails, or may. */
const rowWarning = (row: Listed, branch: Branch | null): string | null =>
  !("source" in row)
    ? null
    : row.blocked === "deleted"
      ? "Can’t be called: its library original was deleted."
      : row.blocked === "shadowed"
        ? "Can’t be called: an attached function has this name."
        : unreachable(row, branch)
          ? `${unreachable(row, branch)}.`
          : row.unresolved.length > 0
            ? `Not available: ${row.unresolved.join(", ")}`
            : null
/** Only what's known: a workflow that can't be read is said once, where one is picked. */
const unreachable = (row: BranchFunction, branch: Branch | null) => {
  const standing = agentStanding(branch, row.agent)
  return standing === "off" || standing === "elsewhere" ? agentProblem(standing)?.title : undefined
}

type Status = "active" | "archived" | "gone"
const statusOptions = (view: FunctionsPlace["view"]) => [
  { value: "active" as const, label: "Active", description: "Functions agents can call." },
  {
    value: "archived" as const,
    label: "Archived",
    description: "Put away: agents don’t see them, and they can be taken out again."
  },
  view === "chat"
    ? { value: "gone" as const, label: "Removed", description: "Removed from this branch. They can be restored." }
    : { value: "gone" as const, label: "Deleted", description: "Deleted from your library. They can be put back." }
]

const emptyText = (view: FunctionsPlace["view"], status: Status): { title: string; more?: string } =>
  status === "archived"
    ? { title: "Nothing is archived" }
    : status === "gone"
      ? { title: view === "chat" ? "Nothing was removed" : "Nothing was deleted" }
      : view === "chat"
        ? {
            title: "No functions yet",
            more: "Agents save functions here as they work. You can also write one, or attach one from your library."
          }
        : { title: "Your library has no functions", more: "Write one here, or publish one from a chat." }

export function FunctionList({
  ctx,
  view,
  selected,
  onSelect,
  className = "",
  ref
}: {
  ctx: FunctionsContext
  view: FunctionsPlace["view"]
  /** The open item's place, as `formatPlace` writes it. */
  selected: string
  onSelect: (item: FunctionItem) => void
  className?: string
  /** Takes the focus where no row does. */
  ref?: Ref<HTMLDivElement>
}) {
  const [status, setStatus] = useState<Status>("active")
  const [typed, setTyped] = useState("")
  const label = view === "chat" ? "Functions here" : "Library functions"
  const { run, branch } = ctx
  const read = (ask: ListAsk): Promise<ActionResult<ListPage<Listed>>> =>
    view === "library"
      ? run((client) => client("ListLibraryFunctions", { ...ask, status: status === "gone" ? "deleted" : status }))
      : run((client) =>
          client("ListBranchFunctions", { ...branch!.at, ...ask, status: status === "gone" ? "removed" : status })
        )
  const text = emptyText(view, status)
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="group"
      aria-label="List of functions"
      className={`flex min-h-0 min-w-0 flex-col gap-3 outline-none ${className}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Input
          type="search"
          aria-label="Search functions"
          placeholder="Search names, groups and descriptions"
          autoComplete="off"
          maxLength={200}
          value={typed}
          onChange={(event) => setTyped(event.currentTarget.value)}
          fullWidth
        />
        <Button
          hint={view === "chat" ? "Writes a function every agent of this chat can call." : "Writes a library function."}
          onClick={() => onSelect({ source: "new" })}
        >
          <Icon name="plus" />
          New
        </Button>
      </div>
      <Segmented
        label="Show"
        size="compact"
        inlineDescription={false}
        options={statusOptions(view)}
        value={status}
        onValueChange={setStatus}
      />
      <Pages
        // Another list: nothing read for the one before belongs in it.
        key={JSON.stringify([view, status, view === "chat" ? branch?.at : null])}
        branch={branch}
        read={read}
        version={ctx.version}
        query={useSettled(typed.trim(), 200)}
        label={label}
        selected={selected}
        onSelect={onSelect}
        empty={<EmptyState title={text.title}>{text.more && <p>{text.more}</p>}</EmptyState>}
      />
    </div>
  )
}

function Pages({
  branch,
  read,
  version,
  query,
  label,
  selected,
  onSelect,
  empty
}: {
  branch: Branch | null
  read: (ask: ListAsk) => Promise<ActionResult<ListPage<Listed>>>
  version: number
  query: string
  label: string
  selected: string
  onSelect: (item: FunctionItem) => void
  empty: ReactNode
}) {
  const [pages] = useState(() => new FunctionPages<Listed>(read, rowKey))
  const state = useSyncExternalStore(pages.subscribe, pages.snapshot)
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map())
  useEffect(() => void pages.refresh(), [pages, version])
  const sections = useMemo(() => openSections(state, query, toggled), [state, query, toggled])
  useEffect(() => {
    for (const section of sections) pages.show(section)
  }, [pages, sections])
  const rows = useMemo(() => listRows(state, query, toggled, rowKey), [state, query, toggled])
  const retry = (
    <Button variant="ghost" hint="Reads the list again." onClick={() => void pages.refresh()}>
      Try again
    </Button>
  )
  if (state.groups === null)
    return state.error ? (
      <ErrorAlert error={state.error} title="The functions couldn’t be read" actions={retry} />
    ) : (
      <Loading label="Loading functions…" />
    )
  return (
    <>
      <ErrorAlert error={state.error} title="This list may be out of date" actions={retry} />
      {state.total === 0 ? (
        empty
      ) : rows.length === 0 ? (
        <EmptyState title={`No functions match “${query}”`} />
      ) : (
        <WindowedList
          items={rows}
          itemKey={(row) => row.key}
          estimateSize={56}
          gap={false}
          role="group"
          aria-label={label}
          className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1"
          renderItem={(row) => {
            switch (row.kind) {
              case "group":
                return (
                  <button
                    type="button"
                    aria-expanded={row.open}
                    onClick={() => setToggled(new Map(toggled).set(JSON.stringify([row.group]), !row.open))}
                    className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-2 text-left text-sm font-medium text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-focus"
                  >
                    <Icon name={row.open ? "down" : "right"} size={14} className="shrink-0" />
                    <span className="min-w-0 truncate">{row.group ?? "Ungrouped"}</span>
                    <span className="shrink-0 text-xs font-normal tabular-nums">{row.count}</span>
                  </button>
                )
              case "item":
                return (
                  <FunctionRow row={row.item} branch={branch} selected={row.key === selected} onSelect={onSelect} />
                )
              case "loading":
                return (
                  <div className="px-2 py-1">
                    <Loading label="Loading functions…" />
                  </div>
                )
              case "error":
                return <ErrorAlert error={row.error} title="These couldn’t be read" actions={retry} />
              case "more":
                return (
                  <AutoLoadMore
                    hasMore
                    page={row.page}
                    pending={row.pending}
                    onLoad={() => void pages.more(row.section)}
                    label="more functions"
                  />
                )
            }
          }}
        />
      )}
    </>
  )
}

function FunctionRow({
  row,
  branch,
  selected,
  onSelect
}: {
  row: Listed
  branch: Branch | null
  selected: boolean
  onSelect: (item: FunctionItem) => void
}) {
  const warning = rowWarning(row, branch)
  return (
    <button
      type="button"
      data-function={row.name}
      data-place={rowKey(row)}
      aria-current={selected || undefined}
      onClick={() => onSelect(itemOf(row))}
      className="flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus aria-[current=true]:bg-surface-raised"
    >
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 font-mono font-medium [overflow-wrap:anywhere]">{row.name}</span>
        {rowBadges(row, branch).map(({ text, tone }) => (
          <Badge key={text} size="sm" {...(tone ? { tone } : {})}>
            {text}
          </Badge>
        ))}
      </span>
      {row.description !== "" && <span className="line-clamp-2 text-xs text-muted">{row.description}</span>}
      {warning && (
        <span className="flex items-start gap-1 text-xs text-warning">
          <Icon name="alert" size={14} className="shrink-0" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{warning}</span>
        </span>
      )}
    </button>
  )
}
