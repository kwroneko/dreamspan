// The history browser's window and rows: paging within bounds, reads overtaken by others, live work
// merged with what is saved, and what the next run gets of an earlier turn.
import type { HistoryEvent, HistoryPage, HistoryRange, HistoryTurn } from "@dreamspan/shared/agentHistoryApi.ts"
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { ChatId, EntityId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import { describe, expect, it, vi } from "vitest"
import {
  HistoryReader,
  historyRows,
  liveEvents,
  liveReply,
  liveSource,
  visibleLiveEvents,
  mergeLive,
  stepsOfAgent,
  WINDOW_TURNS
} from "../src/features/chat/agent/historyReader.ts"
import {
  agentHistoryHref,
  historyJumpIndex,
  historyPlace,
  historyScope,
  historyTarget,
  matchesHistoryTurn
} from "../src/features/chat/agentHistoryPlace.ts"

const slot = (n: number) => `slot-${n}` as SlotId
const event = (id: string, kind: HistoryEvent["kind"], text = id): HistoryEvent => ({
  id,
  kind,
  title: kind,
  text,
  truncated: false
})
const turn = (n: number, change: Partial<HistoryTurn> = {}): HistoryTurn => ({
  slotId: slot(n),
  versionId: `version-${n}` as VersionId,
  position: n,
  writer: "model",
  speakerEntityId: null,
  excluded: false,
  generating: false,
  providerCovered: false,
  reasoningHidden: false,
  run: {
    rolloutId: `run-${n}`,
    versionId: `version-${n}` as VersionId,
    status: "finished",
    model: null,
    continuity: "persistent",
    requestStageId: null,
    background: false,
    hasRequest: false
  },
  attempts: [],
  events: [event("story", "story")],
  ...change
})

/** A branch of `count` turns, read as the server reads it, ten at a time. */
const branch = (count: number) => {
  const all = Array.from({ length: count }, (_, n) => turn(n))
  const at = (id: SlotId) => all.findIndex((t) => t.slotId === id)
  const slice = (from: number, to: number): HistoryPage => {
    const turns = all.slice(Math.max(0, from), to)
    return {
      turns,
      older: turns[0] === all[0] ? null : (turns[0]?.slotId ?? null),
      newer: turns.at(-1) === all.at(-1) ? null : (turns.at(-1)?.slotId ?? null)
    }
  }
  const read = vi.fn((range: HistoryRange) => {
    const page =
      range._tag === "Bottom"
        ? slice(all.length - 10, all.length)
        : range._tag === "Older"
          ? slice(at(range.before) - 10, at(range.before))
          : range._tag === "Newer"
            ? slice(at(range.after) + 1, at(range.after) + 11)
            : range._tag === "Around"
              ? slice(at(range.slot) - 5, at(range.slot) + 5)
              : slice(at(range.first), range.last === null ? all.length : at(range.last) + 1)
    return Promise.resolve({ ok: true as const, value: page })
  })
  return { all, read }
}

describe("the window of turns", () => {
  it("keeps a bounded run of turns while paging, and can page back", async () => {
    const { read } = branch(200)
    const reader = new HistoryReader(read)
    await reader.open(null)
    for (let i = 0; i < 12; i++) await reader.page("older")
    const up = reader.snapshot()
    expect(up.turns).toHaveLength(WINDOW_TURNS)
    expect(up.newer).toBe(up.turns.at(-1)!.slotId)
    const first = up.turns[0]!.position
    expect(up.turns.map((t) => t.position)).toEqual(Array.from({ length: WINDOW_TURNS }, (_, n) => first + n))
    while (reader.snapshot().newer !== null) await reader.page("newer")
    expect(reader.snapshot().turns.at(-1)!.position).toBe(199)
    expect(reader.snapshot().turns).toHaveLength(WINDOW_TURNS)
  })

  it("drops an answer another opening overtook", async () => {
    const { read } = branch(50)
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    read.mockImplementationOnce(async () => {
      await held
      return { ok: true as const, value: { turns: [turn(0)], older: null, newer: null } }
    })
    const reader = new HistoryReader(read)
    const slow = reader.open(slot(0))
    await reader.open(slot(20))
    release()
    await slow
    expect(reader.snapshot().turns.some((t) => t.position === 20)).toBe(true)
  })

  it.each(["page", "span"])("keeps the expanded window when %s finishes first", async (first) => {
    vi.useFakeTimers()
    try {
      const { read, all } = branch(30)
      const reader = new HistoryReader(read)
      await reader.open(null)
      const old = reader.snapshot()
      let releaseSpan = () => {}
      let releasePage = () => {}
      const span = new Promise<void>((resolve) => (releaseSpan = resolve))
      const page = new Promise<void>((resolve) => (releasePage = resolve))
      read.mockImplementationOnce(async () => {
        await span
        return { ok: true as const, value: old }
      })
      reader.changed()
      await vi.advanceTimersByTimeAsync(150)
      read.mockImplementationOnce(async () => {
        await page
        return { ok: true as const, value: { turns: all.slice(10, 20), older: slot(10), newer: slot(19) } }
      })
      const paging = reader.page("older")
      all.push(turn(30))
      if (first === "page") {
        releasePage()
        await paging
        releaseSpan()
      } else {
        releaseSpan()
        await vi.advanceTimersByTimeAsync(0)
        releasePage()
        await paging
      }
      await vi.runAllTimersAsync()
      expect(read).toHaveBeenLastCalledWith({ _tag: "Span", first: slot(10), last: null })
      expect(reader.snapshot().turns).toEqual(all.slice(10))
      reader.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it("reads what is loaded again after a burst of changes, once, with what was added at the end", async () => {
    vi.useFakeTimers()
    const { all, read } = branch(30)
    const reader = new HistoryReader(read)
    await reader.open(null)
    all.push(turn(30))
    for (let i = 0; i < 5; i++) reader.changed()
    await vi.runAllTimersAsync()
    expect(read).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenLastCalledWith({ _tag: "Span", first: slot(20), last: null })
    expect(reader.snapshot().turns.at(-1)!.position).toBe(30)
    expect(reader.snapshot().opened).toBe(1)
    vi.useRealTimers()
  })
})

describe("live work", () => {
  const stage = (id: string, kind: "reply" | "stage" = "stage") =>
    ({ id, name: id, kind, position: kind === "reply" ? "reply" : "upstream" }) as const
  const steps: ReadonlyArray<RolloutStep> = [
    { kind: "thinking", text: "Research thinks", stage: stage("research") },
    {
      kind: "tool",
      id: "c1",
      tool: "roll_dice",
      label: "Rolled",
      title: "",
      args: { expression: "1d20" },
      status: "running",
      effect: "read",
      stage: stage("research")
    },
    { kind: "text", text: "Writer notes", stage: stage("writer", "reply") }
  ]

  it("only overlays the running sidecar on its own version, stage and latest attempt", () => {
    const run = { ...turn(1).run!, background: true, requestStageId: "research", status: "running" as const }
    const latest = { ...run, swipe: 1, selected: true, startedAt: null }
    const running = turn(1, { run, attempts: [latest] })
    expect(liveSource(running, "research")).toBe("sidecar")
    expect(liveSource(running, "other")).toBeNull()
    expect(liveSource({ ...running, versionId: turn(2).versionId }, "research")).toBeNull()
    expect(liveSource({ ...running, run: { ...run, status: "finished" } }, "research")).toBeNull()
    expect(liveSource({ ...running, run: { ...run, rolloutId: "previous" } }, "research")).toBeNull()
    expect(liveSource(turn(2), "research")).toBeNull()
  })

  it("keeps hidden reasoning out of live steps and the reply without renumbering visible events", () => {
    const visible = visibleLiveEvents(turn(1, { reasoningHidden: true }), steps, {
      reasoning: "Writer thinks",
      text: "Mira nods"
    })
    expect(visible.map((e) => e.id)).toEqual(["call:c1", "s2", "story"])
    expect(JSON.stringify(visible)).not.toContain("thinks")
  })

  it("belongs to the agent that did it", () => {
    expect(stepsOfAgent(steps, "research")).toHaveLength(2)
    expect(stepsOfAgent(steps, "").map((s) => s.kind)).toEqual(["text"])
    expect(stepsOfAgent([{ kind: "text", text: "plain" }], "")).toHaveLength(1)
  })

  it("replaces the saved copy of an event and adds new ones before the reply's text", () => {
    const saved = turn(1, {
      generating: true,
      events: [event("in:plan", "handoff_in"), event("s0", "thinking", "old"), event("story", "story", "")]
    })
    const merged = mergeLive(saved, liveEvents(stepsOfAgent(steps, "research")))
    expect(merged.events.map((e) => e.id)).toEqual(["in:plan", "s0", "call:c1", "story"])
    expect(merged.events[1]!.text).toBe("Research thinks")
    const reply = mergeLive(turn(2, { events: [event("story", "story", "")] }), liveReply("Thinking", "Mira nods"))
    expect(reply.events.map((e) => [e.id, e.text])).toEqual([
      ["reasoning", "Thinking"],
      ["story", "Mira nods"]
    ])
  })

  it("follows the reply for an agent that works from it", () => {
    const merged = mergeLive(turn(1), liveEvents(stepsOfAgent(steps, "research")), true)
    expect(merged.events.map((e) => e.id)).toEqual(["story", "s0", "call:c1"])
  })
})

describe("rows", () => {
  const labels = (rows: ReturnType<typeof historyRows>) => rows.flatMap((r) => (r.kind === "turn" ? [r.replay] : []))

  it("say what the next run gets, where replay began and where the agent didn't run", () => {
    const turns = [turn(0), turn(1), turn(2, { run: null }), turn(3)]
    const rows = historyRows(turns, { continuity: "persistent", persistentFrom: slot(1), through: 0 })
    expect(labels(rows)).toEqual(["summarized", "retained", null, "retained"])
    expect(rows.findIndex((r) => r.kind === "persistent")).toBe(rows.findIndex((r) => r.key === slot(1)) - 1)
    expect(rows.filter((r) => r.kind === "gap").map((r) => r.key)).toEqual([`${slot(2)}#gap`])
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length)
  })

  it("claim nothing for an agent with no next run, or a run that didn't record how it went on", () => {
    expect(labels(historyRows([turn(0)], { continuity: null, persistentFrom: null, through: -1 }))).toEqual([null])
    const unknown = turn(0, { run: { ...turn(0).run!, continuity: null } })
    expect(labels(historyRows([unknown], { continuity: "persistent", persistentFrom: null, through: -1 }))).toEqual([
      null
    ])
    expect(labels(historyRows([turn(0)], { continuity: "per_turn", persistentFrom: null, through: -1 }))).toEqual([
      "historical"
    ])
  })

  it("labels another workflow or viewer's recorded runs as past work even under a current summary", () => {
    const past = turn(0, { run: { ...turn(0).run!, historicalOnly: true }, providerCovered: true })
    expect(labels(historyRows([past], { continuity: "persistent", persistentFrom: null, through: 2 }))).toEqual([
      "historical"
    ])
  })

  it("uses active provider coverage even outside the window, independent of historical markers", () => {
    const compacted = turn(1, {
      events: [{ ...event("native:1", "compaction", ""), compaction: { scope: "provider", opaque: true, model: null } }]
    })
    const options = { continuity: "persistent", persistentFrom: null, through: -1 } as const
    expect(labels(historyRows([compacted], options))).toEqual(["retained"])
    expect(labels(historyRows([turn(0, { providerCovered: true })], options))).toEqual(["summarized"])
  })

  it("never claims an excluded turn or a superseded attempt is retained or summarized", () => {
    const old = turn(1)
    const attempt = { ...old.run!, swipe: 1, selected: false, startedAt: null }
    const turns = [turn(0, { excluded: true }), { ...old, attempts: [attempt] }]
    for (const through of [-1, 2]) {
      expect(labels(historyRows(turns, { continuity: "persistent", persistentFrom: null, through }))).toEqual([
        "historical",
        "historical"
      ])
    }
  })
})

it("waits for the linked attempt even when a running rerun has the same event id", () => {
  const saved = turn(4, {
    events: [event("story", "story"), event("s0", "thinking"), event("run:1", "compaction")]
  })
  const rerun = turn(4, {
    run: { ...saved.run!, rolloutId: "rerun", status: "running" },
    events: [event("run:1", "compaction")]
  })
  const place = {
    fork: null,
    stageId: "research",
    turn: saved.slotId,
    version: saved.versionId,
    attempt: saved.run!.rolloutId,
    event: "run:1"
  }
  const rows = (t: HistoryTurn) => historyRows([t], { continuity: "persistent", persistentFrom: null, through: -1 })
  expect(historyTarget(place)).not.toBe(historyTarget({ ...place, attempt: "rerun" }))
  expect(matchesHistoryTurn(place, rerun)).toBe(false)
  expect(historyJumpIndex(rows(rerun), place, true)).toBeNull()
  expect(historyJumpIndex(rows(saved), place, false)).toBe(3)
  // A failed attempt read or a missing event can still land on the turn.
  expect(historyJumpIndex(rows(rerun), place, false)).toBe(0)
  expect(historyJumpIndex(rows(saved), { ...place, event: "gone" }, false)).toBe(0)
  expect(historyJumpIndex(rows(turn(5)), place, false)).toBe(-1)
})

it("a character's compaction link survives its URL, and parts of a missing turn are ignored", () => {
  const place = {
    fork: null,
    stageId: "research",
    viewer: "wren" as EntityId,
    turn: slot(4),
    version: "v" as VersionId,
    attempt: "r",
    event: "run:1"
  }
  const url = new URL(agentHistoryHref("chat" as ChatId, place), "http://test.invalid")
  expect(url.pathname).toBe("/chats/chat/history")
  expect(url.searchParams.get("summariesOf")).toBe("wren")
  expect(historyPlace(Object.fromEntries(url.searchParams))).toEqual(place)
  expect(Object.fromEntries(historyScope(place))).toEqual({ summaryStage: "research", summariesOf: "wren" })
  expect(historyPlace({ summariesOf: "wren" })).toEqual({ fork: null, stageId: "", viewer: "wren" })
  expect(historyScope({ ...place, viewer: null }).has("summariesOf")).toBe(false)
  expect(historyPlace({ version: "v", attempt: "r", event: "e", summaryStage: "../x" })).toEqual({
    fork: null,
    stageId: ""
  })
})
