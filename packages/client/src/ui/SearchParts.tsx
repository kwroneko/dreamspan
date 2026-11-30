// "In: …" beside a search box: which parts of an item the words are looked for in. A button
// that names the choice ("In: Names", "In: Name + Description", "3 of 7 parts", "All text") and
// opens a popover of checkboxes; the last part ticked stays ticked. A card source's search
// (features/cardSources/filters.tsx) and the library's (features/characters) both use it.
import { useState } from "react"
import { buttonClass } from "./Button.tsx"
import { Checkbox } from "./Choice.tsx"
import { Popover } from "./Popover.tsx"

export interface SearchPart {
  readonly value: string
  readonly label: string
}

/** The usual summary: "All text" with every part, the parts' names for one or two, else a count. */
export const searchPartsSummary = (options: ReadonlyArray<SearchPart>, chosen: ReadonlyArray<string>) =>
  chosen.length === 0 || chosen.length === options.length
    ? "All text"
    : chosen.length <= 2
      ? chosen.map((v) => options.find((o) => o.value === v)?.label ?? v).join(" + ")
      : `${chosen.length} of ${options.length} parts`

export function SearchParts({
  label,
  hint,
  options,
  chosen,
  summary = searchPartsSummary(options, chosen),
  onChange
}: {
  /** The popover's title and the group's name. */
  label: string
  /** The button's explanation on hover. */
  hint: string
  options: ReadonlyArray<SearchPart>
  /** The parts ticked, never none. */
  chosen: ReadonlyArray<string>
  /** What the button says after "In:". */
  summary?: string
  /** The parts ticked after a change, in the options' order; never none. */
  onChange: (chosen: ReadonlyArray<string>) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      title={label}
      closeButton={false}
      fit
      triggerLabel={`${label}: ${summary}`}
      triggerClassName={`${buttonClass("secondary")} max-w-full font-normal!`}
      hint={hint}
      side="bottom"
      trigger={
        <span data-search-parts className="truncate">
          <span className="text-muted">In: </span>
          {summary}
        </span>
      }
    >
      <div role="group" aria-label={label} className="flex flex-col gap-2.5">
        {options.map((o) => {
          const on = chosen.includes(o.value)
          return (
            <Checkbox
              key={o.value}
              checked={on}
              disabled={on && chosen.length === 1}
              onCheckedChange={(next) =>
                onChange(options.map((x) => x.value).filter((v) => (v === o.value ? next : chosen.includes(v))))
              }
            >
              {o.label}
            </Checkbox>
          )
        })}
      </div>
    </Popover>
  )
}
