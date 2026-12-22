// Story map wire format (spec/BOARDS.md). Distances are in cells unless noted.
/** The radius a prop or token has when its item gives none, in cells. */
export const PROP_RADIUS = 0.45
export const TOKEN_RADIUS = 0.42
/** The thickness of a line or wall that gives no weight, in cells. */
export const LINE_WEIGHT = 0.15

export type BoardPoint = readonly [number, number]
export interface BoardImage {
  readonly mediaId: string
  /** Placement of the image rectangle in board units. Defaults to the entire board. */
  readonly x?: number
  readonly y?: number
  readonly width?: number
  readonly height?: number
  readonly rotation?: number
  readonly opacity?: number
}

export const BOARD_MARKS = [
  "pillar",
  "altar",
  "torch",
  "tree",
  "rock",
  "chest",
  "stairs",
  "tent",
  "tower",
  "well"
] as const
export type BoardMark = (typeof BOARD_MARKS)[number]
export const BOARD_KINDS = ["rect", "circle", "line", "polygon", "wall", "door", "prop", "text", "token"] as const
export type BoardKind = (typeof BOARD_KINDS)[number]

export interface BoardItem {
  readonly id: string
  readonly kind: BoardKind
  /** Top-left edge for rectangles, cell centre for point features. Lines and polygons use points. */
  readonly x?: number
  readonly y?: number
  readonly width?: number
  readonly height?: number
  readonly radius?: number
  readonly points?: ReadonlyArray<BoardPoint>
  readonly label?: string
  readonly detail?: string
  readonly mark?: BoardMark
  /** Hex pigments in the drawing. */
  readonly fill?: string
  readonly stroke?: string
  readonly weight?: number
  readonly opacity?: number
  readonly mediaId?: string
  readonly hidden?: boolean
  readonly open?: boolean
  readonly blocksMove?: boolean
  readonly blocksSight?: boolean
}

export const BOARD_THEMES = ["stone", "parchment", "forest", "night"] as const
export interface Board {
  readonly id: string
  readonly name: string
  readonly width: number
  readonly height: number
  readonly grid: boolean
  readonly scale: number
  readonly unit: string
  readonly theme: (typeof BOARD_THEMES)[number]
  readonly background?: BoardImage
  readonly items: ReadonlyArray<BoardItem>
  readonly summary?: string
}
export interface BoardSet {
  readonly revision: string
  readonly active: string | null
  readonly boards: ReadonlyArray<Board>
}
export interface BoardChange {
  readonly revision: string
  /** Replace one board or create it. */
  readonly board?: Board
  readonly remove?: string
  /** Omit to keep the current scene. Null puts it away. */
  readonly active?: string | null
}
export interface BoardIndicator {
  readonly revision: string
  readonly active: string | null
  readonly name: string | null
}
