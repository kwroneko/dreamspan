// What a run's scripts are told of scratch they don't have, though the conversation shows scripts that
// kept something (spec/JAVASCRIPT.md §8): a fork's parent's, a follow-up's earlier run's, and what a
// stop of the server lost. The real server and runtime, with a loopback provider. Synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Effect } from "effect"
import { scratchAfter } from "../src/agent/javascript/liveRun.ts"
import { serverLayer } from "./support/config.ts"
import {
  DICE,
  FINISH,
  plainAnswer,
  resumeTurn,
  server,
  setup,
  sidecarEnded,
  stage
} from "./support/javaScriptPlanner.ts"
import { chosen, config, outcome, run } from "./support/javascriptSession.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { type Body, type Message, scripted, task, toolResults, toolsDone, workshop } from "./support/subagentFlow.ts"
import { tempDir } from "./support/tempDir.ts"

describe("scratch from before a run", () => {
  it("says why scratch starts empty after scripts it can see", () => {
    const script = { role: "assistant", content: [{ type: "toolCall", id: "a", name: "run_js", arguments: {} }] }
    const plain = { role: "assistant", content: [{ type: "text", text: "Hello." }] }
    const after = (messages: ReadonlyArray<object>, own: number, receiptStart: number, restarted = false) =>
      scratchAfter(messages as unknown as ReadonlyArray<AgentMessage>, { own, receiptStart, restarted })
    assert.isUndefined(after([plain, plain], 0, 0, true))
    assert.strictEqual(after([script, plain, script], 1, 1), "resumed")
    assert.strictEqual(after([script, plain, script], 1, 1, true), "restarted")
    assert.strictEqual(after([script, script, plain], 1, 2), "ended")
    // A follow-up to a run the server stopped under: that run's scripts are before its own start.
    assert.strictEqual(after([script, script, plain], 1, 2, true), "restarted")
    assert.strictEqual(after([script, plain, plain], 1, 1), "forked")
    // What a fork was given is its parent's, whatever happened to the fork.
    assert.strictEqual(after([script, plain, plain], 1, 2, true), "forked")
  })

  for (const fork of [false, true])
    it.live(`tells a ${fork ? "fork" : "subagent"} and its follow-up that scratch from before isn't there`, () => {
      const settings = config()
      return Effect.gen(function* () {
        const code = `
          const had = scratch.get("rows")
          scratch.set("rows", [1])
          return "had " + JSON.stringify(had ?? null)`
        const spawn = {
          type: "research",
          task: "List the cards.",
          name: "cards",
          ...(fork ? { context: "fork" } : {})
        }
        const asked = ({ messages }: Body) =>
          messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("List the cards."))
        const followUp = (m: Message) => m.role === "user" && JSON.stringify(m.content).includes("And now?")
        // A fork is told its usage after each result, so its last message needn't be the result.
        const looked = (messages: Body["messages"]) =>
          JSON.stringify(messages.filter((m) => m.role === "tool")).includes(
            messages.some(followUp) ? "child-again" : "child-look"
          )
        const flow = scripted({
          parent: (messages) =>
            JSON.stringify(messages[0]).includes("follow up")
              ? toolsDone(messages) > 0
                ? "Done."
                : { call: { name: "message_agent", args: { agent: "cards", message: "And now?" }, id: "message" } }
              : ([run(code, "parent"), { call: { name: "agent", args: spawn, id: "spawn" } }][toolsDone(messages)] ??
                "Done."),
          child: (messages) =>
            looked(messages) ? "Looked." : run(code, messages.some(followUp) ? "child-again" : "child-look"),
          isChild: asked
        })
        const { api, chat, events, mock } = yield* workshop(flow.handler)
        yield* chosen(api, "mixed")
        /** What the subagent's last script was told, and the conversation it was sent with. */
        const ask = (content: string) =>
          Effect.gen(function* () {
            const version = yield* outcome(events, yield* task(api, chat, content))
            assert.strictEqual(version.status, "complete")
            const { messages } = mock
              .requests()
              .map((r) => r.body as unknown as Body)
              .findLast((body) => body.messages && asked(body) && looked(body.messages))!
            return { messages, result: toolResults(messages).at(-1)! }
          })
        const first = yield* ask("look")
        assert.include(first.result, "had null")
        if (fork) assert.include(first.result, "scratch starts empty")
        assert.notInclude(first.result, "scratch was cleared")
        const second = yield* ask("follow up")
        assert.include(second.result, "had null")
        assert.include(second.result, "scratch was cleared because the run ended")
        assert.deepStrictEqual(second.messages.slice(0, first.messages.length), first.messages)
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    })

  it.live("tells a background stage's scripts that the server restarted under it", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, control, requests, story } = yield* setup
      let restarted = false
      control.answer = (body) => {
        const messages = JSON.stringify(body.messages)
        if (!messages.includes("STAGE_ledger")) return plainAnswer(body)
        if (!messages.includes("keep-rows")) return run(`scratch.set("rows", [1])`, "keep-rows")
        if (!restarted) return { fail: true }
        return messages.includes("look-again")
          ? FINISH
          : run(`return "kept " + JSON.stringify(scratch.get("rows") ?? null)`, "look-again")
      }
      const { version, events } = yield* story([
        stage({ id: "reply" }),
        stage({ id: "ledger", after: ["reply"], blocking: false, ...DICE })
      ])
      yield* sidecarEnded(events, version.id, "ledger")
      // As the next start of the server marks what was running. The reply itself had finished.
      yield* fixtureSql(dataDir, [{ sql: "UPDATE rollouts SET status = 'interrupted' WHERE role = 'sidecar'" }])
      restarted = true
      const resumed = yield* resumeTurn(api, version)
      yield* sidecarEnded(events, resumed.id, "ledger")
      const last = JSON.stringify(requests().at(-1)!.body!["messages"])
      assert.include(last, "kept null")
      assert.include(last, "scratch was cleared because the server restarted")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})
