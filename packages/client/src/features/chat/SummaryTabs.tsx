// What the chat shows where summaries stand in for older messages (owner, 2026-11-18, DESIGN
// §10.1): two tabs, Messages and Summaries, hanging from the line above them. Choosing one
// is this pane's own and the account's default for chats opened later (chatViewParams.ts).
// One bar (owner, 2026-11-30): it rests where the summarized part of the chat starts, sticks
// below the chat's header while that part scrolls under it and stops at its end (ChatPage.tsx
// `SummaryBar`). A switch keeps the reader's place (`onSwitch`), and each tab has a button that
// opens its view in the frame beside this one, so messages and summaries can sit side by side.
import { useRouter } from "@tanstack/react-router"
import { useEffect, useRef } from "react"
import { TabRow } from "../../ui/Tabs.tsx"
import { IconButton } from "../../ui/Tooltip.tsx"
import { useViewPrefs } from "../../ui/viewPrefs.ts"
import { openBeside, useCanOpenBeside } from "../workbench/OpenBeside.tsx"
import type { HistoryState } from "../workbench/store.ts"
import { useWorkbenchTab } from "../workbench/tab.tsx"
import { useSummariesInChat } from "./chatViewParams.ts"
import { SummaryStageSelect } from "./SummaryStage.tsx"

/** The bar's height, and the room the timeline keeps for it where the summarized part starts. */
export const SUMMARY_BAR_CLASS = "h-9"

type View = "messages" | "summaries"
const TABS = [
  {
    value: "messages",
    label: "Messages",
    description: "Show the messages as they were written. Chats you open next start the same way.",
    beside: "Show the messages in the frame beside this one."
  },
  {
    value: "summaries",
    label: "Summaries",
    description:
      "Show the summaries the model reads in place of older messages; each opens to its messages. Chats you open next start the same way.",
    beside: "Show the summaries in the frame beside this one."
  }
] as const

/**
 * The list is made again on a switch (ChatPage keys it by the mode), the bar with it, so the tab
 * a keyboard or pointer chose from is gone. The focus goes back to the tab now chosen, only
 * while the focus is nowhere (never one the reader has put somewhere else), only in the pane
 * chosen in, once, and not after a press anywhere since.
 */
let refocus: { pane: object; until: number; selector: string } | null = null
const TAB = '[role="tab"][aria-selected="true"]'
/** A press anywhere after the choice: the reader moved on, nothing takes the focus back. */
const forget = () => {
  refocus = null
  document.removeEventListener("pointerdown", forget, true)
}

/** This chat showing the one or the other in the frame beside: its URL, and the place it opens at. */
export interface Beside {
  readonly href: string
  readonly state: HistoryState
}

/** The workflow's agents with summaries of their own, and whose are shown (SummaryStage.tsx). */
export interface SummaryStages {
  readonly agents: ReadonlyArray<{ readonly id: string; readonly name: string }>
  readonly stage: string
  readonly onChoose: (stageId: string) => void
}

export function SummaryTabs({
  onSwitch,
  beside,
  stages
}: {
  /** Just before the switch to `summaries` (or back): notes where the list should land. */
  onSwitch?: ((summaries: boolean) => void) | undefined
  /** This chat showing `summaries` (or not) in the frame beside; null: none. */
  beside?: ((summaries: boolean) => Beside | null) | undefined
  /** Whose summaries, to choose at the bar's end; absent or no agents: only the Writer's exist. */
  stages?: SummaryStages | undefined
}) {
  const viewer = useViewPrefs()
  const [on, setOn] = useSummariesInChat()
  const root = useRef<HTMLDivElement>(null)
  // The pane's own router: a bar in another pane never takes the focus.
  const pane = useRouter()
  const tab = useWorkbenchTab()
  const wide = useCanOpenBeside()
  useEffect(() => {
    if (refocus?.pane !== pane || refocus.until < Date.now()) return
    // After a frame: the tabs learn their places in the row in effects of their own, and a tab
    // focused before that leaves the arrow keys nowhere to go from. The virtualizer may mount
    // the list, drop it and mount it again as it places it: the bar mounted last takes it.
    const timer = setTimeout(() =>
      requestAnimationFrame(() => {
        const lost = !document.activeElement || document.activeElement === document.body
        if (refocus?.pane !== pane || refocus.until < Date.now() || !lost || !root.current?.isConnected) return
        root.current.querySelector<HTMLElement>(refocus.selector)?.focus({ preventScroll: true })
        forget()
      })
    )
    return () => clearTimeout(timer)
  }, [pane])
  const choose = (value: View) => {
    if ((value === "summaries") === on) return
    if (root.current?.contains(document.activeElement)) {
      refocus = { pane, until: Date.now() + 2000, selector: TAB }
      // After this event's own press, if it was one.
      setTimeout(() => document.addEventListener("pointerdown", forget, true), 0)
    }
    onSwitch?.(value === "summaries")
    setOn(value === "summaries")
  }
  const openSide = (summaries: boolean) => {
    const place = beside?.(summaries)
    if (!place) return
    // Next to this chat's own frame, in the frame there if there's one; else split.
    if (tab) tab.store.openNextTo(tab.store.frameOf(tab.tabId), place.href, place.state)
    else openBeside(place.href)
  }
  const chooseStage = (stageId: string) => {
    // Another agent's summaries make the list again, as a switch of views does.
    refocus = { pane, until: Date.now() + 2000, selector: "[data-summary-stage] button" }
    setTimeout(() => document.addEventListener("pointerdown", forget, true), 0)
    stages?.onChoose(stageId)
  }
  // Only where frames fit side by side (a phone has one), and where the chat can say its URL.
  const side = wide && beside !== undefined
  return (
    <div ref={root} data-testid="summary-tabs" className="relative flex w-full text-sm">
      <TabRow
        label="Show in chat"
        hang="up"
        align="center"
        className="min-w-0 flex-1"
        tabs={TABS.map((t) => ({
          value: t.value,
          label: t.label,
          description: t.description,
          ...(side
            ? {
                after: (
                  <IconButton
                    icon="split-right"
                    label={`${t.label} beside`}
                    hint={t.beside}
                    data-beside={t.value}
                    className="size-7"
                    onClick={() => openSide(t.value === "summaries")}
                  />
                )
              }
            : {})
        }))}
        value={on ? "summaries" : "messages"}
        onValueChange={choose}
      />
      {stages !== undefined && stages.agents.length > 0 && (
        <div className="flex shrink-0 items-center border-t border-border pr-1">
          <SummaryStageSelect agents={stages.agents} stage={stages.stage} onChoose={chooseStage} />
        </div>
      )}
      {viewer.error && (
        // Under the bar, over what scrolls there: the bar keeps its height.
        <p role="alert" className="absolute inset-x-0 top-full rounded-md bg-canvas px-2 py-1 text-center text-danger">
          {viewer.error.message}
        </p>
      )}
    </div>
  )
}
