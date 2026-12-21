import { assert, it } from "@effect/vitest"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Type } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import { orderedTools, type SessionTool } from "../src/agent/parallelReads.ts"
import type { ToolContext } from "../src/agent/tools.ts"
import { historyContextV1 } from "../src/agent/tools/history.ts"

it("publishes the ready prefix before a slow sibling, then drains it on Stop", async () => {
  const calls = ["a", "b"].map((id) => ({ type: "toolCall", id, name: "read", arguments: {} }))
  const turn = { role: "assistant", content: calls } as AgentMessage
  const stop = new AbortController()
  let started = false,
    ended = false
  const read: SessionTool = {
    name: "read",
    label: "Read",
    parameters: Type.Object({}),
    description: "Read",
    independent: true,
    execute: async (id, _, signal) => {
      if (id === "b") {
        started = true
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }))
        ended = true
      }
      return { content: [], details: id }
    }
  }
  const { tools, drain } = orderedTools(
    [read],
    () => [turn],
    () => false
  )
  const first = await tools[0]!.execute("a", {}, stop.signal)
  assert.equal(first.details, "a")
  assert.isTrue(started)
  assert.isFalse(ended)
  stop.abort()
  await drain()
  assert.isTrue(ended)
})

it.effect("overlapping history reads share the successful load after a failed first attempt", () =>
  Effect.gen(function* () {
    let count = 0
    const context = {
      viewers: null,
      leafSlotId: "leaf",
      cache: new Map(),
      reader: {
        ReadPath: () =>
          Effect.gen(function* () {
            count++
            yield* Effect.yieldNow
            if (count === 1) return yield* Effect.fail("transient")
            return { entries: [], older: null }
          }),
        StateEventsAt: () => Effect.succeed([])
      }
    } as unknown as ToolContext
    const read = () => historyContextV1({ ...context }).messages
    assert.strictEqual((yield* Effect.result(read()))._tag, "Failure")
    const results = yield* Effect.all([read(), read(), read(), read()], { concurrency: "unbounded" })
    assert.deepStrictEqual(results, [[], [], [], []])
    assert.equal(count, 2)
  })
)
