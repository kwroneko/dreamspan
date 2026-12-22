// What a run with JavaScript owns beside its loop (spec/JAVASCRIPT.md §§5, 6, 8): the `fn` its table
// allows, the scratch its scripts share and when it goes, the secrets kept out of its record, and
// what a subagent's scripts may call. The real server, runtime and journal; the provider and the
// MCP server are local. Synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { RunJavaScript } from "../src/agent/javaScript.ts"
import { missingTool } from "../src/agent/dispatcher.ts"
import { toolDataParts } from "../src/agent/toolData.ts"
import { Reader } from "../src/db/Database.ts"
import { serverLayer } from "./support/config.ts"
import { fakeTool, startFakeMcpServer } from "./support/fakeMcpServer.ts"
import { eventually } from "./support/generation.ts"
import {
  MODES,
  config,
  names,
  run,
  turns,
  outcome,
  chosen,
  description,
  edit,
  changeRuns,
  TOTAL
} from "./support/javascriptSession.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import {
  type Body,
  childRollouts,
  children,
  gate,
  parents,
  resume,
  scripted,
  task,
  toolResults,
  toolsDone,
  workshop
} from "./support/subagentFlow.ts"

describe("a run's scripts", () => {
  it.live("has fn only as its table was frozen, and saved functions only where its host binds them", () => {
    const settings = config()
    return Effect.gen(function* () {
      let functions: Required<RunJavaScript>["functions"] = []
      let binds = false
      yield* changeRuns((agent) => ({
        javaScript: { ...agent.javaScript!, functions },
        ...(binds
          ? { scriptHost: { prepare: () => Effect.succeed({ bootstrap: "globalThis.fn = { total: () => 42 }" }) } }
          : {})
      }))
      const code = `return typeof fn + " " + (typeof fn === "object" ? Object.keys(fn).join() : "")`
      const { api, chat, events, mock } = yield* workshop(turns(run(code)))
      yield* chosen(api, "only")
      const ask = Effect.gen(function* () {
        const version = yield* outcome(events, yield* task(api, chat, "run it"))
        const last = parents(mock.requests()).at(-1)
        return { version, result: toolDataParts(toolResults(last?.messages ?? []).at(-1) ?? "").text }
      })
      assert.match((yield* ask).result, /^object\s*$/)
      functions = null
      assert.match((yield* ask).result, /^undefined\s*$/)

      functions = [TOTAL]
      const sent = parents(mock.requests()).length
      const { version } = yield* ask
      assert.strictEqual(version.status, "failed")
      assert.include(JSON.stringify(version.error), "saved JavaScript functions")
      assert.lengthOf(parents(mock.requests()), sent)
      binds = true
      assert.include((yield* ask).result, "object total")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("keeps scratch between a run's scripts, and says that a Resume cleared it", () => {
    const settings = config()
    return Effect.gen(function* () {
      const held = gate()
      const look = `return "kept: " + JSON.stringify(scratch.get("rows"))`
      const { api, chat, events, mock } = yield* workshop(
        turns(run(`scratch.set("rows", [1, 2])`, "keep"), run(look, "look"), () =>
          held.promise.then(() => run(look, "again"))
        )
      )
      yield* chosen(api, "mixed")
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => parents(mock.requests()).length === 3)
      assert.include(toolResults(parents(mock.requests())[2]!.messages)[1]!, "kept: [1,2]")
      yield* api.StopGeneration({ versionId })
      yield* outcome(events, versionId)
      held.open()
      const resumed = yield* resume(api, chat, versionId)
      assert.strictEqual((yield* outcome(events, resumed)).status, "complete")
      const again = toolResults(parents(mock.requests()).at(-1)!.messages).at(-1)!
      assert.include(again, "kept: undefined")
      assert.include(again, "scratch was cleared because the run was resumed")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  for (const how of ["a permission is turned off", "its host says one is gone"])
    it.live(`clears scratch once ${how}`, () => {
      const settings = config()
      return Effect.gen(function* () {
        const held = gate()
        const hosted = how.startsWith("its host")
        let gone = false
        if (hosted)
          yield* changeRuns(() => ({
            scriptHost: { gate: () => Effect.sync(() => (gone ? { revoked: true as const } : undefined)) }
          }))
        const look = `return "kept: " + JSON.stringify(scratch.get("rows"))`
        const { api, chat, events, mock } = yield* workshop(
          turns(
            run(`scratch.set("rows", [1, 2])`, "keep"),
            () => held.promise.then(() => run(look, "look")),
            () => {
              gone = false
              return Promise.resolve(run(look, "after"))
            }
          )
        )
        yield* chosen(api, "mixed")
        const versionId = yield* task(api, chat, "run it")
        yield* eventually(() => parents(mock.requests()).length === 2)
        if (hosted) gone = true
        else yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode: "off" })
        held.open()
        assert.strictEqual((yield* outcome(events, versionId)).status, "complete")
        const results = toolResults(parents(mock.requests()).at(-1)!.messages).slice(1)
        if (!hosted) assert.include(results[0]!, "kept: undefined")
        assert.include(results[1]!, "kept: undefined")
        assert.include(results.join(), "scratch was cleared because what this agent may use was reduced")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    })

  it.live("keeps the secrets of the servers its scripts call out of its record", () => {
    const settings = config()
    return Effect.gen(function* () {
      const halves = ["synthetic-key-7f3a", "9c1e5b2d8864"] as const
      const key = halves.join("")
      const server = yield* Effect.acquireRelease(
        Effect.promise(() => startFakeMcpServer({ tools: [fakeTool("send")] })),
        (s) => Effect.promise(() => s.close())
      )
      const received: Array<unknown> = []
      server.state.call = (_name, args) => {
        received.push(args)
        return Promise.resolve({ content: [{ type: "text", text: "Sent." }] })
      }
      const { api, chat, events } = yield* workshop(
        turns(
          run(`
            const key = ${JSON.stringify(halves[0])} + ${JSON.stringify(halves[1])}
            console.log("logged", key)
            return (await tools.mcp_slow_send({ text: key })).text`)
        )
      )
      const { connection } = yield* api.CreateMcpConnection({
        settings: { name: "Slow", about: "", transport: "streamable-http", url: server.streamableUrl, timeoutS: 30 },
        apiKey: key
      })
      yield* api.SetMcpUse({ connectionId: connection.id, workshops: true })
      yield* chosen(api, "mixed")
      const versionId = yield* task(api, chat, "run it")
      assert.strictEqual((yield* outcome(events, versionId)).status, "complete")
      assert.deepStrictEqual(received, [{ text: key }])
      const reader = yield* Reader
      const userId = (yield* api.Whoami()).id
      const { rolloutId } = yield* reader.RolloutMaterial({ userId, versionId })
      const [script] = yield* reader.RolloutScripts({ userId, rolloutId, detail: true, steps: true })
      const kept = JSON.stringify([script!.calls, script!.details])
      assert.strictEqual(script!.calls[0]!.status, "completed")
      assert.include(JSON.stringify(script!.calls), "[redacted]")
      assert.include(JSON.stringify(script!.details), "logged [redacted]")
      assert.notInclude(kept, key)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  for (const restarted of [false, true])
    it.live(`carries a subagent on after ${restarted ? "a restart" : "Stop"} as frozen, less a tool it lost`, () => {
      const settings = config()
      return Effect.gen(function* () {
        const look = `
          let chats
          try { chats = (await tools.list_chats({})).text } catch (error) { chats = "refused: " + error.message }
          const found = (await tools.list_library({ kind: "card" })).text.includes("Assistant")
          return chats + "; found " + found + "; kept " + JSON.stringify(scratch.get("rows"))`
        const flow = scripted({
          parent: (messages) =>
            toolsDone(messages) > 0
              ? "Done."
              : { call: { name: "agent", args: { type: "research", task: "Look." }, id: "spawn" } },
          child: (messages) =>
            [
              run(`scratch.set("rows", [1, 2])`, "keep"),
              run(look, "look"),
              { call: { name: "list_chats", args: {}, id: "direct" } }
            ][toolsDone(messages)] ?? "Looked."
        })
        flow.holdChild(1)
        const { api, chat, events, mock } = yield* workshop(flow.handler)
        yield* chosen(api, "mixed")
        const versionId = yield* task(api, chat, "look")
        yield* eventually(() => flow.isHeld())
        yield* api.StopGeneration({ versionId })
        yield* outcome(events, versionId)
        flow.holdChild(null)
        const [child] = yield* childRollouts(settings.dataDir)
        // As the next start of the server marks what was running.
        if (restarted)
          yield* fixtureSql(settings.dataDir, [
            { sql: "UPDATE rollouts SET status = 'interrupted' WHERE id = ?", params: [String(child!["id"])] }
          ])
        const before = children(mock.requests()).at(-1)!
        assert.include(names(before), "list_chats")
        yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "chats.read", mode: "off" })

        const resumed = yield* resume(api, chat, versionId)
        assert.strictEqual((yield* outcome(events, resumed)).status, "complete")
        const after = children(mock.requests()).at(-1)!
        const [, script, direct] = toolResults(after.messages)
        assert.include(script!, `refused: ${missingTool("list_chats")}`)
        assert.include(script!, "found true; kept undefined")
        assert.include(
          script!,
          `scratch was cleared because ${restarted ? "the server restarted" : "the run was resumed"}`
        )
        assert.include(direct!, missingTool("list_chats"))
        // What it was sent before goes again as it was: its tools and its conversation.
        assert.deepStrictEqual(after.tools, before.tools)
        assert.deepStrictEqual(after.messages.slice(0, before.messages.length), before.messages)
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    })

  for (const mode of MODES)
    for (const fork of [false, true])
      it.live(`gives a ${fork ? "fork" : "subagent"} in ${mode} scripts with its own tools only`, () => {
        const settings = config()
        return Effect.gen(function* () {
          const spawn = {
            type: "research",
            task: "List the cards.",
            name: "cards",
            ...(fork ? { context: "fork" } : {})
          }
          const script = `
            const found = await tools.list_library({ kind: "card" })
            let edited = "edited"
            try { await tools.edit_card(${JSON.stringify(edit("Never made."))}) } catch { edited = "not edited" }
            return (found.text.includes("Assistant") ? "Found, " : "None, ") + edited`
          const ran = (messages: Body["messages"]) =>
            messages.some((m) => m.role === "tool" && JSON.stringify(m).includes("child-run"))
          const flow = scripted({
            // Only spawns in a script: the agent tool isn't one of its native controls.
            parent: (messages) =>
              toolsDone(messages) > 0
                ? "Done."
                : mode === "only"
                  ? run(`return (await tools.agent(${JSON.stringify(spawn)})).text`, "spawn")
                  : { call: { name: "agent", args: spawn, id: "spawn" } },
            child: (messages) => (ran(messages) ? "Two cards." : run(script, "child-run")),
            // A fork's requests are its parent's and then its own task.
            isChild: ({ messages }) =>
              messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("List the cards."))
          })
          const { api, chat, events, mock } = yield* workshop(flow.handler)
          yield* chosen(api, mode)
          const before = yield* description(api)
          const versionId = yield* task(api, chat, "look")
          assert.strictEqual((yield* outcome(events, versionId)).status, "complete")
          const last = mock
            .requests()
            .map((r) => r.body as unknown as Body)
            .findLast((body) => ran(body.messages ?? []))!
          assert.include(toolResults(last.messages).at(-1)!, "Found, not edited")
          assert.strictEqual(yield* description(api), before)
          assert.include(names(last), "run_js")
        }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
      })
})
