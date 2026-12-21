// pi-agent's parallel mode prepares *all* calls before executing any of them and only
// appends results at the end. Keep its sequential lifecycle (including mixed batches,
// terminal checks and flushes). After the first call's preflight has saved the whole
// assistant message, run a small contiguous group of independent reads. Return each
// result to pi only at its own position, spending shared budgets at that point.
import type { AgentMessage, AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core"
import { validateToolArguments } from "@earendil-works/pi-ai"
import { dispatchRefusal } from "./dispatcher.ts"

const WIDTH = 4
type Result = AgentToolResult<unknown>
type Prepared = Result | (() => Promise<Result>)
export interface SessionTool extends Omit<AgentTool, "execute"> {
  readonly independent: boolean
  readonly execute: (id: string, args: unknown, signal?: AbortSignal) => Promise<Prepared>
}

export const orderedTools = (
  tools: ReadonlyArray<SessionTool>,
  messages: () => ReadonlyArray<AgentMessage>,
  hasReceipt: (id: string) => boolean
): Array<AgentTool> => {
  const ready = new Map<string, PromiseSettledResult<Prepared>>()
  let previous: AgentMessage | undefined
  const publish = (result: Prepared) => (typeof result === "function" ? result() : result)

  return tools.map((tool): AgentTool => ({
    ...tool,
    execute: async (id, args, signal) => {
      if (!tool.independent) return publish(await tool.execute(id, args, signal))
      const transcript = messages()
      const turn = transcript.findLast((m) => m.role === "assistant")
      if (turn !== previous) {
        ready.clear()
        previous = turn
      }
      const buffered = ready.get(id)
      if (buffered) {
        ready.delete(id)
        if (buffered.status === "rejected") throw buffered.reason
        return publish(buffered.value)
      }

      const calls = turn?.content.filter((p) => p.type === "toolCall") ?? []
      const start = calls.findIndex((call) => call.id === id && call.name === tool.name)
      // Ambiguous provider IDs cannot identify a buffered result.
      if (start < 0 || new Set(calls.map((call) => call.id)).size !== calls.length)
        return publish(await tool.execute(id, args, signal))
      const answered = new Set(
        transcript
          .slice(transcript.lastIndexOf(turn!) + 1)
          .flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : []))
      )
      const group = [{ tool, id, args }]
      for (const call of calls.slice(start + 1, start + WIDTH)) {
        const next = tools.find((t) => t.name === call.name)
        if (!next?.independent || dispatchRefusal(call) || answered.has(call.id) || hasReceipt(call.id)) break
        // pi normally performs this validation immediately before the executor.
        // Leave malformed calls to pi, preserving its error text and ordering.
        try {
          group.push({ tool: next, id: call.id, args: validateToolArguments(next, call) })
        } catch {
          break
        }
      }
      const results = await Promise.allSettled(group.map((item) => item.tool.execute(item.id, item.args, signal)))
      for (let i = 1; i < group.length; i++) ready.set(group[i]!.id, results[i]!)
      const first = results[0]!
      if (first.status === "rejected") throw first.reason
      return publish(first.value)
    }
  }))
}
