import { useState } from "react"
import {
  type Board,
  type BoardChange,
  type BoardItem,
  type BoardKind,
  type BoardPoint
} from "@dreamspan/shared/board.ts"
import { atCell, piecePoint, piecesAt, relocate, freshId, paints } from "./scene.ts"
import { boardProblem, cellName, publicBoard } from "@dreamspan/shared/boardEngine.ts"
import { Button } from "../../../ui/Button.tsx"
import { Checkbox } from "../../../ui/Choice.tsx"
import { Select } from "../../../ui/Select.tsx"
import { UserDraftStatus } from "../../editor/userDraft.tsx"
import { useDurableForm } from "../../editor/durable.tsx"
import { uploadImage } from "../images.tsx"
import { MapButton, MapSurface } from "./MapSurface.tsx"
import { Properties, Setup, choices } from "./Inspector.tsx"

interface Props {
  board: Board
  target: string
  revision: string
  activate: boolean
  creating: boolean
  wasActive: boolean
  missing: boolean
  save: (change: BoardChange) => Promise<boolean>
  done: (visible: boolean) => void
  cancel: () => void
}
type Tool = "select" | BoardKind
const tools = choices([
  "select",
  "token",
  "door",
  "prop",
  "text",
  "wall",
  "rect",
  "line",
  "circle",
  "polygon"
] as const satisfies readonly Tool[])
const title = (t: BoardItem) =>
  [t.label || t.mark || t.kind, cellName(atCell(piecePoint(t))), t.hidden ? "Hidden" : ""].filter(Boolean).join(" · ")
function make(kind: BoardKind, points: readonly BoardPoint[]): BoardItem {
  const [x, y] = points[0]!,
    [u, v] = points[1] ?? points[0]!
  const id = freshId()
  switch (kind) {
    case "wall":
    case "polygon":
    case "line":
      return { id, kind, points }
    case "rect":
      return { id, kind, x: Math.min(x, u), y: Math.min(y, v), width: Math.abs(u - x) + 1, height: Math.abs(v - y) + 1 }
    case "circle":
      return { id, kind, x, y, radius: Math.hypot(u - x, v - y) || 0.5 }
    case "token":
      return { id, kind, x, y, label: "Token", fill: paints[0] }
    case "prop":
      return { id, kind, x, y, mark: "pillar" }
    case "text":
      return { id, kind, x, y, label: "Label" }
    case "door":
      return { id, kind, x, y }
  }
}
export function Editor(props: Props) {
  const { target, revision, activate, cancel, done, save } = props
  const initial = { board: props.board, revision, activate }
  const form = useDurableForm(target, "Story map", initial)
  const { board } = form.values
  const [history, remember] = useState<readonly Board[]>([])
  const [error, warn] = useState("")
  const [busy, lock] = useState(false)
  const [tab, display] = useState<"setup" | "pieces">("setup")
  const [selected, select] = useState("")
  const [moving, move] = useState(false)
  const [grid, toggle] = useState(true)
  const [player, preview] = useState(false)
  const [tool, draw] = useState<Tool>("select")
  const [points, trace] = useState<readonly BoardPoint[]>([])
  const conflict = !props.creating && (revision !== form.values.revision || props.missing)
  if (!form.ready)
    return (
      <div className="p-3 text-sm">
        Opening editor…{" "}
        <Button variant="ghost" hint="Back to maps" onClick={cancel}>
          Back
        </Button>
      </div>
    )
  if (
    (props.missing && form.draft.text === JSON.stringify(initial)) ||
    !board ||
    board.id !== props.board.id ||
    !Array.isArray(board.items)
  )
    return (
      <div className="p-3 text-sm">
        This map is unavailable.{" "}
        <Button hint="Return to the story maps" onClick={cancel}>
          Back
        </Button>
      </div>
    )
  const problem = boardProblem(board)
  const scene = problem ? initial.board : board
  const item = board.items.find((t) => t.id === selected)
  const set = (next: Board) => {
    remember((prev) => [...prev.slice(-29), board])
    form.edit({ board: next })
    warn("")
  }
  const replace = (next: BoardItem) => set({ ...board, items: board.items.map((t) => (t.id === next.id ? next : t)) })
  const reset = (id = "") => {
    select(id)
    move(false)
    trace([])
    draw("select")
  }
  const add = (piece: BoardItem) => {
    set({ ...board, items: [...board.items, piece] })
    reset(piece.id)
  }
  const pick = (p: BoardPoint, exact: BoardPoint) => {
    if (player || busy) return
    display("pieces")
    if (moving && item) {
      const next = relocate(item, p)
      const issue = boardProblem({ ...board, items: board.items.map((t) => (t === item ? next : t)) })
      if (issue) {
        warn("The piece would extend beyond the map. Pick another cell.")
        return
      }
      replace(next)
      reset(item.id)
      return
    }
    if (tool === "select") {
      const stack = piecesAt(scene, exact)
      const index = stack.findIndex((t) => t.id === selected) + 1
      reset(stack[index % stack.length]?.id)
      return
    }
    const next = [...points, p]
    if (tool === "polygon" || (["wall", "line", "rect", "circle"].includes(tool) && next.length === 1)) trace(next)
    else add(make(tool, next))
  }
  const upload = async (file: File, t?: BoardItem) => {
    lock(true)
    try {
      const mediaId = await uploadImage(file)
      if (t) replace({ ...t, mediaId })
      else {
        const image = new Image()
        const url = URL.createObjectURL(file)
        try {
          image.src = url
          await image.decode()
          const scale = Math.min(board.width / image.naturalWidth, board.height / image.naturalHeight)
          const width = scale * image.naturalWidth,
            height = scale * image.naturalHeight
          set({
            ...board,
            background: { mediaId, width, height, x: (board.width - width) / 2, y: (board.height - height) / 2 }
          })
        } finally {
          URL.revokeObjectURL(url)
        }
      }
    } catch (err) {
      warn(err instanceof Error ? err.message : "Image upload failed.")
    } finally {
      lock(false)
    }
  }
  const finish = async (discard: boolean) => {
    lock(true)
    try {
      if (discard) {
        if (await form.draft.discard()) cancel()
      } else if (
        await form.commit(async (values) => {
          const next = conflict
            ? { ...values.board, id: freshId(), name: values.board.name.slice(0, 95) + " copy" }
            : values.board
          return save({
            board: next,
            revision: conflict || props.creating ? revision : values.revision,
            ...(conflict ? {} : values.activate ? { active: next.id } : props.wasActive ? { active: null } : {})
          })
        })
      )
        done(!conflict && form.values.activate)
    } finally {
      lock(false)
    }
  }
  const last = history.at(-1)
  const status = moving
    ? "Pick a destination"
    : tool === "polygon"
      ? "Tap each corner"
      : points.length
        ? "Pick the other end"
        : tool === "select"
          ? "Select a piece"
          : "Tap to place a " + tool
  return (
    <>
      <div className="flex min-h-11 shrink-0 items-center gap-1 border-b border-border px-2">
        <h2 className="min-w-0 flex-1 truncate font-semibold">{player ? "Player view" : "Edit map"}</h2>
        <MapButton icon="close" label="Close and keep draft" run={cancel} disabled={busy} />
        <MapButton
          label="Undo map edit"
          icon="undo"
          disabled={!last || busy || player}
          run={() => {
            if (last) {
              form.edit({ board: last })
              remember(history.slice(0, -1))
              reset()
            }
          }}
        />
        <MapButton
          label="Player view"
          icon={player ? "eye" : "eyeOff"}
          selected={player}
          run={() => preview(!player)}
        />
        <Button variant="ghost" hint="Discard this draft" disabled={busy} onClick={() => void finish(true)}>
          Discard
        </Button>
        <Button
          variant="primary"
          hint={conflict ? "Save a separate offstage version" : "Save changes to this story"}
          disabled={busy || !!problem}
          onClick={() => void finish(false)}
        >
          {conflict ? "Save copy" : "Save"}
        </Button>
      </div>
      <UserDraftStatus draft={form.draft} />
      {conflict && !busy && (
        <div role="status" className="px-3 py-1 text-sm">
          The story map changed while you were editing. Save a separate copy or discard your draft.
        </div>
      )}
      {(error || problem) && (
        <div role="alert" className="max-h-20 overflow-auto px-3 py-1 text-sm wrap-anywhere text-danger">
          {error || problem}
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col @min-[46rem]/maps:flex-row" inert={busy}>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {!player && (
            <div className="flex shrink-0 items-center gap-2 border-b border-border p-2 text-sm">
              <Select
                ariaLabel="Drawing tool"
                className="max-w-32!"
                items={tools}
                value={tool}
                onValueChange={(next) => {
                  reset()
                  draw(next)
                  display("pieces")
                }}
              />
              <span className="min-w-0 flex-1 truncate text-muted">{status}</span>
              {tool === "polygon" && (
                <Button
                  variant="secondary"
                  disabled={points.length < 3}
                  hint="Join the last point to the first"
                  onClick={() => add(make("polygon", points))}
                >
                  Finish
                </Button>
              )}
              {(moving || tool !== "select") && <MapButton icon="close" label="Stop drawing" run={() => reset()} />}
            </div>
          )}
          <MapSurface
            board={player ? publicBoard(scene) : scene}
            grid={player ? scene.grid : grid}
            labels
            onPick={pick}
            point={player ? null : (points.at(-1) ?? (item ? atCell(piecePoint(item)) : null))}
            route={player ? null : points}
            overlay={
              player ? null : (
                <MapButton icon="mapGrid" label="Alignment grid" selected={grid} run={() => toggle(!grid)} />
              )
            }
          />
        </div>
        {!player && (
          <section className="flex h-[43%] shrink-0 flex-col border-t border-border @min-[46rem]/maps:h-auto @min-[46rem]/maps:w-80 @min-[46rem]/maps:border-t-0 @min-[46rem]/maps:border-l">
            <div className="flex shrink-0 gap-1 border-b border-border p-1">
              <Button
                variant={tab === "setup" ? "secondary" : "ghost"}
                className="flex-1"
                hint="Dimensions, scale and background"
                onClick={() => {
                  display("setup")
                  reset()
                }}
              >
                Map setup
              </Button>
              <Button
                variant={tab === "pieces" ? "secondary" : "ghost"}
                className="flex-1"
                hint="Inspect all pieces, including hidden ones"
                onClick={() => display("pieces")}
              >
                Pieces · {board.items.length}
              </Button>
            </div>
            <div key={tab + selected} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
              {tab === "setup" ? (
                <>
                  <Checkbox checked={form.values.activate} onCheckedChange={(activate) => form.edit({ activate })}>
                    Show in chat after saving
                  </Checkbox>
                  <Setup board={board} set={set} upload={(file) => void upload(file)} />
                </>
              ) : (
                <>
                  <Select
                    ariaLabel="Map piece"
                    placeholder="Choose a piece"
                    value={item?.id ?? ""}
                    items={board.items.map((t) => ({ value: t.id, label: title(t) }))}
                    onValueChange={(id) => reset(id)}
                  />
                  {item ? (
                    <Properties
                      item={item}
                      replace={replace}
                      upload={(file) => void upload(file, item)}
                      remove={() => {
                        set({ ...board, items: board.items.filter((t) => t !== item) })
                        reset()
                      }}
                      move={() => move(true)}
                    />
                  ) : (
                    <p className="text-sm text-muted">
                      Choose a drawing tool above the map to add a piece. Tap a stack again to select the piece
                      underneath.
                    </p>
                  )}
                </>
              )}
            </div>
          </section>
        )}
      </div>
    </>
  )
}
