// Bounded DOM even for catalogs containing thousands of models. Keyboard navigation can
// reach unmounted rows; the focused row stays mounted while the pointer scrolls elsewhere.
// Every row has the same shape: the name, then one muted line of facts; the chosen row is
// tinted and checked, and a model's pin sits at its end.
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual"
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref, type RefObject } from "react"
import type { ModelChoice } from "../chat/modelChoices.ts"
import { Icon } from "../../ui/Icon.tsx"
import { ToggleIconButton, Tooltip } from "../../ui/Tooltip.tsx"
import { formatRate } from "../chat/versionMetrics.tsx"
import { modelConnection, modelDetail, modelName, modelTime, modelWindow, modelWindowHint } from "./modelList.ts"

export type ModelRow =
  | { readonly heading: string; readonly key: string }
  /** `mixed`: the section spans connections, so the row names its connection. */
  | { readonly model: ModelChoice; readonly key: string; readonly mixed: boolean; readonly pinnedSection?: true }
  /** A choice that isn't a model ("No model"): its description is its line. */
  | { readonly choice: ModelChoice; readonly key: string }

export interface ModelListNavigation {
  readonly focusCurrent: () => void
  readonly chooseFirst: () => void
}

const ROW = 48
const HEADING = 28
const sizeOf = (row: ModelRow) => ("heading" in row ? HEADING : ROW)
const valueOf = (row: ModelRow) => ("model" in row ? row.model.value : "choice" in row ? row.choice.value : null)

/** Compact per-1M price string ("$0.8 / $3", "Free", with optional "-40%" discount). */
function formatChoicePrice(model: ModelChoice): { readonly text: string; readonly discountPct: number | null } | null {
  const price = model.price
  if (!price) return null
  if (price.input === 0 && price.output === 0) return { text: "Free", discountPct: null }
  const currency = price.currency ?? "USD"
  const text = `${formatRate({ amount: price.input, currency })}/${formatRate({ amount: price.output, currency })}`
  const orig = model.originalPrice
  const discountPct =
    orig && orig.input > 0 && price.input < orig.input - 1e-6
      ? Math.round(((orig.input - price.input) / orig.input) * 100)
      : null
  return { text, discountPct }
}

/** A model's line: its window, price, last use, and connection where the section doesn't say it. */
function Facts({ model, used, mixed }: { model: ModelChoice; used: number | undefined; mixed: boolean }) {
  const window = modelWindow(model)
  const price = formatChoicePrice(model)
  const parts = [
    window && (
      <span key="window" className={model.window?.assumed ? "text-warning" : ""}>
        {window}
      </span>
    ),
    price && (
      <span key="price" className="tabular-nums">
        {price.text}
        {price.discountPct !== null && price.discountPct > 0 && (
          <span className="ml-1 text-success">-{price.discountPct}%</span>
        )}
      </span>
    ),
    used !== undefined && <span key="used">{modelDetail(used)}</span>,
    mixed && <span key="connection">{modelConnection(model).name}</span>
  ].filter(Boolean)
  return (
    <span className="truncate text-xs text-muted">
      {parts.flatMap((part, i) => (i === 0 ? [part] : [<span key={`dot${i}`}> · </span>, part]))}
    </span>
  )
}

/** Where the focused row is now; when it left the list, the selectable row nearest its old place. */
function focusedIndex(rows: ReadonlyArray<ModelRow>, focus: ModelFocus | null) {
  if (!focus || rows.length === 0) return -1
  const at = rows[focus.index]?.key === focus.key ? focus.index : rows.findIndex((row) => row.key === focus.key)
  if (at >= 0) return at
  const start = Math.min(focus.index, rows.length - 1)
  for (let distance = 0; distance < rows.length; distance++)
    for (const index of [start + distance, start - distance])
      if (index >= 0 && index < rows.length && !("heading" in rows[index]!)) return index
  return -1
}

type ModelFocus = { readonly key: string; readonly index: number; readonly control: "radio" | "pin" | "drag" }

interface PinDrag {
  readonly id: string
  readonly from: number
  /** Insertion slot in `0..draggablePins.length`. */
  readonly to: number
}

interface DraggablePin {
  readonly id: string
  readonly rowIndex: number
  readonly top: number
}

export function VirtualModelList({
  ref,
  fallbackFocus,
  id,
  rows,
  value,
  selectedValues,
  maxSelected,
  rowTooltip,
  rowDataAttr,
  used,
  pins,
  pinsReady,
  onChoose,
  onPin,
  onReorderPins,
  focusRef
}: {
  ref?: Ref<ModelListNavigation>
  fallbackFocus: RefObject<HTMLElement | null>
  id: string
  rows: ReadonlyArray<ModelRow>
  value: string | null
  /** Multi-select mode: rows render as checkboxes checked when present in this set. */
  selectedValues?: ReadonlySet<string> | undefined
  /** Optional selection cap in multi-select mode; unticked rows disable once reached. */
  maxSelected?: number | undefined
  /** Optional custom tooltip per row (e.g. subagent consent explanation). */
  rowTooltip?: ((choice: ModelChoice, checked: boolean, disabled: boolean) => string) | undefined
  /** Optional `data-subagent-add` attribute on unticked catalog rows in multi-select mode. */
  rowDataAttr?: "subagent-add" | undefined
  used: ReadonlyMap<string, number>
  pins: Readonly<Record<string, boolean>>
  pinsReady: boolean
  onChoose: (value: string) => void
  onPin: (value: string) => void
  onReorderPins?: ((visiblePinned: ReadonlyArray<string>, fromIndex: number, toIndex: number) => void) | undefined
  focusRef?: RefObject<HTMLElement | null> | undefined
}) {
  "use no memo"
  const multi = selectedValues !== undefined
  const itemRole = multi ? "checkbox" : "radio"
  const parent = useRef<HTMLDivElement>(null)
  // The focused row by key, and its place when it was focused: rows regrouped under it (pins
  // changing elsewhere) keep it focused, or its neighbour when it left the list.
  const [focus, setFocus] = useState<ModelFocus | null>(null)
  const [drag, setDrag] = useState<PinDrag | null>(null)
  // Whether focus is in the list, so a regroup that remounts or moves the row refocuses it.
  const inside = useRef(false)
  // A row the keys moved to that may mount only on the next render.
  const pending = useRef(false)
  const pointerRef = useRef<{
    readonly id: string
    readonly from: number
    readonly startY: number
    y: number
    active: boolean
    cleanup: (() => void) | null
  } | null>(null)
  const suppressClickRef = useRef(false)
  const windowed = rows.length > 60
  const focused = focusedIndex(rows, focus)
  const current = Math.max(
    0,
    rows.findIndex((row) => {
      const v = valueOf(row)
      if (v === null) return false
      return multi ? selectedValues.has(v) : value !== null && v === value
    })
  )
  const offsetOf = (index: number) => rows.slice(0, index).reduce((total, row) => total + sizeOf(row), 0)
  const draggablePins: Array<DraggablePin> = []
  let runningTop = 0
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if ("model" in row && row.pinnedSection && pins[row.model.value] === true) {
      draggablePins.push({ id: row.model.value, rowIndex: i, top: runningTop })
    }
    runningTop += sizeOf(row)
  }
  const canReorder = Boolean(onReorderPins && pinsReady && draggablePins.length >= 2)
  const pinIndexById = new Map(draggablePins.map((entry, idx) => [entry.id, idx]))

  const dropSlot = (clientY: number, list: ReadonlyArray<DraggablePin>) => {
    const scroller = parent.current
    if (!scroller || list.length === 0) return 0
    const rect = scroller.getBoundingClientRect()
    const contentY = clientY - rect.top + scroller.scrollTop
    const idx = list.findIndex((entry) => contentY < entry.top + ROW / 2)
    return idx === -1 ? list.length : idx
  }

  const latestDragRef = useRef({ draggablePins, onReorderPins, drag })
  useLayoutEffect(() => {
    latestDragRef.current = { draggablePins, onReorderPins, drag }
  })

  useEffect(
    () => () => {
      pointerRef.current?.cleanup?.()
      pointerRef.current = null
    },
    []
  )

  const dragging = drag !== null
  useEffect(() => {
    if (!dragging) return
    let frame = requestAnimationFrame(function step() {
      const held = pointerRef.current
      const scroller = parent.current
      const box = scroller?.getBoundingClientRect()
      if (held?.active && scroller && box) {
        const speed =
          held.y < box.top + 36
            ? -Math.ceil((box.top + 36 - held.y) / 4)
            : held.y > box.bottom - 36
              ? Math.ceil((held.y - (box.bottom - 36)) / 4)
              : 0
        const towards = speed < 0 ? held.y < held.startY - 4 : held.y > held.startY + 4
        if (speed !== 0 && towards) {
          const before = scroller.scrollTop
          scroller.scrollTop += speed
          if (scroller.scrollTop !== before) {
            const nextTo = dropSlot(held.y, latestDragRef.current.draggablePins)
            setDrag((prev) => (prev && prev.to !== nextTo ? { ...prev, to: nextTo } : prev))
          }
        }
      }
      frame = requestAnimationFrame(step)
    })
    return () => cancelAnimationFrame(frame)
  }, [dragging])

  const beginPinDrag = (itemId: string, from: number, clientY: number, immediate: boolean) => {
    pointerRef.current?.cleanup?.()
    const state = {
      id: itemId,
      from,
      startY: clientY,
      y: clientY,
      active: immediate,
      cleanup: null as (() => void) | null
    }
    const onMove = (event: PointerEvent) => {
      state.y = event.clientY
      if (!state.active) {
        if (Math.abs(event.clientY - state.startY) < 5) return
        state.active = true
        suppressClickRef.current = true
      }
      const nextTo = dropSlot(event.clientY, latestDragRef.current.draggablePins)
      setDrag((prev) =>
        prev && prev.id === state.id && prev.to === nextTo ? prev : { id: state.id, from: state.from, to: nextTo }
      )
    }
    const finish = (commit: boolean) => {
      state.cleanup?.()
      if (pointerRef.current === state) pointerRef.current = null
      const activeDrag = latestDragRef.current.drag
      setDrag(null)
      if (state.active) {
        suppressClickRef.current = true
        window.setTimeout(() => {
          suppressClickRef.current = false
        }, 0)
      }
      if (commit && state.active) {
        const list = latestDragRef.current.draggablePins
        const currentTo = activeDrag?.id === state.id ? activeDrag.to : dropSlot(state.y, list)
        const targetIndex = currentTo > state.from ? currentTo - 1 : currentTo
        if (targetIndex !== state.from && targetIndex >= 0 && targetIndex < list.length) {
          latestDragRef.current.onReorderPins?.(
            list.map((entry) => entry.id),
            state.from,
            targetIndex
          )
        }
      }
    }
    const onUp = () => finish(true)
    const onCancel = () => finish(false)
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
    window.addEventListener("pointercancel", onCancel)
    state.cleanup = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
      window.removeEventListener("pointercancel", onCancel)
    }
    pointerRef.current = state
    if (immediate) setDrag({ id: itemId, from, to: from })
  }
  // eslint-disable-next-line react-hooks/incompatible-library -- this component opts out of compiler memoization
  const virtualizer = useVirtualizer({
    count: rows.length,
    enabled: windowed,
    getScrollElement: () => parent.current,
    getItemKey: (index) => rows[index]!.key,
    estimateSize: (index) => sizeOf(rows[index]!),
    overscan: 3,
    initialRect: { width: 400, height: 288 },
    initialOffset: () => (focusRef ? offsetOf(current) : 0),
    rangeExtractor: (range) => {
      const indices = defaultRangeExtractor(range)
      if (focused >= 0 && focused < rows.length && !indices.includes(focused)) indices.push(focused)
      return indices.sort((a, b) => a - b)
    }
  })
  const move = (index: number, direction: number) => {
    while (index >= 0 && index < rows.length && "heading" in rows[index]!) index += direction
    if (index < 0) {
      fallbackFocus.current?.focus()
      return
    }
    if (index >= rows.length) return
    setFocus({ key: rows[index]!.key, index, control: "radio" })
    pending.current = true
    if (windowed) virtualizer.scrollToIndex(index, { align: "auto" })
    // A mounted row may already be the retained index after focus returned to search.
    parent.current?.querySelector<HTMLElement>(`[data-model-index="${index}"] [role=${itemRole}]`)?.focus()
  }
  useImperativeHandle(ref, () => ({
    focusCurrent: () => move(current, 1),
    chooseFirst: () => {
      const first = rows.find((row) => "model" in row)
      if (first && "model" in first) onChoose(first.model.value)
    }
  }))
  useLayoutEffect(() => {
    if (focused < 0) return
    const key = rows[focused]!.key
    const control = focus?.key === key ? focus.control : "radio"
    const row = parent.current?.querySelector<HTMLElement>(`[data-model-index="${focused}"]`)
    const radio = row?.querySelector<HTMLElement>(`[role=${itemRole}]`)
    const target =
      (control === "pin"
        ? row?.querySelector<HTMLElement>("button[aria-pressed]")
        : control === "drag"
          ? row?.querySelector<HTMLElement>("[data-pin-handle]")
          : radio) ?? radio
    if (focus && (focus.index !== focused || focus.key !== key)) {
      // The rows moved under the focused one: follow it, keeping it in view if focus is here.
      setFocus({ key, index: focused, control })
      if (!inside.current) return
      if (windowed) virtualizer.scrollToIndex(focused, { align: "auto" })
      else target?.scrollIntoView({ block: "nearest" })
    }
    if (target && document.activeElement !== target && (inside.current || pending.current)) target.focus()
    if (target) pending.current = false
  }, [focus, focused, itemRole, rows, windowed, virtualizer])
  return (
    <div
      ref={parent}
      id={id}
      role={multi ? "group" : "radiogroup"}
      data-layout-audit-ignore="inset: Rows are full-width hover targets, edge to edge with the search field, their text 8 px in"
      aria-label={multi ? "Models" : "Model"}
      className="scroll-thumb-only max-h-80 min-h-12 shrink overflow-y-auto"
      onFocus={() => (inside.current = true)}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null
        if (next) {
          inside.current = parent.current?.contains(next) === true
          return
        }
        // Focus went nowhere: a row unmounted or moved under it (the render refocuses it), or a
        // click outside. Decided once this render has had its say.
        const target = event.target
        queueMicrotask(() => {
          inside.current = !target.isConnected || parent.current?.contains(document.activeElement) === true
        })
      }}
      onKeyDown={(event) => {
        const index = Number(
          (event.target as HTMLElement).closest<HTMLElement>("[data-model-index]")?.dataset.modelIndex ?? -1
        )
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return
        event.preventDefault()
        if (event.key === "Home") move(0, 1)
        else if (event.key === "End") move(rows.length - 1, -1)
        else move(index + (event.key === "ArrowDown" ? 1 : -1), event.key === "ArrowDown" ? 1 : -1)
      }}
    >
      {rows.length === 0 && <p className="px-2 py-2 text-sm text-muted">No matching models.</p>}
      <div
        className={`relative w-full${dragging ? " select-none" : ""}`}
        style={{ height: windowed ? virtualizer.getTotalSize() : offsetOf(rows.length) }}
      >
        {drag !== null && drag.to !== drag.from && drag.to !== drag.from + 1 && draggablePins.length > 0 && (
          <div
            aria-hidden
            data-pin-drop-indicator=""
            className="pointer-events-none absolute inset-x-1 z-20 h-1 rounded-full bg-accent"
            style={{
              top:
                (drag.to < draggablePins.length
                  ? draggablePins[drag.to]!.top
                  : draggablePins[draggablePins.length - 1]!.top + ROW) - 2
            }}
          />
        )}
        {(windowed
          ? virtualizer.getVirtualItems()
          : rows.map((row, index) => ({ index, key: row.key, start: offsetOf(index), size: sizeOf(row) }))
        ).map((item) => {
          const row = rows[item.index]!
          if ("heading" in row)
            return (
              <div
                key={item.key}
                data-model-index={item.index}
                data-model-heading=""
                className="absolute left-0 flex w-full items-end px-2 pb-1 text-xs font-medium text-muted"
                style={{ top: item.start, height: item.size }}
              >
                <span className="truncate">{row.heading}</span>
              </div>
            )
          const choice = "model" in row ? row.model : row.choice
          const checked = multi ? selectedValues.has(choice.value) : choice.value === value
          const disabled = multi && !checked && maxSelected !== undefined && selectedValues.size >= maxSelected
          const pinned = pins[choice.value] === true
          const pinIdx = "model" in row && row.pinnedSection && canReorder ? pinIndexById.get(choice.value) : undefined
          const isDragged = drag?.id === choice.value
          const defaultTooltip =
            "model" in row
              ? `Choose ${modelName(row.model)} (${row.model.modelKey ?? row.model.label}, ${modelConnection(row.model).name}). ${modelTime(used.get(row.model.value))}.${modelWindowHint(row.model)}`
              : (row.choice.description ?? `Choose ${row.choice.label}`)
          const tooltipText = rowTooltip ? rowTooltip(choice, checked, disabled) : defaultTooltip
          return (
            <div
              key={item.key}
              data-model-index={item.index}
              data-picker-row={choice.value}
              className={`absolute left-0 flex w-full items-center gap-1 rounded-md pe-2 ${checked ? "bg-accent/10" : "hover:bg-hover"} ${isDragged ? "opacity-50" : ""}`}
              style={{ top: item.start, height: item.size }}
              onFocus={(event) => {
                const el = event.target as HTMLElement
                const role = el.getAttribute("role")
                const control = el.closest("[data-pin-handle]")
                  ? "drag"
                  : role === "radio" || role === "checkbox"
                    ? "radio"
                    : "pin"
                if (focus?.key !== row.key || focus.index !== item.index || focus.control !== control)
                  setFocus({ key: row.key, index: item.index, control })
              }}
            >
              {pinIdx !== undefined && "model" in row && (
                <Tooltip label="Drag to reorder pinned model, or press Up/Down arrows.">
                  <button
                    type="button"
                    data-pin-handle=""
                    aria-label={`Reorder ${modelName(row.model)}`}
                    className="flex h-full w-6 shrink-0 cursor-grab touch-none items-center justify-center rounded-l-md ps-1 text-muted/60 outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset active:cursor-grabbing"
                    onPointerDown={(event) => {
                      if (event.button !== 0) return
                      event.preventDefault()
                      beginPinDrag(choice.value, pinIdx, event.clientY, true)
                    }}
                    onKeyDown={(event) => {
                      const nextIdx =
                        event.key === "ArrowUp" ? pinIdx - 1 : event.key === "ArrowDown" ? pinIdx + 1 : null
                      if (nextIdx === null || nextIdx < 0 || nextIdx >= draggablePins.length) return
                      event.preventDefault()
                      event.stopPropagation()
                      onReorderPins?.(
                        draggablePins.map((entry) => entry.id),
                        pinIdx,
                        nextIdx
                      )
                    }}
                  >
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                      <circle cx="5.5" cy="3.5" r="1.25" />
                      <circle cx="10.5" cy="3.5" r="1.25" />
                      <circle cx="5.5" cy="8" r="1.25" />
                      <circle cx="10.5" cy="8" r="1.25" />
                      <circle cx="5.5" cy="12.5" r="1.25" />
                      <circle cx="10.5" cy="12.5" r="1.25" />
                    </svg>
                  </button>
                </Tooltip>
              )}
              <Tooltip label={tooltipText}>
                <button
                  type="button"
                  role={itemRole}
                  disabled={disabled}
                  {...(rowDataAttr === "subagent-add" && !checked && "model" in row
                    ? { "data-subagent-add": choice.value }
                    : {})}
                  aria-label={choice.label}
                  aria-checked={checked}
                  {...("model" in row
                    ? {
                        "aria-description": multi
                          ? `${modelConnection(row.model).name}. ${modelDetail(used.get(row.model.value))}`
                          : modelDetail(used.get(row.model.value))
                      }
                    : row.choice.description
                      ? { "aria-description": row.choice.description }
                      : {})}
                  ref={
                    checked && item.index === current ? (focusRef as RefObject<HTMLButtonElement | null>) : undefined
                  }
                  onPointerDown={(event) => {
                    if (pinIdx === undefined || event.button !== 0 || event.pointerType !== "mouse") return
                    beginPinDrag(choice.value, pinIdx, event.clientY, false)
                  }}
                  onClick={() => {
                    if (suppressClickRef.current || disabled) return
                    onChoose(choice.value)
                  }}
                  className={`flex h-full min-w-0 flex-1 items-center gap-2 rounded-md ${pinIdx !== undefined ? "pe-2 ps-0.5" : "px-2"} text-left outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset disabled:opacity-50`}
                >
                  {multi && (
                    <span
                      aria-hidden
                      className={`flex size-4 shrink-0 items-center justify-center rounded-sm border ${checked ? "border-accent bg-accent text-accent-contrast" : "border-border"}`}
                    >
                      {checked && <Icon name="check" size={12} />}
                    </span>
                  )}
                  <span className="flex min-w-0 flex-1 flex-col justify-center">
                    <span className={`truncate text-sm ${checked ? "font-medium" : ""}`}>
                      {"model" in row ? modelName(row.model) : row.choice.label}
                    </span>
                    {"model" in row ? (
                      <Facts model={row.model} used={used.get(row.model.value)} mixed={row.mixed} />
                    ) : (
                      row.choice.description && (
                        <span className="truncate text-xs text-muted">{row.choice.description}</span>
                      )
                    )}
                  </span>
                </button>
              </Tooltip>
              {!multi && checked && (
                <span aria-hidden className="flex size-6 shrink-0 items-center justify-center text-accent">
                  <Icon name="check" size={16} />
                </span>
              )}
              {"model" in row ? (
                <ToggleIconButton
                  quiet
                  label={`${pinned ? "Unpin" : "Pin"} ${row.model.label}`}
                  icon="pin"
                  pressed={pinned}
                  disabled={!pinsReady}
                  hint={
                    pinsReady
                      ? pinned
                        ? `Unpin ${modelName(row.model)}: it leaves the top of the list.`
                        : `Pin ${modelName(row.model)} to the top of the list.`
                      : "Model pins are loading"
                  }
                  onClick={() => onPin(row.model.value)}
                />
              ) : (
                // The same end as a model's row, so every row's check lines up.
                <span aria-hidden className="size-8 shrink-0" />
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
