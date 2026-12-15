import { useSplitChats } from "./splitChats.ts"
// The chat header's built-in buttons and dialogs (headerContributions.tsx registers them),
// loaded with the chat rather than with the app.
import { useNavigate } from "@tanstack/react-router"
import { useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { Away } from "../../ui/away.ts"
import { useSession } from "../../session.ts"
import { buildCheckSummary } from "../../staleBuild.tsx"
import { Button } from "../../ui/Button.tsx"
import { chatDebug } from "./submitTrace.ts"
import { composerWorkspace } from "./composerWorkspace.ts"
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
import { ChatCommandMenu, type ChatCommandDialogProps, chatCommands, shortcutText } from "./commands.tsx"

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
  const { user } = useSession()
  const capture = () => {
    const { slow } = composerWorkspace(session, user.id).snapshot()
    return [chatDebug(session).report(session.snapshot(), slow), `Last server check: ${buildCheckSummary()}`].join("\n")
  }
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
        <Button onClick={() => setReport(capture())}>Refresh</Button>
        <Button variant="primary" onClick={() => void copy(report, "Debug info")}>
          Copy debug info
        </Button>
      </div>
    </Dialog>
  )
}
