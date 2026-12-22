// Story map rules shared by the server, scripts and the client (ARCHITECTURE.md "Story maps").
import type { Board, BoardPoint } from "./board.ts"
import { contact, obstaclesOf } from "./boardGeometry.ts"
import { routeBetween } from "./boardRoute.ts"

export { boardChangeProblem, boardProblem, boardSetProblem, boardSetSizeProblem } from "./boardValidation.ts"

export interface BoardQuery {
  readonly from: BoardPoint
  readonly to: BoardPoint
  /** Whether a route may step diagonally. Defaults to false: four-way steps. */
  readonly diagonal?: boolean
  /** Ids of items to leave out, such as the token that is moving. */
  readonly ignore?: ReadonlyArray<string>
}

export interface BoardResult {
  /** The straight line, in story units. */
  readonly distance: number
  /** Whether nothing blocks sight along that line. */
  readonly clear: boolean
  /** Ids of the items that block sight along it, the nearest to `from` first. */
  readonly blockers: ReadonlyArray<string>
  /** The shortest route, both ends included, or null when there is none. */
  readonly path: ReadonlyArray<BoardPoint> | null
  /** Its length in story units. */
  readonly length: number | null
}

/** The board as the player may see it. */
export const publicBoard = (board: Board): Board => ({
  ...board,
  items: board.items.filter((item) => item.hidden !== true)
})

/** Every image a board uses, hidden items included, each once. */
export const boardMediaIds = (board: Board): ReadonlyArray<string> => [
  ...new Set([board.background, ...board.items].flatMap((part) => part?.mediaId ?? []))
]

const isPoint = (point: unknown): point is BoardPoint =>
  Array.isArray(point) && point.length === 2 && Number.isFinite(point[0]) && Number.isFinite(point[1])

/** The cell a position is in, as on the grid's edges: A1 is the top left, AA follows Z. */
export const cellName = (point: BoardPoint): string => {
  if (!isPoint(point) || point[0] < 0 || point[1] < 0) throw new Error("A cell needs a position [x, y] from 0 up")
  let letters = ""
  for (let column = Math.round(point[0]) + 1; column > 0; column = Math.floor((column - 1) / 26))
    letters = String.fromCharCode(65 + ((column - 1) % 26)) + letters
  return `${letters}${Math.round(point[1]) + 1}`
}

const QUERY_FIELDS: ReadonlyArray<string> = ["from", "to", "diagonal", "ignore"]

const checkQuery = (board: Board, query: BoardQuery) => {
  if (typeof query !== "object" || query === null) throw new Error("A map query must be an object")
  const unknown = Object.keys(query).find((key) => !QUERY_FIELDS.includes(key))
  if (unknown !== undefined) throw new Error(`A map query has no field ${JSON.stringify(unknown.slice(0, 40))}`)
  for (const key of ["from", "to"] as const) {
    const point: unknown = query[key]
    if (!isPoint(point) || point[0] < 0 || point[1] < 0 || point[0] > board.width - 1 || point[1] > board.height - 1)
      throw new Error(`${key} must be [x, y] with x from 0 to ${board.width - 1} and y from 0 to ${board.height - 1}`)
  }
  if (query.diagonal !== undefined && typeof query.diagonal !== "boolean")
    throw new Error("diagonal must be true or false")
  if (
    query.ignore !== undefined &&
    !(Array.isArray(query.ignore) && query.ignore.every((id) => typeof id === "string"))
  )
    throw new Error("ignore must be a list of item ids")
}

/**
 * Measures a valid board between two positions: the straight line with what blocks sight along
 * it, and the shortest route past what blocks movement. Pass `publicBoard(board)` for an answer
 * the player may see. Throws on an invalid query.
 */
export const queryBoard = (board: Board, query: BoardQuery): BoardResult => {
  checkQuery(board, query)
  const { from, to } = query
  const obstacles = obstaclesOf(board, new Set(query.ignore))
  const blockers = obstacles
    .filter(({ sight }) => sight)
    .flatMap((obstacle) => {
      const at = contact(obstacle, from, to)
      return at === null ? [] : [{ id: obstacle.id, at }]
    })
    .sort((a, b) => a.at - b.at)
    .map(({ id }) => id)
  const route = routeBetween(
    board,
    obstacles.filter(({ move }) => move),
    from,
    to,
    query.diagonal ?? false
  )
  return {
    distance: Math.hypot(to[0] - from[0], to[1] - from[1]) * board.scale,
    clear: blockers.length === 0,
    blockers,
    path: route?.path ?? null,
    length: route === null ? null : route.length * board.scale
  }
}
