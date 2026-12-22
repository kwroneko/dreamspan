// What a run with JavaScript owns beside its loop (spec/JAVASCRIPT.md §§5, 6, 8, 9): the saved
// functions its scripts write and call, the scratch its scripts share and when it goes, the secrets kept out of its record, and
// what a subagent's scripts may call. The real server, runtime and journal; the provider and the
// MCP server are local. Synthetic data only.
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import type { VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { BranchFunctionChange, FunctionRevisionId } from "@dreamspan/shared/functions.ts"
import { assert, describe, it } from "@effect/vitest"
import { Type } from "@earendil-works/pi-ai"
import { Effect, Fiber } from "effect"
import type { RunJavaScript } from "../src/agent/javaScript.ts"
import { missingTool } from "../src/agent/dispatcher.ts"
import { toolDataParts } from "../src/agent/toolData.ts"
import type { RolloutTool } from "../src/agent/tools.ts"
import { Reader } from "../src/db/Database.ts"
import { client, serverLayer } from "./support/config.ts"
import { fakeTool, startFakeMcpServer } from "./support/fakeMcpServer.ts"
import { eventually, generateReply } from "./support/generation.ts"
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
  offerTool
} from "./support/javascriptSession.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { completionChunks, type Recorded, sse } from "./support/mockProvider.ts"
import {
  type Api,
  type Body,
  childRollouts,
  children,
  gate,
  mockProvider,
  parents,
  type Reply,
  resume,
  scripted,
  stepsEvents,
  task,
  toolCall,
  toolResults,
  toolsDone,
  workshop
} from "./support/subagentFlow.ts"

/** Saves a new function from a script. */
const saving = (name: string, body: string) =>
  `await tools.save_function(${JSON.stringify({ name, description: "Synthetic.", parameters: { type: "object" }, body, expectedRevision: null })})`
/** What the reply's last script returned, as its model was told. */
const lastResult = (requests: ReadonlyArray<Recorded>) =>
  toolDataParts(toolResults(parents(requests).at(-1)?.messages ?? []).at(-1) ?? "").text
/** The function uses that Steps shows of a reply. */
const functionUses = (api: Api, versionId: VersionId) =>
  Effect.gen(function* () {
    const reader = yield* Reader
    const userId = (yield* api.Whoami()).id
    const { rolloutId } = yield* reader.RolloutMaterial({ userId, versionId })
    const scripts = yield* reader.RolloutScripts({ userId, rolloutId, steps: true })
    return scripts.flatMap((script) => script.details?.functions ?? [])
  })
const stage = (id: string, after: ReadonlyArray<string>): WorkflowStage => ({
  id,
  name: id,
  enabled: true,
  kind: id === "reply" ? "reply" : "stage",
  after: [...after],
  blocking: true,
  modelSlot: "main",
  presetSlot: "main",
  builtinTools: ["roll_dice"],
  toolSlots: [],
  instructions: id === "reply" ? "" : `STAGE_${id}`,
  handoffs: [],
  javaScript: "only"
})

describe("a run's scripts", () => {
  it.live("has fn only where its run froze a table, with an empty one too", () => {
    const settings = config()
    return Effect.gen(function* () {
      let functions: Required<RunJavaScript>["functions"] = []
      yield* changeRuns((agent) => ({ javaScript: { ...agent.javaScript!, functions } }))
      const code = `if (typeof fn !== "object") return typeof fn
        try { fn.added = 1 } catch {}
        return Object.keys(fn).length + " " + ("added" in fn)`
      const { api, chat, events, mock } = yield* workshop(turns(run(code)))
      yield* chosen(api, "only")
      const ask = Effect.gen(function* () {
        const version = yield* outcome(events, yield* task(api, chat, "run it"))
        assert.strictEqual(version.status, "complete")
        return lastResult(mock.requests())
      })
      assert.strictEqual(yield* ask, "0 false")
      functions = null
      assert.strictEqual(yield* ask, "undefined")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  for (const mode of MODES)
    it.live(`saves a function and calls it in the next script and the next reply in ${mode}, without asking`, () => {
      const settings = config()
      return Effect.gen(function* () {
        // Its host's own reports go on beside the session's, and one that fails changes nothing.
        const called: Array<string> = []
        yield* changeRuns(() => ({
          scriptHost: {
            onCall: ({ tool }) => Effect.sync(() => void called.push(tool)),
            onEnd: () => Effect.die(new Error("Synthetic fault"))
          }
        }))
        const source = "synthetic-source-7c1"
        const flow = scripted({
          // The provider gives the same call ids in both replies.
          parent: (messages) => {
            const again = JSON.stringify(messages).includes("once more")
            const done = toolsDone(messages)
            if (again) return done === 0 ? run(`return await fn.double({ n: 4 })`, "one") : "Done."
            return done === 0
              ? run(`${saving("double", `/* ${source} */ return args.n * 2`)}; return typeof fn.double`, "one")
              : done === 1
                ? run(`return [await fn.double({ n: 2 }), await fn.double({ n: 3 }), catalog.help("double")]`, "two")
                : "Done."
          },
          child: () => ""
        })
        const { api, chat, events, mock } = yield* workshop(flow.handler)
        yield* chosen(api, mode)
        const first = yield* task(api, chat, "run it")
        assert.strictEqual((yield* outcome(events, first)).status, "complete")
        const [saved, used] = toolResults(parents(mock.requests()).at(-1)!.messages)
        assert.include(saved!, "undefined", "a script keeps the table it started with")
        assert.match(toolDataParts(used!).text, /^\[4,6,/)
        assert.include(used!, "fn.double(")
        const second = yield* task(api, chat, "once more")
        assert.strictEqual((yield* outcome(events, second)).status, "complete")
        assert.strictEqual(lastResult(mock.requests()), "8")
        assert.deepStrictEqual(called, ["save_function"])

        const sent = parents(mock.requests())
        for (const body of sent) {
          assert.deepStrictEqual(names(body), names(sent[0]!))
          assert.notInclude(names(body), "save_function")
          // The source is where the model wrote it, and nowhere else.
          assert.notInclude(
            JSON.stringify({ ...body, messages: body.messages.filter((m) => m.role !== "assistant") }),
            source
          )
        }
        assert.isTrue(
          stepsEvents(events).every((e) => e.steps.every((s) => s.kind !== "tool" || s.status !== "waiting")),
          "nothing was asked of the user"
        )
        // Steps has the exact revision of each use.
        const uses = yield* Effect.forEach([first, second], (versionId) => functionUses(api, versionId))
        const [revision] = uses[0]!.map((use) => use.revisionId)
        assert.deepStrictEqual(
          uses.map((of) => of.map(({ name, revisionId, status }) => [name, revisionId === revision, status])),
          [
            [
              ["double", true, "completed"],
              ["double", true, "completed"]
            ],
            [["double", true, "completed"]]
          ]
        )
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    })

  it.live("keeps the revisions a run froze, and stops what was removed or detached meanwhile", () => {
    const settings = config()
    return Effect.gen(function* () {
      const held = gate()
      const why = `(e) => e.code`
      const { api, chat, events, mock } = yield* workshop(
        turns(
          run(`return [await fn.rate({}), await fn.gone({}), await fn.pinned({})]`, "before"),
          () =>
            held.promise.then(() =>
              run(
                `return [await fn.rate({}), await fn.gone({}).catch(${why}), await fn.pinned({}).catch(${why}), typeof fn.late]`,
                "after"
              )
            ),
          run(
            `const { data } = await tools.read_function({ name: "rate" })
             await tools.remove_function({ name: "rate", expectedRevision: data.revision })
             return await fn.rate({}).catch(${why})`,
            "remove"
          ),
          run(`return [typeof fn.rate, typeof fn.late]`, "last")
        )
      )
      const change = (one: BranchFunctionChange) =>
        api.ChangeBranchFunction({ chatId: chat.id, forkId: chat.currentForkId, change: one })
      const save = (name: string, body: string, expectedRevision: FunctionRevisionId | null = null) =>
        change({
          _tag: "Save",
          definition: { name, description: "", parameters: { type: "object" }, body },
          expectedRevision
        })
      const rate = yield* save("rate", "return 1")
      const gone = yield* save("gone", "return 2")
      const shared = yield* api.ChangeLibraryFunction({
        change: {
          _tag: "Create",
          definition: { name: "shared", description: "", parameters: { type: "object" }, body: "return 3" }
        }
      })
      const { functionId, revisionId } = shared!
      yield* change({ _tag: "Attach", alias: "pinned", functionId, revisionId, agent: null, expectedRevision: null })
      yield* chosen(api, "only")
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => parents(mock.requests()).length === 2)
      yield* save("rate", "return 10", rate.revisionId)
      yield* change({ _tag: "Remove", name: "gone", expectedRevision: gone.revisionId! })
      yield* change({ _tag: "Detach", alias: "pinned", agent: null, expectedRevision: revisionId })
      yield* save("late", "return 4")
      held.open()
      assert.strictEqual((yield* outcome(events, versionId)).status, "complete")
      assert.deepStrictEqual(
        toolResults(parents(mock.requests()).at(-1)!.messages).map((result) => toolDataParts(result).text),
        [
          "[1,2,3]",
          '[1,"function_unavailable","function_unavailable","undefined"]',
          "function_unavailable",
          '["undefined","undefined"]'
        ]
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("has what its earlier scripts saved after Stop and Resume, and saves nothing twice", () => {
    const settings = config()
    return Effect.gen(function* () {
      const held = gate()
      const { api, chat, events, mock } = yield* workshop(
        turns(
          run(saving("one", "return 1"), "one"),
          () =>
            held.promise.then(() =>
              run(`${saving("two", "return await fn.one({}) + 1")}; return await fn.one({})`, "two")
            ),
          run(`return await fn.two({})`, "three")
        )
      )
      yield* chosen(api, "mixed")
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => parents(mock.requests()).length === 2)
      yield* api.StopGeneration({ versionId })
      yield* outcome(events, versionId)
      held.open()
      const resumed = yield* resume(api, chat, versionId)
      assert.strictEqual((yield* outcome(events, resumed)).status, "complete")
      const results = toolResults(parents(mock.requests()).at(-1)!.messages).map((r) => toolDataParts(r).text)
      assert.deepStrictEqual(results.slice(1), ["1", "2"])
      const { total } = yield* api.ListBranchFunctions({
        chatId: chat.id,
        forkId: chat.currentForkId,
        status: "active"
      })
      assert.strictEqual(total, 2)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("gives each stage of a story its own table, also after a Resume with the same call ids", () => {
    const settings = config()
    return Effect.gen(function* () {
      const held = gate()
      let holding = false
      const mock = yield* mockProvider((request, res) => {
        const body = request.body as unknown as Body
        const done = toolsDone(body.messages.slice(body.messages.findLastIndex((m) => m.role === "user")))
        const scout = names(body).includes("finish_stage")
        const send = (reply: Reply) =>
          sse(res, typeof reply === "string" ? completionChunks([reply], {}) : toolCall(reply.call, {}))
        if (done === 0) return send(run(saving(scout ? "scouted" : "own", `return "${scout ? "scout" : "reply"}"`)))
        if (scout) return send({ call: { name: "finish_stage", args: {}, id: "finish" } })
        if (done > 1) return send({ call: { name: "send_message", args: { message: "Mira nods." }, id: "send" } })
        holding = true
        void held.promise.then(
          () => res.destroyed || send(run(`return [await fn.scouted({}), await fn.own({})]`, "uses"))
        )
      })
      const api = yield* client()
      const workflow = yield* api.CreateWorkflow({
        label: "Synthetic",
        doc: {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
          stages: [stage("scout", []), stage("reply", ["scout"])]
        }
      })
      const events: Array<ChatEvent> = []
      const generated = yield* Effect.forkChild(
        generateReply(api, {
          connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
          model: { tools: true, context: 200_000 },
          preset: { openai_max_context: 200_000, openai_max_tokens: 500 },
          events,
          before: (chat) =>
            api.ChangeCast({
              chatId: chat.id,
              forkId: chat.currentForkId,
              slotId: chat.activeLeafSlotId,
              change: { _tag: "Workflow", ref: workflow.id }
            })
        })
      )
      yield* eventually(() => holding)
      yield* api.StopGeneration({ versionId: stepsEvents(events).at(-1)!.versionId })
      const { version, chat } = yield* Fiber.join(generated)
      assert.strictEqual(version.status, "stopped")
      held.open()
      const resumed = yield* outcome(events, yield* resume(api, chat, version.id))
      assert.strictEqual(resumed.status, "complete", JSON.stringify(resumed.error))
      const last = mock
        .requests()
        .map((r) => r.body as unknown as Body)
        .findLast((body) => names(body).includes("send_message"))!
      assert.strictEqual(toolDataParts(toolResults(last.messages).at(-1)!).text, '["scout","reply"]')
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

  it.live("reads the secrets once a script and once an acting direct call, and asks the gate at every use", () => {
    const settings = config()
    return Effect.gen(function* () {
      const seen: Array<string> = []
      yield* offerTool({
        id: "send_parcel",
        label: "Sent a parcel",
        description: "Sends a synthetic parcel.",
        effect: "outside",
        capability: "library.notes",
        parameters: Type.Object({}),
        secrets: () =>
          Effect.sync(() => {
            seen.push("secrets")
            return { scrub: (text: string) => text, version: "1" }
          }),
        execute: () => Effect.succeed({ text: "Sent." })
      } as RolloutTool)
      yield* changeRuns(() => ({
        scriptHost: {
          gate: (tool, starting) =>
            Effect.sync(() => void seen.push(starting ? "start" : (tool ?? "use"))).pipe(Effect.as(undefined))
        }
      }))
      const { api, chat, events, mock } = yield* workshop(
        turns(run(saving("one", "return 1"), "save"), run("return (await fn.one()) + (await fn.one())", "use"), {
          call: { name: "send_parcel", args: {}, id: "direct" }
        })
      )
      yield* chosen(api, "mixed")
      assert.strictEqual((yield* outcome(events, yield* task(api, chat, "run it"))).status, "complete")
      const results = toolResults(parents(mock.requests()).at(-1)!.messages)
      assert.strictEqual(toolDataParts(results[1]!).text, "2")
      assert.include(results[2]!, "Sent.")
      assert.deepStrictEqual(seen, [
        "secrets", // The run's own, at its start.
        ...["secrets", "start", "save_function", "save_function"],
        ...["secrets", "start", "use", "use", "use", "use"],
        "secrets"
      ])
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
      it.live(
        `gives a ${fork ? "fork" : "subagent"} in ${mode} scripts with its own tools only, and the branch's functions`,
        () => {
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
            return (found.text.includes("Assistant") ? "Found, " : "None, ") + edited + ", " + (await fn.shown({}))`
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
            yield* api.ChangeBranchFunction({
              chatId: chat.id,
              forkId: chat.currentForkId,
              change: {
                _tag: "Save",
                definition: { name: "shown", description: "", parameters: { type: "object" }, body: `return "both"` },
                expectedRevision: null
              }
            })
            const before = yield* description(api)
            const versionId = yield* task(api, chat, "look")
            assert.strictEqual((yield* outcome(events, versionId)).status, "complete")
            const last = mock
              .requests()
              .map((r) => r.body as unknown as Body)
              .findLast((body) => ran(body.messages ?? []))!
            assert.include(toolResults(last.messages).at(-1)!, "Found, not edited, both")
            assert.strictEqual(yield* description(api), before)
            assert.include(names(last), "run_js")
          }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
        }
      )
})
