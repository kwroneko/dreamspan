// The history browser's window onto one agent's turns: a bounded run of them, read a page at a time
// and again when the chat says something changed. Free of React and of how calls are made.
import type { HistoryEvent, HistoryPage, HistoryRange, HistoryTurn } from "@dreamspan/shared/agentHistoryApi.ts"
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { SlotId } from "@dreamspan/shared/chat.ts"
import type { AppError } from "../../../errors.ts"
import type { Outcome } from "../session.ts"
import { formatToolArgs } from "./toolDisplay.ts"

/** Turns kept loaded; the server's `Span` reads no more than this. */
export const WINDOW_TURNS = 60

/** An event as the browser shows it: a live one carries its own detail, a saved one's is read when opened. */
export interface ShownEvent extends HistoryEvent {
  readonly live?: { readonly text: string; readonly args: string | null }
}
export interface ShownTurn extends Omit<HistoryTurn, "events"> {
  readonly events: ReadonlyArray<ShownEvent>
}

interface HistoryView {
  readonly turns: ReadonlyArray<HistoryTurn>
  readonly older: SlotId | null
  readonly newer: SlotId | null
  readonly loading: boolean
  readonly paging: "older" | "newer" | null
  readonly error: AppError | null
  /** Bumped when the window was replaced rather than extended or read again. */
  readonly opened: number
}

const EXCERPT = 400

const live = (id: string, text: string, args: string | null = null) => ({
  id,
  text: text.slice(0, EXCERPT),
  truncated: text.length > EXCERPT,
  live: { text, args }
})

/** A running agent's steps as events, under the ids the server gives them once they are saved. */
export const liveEvents = (steps: ReadonlyArray<RolloutStep>): ReadonlyArray<ShownEvent> =>
  steps.map((step, ordinal): ShownEvent => {
    if (step.kind === "tool")
      return {
        ...live(`call:${step.id}`, step.result ?? "", formatToolArgs(step.args)),
        kind: "tool",
        title: [step.label, step.title].filter(Boolean).join(" "),
        status: step.status
      }
    if (step.kind === "refusal_branch")
      return {
        ...live(`s${ordinal}`, ""),
        kind: "refusal",
        title: `Refused by ${step.fromModel}, retried on ${step.toModel}`
      }
    return step.humanInput
      ? {
          ...live(`s${ordinal}`, step.text),
          kind: "user_input",
          title: step.humanInput === "steer" ? "You steered this run" : "You answered"
        }
      : { ...live(`s${ordinal}`, step.text), kind: step.kind, title: step.kind === "thinking" ? "Thought" : "Wrote" }
  })

/** One agent's share of a reply's live steps: `""` is Reply, which also owns steps without a stage. */
export const stepsOfAgent = (steps: ReadonlyArray<RolloutStep> | null, stageId: string) =>
  (steps ?? []).filter((s) => (s.stage === undefined || s.stage.kind === "reply" ? "" : s.stage.id) === stageId)

/** Reply's own thinking and text as they stream, as the saved turn ends with them. */
export const liveReply = (reasoning: string | null, text: string | null): ReadonlyArray<ShownEvent> => [
  ...(reasoning?.trim() ? [{ ...live("reasoning", reasoning), kind: "thinking" as const, title: "Thought" }] : []),
  ...(text?.trim() ? [{ ...live("story", text), kind: "story" as const, title: "Story reply" }] : [])
]

/**
 * A turn with what is live over it: an event both have shows once, as it is now, in its place; new
 * ones go after the work already there and before what follows it.
 */
export const mergeLive = (
  turn: HistoryTurn,
  events: ReadonlyArray<ShownEvent>,
  /** The agent works from the finished reply, so the reply comes first. */
  afterReply = false
): ShownTurn => {
  if (events.length === 0) return turn
  const merged: Array<ShownEvent> = [...turn.events]
  let after = -1
  for (const event of events) {
    const at = merged.findIndex((e) => e.id === event.id)
    if (at >= 0) {
      merged[at] = event
      after = at
      continue
    }
    if (after < 0) {
      // The reply's text ends the turn of an agent that ran before it, or wrote it.
      const ends = !afterReply && merged.at(-1)?.kind === "story"
      after = event.id === "story" || !ends ? merged.length - 1 : merged.length - 2
      while (after >= 0 && merged[after]!.kind === "handoff_out") after--
    }
    merged.splice(after + 1, 0, event)
    after++
  }
  return { ...turn, events: merged }
}

/** Sidecar events name a version and stage. Only their latest running child can own them. */
export const liveSource = (turn: HistoryTurn, stageId: string) => {
  const { run } = turn
  if (run !== null && (run.versionId !== turn.versionId || run.status !== "running")) return null
  if (run?.background) {
    const latest = turn.attempts.filter((a) => a.versionId === turn.versionId).at(-1)
    if (stageId === "" || run.requestStageId !== stageId) return null
    return latest?.rolloutId === run.rolloutId && latest.status === "running" ? "sidecar" : null
  }
  if (stageId !== "" && run !== null && run.requestStageId !== stageId) return null
  return turn.generating ? "parent" : null
}

/** Preserve the saved step ordinals when filtering private reasoning. */
export const visibleLiveEvents = (
  turn: HistoryTurn,
  steps: ReadonlyArray<RolloutStep>,
  reply?: { readonly reasoning: string | null; readonly text: string | null }
) => {
  const work = liveEvents(steps)
  return [
    ...(turn.reasoningHidden ? work.filter((e) => e.kind !== "thinking") : work),
    ...(reply ? liveReply(turn.reasoningHidden ? null : reply.reasoning, reply.text) : [])
  ]
}

export class HistoryReader {
  private view: HistoryView = {
    turns: [],
    older: null,
    newer: null,
    loading: true,
    paging: null,
    error: null,
    opened: 0
  }
  private readonly listeners = new Set<() => void>()
  /** Bumped by what replaces the window, so an older read's answer is dropped. */
  private generation = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private refreshing = false
  private stale = false
  private disposed = false
  private readonly read: (range: HistoryRange) => Promise<Outcome<HistoryPage>>

  constructor(read: (range: HistoryRange) => Promise<Outcome<HistoryPage>>) {
    this.read = read
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  readonly snapshot = () => this.view

  private update(change: Partial<HistoryView>) {
    if (this.disposed) return
    this.view = { ...this.view, ...change }
    for (const listener of this.listeners) listener()
  }

  /** Replaces the window: around a message, or at the branch's end. */
  async open(slot: SlotId | null): Promise<void> {
    const generation = ++this.generation
    this.update({ loading: true, paging: null })
    let result = await this.read(slot === null ? { _tag: "Bottom" } : { _tag: "Around", slot })
    // A link to a message this branch no longer has opens at the end.
    if (!result.ok && slot !== null && result.error.tag === "NotFound") result = await this.read({ _tag: "Bottom" })
    if (generation !== this.generation) return
    if (result.ok) this.update({ ...result.value, loading: false, error: null, opened: this.view.opened + 1 })
    else this.update({ loading: false, error: result.error })
  }

  async page(side: "older" | "newer"): Promise<void> {
    const from = this.view[side]
    if (from === null || this.view.paging !== null || this.view.loading) return
    const generation = this.generation
    this.update({ paging: side })
    const result = await this.read(side === "older" ? { _tag: "Older", before: from } : { _tag: "Newer", after: from })
    if (generation !== this.generation) return
    if (!result.ok) {
      this.update({ paging: null })
      // The message at the edge left the branch: what's loaded is read again as it stands.
      if (result.error.tag === "NotFound" || this.stale) void this.refresh()
      else this.update({ error: result.error })
      return
    }
    const known = new Set(this.view.turns.map((t) => t.slotId))
    const added = result.value.turns.filter((t) => !known.has(t.slotId))
    const turns = side === "older" ? [...added, ...this.view.turns] : [...this.view.turns, ...added]
    const over = turns.length > WINDOW_TURNS
    const kept = !over ? turns : side === "older" ? turns.slice(0, WINDOW_TURNS) : turns.slice(-WINDOW_TURNS)
    this.update({
      turns: kept,
      older: side === "older" ? result.value.older : over ? kept[0]!.slotId : this.view.older,
      newer: side === "newer" ? result.value.newer : over ? kept.at(-1)!.slotId : this.view.newer,
      paging: null,
      error: null
    })
    if (this.stale) void this.refresh()
  }

  /** Reads what is loaded again, soon: changes come in bursts. */
  readonly changed = () => {
    if (this.timer !== null || this.disposed) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.refresh()
    }, 150)
  }

  private async refresh(): Promise<void> {
    // The first read is still on its way: it may answer from before this change.
    if (this.refreshing || this.view.paging !== null || this.view.loading) {
      this.stale = true
      if (this.view.loading) this.changed()
      return
    }
    this.stale = false
    const before = this.view.turns
    const first = before[0]
    if (first === undefined) return this.open(null)
    this.refreshing = true
    const generation = this.generation
    const last = this.view.newer === null ? null : this.view.turns.at(-1)!.slotId
    const result = await this.read({ _tag: "Span", first: first.slotId, last })
    this.refreshing = false
    if (generation !== this.generation) {
      if (this.stale && !this.disposed) void this.refresh()
      return
    }
    // Paging may have started or finished during the Span read. Its new edges take precedence.
    if (this.view.paging !== null || this.view.turns !== before) return this.refresh()
    if (result.ok) this.update({ ...result.value, error: null })
    else if (result.error.tag === "NotFound") return this.open(null)
    else this.update({ error: result.error })
    if (this.stale) void this.refresh()
  }

  dispose() {
    this.disposed = true
    this.generation++
    if (this.timer !== null) clearTimeout(this.timer)
    this.listeners.clear()
  }
}

export type HistoryRow =
  | { readonly kind: "persistent"; readonly key: string }
  | { readonly kind: "turn"; readonly key: string; readonly turn: ShownTurn; readonly replay: Replay | null }
  | { readonly kind: "gap"; readonly key: string; readonly turn: ShownTurn }
  | { readonly kind: "event"; readonly key: string; readonly turn: ShownTurn; readonly event: ShownEvent }

/** What the agent's next run gets of an earlier turn's work. */
export type Replay = "retained" | "summarized" | "historical"

const replayOf = (turn: HistoryTurn, continuity: "persistent" | "per_turn" | null, through: number): Replay | null => {
  const { run } = turn
  if (run === null) return null
  const attempt = turn.attempts.find((a) => a.versionId === turn.versionId && a.rolloutId === run.rolloutId)
  if (run.historicalOnly || turn.excluded || attempt?.selected === false) return "historical"
  if (run.status === "running" || continuity === null) return null
  if (continuity === "per_turn" || run.continuity === "per_turn") return "historical"
  if (turn.position <= through || turn.providerCovered) return "summarized"
  return run.continuity === "persistent" ? "retained" : null
}

export const eventKey = (slotId: string, eventId: string) => `${slotId}/${eventId}`

/**
 * The window as rows. `through`: the last position a summary covers for
 * this agent (-1: none); `continuity`: how its next run goes on, null when it has none.
 */
export const historyRows = (
  turns: ReadonlyArray<ShownTurn>,
  options: {
    readonly continuity: "persistent" | "per_turn" | null
    readonly persistentFrom: SlotId | null
    readonly through: number
  }
): ReadonlyArray<HistoryRow> => {
  return turns.flatMap((turn): ReadonlyArray<HistoryRow> => {
    const replay = replayOf(turn, options.continuity, options.through)
    const missing =
      turn.writer === "model" && turn.run === null && !turn.generating && !turn.events.some((e) => e.live !== undefined)
    return [
      ...(turn.slotId === options.persistentFrom
        ? [{ kind: "persistent" as const, key: `${turn.slotId}#persistent` }]
        : []),
      { kind: "turn", key: turn.slotId, turn, replay },
      ...(missing ? [{ kind: "gap" as const, key: `${turn.slotId}#gap`, turn }] : []),
      ...turn.events.map((event): HistoryRow => ({ kind: "event", key: eventKey(turn.slotId, event.id), turn, event }))
    ]
  })
}

/** Something to compare between renders: whether anything arrived. */
export const activityOf = (rows: ReadonlyArray<HistoryRow>) => {
  const last = rows.at(-1)
  return last === undefined
    ? ""
    : `${last.key}:${last.kind === "event" ? (last.event.live?.text.length ?? last.event.text.length) : 0}:${rows.length}`
}
