// Links to the existing reply controls; turn picking is not duplicated in chat settings.
import { useNavigate } from "@tanstack/react-router"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { defaultSpeaker, nameOf, replyFaces, useCast } from "./cast.ts"
import { useComposerChoice } from "./speaker.ts"
import type { ChatSession } from "./session.ts"
import { useWorkbenchTab } from "../workbench/tab.tsx"

export function ReplyChoicesSetting({ session }: { session: ChatSession }) {
  const view = useCast()
  const choice = useComposerChoice(session)
  const faces = replyFaces(view.cast, choice.speaker ?? defaultSpeaker(view.cast))
  const picked = choice.replyFrom && faces.includes(choice.replyFrom) ? nameOf(view, choice.replyFrom) : null
  const label = !choice.loaded ? "…" : (picked ?? (choice.noReplies ? "No one" : "Auto"))
  const navigate = useNavigate()
  const tab = useWorkbenchTab()
  const choose = async () => {
    await navigate({
      to: ".",
      search: ({ panel: _panel, ...prev }: Record<string, unknown>) => prev,
      state: (prev) => ({ ...prev, chatPanel: true }),
      resetScroll: false
    })
    tab?.store.focusTab(tab.tabId)
    // Let a phone's sheet return focus before opening the composer's existing picker.
    window.setTimeout(() => {
      const scope = tab ? document.querySelector(`[data-workbench-tab="${CSS.escape(tab.tabId)}"]`) : document
      const trigger = scope?.querySelector<HTMLButtonElement>("[data-reply-picker] button")
      trigger?.scrollIntoView({ block: "nearest", inline: "nearest" })
      trigger?.focus()
      trigger?.click()
    }, 250)
  }
  return (
    <div
      role="group"
      aria-label="Who replies"
      className="flex min-h-11 items-center justify-between gap-2 border-t border-border py-2 text-sm"
    >
      <span className="shrink-0">Next reply</span>
      <Button
        variant="ghost"
        className="min-w-0 shrink! text-accent!"
        aria-label="Choose next reply"
        disabled={!choice.loaded || (!faces.length && !choice.noReplies)}
        hint={`Next reply: ${label}. Opens the next-reply picker in the composer.`}
        onClick={() => void choose()}
      >
        <span className="truncate">{label}</span>
        <Icon name="down" size={14} className="shrink-0" />
      </Button>
    </div>
  )
}
