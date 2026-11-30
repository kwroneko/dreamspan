// "In: …" beside the library's search box (home and the left panel's Characters tab): which
// parts of a card the words are looked for in. Names by default (DESIGN §2.1 [D], owner 2026-11-30).
import {
  CARD_SEARCH_PART_LABELS,
  CARD_SEARCH_PARTS,
  type CardSearchPart,
  cardSearchPartsSummary
} from "@dreamspan/shared/cardTextSearch.ts"
import { SearchParts } from "../../ui/SearchParts.tsx"

const OPTIONS = CARD_SEARCH_PARTS.map((value) => ({ value, label: CARD_SEARCH_PART_LABELS[value] }))

export function CardSearchParts({
  parts,
  onChange
}: {
  parts: ReadonlyArray<CardSearchPart>
  onChange: (parts: ReadonlyArray<CardSearchPart>) => void
}) {
  return (
    <SearchParts
      label="Search in"
      hint="Choose which parts of a card the search looks in: names only, or also descriptions, greetings, notes and tags."
      options={OPTIONS}
      chosen={parts}
      summary={cardSearchPartsSummary(parts)}
      onChange={(next) => onChange(next as ReadonlyArray<CardSearchPart>)}
    />
  )
}
