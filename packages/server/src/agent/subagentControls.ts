// Attached work joins the parent's mailbox. Only selected detached jobs can be
// controlled outside the lifetime of that mailbox, by immutable child ID.
import { Type } from "@earendil-works/pi-ai"
import { SUBAGENT_CONTROLS } from "@dreamspan/shared/subagents.ts"
import type { SubagentRow } from "@dreamspan/shared/agent.ts"
import { Effect } from "effect"
import type { JavaScriptInvocation } from "./javascript/runtime.ts"
import type { RolloutTool, ToolContext, ToolOutput } from "./tools.ts"

type Control = (typeof SUBAGENT_CONTROLS)[number]

const fail = (text: string): ToolOutput => ({ isError: true, text })

// Use the same selected-path history as message_agent, even after summarization.
const retainedRows = (ctx: ToolContext, handle?: string) =>
  ctx.reader
    .ListSelectedSubagents({ userId: ctx.userId, rolloutId: ctx.rolloutId, ...(handle ? { handle } : {}) })
    .pipe(Effect.orElseSucceed(() => null))

const summary = (row: SubagentRow) => ({
  agent: row.handle,
  name: row.name,
  type: row.type,
  task: row.task.slice(0, 240),
  status: row.status,
  ...(row.detached ? { detached: true } : {}),
  steps: row.count,
  progress: row.progress,
  cost: row.cost,
  elapsedMs: row.ms
})

type Cancel = (ctx: ToolContext, callId: string, row: SubagentRow) => Effect.Effect<boolean>
type Detached = (
  userId: string,
  rolloutId: string
) =>
  | {
      readonly row: SubagentRow
      readonly finish: (cancel: boolean, script: JavaScriptInvocation | undefined) => Effect.Effect<void>
    }
  | undefined
/** Waits for the subagent `callId` started: its scripts then go before others, where a script waits. */
type Joined = (ctx: ToolContext, callId: string, join: Effect.Effect<void>) => Effect.Effect<void>
const control = (
  cancel: Cancel,
  detached: Detached,
  joined: Joined,
  id: Control,
  ctx: ToolContext,
  agent?: string
): Effect.Effect<ToolOutput> =>
  Effect.gen(function* () {
    const host = ctx.subagentHost
    if (!host) return fail("Only the parent can manage subagents.")
    const handle = typeof agent === "string" ? agent.trim() : ""
    if (id !== "list_agents" && !handle) return fail("Give the exact handle from list_agents.")
    const current = new Map<string, { callId: string; row: SubagentRow }>()
    for (const [callId, row] of host.children) {
      // Detached starts never update the parent stream after returning.
      if (!row.detached) current.set(row.handle, { callId, row })
    }
    const child = current.get(handle)
    if (id === "list_agents" || !child) {
      const retained = yield* retainedRows(ctx, id === "list_agents" ? undefined : handle)
      if (retained === null) return fail("Could not read the subagents. Try again.")
      const rows = new Map<string, SubagentRow>()
      const ambiguous = new Set<string>()
      for (const row of retained) {
        if (rows.has(row.handle)) ambiguous.add(row.handle)
        rows.set(row.handle, row.detached ? (detached(ctx.userId, row.rolloutId)?.row ?? row) : row)
      }
      for (const key of ambiguous) rows.delete(key)
      if (ambiguous.has(handle)) return fail("Ambiguous subagent handle.")
      for (const [key, live] of current) if (!ambiguous.has(key)) rows.set(key, live.row)
      if (id === "list_agents") return { text: JSON.stringify([...rows.values()].map(summary)) }
      const row = rows.get(handle)
      if (!row) return fail("Unknown subagent. Use list_agents for handles.")
      if (id === "agent_status" || !["running", "queued", "waiting"].includes(row.status))
        return { text: JSON.stringify(summary(row)) }
      if (!row.detached) return fail("Only the launching reply can manage this background subagent.")
      const live = detached(ctx.userId, row.rolloutId)
      if (live) yield* live.finish(id === "cancel_agent", host.invocation?.())
      // Re-read after FinishRollout, even if it won the race with our first read.
      const after = yield* retainedRows(ctx, handle)
      const done = after?.length === 1 ? after[0] : undefined
      if (!done || done.rolloutId !== row.rolloutId || ["running", "queued", "waiting"].includes(done.status))
        return fail("Could not confirm the detached task finished. Check its status.")
      return { text: JSON.stringify(summary(done)) }
    }
    const { callId, row } = child
    if (id !== "agent_status" && host.join) {
      if (id === "cancel_agent" && !(yield* cancel(ctx, callId, row)))
        return fail("The subagent could not be stopped. Check its status.")
      // A carried child waits for the dangling pass before it can run. Never wait back.
      if (!host.replaying) yield* joined(ctx, callId, host.join(callId))
    }
    return { text: JSON.stringify(summary(host.children.get(callId) ?? row)) }
  })

const descriptions = {
  list_agents: ["Listed subagents", "List subagents and their handles, tasks, status and latest progress."],
  agent_status: ["Checked a subagent", "Check one subagent's status and latest progress without waiting."],
  wait_agent: [
    "Waited for a subagent",
    "Wait for one background or detached subagent to finish. Detached reports arrive on a later reply on this branch."
  ],
  cancel_agent: [
    "Cancelled a subagent",
    "Stop only this background or detached subagent. Changes already made remain. Its partial report arrives automatically."
  ]
}

export const makeControlTools = (
  cancel: Cancel,
  detached: Detached,
  joined: Joined
): ReadonlyArray<RolloutTool<{ agent?: string }>> =>
  SUBAGENT_CONTROLS.map((id) => ({
    id,
    source: import.meta.url,
    label: descriptions[id][0]!,
    description: descriptions[id][1]!,
    explanation: descriptions[id][1]!,
    capability: "subagents",
    effect: "read",
    replyTool: false,
    storyRead: "conversation",
    ...(id === "list_agents" ? {} : { titleField: "agent" }),
    parameters:
      id === "list_agents"
        ? Type.Object({})
        : Type.Object({ agent: Type.String({ description: "Exact handle from list_agents." }) }),
    execute: (ctx, args) => control(cancel, detached, joined, id, ctx, args.agent)
  }))
