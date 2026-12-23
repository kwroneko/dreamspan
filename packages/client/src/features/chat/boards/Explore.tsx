import { useEffect, useMemo, useState } from "react"
import type { Board, BoardItem, BoardPoint } from "@dreamspan/shared/board.ts"
import { cellName, publicBoard, type BoardResult } from "@dreamspan/shared/boardEngine.ts"
import { Button } from "../../../ui/Button.tsx"
import { Icon } from "../../../ui/Icon.tsx"
import { MapButton, MapSurface } from "./MapSurface.tsx"
import { atCell, piecePoint, piecesAt, sameCell } from "./scene.ts"

export function Explore({
  scene,
  insert,
  branch,
  adding,
  inline
}: {
  inline: boolean
  branch: string | undefined
  adding: boolean
  scene: Board
  insert: (reference: string) => void
}) {
  const board = useMemo(() => publicBoard(scene), [scene])
  const [grid, setGrid] = useState(board.grid)
  const [labels, setLabels] = useState(true)
  const [selected, select] = useState<{ point: BoardPoint; id?: string | undefined } | null>(null)
  const [measure, start] = useState(false)
  const [diagonal, allow] = useState(false)
  const [target, aim] = useState<BoardPoint | null>(null)
  const subject = board.items.find((t) => t.id === selected?.id)
  // Taps cycle at the hit cell, but measuring and referencing a token follows its exact centre.
  const point = useMemo(
    () => (subject?.kind === "token" ? piecePoint(subject) : (selected?.point ?? null)),
    [selected, subject]
  )
  function pick(p: BoardPoint, exact: BoardPoint) {
    if (measure && point) {
      aim(p)
      return
    }
    const stack = piecesAt(board, exact)
    const index = selected && sameCell(p, selected.point) ? stack.findIndex((t) => t.id === selected?.id) + 1 : 0
    select({ point: p, id: stack[index % stack.length]?.id })
  }
  const go = (t: BoardItem) => {
    select({ point: atCell(piecePoint(t)), id: t.id })
    aim(null)
  }
  const request = useMemo(
    () =>
      point && target
        ? { board, query: { from: point, to: target, diagonal, ignore: subject?.kind === "token" ? [subject.id] : [] } }
        : null,
    [board, point, target, subject, diagonal]
  )
  const [answer, setAnswer] = useState<{ request: typeof request; result: BoardResult | null } | null>(null)
  useEffect(() => {
    if (!request) return
    const worker = new Worker(new URL("./measure.worker.ts", import.meta.url), { type: "module" })
    worker.onmessage = ({ data }: MessageEvent<BoardResult | null>) => {
      setAnswer({ request, result: data })
      worker.terminate()
    }
    worker.onerror = () => {
      setAnswer({ request, result: null })
      worker.terminate()
    }
    worker.postMessage(request)
    return () => worker.terminate()
  }, [request])
  const result = answer?.request === request ? answer.result : undefined
  const distance = (units: number) => Number(units.toFixed(2)) + " " + board.unit
  const tokens = board.items.filter((t) => t.kind === "token")
  const name =
    subject?.label ||
    subject?.mark ||
    (subject && ["wall", "door", "token", "prop"].includes(subject.kind) ? subject.kind : null)
  const location = point ? [name, cellName(point)].filter(Boolean).join(" · ") : ""
  const path = result?.length == null ? "No route" : distance(result.length) + " by path"
  const sight = result?.clear ? "Clear sight" : "Sight blocked"
  const route =
    target && result
      ? " → " +
        cellName(target) +
        " · " +
        path +
        (diagonal ? " (diagonals allowed)" : " (orthogonal only)") +
        " · " +
        sight
      : ""
  return (
    <div
      className={`flex min-h-0 flex-1 flex-col overflow-hidden rounded-b-[inherit] ${inline ? "min-h-48! @min-[38rem]/maps:min-h-36! @min-[38rem]/maps:flex-row" : ""}`}
    >
      <MapSurface
        board={board}
        grid={grid}
        labels={labels}
        onPick={pick}
        point={target ?? point}
        anchor={target ? point : null}
        route={result?.path ?? (target && point ? [point, target] : null)}
        overlay={
          <>
            <MapButton label="Show grid" icon="mapGrid" selected={grid} run={() => setGrid(!grid)} />
            <MapButton label="Show labels" icon="type" selected={labels} run={() => setLabels(!labels)} />
            <MapButton
              label="Measure route"
              icon="route"
              selected={measure}
              run={() => {
                start(!measure)
                aim(null)
              }}
            />
          </>
        }
      />
      <div
        className={`flex shrink-0 flex-col overflow-auto border-t border-border text-sm ${inline ? "max-h-[36%] gap-1 px-2 py-1 @min-[38rem]/maps:max-h-none @min-[38rem]/maps:w-64 @min-[38rem]/maps:gap-3 @min-[38rem]/maps:border-t-0 @min-[38rem]/maps:border-l @min-[38rem]/maps:p-3" : "max-h-[34%] gap-2 p-3"}`}
      >
        {tokens.length > 0 && (
          <div className={`flex shrink-0 gap-1 overflow-x-auto pb-0.5 ${inline ? "@min-[38rem]/maps:flex-wrap" : ""}`}>
            {tokens.map((t) => (
              <Button
                key={t.id}
                variant={subject === t ? "secondary" : "ghost"}
                hint={"Locate " + (t.label || "token")}
                onClick={() => go(t)}
              >
                <span
                  className="size-2.5 rounded-full border border-border"
                  style={{ backgroundColor: t.fill ?? "currentColor" }}
                />
                {t.label || "Token"}
                <span className="text-xs text-muted">{cellName(atCell(piecePoint(t)))}</span>
              </Button>
            ))}
          </div>
        )}
        <div
          className={`flex shrink-0 items-center justify-between gap-2 ${inline ? "@min-[38rem]/maps:flex-col @min-[38rem]/maps:items-stretch" : ""}`}
        >
          <div aria-live="polite" className="min-w-0 wrap-anywhere">
            <div className="font-medium">
              {point
                ? location + (target ? " → " + cellName(target) : "")
                : measure
                  ? "Select a starting cell"
                  : "Select a piece or a cell"}
            </div>
            <div className="text-muted">
              {measure
                ? target
                  ? result
                    ? path + " · " + distance(result.distance) + " direct · " + sight
                    : result === null
                      ? "Cannot measure this route."
                      : "Measuring…"
                  : point
                    ? "Select a destination."
                    : "Measure a path and line of sight."
                : (subject?.kind === "door" ? (subject.open ? "Open · " : "Closed · ") : "") +
                  (subject?.detail || (!point && board.summary) || "1 cell = " + distance(board.scale))}
            </div>
          </div>
          {point && (
            <Button
              variant="secondary"
              disabled={adding || (!!target && !result)}
              hint={
                branch
                  ? "Add to the draft for “" + branch + "” without sending"
                  : "Add this reference to your draft without sending"
              }
              onClick={() => insert("[" + board.name + " · " + location + route + "]")}
            >
              <Icon name="write" size={15} />
              Add to chat
            </Button>
          )}
        </div>
        {measure && (
          <div className="flex shrink-0 items-center justify-between gap-1">
            <Button
              variant="ghost"
              aria-pressed={diagonal}
              hint="Switch between four and eight directions"
              onClick={() => allow(!diagonal)}
            >
              {diagonal ? "Diagonals allowed" : "Orthogonal only"}
            </Button>
            <Button
              variant="ghost"
              hint="Pick a new starting point"
              onClick={() => {
                aim(null)
                select(null)
              }}
            >
              Reset
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
