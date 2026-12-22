// Map changes, the account of them, drafts' contents and the picture of a map (ARCHITECTURE.md
// "Agent map tools"). Synthetic maps only; the tools themselves are in boardTools.test.ts.
import { describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sharp from "sharp"
import type { Board } from "@dreamspan/shared/board.ts"
import { boardProblem, queryBoard } from "@dreamspan/shared/boardEngine.ts"
import {
  boardHandoffLine,
  boardPrint,
  changeLine,
  editBoard,
  OFFSTAGE,
  packDraft,
  unpackDraft
} from "../src/agent/boardEdits.ts"
import { BOARD_EXAMPLE, BOARD_HELP } from "../src/agent/boardHelp.ts"
import { renderBoardImage } from "../src/importer/boardImage.ts"

const made = (result: ReturnType<typeof editBoard>): Board => {
  if ("problem" in result) throw new Error(result.problem)
  return result.board
}
const { board: ID, set, put } = BOARD_EXAMPLE
const chapel = made(editBoard(undefined, ID, { set, put }))

describe("changes to a map", () => {
  it("makes the help's example, as the help says it plays", () => {
    expect(boardProblem(chapel)).toBeNull()
    expect(BOARD_HELP).toContain(JSON.stringify(BOARD_EXAMPLE))
    expect(chapel).toMatchObject({ grid: true, scale: 5, unit: "ft", theme: "stone" })
    // Mira stands outside; the closed door is in her way, and the open one isn't.
    const query = { from: [6, 9], to: [6, 6], ignore: ["mira"] } as const
    expect(queryBoard(chapel, query)).toMatchObject({ clear: false, blockers: ["door"], distance: 15 })
    const open = made(editBoard(chapel, ID, { patch: [{ id: "door", open: true }] }))
    expect(queryBoard(open, query)).toMatchObject({ clear: true, length: 15 })
  })

  it("patches, clears, replaces in place and drops together, or does nothing", () => {
    const next = made(
      editBoard(chapel, ID, {
        set: { theme: "night", summary: "Rain." },
        put: [{ id: "altar", kind: "prop", mark: "chest", x: 6, y: 2 }],
        patch: [{ id: "guard", hidden: null, x: 8 }],
        drop: ["south"]
      })
    )
    expect(next.items.map((item) => item.id)).toEqual(["nave", "north", "door", "altar", "mira", "guard"])
    expect(next.items.find((item) => item.id === "guard")).toEqual({
      id: "guard",
      kind: "token",
      x: 8,
      y: 3,
      label: "Guard"
    })
    expect(made(editBoard(next, ID, { set: { summary: null } }))).not.toHaveProperty("summary")
    for (const [edit, said] of [
      [{ patch: [{ id: "ghost", x: 1 }] }, "no item ghost"],
      [{ drop: ["ghost"] }, "no item ghost"],
      [{ patch: [{ id: "mira", x: 1 }], drop: ["mira"] }, "twice"],
      [{ patch: [{ id: "mira", x: 99 }] }, "mira"],
      [{ set: { items: [] } }, "put, patch and drop"]
    ] as const) {
      const result = editBoard(chapel, ID, edit)
      expect("problem" in result && result.problem).toContain(said)
    }
    expect(editBoard(undefined, "new", { put })).toHaveProperty("problem")
  })
})

describe("the account of a change", () => {
  const after = (edit: Parameters<typeof editBoard>[2]) => ({ shown: made(editBoard(chapel, ID, edit)) })
  const shown = { shown: chapel }

  it("tells what the player sees, by label and cell", () => {
    expect(
      changeLine(
        shown,
        after({
          patch: [
            { id: "mira", x: 6, y: 6 },
            { id: "door", open: true },
            { id: "guard", hidden: null }
          ]
        })
      )
    ).toBe("On the map “Ruined chapel”: Oak door at G9 opened; Mira moved G10 → G7; Guard at J4 appeared.")
    expect(changeLine({ shown: undefined }, shown)).toBe("The map “Ruined chapel” is now shown: Mira at G10.")
    expect(changeLine(shown, { shown: undefined })).toBe("The map “Ruined chapel” was put away.")
  })

  it("says nothing of what is hidden or offstage, however it changes", () => {
    for (const edit of [
      { patch: [{ id: "guard", x: 3, label: "Assassin" }] },
      { put: [{ id: "pit-trap", kind: "circle", x: 6, y: 5, radius: 1, hidden: true }] },
      { drop: ["guard"] }
    ])
      expect(changeLine(shown, after(edit))).toBe(OFFSTAGE)
    expect(boardHandoffLine(`${OFFSTAGE}\nSaved lair: 3 items, 2 hidden.`)).toBeNull()
    expect(boardHandoffLine("Mira moved.\nSaved chapel: 7 items, 1 hidden.")).toBe("Mira moved.")
  })
})

describe("drafts", () => {
  it("are named by their contents, and refuse anything else kept under the name", () => {
    const one = packDraft(chapel, boardPrint(undefined))
    expect(packDraft(Object.fromEntries(Object.entries(chapel).reverse()) as unknown as Board, null).ref).toBe(one.ref)
    expect(packDraft(chapel, boardPrint(chapel)).ref).not.toBe(one.ref)
    expect(unpackDraft(one.ref, one.draft)).toEqual({ board: chapel, base: null })
    const other = packDraft({ ...chapel, name: "Other" }, null)
    expect(unpackDraft(one.ref, other.draft)).toBeNull()
    expect(unpackDraft(one.ref, "not JSON")).toBeNull()
  })
})

describe("the picture of a map", () => {
  it("draws within the size asked, with a stored picture under it, and says which it couldn't", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "board-image-"))
    try {
      const store = async (bytes: Uint8Array) => {
        const sha = createHash("sha256").update(bytes).digest("hex")
        const path = `media/${sha.slice(0, 2)}/${sha}`
        await mkdir(join(dataDir, "media", sha.slice(0, 2)), { recursive: true })
        await writeFile(join(dataDir, path), bytes)
        return path
      }
      const red = await sharp({ create: { width: 2000, height: 2000, channels: 3, background: "#ff0000" } })
        .png()
        .toBuffer()
      const board = made(
        editBoard(undefined, "plain", {
          set: { name: "Plain", width: 20, height: 10, background: { mediaId: "red" } },
          put: [{ id: "t", kind: "token", x: 1, y: 1, mediaId: "broken" }]
        })
      )
      const image = await renderBoardImage({
        dataDir,
        board: JSON.stringify(board),
        size: 9000,
        grid: false,
        pictures: [
          { mediaId: "red", path: await store(red) },
          { mediaId: "broken", path: await store(Buffer.from("not a picture")) },
          { mediaId: "outside", path: "../secret" }
        ]
      })
      expect(image).toMatchObject({ mime: "image/png", width: 1600, height: 800, missing: ["broken", "outside"] })
      const { data, info } = await sharp(image.bytes).removeAlpha().raw().toBuffer({ resolveWithObject: true })
      const at = (700 * info.width + 1500) * 3
      expect(data[at]).toBeGreaterThan(200)
      expect(data[at + 1]).toBeLessThan(60)
    } finally {
      await rm(dataDir, { recursive: true })
    }
  })
})
