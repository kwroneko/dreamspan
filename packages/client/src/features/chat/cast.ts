export { type NextInTurn } from "./replyPolicy.ts"
// Who's in the open chat, as message rows and the composer read it: names by card, and who
// the user plays. Rows read it from context; it only changes when the cast does.
import type { CastCard, EntityId, PathEntry } from "@dreamspan/shared/chat.ts"
import type { Cast } from "@dreamspan/shared/chatSetupApi.ts"
import { createContext, useContext } from "react"

export interface CastView {
  readonly cast: Cast | null
  readonly cards: ReadonlyMap<string, CastCard>
  /** `{{user}}`: the first card the user plays, or "User". */
  readonly user: string
  /** `{{char}}` when a text has no speaker: the first participant the user doesn't play. */
  readonly char: string
}

export const castView = (cast: Cast | null, extra: ReadonlyArray<CastCard> = []): CastView => {
  const cards = new Map<string, CastCard>(extra.map((card) => [card.entityId, card]))
  for (const card of cast?.cards ?? []) cards.set(card.entityId, card)
  const played = cast?.playedByMe[0]
  const other = cast?.participants.find((id) => !cast.playedByMe.includes(id))
  return {
    cast,
    cards,
    user: (played && (cards.get(played)?.modelName ?? cards.get(played)?.name)) || "User",
    char: (other && (cards.get(other)?.modelName ?? cards.get(other)?.name)) || "Character"
  }
}

export const CastContext = createContext<CastView>(castView(null))

/** Names as a sentence lists them: "Mira", "Mira and Tobin", "Mira, Tobin and Wren". */
export const listNames = (names: ReadonlyArray<string>) =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`

export const useCast = () => useContext(CastContext)

/** A cast card's portrait as the cast has it now: its name and image (ui/Portrait.tsx). */
export const castPortrait = (view: CastView, id: string) => {
  const card = view.cards.get(id)
  return card ? { id, name: card.name, mediaId: card.avatarMediaId, picture: card.avatarCrop?.picture } : null
}

export const nameOf = (view: CastView, id: EntityId | null) => (id === null ? null : (view.cards.get(id)?.name ?? null))

/** Cast membership determines a turn's side; its original writer is only a fallback. */
export const messageSide = (
  entry: PathEntry,
  cast: Cast | null,
  speaker = entry.version.speakerEntityId ?? entry.firstSpeakerEntityId
) =>
  speaker != null && cast?.playedByMe.includes(speaker)
    ? "user"
    : speaker != null && cast?.participants.includes(speaker)
      ? "assistant"
      : entry.side

/**
 * The faces Reply from offers: the candidates and the muted characters, who are never next in
 * turn but can still be picked to reply (DESIGN §3.5), in the cast's order.
 */
export const replyFaces = (cast: Cast | null, speaker: EntityId | null): Array<EntityId> => {
  const characters = (cast?.participants ?? []).filter((id) => !cast!.playedByMe.includes(id))
  const others = characters.filter((id) => id !== speaker)
  return others.length > 0 ? others : characters
}

/**
 * The composer's speaker when none is picked at its tip: the first card they play.
 */
export const defaultSpeaker = (cast: Cast | null): EntityId | null => cast?.playedByMe[0] ?? null

/** Up to `count` speakers of the loaded messages, most recent first. */
export const recentSpeakers = (entries: ReadonlyArray<PathEntry>, count: number): Array<EntityId> => {
  const seen: Array<EntityId> = []
  for (let i = entries.length - 1; i >= 0 && seen.length < count; i--) {
    const speaker = entries[i]!.version.speakerEntityId
    if (speaker !== null && !seen.includes(speaker)) seen.push(speaker)
  }
  return seen
}

/**
 * Up to `count` one-tap speakers beside the composer's switcher: recent speakers from the loaded
 * messages first, then the remaining members of the chat's cast so newly added characters are
 * immediately selectable without speaking first (excluding `current`, already on the switcher).
 */
export const quickSpeakers = (
  entries: ReadonlyArray<PathEntry>,
  cast: Cast | null,
  current: EntityId | null,
  count = 3
): Array<EntityId> => {
  if (cast === null || count <= 0) return []
  const cards = new Set(cast.cards.map((card) => card.entityId))
  const castIds = [...new Set([...cast.playedByMe, ...cast.participants])].filter((id) => cards.has(id))
  const inCast = new Set(castIds)
  const seen: Array<EntityId> = []
  for (let i = entries.length - 1; i >= 0 && seen.length < count; i--) {
    const id = entries[i]!.version.speakerEntityId
    if (id !== null && id !== current && inCast.has(id) && !seen.includes(id)) seen.push(id)
  }
  for (const id of castIds) {
    if (seen.length >= count) break
    if (id !== current && !seen.includes(id)) seen.push(id)
  }
  return seen
}

export const modelNameOf = (view: CastView, id: EntityId | null) =>
  id === null ? null : (view.cards.get(id)?.modelName ?? view.cards.get(id)?.name ?? null)
