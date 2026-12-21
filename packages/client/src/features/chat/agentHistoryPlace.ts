// The history browser's URL: every part of its place, so a reload or a copied link opens it again.
import type { ChatId, EntityId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { HistoryRow, ShownTurn } from "./agent/historyReader.ts"

/** The agent shown: a stage id; absent for Reply. The Summaries tab's selection has the same name. */
export const HISTORY_STAGE_PARAM = "summaryStage"
export const SUMMARIES_OF = "summariesOf"

export interface HistoryPlace {
  readonly fork: ForkId | null
  readonly stageId: string
  readonly viewer?: EntityId | null
  readonly turn?: SlotId
  readonly version?: VersionId
  readonly attempt?: string
  readonly event?: string
}

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined)

type Target = Partial<Record<"turn" | "version" | "attempt" | "event", string | undefined>>

/** Two runs of the same swipe can reuse event ids. */
export const historyTarget = ({ turn, version, attempt, event }: Target) =>
  turn === undefined ? null : JSON.stringify([turn, version, attempt, event])

export const matchesHistoryTurn = (place: HistoryPlace, turn: ShownTurn) =>
  place.turn === turn.slotId &&
  (place.version === undefined || place.version === turn.versionId) &&
  (place.attempt === undefined || place.attempt === turn.run?.rolloutId)

/** null keeps the jump pending. A missing event falls back to its turn, a missing turn to the end. */
export const historyJumpIndex = (rows: readonly HistoryRow[], place: HistoryPlace, pending: boolean) => {
  if (place.event !== undefined) {
    if (pending) return null
    const exact = rows.findIndex(
      (row) => row.kind === "event" && row.event.id === place.event && matchesHistoryTurn(place, row.turn)
    )
    if (exact >= 0) return exact
  }
  return rows.findIndex((row) => row.kind === "turn" && row.turn.slotId === place.turn)
}

export const historyPlace = (search: Readonly<Record<string, unknown>>): HistoryPlace => {
  const stage = text(search[HISTORY_STAGE_PARAM])
  const viewer = text(search[SUMMARIES_OF])
  const turn = text(search.turn)
  const version = text(search.version)
  const attempt = text(search.attempt)
  const event = text(search.event)
  return {
    fork: (text(search.fork) as ForkId | undefined) ?? null,
    stageId: stage !== undefined && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(stage) ? stage : "",
    ...(viewer ? { viewer: viewer as EntityId } : {}),
    ...(turn ? { turn: turn as SlotId } : {}),
    // An attempt and an event are of a turn; without one they name nothing.
    ...(turn && version ? { version: version as VersionId } : {}),
    ...(turn && version && attempt ? { attempt } : {}),
    ...(turn && event ? { event } : {})
  }
}

/** Scope shared by history, the original message and summary details. */
export const historyScope = ({ fork, stageId, viewer }: HistoryPlace) => {
  const search = new URLSearchParams()
  if (fork) search.set("fork", fork)
  if (stageId) search.set(HISTORY_STAGE_PARAM, stageId)
  if (viewer) search.set(SUMMARIES_OF, viewer)
  return search
}

export const agentHistoryHref = (chatId: ChatId, place: HistoryPlace) => {
  const search = historyScope(place)
  const put = (key: string, value: string | null | undefined) => {
    if (value) search.set(key, value)
  }
  put("turn", place.turn)
  put("version", place.version)
  put("attempt", place.attempt)
  put("event", place.event)
  const query = search.toString()
  return `/chats/${chatId}/history${query ? `?${query}` : ""}`
}
