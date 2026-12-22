// The Functions panel (spec/JAVASCRIPT.md §9): this chat's stored functions and the user's
// library, a searchable list beside the function that's open. On a narrow screen one takes the
// other's place. It fills its container's height; what's open is its host's to keep (index.tsx).
import type { NoteAgent } from "@dreamspan/shared/noteAudience.ts"
import { useEffect, useMemo, useRef, useState } from "react"
import { useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Loading } from "../../ui/Spinner.tsx"
import { EmptyState } from "../../ui/Surface.tsx"
import { TabRow } from "../../ui/Tabs.tsx"
import type { ChatSession } from "../chat/session.ts"
import { type FunctionsContext, useBranch, useFunctionChanges } from "./data.ts"
import { FunctionDetail } from "./FunctionDetail.tsx"
import { FunctionList } from "./FunctionList.tsx"
import { type FunctionsPlace, formatPlace } from "./place.ts"

/** The list and the function side by side (the `lg:` classes below); else one takes the other's place. */
const sideBySide = () => typeof matchMedia === "function" && matchMedia("(min-width: 64rem)").matches

/** The row of `place`, once the list that was hidden has drawn it; until then, or without one, the list. */
const focusRow = (list: HTMLElement, place: string) => {
  const row = () =>
    [...list.querySelectorAll<HTMLElement>("[data-place]")].find((one) => one.dataset["place"] === place)
  const now = row()
  if (now) return now.focus()
  list.focus()
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (document.activeElement === list) row()?.focus()
    })
  )
}

export function FunctionsPanel({
  session,
  agent = null,
  place,
  onPlace
}: {
  /** The open chat; null shows the library alone. */
  session: ChatSession | null
  /** The workflow stage it's opened for: attaching starts with it chosen. */
  agent?: NoteAgent | null
  place: FunctionsPlace
  onPlace: (place: FunctionsPlace) => void
}) {
  const action = useAction()
  // The first render's: every one runs on the same connection, and reads shouldn't restart.
  const [run] = useState(() => action.run)
  const branch = useBranch(session)
  const [version, changed] = useFunctionChanges(session)
  const ctx = useMemo<FunctionsContext>(
    () => ({ run, branch, agent, version, changed }),
    [run, branch, agent, version, changed]
  )
  const view = session === null ? "library" : place.view
  const item = session === null && place.view === "chat" ? null : place.item
  const list = useRef<HTMLDivElement>(null)
  const detail = useRef<HTMLElement>(null)
  const shown = formatPlace({ view, item })
  const before = useRef({ shown, view, open: item !== null })
  useEffect(() => {
    const was = before.current
    if (was.shown === shown) return
    before.current = { shown, view, open: item !== null }
    // What had the focus was replaced: it goes to what took its place.
    if (sideBySide()) return
    if (item !== null) detail.current?.focus()
    else if (was.open && was.view === view && list.current) focusRow(list.current, was.shown)
  }, [shown, view, item])
  if (session !== null && branch === null) return <Loading label="Loading this chat…" />
  const open = (next: FunctionsPlace) => onPlace(next)
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col gap-3" data-functions-panel={view}>
      {branch && (
        <TabRow
          label="Which functions"
          value={view}
          onValueChange={(next) => open({ view: next, item: null })}
          tabs={[
            {
              value: "chat",
              label: branch.workshop ? "This workshop" : "This story",
              description: branch.workshop
                ? "What this workshop’s assistant can call at this point of this branch."
                : "What this story’s agents can call at this point of this branch."
            },
            { value: "library", label: "Library", description: "Your functions, to attach to any chat." }
          ]}
        />
      )}
      <div className="grid min-h-0 min-w-0 flex-1 gap-4 lg:grid-cols-[minmax(18rem,24rem)_minmax(0,1fr)]">
        <FunctionList
          // Its search and filter belong to the list they were made in.
          key={view}
          ref={list}
          ctx={ctx}
          view={view}
          selected={shown}
          onSelect={(next) => open({ view, item: next })}
          className={item === null ? "" : "max-lg:hidden"}
        />
        <section
          ref={detail}
          tabIndex={-1}
          aria-label="Function"
          className={`outline-none flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto lg:border-l lg:border-border lg:pl-4 ${item === null ? "max-lg:hidden" : ""}`}
        >
          {item === null ? (
            <EmptyState title="Pick a function to read or change it" />
          ) : (
            <>
              <Button
                variant="ghost"
                hint="Back to the list."
                className="self-start lg:hidden"
                onClick={() => open({ view, item: null })}
              >
                <Icon name="back" />
                All functions
              </Button>
              <FunctionDetail ctx={ctx} view={view} item={item} open={open} />
            </>
          )}
        </section>
      </div>
    </div>
  )
}
