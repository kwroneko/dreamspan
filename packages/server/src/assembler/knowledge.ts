// Context per speaker (spec/CHARACTER-CONTEXT.md §2, §9.2 unit C3; owner decisions DESIGN §7.1
// and CHARACTER-CONTEXT §2.1 [D] 2026-11-06). A chat names how each reply's history is chosen
// (`context.per_speaker`, an open id resolved at use) against the assembler's `contextViews`
// registry: one shared context (every reply sees the whole path, as before) or separate
// contexts (a reply sees only what its speaker was present for). The `knowledge` stage, before
// `lcm` and `history`, resolves the view and its viewer; the history stage then leaves out what
// the viewer doesn't know, before it counts the budget, and the lcm stage withholds the summary
// layer where it covers something the viewer doesn't know. The stage and the views are each
// registered and replaceable.
import { Effect } from "effect"
import { foldState, type FoldableEvent } from "@dreamspan/shared/state.ts"
import { historyLeafOf } from "./types.ts"
import { STRETCH_VIEW } from "@dreamspan/shared/knowledge.ts"
import { makeRegistry, type Registry } from "../registry.ts"
import { viewedJoin } from "./mergeKnowledge.ts"
import { AssemblySources, need, type Assembly, type AssemblerStage, type Cast } from "./pipeline.ts"
import type { HistoryEntry, MergeRow } from "./types.ts"

export interface ContextView {
  readonly id: string
  /** Shown where the chat's setting is chosen. */
  readonly label: string
  readonly description: string
  /**
   * The card whose knowledge this request's history is filtered by: what it was present for
   * (`@dreamspan/shared/knowledge.ts`). Null: the whole path, as one shared context sends it.
   */
  readonly viewer: (input: {
    readonly assembly: Assembly
    readonly cast: Cast
    readonly roles: Readonly<Record<string, string>>
  }) => string | null
}

export type ContextViewRegistry = Registry<ContextView>

export const makeContextViewRegistry = (): ContextViewRegistry => makeRegistry<ContextView>()

const CONTEXT_VIEW_DEFAULT = "shared"

/** One shared context (the default): every reply sees the whole path. */
const sharedView: ContextView = {
  id: "shared",
  label: "One shared context",
  description: "Every reply sees the whole chat, whoever was present for it.",
  viewer: () => null
}

/**
 * Separate contexts: a character's reply sees only what it was present for. A narrator, a
 * persona's turn, a reply with no speaker, a summary and a text being rewritten see the whole
 * path (§6 [D]: the narrator sees everything).
 */
const separateView: ContextView = {
  id: "separate",
  label: "Separate contexts",
  description: "Each character's reply sees only what that character was present for.",
  viewer: ({ assembly, cast, roles }) => {
    if (assembly.request.summaryJob || assembly.request.rewrite) return null
    const speaker = cast.speaker
    if (speaker === null || cast.personas.some((p) => p.entity === speaker.entity)) return null
    if (roles[speaker.entity] === "narrator") return null
    return speaker.entity
  }
}

export const builtinContextViews: ReadonlyArray<ContextView> = [sharedView, separateView]

const fallbackViews = (() => {
  const map = new Map(builtinContextViews.map((view) => [view.id, view]))
  return { get: (id: string) => map.get(id), list: () => builtinContextViews }
})()

/**
 * Each participant's identities on this path: its card and the cards it replaced (`card.swap`),
 * whose knowledge it keeps. Only those with a replacement are listed.
 */
export const identitiesOf = (events: ReadonlyArray<FoldableEvent>) => {
  const swaps = events.filter((e) => e.data.key === "card.swap")
  const identities = new Map<string, ReadonlyArray<string>>()
  if (swaps.length === 0) return identities
  const original = foldState(events.filter((e) => e.data.key !== "card.swap"))
  for (const entity of original.participants) identities.set(entity, [entity])
  for (const { data } of swaps) {
    if (data.key !== "card.swap") continue
    const previous = identities.get(data.value.replaces)
    if (!previous) continue
    identities.delete(data.value.replaces)
    identities.set(data.value.entity, [
      ...new Set([...previous, ...(identities.get(data.value.entity) ?? []), data.value.entity])
    ])
  }
  for (const [entity, ids] of identities) if (ids.length < 2) identities.delete(entity)
  return identities
}

/** The view this request's history is chosen by, and whose knowledge filters it. */
export interface Knowledge {
  readonly view: string
  /** The card the history is filtered for; null: the whole path. */
  readonly viewer: string | null
  /** Earlier identities of this same character on this fork (card replacements). */
  readonly aliases?: ReadonlyArray<string>
  /**
   * With the whole path (`viewer` null) but a character speaking: whom a separate join's
   * parallel stretch is filtered for (spec/THREADS.md §7.3). The rest of the history stays whole.
   * `stored`: the planning fork's live stretches (`threadStretches`), for a stretch
   * view's own summary, whose chunk may end before the join (TH7); else those of the joins read.
   */
  readonly stretch?: {
    readonly viewer: string
    readonly aliases?: ReadonlyArray<string>
    readonly stored?: boolean
    readonly ranges?: ReadonlyArray<{ readonly chain: string; readonly lo: number; readonly hi: number }>
  }
}

/**
 * Resolves the chat's view. An id nothing registers (a plugin turned off) records
 * `context_view_missing` and uses separate contexts, the stricter built-in: a reply never sees
 * more than the chat asked for.
 */
export const knowledgeStage: AssemblerStage = {
  id: "knowledge",
  run: (assembly) =>
    Effect.gen(function* () {
      const sources = yield* AssemblySources
      // A view's own summary is written from what its character knew (unit C7).
      const audience = assembly.request.summaryJob?.audience
      // A stretch view's (spec/THREADS.md §7.3, TH7): only the separate joins' stretches.
      const own = audience?.filter((id) => id !== STRETCH_VIEW) ?? []
      if (audience?.length && own.length && own.length < audience.length) {
        assembly.knowledge = {
          view: "shared",
          viewer: null,
          stretch: {
            viewer: own[0]!,
            aliases: own,
            stored: true,
            ...(sources.stretches ? { ranges: yield* sources.stretches(undefined, own) } : {})
          }
        }
        return assembly
      }
      if (audience?.length) {
        assembly.knowledge = { view: "separate", viewer: audience[0]!, aliases: audience }
        return assembly
      }
      const state = need(assembly, "state")
      const cast = need(assembly, "cast")
      const views = assembly.request.contextViews ?? fallbackViews
      const chosen = state.contextPerSpeaker ?? CONTEXT_VIEW_DEFAULT
      const found = views.get(chosen)
      if (!found)
        assembly.issues.push({
          kind: "context_view_missing",
          message: `This chat's context setting "${chosen}" isn't installed (a plugin may be off); each reply sees only what its speaker was present for instead.`
        })
      const view = found ?? views.get("separate") ?? separateView
      const viewer = view.viewer({ assembly, cast, roles: state.roles })
      // A separate join in a chat read whole is read by the speaker's presence in its stretch.
      const stretch = viewer === null ? separateView.viewer({ assembly, cast, roles: state.roles }) : null
      const named = viewer ?? stretch
      const aliases = named === null ? undefined : identitiesOf((assembly.events ?? []).map((e) => e.event)).get(named)
      const alias = aliases && aliases.length > 1 ? { aliases } : {}
      assembly.knowledge =
        stretch === null
          ? { view: view.id, viewer, ...alias }
          : {
              view: view.id,
              viewer,
              stretch: {
                viewer: stretch,
                ...alias,
                ...(sources.stretches
                  ? {
                      ranges: yield* sources.stretches(
                        historyLeafOf(need(assembly, "target")),
                        aliases && aliases.length > 1 ? aliases : [stretch]
                      )
                    }
                  : {})
              }
            }
      return assembly
    })
}

/**
 * A merge's join for one viewer (spec/CHARACTER-CONTEXT.md §2.1 [P], unit C6): the merged rows
 * it knew in the source. None of those sent: the join is left out like any message it missed
 * (the gap-lines stage may send the join line). All of them: the join as written. Some: its
 * text written again from those rows, in their order, with the note on the messages left out
 * counting only those it knew. Either way `known` holds the rows for `merge-layout`.
 */
const joinFor = (
  assembly: Assembly,
  entry: HistoryEntry,
  rows: ReadonlyArray<MergeRow>,
  knows: (knowers: ReadonlyArray<string>) => boolean
): HistoryEntry => {
  const view = viewedJoin(entry.content, entry.merge!.title, rows, knows)
  if (view.partial && view.ambiguous)
    assembly.issues.push({
      kind: "layout_ignored",
      message:
        "Some edits span several merged messages and cannot be assigned to this character's history. The affected original messages are sent instead."
    })
  if (view.rows.length === 0 && view.partial)
    return { ...entry, inContext: false, unknown: { knowers: [...new Set(rows.flatMap((row) => row.knowers))] } }
  return {
    ...entry,
    content: view.content,
    known: { rows: view.rows, partial: view.partial, ...(view.ambiguous ? { ambiguous: true } : {}) }
  }
}

/**
 * A window's messages with those the viewer doesn't know left out: kept in place, so the
 * numbering and the history's positions stay, but not in the context (`unknown`). A merge's
 * join keeps what the viewer knew of it (`joinFor`), unless the viewer's fork counts it not
 * there for the join (`away`: the played stretch of threads started earlier, THREADS §5.2).
 * Read whole with a character speaking (`stretch`), only a separate join and the messages of
 * its parallel stretch are (`inStretch`).
 */
export const withoutUnknown = (assembly: Assembly, entries: ReadonlyArray<HistoryEntry>) =>
  Effect.gen(function* () {
    const viewer = assembly.knowledge?.viewer ?? null
    const sources = yield* AssemblySources
    if (!sources.knowers) return entries
    if (viewer !== null)
      return yield* filterKnown(assembly, entries, assembly.knowledge?.aliases ?? [viewer], () => true)
    const stretch = assembly.knowledge?.stretch
    if (!stretch) return entries
    if (stretch.ranges?.length === 0) return entries
    if (stretch.ranges || stretch.stored) {
      const ids = entries.filter((e) => e.inContext).map((e) => e.versionId)
      const found = ids.length ? yield* sources.knowers(ids) : []
      const stretched = new Set(found.flatMap((k) => (k.stretched ? [k.versionId] : [])))
      return yield* filterKnown(assembly, entries, stretch.aliases ?? [stretch.viewer], (e) =>
        stretched.has(e.versionId)
      )
    }
    const open = (assembly.parallelStretches ??= [])
    for (const entry of [...entries].reverse())
      if (entry.inContext && entry.merge?.timelines === "separate")
        open.push({ start: entry.merge.start, from: null, to: entry.depth })
    for (const span of open)
      if (span.from === null && span.start !== null) {
        const found = entries.find((e) => e.slotId === span.start)
        if (found) span.from = found.depth
      }
    if (open.length === 0) return entries
    const inStretch = (entry: HistoryEntry) =>
      entry.merge
        ? entry.merge.timelines === "separate"
        : open.some((span) => span.start !== null && entry.depth < span.to && entry.depth >= (span.from ?? -Infinity))
    return yield* filterKnown(assembly, entries, stretch.aliases ?? [stretch.viewer], inStretch)
  })

const filterKnown = (
  assembly: Assembly,
  entries: ReadonlyArray<HistoryEntry>,
  identities: ReadonlyArray<string>,
  applies: (entry: HistoryEntry) => boolean
) =>
  Effect.gen(function* () {
    const sources = yield* AssemblySources
    const ids = entries.filter((e) => e.inContext && applies(e)).map((e) => e.versionId)
    if (ids.length === 0) return entries
    const knows = (knowers: ReadonlyArray<string>) => identities.some((id) => knowers.includes(id))
    if (!sources.knowers) return entries
    const read = yield* sources.knowers(ids)
    const known = new Map(read.map((k) => [k.versionId, k.knowers]))
    const away = new Map(read.flatMap((k) => (k.away?.length ? [[k.versionId, k.away] as const] : [])))
    const joins = sources.mergeRows
      ? entries.flatMap((e) => (e.inContext && e.merge && applies(e) ? [e.merge.id] : []))
      : []
    const merged = new Map(
      joins.length ? (yield* sources.mergeRows!(joins)).map((m) => [m.mergeId, m.rows] as const) : []
    )
    return entries.map((entry) => {
      if (!applies(entry)) return entry
      const gone = away.get(entry.versionId)
      if (
        entry.inContext &&
        gone !== undefined &&
        knows(gone) &&
        (entry.speaker === null || !identities.includes(entry.speaker))
      )
        return { ...entry, inContext: false, unknown: { knowers: known.get(entry.versionId) ?? [] } }
      const rows = entry.merge && entry.inContext ? merged.get(entry.merge.id) : undefined

      if (rows !== undefined) return joinFor(assembly, entry, rows, knows)
      const knowers = known.get(entry.versionId)
      if (!entry.inContext || knowers === undefined || knowers === null || knows(knowers)) return entry
      const hidden: HistoryEntry = { ...entry, inContext: false, unknown: { knowers } }
      return hidden
    })
  })

/**
 * Whether the summary layer can be used for the viewer: none of what it covers (the path
 * through its cursor) is a message the viewer doesn't know. Until summaries are kept per view
 * (unit C7) a layer that does is withheld, and the history is read from the start instead.
 */
export const layerKnown = (assembly: Assembly, leaf: string | null, cursorDepth: number) =>
  Effect.gen(function* () {
    const viewer = assembly.knowledge?.viewer ?? null
    const sources = yield* AssemblySources
    if (viewer === null || leaf === null || cursorDepth < 0 || !sources.knewThrough) return true
    return yield* sources.knewThrough(leaf, viewer, cursorDepth, assembly.knowledge?.aliases)
  })

/**
 * Whether this request isolates provider thinking to the speaking character's own turns:
 * - Separate contexts (`context.per_speaker !== "shared"`): characters must not read another
 *   character's private reasoning (which may reference turns the speaker was away for), and
 *   isolating by speaker keeps each character's own prefix-bound chain unbroken before and after
 *   divergences without false Thinking Health drops.
 * - Card-swap (`cards.rotation` / `speakerCardOnly` in a multi-character group): each speaker
 *   gets only its own card in the system prompt, so every character has a distinct prefix.
 * Never applies to Workshops or non-reply workflow stages (e.g. Research).
 */
export const speakerIsolatesThinking = (assembly: Assembly): boolean => {
  if (assembly.request.agent?.workshop || assembly.request.agent?.stageKind === "stage") return false
  const cast = assembly.cast
  if (!cast?.speaker) return false
  if (assembly.knowledge !== undefined && assembly.knowledge.view !== "shared") return true
  const cardSwap = assembly.mode?.cardsRotation === true || assembly.request.agent?.speakerCardOnly === true
  return cardSwap && cast.characters.length > 1
}

/**
 * Whether `entry` was written by a different speaker than the current replying character
 * (honoring `card.swap` identity aliases so a character keeps its own thinking after card swap).
 */
export const isOtherSpeakerEntry = (
  assembly: Assembly,
  entry: { readonly speaker: string | null; readonly side?: "user" | "assistant" }
): boolean => {
  const cast = assembly.cast
  const speaker = cast?.speaker?.entity ?? null
  if (speaker === null) return false
  const entrySpeaker =
    entry.speaker ??
    (entry.side === "user" ? cast?.personas[0]?.entity : cast?.characters[0]?.entity) ??
    null
  if (entrySpeaker === null) return false
  if (entrySpeaker === speaker) return false
  const aliases =
    assembly.knowledge?.viewer === speaker
      ? assembly.knowledge.aliases
      : assembly.knowledge?.stretch?.viewer === speaker
        ? assembly.knowledge.stretch.aliases
        : identitiesOf((assembly.events ?? []).map((e) => e.event)).get(speaker)
  return !aliases?.includes(entrySpeaker)
}
