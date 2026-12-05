// "Random" button for the user's card collection (Home and Sidebar): rolls from whatever cards
// the current filter and search show (skipping Archived and Groups), and lands directly in the
// picked card's pending chat with a contextual roll bar for re-rolling.
import type { EntityId } from "@dreamspan/shared/chat.ts"
import { useNavigate } from "@tanstack/react-router"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { IconButton } from "../../ui/Tooltip.tsx"
import { browseCards, type CardBrowse, useGroupedFamilies } from "./cardBrowse.tsx"
import type { CardTextMatches } from "./cardTextMatches.ts"
import { startCollectionRoll } from "./randomRoll.ts"
import { browsable, type ShellLibrary, sidebarCleared, useShellNavigation } from "./shellData.tsx"

const FILTER_POOL_LABELS: Record<CardBrowse["filter"], string> = {
  all: "your cards",
  used: "With chats",
  unused: "Never used",
  favourites: "Favourites",
  personas: "Personas",
  groups: "Groups",
  archived: "Archived"
}

function poolOf(cards: ReadonlyArray<ShellLibrary["cards"][number]>, grouped: boolean): ReadonlyArray<EntityId> {
  if (!grouped) return cards.map((c) => c.card.entityId)
  // One random representative per fork family so a heavily forked card doesn't dominate the roll.
  const families = new Map<string, Array<EntityId>>()
  for (const card of cards) {
    const root = card.family ?? card.card.entityId
    const list = families.get(root) ?? []
    list.push(card.card.entityId)
    families.set(root, list)
  }
  return [...families.values()].map((members) => members[Math.floor(Math.random() * members.length)]!)
}

export function RandomCardButton({
  data,
  browse,
  search,
  text,
  compact = false
}: {
  data: ShellLibrary
  browse: CardBrowse
  search: string
  text?: CardTextMatches | undefined
  /** Compact icon-only button for the narrow sidebar bar. */
  compact?: boolean
}) {
  const navigate = useNavigate()
  const { picked } = useShellNavigation()
  const grouped = useGroupedFamilies(browse, search)
  const cards =
    browse.filter === "archived" || browse.filter === "groups" ? [] : browseCards(browsable(data), browse, search, text)
  const disabledReason =
    browse.filter === "archived"
      ? "Random skips archived cards."
      : browse.filter === "groups"
        ? "Random picks characters, not groups."
        : cards.length === 0
          ? "No matching cards to pick from."
          : undefined
  const poolLabel = search.trim() ? `matching “${search.trim()}”` : FILTER_POOL_LABELS[browse.filter]
  const hint =
    disabledReason ?? `Open a new chat with a random card from ${poolLabel} (${cards.length.toLocaleString()}).`

  const roll = () => {
    if (disabledReason !== undefined) return
    const started = startCollectionRoll(poolOf(cards, grouped), poolLabel)
    if (!started) return
    picked()
    void navigate({
      to: "/cards/$entityId/chat",
      params: { entityId: started.entityId },
      search: {
        ...sidebarCleared,
        character: started.entityId,
        panel: `card:${started.entityId}`,
        roll: started.id
      }
    })
  }

  if (compact)
    return (
      <IconButton
        label="Random card"
        hint={hint}
        icon="dice"
        disabled={disabledReason !== undefined}
        focusableWhenDisabled
        className="data-disabled:pointer-events-auto! data-disabled:opacity-50"
        onClick={roll}
      />
    )

  return (
    <Button
      aria-label="Random card"
      hint={hint}
      disabled={disabledReason !== undefined}
      focusableWhenDisabled
      className="@max-[40rem]:px-2.5 data-disabled:pointer-events-auto! data-disabled:opacity-50"
      onClick={roll}
    >
      <Icon name="dice" />
      <span aria-hidden="true" className="@max-[40rem]:hidden">
        Random
      </span>
    </Button>
  )
}
