// "Blind roulette" button for a card source (Home and Sidebar): launches /sources/$sourceId/roulette
// carrying the active search text, tags and filters so the user rolls blind within the same slice.
import { useNavigate } from "@tanstack/react-router"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { IconButton } from "../../ui/Tooltip.tsx"
import { sidebarCleared, useShellNavigation } from "../characters/shellData.tsx"
import { type SourceBrowse, totalLabel } from "./browse.tsx"

const isLorebookOnly = (kind: unknown) =>
  kind === "lorebook" || (Array.isArray(kind) && kind.length > 0 && kind.every((v) => v === "lorebook"))

export function RouletteButton({ browse, compact = false }: { browse: SourceBrowse; compact?: boolean }) {
  const navigate = useNavigate()
  const { picked } = useShellNavigation()
  const info = browse.info
  if (!info) return null
  const lorebooksOnly = isLorebookOnly(browse.remote.filters.kind)
  const disabledReason = lorebooksOnly ? "Blind roulette picks characters, not lorebooks." : undefined
  const hasQuery = browse.remote.text.trim() !== ""
  const hasFilters = browse.filterCount > 0
  const total = totalLabel(browse.results)
  const scope =
    hasQuery && hasFilters
      ? "your current search and filters"
      : hasQuery
        ? "your current search"
        : hasFilters
          ? "your current filters"
          : `your current ${info.name} view (keeping your rating and filters)`
  const ofTotal = total ? ` (${total} matching)` : ""
  const hint =
    disabledReason ??
    `Start a blind roulette from characters on ${info.name} matching ${scope}${ofTotal}. Reads only the opening greeting until you reveal.`

  const open = () => {
    if (disabledReason !== undefined) return
    picked()
    const { text, tags, excludeTags, filters } = browse.remote
    void navigate({
      to: "/sources/$sourceId/roulette",
      params: { sourceId: info.id },
      search: {
        ...sidebarCleared,
        sq: text || undefined,
        stags: tags.length ? tags : undefined,
        sxtags: excludeTags.length ? excludeTags : undefined,
        sf: Object.keys(filters).length ? filters : undefined
      }
    })
  }

  if (compact)
    return (
      <IconButton
        label="Blind roulette"
        hint={hint}
        icon="dice"
        disabled={disabledReason !== undefined}
        focusableWhenDisabled
        className="data-disabled:pointer-events-auto! data-disabled:opacity-50"
        onClick={open}
      />
    )

  return (
    <Button
      variant="ghost"
      className="h-9 shrink-0 gap-1.5 px-2.5 data-disabled:pointer-events-auto! data-disabled:opacity-50"
      hint={hint}
      disabled={disabledReason !== undefined}
      focusableWhenDisabled
      onClick={open}
    >
      <Icon name="dice" />
      Roulette
    </Button>
  )
}
