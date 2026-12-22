import { OpenMaps } from "./boards/place.ts"
import { useSplitChats } from "./splitChats.ts"
// The chat header's built-in buttons and dialogs (headerContributions.tsx registers them),
// loaded with the chat rather than with the app.
import type { ChatCost, ChatCostWindowId, CostAmount } from "@dreamspan/shared/inspectorApi.ts"
import { useNavigate } from "@tanstack/react-router"
import { useContext, useEffect, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { Away } from "../../ui/away.ts"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Popover } from "../../ui/Popover.tsx"
import { useViewPrefs } from "../../ui/viewPrefs.ts"
import { useChatDiagnostics } from "./SlowSubmit.tsx"
import { copy } from "./copy.ts"
import { Dialog } from "../../ui/Dialog.tsx"
import { usePanelTogglePlace } from "../workbench/tab.tsx"
import { useDeletedToast } from "../bin/deleted.ts"
import type { ChatHeaderActionProps } from "./ChatHeader.tsx"
import { PinButton } from "../characters/ShellBrowser.tsx"
import { useShellForks } from "../characters/shellData.tsx"
import { PanelToggles } from "./ChatPanels.tsx"
import { notStarted } from "./chatStarted.ts"
import { IconButton } from "../../ui/Tooltip.tsx"
import { formatCost } from "./versionMetrics.tsx"
import { ChatCommandMenu, type ChatCommandDialogProps, chatCommands, shortcutText } from "./commands.tsx"

const purposeLabel = (purpose: string) => {
  switch (purpose) {
    case "generation":
      return "Replies"
    case "workshop":
      return "Workshop"
    case "summarize":
    case "condense":
      return "Summaries"
    case "decision":
      return "Decisions"
    case "image_gen":
      return "Image generation"
    default:
      return purpose
  }
}

const COST_WINDOW_OPTIONS: ReadonlyArray<{
  readonly id: ChatCostWindowId
  readonly label: string
  readonly short: string | null
}> = [
  { id: "total", label: "Total (all time)", short: null },
  { id: "24h", label: "Last 24 hours", short: "24h" },
  { id: "12h", label: "Last 12 hours", short: "12h" },
  { id: "6h", label: "Last 6 hours", short: "6h" },
  { id: "2h", label: "Last 2 hours", short: "2h" },
  { id: "1h", label: "Last 1 hour", short: "1h" }
]

const formatBucketCost = (amounts: ReadonlyArray<CostAmount>, requests: number, unpriced: number): string => {
  if (amounts.length > 0) return `${amounts.map(formatCost).join(" + ")}${unpriced > 0 ? "+" : ""}`
  if (requests > 0) return `${requests} req`
  return "$0.00"
}

/** Running cost of finished requests in this chat, with rolling timeframe breakdown and default selector. */
export function HeaderChatCost({ session, view }: Pick<ChatHeaderActionProps, "session" | "view">) {
  const chatId = view.chat?.id ?? null
  const viewer = useViewPrefs()
  const selectedWindow: ChatCostWindowId = viewer.prefs.chatCostWindow
  const [cost, setCost] = useState<ChatCost | null>(null)
  const [open, setOpen] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)

  useEffect(() => {
    if (!chatId) return
    return session.subscribeVersions((version) => {
      if (version.status !== "generating") setRefreshTick((n) => n + 1)
    })
  }, [chatId, session])

  // Keep rolling windows (24h/6h/2h/1h) fresh while the tab sits open.
  useEffect(() => {
    if (!chatId || selectedWindow === "total") return
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") setRefreshTick((n) => n + 1)
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [chatId, selectedWindow])

  useEffect(() => {
    if (!chatId || notStarted(view.chat) !== null) return
    let active = true
    void session
      .call((client) => client("GetChatCost", { chatId }))
      .then((result) => {
        if (active && result.ok) setCost(result.value)
      })
    return () => {
      active = false
    }
  }, [chatId, view.chat, session, refreshTick, open])

  const shown = cost && cost.chatId === chatId ? cost : null
  if (!shown || shown.totalRequests === 0) return null

  const bucketFor = (id: ChatCostWindowId) => {
    if (id === "total") {
      return { requests: shown.totalRequests, amounts: shown.amounts, unpriced: shown.unpriced }
    }
    const found = shown.windows.find((w) => w.window === id)
    return found ?? { requests: 0, amounts: [], unpriced: 0 }
  }

  const activeMeta = COST_WINDOW_OPTIONS.find((opt) => opt.id === selectedWindow) ?? COST_WINDOW_OPTIONS[0]!
  const activeBucket = bucketFor(activeMeta.id)
  const activeLabel = formatBucketCost(activeBucket.amounts, activeBucket.requests, activeBucket.unpriced)
  const triggerText = activeMeta.short ? `${activeLabel} · ${activeMeta.short}` : activeLabel

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      title="Chat cost"
      trigger={
        <span data-chat-cost="" className="inline-flex items-baseline gap-1 tabular-nums">
          <span>{activeLabel}</span>
          {activeMeta.short && <span className="text-[11px] font-normal text-muted">{activeMeta.short}</span>}
        </span>
      }
      triggerLabel={`Chat cost (${activeMeta.label}): ${triggerText}`}
      hint={`${activeMeta.label}: ${activeLabel}. Click for timeframe breakdown or to change default.`}
      hintSide="bottom"
      side="bottom"
      align="end"
      fit
      triggerClassName="inline-flex h-7 items-center rounded-md px-2 text-xs font-medium text-muted outline-none hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus"
    >
      <div className="flex w-64 max-w-full flex-col gap-2.5 text-xs">
        <div className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-3 px-1.5 text-[11px] text-muted">
            <span className="font-medium text-text">Timeframe</span>
            <span>Click to show by default</span>
          </div>
          <div role="radiogroup" aria-label="Default chat cost timeframe" className="flex flex-col gap-0.5">
            {COST_WINDOW_OPTIONS.map((opt) => {
              const b = bucketFor(opt.id)
              const active = opt.id === activeMeta.id
              const amountText = formatBucketCost(b.amounts, b.requests, b.unpriced)
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => void viewer.change({ chatCostWindow: opt.id })}
                  className={`flex items-center justify-between gap-4 rounded-md px-1.5 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                    active ? "bg-surface-raised font-medium text-text" : "text-muted hover:bg-surface hover:text-text"
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Icon name="check" size={12} className={active ? "text-accent" : "invisible"} />
                    <span>{opt.label}</span>
                    <span className="font-normal tabular-nums text-muted">({b.requests})</span>
                  </span>
                  <span className={`tabular-nums ${active ? "text-text" : "text-text/80"}`}>{amountText}</span>
                </button>
              )
            })}
          </div>
        </div>
        {shown.byPurpose.length > 0 && (
          <div className="flex flex-col gap-1.5 border-t border-border pt-2">
            <div className="px-1.5 text-[11px] font-medium text-muted">By purpose (all time)</div>
            <dl className="flex flex-col gap-1 px-1.5">
              {shown.byPurpose.map((bucket) => {
                const label =
                  bucket.amounts.length > 0
                    ? `${bucket.amounts.map(formatCost).join(" + ")}${bucket.unpriced > 0 ? "+" : ""}`
                    : "unpriced"
                return (
                  <div key={bucket.purpose} className="flex items-baseline justify-between gap-4">
                    <dt className="text-muted">
                      {purposeLabel(bucket.purpose)} <span className="tabular-nums">({bucket.requests})</span>
                    </dt>
                    <dd className="tabular-nums text-text">{label}</dd>
                  </div>
                )
              })}
            </dl>
          </div>
        )}
        <p className="px-1.5 text-muted">
          Includes all finished requests in this chat across swipes, retries, branches, prep, and post-sync.
        </p>
      </div>
    </Popover>
  )
}

/** The pin: pins the fork shown, from its shell row (this chat's forks only). */
export function HeaderPin({ view }: ChatHeaderActionProps) {
  // A new chat not started yet has no row to pin: the pin stays in its place, saying why.
  const refused = notStarted(view.chat)
  const split = useSplitChats(view.chat?.id ?? null, view.forkId)
  const fork = useShellForks({
    entity: null,
    chat: split?.group.id ?? view.chat?.id ?? null,
    chats: split ? [split.group.id] : view.chat ? [view.chat.id] : [],
    search: "",
    sort: "recent",
    sections: [{ id: "all", limit: 1000 }]
  })
    .section("all")
    // By id: a branch made at another's last message ends where that one does.
    .rows.find(
      (f) => (f.sourceChatId ?? f.chat.id) === view.chat?.id && f.forkId === (view.forkId ?? view.chat?.currentForkId)
    )
  // A narrow header (a phone, or a narrow chat column) keeps its room for the name; the chat
  // lists' rows have the pin too.
  if (refused !== null)
    return (
      <span className="flex @max-[40rem]/header:hidden">
        <IconButton label="Pin this branch" hint={refused} icon="pin" disabled focusableWhenDisabled />
      </span>
    )
  return fork ? (
    <span className="flex @max-[40rem]/header:hidden">
      <PinButton fork={fork} branch />
    </span>
  ) : null
}

/**
 * The panel's button, in a saved chat's header and in a pending one's; in tab mode at the end
 * of the top-right frame's strip instead, from the chat that has the panel (owner, 2026-11-07).
 */
export function HeaderPanel({ view, panel }: Pick<ChatHeaderActionProps, "view" | "panel">) {
  const place = usePanelTogglePlace(panel.wide)
  const toggles = (
    <PanelToggles
      compact
      view={view}
      userId={panel.userId}
      open={panel.open}
      wide={panel.wide}
      onToggle={panel.onToggle}
      className={place.inline ? "" : "size-7"}
    />
  )
  if (place.inline) return toggles
  // Shown in the strip even while this chat's tab is behind another, as its panel is.
  return place.host ? createPortal(<Away value={false}>{toggles}</Away>, place.host) : null
}

export function HeaderMenu({ session, view, onHistory, onJump, onRename }: ChatHeaderActionProps) {
  const navigate = useNavigate()
  const deleted = useDeletedToast()
  const split = useSplitChats(view.chat?.id ?? null, view.forkId)
  return (
    <ChatCommandMenu
      context={{
        session,
        view,
        onHistory,
        onJump,
        onRename,
        onMaps: useContext(OpenMaps),
        navigate,
        deleted,
        splitRootId: split?.group.rootForkId,
        hasSplitGroups: split?.hasSplits
      }}
    />
  )
}

/** Every command with a key, from the registry, so a plugin's keys are listed too. */
export function ShortcutsDialog({ onClose }: ChatCommandDialogProps) {
  const snapshot = useSyncExternalStore(chatCommands.subscribe, chatCommands.snapshot, chatCommands.snapshot)
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()} title="Keyboard shortcuts">
      <ul className="flex flex-col gap-1.5 text-sm">
        {[...snapshot.entries]
          .filter((command) => command.shortcut)
          .sort((a, b) => a.order - b.order)
          .map((command) => {
            // A label that names its keys keeps them; the others get them beside. What it
            // does in detail, and where the keys work, is its description, under it.
            const keys = shortcutText(command.shortcut!)
            return (
              <li key={command.id} className="flex items-baseline justify-between gap-3">
                <span className="flex min-w-0 flex-col">
                  <span>{command.label}</span>
                  {command.description && <span className="text-xs text-muted">{command.description}</span>}
                </span>
                {!command.label.includes(keys) && (
                  <kbd className="shrink-0 rounded border border-border px-1.5 font-mono text-xs text-muted">
                    {keys}
                  </kbd>
                )}
              </li>
            )
          })}
      </ul>
    </Dialog>
  )
}

// This module is already loaded when the menu is visible. Take a local snapshot
// so the preview stays selectable and exactly matches what the user shares.
export function DebugDialog({ context: { session }, onClose }: ChatCommandDialogProps) {
  const { capture, cancel } = useChatDiagnostics(session)
  const [report, setReport] = useState(capture)
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Debug info"
      description="Recent activity and timings in this chat. The report excludes message text, names and account details. Nothing is sent automatically."
    >
      <pre className="max-h-[45dvh] overflow-auto rounded-md border border-border bg-surface-raised p-3 text-xs whitespace-pre-wrap break-words select-all">
        {report}
      </pre>
      <div className="flex flex-wrap justify-end gap-2">
        {cancel && (
          <Button
            onClick={() => {
              cancel.cancel()
              onClose()
            }}
          >
            {cancel.label}
          </Button>
        )}
        <Button onClick={() => setReport(capture())}>Refresh</Button>
        <Button variant="primary" onClick={() => void copy(report, "Debug info")}>
          Copy debug info
        </Button>
      </div>
    </Dialog>
  )
}
