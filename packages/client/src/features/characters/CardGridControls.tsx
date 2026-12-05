import { CardGroupingControl } from "./cardGrouping.tsx"
// Shared by the registered home and sidebar character grids. Measure intrinsic controls,
// then let container queries place them without depending on the window or sidebar width.
// A card source shown takes over the search, the sort and a Filters button at the row's end.
import { useId, useLayoutEffect, useRef } from "react"
import { Input } from "../../ui/Field.tsx"
import { type SourceBrowse, SourceSortControl } from "../cardSources/browse.tsx"
import { RouletteButton } from "../cardSources/RouletteButton.tsx"
import { SourceSearchOptions } from "../cardSources/filters.tsx"
import type { CardSearchPart } from "@dreamspan/shared/cardTextSearch.ts"
import { CardSearchParts } from "./CardSearchParts.tsx"
import type { CardTextMatches } from "./cardTextMatches.ts"
import { type CardBrowse, CardFilterControl, CardSortControl, IncludePersonas } from "./cardBrowse.tsx"
import { RandomCardButton } from "./RandomCardButton.tsx"
import { SlotOutlet } from "../../slots.tsx"
import { cardGridActions } from "./homeSlots.ts"
import { browsable, type ShellLibrary, useGroupCount } from "./shellData.tsx"

export function CardGridControls({
  data,
  browse,
  onChange,
  search,
  onSearch,
  searchLabel,
  parts,
  onParts,
  text,
  sources,
  onSource,
  filtersId
}: {
  data: ShellLibrary
  browse: CardBrowse
  onChange: (change: Partial<CardBrowse>) => void
  search: string
  onSearch: (search: string) => void
  searchLabel: string
  /** The parts of a card the search looks in ("In:" beside the box, CardSearchParts.tsx). */
  parts: ReadonlyArray<CardSearchPart>
  onParts: (parts: ReadonlyArray<CardSearchPart>) => void
  /** Full-text matches for the current local search, when parts extend beyond names. */
  text?: CardTextMatches | undefined
  /**
   * The card sources Show offers; while one is shown, the search and sort work on it
   * (spec/CARD-SOURCES.md §3.2), and Include personas and Group forks stay, disabled: every tab
   * shows the same buttons in the same places, so none leaves a gap or moves the sort.
   */
  sources?: SourceBrowse | undefined
  onSource?: (id: string) => void
  /**
   * The source's filter bar's id: its search options and (on a narrow bar) its Filters button
   * then follow the search box, on its row (the box shrinks first).
   */
  filtersId?: string | undefined
}) {
  const shown = sources?.info ?? null
  const name = `card-grid-${useId().replace(/[^a-zA-Z0-9-]/g, "")}`
  const root = useRef<HTMLDivElement>(null)
  const groups = useGroupCount()
  // Which search options sit beside the box: "In:" on the user's cards, a source's once its capabilities are read.
  const optionsKey = `${shown?.id ?? ""}/${sources?.caps ? 1 : 0}`
  useLayoutEffect(() => {
    const sheet = new CSSStyleSheet()
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
    const node = root.current!
    const filters = node.querySelector<HTMLElement>('.card-grid-filter [role="group"]')!
    const sort = node.querySelector<HTMLElement>(".card-grid-sort > *")!
    const search = node.querySelector<HTMLElement>(".card-grid-search-size")!
    // A scrollbar takes room below what it scrolls (none where scrollbars overlay the content).
    const probe = document.createElement("div")
    probe.style.cssText = "position:absolute;visibility:hidden;overflow-x:scroll;width:50px;height:50px"
    node.append(probe)
    const bar = probe.offsetHeight - probe.clientHeight
    probe.remove()
    const measure = () => {
      // The filters and the sort's choices scroll where they don't fit. Their scrollbar's room is
      // kept while it doesn't show, so a tab whose choices or counts are longer (a card source's)
      // moves nothing below them.
      for (const scroller of node.querySelectorAll<HTMLElement>("[data-scroll-keep]"))
        scroller.toggleAttribute("data-scrolling", scroller.scrollWidth > scroller.clientWidth)
      const gap = parseFloat(getComputedStyle(node.querySelector(".card-grid-controls")!).columnGap)
      const sortWidth = sort.getBoundingClientRect().width
      // With search options beside the box ("In:", a source's options), the row holds the box at
      // its smallest (20rem; 14rem beside "In:"), the options and the whole sort; narrower, the
      // sort takes its own row above, right-aligned. "In:" is measured at its widest (its
      // `data-reserve`), so changing the choice never moves the sort.
      const options = node.querySelector<HTMLElement>("[data-search-options]")
      const reserve = Number(options?.dataset.reserve ?? 0)
      const medium = options
        ? Math.ceil(
            (reserve ? 224 : 320) + gap + Math.max(reserve, options.getBoundingClientRect().width) + gap + sortWidth
          )
        : Math.ceil(search.getBoundingClientRect().width + sortWidth + gap)
      const wide = Math.ceil(filters.getBoundingClientRect().width + sortWidth + gap)
      // Constructed sheets follow the app's CSP, which disallows inline style elements.
      sheet.replaceSync(`
        [data-scroll-keep]:not([data-scrolling]) { padding-bottom: ${bar}px; }
        @container ${name} (min-width: ${medium}px) {
          .card-grid-controls { grid-template-columns: minmax(0, 1fr) max-content; }
          .card-grid-filter { grid-column: 1 / -1; }
          .card-grid-search { grid-row: 2; grid-column: 1; max-width: 20rem; }
          .card-grid-search[data-with-options] { max-width: none; flex-wrap: nowrap; }
          .card-grid-sort { grid-row: 2; grid-column: 2; }
        }
        @container ${name} (min-width: ${Math.max(medium, wide)}px) {
          .card-grid-filter { grid-row: 1; grid-column: 1; }
          .card-grid-sort { grid-row: 1; grid-column: 2; }
        }
      `)
    }
    const observer = new ResizeObserver(measure)
    for (const element of [node, filters, sort, search]) observer.observe(element)
    const options = node.querySelector<HTMLElement>("[data-search-options]")
    if (options) observer.observe(options)
    measure()
    return () => {
      observer.disconnect()
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((entry) => entry !== sheet)
    }
    // Another search (the user's cards or a source's) has options of its own to measure.
  }, [name, optionsKey])
  return (
    <div ref={root} data-card-grid-controls style={{ containerType: "inline-size", containerName: name }}>
      <div aria-hidden="true" className="card-grid-search-size invisible absolute h-0 w-xs" />
      <div className="card-grid-controls grid min-w-0 grid-cols-1 items-start gap-2">
        <div data-scroll-keep className="card-grid-filter min-w-0 overflow-x-auto [&>div]:w-max">
          <CardFilterControl
            archived
            value={browse.filter}
            onChange={(filter) => onChange({ filter })}
            cards={browsable(data)}
            groups={groups}
            withPersonas={browse.withPersonas}
            wrap={false}
            sources={sources?.options ?? []}
            source={shown?.id ?? null}
            {...(onSource ? { onSource } : {})}
          />
        </div>
        <div
          className="card-grid-sort min-w-0 max-w-full justify-self-end"
          data-layout-audit-ignore="inset: Unbordered sort toolbar (its choices scrolling where they don't fit) aligns its controls with the segmented row, rather than enclosing them in a panel"
        >
          {/* The library's actions (Archive unused…) first, a row gap apart; then the sort, whose
              choices alone scroll: the direction and the toggles stay in view, in place. A card
              source isn't the library, so they're left out there (owner, 2026-11-24): on the
              sort's free side, so nothing else moves. */}
          <div className="flex max-w-full items-start gap-2">
            {shown && sources ? (
              <RouletteButton browse={sources} />
            ) : (
              <>
                <RandomCardButton data={data} browse={browse} search={search} text={text} />
                <SlotOutlet slot={cardGridActions} props={{ place: "home" }} />
              </>
            )}
            <div className="flex min-w-0 max-w-full items-start gap-1 [&>button]:mt-[3px]">
              {shown && sources ? (
                <>
                  <SourceSortControl browse={sources} scrolls />
                  <IncludePersonas
                    browse={browse}
                    onChange={onChange}
                    disabledReason={`Personas are your own cards; ${shown.name} lists characters.`}
                  />
                  <CardGroupingControl
                    browse={browse}
                    onChange={onChange}
                    disabledReason={`${shown.name} lists each card on its own.`}
                  />
                </>
              ) : (
                <>
                  <CardSortControl
                    sort={browse.sort}
                    reversed={browse.reversed}
                    onChange={onChange}
                    className="items-start! [&>button]:mt-[3px]"
                    scrolls
                  />
                  <IncludePersonas browse={browse} onChange={onChange} />
                  <CardGroupingControl browse={browse} onChange={onChange} />
                </>
              )}
            </div>
          </div>
        </div>
        <div
          className={`card-grid-search w-full min-w-0 ${!shown || (sources && filtersId !== undefined) ? "flex flex-wrap items-center gap-2" : ""}`}
          {...(!shown || (sources && filtersId !== undefined) ? { "data-with-options": "" } : {})}
        >
          {shown && sources ? (
            <>
              <Input
                type="search"
                aria-label={`Search ${shown.name}`}
                placeholder={`Search ${shown.name}`}
                value={sources.remote.text}
                onChange={(event) => sources.change({ text: event.currentTarget.value })}
                {...(filtersId !== undefined
                  ? { className: "min-w-[min(20rem,100%)] flex-1 basis-48 max-w-none!" }
                  : {})}
              />
              {filtersId !== undefined && <SourceSearchOptions browse={sources} filtersId={filtersId} />}
            </>
          ) : (
            <>
              <Input
                type="search"
                aria-label={searchLabel}
                placeholder={parts.length === 1 && parts[0] === "name" ? "Search by name" : "Search"}
                value={search}
                onChange={(event) => onSearch(event.currentTarget.value)}
                className="min-w-[min(10rem,100%)] flex-1 basis-40 max-w-none!"
              />
              <div data-search-options data-reserve="176" className="flex max-w-[min(11rem,100%)] min-w-0 items-center">
                <CardSearchParts parts={parts} onChange={onParts} />
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
