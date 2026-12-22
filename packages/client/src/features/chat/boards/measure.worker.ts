import type { Board } from "@dreamspan/shared/board.ts"
import { queryBoard, type BoardQuery } from "@dreamspan/shared/boardEngine.ts"

self.onmessage = ({ data }: MessageEvent<{ board: Board; query: BoardQuery }>) => {
  try {
    self.postMessage(queryBoard(data.board, data.query))
  } catch {
    self.postMessage(null)
  }
}
