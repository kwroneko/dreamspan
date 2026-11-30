// Tabs: arrow keys move between them, and each panel is labelled by its tab.
import { Tabs as BaseTabs } from "@base-ui/react/tabs"
import type { ReactNode } from "react"
import { UnsavedDot, UnsavedScope, useUnsavedTabs } from "./UnsavedChanges.tsx"
import { Tooltip } from "./Tooltip.tsx"

export function Tabs<Value extends string>({
  tabs,
  value,
  onValueChange,
  onPointerActivate,
  label,
  fill = false,
  keepMounted = false,
  wrap = false,
  end,
  rowClassName = "",
  rowOverlay,
  panelClassName = ""
}: {
  tabs: ReadonlyArray<{
    readonly value: Value
    readonly label: string
    readonly panel: ReactNode
    readonly dirty?: boolean | undefined
    /** What the tab holds, in a tooltip on hover and focus. */
    readonly description?: string | undefined
  }>
  value: Value
  onValueChange: (value: Value) => void
  /** After a pointer clicks any tab, including the active one; keyboard focus stays on tabs. */
  onPointerActivate?: ((value: Value) => void) | undefined
  label: string
  /** Fills its container's height, the open panel scrolling inside it; the tabs wrap when narrow. */
  fill?: boolean | undefined
  /** Hidden panels stay mounted, keeping their state: text being typed, say. */
  keepMounted?: boolean | undefined
  /** Tighter tabs, for a narrow column. Every row of tabs wraps rather than run out of its column. */
  wrap?: boolean | undefined
  /** Beside the tabs, at the end of their row: a close button, say. */
  end?: ReactNode
  /** The row of tabs and `end`, placed by its user: kept in sight while scrolling, say. */
  rowClassName?: string
  /** Why the row may cover what scrolls under it (a sticky row), for the layout audit. */
  rowOverlay?: string | undefined
  /** Added to each panel: `flex flex-col` lets a scrolling list in it shrink with a bounded container. */
  panelClassName?: string
}) {
  const { tracker, dirty } = useUnsavedTabs()
  const list = (
    <BaseTabs.List
      aria-label={label}
      className={
        fill ? "flex min-w-0 flex-1 flex-wrap gap-0.5" : "flex min-w-0 flex-wrap gap-x-1 border-b border-border"
      }
    >
      {tabs.map((tab) => {
        const button = (
          <BaseTabs.Tab
            data-layout-audit-ignore="inset: Tabs meet their panel divider"
            key={tab.value}
            value={tab.value}
            data-unsaved={tab.dirty || dirty.has(tab.value) || undefined}
            aria-description={tab.dirty || dirty.has(tab.value) ? "Unsaved changes" : undefined}
            onClick={(event) => {
              if (event.detail > 0) onPointerActivate?.(tab.value)
            }}
            {...(tab.description ? {} : { title: tab.label })}
            // A long label (a card's full name) is cut short rather than running out of the panel.
            className={`relative ${fill ? "max-w-56 min-w-0 shrink-0 truncate px-1.5" : wrap ? "-mb-px px-2" : "-mb-px px-3"} rounded-t-md border-b-2 border-transparent py-1.5 text-sm whitespace-nowrap text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-focus data-active:border-accent data-active:text-text`}
          >
            {tab.label}
            {(tab.dirty || dirty.has(tab.value)) && <UnsavedDot />}
          </BaseTabs.Tab>
        )
        // What the tab holds, on hover and keyboard focus.
        return tab.description ? (
          <Tooltip key={tab.value} label={tab.description}>
            {button}
          </Tooltip>
        ) : (
          button
        )
      })}
    </BaseTabs.List>
  )
  return (
    <BaseTabs.Root
      value={value}
      onValueChange={(next) => onValueChange(next as Value)}
      className={`flex min-h-0 flex-col ${fill ? "flex-1" : "gap-2"}`}
    >
      {fill || end ? (
        <div
          data-layout-overlay={rowOverlay}
          className={`flex items-end gap-1 ${fill ? "border-b border-border px-2" : ""} ${rowClassName}`}
        >
          {list}
          {end}
        </div>
      ) : (
        list
      )}
      {tabs.map((tab) => (
        <BaseTabs.Panel
          key={tab.value}
          value={tab.value}
          keepMounted={keepMounted}
          className={`min-h-0 outline-none ${fill ? "flex-1 overflow-y-auto px-4 py-4" : ""} ${panelClassName}`}
        >
          <UnsavedScope tracker={tracker} tab={tab.value}>
            {tab.panel}
          </UnsavedScope>
        </BaseTabs.Panel>
      ))}
    </BaseTabs.Root>
  )
}

/**
 * A row of tabs with no panels of its own: choosing one changes what the content beside it
 * shows. `hang="down"` (the usual) sits on what follows, its line below and the chosen tab
 * marked at the bottom; `hang="up"` hangs from what is above it (owner, 2026-11-18: the chat's
 * Messages and Summaries tabs, "connected to the *top*"), its line on top, the chosen tab
 * marked there and joined to it. Arrow keys (Home and End to the ends) choose the next tab as they move to it.
 * A tab's `after` sits at its end, inside its marker, and is a Tab stop of its own.
 */
export function TabRow<Value extends string>({
  tabs,
  value,
  onValueChange,
  label,
  hang = "down",
  align = "start",
  className = ""
}: {
  tabs: ReadonlyArray<{
    readonly value: Value
    readonly label: string
    /** What choosing it shows, in a tooltip on hover and focus. */
    readonly description: string
    /** A control of the tab's own at its end (a small icon button), under the same marker. */
    readonly after?: ReactNode
  }>
  value: Value
  onValueChange: (value: Value) => void
  label: string
  hang?: "down" | "up"
  align?: "start" | "center"
  className?: string
}) {
  const up = hang === "up"
  return (
    <BaseTabs.Root value={value} onValueChange={(next) => onValueChange(next as Value)} className={className}>
      <BaseTabs.List
        aria-label={label}
        // No panel to read first: an arrow key shows what the next tab holds at once.
        activateOnFocus
        className={`flex min-w-0 flex-wrap gap-x-1 border-border ${up ? "border-t" : "border-b"} ${align === "center" ? "justify-center" : ""}`}
      >
        {tabs.map((tab) => {
          const marker = up
            ? "-mt-px rounded-b-md border-t-2 border-transparent"
            : "-mb-px rounded-t-md border-b-2 border-transparent"
          const button = (
            <Tooltip key={tab.value} label={tab.description}>
              <BaseTabs.Tab
                data-layout-audit-ignore="inset: Tabs meet the line they hang from"
                value={tab.value}
                className={`relative py-1.5 text-sm whitespace-nowrap text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-focus data-active:border-accent data-active:text-text ${
                  tab.after === undefined ? `px-3 ${marker}` : "rounded-md pr-1 pl-3"
                }`}
              >
                {tab.label}
              </BaseTabs.Tab>
            </Tooltip>
          )
          if (tab.after === undefined) return button
          // The marker spans the tab and its control, which read as one.
          return (
            <span
              key={tab.value}
              data-tab-group={tab.value}
              data-layout-audit-ignore="inset: Tabs meet the line they hang from"
              className={`flex items-center pr-0.5 has-data-active:border-accent ${marker}`}
            >
              {button}
              {tab.after}
            </span>
          )
        })}
      </BaseTabs.List>
    </BaseTabs.Root>
  )
}
