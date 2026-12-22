// pi-agent's parallel mode prepares *all* calls before executing any of them and only
// appends results at the end. Keep its sequential lifecycle (including mixed batches,
// terminal checks and flushes). After the first call's preflight has saved the whole
// assistant message, run a small contiguous group of independent reads. Return each
// result to pi only at its own position, spending shared budgets at that point.
import type { AgentMessage, AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core"
import { validateToolArguments } from "@earendil-works/pi-ai"
import { dispatchRefusal } from "./dispatcher.ts"

const WIDTH = 4

/**
 * The same rule for calls that arrive one by one (a nested caller's): each takes its turn as it is
 * made. A read starts after the last call that isn't one and the read `WIDTH` before it, any other
 * call after every call before it. A call that gave up waiting still holds back those behind it
 * until the ones ahead have ended.
 */
export const issueOrder = () => {
  let barrier: Promise<unknown> = Promise.resolve()
  let reads: Array<Promise<unknown>> = []
  return (independent: boolean) => {
    const ready = Promise.all(independent ? [barrier, reads.at(-WIDTH)] : [barrier, ...reads])
    const { promise, resolve: end } = Promise.withResolvers<void>()
    const done = Promise.all([ready, promise])
    if (independent) reads.push(done)
    else {
      barrier = done
      reads = []
    }
    return { ready, end }
  }
}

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
) => {
  const ready = new Map<string, Promise<Prepared>>()
  const pending = new Set<Promise<Prepared>>()
  const drain = () => Promise.allSettled([...pending])
  let previous: AgentMessage | undefined
  const publish = (result: Prepared) => (typeof result === "function" ? result() : result)

  const scheduled = tools.map((tool): AgentTool => ({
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
        return publish(await buffered)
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
      // Observe rejections immediately, but only wait for the next result due.
      // An approval later in the group cannot hold back a finished prefix.
      const results = group.map((item) => {
        const result = item.tool.execute(item.id, item.args, signal)
        pending.add(result)
        const settled = () => pending.delete(result)
        void result.then(settled, settled)
        return result
      })
      for (let i = 1; i < group.length; i++) ready.set(group[i]!.id, results[i]!)
      return publish(await results[0]!)
    }
  }))
  return { tools: scheduled, drain }
}
