import { CardGroupingControl } from "./cardGrouping.tsx"
// The characters' filter and sort in one compact row, for a narrow place: the left panel's
// grid (with Groups and Include personas), Add characters (with Include personas).
// The home page lays the same parts out with CardGridControls. A card source shown (the
// left panel's) takes over the sort, and its Filters sits beside the filter choice.
import { type SourceBrowse, SourceFiltersButton, SourceSortControl } from "../cardSources/browse.tsx"
import { RouletteButton } from "../cardSources/RouletteButton.tsx"
import type { CardTextMatches } from "./cardTextMatches.ts"
import { type CardBrowse, CardFilterControl, CardSortControl, IncludePersonas } from "./cardBrowse.tsx"
import { RandomCardButton } from "./RandomCardButton.tsx"
import { browsable, type ShellLibrary, useGroupCount } from "./shellData.tsx"

type SourceProps = {
  sources?: SourceBrowse | undefined
  onSource?: ((id: string) => void) | undefined
}

function GroupsFilter({
  data,
  browse,
  onChange,
  sources,
  onSource
}: {
  data: ShellLibrary
  browse: CardBrowse
  onChange: (change: Partial<CardBrowse>) => void
} & SourceProps) {
  const groups = useGroupCount()
  return (
    <CardFilterControl
      compact
      archived
      value={browse.filter}
      onChange={(filter) => onChange({ filter })}
      cards={browsable(data)}
      groups={groups}
      withPersonas={browse.withPersonas}
      sources={sources?.options ?? []}
      source={sources?.info?.id ?? null}
      {...(onSource ? { onSource } : {})}
    />
  )
}

export function CardBrowseBar({
  data,
  browse,
  onChange,
  groups = false,
  includePersonas = false,
  families = false,
  sources,
  onSource,
  filtersId = "",
  random
}: {
  data: ShellLibrary
  browse: CardBrowse
  onChange: (change: Partial<CardBrowse>) => void
  /** Offer Groups (chats of several characters) among the filters. */
  groups?: boolean
  /** Offer Include personas at the end of the row, where the filter lists characters. */
  includePersonas?: boolean
  /** Offer Group forks after it, where the list can show a card's family as one tile. */
  families?: boolean
  /** The Filters panel's id, for its button. */
  filtersId?: string
  /** Offer a compact Random / Roulette button on the free side of the row (sidebar Characters). */
  random?: { readonly search: string; readonly text?: CardTextMatches | undefined } | undefined
} & SourceProps) {
  const shown = sources?.info ?? null
  // The bar's width alone decides its lines, never the choice shown: from 27rem the filter takes
  // the room the sort and toggles leave on one line (its choice cut short if need be); narrower,
  // the filter has the first line and the sort and toggles the second, at its end. Every filter
  // shows the same toggles in the same places (disabled where they do nothing), so switching
  // filters leaves no gap between buttons and moves neither the sort nor its direction (owner,
  // 2026-11-23). Filters, a source's own, sits on the free side, beside the filter choice.
  return (
    <div data-card-browse-bar className="@container/browsebar w-full max-w-controls min-w-0 shrink-0">
      <div className="flex flex-wrap items-center gap-1 @min-[27rem]/browsebar:flex-nowrap">
        <div className="flex min-w-0 basis-full items-center gap-1 @min-[27rem]/browsebar:flex-1 @min-[27rem]/browsebar:basis-0">
          <div className="min-w-0 flex-1">
            {groups ? (
              <GroupsFilter data={data} browse={browse} onChange={onChange} sources={sources} onSource={onSource} />
            ) : (
              <CardFilterControl
                compact
                value={browse.filter}
                onChange={(filter) => onChange({ filter })}
                cards={browsable(data)}
                withPersonas={browse.withPersonas}
                sources={sources?.options ?? []}
                source={shown?.id ?? null}
                {...(onSource ? { onSource } : {})}
              />
            )}
          </div>
          {shown && sources && <SourceFiltersButton compact browse={sources} panelId={filtersId} />}
          {random &&
            (shown && sources ? (
              <RouletteButton compact browse={sources} />
            ) : (
              <RandomCardButton compact data={data} browse={browse} search={random.search} text={random.text} />
            ))}
        </div>
        <div className="ms-auto flex shrink-0 items-center gap-1">
          {shown && sources ? (
            <>
              <SourceSortControl compact browse={sources} />
              {includePersonas && (
                <IncludePersonas
                  browse={browse}
                  onChange={onChange}
                  disabledReason={`Personas are your own cards; ${shown.name} lists characters.`}
                />
              )}
              {families && (
                <CardGroupingControl
                  browse={browse}
                  onChange={onChange}
                  disabledReason={`${shown.name} lists each card on its own.`}
                />
              )}
            </>
          ) : (
            <>
              <CardSortControl compact sort={browse.sort} reversed={browse.reversed} onChange={onChange} />
              {includePersonas && <IncludePersonas browse={browse} onChange={onChange} />}
              {families && <CardGroupingControl browse={browse} onChange={onChange} />}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
