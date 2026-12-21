// Parent-only controls. Only the parent's live call map can authorize cancellation or a join.
// Historical rows are useful for discovery but never identify a running fiber to interrupt.
import { Type } from "@earendil-works/pi-ai"
import { SUBAGENT_CONTROLS } from "@dreamspan/shared/subagents.ts"
import type { SubagentRow } from "@dreamspan/shared/agent.ts"
import { Effect } from "effect"
import type { RolloutTool, ToolContext, ToolOutput } from "./tools.ts"

type Control = (typeof SUBAGENT_CONTROLS)[number]

const fail = (text: string): ToolOutput => ({ isError: true, text })

// Use the same selected-path history as message_agent, even after summarization.
const retainedRows = (ctx: ToolContext) =>
  ctx.reader.ListSelectedSubagents({ userId: ctx.userId, rolloutId: ctx.rolloutId })

const summary = (row: SubagentRow) => ({
  agent: row.handle,
  name: row.name,
  type: row.type,
  task: row.task.slice(0, 240),
  status: row.status,
  steps: row.count,
  progress: row.progress,
  cost: row.cost,
  elapsedMs: row.ms
})

type Cancel = (ctx: ToolContext, callId: string, row: SubagentRow) => Effect.Effect<boolean>
const control = (cancel: Cancel, id: Control, ctx: ToolContext, agent?: string): Effect.Effect<ToolOutput> =>
  Effect.gen(function* () {
    const host = ctx.subagentHost
    if (!host) return fail("Only the parent can manage subagents.")
    const handle = typeof agent === "string" ? agent.trim() : ""
    if (id !== "list_agents" && !handle) return fail("Give the exact handle from list_agents.")
    const current = new Map<string, { callId: string; row: SubagentRow }>()
    for (const [callId, row] of host.children) current.set(row.handle, { callId, row })
    const child = current.get(handle)
    if (id === "list_agents" || !child) {
      const retained = yield* retainedRows(ctx).pipe(Effect.orElseSucceed(() => null))
      if (retained === null) return fail("Could not read the subagents. Try again.")
      const rows = new Map<string, SubagentRow>()
      const ambiguous = new Set<string>()
      for (const row of retained) {
        if (rows.has(row.handle)) ambiguous.add(row.handle)
        rows.set(row.handle, row)
      }
      for (const key of ambiguous) rows.delete(key)
      if (ambiguous.has(handle)) return fail("Ambiguous subagent handle.")
      for (const [key, live] of current) rows.set(key, live.row)
      if (id === "list_agents") return { text: JSON.stringify([...rows.values()].map(summary)) }
      const row = rows.get(handle)
      return row ? { text: JSON.stringify(summary(row)) } : fail("Unknown subagent. Use list_agents for handles.")
    }
    const { callId, row } = child
    if (id !== "agent_status" && host.join) {
      if (id === "cancel_agent" && !(yield* cancel(ctx, callId, row)))
        return fail("The subagent could not be stopped. Check its status.")
      // A carried child waits for the dangling pass before it can run. Never wait back.
      if (!host.replaying) yield* host.join(callId)
    }
    return { text: JSON.stringify(summary(host.children.get(callId) ?? row)) }
  })

const descriptions = {
  list_agents: ["Listed subagents", "List subagents and their handles, tasks, status and latest progress."],
  agent_status: ["Checked a subagent", "Check one subagent's status and latest progress without waiting."],
  wait_agent: [
    "Waited for a subagent",
    "Wait for one background subagent to finish. Its report arrives automatically."
  ],
  cancel_agent: [
    "Cancelled a subagent",
    "Stop just this background subagent. Changes already made remain. Its partial report arrives automatically."
  ]
}

export const makeControlTools = (cancel: Cancel): ReadonlyArray<RolloutTool<{ agent?: string }>> =>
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
    execute: (ctx, args) => control(cancel, id, ctx, args.agent)
  }))
