// The history browser's URL: every part of its place, so a reload or a copied link opens it again.
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"

/** The agent shown: a stage id; absent for Reply. The Summaries tab's selection has the same name. */
export const HISTORY_STAGE_PARAM = "summaryStage"

export interface HistoryPlace {
  readonly fork: ForkId | null
  readonly stageId: string
  readonly turn?: SlotId
  readonly version?: VersionId
  readonly attempt?: string
  readonly event?: string
}

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined)

export const historyPlace = (search: Readonly<Record<string, unknown>>): HistoryPlace => {
  const stage = text(search[HISTORY_STAGE_PARAM])
  const turn = text(search.turn)
  const version = text(search.version)
  const attempt = text(search.attempt)
  const event = text(search.event)
  return {
    fork: (text(search.fork) as ForkId | undefined) ?? null,
    stageId: stage !== undefined && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(stage) ? stage : "",
    ...(turn ? { turn: turn as SlotId } : {}),
    // An attempt and an event are of a turn; without one they name nothing.
    ...(turn && version ? { version: version as VersionId } : {}),
    ...(turn && version && attempt ? { attempt } : {}),
    ...(turn && event ? { event } : {})
  }
}

export const agentHistoryHref = (chatId: ChatId, place: HistoryPlace) => {
  const search = new URLSearchParams()
  const put = (key: string, value: string | null | undefined) => {
    if (value) search.set(key, value)
  }
  put("fork", place.fork)
  put(HISTORY_STAGE_PARAM, place.stageId)
  put("turn", place.turn)
  put("version", place.version)
  put("attempt", place.attempt)
  put("event", place.event)
  const query = search.toString()
  return `/chats/${chatId}/history${query ? `?${query}` : ""}`
}
