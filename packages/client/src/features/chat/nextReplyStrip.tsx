import { Tooltip } from "../../ui/Tooltip.tsx"
// The next-reply strip above the composer's box: small chips for what the next reply uses (the
// model, the prompt preset, the cache, who replies), each opening a popover of full-width rows,
// the same popover at every width, so a long name is never cut to "Local …".
import { type ReactNode, useEffect, useId, useRef, useState } from "react"
import { Input } from "../../ui/Field.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Popover } from "../../ui/Popover.tsx"

type ChipTone = "neutral" | "warning" | "success"

const chipTones: Record<ChipTone, string> = {
  neutral: "border-border text-text",
  warning: "border-warning/50 bg-warning/5 text-warning",
  success: "border-success/40 text-success"
}

/**
 * A strip chip's look: a rounded rectangle like the app's buttons, one line. On a phone the row scrolls sideways, so a chip keeps its
 * whole text; wider, a very long name is cut with an ellipsis, its whole text in the tooltip.
 */
export const chipClass = (tone: ChipTone = "neutral") =>
  `inline-flex h-9 min-w-0 shrink-0 sm:max-w-80 items-center gap-1 rounded-md border px-2.5 text-xs font-medium whitespace-nowrap outline-none hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent ${chipTones[tone]}`

/**
 * The strip's row: it wraps where there's room; on a phone (`scroll`) it's one row that scrolls
 * sideways, faded at an edge that has more chips past it, so none is hidden without a sign.
 */
export function StripRow({ scroll, children }: { scroll: boolean; children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState({ before: false, after: false })
  useEffect(() => {
    const node = row.current
    if (!scroll || node === null) return
    const update = () => {
      const before = node.scrollLeft > 1
      const after = node.scrollLeft + node.clientWidth < node.scrollWidth - 1
      setMore((was) => (was.before === before && was.after === after ? was : { before, after }))
    }
    update()
    node.addEventListener("scroll", update, { passive: true })
    const resized = new ResizeObserver(update)
    resized.observe(node)
    // A chip's text arrives after the row is drawn ("…", then the model's name).
    const changed = new MutationObserver(update)
    changed.observe(node, { childList: true, subtree: true, characterData: true })
    return () => {
      node.removeEventListener("scroll", update)
      resized.disconnect()
      changed.disconnect()
    }
  }, [scroll])
  const fade = `linear-gradient(to right, ${more.before ? "transparent, black 1.5rem" : "black"}, ${more.after ? "black calc(100% - 1.5rem), transparent" : "black"})`
  return (
    <div
      ref={row}
      role="group"
      aria-label="Next reply"
      data-layout-audit-ignore="inset: Borderless chip strip shares the outer composer inset and hides its horizontal scrollbar"
      data-more-before={(scroll && more.before) || undefined}
      data-more-after={(scroll && more.after) || undefined}
      className={`flex min-w-0 items-center gap-1.5 border border-transparent px-2 ${scroll ? "overflow-x-auto [scrollbar-width:none]" : "flex-wrap"}`}
      style={scroll && (more.before || more.after) ? { maskImage: fade } : undefined}
    >
      {children}
    </div>
  )
}

/** A chip whose value isn't known yet: "…", disabled, never a placeholder that flashes first. */
export function LoadingChip({ label }: { label: string }) {
  return (
    <Tooltip label="Waits for the available choices to load.">
      <button type="button" disabled aria-label={`${label}: loading`} className={chipClass()}>
        …
      </button>
    </Tooltip>
  )
}

/** The chip's text and a ▾: what the popover changes. */
export function ChipText({ children }: { children: ReactNode }) {
  return (
    <>
      <span className="min-w-0 truncate">{children}</span>
      <Icon name="down" size={12} className="text-muted" />
    </>
  )
}

/** A row action in a strip popover, under the choices ("Model settings…"). */
export function PopoverRow({
  children,
  onClick,
  hint = "Opens the related settings.",
  className = "w-full"
}: {
  children: ReactNode
  onClick: () => void
  hint?: string
  className?: string
}) {
  return (
    <Tooltip label={hint}>
      <button
        type="button"
        onClick={onClick}
        className={`flex shrink-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-accent outline-none hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus ${className}`}
      >
        {children}
      </button>
    </Tooltip>
  )
}

export interface StripChoice<Value> {
  readonly value: Value
  readonly label: string
  /** A second line, muted. */
  readonly detail?: string
  /** The row's explanation on hover and focus, when it says more than choosing it for the next reply. */
  readonly hint?: string
}

const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()

/**
 * A chip that opens one choice among several (radio semantics), each a full-width row that wraps
 * rather than truncates; a search field on top when there are many. `footer` gets `close`.
 */
export function ChoiceChip<Value>({
  label,
  title,
  chip,
  triggerClassName = chipClass(),
  hint,
  choices,
  value,
  onChoose,
  footer,
  disabled = false
}: {
  /** The trigger's accessible name. */
  label: string
  title: string
  chip: ReactNode
  triggerClassName?: string
  hint?: ReactNode
  disabled?: boolean
  choices: ReadonlyArray<StripChoice<Value>>
  value: Value
  onChoose: (value: Value) => void
  footer?: (close: () => void) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const search = useRef<HTMLInputElement>(null)
  const listId = useId()
  const searchable = choices.length > 8
  const q = fold(query.trim())
  const shown = q === "" ? choices : choices.filter((choice) => fold(choice.label).includes(q))
  const close = () => setOpen(false)
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        setQuery("")
      }}
      trigger={chip}
      triggerLabel={label}
      triggerDisabled={disabled}
      hint={hint}
      title={title}
      triggerClassName={triggerClassName}
      {...(searchable ? { initialFocus: search } : {})}
    >
      {searchable && (
        <Input
          ref={search}
          type="search"
          aria-label={`Find in ${title.toLowerCase()}`}
          aria-controls={listId}
          placeholder="Find by name"
          autoComplete="off"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          className="shrink-0"
        />
      )}
      <div
        id={listId}
        role="radiogroup"
        aria-label={title}
        data-layout-audit-ignore="inset: Unbordered choice list whose full-width rows are the hit targets, inset by the popover's padding"
        className="flex min-h-0 flex-col overflow-y-auto"
      >
        {shown.length === 0 && <p className="px-2 py-1.5 text-sm text-muted">Nothing is called “{query.trim()}”.</p>}
        {shown.map((choice) => {
          const checked = Object.is(choice.value, value)
          return (
            <Tooltip key={String(choice.value)} label={choice.hint ?? "Selects this option for the next reply."}>
              <button
                type="button"
                role="radio"
                aria-checked={checked}
                aria-label={choice.label}
                {...(choice.detail ? { "aria-description": choice.detail } : {})}
                onClick={() => {
                  close()
                  if (!checked) onChoose(choice.value)
                }}
                className="grid w-full shrink-0 grid-cols-[1rem_1fr] items-start gap-x-2 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus aria-checked:font-medium"
              >
                <span className="pt-0.5 text-accent">{checked && <Icon name="check" size={14} />}</span>
                <span className="min-w-0 [overflow-wrap:anywhere]">{choice.label}</span>
                {choice.detail && (
                  <span className="col-start-2 text-xs font-normal text-muted [overflow-wrap:anywhere]">
                    {choice.detail}
                  </span>
                )}
              </button>
            </Tooltip>
          )
        })}
      </div>
      {footer && <div className="flex shrink-0 flex-col border-t border-border pt-1">{footer(close)}</div>}
    </Popover>
  )
}
