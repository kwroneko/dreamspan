// Cells, disclosure, sight and routes on story maps, including routes compared with a plain
// search that tests every step against the shapes themselves.
import { describe, expect, it } from "vitest"
import type { Board, BoardItem, BoardPoint } from "../src/board.ts"
import { boardMediaIds, boardProblem, cellName, publicBoard, queryBoard } from "../src/boardEngine.ts"
import { isClear, obstaclesOf } from "../src/boardGeometry.ts"
import { boardOf, chapel, coast, wallOf, withItem } from "./fixtures/boards.ts"

const route = (board: Board, from: BoardPoint, to: BoardPoint, diagonal = false) =>
  queryBoard(board, { from, to, diagonal })

describe("cells", () => {
  it("names columns by letters and rows from 1", () => {
    expect(
      (
        [
          [0, 0],
          [2, 3],
          [25, 9],
          [26, 1],
          [51, 0],
          [52, 0],
          [255, 255]
        ] as const
      ).map((p) => cellName(p))
    ).toEqual(["A1", "C4", "Z10", "AA2", "AZ1", "BA1", "IV256"])
  })

  it("names the cell a position between centres lies in", () => {
    expect(cellName([2.4, 3.6])).toBe("C5")
    expect(() => cellName([-1, 0])).toThrow()
    expect(() => cellName([NaN, 0])).toThrow()
  })
})

describe("disclosure", () => {
  it("leaves hidden items out of the public board, and out of its answers", () => {
    const shown = publicBoard(chapel)
    expect(JSON.stringify(shown)).not.toContain("uard")
    expect(shown.items).toHaveLength(chapel.items.length - 1)
    expect(chapel.items.some(({ id }) => id === "guard")).toBe(true)

    const from = [11, 3] as const
    const to = [7, 3] as const
    expect(queryBoard(shown, { from, to }).length).toBe(20)
    expect(queryBoard(chapel, { from, to }).length).toBe(30)
  })

  it("shows a hidden door as plain wall", () => {
    const secret = withItem(chapel, "vestry-door", { hidden: true, open: true })
    expect(route(secret, [2, 3], [8, 3]).path).not.toBeNull()
    expect(route(publicBoard(secret), [2, 3], [8, 3])).toMatchObject({ blockers: ["east-wall"], path: null })
  })

  it("lists every image once, hidden ones too", () => {
    expect(boardMediaIds(chapel).map((id) => id.slice(-1))).toEqual(["1", "2", "3"])
    const again = withItem(chapel, "guard", { mediaId: "0198c0de-0000-7000-8000-000000000002" })
    expect(boardMediaIds(again)).toHaveLength(2)
    expect(boardMediaIds(coast)).toEqual([])
  })
})

describe("doors", () => {
  it("stops movement and sight while closed, and lets both through once open", () => {
    expect(route(chapel, [2, 3], [8, 3])).toEqual({
      distance: 30,
      clear: false,
      blockers: ["vestry-door"],
      path: null,
      length: null
    })
    const opened = withItem(chapel, "vestry-door", { open: true })
    expect(route(opened, [2, 3], [8, 3])).toEqual({
      distance: 30,
      clear: true,
      blockers: [],
      path: [
        [2, 3],
        [3, 3],
        [4, 3],
        [5, 3],
        [6, 3],
        [7, 3],
        [8, 3]
      ],
      length: 30
    })
    expect(queryBoard(chapel, { from: [2, 3], to: [8, 3], ignore: ["vestry-door"] }).length).toBe(30)
  })

  it("is approached straight: the jambs aren't cut", () => {
    const opened = withItem(chapel, "vestry-door", { open: true })
    const { path } = route(opened, [5, 2], [7, 2], true)
    expect(path).toEqual([
      [5, 2],
      [5, 3],
      [6, 3],
      [7, 3],
      [7, 2]
    ])
  })

  it("blocks movement and sight independently, and opens whatever its flags", () => {
    const grate = withItem(chapel, "vestry-door", { blocksSight: false })
    expect(route(grate, [2, 3], [8, 3])).toMatchObject({ clear: true, path: null })
    const curtain = withItem(chapel, "vestry-door", { blocksMove: false })
    expect(route(curtain, [2, 3], [8, 3])).toMatchObject({ clear: false, length: 30 })
    const opened = withItem(chapel, "vestry-door", { blocksMove: true, blocksSight: true, open: true })
    expect(route(opened, [2, 3], [8, 3])).toMatchObject({ clear: true, length: 30 })
  })

  it("fills a gap between wall ends, with no way past beside it", () => {
    const door = (open: boolean): BoardItem => ({ id: "door", kind: "door", x: 5, y: 4, open })
    const walls = [wallOf("north", [5, 0], [5, 3]), wallOf("south", [5, 5], [5, 9])]
    const closed = boardOf([...walls, door(false)])
    // Every height across the doorway, those between the door's cell and the walls included.
    for (let y = 3; y <= 5; y += 0.05) expect(route(closed, [4, y], [6, y]).clear).toBe(false)
    expect(route(closed, [4, 4], [6, 4], true).path).toBeNull()
    expect(route(boardOf([...walls, door(true)]), [4, 4], [6, 4])).toMatchObject({ clear: true, length: 2 })
  })

  it("stands on a wall between two columns without filling the cells beside it", () => {
    const board = (open: boolean) =>
      boardOf([wallOf("wall", [4.5, 0], [4.5, 9]), { id: "door", kind: "door", x: 4.5, y: 4, open }])
    expect(route(board(false), [3, 4], [4, 4]).length).toBe(1)
    expect(route(board(false), [4, 4], [5, 4])).toMatchObject({ blockers: ["door"], path: null })
    expect(route(board(true), [4, 4], [5, 4])).toMatchObject({ clear: true, length: 1 })
    expect(route(board(true), [4, 5], [5, 5]).length).toBe(3)
    const alone = boardOf([{ id: "door", kind: "door", x: 4.5, y: 4 }])
    expect(route(alone, [4, 4], [5, 4])).toMatchObject({ clear: false, length: 3 })
  })

  it("opens slanted and thick walls, and only its own part of a double door", () => {
    const slanted = boardOf([wallOf("wall", [0, 9], [9, 0]), { id: "door", kind: "door", x: 4.5, y: 4.5, open: true }])
    expect(route(slanted, [4, 4], [5, 5]).clear).toBe(true)
    expect(route(slanted, [3, 3], [7, 5]).blockers).toEqual(["wall"])

    const thick: BoardItem = { ...wallOf("wall", [5, 0], [5, 9]), weight: 1 }
    const doors = (open: boolean): Array<BoardItem> => [
      { id: "upper", kind: "door", x: 5, y: 4, open: true },
      { id: "lower", kind: "door", x: 5, y: 5, open }
    ]
    expect(route(boardOf([thick, ...doors(false)]), [4, 4], [6, 4])).toMatchObject({ clear: true, length: 2 })
    expect(route(boardOf([thick, ...doors(false)]), [4, 5], [6, 5])).toMatchObject({ blockers: ["lower"], length: 4 })
    expect(route(boardOf([thick, ...doors(true)]), [4, 5], [6, 5])).toMatchObject({ clear: true, length: 2 })
  })
})

describe("sight", () => {
  it("lists what is in the way, the nearest first", () => {
    const board = boardOf([
      { id: "far", kind: "rect", x: 7, y: 0, width: 1, height: 10, blocksSight: true },
      wallOf("near", [3, 0], [3, 9]),
      { id: "middle", kind: "circle", x: 5, y: 5, radius: 1, blocksSight: true },
      { id: "rug", kind: "rect", x: 0, y: 0, width: 10, height: 10 },
      { id: "ally", kind: "token", x: 4, y: 5 }
    ])
    expect(route(board, [0, 5], [9, 5]).blockers).toEqual(["near", "middle", "far"])
    expect(route(board, [9, 5], [0, 5]).blockers).toEqual(["far", "middle", "near"])
  })

  it("is blocked by touching a corner, and from inside a shape", () => {
    const rock = boardOf([{ id: "rock", kind: "rect", x: 5, y: 4, width: 1, height: 1, blocksSight: true }])
    expect(route(rock, [4, 4], [5, 5]).clear).toBe(false)
    expect(route(rock, [4, 5], [8, 5]).clear).toBe(true)
    expect(route(rock, [5, 4], [5, 4])).toMatchObject({ clear: false, distance: 0, length: 0 })
  })

  it("passes through what blocks movement only", () => {
    const pit = boardOf([{ id: "pit", kind: "circle", x: 5, y: 5, radius: 1.2, blocksMove: true }])
    expect(route(pit, [2, 5], [8, 5])).toMatchObject({ clear: true, distance: 6, length: 10 })
  })
})

describe("routes", () => {
  it("measures four-way and eight-way steps in story units", () => {
    const board = boardOf([], { scale: 5 })
    expect(route(board, [0, 0], [3, 4])).toMatchObject({ distance: 25, length: 35 })
    expect(queryBoard(board, { from: [0, 0], to: [3, 4] }).length).toBe(35)
    expect(route(board, [0, 0], [3, 4], true).length).toBeCloseTo(5 * (1 + 3 * Math.SQRT2), 12)
    expect(route(board, [2, 2], [2, 2])).toMatchObject({ distance: 0, clear: true, path: [[2, 2]], length: 0 })
  })

  it("goes round a pillar without cutting its corners", () => {
    const board = boardOf([{ id: "p", kind: "prop", mark: "pillar", x: 1, y: 0 }])
    expect(route(board, [0, 0], [2, 0], true).path).toEqual([
      [0, 0],
      [0, 1],
      [1, 1],
      [2, 1],
      [2, 0]
    ])
    // A diagonal gap between two pillars is no way through.
    const pair = boardOf(
      [
        { id: "p", kind: "prop", mark: "pillar", x: 1, y: 0 },
        { id: "q", kind: "prop", mark: "pillar", x: 0, y: 1 }
      ],
      { width: 2, height: 2 }
    )
    expect(route(pair, [0, 0], [1, 1], true).path).toBeNull()
    expect(route(boardOf([], { width: 2, height: 2 }), [1, 0], [0, 1], true).length).toBeCloseTo(Math.SQRT2, 12)
  })

  it("has no route from or to a place that is blocked", () => {
    const from = [8, 3] as const
    const to = [9, 3] as const
    expect(queryBoard(chapel, { from, to }).path).toBeNull()
    expect(queryBoard(chapel, { from: to, to: from }).path).toBeNull()
    expect(queryBoard(chapel, { from, to, ignore: ["guard", "gone"] }).length).toBe(5)
  })

  it("keeps a place's offset between cells", () => {
    const board = boardOf([])
    expect(route(board, [1.5, 2.5], [5.5, 2.5], true)).toMatchObject({ distance: 4, length: 4 })
    expect(route(board, [1.5, 2.5], [5.25, 6], false).length).toBeCloseTo(7.25, 9)
    expect(route(board, [2.25, 3], [2.5, 3.25], true).length).toBeCloseTo(Math.hypot(0.25, 0.25), 9)
    expect(route(board, [8.5, 8.5], [9, 9], true).length).toBeCloseTo(Math.SQRT1_2, 9)
    // Off the cells' centres, a doorway one cell wide is still found.
    const opened = withItem(chapel, "vestry-door", { open: true })
    const through = route(opened, [2.5, 3.5], [8.5, 3.5], true)
    expect(through.path!.at(0)).toEqual([2.5, 3.5])
    expect(through.path!.at(-1)).toEqual([8.5, 3.5])
  })

  it("goes round a lake on a map without a grid", () => {
    const { distance, length, clear } = route(coast, [5.5, 11.25], [30, 11.25], true)
    expect(clear).toBe(true)
    expect(length!).toBeGreaterThan(distance)
    expect(length!).toBeLessThan(distance * 1.3)
  })

  it("finds the same lengths as a plain search over random maps", () => {
    let seed = 7
    const random = (below: number) => {
      seed = (seed * 48271) % 2147483647
      return (seed / 2147483647) * below
    }
    const place = (whole: boolean): BoardPoint =>
      whole ? [Math.floor(random(9)), Math.floor(random(9))] : [random(8), random(8)]
    const kinds = ["rect", "circle", "polygon", "wall", "door", "prop"] as const
    let blockedRoutes = 0
    for (let round = 0; round < 150; round++) {
      const items = Array.from({ length: 9 }, (_, i): BoardItem => {
        const id = `i${i}`
        const kind = kinds[Math.floor(random(kinds.length))]!
        const [x, y] = place(round % 2 === 0)
        const points = [place(round % 2 === 0), place(false), place(true), place(false)]
        switch (kind) {
          case "rect":
            return { id, kind, x, y, width: 0.2 + random(1.8), height: 0.2 + random(1.8), blocksMove: random(3) > 1 }
          case "circle":
            return { id, kind, x, y, radius: 0.1 + random(1.4), blocksMove: true }
          case "polygon":
            return { id, kind, points, blocksMove: random(4) > 3 }
          case "wall":
            return { id, kind, points: points.slice(0, 2), weight: random(0.6) }
          case "door":
            return { id, kind, x, y, open: random(2) > 1 }
          case "prop":
            return { id, kind, x, y, mark: "pillar" }
        }
      })
      const board = boardOf(items)
      expect(boardProblem(board)).toBeNull()
      const from: BoardPoint = [Math.floor(random(10)), Math.floor(random(10))]
      const to: BoardPoint = [Math.floor(random(10)), Math.floor(random(10))]
      for (const diagonal of [false, true]) {
        const { path, length } = route(board, from, to, diagonal)
        const wanted = plainLength(board, from, to, diagonal)
        if (wanted === null) {
          blockedRoutes++
          expect(path).toBeNull()
        } else expect(length).toBeCloseTo(wanted, 9)
      }
    }
    // Both outcomes were tried.
    expect(blockedRoutes).toBeGreaterThan(20)
    expect(blockedRoutes).toBeLessThan(280)
  })

  it("searches the largest maps", () => {
    const size = { width: 256, height: 256 }
    // A route that folds back at every other column.
    const maze = boardOf(
      Array.from({ length: 127 }, (_, i) => {
        const x = 2 * i + 1
        return i % 2 === 0 ? wallOf(`w${i}`, [x, 0], [x, 254]) : wallOf(`w${i}`, [x, 1], [x, 255])
      }),
      size
    )
    // As many long slanted lines as fit, none of which closes the map's edge.
    const hatched = boardOf(
      Array.from({ length: 16 }, (_, i) =>
        wallOf(
          `w${i}`,
          ...Array.from({ length: 512 }, (_, j): BoardPoint =>
            j % 2 === 0 ? [1, 1 + (j % 200)] : [254, 40 + (j % 200)]
          )
        )
      ),
      size
    )
    expect(boardProblem(maze)).toBeNull()
    expect(boardProblem(hatched)).toBeNull()
    expect(route(maze, [0, 0], [255, 255], true).length).toBeGreaterThan(30_000)
    expect(route(hatched, [0, 0.5], [255, 254.25], true).path).not.toBeNull()
  })

  it("refuses invalid queries", () => {
    const from = [0, 0] as const
    const invalid: ReadonlyArray<unknown> = [
      null,
      {},
      { from },
      { from, to: [10, 0] },
      { from, to: [0, -1] },
      { from, to: [0, NaN] },
      { from, to: [0, "1"] },
      { from, to: [0, 0, 0] },
      { from, to: from, diagonal: "yes" },
      { from, to: from, ignore: "a" },
      { from, to: from, ignore: [1] },
      { from, to: from, diagonals: true }
    ]
    for (const query of invalid)
      expect(() => queryBoard(boardOf([]), query as never), JSON.stringify(query)).toThrow(Error)
  })
})

/** Dijkstra by repeated relaxation, each step tested against the shapes. */
const plainLength = (board: Board, from: BoardPoint, to: BoardPoint, diagonal: boolean): number | null => {
  const obstacles = obstaclesOf(board, new Set()).filter(({ move }) => move)
  const key = ([x, y]: BoardPoint) => y * board.width + x
  if (!isClear(obstacles, from, from)) return null
  const costs = new Map([[key(from), 0]])
  const queue: Array<BoardPoint> = [from]
  for (let place = queue.shift(); place !== undefined; place = queue.shift()) {
    const [x, y] = place
    for (const dx of [-1, 0, 1])
      for (const dy of [-1, 0, 1]) {
        const next = [x + dx, y + dy] as const
        if ((dx === 0 && dy === 0) || (dx !== 0 && dy !== 0 && !diagonal)) continue
        if (next[0] < 0 || next[1] < 0 || next[0] >= board.width || next[1] >= board.height) continue
        const cost = costs.get(key(place))! + Math.hypot(dx, dy)
        if (cost >= (costs.get(key(next)) ?? Infinity) - 1e-12) continue
        const corners = [[x + dx, y] as const, [x, y + dy] as const]
        if (!isClear(obstacles, place, next)) continue
        if (corners.some((corner) => !isClear(obstacles, place, corner) || !isClear(obstacles, corner, next))) continue
        costs.set(key(next), cost)
        queue.push(next)
      }
  }
  return costs.get(key(to)) ?? null
}
