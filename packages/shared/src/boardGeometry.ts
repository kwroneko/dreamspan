// The shapes on a story map that block movement and sight (ARCHITECTURE.md "Story maps"). All
// positions here are in cell-centre coordinates: cell [0, 0] is the square from -0.5 to 0.5.
import type { Board, BoardItem, BoardPoint } from "./board.ts"

/** Touching a shape counts as meeting it, within this rounding tolerance. */
export const TOUCH = 1e-9

/** The radius a prop or token has when its item gives none, in cells. */
const PROP_RADIUS = 0.45
const TOKEN_RADIUS = 0.42
/** The thickness of a line or wall that gives no weight, in cells. */
const LINE_WEIGHT = 0.15
/** A door opens this much of a wall to each side of its centre: one cell in all. */
const DOOR_REACH = 0.5

/** A segment with rounded ends. A disc is one of no length. */
interface Stroke {
  readonly a: BoardPoint
  readonly b: BoardPoint
  readonly radius: number
}
export interface Obstacle {
  readonly id: string
  readonly move: boolean
  readonly sight: boolean
  readonly strokes: ReadonlyArray<Stroke>
  /** Filled outlines, their edges included. */
  readonly areas: ReadonlyArray<ReadonlyArray<BoardPoint>>
}

const along = (a: BoardPoint, b: BoardPoint, t: number): BoardPoint => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t
]

/** Squared distance from a point to a segment. */
const pointGap = (px: number, py: number, a: BoardPoint, b: BoardPoint) => {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const square = dx * dx + dy * dy
  const t = square === 0 ? 0 : Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / square))
  const ex = a[0] + dx * t - px
  const ey = a[1] + dy * t - py
  return ex * ex + ey * ey
}

const side = (a: BoardPoint, b: BoardPoint, p: BoardPoint) =>
  (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])

/** Whether two segments come within `radius` of each other. */
export const segmentsMeet = (a: BoardPoint, b: BoardPoint, c: BoardPoint, d: BoardPoint, radius: number): boolean => {
  const reach = radius + TOUCH
  if (
    Math.min(a[0], b[0]) - reach > Math.max(c[0], d[0]) ||
    Math.min(c[0], d[0]) - reach > Math.max(a[0], b[0]) ||
    Math.min(a[1], b[1]) - reach > Math.max(c[1], d[1]) ||
    Math.min(c[1], d[1]) - reach > Math.max(a[1], b[1])
  )
    return false
  if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return true
  const square = reach * reach
  return (
    pointGap(a[0], a[1], c, d) <= square ||
    pointGap(b[0], b[1], c, d) <= square ||
    pointGap(c[0], c[1], a, b) <= square ||
    pointGap(d[0], d[1], a, b) <= square
  )
}

/** Where a horizontal line crosses an outline, left to right, each with its direction. */
export const crossings = (area: ReadonlyArray<BoardPoint>, y: number): Array<readonly [x: number, turn: number]> => {
  const found: Array<readonly [number, number]> = []
  for (let i = 0; i < area.length; i++) {
    const a = area[i]!
    const b = area[(i + 1) % area.length]!
    if (a[1] <= y === b[1] <= y) continue
    found.push([a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]), b[1] > a[1] ? 1 : -1])
  }
  return found.sort((p, q) => p[0] - q[0])
}

/** Inside by the nonzero rule, which is how a drawing fills an outline that crosses itself. */
const isInside = (area: ReadonlyArray<BoardPoint>, point: BoardPoint) => {
  let turns = 0
  for (const [x, turn] of crossings(area, point[1])) if (x <= point[0]) turns += turn
  return turns !== 0
}

/** How far along a-b (0 to 1) it first comes within `radius` of c-d, which it is known to meet. */
const firstContact = (a: BoardPoint, b: BoardPoint, c: BoardPoint, d: BoardPoint, radius: number) => {
  const gapAt = (t: number) => {
    const [x, y] = along(a, b, t)
    return pointGap(x, y, c, d)
  }
  // The gap to a segment is convex along a line: find its lowest point, then where it got near enough.
  let low = 0
  let high = 1
  for (let i = 0; i < 60; i++) {
    const third = (high - low) / 3
    if (gapAt(low + third) <= gapAt(high - third)) high -= third
    else low += third
  }
  const square = (radius + TOUCH) ** 2
  let near = high
  let far = 0
  if (gapAt(0) <= square) return 0
  for (let i = 0; i < 40; i++) {
    const middle = (near + far) / 2
    if (gapAt(middle) <= square) near = middle
    else far = middle
  }
  return near
}

/** How far along a-b (0 to 1) it first meets an obstacle, or null. */
export const contact = (obstacle: Obstacle, a: BoardPoint, b: BoardPoint): number | null => {
  let first: number | null = null
  const meet = (c: BoardPoint, d: BoardPoint, radius: number) => {
    if (!segmentsMeet(a, b, c, d, radius)) return
    const at = firstContact(a, b, c, d, radius)
    if (first === null || at < first) first = at
  }
  for (const area of obstacle.areas) {
    if (isInside(area, a)) return 0
    area.forEach((point, i) => meet(point, area[(i + 1) % area.length]!, 0))
  }
  for (const stroke of obstacle.strokes) meet(stroke.a, stroke.b, stroke.radius)
  return first
}

export const isClear = (obstacles: ReadonlyArray<Obstacle>, a: BoardPoint, b: BoardPoint) =>
  obstacles.every(
    ({ areas, strokes }) =>
      !strokes.some((stroke) => segmentsMeet(a, b, stroke.a, stroke.b, stroke.radius)) &&
      !areas.some(
        (area) =>
          isInside(area, a) || area.some((point, i) => segmentsMeet(a, b, point, area[(i + 1) % area.length]!, 0))
      )
  )

/** A line or wall as blocking shapes, some of it cut away by doors. */
interface Outline {
  readonly strokes: Array<Stroke>
  readonly areas: Array<ReadonlyArray<BoardPoint>>
}

/**
 * Adds part of a segment to an outline. An end that a door cut is square, so a thick wall
 * doesn't bulge into its doorway; the others are round, which also joins a wall's corners.
 */
const addPiece = (to: Outline, a: BoardPoint, b: BoardPoint, radius: number, from: number, until: number) => {
  const start = along(a, b, from)
  const end = along(a, b, until)
  if (radius <= TOUCH || (from === 0 && until === 1)) {
    to.strokes.push({ a: start, b: end, radius })
    return
  }
  const length = Math.hypot(b[0] - a[0], b[1] - a[1])
  const nx = (-(b[1] - a[1]) / length) * radius
  const ny = ((b[0] - a[0]) / length) * radius
  to.areas.push([
    [start[0] + nx, start[1] + ny],
    [end[0] + nx, end[1] + ny],
    [end[0] - nx, end[1] - ny],
    [start[0] - nx, start[1] - ny]
  ])
  if (from === 0) to.strokes.push({ a, b: a, radius })
  if (until === 1) to.strokes.push({ a: b, b, radius })
}

/** The part of a-b inside a door's reach, as fractions of its length, or null. */
const doorway = (a: BoardPoint, b: BoardPoint, centre: BoardPoint): readonly [number, number] | null => {
  const [x, y] = centre
  if ((a[0] - x >= DOOR_REACH && b[0] - x >= DOOR_REACH) || (x - a[0] >= DOOR_REACH && x - b[0] >= DOOR_REACH))
    return null
  if ((a[1] - y >= DOOR_REACH && b[1] - y >= DOOR_REACH) || (y - a[1] >= DOOR_REACH && y - b[1] >= DOOR_REACH))
    return null
  if (pointGap(centre[0], centre[1], a, b) >= DOOR_REACH ** 2) return null
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const square = dx * dx + dy * dy
  if (square === 0) return [0, 1]
  const middle = ((centre[0] - a[0]) * dx + (centre[1] - a[1]) * dy) / square
  const offset = (a[0] + dx * middle - centre[0]) ** 2 + (a[1] + dy * middle - centre[1]) ** 2
  const half = Math.sqrt(Math.max(0, DOOR_REACH ** 2 - offset) / square)
  const from = Math.max(0, middle - half)
  const until = Math.min(1, middle + half)
  return until - from > TOUCH ? [from, until] : null
}

const distance = (a: BoardPoint, b: BoardPoint) => Math.hypot(a[0] - b[0], a[1] - b[1])

/**
 * What a closed door fills besides the walls it cuts. In a gap between walls it reaches to the
 * wall ends within a cell, so nothing slips past it. With no wall near, it fills its cell, or
 * stands on the cell edge it was placed on.
 */
const addPanel = (to: Outline, centre: BoardPoint, walls: ReadonlyArray<Wall>) => {
  const radius = LINE_WEIGHT / 2
  const ends: Array<BoardPoint> = []
  let isThrough = false
  for (const { points } of walls) {
    const near = [points[0]!, points.at(-1)!].filter((end) => distance(end, centre) <= 1 + TOUCH)
    ends.push(...near)
    if (
      !near.some((end) => distance(end, centre) <= DOOR_REACH + TOUCH) &&
      points.some((point, i) => i > 0 && doorway(points[i - 1]!, point, centre) !== null)
    )
      isThrough = true
  }
  if (isThrough) return
  if (ends.length > 0) {
    for (const end of ends) to.strokes.push({ a: centre, b: end, radius })
    const [only] = ends
    const reach = distance(only!, centre)
    if (ends.length === 1 && reach > TOUCH)
      to.strokes.push({ a: centre, b: along(centre, only!, -DOOR_REACH / reach), radius })
    return
  }
  const [x, y] = centre
  const onEdge = (value: number) => Math.abs(value - Math.round(value)) > 0.25
  if (onEdge(x)) to.strokes.push({ a: [x, y - DOOR_REACH], b: [x, y + DOOR_REACH], radius })
  if (onEdge(y)) to.strokes.push({ a: [x - DOOR_REACH, y], b: [x + DOOR_REACH, y], radius })
  if (!onEdge(x) && !onEdge(y)) to.areas.push(box(x - DOOR_REACH, y - DOOR_REACH, 2 * DOOR_REACH, 2 * DOOR_REACH))
}

const box = (x: number, y: number, width: number, height: number): ReadonlyArray<BoardPoint> => [
  [x, y],
  [x + width, y],
  [x + width, y + height],
  [x, y + height]
]

interface Wall {
  readonly points: ReadonlyArray<BoardPoint>
}

const blocks = (item: BoardItem) => {
  // An open door never blocks: its flags say what it does while closed.
  const usually = item.kind === "wall" || (item.kind === "door" && item.open !== true) || item.mark === "pillar"
  const can = item.kind !== "text" && !(item.kind === "door" && item.open === true)
  return { move: can && (item.blocksMove ?? usually), sight: can && (item.blocksSight ?? usually) }
}

/** How many pieces of walls the doors cut out together: what a query spends on doors grows with it. */
export const doorCuts = (items: ReadonlyArray<BoardItem>): number => {
  const doors = items.filter((item) => item.kind === "door")
  if (doors.length === 0) return 0
  let count = 0
  for (const { kind, points } of items) {
    if ((kind !== "wall" && kind !== "line") || points === undefined) continue
    for (let i = 1; i < points.length; i++)
      for (const door of doors) if (doorway(points[i - 1]!, points[i]!, [door.x!, door.y!]) !== null) count++
  }
  return count
}

/** The shapes of a valid board that block movement or sight, without the items `ignored` names. */
export const obstaclesOf = (board: Board, ignored: ReadonlySet<string>): ReadonlyArray<Obstacle> => {
  const doors = board.items.filter((item) => item.kind === "door")
  const shapes = new Map<string, Outline>(board.items.map(({ id }) => [id, { strokes: [], areas: [] }]))
  // Doors cut walls and blocking lines whether open, closed or ignored, so that only the door
  // itself decides about its doorway.
  const walls = board.items.flatMap((item) => {
    const { move, sight } = blocks(item)
    return (item.kind === "wall" || (item.kind === "line" && (move || sight))) && item.points !== undefined
      ? [{ id: item.id, points: item.points, radius: (item.weight ?? LINE_WEIGHT) / 2 }]
      : []
  })
  for (const { id, points, radius } of walls) {
    const wall = shapes.get(id)!
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!
      const b = points[i]!
      const gaps: Array<readonly [number, number]> = []
      for (const door of doors) {
        const gap = doorway(a, b, [door.x!, door.y!])
        if (gap === null) continue
        gaps.push(gap)
        addPiece(shapes.get(door.id)!, a, b, radius, gap[0], gap[1])
      }
      let from = 0
      for (const gap of gaps.sort((p, q) => p[0] - q[0])) {
        if (gap[0] - from > TOUCH) addPiece(wall, a, b, radius, from, gap[0])
        from = Math.max(from, gap[1])
      }
      if (1 - from > TOUCH) addPiece(wall, a, b, radius, from, 1)
    }
  }
  const obstacles: Array<Obstacle> = []
  for (const item of board.items) {
    const { move, sight } = blocks(item)
    if ((!move && !sight) || ignored.has(item.id)) continue
    const shape = shapes.get(item.id)!
    const centre: BoardPoint = [item.x ?? 0, item.y ?? 0]
    switch (item.kind) {
      case "rect":
        shape.areas.push(box(centre[0] - 0.5, centre[1] - 0.5, item.width!, item.height!))
        break
      case "polygon":
        shape.areas.push(item.points!)
        break
      case "circle":
      case "prop":
      case "token":
        shape.strokes.push({
          a: centre,
          b: centre,
          radius: item.radius ?? (item.kind === "token" ? TOKEN_RADIUS : PROP_RADIUS)
        })
        break
      case "door":
        addPanel(shape, centre, walls)
        break
    }
    obstacles.push({ id: item.id, move, sight, ...shape })
  }
  return obstacles
}
