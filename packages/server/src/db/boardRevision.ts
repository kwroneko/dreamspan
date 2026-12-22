// What a chat's state says of its maps without reading any (spec/BOARDS.md "State and recovery").
// Pure, so the cast on the main thread and the database workers name a revision alike.
import { createHash } from "node:crypto"
import type { BoardIndicator } from "@dreamspan/shared/board.ts"
import type { StoryBoards } from "@dreamspan/shared/state.ts"

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

/**
 * The revision of a set of maps: of which documents it is made, in their order, and which is active.
 * Equal revisions are equal sets, on any branch or swipe. "" is no maps at all.
 */
export const boardRevision = (boards: StoryBoards | undefined) =>
  boards === undefined
    ? ""
    : sha256(JSON.stringify([boards.active, boards.list.map(({ id, doc }) => [id, doc])])).slice(0, 32)

export const boardIndicator = (boards: StoryBoards): BoardIndicator => ({
  revision: boardRevision(boards),
  active: boards.active,
  name: boards.list.find(({ id }) => id === boards.active)?.name ?? null
})
