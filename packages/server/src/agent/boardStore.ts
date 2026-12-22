// A story's maps for agent tools (ARCHITECTURE.md "Story maps"): read and changed at the reply's own
// message and version, so a run has its own changes and never another swipe's.
import type { BoardChange, BoardSet } from "@dreamspan/shared/board.ts"
import { boardChangeProblem } from "@dreamspan/shared/boardEngine.ts"
import { BoardRefused } from "@dreamspan/shared/boardsApi.ts"
import { Effect } from "effect"
import type { ToolContext } from "./tools.ts"

/** The longest `result` a receipt takes: what a model reads of a change, never a map's document. */
const MAX_RESULT = 16_000

/** Every map, with what is hidden from the player: `publicBoard` before anything a character may know. */
export const readBoards = (ctx: ToolContext): Effect.Effect<BoardSet, Error> =>
  ctx.reader.GetReplyBoards({
    userId: ctx.userId,
    chatId: ctx.chatId,
    forkId: ctx.forkId,
    slotId: ctx.slotId,
    versionId: ctx.versionId
  })

/**
 * Changes the maps and keeps the call's receipt with them, so a Resume neither loses the change nor
 * makes it twice. `result`: the text the model reads, which a Resume or handoff gives again; without
 * it, a line with the new revision. It may be seen where the maps' hidden parts may not. The tool
 * declares `effect: "chat_state"`, by which open tabs learn of the change (toolExecutor.ts).
 */
export const changeBoard = (ctx: ToolContext, change: BoardChange, result?: string): Effect.Effect<BoardSet, Error> =>
  Effect.suspend(() => {
    const problem =
      boardChangeProblem(change) ??
      (result !== undefined && result.length > MAX_RESULT ? `result: over ${MAX_RESULT} characters` : null)
    return problem === null
      ? ctx.writer.ApplyBoardEffect({
          userId: ctx.userId,
          rolloutId: ctx.rolloutId,
          toolCallId: ctx.toolCallId,
          change,
          ...(result === undefined ? {} : { result })
        })
      : Effect.fail(new BoardRefused({ reason: "invalid", message: problem }))
  })
