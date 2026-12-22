// The shortest route between two places on a story map (ARCHITECTURE.md "Story maps"), in
// cell-centre coordinates and cells.
import type { BoardPoint } from "./board.ts"
import { crossings, isClear, segmentsMeet, TOUCH, type Obstacle } from "./boardGeometry.ts"

interface Route {
  readonly path: ReadonlyArray<BoardPoint>
  readonly length: number
}

// What blocks a lattice square's own moves, and the node at its top left.
const EAST = 1
const SOUTH = 2
const SOUTH_EAST = 4
const SOUTH_WEST = 8
const MOVES = EAST | SOUTH | SOUTH_EAST | SOUTH_WEST
const NODE = 16

/** Points one cell apart in both directions, all on the board. */
interface Lattice {
  readonly x: number
  readonly y: number
  readonly columns: number
  readonly rows: number
}

const isSame = (a: BoardPoint, b: BoardPoint) => Math.abs(a[0] - b[0]) <= TOUCH && Math.abs(a[1] - b[1]) <= TOUCH

/** The offset of a position from whole cells, rounding noise taken out. */
const offsetOf = (value: number) => {
  const offset = value - Math.floor(value)
  return offset <= TOUCH || offset >= 1 - TOUCH ? 0 : offset
}

const latticeThrough = (point: BoardPoint, width: number, height: number): Lattice => {
  const x = offsetOf(point[0])
  const y = offsetOf(point[1])
  return { x, y, columns: Math.floor(width - 1 - x + TOUCH) + 1, rows: Math.floor(height - 1 - y + TOUCH) + 1 }
}

/** Marks what one stroke blocks, visiting only the squares it passes. */
const markStroke = (blocked: Uint8Array, lattice: Lattice, a: BoardPoint, b: BoardPoint, radius: number) => {
  const { columns, rows } = lattice
  const reach = radius + TOUCH
  const ax = a[0] - lattice.x
  const ay = a[1] - lattice.y
  const bx = b[0] - lattice.x
  const by = b[1] - lattice.y
  const from: BoardPoint = [ax, ay]
  const until: BoardPoint = [bx, by]
  const length = Math.hypot(bx - ax, by - ay)
  const ux = length === 0 ? 0 : (bx - ax) / length
  const uy = length === 0 ? 0 : (by - ay) / length
  const lastRow = Math.min(rows - 1, Math.floor(Math.max(ay, by) + reach))
  for (let row = Math.max(0, Math.ceil(Math.min(ay, by) - reach) - 1); row <= lastRow; row++) {
    // The part of the stroke near this row of squares, and how far it reaches to the sides there.
    let left = Math.min(ax, bx)
    let right = Math.max(ax, bx)
    let aside = reach
    if (length <= TOUCH) {
      const away = Math.max(0, row - ay, ay - row - 1)
      aside = Math.sqrt(Math.max(0, reach * reach - away * away)) + TOUCH
    } else if (Math.abs(by - ay) > TOUCH) {
      const x1 = ax + (bx - ax) * Math.max(0, Math.min(1, (row - reach - ay) / (by - ay)))
      const x2 = ax + (bx - ax) * Math.max(0, Math.min(1, (row + 1 + reach - ay) / (by - ay)))
      left = Math.min(x1, x2)
      right = Math.max(x1, x2)
    }
    const last = Math.min(columns - 1, Math.floor(right + aside))
    for (let column = Math.max(0, Math.ceil(left - aside) - 1); column <= last; column++) {
      const at = row * columns + column
      const bits = blocked[at]!
      if ((bits & MOVES) === MOVES) continue
      const middle = (column + 0.5 - ax) * ux + (row + 0.5 - ay) * uy
      if (middle > 1 && middle < length - 1) {
        // Away from the stroke's ends only the distance of each corner to its line matters:
        // a move meets the stroke unless both its ends are beyond the same side.
        const topLeft = (row - ay) * ux - (column - ax) * uy
        const topRight = topLeft - uy
        const bottomLeft = topLeft + ux
        const bottomRight = topRight + ux
        const meets = (p: number, q: number) => !((p > reach && q > reach) || (p < -reach && q < -reach))
        blocked[at] =
          bits |
          (meets(topLeft, topRight) ? EAST : 0) |
          (meets(topLeft, bottomLeft) ? SOUTH : 0) |
          (meets(topLeft, bottomRight) ? SOUTH_EAST : 0) |
          (meets(topRight, bottomLeft) ? SOUTH_WEST : 0)
        continue
      }
      const topLeft: BoardPoint = [column, row]
      const topRight: BoardPoint = [column + 1, row]
      const bottomLeft: BoardPoint = [column, row + 1]
      const bottomRight: BoardPoint = [column + 1, row + 1]
      const meets = (p: BoardPoint, q: BoardPoint) => segmentsMeet(p, q, from, until, radius)
      blocked[at] =
        bits |
        (!(bits & EAST) && meets(topLeft, topRight) ? EAST : 0) |
        (!(bits & SOUTH) && meets(topLeft, bottomLeft) ? SOUTH : 0) |
        (!(bits & SOUTH_EAST) && meets(topLeft, bottomRight) ? SOUTH_EAST : 0) |
        (!(bits & SOUTH_WEST) && meets(topRight, bottomLeft) ? SOUTH_WEST : 0)
    }
  }
}

/** Marks the nodes inside a filled outline. Its edges are marked as strokes. */
const markInside = (blocked: Uint8Array, lattice: Lattice, area: ReadonlyArray<BoardPoint>) => {
  let top = Infinity
  let bottom = -Infinity
  for (const [, y] of area) {
    top = Math.min(top, y)
    bottom = Math.max(bottom, y)
  }
  const lastRow = Math.min(lattice.rows - 1, Math.floor(bottom - lattice.y))
  for (let row = Math.max(0, Math.ceil(top - lattice.y)); row <= lastRow; row++) {
    const found = crossings(area, row + lattice.y)
    let turns = 0
    for (let i = 0; i + 1 < found.length; i++) {
      turns += found[i]![1]
      if (turns === 0) continue
      const last = Math.min(lattice.columns - 1, Math.floor(found[i + 1]![0] - lattice.x))
      for (let column = Math.max(0, Math.ceil(found[i]![0] - lattice.x)); column <= last; column++)
        blocked[row * lattice.columns + column]! |= NODE
    }
  }
}

const blockedMoves = (obstacles: ReadonlyArray<Obstacle>, lattice: Lattice) => {
  const blocked = new Uint8Array(lattice.columns * lattice.rows)
  for (const { areas, strokes } of obstacles) {
    for (const area of areas) {
      markInside(blocked, lattice, area)
      area.forEach((point, i) => markStroke(blocked, lattice, point, area[(i + 1) % area.length]!, 0))
    }
    for (const { a, b, radius } of strokes) markStroke(blocked, lattice, a, b, radius)
  }
  return blocked
}

/**
 * The shortest clear move between two places at most a cell apart each way: straight, or round
 * a corner. A slanted one needs both ways round to be clear, so it never cuts a corner.
 */
const shortMove = (
  obstacles: ReadonlyArray<Obstacle>,
  a: BoardPoint,
  b: BoardPoint,
  diagonal: boolean
): Route | null => {
  const dx = Math.abs(a[0] - b[0])
  const dy = Math.abs(a[1] - b[1])
  if (dx <= TOUCH || dy <= TOUCH) return isClear(obstacles, a, b) ? { path: [a, b], length: dx + dy } : null
  const corners: ReadonlyArray<BoardPoint> = [
    [b[0], a[1]],
    [a[0], b[1]]
  ]
  const open = corners.filter((corner) => isClear(obstacles, a, corner) && isClear(obstacles, corner, b))
  if (diagonal && open.length === 2 && isClear(obstacles, a, b)) return { path: [a, b], length: Math.hypot(dx, dy) }
  return open.length === 0 ? null : { path: [a, open[0]!, b], length: dx + dy }
}

/** A queue of nodes, the nearest first. Of equally near ones, the one furthest along. */
class Frontier {
  private readonly nodes: Array<readonly [node: number, total: number, cost: number]> = []

  private isBefore(i: number, j: number) {
    const a = this.nodes[i]!
    const b = this.nodes[j]!
    return a[1] !== b[1] ? a[1] < b[1] : a[2] > b[2]
  }

  private swap(i: number, j: number) {
    const held = this.nodes[i]!
    this.nodes[i] = this.nodes[j]!
    this.nodes[j] = held
  }

  push(node: number, total: number, cost: number) {
    let i = this.nodes.push([node, total, cost]) - 1
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (!this.isBefore(i, parent)) return
      this.swap(i, parent)
      i = parent
    }
  }

  pop() {
    const first = this.nodes[0]
    const last = this.nodes.pop()
    if (first === undefined || last === undefined || this.nodes.length === 0) return first
    this.nodes[0] = last
    for (let i = 0; ;) {
      let next = i
      for (const child of [2 * i + 1, 2 * i + 2])
        if (child < this.nodes.length && this.isBefore(child, next)) next = child
      if (next === i) return first
      this.swap(i, next)
      i = next
    }
  }
}

const STEPS = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
  [1, 1],
  [-1, 1],
  [-1, -1],
  [1, -1]
] as const

/** A* over one lattice, joined to both ends by short moves. Each node is settled at most once. */
const routeOn = (
  lattice: Lattice,
  obstacles: ReadonlyArray<Obstacle>,
  from: BoardPoint,
  to: BoardPoint,
  diagonal: boolean
): Route | null => {
  const { columns, rows } = lattice
  const placeOf = (node: number): BoardPoint => [lattice.x + (node % columns), lattice.y + Math.floor(node / columns)]
  /** The nodes around a place with the way to each, or only the node it is on. */
  const joins = (place: BoardPoint) => {
    const found = new Map<number, Route>()
    const x = place[0] - lattice.x
    const y = place[1] - lattice.y
    for (const row of new Set([Math.floor(y + TOUCH), Math.ceil(y - TOUCH)]))
      for (const column of new Set([Math.floor(x + TOUCH), Math.ceil(x - TOUCH)])) {
        if (column < 0 || row < 0 || column >= columns || row >= rows) continue
        const node = row * columns + column
        const at = placeOf(node)
        const way = isSame(place, at) ? { path: [place], length: 0 } : shortMove(obstacles, place, at, diagonal)
        if (way !== null) found.set(node, way)
      }
    return found
  }
  const starts = joins(from)
  const goals = joins(to)
  if (starts.size === 0 || goals.size === 0) return null

  const blocked = blockedMoves(obstacles, lattice)
  const canStep = (column: number, row: number, dx: number, dy: number) => {
    const nextColumn = column + dx
    const nextRow = row + dy
    if (nextColumn < 0 || nextRow < 0 || nextColumn >= columns || nextRow >= rows) return false
    if (blocked[nextRow * columns + nextColumn]! & NODE) return false
    const left = Math.min(column, nextColumn)
    const top = Math.min(row, nextRow)
    const square = blocked[top * columns + left]!
    if (dy === 0) return !(square & EAST)
    if (dx === 0) return !(square & SOUTH)
    return (
      !(square & (EAST | SOUTH | (dx === dy ? SOUTH_EAST : SOUTH_WEST))) &&
      !(blocked[(top + 1) * columns + left]! & EAST) &&
      !(blocked[top * columns + left + 1]! & SOUTH)
    )
  }

  // Never more than what is left to go. A short move to a goal between nodes can slant at any
  // angle, so with diagonals only the straight line is a safe estimate there.
  const isOnNode = [...goals.values()].some((way) => way.length === 0)
  const estimate = (node: number) => {
    const at = placeOf(node)
    const dx = Math.abs(at[0] - to[0])
    const dy = Math.abs(at[1] - to[1])
    if (!diagonal) return dx + dy
    return isOnNode ? Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy) : Math.hypot(dx, dy)
  }

  const costs = new Float64Array(columns * rows).fill(Infinity)
  const previous = new Int32Array(columns * rows).fill(-1)
  const isSettled = new Uint8Array(columns * rows)
  const frontier = new Frontier()
  for (const [node, way] of starts) {
    costs[node] = way.length
    frontier.push(node, way.length + estimate(node), way.length)
  }
  let best = Infinity
  let last = -1
  for (let next = frontier.pop(); next !== undefined && next[1] < best; next = frontier.pop()) {
    const [node] = next
    if (isSettled[node]) continue
    isSettled[node] = 1
    const cost = costs[node]!
    const goal = goals.get(node)
    if (goal !== undefined && cost + goal.length < best) {
      best = cost + goal.length
      last = node
    }
    const column = node % columns
    const row = Math.floor(node / columns)
    for (let i = 0; i < (diagonal ? 8 : 4); i++) {
      const [dx, dy] = STEPS[i]!
      if (!canStep(column, row, dx, dy)) continue
      const neighbour = node + dy * columns + dx
      const reached = cost + (i < 4 ? 1 : Math.SQRT2)
      if (reached >= costs[neighbour]!) continue
      costs[neighbour] = reached
      previous[neighbour] = node
      frontier.push(neighbour, reached + estimate(neighbour), reached)
    }
  }
  if (last === -1) return null

  // Steps are counted by kind, so rounding doesn't build up over a long route.
  const nodes = [last]
  let straight = 0
  let slanted = 0
  for (let node = last; previous[node] !== -1; node = previous[node]!) {
    const before = previous[node]!
    if (node % columns === before % columns || Math.floor(node / columns) === Math.floor(before / columns)) straight++
    else slanted++
    nodes.push(before)
  }
  const start = starts.get(nodes.at(-1)!)!
  const goal = goals.get(last)!
  const path: Array<BoardPoint> = [...start.path]
  for (const node of nodes.reverse()) path.push(placeOf(node))
  path.push(...[...goal.path].reverse())
  return {
    path: path.filter((place, i) => i === 0 || !isSame(place, path[i - 1]!)),
    length: straight + slanted * Math.SQRT2 + start.length + goal.length
  }
}

/**
 * The shortest route of whole-cell steps that touches no obstacle, or null. A place between
 * cells keeps its offset as it moves, and may also step onto the cell centres or the other
 * end's offset, whichever is shorter.
 */
export const routeBetween = (
  size: { readonly width: number; readonly height: number },
  obstacles: ReadonlyArray<Obstacle>,
  from: BoardPoint,
  to: BoardPoint,
  diagonal: boolean
): Route | null => {
  if (isSame(from, to)) return isClear(obstacles, from, from) ? { path: [from], length: 0 } : null
  const tidy = (value: number) => Math.round(value * 1e9) / 1e9
  let best: Route | null = null
  const consider = (route: Route | null) => {
    if (route !== null && (best === null || route.length < best.length - TOUCH)) best = route
  }
  if (Math.abs(from[0] - to[0]) <= 1 && Math.abs(from[1] - to[1]) <= 1)
    consider(shortMove(obstacles, from, to, diagonal))
  const lattices: Array<Lattice> = []
  for (const point of [from, to, [0, 0] as const]) {
    const lattice = latticeThrough(point, size.width, size.height)
    if (!lattices.some((other) => isSame([other.x, other.y], [lattice.x, lattice.y]))) lattices.push(lattice)
  }
  for (const lattice of lattices) consider(routeOn(lattice, obstacles, from, to, diagonal))
  const found = best as Route | null
  if (found === null) return null
  const lastStep = found.path.length - 1
  return {
    path: found.path.map((place, i) => (i === 0 ? from : i === lastStep ? to : [tidy(place[0]), tidy(place[1])])),
    length: found.length
  }
}
