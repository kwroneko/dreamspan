// `run_js` inside real agent loops (spec/JAVASCRIPT.md §§4–7): the user is asked about the real
// action, Stop settles it, and Resume goes on from what was recorded. Until a chat offers it, a
// test does so here. The provider is scripted and local, the data synthetic.
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { javaScriptCatalog, RUN_JS } from "../src/agent/javascript/catalog.ts"
import { type JavaScriptHost, javaScriptTool } from "../src/agent/javascript/runTool.ts"
import { frozenTool } from "../src/agent/tools.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { ExecutionRegistry, toolForKind } from "../src/execution.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished } from "./support/generation.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import {
  type Api,
  cutAfterCall,
  parents,
  resume,
  scripted,
  stepsEvents,
  task,
  toolResults,
  toolsDone,
  workshop
} from "./support/subagentFlow.ts"

const TOOLS = ["list_library", "edit_card"]

/** Offers `run_js` in workshops, with `TOOLS` to call. */
const offer = (host: Partial<JavaScriptHost> = {}) =>
  Effect.gen(function* () {
    const registry = yield* ExecutionRegistry
    const resolve = (name: string) => toolForKind(registry, "workshop", name)
    const tools = TOOLS.map((name) => frozenTool(resolve(name)!))
    yield* registry.rolloutTools.register(
      javaScriptTool({
        config: { memoryMb: 256, totalMemoryMb: 4096, activeSeconds: 15 },
        catalog: javaScriptCatalog({ tools }),
        reader: yield* Reader,
        writer: yield* Writer,
        scope: null,
        resolve,
        ...host
      })
    )
    const planner = registry.orchestrationModes.get("workshop")!
    yield* registry.orchestrationModes.register({
      ...planner,
      plan: (input) => {
        const plan = planner.plan(input)
        return { ...plan, tools: [...plan.tools, RUN_JS] }
      }
    })
  })

const code = `
  const { text } = await tools.list_library({ kind: "card" })
  const edit = (text) => tools.edit_card({ card: "Assistant", changes: [{ field: "description", text }] })
  await edit("First edit.")
  try { await edit("Second edit.") } catch {}
  return text.includes("Assistant") ? "Both done." : "No card."`
const provider = () =>
  scripted({
    parent: (messages) =>
      toolsDone(messages) === 0 ? { call: { name: RUN_JS, args: { code }, id: "outer" } } : "Done.",
    child: () => ""
  }).handler

const promptOn = (events: ReadonlyArray<ChatEvent>, versionId: string): ApprovalPrompt | undefined => {
  const step = stepsEvents(events)
    .findLast((e) => e.versionId === versionId)
    ?.steps.find((s) => s.kind === "tool" && s.id === "outer")
  return step?.kind === "tool" && step.status === "waiting" ? step.approval : undefined
}
const answer = (api: Api, prompt: ApprovalPrompt, reply: "allow" | "deny") =>
  api.AnswerToolApproval({
    rolloutId: prompt.rolloutId,
    toolCallId: prompt.toolCallId,
    digest: prompt.digest,
    answer: reply
  })
const calls = (dataDir: string) =>
  Effect.map(
    fixtureSql(
      dataDir,
      [
        { sql: "SELECT status, result_hash FROM script_runs" },
        { sql: "SELECT call_id, tool, status FROM script_calls ORDER BY ordinal" }
      ],
      { readOnly: true }
    ),
    ([runs, rows]) => ({
      runs: runs!.map((r) => r["status"]),
      calls: rows!.map((r) => [r["tool"], r["status"]]),
      ids: rows!.map((r) => String(r["call_id"]))
    })
  )

/** A workshop that asks before each edit, with the script waiting at its first one. */
const waiting = Effect.gen(function* () {
  yield* offer()
  const flow = yield* workshop(provider())
  const { api, chat, events } = flow
  yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode: "ask" })
  const card = (yield* api.ListLibrary({ kind: "card" })).find((r) => r.label === "Assistant")!
  const versionId = yield* task(api, chat, "run it")
  yield* eventually(() => promptOn(events, versionId) !== undefined)
  return {
    ...flow,
    versionId,
    first: promptOn(events, versionId)!,
    description: Effect.map(api.OpenEditor({ refId: card.id }), ({ doc }) => doc["description"])
  }
})

describe("run_js in a workshop", () => {
  it.live("asks about each action, and a refusal ends the script and not the reply", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { api, events, mock, versionId, first, description } = yield* waiting
      assert.include(JSON.stringify(first), "First edit.")
      assert.deepStrictEqual((yield* calls(config.dataDir)).calls, [
        ["list_library", "completed"],
        ["edit_card", "issued"]
      ])
      yield* answer(api, first, "allow")
      yield* eventually(() => ![undefined, first.toolCallId].includes(promptOn(events, versionId)?.toolCallId))
      yield* answer(api, promptOn(events, versionId)!, "deny")
      yield* eventually(() => finished(events, versionId) !== undefined)
      assert.strictEqual(finished(events, versionId)!.status, "complete")
      assert.strictEqual(yield* description, "First edit.")
      const { runs, calls: made, ids } = yield* calls(config.dataDir)
      assert.deepStrictEqual(runs, ["failed"])
      assert.deepStrictEqual(made, [
        ["list_library", "completed"],
        ["edit_card", "completed"],
        ["edit_card", "refused"]
      ])
      // One call and one result reached the model, which hears what was done and what wasn't.
      const [result, ...more] = toolResults(parents(mock.requests()).at(-1)!.messages)
      assert.isEmpty(more)
      assert.include(result!, `Done, and still in effect: edit_card (${ids[1]}).`)
      assert.include(result!, `Not done: edit_card (${ids[2]}).`)
      assert.notInclude(result!, "Both done.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("Stop while it asks settles the script, and Resume tells the model without running it again", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { api, chat, events, mock, versionId, first, description } = yield* waiting
      const before = yield* description
      yield* api.StopGeneration({ versionId })
      yield* eventually(() => finished(events, versionId) !== undefined)
      assert.strictEqual(finished(events, versionId)!.status, "stopped")
      const stopped = yield* calls(config.dataDir)
      assert.deepStrictEqual(stopped.runs, ["stopped"])
      assert.deepStrictEqual(stopped.calls, [
        ["list_library", "completed"],
        ["edit_card", "cancelled"]
      ])
      assert.strictEqual(stopped.ids[1], first.toolCallId)

      yield* cutAfterCall(config.dataDir, versionId, "outer")
      const resumed = yield* resume(api, chat, versionId)
      yield* eventually(() => finished(events, resumed) !== undefined)
      assert.strictEqual(finished(events, resumed)!.status, "complete")
      const [result, ...more] = toolResults(parents(mock.requests()).at(-1)!.messages)
      assert.isEmpty(more)
      assert.include(result!, "Not done: 1")
      assert.strictEqual(yield* description, before)
      assert.isFalse(stepsEvents(events).some((e) => e.versionId === resumed && promptOn([e], resumed) !== undefined))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("one stopped before it made any call starts once more in the resumed reply", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const restarts: Array<boolean> = []
      yield* offer({
        prepare: ({ restarted }) =>
          Effect.suspend(() => {
            restarts.push(restarted)
            return restarted ? Effect.succeed({}) : Effect.never
          })
      })
      const { api, chat, events, mock } = yield* workshop(provider())
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode: "allow" })
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => restarts.length === 1)
      yield* api.StopGeneration({ versionId })
      yield* eventually(() => finished(events, versionId) !== undefined)
      assert.deepStrictEqual((yield* calls(config.dataDir)).calls, [])
      yield* cutAfterCall(config.dataDir, versionId, "outer")
      const resumed = yield* resume(api, chat, versionId)
      yield* eventually(() => finished(events, resumed) !== undefined)
      assert.deepStrictEqual(restarts, [false, true])
      assert.include(toolResults(parents(mock.requests()).at(-1)!.messages).at(-1)!, "Both done.")
      assert.deepStrictEqual((yield* calls(config.dataDir)).calls, [
        ["list_library", "completed"],
        ["edit_card", "completed"],
        ["edit_card", "completed"]
      ])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})
