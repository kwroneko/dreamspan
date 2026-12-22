import { describe, expect, it } from "vitest"
import { boardProblem, publicBoard, queryBoard } from "@dreamspan/shared/boardEngine.ts"
import { boardSvg } from "@dreamspan/shared/boardArt.ts"
import { newScene, piecesAt, relocate } from "../src/features/chat/boards/scene.ts"

describe("the maps in the story library", () => {
  for (const name of ["blank", "chapel", "crossing"] as const)
    it(name + " is an ordinary valid board", () => {
      expect(boardProblem(newScene(name, name))).toBeNull()
    })
  const chapel = newScene("chapel", "c")
  it("uses the same door for the drawing, selection, movement and sight", () => {
    const door = piecesAt(chapel, [7, 10])[0]!
    expect(door.kind).toBe("door")
    const across = { from: [7, 11], to: [7, 9] } as const
    expect(queryBoard(chapel, across)).toMatchObject({ length: null, clear: false, blockers: [door.id] })
    expect(
      queryBoard({ ...chapel, items: chapel.items.map((t) => (t === door ? { ...t, open: true } : t)) }, across)
    ).toMatchObject({ length: 10, clear: true })
  })
  it("leaves a hidden guard out of both the hit test and the illustration", () => {
    expect(piecesAt(chapel, [10, 4])[0]?.label).toBe("Guard")
    expect(piecesAt(publicBoard(chapel), [10, 4]).some((t) => t.label === "Guard")).toBe(false)
    expect(boardSvg(publicBoard(chapel))).not.toContain("Guard")
    expect(boardSvg(chapel)).toContain("Guard")
  })
  it("picks the bridge drawn over the river and keeps taps beyond a token in the next cell", () => {
    expect(piecesAt(newScene("crossing", "bridge"), [8, 6])[0]?.kind).toBe("rect")
    expect(piecesAt(chapel, [6.51, 11]).some((t) => t.label === "Bram")).toBe(false)
  })
  it("translates an entire wall", () => {
    expect(
      relocate(
        {
          id: "a",
          kind: "wall",
          points: [
            [5, 4],
            [6, 4],
            [7, 5]
          ]
        },
        [2, 1]
      ).points
    ).toEqual([
      [2, 1],
      [3, 1],
      [4, 2]
    ])
  })
})
