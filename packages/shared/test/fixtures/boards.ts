// Small synthetic story maps for tests of the map engine and of what is built on it.
import type { Board, BoardItem, BoardPoint, BoardSet } from "../../src/board.ts"

export const boardOf = (items: ReadonlyArray<BoardItem>, fields: Partial<Board> = {}): Board => ({
  id: "test",
  name: "Test",
  width: 10,
  height: 10,
  grid: true,
  scale: 1,
  unit: "cells",
  theme: "stone",
  items,
  ...fields
})

export const wallOf = (id: string, ...points: ReadonlyArray<BoardPoint>): BoardItem => ({ id, kind: "wall", points })

/**
 * A nave with its east wall in column 6. The one way through is the closed door at G4 [6, 3].
 * A guard hides behind it, and a pillar stands between the heroes and the altar.
 */
export const chapel: Board = {
  id: "chapel",
  name: "Chapel",
  width: 12,
  height: 8,
  grid: true,
  scale: 5,
  unit: "ft",
  theme: "stone",
  background: { mediaId: "0198c0de-0000-7000-8000-000000000001", x: -1, y: 0, width: 14, height: 9, rotation: 2 },
  summary: "A ruined chapel with a closed vestry door.",
  items: [
    { id: "nave", kind: "rect", x: 0, y: 0, width: 12, height: 8, fill: "#6b6860", label: "Nave" },
    wallOf("east-wall", [6, 0], [6, 7]),
    { id: "vestry-door", kind: "door", x: 6, y: 3, open: false, label: "Vestry door" },
    { id: "pillar-1", kind: "prop", mark: "pillar", x: 3, y: 1 },
    { id: "altar", kind: "prop", mark: "altar", x: 5, y: 1, detail: "Cracked marble.\nCold to the touch." },
    { id: "hero-1", kind: "token", x: 2, y: 3, label: "Mira", mediaId: "0198c0de-0000-7000-8000-000000000002" },
    { id: "hero-2", kind: "token", x: 1, y: 1, label: "Tam", fill: "#2F6B8A" },
    {
      id: "guard",
      kind: "token",
      x: 9,
      y: 3,
      label: "Guard",
      hidden: true,
      mediaId: "0198c0de-0000-7000-8000-000000000003",
      blocksMove: true
    }
  ]
}

/** A travel map without a grid, on which places lie between cells. */
export const coast: Board = {
  id: "coast",
  name: "The coast road",
  width: 40,
  height: 30,
  grid: false,
  scale: 2.5,
  unit: "miles",
  theme: "parchment",
  items: [
    {
      id: "lake",
      kind: "polygon",
      points: [
        [10, 8],
        [22, 6.5],
        [25, 14],
        [12, 16]
      ],
      fill: "#7fa6b8",
      blocksMove: true
    },
    {
      id: "road",
      kind: "line",
      points: [
        [2, 20],
        [14.5, 19],
        [33, 21]
      ],
      weight: 0.3
    },
    { id: "harbour", kind: "text", x: 33, y: 22, label: "Harbour" },
    { id: "party", kind: "token", x: 5.5, y: 11.25 }
  ]
}

export const journey: BoardSet = { revision: "r1", active: "coast", boards: [coast, chapel] }

/** One change to an item, as an edit would make it. */
export const withItem = (board: Board, id: string, change: Partial<BoardItem>): Board => ({
  ...board,
  items: board.items.map((item) => (item.id === id ? { ...item, ...change } : item))
})
