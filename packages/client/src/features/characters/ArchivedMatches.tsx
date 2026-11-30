import { useState } from "react"
import { Button } from "../../ui/Button.tsx"
import { browseCards, type CardBrowse, textExcerpts } from "./cardBrowse.tsx"
import type { CardTextMatches } from "./cardTextMatches.ts"
import { browsable, CharacterGrid, type ShellLibrary } from "./shellData.tsx"

export function ArchivedMatches({
  data,
  browse,
  search,
  text,
  className
}: {
  data: ShellLibrary
  browse: CardBrowse
  search: string
  text?: CardTextMatches | undefined
  className: string
}) {
  const [open, setOpen] = useState(false)
  const cards = browseCards(browsable(data), { ...browse, filter: "archived" }, search, text)
  if (browse.filter !== "all" || !search.trim() || !cards.length) return null
  return (
    <section className="flex flex-col gap-2">
      <Button
        variant="ghost"
        className="self-start"
        aria-expanded={open}
        hint={open ? "Click to hide archived search matches" : "Click to show archived cards matching this search"}
        onClick={() => setOpen(!open)}
      >
        Archived ({cards.length.toLocaleString()})
      </Button>
      {open && (
        <CharacterGrid
          cards={cards}
          sort={browse.sort}
          markPersonas
          excerpts={text ? textExcerpts(cards, search, text) : undefined}
          className={className}
        />
      )}
    </section>
  )
}
