import {
  createElement,
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode
} from "react"
import type { Board, BoardPoint } from "@dreamspan/shared/board.ts"
import { boardArt, type Ink } from "@dreamspan/shared/boardArt.ts"
import { cellName, boardMediaIds } from "@dreamspan/shared/boardEngine.ts"
import { Button } from "../../../ui/Button.tsx"
import { Icon, type IconName } from "../../../ui/Icon.tsx"
import { mediaUrl } from "../../../ui/mediaImage.ts"

function element(node: Ink, index: number): ReactNode {
  return createElement(
    node.tag,
    { ...node.attrs, key: index },
    typeof node.children === "string" ? node.children : node.children?.map(element)
  )
}

export const Artwork = memo(function Artwork({
  board,
  grid,
  labels = true
}: {
  board: Board
  grid: boolean
  labels?: boolean
}) {
  const prefix = useId()
  const layers = useMemo(
    () =>
      boardArt(board, prefix, { grid, labels, media: new Map(boardMediaIds(board).map((id) => [id, mediaUrl(id)])) }),
    [board, prefix, grid, labels]
  )
  return (
    <svg width={board.width} height={board.height} viewBox={`0 0 ${board.width} ${board.height}`} overflow="hidden">
      {layers.map(element)}
    </svg>
  )
})

export function MapButton({
  label,
  icon,
  run,
  selected,
  disabled
}: {
  label: string
  icon: IconName
  run: () => void
  selected?: boolean
  disabled?: boolean
}) {
  return (
    <Button
      variant={selected ? "secondary" : "ghost"}
      hint={label}
      aria-label={label}
      aria-pressed={selected}
      disabled={disabled ?? false}
      className="size-9 shrink-0 px-0!"
      onClick={run}
    >
      <Icon name={icon} size={17} />
    </Button>
  )
}
interface Frame {
  x: number
  y: number
  zoom: number
}
const home: Frame = { x: 0, y: 0, zoom: 1 }
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(x, hi))
function fit(frame: Frame, w: number, h: number): Frame {
  const maxX = (w * (frame.zoom - 1)) / 2,
    maxY = (h * (frame.zoom - 1)) / 2
  return { ...frame, x: clamp(frame.x, -maxX, maxX), y: clamp(frame.y, -maxY, maxY) }
}
const dist = ([x, y]: BoardPoint, [u, v]: BoardPoint) => Math.hypot(u - x, v - y)
const mid = ([x, y]: BoardPoint, [u, v]: BoardPoint): BoardPoint => [(x + u) / 2, (y + v) / 2]
const xy = (e: { clientX: number; clientY: number }): BoardPoint => [e.clientX, e.clientY]
const focus = (point: BoardPoint, zoom: number, current: Frame, w: number, h: number): Frame => {
  const k = clamp(zoom, 1, Math.max(8, Math.max(w, h) / 3))
  const z = k / current.zoom
  return fit({ x: point[0] - (point[0] - current.x) * z, y: point[1] - (point[1] - current.y) * z, zoom: k }, w, h)
}

export function MapSurface({
  board,
  grid,
  labels,
  onPick,
  point,
  anchor,
  route,
  overlay
}: {
  board: Board
  grid: boolean
  labels: boolean
  onPick: (point: BoardPoint, exact: BoardPoint) => void
  point: BoardPoint | null
  anchor?: BoardPoint | null | undefined
  route?: ReadonlyArray<BoardPoint> | null | undefined
  overlay?: ReactNode
}) {
  const svg = useRef<SVGSVGElement>(null)
  const [frame, setFrame] = useState(home)
  const [cursor, setCursor] = useState<BoardPoint | null>(null)
  const { width: w, height: h } = board
  const pointers = useRef(new Map<number, BoardPoint>())
  const start = useRef<BoardPoint | null>(null)
  const moved = useRef(false)
  const step = 1 / frame.zoom
  const local = (client: BoardPoint): BoardPoint => {
    const matrix = svg.current!.getScreenCTM()!.inverse()
    const p = new DOMPoint(...client).matrixTransform(matrix)
    return [p.x - w / 2, p.y - h / 2]
  }
  const project = (client: BoardPoint): BoardPoint => {
    const [x, y] = local(client)
    return [(x - frame.x) * step + w / 2, (y - frame.y) * step + h / 2]
  }
  function pick(client: BoardPoint) {
    const [x, y] = project(client)
    if (x >= 0 && x < w && y >= 0 && y < h) onPick([Math.floor(x), Math.floor(y)], [x - 0.5, y - 0.5])
  }
  const slide = (e: PointerEvent<SVGSVGElement>) => {
    const now = xy(e),
      last = pointers.current.get(e.pointerId)
    if (!last) {
      if (e.pointerType === "mouse") {
        const [x, y] = project(now)
        setCursor(x >= 0 && x < w && y >= 0 && y < h ? [Math.floor(x), Math.floor(y)] : null)
      }
      return
    }
    if (!moved.current && start.current && dist(start.current, now) < 5) return
    moved.current = true
    const other = [...pointers.current].find(([id]) => id !== e.pointerId)?.[1]
    const from = local(other ? mid(last, other) : last),
      to = local(other ? mid(now, other) : now)
    const ratio = other ? dist(now, other) / Math.max(1, dist(last, other)) : 1
    pointers.current.set(e.pointerId, now)
    setFrame((old) => {
      const f = focus(from, old.zoom * ratio, old, w, h)
      return fit({ ...f, x: f.x + to[0] - from[0], y: f.y + to[1] - from[1] }, w, h)
    })
  }
  useEffect(() => {
    const el = svg.current!
    // The surface can arrive after the panel while the board loads. Only
    // take over focus if the panel still owns it.
    if (el.closest("[data-inline-map]") === document.activeElement) el.focus({ preventScroll: true })
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      const matrix = el.getScreenCTM()
      if (!matrix) return
      const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse())
      setFrame((old) =>
        focus([p.x - w / 2, p.y - h / 2], old.zoom * Math.exp(clamp(-e.deltaY * 0.002, -0.5, 0.5)), old, w, h)
      )
    }
    el.addEventListener("wheel", wheel, { passive: false })
    return () => el.removeEventListener("wheel", wheel)
  }, [w, h])
  const zoom = (factor: number) => setFrame((f) => focus([0, 0], f.zoom * factor, f, w, h))
  const marker = (p: BoardPoint) => (
    <rect
      x={p[0] + 0.035}
      y={p[1] + 0.035}
      width={0.93}
      height={0.93}
      rx={0.12}
      fill="currentColor"
      fillOpacity=".15"
      stroke="currentColor"
      strokeWidth={0.072}
    />
  )
  const path = route?.map(([x, y]) => `${x + 0.5},${y + 0.5}`).join(" ")
  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-canvas">
      <div className="flex min-h-0 flex-1 p-2">
        <svg
          ref={svg}
          role="application"
          aria-label={`Map of ${board.name}. Use arrows to explore, Enter to select, plus or minus to zoom.`}
          tabIndex={0}
          viewBox={`0 0 ${w} ${h}`}
          className="min-h-0 w-full flex-1 touch-none select-none rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-focus"
          style={{ cursor: frame.zoom > 1 ? "grab" : "crosshair" }}
          onPointerDown={(e) => {
            if (e.button !== 0) return
            e.currentTarget.setPointerCapture(e.pointerId)
            pointers.current.set(e.pointerId, xy(e))
            moved.current = pointers.current.size > 1
            start.current = xy(e)
          }}
          onPointerMove={slide}
          onPointerUp={(e) => {
            if (pointers.current.delete(e.pointerId) && !moved.current) pick(xy(e))
          }}
          onLostPointerCapture={(e) => {
            pointers.current.delete(e.pointerId)
          }}
          onPointerLeave={() => setCursor(null)}
          onKeyDown={(e) => {
            if (e.ctrlKey || e.altKey || e.metaKey) return
            const p = cursor ?? point ?? [0, 0]
            if (e.key === "Enter" || e.key === " ") onPick(p, p)
            else if (e.key === "+" || e.key === "=") zoom(1.4)
            else if (e.key === "-") zoom(0.7)
            else if (e.key === "0") setFrame(home)
            else if (e.key.startsWith("Arrow")) {
              const x = clamp(p[0] + Number(e.key === "ArrowRight") - Number(e.key === "ArrowLeft"), 0, w - 1)
              const y = clamp(p[1] + Number(e.key === "ArrowDown") - Number(e.key === "ArrowUp"), 0, h - 1)
              setCursor([x, y])
              setFrame((f) => fit({ ...f, x: (w / 2 - x - 0.5) * f.zoom, y: (h / 2 - y - 0.5) * f.zoom }, w, h))
            } else return
            e.preventDefault()
            e.stopPropagation()
          }}
        >
          <g
            transform={`translate(${w / 2 + frame.x} ${h / 2 + frame.y}) scale(${frame.zoom}) translate(${-w / 2} ${-h / 2})`}
          >
            <Artwork board={board} grid={grid} labels={labels} />
            <g className="text-accent">
              {cursor && (
                <rect
                  x={cursor[0]}
                  y={cursor[1]}
                  width="1"
                  height="1"
                  stroke="currentColor"
                  strokeWidth=".048"
                  fill="currentColor"
                  fillOpacity=".16"
                />
              )}
              {path && (
                <>
                  <polyline
                    points={path}
                    fill="none"
                    strokeWidth=".19"
                    className="stroke-canvas"
                    strokeLinejoin="round"
                  />
                  <polyline
                    points={path}
                    fill="none"
                    strokeWidth=".12"
                    stroke="currentColor"
                    strokeLinejoin="round"
                    strokeDasharray={route?.length === 2 ? ".23 .1" : undefined}
                  />
                </>
              )}
              {anchor && marker(anchor)}
              {point && marker(point)}
            </g>
          </g>
        </svg>
      </div>
      <div className="flex min-h-10 items-center gap-0.5 border-t border-border bg-surface px-2">
        <span className="min-w-9 text-sm font-medium tabular-nums" aria-live="polite">
          {cursor ? cellName(cursor) : point ? cellName(point) : "—"}
        </span>
        {overlay}
        <span className="flex-1" />
        <MapButton icon="minus" label="Zoom out" disabled={frame.zoom <= 1} run={() => zoom(1 / 1.45)} />
        <Button
          variant="ghost"
          className="min-w-14 px-1! tabular-nums"
          hint="Fit map"
          aria-label="Fit map"
          onClick={() => setFrame(home)}
        >
          {Math.round(frame.zoom * 100)}%
        </Button>
        <MapButton icon="plus" label="Zoom in" run={() => zoom(1.45)} />
      </div>
    </div>
  )
}
