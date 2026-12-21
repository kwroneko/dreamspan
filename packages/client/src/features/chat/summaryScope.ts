// A shared summary can appear on several branches, and the same agent id in several workflows.
// Keep a row's UI state with the copy the reader saw, including across virtual list remounts.
import type { ChatSession } from "./session.ts"

export function summaryScope(session: ChatSession, summaryId: string) {
  const { forkId, cast, lcmShown } = session.snapshot()
  return JSON.stringify([forkId, cast?.workflowBinding?.ref, lcmShown, summaryId])
}
