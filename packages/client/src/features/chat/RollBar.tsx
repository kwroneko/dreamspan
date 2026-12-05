// Contextual roll bar shown directly under ChatHeader only when a pending chat was opened via
// the collection's Random button: lets you step back or re-roll directly without cluttering
// ordinary new chats, and vanishes once you start chatting or dismiss it.
import { useNavigate } from "@tanstack/react-router"
import { useSyncExternalStore } from "react"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { IconButton } from "../../ui/Tooltip.tsx"
import {
  clearCollectionRoll,
  collectionRollVersion,
  getCollectionRoll,
  stepCollectionRoll,
  subscribeCollectionRoll
} from "../characters/randomRoll.ts"
import { sidebarCleared } from "../characters/shellData.tsx"

export const ROLL_PARAM = "roll"

export function CollectionRollBar({ sessionId }: { sessionId: string | null | undefined }) {
  useSyncExternalStore(subscribeCollectionRoll, collectionRollVersion, collectionRollVersion)
  const navigate = useNavigate()
  const roll = getCollectionRoll(sessionId)
  if (roll === null) return null

  const go = (direction: "next" | "prev") => {
    const next = stepCollectionRoll(roll.id, direction)
    if (next === null) return
    void navigate({
      to: "/cards/$entityId/chat",
      params: { entityId: next },
      replace: true,
      search: (prev: Record<string, unknown>) => ({
        ...prev,
        ...sidebarCleared,
        draft: undefined,
        character: next,
        ...(typeof prev.panel === "string" && prev.panel.startsWith("card:") ? { panel: `card:${next}` } : {}),
        [ROLL_PARAM]: roll.id
      })
    })
  }

  const dismiss = () => {
    clearCollectionRoll(roll.id)
    void navigate({
      to: ".",
      replace: true,
      resetScroll: false,
      search: ({ [ROLL_PARAM]: _roll, ...prev }: Record<string, unknown>) => prev
    })
  }

  return (
    <div
      data-roll-bar
      role="region"
      aria-label="Random card controls"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-raised/60 px-3 py-1.5 text-sm"
    >
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted">
        <Icon name="dice" size={14} className="shrink-0 text-accent" />
        <span className="truncate">
          Random from <span className="font-medium text-text">{roll.label}</span>
        </span>
        <span aria-hidden="true">·</span>
        <span className="shrink-0 tabular-nums">
          {roll.index + 1} / {roll.poolSize.toLocaleString()}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <IconButton
          label="Previous random card"
          hint={roll.canPrevious ? "Go back to the previous rolled card." : "This is the first card in this roll."}
          icon="left"
          disabled={!roll.canPrevious}
          focusableWhenDisabled
          className="size-7! data-disabled:pointer-events-auto! data-disabled:opacity-50"
          onClick={() => go("prev")}
        />
        <Button
          className="h-7! gap-1 px-2.5! text-xs"
          disabled={!roll.canNext}
          focusableWhenDisabled
          hint={roll.canNext ? "Pick another random card from the same set." : "Only one matching card is in this set."}
          onClick={() => go("next")}
        >
          <Icon name="dice" size={14} />
          Roll again
        </Button>
        <IconButton
          label="Close random bar"
          hint="Keep this card and hide the roll bar."
          icon="close"
          className="size-7!"
          onClick={dismiss}
        />
      </div>
    </div>
  )
}
