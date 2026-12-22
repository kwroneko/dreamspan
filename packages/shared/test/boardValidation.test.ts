// What a story map may hold: representative maps pass, and each limit refuses what is just past it.
import { describe, expect, it } from "vitest"
import type { BoardItem } from "../src/board.ts"
import { boardChangeProblem, boardProblem, boardSetProblem } from "../src/boardEngine.ts"
import { boardOf, chapel, coast, journey, wallOf } from "./fixtures/boards.ts"

const withFields = (item: Record<string, unknown>) =>
  boardProblem({ ...boardOf([]), items: [{ id: "a", kind: "token", x: 1, y: 1, ...item }] })

describe("boards", () => {
  it("accepts the sample maps and the smallest and largest sizes", () => {
    expect(boardProblem(chapel)).toBeNull()
    expect(boardProblem(coast)).toBeNull()
    expect(boardProblem(boardOf([], { width: 1, height: 1 }))).toBeNull()
    expect(boardProblem(boardOf([{ id: "a", kind: "token", x: 255, y: 255 }], { width: 256, height: 256 }))).toBeNull()
  })

  it("refuses what isn't a board without throwing", () => {
    for (const value of [undefined, null, 3, "x", [], () => null, {}])
      expect(boardProblem(value)).toEqual(expect.any(String))
  })

  it.each([
    ["width", 0],
    ["width", 257],
    ["height", 2.5],
    ["height", "8"],
    ["id", "-a"],
    ["id", "é"],
    ["id", "a".repeat(65)],
    ["id", "a\n"],
    ["name", " "],
    ["name", "n".repeat(101)],
    ["name", "two\nlines"],
    ["summary", "s".repeat(501)],
    ["summary", "lone \ud800"],
    ["scale", 0],
    ["scale", Infinity],
    ["scale", NaN],
    ["unit", ""],
    ["theme", "lava"],
    ["grid", 1],
    ["items", {}],
    ["background", undefined],
    ["background", { mediaId: "https://example.com/a.png" }],
    ["background", { mediaId: "m", rotation: 361 }],
    ["background", { mediaId: "m", href: "x" }],
    ["toString", "x"]
  ])("refuses %s: %j", (key, value) => {
    expect(boardProblem({ ...chapel, [key]: value })).toContain(key === "toString" ? "not a field" : key)
  })

  it.each([
    [{ x: -0.1 }],
    [{ x: 9.1 }],
    [{ x: "1" }],
    [{ x: undefined }],
    [{ x: null }],
    [{ radius: 0 }],
    [{ kind: "blob" }],
    [{ colour: "#ffffff" }],
    [{ fill: "red" }],
    [{ fill: "#fff" }],
    [{ opacity: 1.1 }],
    [{ weight: -1 }],
    [{ label: "l".repeat(101) }],
    [{ detail: "d".repeat(501) }],
    [{ hidden: "true" }],
    [{ open: true }],
    [{ mark: "pillar" }],
    [{ points: [[1, 1]] }],
    [{ kind: "prop", mark: "statue" }],
    [{ kind: "text" }],
    [{ kind: "text", label: "Inn", blocksMove: true }],
    [{ kind: "circle" }],
    [{ kind: "rect", width: 9.5, height: 1 }],
    [{ kind: "rect", width: 0, height: 1 }],
    [{ kind: "wall" }]
  ])("refuses an item with %j", (fields) => {
    expect(withFields({})).toBeNull()
    expect(withFields(fields)).toContain("items[0]")
  })

  it("names the item and the point that are wrong", () => {
    expect(boardProblem(boardOf([wallOf("north", [0, 0], [10, 0])]))).toBe(
      "items[0] (wall north): points [1] must be [x, y] with x from 0 to 9 and y from 0 to 9"
    )
    expect(boardProblem(boardOf([{ id: "w", kind: "wall", points: new Array(3) }]))).toContain("points [0]")
    expect(boardProblem(boardOf([wallOf("one", [0, 0])]))).toContain("list of 2 to 512 points")
  })

  it("takes a rectangle that ends at the edge, sums with rounding noise included", () => {
    expect(boardProblem(boardOf([{ id: "r", kind: "rect", x: 9.7, y: 9, width: 0.3, height: 1 }]))).toBeNull()
  })

  it("keeps item ids unique, also between hidden and shown items", () => {
    const token = { id: "a", kind: "token", x: 1, y: 1 } as const
    expect(boardProblem(boardOf([token, { ...token, hidden: true }]))).toContain("already has the id a")
  })

  it("bounds items, points and bytes", () => {
    const tokens = (count: number, label = "") =>
      boardOf(Array.from({ length: count }, (_, i) => ({ id: `t${i}`, kind: "token", x: 1, y: 1, label }) as const))
    expect(boardProblem(tokens(1500))).toBeNull()
    expect(boardProblem(tokens(1501))).toContain("1500")
    // Counted as UTF-8: 100 three-byte letters each.
    expect(boardProblem(tokens(1000, "a".repeat(100)))).toBeNull()
    expect(boardProblem(tokens(1000, "地".repeat(100)))).toContain("256 KiB")

    const walls = (count: number, points: number) =>
      boardOf(Array.from({ length: count }, (_, i) => wallOf(`w${i}`, ...new Array(points).fill([1, 1]))))
    expect(boardProblem(walls(16, 512))).toBeNull()
    expect(boardProblem(walls(17, 512))).toContain("8192")
    expect(boardProblem(walls(1, 513))).toContain("512")

    const doors = (count: number, walled: ReadonlyArray<BoardItem> = []) =>
      boardOf([
        ...walled,
        ...Array.from({ length: count }, (_, i) => ({ id: `d${i}`, kind: "door", x: 1, y: 1 }) as const)
      ])
    expect(boardProblem(doors(256))).toBeNull()
    expect(boardProblem(doors(257))).toContain("256")
    expect(boardProblem(doors(9, walls(1, 512).items))).toContain("through the board's doors")
  })
})

describe("sets of boards and changes", () => {
  it("accepts an empty set with an empty revision", () => {
    expect(boardSetProblem({ revision: "", active: null, boards: [] })).toBeNull()
    expect(boardSetProblem(journey)).toBeNull()
  })

  it("refuses unknown active boards, repeated ids, bad boards and too many or too much", () => {
    expect(boardSetProblem({ ...journey, active: "moon" })).toContain("no board moon")
    expect(boardSetProblem({ ...journey, boards: [coast, coast] })).toContain("already has the id coast")
    expect(boardSetProblem({ ...journey, boards: [{ ...coast, width: 0 }] })).toContain("boards[0]")
    expect(boardSetProblem({ ...journey, extra: 1 })).toContain("not a field")
    const many = (count: number, detail: string) => ({
      revision: "r",
      active: null,
      boards: Array.from({ length: count }, (_, i) =>
        boardOf(
          Array.from({ length: 400 }, (_, j) => ({ id: `t${j}`, kind: "token", x: 1, y: 1, detail }) as const),
          { id: `b${i}` }
        )
      )
    })
    expect(boardSetProblem(many(32, ""))).toBeNull()
    expect(boardSetProblem(many(33, ""))).toContain("32")
    expect(boardSetProblem(many(10, "d".repeat(500)))).toContain("2 MiB")
  })

  it("accepts one change at a time or together, and refuses ones that do nothing or contradict", () => {
    expect(boardChangeProblem({ revision: "", board: chapel, active: "chapel" })).toBeNull()
    expect(boardChangeProblem({ revision: "r", active: null })).toBeNull()
    expect(boardChangeProblem({ revision: "r", board: chapel, remove: "coast" })).toBeNull()
    expect(boardChangeProblem({ revision: "r" })).toContain("give a board")
    expect(boardChangeProblem({ active: null })).toContain("revision is missing")
    expect(boardChangeProblem({ revision: "r", board: undefined })).toContain("must be an object")
    expect(boardChangeProblem({ revision: "r", board: chapel, remove: "chapel" })).toContain("both")
    expect(boardChangeProblem({ revision: "r", remove: "chapel", active: "chapel" })).toContain("both")
    expect(boardChangeProblem({ revision: "r", board: { ...chapel, width: 0 } })).toContain("width")
    expect(boardChangeProblem(null)).toEqual(expect.any(String))
  })
})
