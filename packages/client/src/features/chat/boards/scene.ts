import type { Board, BoardItem, BoardPoint } from "@dreamspan/shared/board.ts"

export type Template = "blank" | "chapel" | "crossing"
export { uuid as freshId } from "../../../uuid.ts"
export const paints = ["#286f83", "#b14e38", "#4c865b", "#85599a", "#b88636", "#404961", "#e5d7af", "#393934"] as const

/** Ordinary editable features, including the terrain. Nothing attached to a template after creation. */
export function newScene(template: Template, id: string): Board {
  const items: BoardItem[] = []
  const put = (item: Omit<BoardItem, "id">) => items.push({ ...item, id: "piece" + (items.length + 1) })
  const base: Board = {
    id,
    name: "New map",
    width: 20,
    height: 14,
    theme: "parchment",
    scale: 5,
    unit: "ft",
    grid: true,
    items
  }
  if (template === "blank") return base
  if (template === "crossing") {
    const river: BoardPoint[] = [
      [8, 0],
      [8, 1],
      [9, 2],
      [9, 4],
      [8, 5],
      [8, 7],
      [9, 8],
      [9, 10],
      [10, 11],
      [10, 13]
    ]
    put({
      kind: "line",
      points: [
        [0, 9],
        [3, 9],
        [6, 7],
        [8, 6],
        [12, 6],
        [15, 4],
        [19, 4]
      ],
      stroke: "#beaa7b",
      weight: 0.72
    })
    put({ kind: "line", points: river, stroke: "#354e4a", weight: 1.55 })
    put({ kind: "line", points: river, stroke: "#56979a", weight: 1.29 })
    put({ kind: "line", points: river, stroke: "#98c2af", weight: 0.07 })
    for (const x of [7, 7.5, 8, 8.5, 9, 9.5]) put({ kind: "rect", x, y: 5.8, width: 0.5, height: 1.4, fill: "#bd8951" })
    for (const [x, y] of [
      [1, 1],
      [2, 1],
      [2, 2],
      [1, 3],
      [3, 2],
      [3, 3],
      [4, 2],
      [5, 4],
      [1, 7],
      [2, 6],
      [11, 1],
      [12, 1],
      [13, 2],
      [16, 1],
      [18, 2],
      [17, 2],
      [12, 9],
      [14, 10],
      [17, 9],
      [18, 10],
      [16, 11],
      [17, 11],
      [15, 12],
      [13, 12],
      [5, 11],
      [4, 12],
      [2, 11],
      [2, 12]
    ] as const)
      put({ kind: "prop", x, y, mark: "tree", blocksMove: true })
    put({ kind: "prop", x: 14, y: 7, mark: "tent", label: "Camp" })
    put({ kind: "prop", x: 15, y: 7, mark: "torch" })
    put({ kind: "prop", x: 6, y: 5, mark: "rock" })
    put({ kind: "text", x: 14, y: 8, label: "Wayfarer's camp" })
    return { ...base, name: "River crossing", theme: "forest", grid: false }
  }
  const wall = (...points: BoardPoint[]) => put({ kind: "wall", points, weight: 0.3 })
  put({ kind: "rect", x: 2, y: 1, width: 12, height: 10, fill: "#837f6f", opacity: 0.54 })
  put({ kind: "rect", x: 6.25, y: 2, width: 3.5, height: 8, fill: "#803f3e", stroke: "#d8b273", weight: 0.1 })
  put({ kind: "rect", x: 6.5, y: 2.25, width: 3, height: 7.5, fill: "#793839", stroke: "#c5975b", weight: 0.04 })
  put({
    kind: "polygon",
    points: [
      [7.5, 4],
      [8.5, 5],
      [7.5, 6],
      [6.5, 5]
    ],
    fill: "#ae7648",
    stroke: "#ddb562"
  })
  wall([6, 10], [2, 10], [2, 1], [13, 1], [13, 10], [8, 10])
  wall([0, 8], [1, 8])
  wall([14, 8], [15, 8])
  put({ kind: "door", label: "Oak door", x: 7, y: 10 })
  for (const x of [4, 11]) for (const y of [3, 6, 9]) put({ kind: "prop", mark: "pillar", x, y })
  for (const x of [6, 9]) put({ kind: "prop", mark: "torch", x, y: 2 })
  put({ kind: "prop", mark: "altar", label: "Altar", x: 7.5, y: 2 })
  put({ kind: "prop", mark: "chest", label: "Offering box", x: 12, y: 2 })
  put({ kind: "prop", mark: "stairs", x: 3, y: 9 })
  put({ kind: "token", x: 6, y: 11, label: "Bram", fill: paints[0] })
  put({ kind: "token", x: 8, y: 11, label: "Elena", fill: paints[3] })
  put({ kind: "token", x: 10, y: 4, label: "Guard", hidden: true, fill: paints[1] })
  return { ...base, name: "Ruined chapel", width: 16, height: 13, theme: "stone" }
}

export const sameCell = (a: BoardPoint, b: BoardPoint) => a[0] === b[0] && a[1] === b[1]
export const atCell = ([x, y]: BoardPoint): BoardPoint => [Math.floor(x + 0.5), Math.floor(y + 0.5)]
export const piecePoint = (p: BoardItem): BoardPoint => p.points?.[0] ?? [p.x ?? 0, p.y ?? 0]
export function relocate(p: BoardItem, [x, y]: BoardPoint): BoardItem {
  const [a, b] = piecePoint(p)
  return p.points ? { ...p, points: p.points.map(([u, v]) => [u + x - a, v + y - b]) } : { ...p, x, y }
}
const distanceTo = ([x, y]: BoardPoint, [ax, ay]: BoardPoint, [bx, by]: BoardPoint) => {
  const dx = bx - ax,
    dy = by - ay
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)))
  return Math.hypot(ax + t * dx - x, ay + t * dy - y)
}
/** A tap selects the topmost piece. Repeated taps cycle through stacked objects. */
export function piecesAt(board: Board, point: BoardPoint): BoardItem[] {
  const [x, y] = point
  const layers = ["wall", "door", "prop", "text", "token"]
  return board.items
    .filter((t) => {
      const dx = x - (t.x ?? 0),
        dy = y - (t.y ?? 0)
      if (t.kind === "rect") return dx >= -0.5 && dy >= -0.5 && dx < t.width! - 0.5 && dy < t.height! - 0.5
      if (t.points) {
        let inside = false
        for (const [i, p] of t.points.entries()) {
          const q = t.points[i + 1] ?? (t.kind === "polygon" ? t.points[0] : undefined)
          if (!q) continue
          if (distanceTo(point, p, q) <= Math.max(0.35, (t.weight ?? 0) / 2)) return true
          if (p[1] > y !== q[1] > y && x < ((q[0] - p[0]) * (y - p[1])) / (q[1] - p[1]) + p[0]) inside = !inside
        }
        return t.kind === "polygon" && inside
      }
      if (t.kind === "door") return Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5
      if (t.kind === "text") return Math.abs(dx) < Math.max(0.5, (t.label?.length ?? 0) * 0.13) && Math.abs(dy) < 0.5
      return Math.hypot(dx, dy) <= (t.radius ?? 0.5)
    })
    .reverse()
    .sort((a, b) => layers.indexOf(b.kind) - layers.indexOf(a.kind))
}
