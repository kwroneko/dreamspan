// Who a summary request's messages were written with (ARCHITECTURE §16 "The cast a summary
// sees"): the characters and personas recorded for the messages in its range, as they were then
// (owner, 2026-11-29: "Yes, obviously as they were then."), not the chat's cast now. Each version
// pins its cast (`cast_json`) and its speaker (§3.8), so a card swapped in later ("Fork for this
// chat", "Use another version") isn't taken back to messages written before it. Which of them was
// the persona comes from the positional state where the message was written, or, for an ST
// import, whose state events all sit at the chat's start, from the personas its user-side
// messages were mapped to. Each card is sent at the revision in effect when it last appears in
// the range. Reader-side only (AssembleSummary).
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { branchOwned, type ChatState, foldState } from "@dreamspan/shared/state.ts"
import type { PositionedEvent } from "../assembler/pipeline.ts"
import { originalSql } from "./forkState.ts"
import { lcmPath, type LcmSlot } from "./lcmPath.ts"

export interface RangeCast {
  /** In the chat's join order at the range's end, then in order of first appearance. */
  readonly characters: ReadonlyArray<string>
  readonly personas: ReadonlyArray<string>
  /**
   * The persona each message was written with, by version id, when the range has more than one:
   * a card is on the user's side only in the messages where it was the persona.
   */
  readonly persona?: Readonly<Record<string, string>>
  /** The range's last speaking character: its last message's speaker, unless that was the persona. */
  readonly speaker?: string
  /** Each card's revision as it was when it last appears in the range, and its ref. */
  readonly revisions?: Readonly<Record<string, { readonly ref: string; readonly revision: string }>>
}

interface Recorded {
  readonly id: string
  readonly speaker: string | null
  readonly imported: number
  readonly user: number
  readonly cast_json: string | null
  readonly at: number
}

const recordedOf = (sql: SqlClient.SqlClient, chatId: string, ids: ReadonlyArray<string>) =>
  sql<Recorded>`
    SELECT v.id, v.speaker_entity_id AS speaker, o.origin = 'imported' AS imported,
      f.writer = 'human' AND f.origin <> 'greeting' AS user, v.cast_json, v.created_at AS at
    FROM json_each(${JSON.stringify(ids)}) r CROSS JOIN version_records v ON v.id = r.value
    JOIN versions o ON o.id = ${sql.literal(originalSql("v"))}
    JOIN versions f ON f.id = (SELECT x.id FROM versions x WHERE x.slot_id = v.slot_id ORDER BY x.ordinal LIMIT 1)
    JOIN slots s ON s.id = v.slot_id WHERE s.chat_id = ${chatId}`

/**
 * The revision a card's library entry had at `at`: back from its head along first parents to the
 * first revision made by then, else its first (a card imported after the messages it wrote).
 */
const revisionAt = (sql: SqlClient.SqlClient, userId: UserId, entity: string, at: number) =>
  sql<{ ref: string; revision: string }>`
    WITH RECURSIVE line(id, parents, created_at, n) AS (
      SELECT h.id, h.parents, h.created_at, 0 FROM entity_refs f JOIN entities e ON e.id = f.entity_id
        JOIN entity_revisions h ON h.id = f.head_revision_id
        WHERE f.entity_id = ${entity} AND e.owner_user_id = ${userId}
      UNION ALL
      SELECT p.id, p.parents, p.created_at, l.n + 1 FROM line l
        JOIN entity_revisions p ON p.id = json_extract(l.parents, '$[0]') WHERE l.created_at > ${at}
    )
    SELECT (SELECT id FROM entity_refs WHERE entity_id = ${entity}) AS ref, id AS revision
    FROM line ORDER BY n DESC LIMIT 1`.pipe(Effect.map(([row]) => row ?? null))

/** The persona an imported user-side message was mapped to (`speaker_entity_id`), when it was. */
const mappedPersona = (row: Recorded | undefined) => (row && row.imported && row.user && row.speaker) || null

/** How many slots the walk back from a range reads first, and at most at a time. */
const LOOK_BACK_FIRST = 32
const LOOK_BACK_MAX = 2048

/**
 * The cast of `chain`'s messages. `events` are the state events on the path to its last message,
 * in path order, positioned as the assembler's `events` source gives them. Null when the range
 * records nothing to go by (the summary then sees the chat's cast, as before).
 */
export const rangeCast = (
  sql: SqlClient.SqlClient,
  userId: UserId,
  chatId: string,
  chain: ReadonlyArray<LcmSlot>,
  events: ReadonlyArray<PositionedEvent>
) =>
  Effect.gen(function* () {
    const messages = chain.flatMap((s) => (s.versionId ? [{ position: s.position, versionId: s.versionId }] : []))
    if (messages.length === 0) return null
    const rows = new Map(
      (yield* recordedOf(
        sql,
        chatId,
        messages.map((m) => m.versionId)
      )).map((r) => [r.id, r])
    )

    // The state where each message was written: the positional events before it. The branch's
    // own (`card.swap`) have no position: one made later wasn't there then, and a message
    // written after it pinned the swapped-in card in its cast.
    const positional = events.filter((e) => !branchOwned.has(e.event.data.key))
    const branch = events.filter((e) => branchOwned.has(e.event.data.key)).map((e) => e.event)
    const everPlayed = new Set<string>()
    const empty = foldState([])
    let folded: ChatState = empty
    for (const e of positional) {
      folded = foldState([e.event], folded)
      for (const id of folded.playedByMe) everPlayed.add(id)
    }
    for (const id of foldState(branch, folded).playedByMe) everPlayed.add(id)
    folded = empty
    let next = 0
    const stateAt = (position: number) => {
      while (next < positional.length && (positional[next]!.depth ?? -1) < position)
        folded = foldState([positional[next++]!.event], folded)
      return folded
    }

    // An imported message with no persona of its own was written with the one the user last
    // wrote as: before it in the range, else the nearest user-side message before the range on
    // the path (read back a window at a time, not the whole path), else the first after.
    let before: string | null | undefined
    const lookBack = () =>
      Effect.gen(function* () {
        if (before !== undefined) return before
        before = null
        let leaf = chain[0]!.previous
        let limit = LOOK_BACK_FIRST
        while (leaf !== null) {
          const path = yield* lcmPath(sql, userId, chatId, leaf, undefined, limit, undefined, false)
          if (path.length === 0) break
          const ids = path.flatMap((s) => (s.versionId ? [s.versionId] : []))
          const found = new Map(ids.length ? (yield* recordedOf(sql, chatId, ids)).map((r) => [r.id, r]) : [])
          for (const id of [...ids].reverse()) {
            const row = found.get(id)
            if (row?.imported && row.user) {
              before = mappedPersona(row)
              return before
            }
          }
          leaf = path[0]!.previous
          limit = Math.min(limit * 4, LOOK_BACK_MAX)
        }
        return before
      })
    const firstMapped = messages.map((m) => mappedPersona(rows.get(m.versionId))).find((p) => p !== null) ?? null

    const characters: Array<string> = []
    const personas: Array<string> = []
    const personaOf: Record<string, string> = {}
    // Where each card last appears: when, and the binding the chat had for it there.
    const lastSeen = new Map<string, { at: number; revision: string | undefined; ref: string | undefined }>()
    let last: string | null = null
    let speaker: string | null = null
    for (const message of messages) {
      const row = rows.get(message.versionId)
      const state = stateAt(message.position)
      const played = state.playedByMe.at(-1) ?? null
      const cast: ReadonlyArray<string> | null = row?.cast_json ? (JSON.parse(row.cast_json) as Array<string>) : null
      let persona: string | null
      let own: ReadonlyArray<string>
      if (row?.imported) {
        const mapped = mappedPersona(row)
        if (mapped) last = mapped
        persona = mapped ?? last ?? (yield* lookBack()) ?? firstMapped ?? played
        // The file's cast lists every persona that spoke anywhere in it; those that left at the
        // chat's start were never its characters.
        own = (cast ?? state.participants).filter((id) => state.participants.includes(id) && id !== played)
        if (!row.user && row.speaker) own = [...own, row.speaker]
      } else {
        // Written here: the persona selected at its position, unless its pinned cast says that
        // was a different one (a swipe written after a switch, or a persona swapped in). A
        // greeting's cast, pinned when the chat was made, may name no persona: the one selected
        // from the start is its persona.
        const candidates = (cast ?? []).filter(
          (id) => everPlayed.has(id) && (id === played || !state.participants.includes(id))
        )
        persona = candidates.length === 0 || candidates.includes(played ?? "") ? played : candidates[0]!
        own = cast ?? state.participants.filter((id) => id !== played)
      }
      const spoke = row?.speaker ?? null
      if (spoke !== null && spoke !== persona) speaker = spoke
      if (persona !== null) {
        personaOf[message.versionId] = persona
        if (!personas.includes(persona)) personas.push(persona)
      }
      for (const id of own) if (id !== persona && !characters.includes(id)) characters.push(id)
      if (row)
        for (const id of [...own, ...(persona ? [persona] : [])]) {
          const bound = state.cardBindings[id]
          lastSeen.set(id, { at: row.at, revision: bound?.revision, ref: bound?.ref })
        }
    }
    if (characters.length === 0 && personas.length === 0) return null

    // Each card as it was then: the revision the chat pinned there, else its entry's revision at the time.
    const revisions: Record<string, { ref: string; revision: string }> = {}
    for (const [id, seen] of lastSeen) {
      const then = seen.revision
        ? { ref: seen.ref ?? (yield* revisionAt(sql, userId, id, seen.at))?.ref ?? "", revision: seen.revision }
        : yield* revisionAt(sql, userId, id, seen.at)
      if (then?.ref) revisions[id] = then
    }

    // In the reply's order (its cast is in join order), so a reply prefix's names can match.
    const joined = foldState(positional.map((e) => e.event)).participants
    const rank = (id: string) => (joined.includes(id) ? joined.indexOf(id) : joined.length)
    return {
      // A card that was the persona somewhere in the range is sent once, as a persona; its
      // messages from where it wasn't stay on the model's side (`persona`, the assembler's roles).
      characters: characters.filter((id) => !personas.includes(id)).sort((a, b) => rank(a) - rank(b)),
      personas,
      ...(personas.length > 1 ? { persona: personaOf } : {}),
      ...(speaker !== null ? { speaker } : {}),
      ...(Object.keys(revisions).length ? { revisions } : {})
    } satisfies RangeCast
  })
