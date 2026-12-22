import { expect, it } from "vitest"
import sharp from "sharp"
import { BOARD_MARKS, type Board } from "@dreamspan/shared/board.ts"
import { boardSvg } from "@dreamspan/shared/boardArt.ts"

const scene: Board = {
  id: "town",
  name: "Town",
  width: 12,
  height: 8,
  unit: "m",
  scale: 1,
  theme: "parchment",
  grid: true,
  items: [
    ...BOARD_MARKS.map((mark, x) => ({ id: mark, kind: "prop" as const, mark, x: x + 1, y: 3 })),
    { id: "gate", kind: "door", x: 4, y: 5 },
    { id: "guard", kind: "token", x: 4, y: 4, label: "A & B" },
    { id: "label", kind: "text", x: 1, y: 1, label: '</text><image href="no"/>\n&' },
    {
      id: "wall",
      kind: "wall",
      points: [
        [1, 5],
        [3, 5]
      ]
    }
  ]
}
it("renders vector features and treats labels as text", async () => {
  const svg = boardSvg(scene, { width: 720 })
  expect(svg).not.toContain("<image")
  expect(svg).toContain("&lt;/text&gt;")
  expect(svg).toContain("A &amp; B")
  const image = await sharp(Buffer.from(svg)).png().toBuffer({ resolveWithObject: true })
  expect(image.info.width).toBe(720)
  expect(image.info.height).toBe(480)
  expect(image.data.length).toBeGreaterThan(5000)
})
it("places an owned image under the grid and shares its bytes across pieces", async () => {
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#ff0000" } })
    .png()
    .toBuffer()
  const url = "data:image/png;base64," + bytes.toString("base64")
  const board = {
    ...scene,
    background: { mediaId: "picture", x: 2, y: 1, width: 3, height: 2 },
    items: [{ id: "a", kind: "token" as const, mediaId: "picture", x: 9, y: 5 }]
  }
  const svg = boardSvg(board, { grid: false, width: 600, media: new Map([["picture", url]]) })
  expect(svg.split(url)).toHaveLength(2)
  const { data, info } = await sharp(Buffer.from(svg)).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const pixel = (x: number, y: number) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)]
  expect(pixel(150, 75)).toEqual([255, 0, 0])
  expect(pixel(90, 75)).not.toEqual([255, 0, 0])
  expect(pixel(475, 275)).toEqual([255, 0, 0])
  expect(boardSvg(board, { media: new Map([["picture", "https://invalid/image"]]) })).not.toContain("<image")
})

it("draws the full prop radius, including picture props, and uses the blocking width of a wall", async () => {
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#ff0000" } })
    .png()
    .toBuffer()
  const svg = boardSvg(
    {
      ...scene,
      items: [
        { id: "picture", kind: "prop", x: 4, y: 4, mediaId: "picture", radius: 2 },
        { id: "wide", kind: "prop", x: 9, y: 3, mark: "pillar", radius: 0.9 },
        {
          id: "wall",
          kind: "wall",
          points: [
            [0, 1],
            [9, 1]
          ],
          weight: 0.3
        }
      ]
    },
    { width: 600, grid: false, media: new Map([["picture", "data:image/png;base64," + bytes.toString("base64")]]) }
  )
  expect(svg).toContain('transform="scale(2)"')
  expect(svg).toContain('stroke-width="0.3"')
  const { data, info } = await sharp(Buffer.from(svg)).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const pixel = (x: number) => [...data.subarray((225 * info.width + x) * 3, (225 * info.width + x) * 3 + 3)]
  expect(pixel(135)).toEqual([255, 0, 0])
  expect(pixel(120)).not.toEqual([255, 0, 0])
})
