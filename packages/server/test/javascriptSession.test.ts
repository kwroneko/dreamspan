// JavaScript in the session's own loop (spec/JAVASCRIPT.md §§3–8, 10): what a run in Mixed or Only
// sends, what it takes as a direct call, how a script's result is paged and marked as a load point,
// and what a Resume does with all of it. The real server, runtime and journal; the provider is
// scripted and local, the tools and data synthetic.
import { assert, describe, it } from "@effect/vitest"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { type AssistantMessage, type Tool, Type } from "@earendil-works/pi-ai"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import type { VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { Effect, Exit, Stream } from "effect"
import { BAD_ARGS, DISPATCH_DEFINITIONS, dispatchRefusal } from "../src/agent/dispatcher.ts"
import { type FrozenWireOffer, freezeJavaScript, type RunJavaScript } from "../src/agent/javaScript.ts"
import {
  actionDigest,
  countedOffer,
  liveFunctions,
  liveJavaScript,
  makeUncertainDirect,
  refuseRepairedScripts,
  REPEATED_ACTION,
  uncertainActions
} from "../src/agent/javascript/liveRun.ts"
import { TOOL_DATA_NOTICE, toolDataParts } from "../src/agent/toolData.ts"
import { type FrozenTool, frozenTool, type RolloutTool, type ToolContext } from "../src/agent/tools.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { client, serverLayer } from "./support/config.ts"
import { fakeTool, startFakeMcpServer } from "./support/fakeMcpServer.ts"
import { eventually, generateReply } from "./support/generation.ts"
import {
  type Mode,
  MODES,
  config,
  names,
  run,
  turns,
  outcome,
  chosen,
  description,
  edit,
  editCode,
  changeRuns,
  scriptsMay,
  TOTAL
} from "./support/javascriptSession.ts"
import { OPEN_LIBRARY } from "./support/libraryGrants.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { completionChunks, type Recorded, sse } from "./support/mockProvider.ts"
import {
  type Api,
  type Body,
  cutAfterCall,
  gate,
  mockProvider,
  parents,
  type Reply,
  resume,
  resumeFromStep,
  stepsEvents,
  task,
  toolCall,
  toolResults,
  toolsDone,
  workshop
} from "./support/subagentFlow.ts"

/** Offers a synthetic tool in workshops. */
const offerTool = (tool: RolloutTool) =>
  Effect.gen(function* () {
    const registry = yield* ExecutionRegistry
    yield* registry.rolloutTools.register(tool)
    const planner = registry.orchestrationModes.get("workshop")!
    yield* registry.orchestrationModes.register({
      ...planner,
      plan: (input) => {
        const plan = planner.plan(input)
        return { ...plan, tools: [...plan.tools, tool.id] }
      }
    })
  })
const transcriptOf = (dataDir: string, versionId: VersionId) =>
  Effect.map(
    fixtureSql(
      dataDir,
      [
        {
          sql: "SELECT p.transcript_json FROM rollout_payloads p JOIN versions v ON v.rollout_id = p.rollout_id WHERE v.id = ?",
          params: [versionId]
        }
      ],
      { readOnly: true }
    ),
    ([rows]) => JSON.parse(String(rows![0]!["transcript_json"])) as Array<AgentMessage>
  )
const promptOn = (
  events: ReadonlyArray<ChatEvent>,
  versionId: string,
  callId = "outer"
): ApprovalPrompt | undefined => {
  const step = stepsEvents(events)
    .findLast((e) => e.versionId === versionId)
    ?.steps.find((s) => s.kind === "tool" && s.id === callId)
  return step?.kind === "tool" && step.status === "waiting" ? step.approval : undefined
}

describe("a workshop with JavaScript", () => {
  for (const mode of MODES)
    it.live(
      `sends ${mode === "only" ? "run_js and the controls alone" : "run_js after today's tools"}, and runs it`,
      () => {
        const settings = config()
        return Effect.gen(function* () {
          const { api, chat, events, mock } = yield* workshop(
            turns(
              run(`throw new Error("Wrong at first.")`, "wrong"),
              run(`
              const found = await tools.list_library({ kind: "card" })
              await tools.edit_card(${JSON.stringify(edit("Edited by a script."))})
              return found.text.includes("Assistant") ? "Found and edited." : "No card."`)
            )
          )
          yield* chosen(api, mode)
          const versionId = yield* task(api, chat, "run it")
          assert.strictEqual((yield* outcome(events, versionId)).status, "complete")
          assert.strictEqual(yield* description(api), "Edited by a script.")

          const sent = parents(mock.requests())
          assert.lengthOf(sent, 3)
          const offered = names(sent[0]!)
          if (mode === "only") assert.deepStrictEqual(offered, ["run_js", "ask_user"])
          else {
            assert.strictEqual(offered.at(-1), "run_js")
            assert.includeMembers(offered, ["list_library", "edit_card", "ask_user"])
          }
          // The same definitions with every request.
          for (const body of sent) assert.deepStrictEqual(body.tools, sent[0]!.tools)
          const results = toolResults(sent.at(-1)!.messages)
          assert.lengthOf(results, 2)
          assert.include(results[0]!, "Wrong at first.")
          assert.include(results[1]!, "Found and edited.")
          assert.include(results[1]!, "Done, and still in effect: edit_card (dsjs_")
          assert.lengthOf(results[1]!.split(TOOL_DATA_NOTICE), 2)
          const step = stepsEvents(events)
            .findLast((e) => e.versionId === versionId)!
            .steps.find((s) => s.kind === "tool" && s.id === "outer")
          assert.isTrue(step?.kind === "tool" && step.label === "Ran JavaScript" && step.status === "done")
        }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
      }
    )

  it.live("Only takes no work tool directly, whatever the model tries, and a wrong call can be corrected", () => {
    const settings = config()
    return Effect.gen(function* () {
      const { api, chat, events, mock } = yield* workshop(
        turns(
          { call: { name: "edit_card", args: edit("Direct edit."), id: "direct" } },
          { call: { name: "call_tool", args: { name: "edit_card", arguments: edit("Wrapped edit.") }, id: "wrapped" } },
          { call: { name: "no_such_tool", args: {}, id: "unknown" } },
          { call: { name: "run_js", args: { source: "return 1" }, id: "args" } },
          { call: { name: "run_js", args: { code: "return 1", extra: true }, id: "more" } },
          run(`throw new Error("first try")`, "throws"),
          run(editCode("Edited by a script."))
        )
      )
      yield* chosen(api, "only")
      const versionId = yield* task(api, chat, "run it")
      assert.strictEqual((yield* outcome(events, versionId)).status, "complete")
      const results = toolResults(parents(mock.requests()).at(-1)!.messages)
      assert.deepStrictEqual(results.slice(0, 5), [
        "Tool edit_card not found. Do all work through run_js.",
        "Tool call_tool not found. Do all work through run_js.",
        "Tool no_such_tool not found. Do all work through run_js.",
        BAD_ARGS,
        BAD_ARGS
      ])
      assert.include(results[5]!, "first try")
      assert.strictEqual(yield* description(api), "Edited by a script.")
      const [calls] = yield* fixtureSql(
        settings.dataDir,
        [{ sql: "SELECT tool, status FROM script_calls ORDER BY issued_at" }],
        { readOnly: true }
      )
      assert.deepStrictEqual(calls, [{ tool: "edit_card", status: "completed" }])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("Only refuses a direct call left without a result, before anything is looked up", () => {
    const settings = config()
    return Effect.gen(function* () {
      const held = gate()
      const { api, chat, events, mock } = yield* workshop(
        turns({ call: { name: "edit_card", args: edit("Direct edit."), id: "direct" } }, () =>
          held.promise.then(() => "Done.")
        )
      )
      yield* chosen(api, "only")
      const before = yield* description(api)
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => parents(mock.requests()).length === 2)
      yield* api.StopGeneration({ versionId })
      yield* outcome(events, versionId)
      yield* cutAfterCall(settings.dataDir, versionId, "direct")
      held.open()
      const resumed = yield* resume(api, chat, versionId)
      assert.strictEqual((yield* outcome(events, resumed)).status, "complete")
      assert.deepStrictEqual(toolResults(parents(mock.requests()).at(-1)!.messages), [
        "Tool edit_card not found. Do all work through run_js."
      ])
      assert.strictEqual(yield* description(api), before)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("asks about a script's action, and a Resume after Stop goes on without making it", () => {
    const settings = config()
    return Effect.gen(function* () {
      const { api, chat, events, mock } = yield* workshop(turns(run(editCode("Never made."))))
      yield* chosen(api, "only")
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode: "ask" })
      const before = yield* description(api)
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => promptOn(events, versionId) !== undefined)
      assert.include(JSON.stringify(promptOn(events, versionId)), "Never made.")
      yield* api.StopGeneration({ versionId })
      assert.strictEqual((yield* outcome(events, versionId)).status, "stopped")
      const resumed = yield* resume(api, chat, versionId)
      assert.strictEqual((yield* outcome(events, resumed)).status, "complete")
      const results = toolResults(parents(mock.requests()).at(-1)!.messages)
      assert.lengthOf(results, 1)
      assert.include(results[0]!, "Not done: 1")
      assert.strictEqual(yield* description(api), before)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("pages a long result once, live and from its receipt", () => {
    const settings = config()
    return Effect.gen(function* () {
      const held = gate()
      const { api, chat, events, mock } = yield* workshop(
        turns(run(`return "<b>line</b> ".repeat(4000)`), () => held.promise.then(() => "Done."))
      )
      yield* chosen(api, "mixed")
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => parents(mock.requests()).length === 2)
      yield* api.StopGeneration({ versionId })
      yield* outcome(events, versionId)
      const live = toolResults(parents(mock.requests())[1]!.messages)[0]!
      yield* cutAfterCall(settings.dataDir, versionId, "outer")
      held.open()
      const resumed = yield* resume(api, chat, versionId)
      yield* outcome(events, resumed)
      const again = toolResults(parents(mock.requests()).at(-1)!.messages)[0]!
      for (const page of [live, again]) {
        assert.isAtMost(page.length, 16_000)
        assert.lengthOf(page.split(TOOL_DATA_NOTICE), 2)
        assert.include(page, "&lt;b&gt;line&lt;/b&gt;")
        assert.notInclude(page, "&amp;lt;")
      }
      const [stored] = (yield* transcriptOf(settings.dataDir, resumed)).flatMap((m) =>
        m.role === "toolResult" ? m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])) : []
      )
      assert.strictEqual(toolDataParts(stored!).text, "<b>line</b> ".repeat(4000))
      const [runs] = yield* fixtureSql(settings.dataDir, [{ sql: "SELECT DISTINCT source_hash FROM script_runs" }], {
        readOnly: true
      })
      assert.lengthOf(runs!, 1)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("refuses a whole turn with an id only this app gives", () => {
    const settings = config()
    return Effect.gen(function* () {
      const { api, chat, events } = yield* workshop(turns(run(editCode("Never made."), "dsjs_forged")))
      yield* chosen(api, "mixed")
      const before = yield* description(api)
      const version = yield* outcome(events, yield* task(api, chat, "run it"))
      assert.strictEqual(version.status, "failed")
      assert.include(JSON.stringify(version.error), "dsjs_")
      assert.strictEqual(yield* description(api), before)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("never makes an action again that may have happened, directly or in a script", () => {
    const settings = config()
    return Effect.gen(function* () {
      const made: Array<unknown> = []
      yield* offerTool({
        id: "send_parcel",
        label: "Sent a parcel",
        description: "Sends a synthetic parcel.",
        effect: "outside",
        capability: "library.notes",
        parameters: Type.Object({ to: Type.String() }),
        execute: (_context, args) =>
          Effect.suspend(() => {
            made.push(args)
            return Effect.die(new Error("Synthetic fault"))
          })
      } as RolloutTool)
      const parcel = (to: string) => `return (await tools.send_parcel({ to: "${to}" })).text`
      const { api, chat, events, mock } = yield* workshop(
        turns(
          { call: { name: "send_parcel", args: { to: "Mira" }, id: "direct" } },
          run(parcel("Mira"), "same"),
          run(parcel("Tobin"), "script"),
          { call: { name: "send_parcel", args: { to: "Tobin" }, id: "again" } }
        )
      )
      yield* chosen(api, "mixed")
      const versionId = yield* task(api, chat, "run it")
      assert.strictEqual((yield* outcome(events, versionId)).status, "complete")
      assert.deepStrictEqual(made, [{ to: "Mira" }, { to: "Tobin" }])
      const results = toolResults(parents(mock.requests()).at(-1)!.messages)
      assert.include(toolDataParts(results[1]!).text, REPEATED_ACTION)
      assert.match(results[2]!, /happened/)
      assert.include(toolDataParts(results[3]!).text, REPEATED_ACTION)
      // Kept with the result, so a Resume knows it too.
      assert.deepStrictEqual(uncertainActions(yield* transcriptOf(settings.dataDir, versionId)), [
        { toolCallId: "direct", digest: actionDigest("send_parcel", { to: "Mira" }) }
      ])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  /** `send_parcel`, which never ends on its own: a Stop is what interrupts it. */
  const parcels = Effect.gen(function* () {
    const made: Array<unknown> = []
    yield* offerTool({
      id: "send_parcel",
      label: "Sent a parcel",
      description: "Sends a synthetic parcel.",
      effect: "outside",
      capability: "library.notes",
      parameters: Type.Object({ to: Type.String() }),
      execute: (_context, args) =>
        Effect.suspend(() => {
          made.push(args)
          return Effect.never
        })
    } as RolloutTool)
    return made
  })
  const MIRA = { to: "Mira" }
  const SEND = { call: { name: "send_parcel", args: MIRA, id: "direct" } }
  const SCRIPTED = run(`return (await tools.send_parcel(${JSON.stringify(MIRA)})).text`, "same")
  const deny = (api: Api, { rolloutId, toolCallId, digest }: ApprovalPrompt) =>
    api.AnswerToolApproval({ rolloutId, toolCallId, digest, answer: "deny" })
  const asked = (events: ReadonlyArray<ChatEvent>, versionId: string, callId = "direct") =>
    eventually(() => promptOn(events, versionId, callId) !== undefined).pipe(
      Effect.map(() => promptOn(events, versionId, callId)!)
    )

  it.live("after a Resume, an interrupted action the user won't repeat isn't repeated by a script", () => {
    const settings = config()
    return Effect.gen(function* () {
      const made = yield* parcels
      const { api, chat, events, mock } = yield* workshop(turns(SEND, SCRIPTED))
      yield* chosen(api, "mixed")
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => made.length === 1)
      yield* api.StopGeneration({ versionId })
      yield* outcome(events, versionId)

      const first = yield* resume(api, chat, versionId)
      assert.isTrue((yield* asked(events, first)).uncertain)
      // A second Stop, while the question waits, doesn't make the action one that never ran.
      yield* api.StopGeneration({ versionId: first })
      yield* outcome(events, first)
      const second = yield* resume(api, chat, first)
      const prompt = yield* asked(events, second)
      assert.isTrue(prompt.uncertain)
      yield* deny(api, prompt)
      assert.strictEqual((yield* outcome(events, second)).status, "complete")

      const [direct, script] = toolResults(parents(mock.requests()).at(-1)!.messages)
      assert.include(direct!, "The user declined this.")
      assert.include(direct!, "may already have happened")
      assert.include(toolDataParts(script!).text, REPEATED_ACTION)
      assert.deepStrictEqual(made, [MIRA])
      assert.deepStrictEqual(uncertainActions(yield* transcriptOf(settings.dataDir, second)), [
        { toolCallId: "direct", digest: actionDigest("send_parcel", MIRA) }
      ])
      // No receipt says how the action ended: a later Resume would take one as its outcome.
      const [receipts] = yield* fixtureSql(
        settings.dataDir,
        [{ sql: "SELECT 1 FROM rollout_receipts WHERE tool_call_id = 'direct'" }],
        { readOnly: true }
      )
      assert.isEmpty(receipts)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("carried on from before an interrupted action, a script still doesn't repeat it", () => {
    const settings = config()
    return Effect.gen(function* () {
      const made = yield* parcels
      const look = { call: { name: "list_library", args: { kind: "card" }, id: "look" } }
      let again = false
      const { api, chat, events, mock } = yield* workshop(turns(look, () => Promise.resolve(again ? SCRIPTED : SEND)))
      yield* chosen(api, "mixed")
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => made.length === 1)
      yield* api.StopGeneration({ versionId })
      yield* outcome(events, versionId)
      yield* cutAfterCall(settings.dataDir, versionId, "direct")
      again = true
      const carried = yield* resumeFromStep(api, chat, versionId, 0)
      assert.strictEqual((yield* outcome(events, carried)).status, "complete")
      const sent = parents(mock.requests()).at(-1)!.messages
      // The interrupted call isn't in what's carried on; the run it came from still says it was made.
      assert.notInclude(JSON.stringify(sent), '"id":"direct"')
      assert.include(toolDataParts(toolResults(sent)[1]!).text, REPEATED_ACTION)
      assert.deepStrictEqual(made, [MIRA])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("knows an interrupted action by the arguments its tool took, not as the model wrote them", () => {
    const settings = config()
    return Effect.gen(function* () {
      const made = yield* parcels
      const look = { call: { name: "list_library", args: { kind: "card" }, id: "look" } }
      const written = { call: { name: "send_parcel", args: { to: 7 }, id: "direct" } }
      const scripted = run(`return (await tools.send_parcel({ to: "7" })).text`, "same")
      let again = false
      const { api, chat, events, mock } = yield* workshop(
        turns(look, () => Promise.resolve(again ? scripted : written))
      )
      yield* chosen(api, "mixed")
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => made.length === 1)
      yield* api.StopGeneration({ versionId })
      yield* outcome(events, versionId)
      yield* cutAfterCall(settings.dataDir, versionId, "direct")
      again = true
      const carried = yield* resumeFromStep(api, chat, versionId, 0)
      assert.strictEqual((yield* outcome(events, carried)).status, "complete")
      assert.include(toolDataParts(toolResults(parents(mock.requests()).at(-1)!.messages)[1]!).text, REPEATED_ACTION)
      assert.deepStrictEqual(made, [{ to: "7" }])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("holds for an MCP server's tool too", () => {
    const settings = config()
    return Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.promise(() => startFakeMcpServer({ tools: [fakeTool("send")] })),
        (s) => Effect.promise(() => s.close())
      )
      server.state.call = (_name, _args, signal) =>
        new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled"))))
      const calls = () => server.methods().filter((m) => m === "tools/call").length
      const args = { text: "hello" }
      const { api, chat, events, mock } = yield* workshop(
        turns(
          { call: { name: "mcp_slow_send", args, id: "direct" } },
          run(`return (await tools.mcp_slow_send(${JSON.stringify(args)})).text`, "same")
        )
      )
      const { connection } = yield* api.CreateMcpConnection({
        settings: { name: "Slow", about: "", transport: "streamable-http", url: server.streamableUrl, timeoutS: 30 }
      })
      server.reset()
      yield* api.SetMcpUse({ connectionId: connection.id, workshops: true })
      yield* chosen(api, "mixed")
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => calls() === 1)
      yield* api.StopGeneration({ versionId })
      yield* outcome(events, versionId)
      const resumed = yield* resume(api, chat, versionId)
      yield* deny(api, yield* asked(events, resumed))
      assert.strictEqual((yield* outcome(events, resumed)).status, "complete")
      const [direct, script] = toolResults(parents(mock.requests()).at(-1)!.messages)
      assert.include(toolDataParts(direct!).text, "may already have happened")
      assert.include(toolDataParts(script!).text, REPEATED_ACTION)
      assert.strictEqual(calls(), 1)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("lets scripts alone call a tool that only they may", () => {
    const settings = config()
    return Effect.gen(function* () {
      const only = {
        id: "script_only",
        label: "Read a synthetic value",
        description: "Reads a synthetic value.",
        effect: "read",
        parameters: Type.Object({}),
        execute: () => Effect.succeed({ text: "forty-two" })
      } as RolloutTool
      yield* changeRuns((agent) => ({
        ...scriptsMay(agent, (tools) => [...tools, frozenTool(only as unknown as RolloutTool<never>)]),
        scriptTools: [...(agent.scriptTools ?? []), only as unknown as RolloutTool<never>]
      }))
      const { api, chat, events, mock } = yield* workshop(
        turns(
          { call: { name: "script_only", args: {}, id: "direct" } },
          run(`return (await tools.script_only({})).text`)
        )
      )
      yield* chosen(api, "mixed")
      yield* outcome(events, yield* task(api, chat, "run it"))
      const sent = parents(mock.requests())
      assert.notInclude(names(sent[0]!), "script_only")
      const results = toolResults(sent.at(-1)!.messages)
      assert.include(results[0]!, "Tool script_only not found")
      assert.include(results[1]!, "forty-two")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("asks its host's gate, and a refusal keeps the script from starting", () => {
    const settings = config()
    return Effect.gen(function* () {
      const asked: Array<string | null> = []
      yield* changeRuns(() => ({
        scriptHost: {
          gate: (tool) =>
            Effect.sync(() => {
              asked.push(tool)
              return "The synthetic quota is used up."
            })
        }
      }))
      const { api, chat, events, mock } = yield* workshop(turns(run(editCode("Never made."))))
      yield* chosen(api, "only")
      yield* outcome(events, yield* task(api, chat, "run it"))
      assert.deepStrictEqual(asked, [null])
      assert.include(toolResults(parents(mock.requests()).at(-1)!.messages)[0]!, "The synthetic quota is used up.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("goes out as it was frozen, and not at all when that can't be read", () => {
    const settings = config()
    return Effect.gen(function* () {
      let broken = false
      const runs = yield* changeRuns((agent) => {
        const { catalog, ...plan } = agent.javaScript!
        const said = <T extends { readonly name: string }>(tool: T): T =>
          tool.name === "run_js" ? { ...tool, description: "Frozen words." } : tool
        return {
          javaScript: {
            ...plan,
            wire: { ...plan.wire!, tool: said(plan.wire!.tool) },
            offer: { ...plan.offer!, tools: plan.offer!.tools.map(said) },
            ...(broken ? {} : { catalog: catalog! })
          }
        }
      })
      const { api, chat, events, mock } = yield* workshop(turns(run("return 1")))
      yield* chosen(api, "only")
      assert.strictEqual((yield* outcome(events, yield* task(api, chat, "run it"))).status, "complete")
      const sent = parents(mock.requests())
      assert.include(JSON.stringify(sent[0]!.tools), "Frozen words.")

      broken = true
      const failed = yield* outcome(events, yield* task(api, chat, "run it again"))
      assert.strictEqual(failed.status, "failed")
      assert.include(JSON.stringify(failed.error), "wasn't saved whole")
      assert.lengthOf(parents(mock.requests()), sent.length)
      assert.lengthOf(runs, 2)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })
})

/** A workshop whose tools wait to be loaded and go through `call_tool`. */
const dispatched = (handler: ReturnType<typeof turns>) =>
  Effect.gen(function* () {
    const mock = yield* mockProvider(handler)
    const api = yield* client()
    yield* generateReply(api, {
      connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "dispatcher" } },
      model: {}
    })
    const chat = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
    const events: Array<ChatEvent> = []
    yield* api.SubscribeChat({ chatId: chat.id }).pipe(
      Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
      Effect.forkScoped
    )
    yield* eventually(() => events.length > 0)
    return { mock, api, chat, events }
  })

describe("tools a script loads", () => {
  it.live("load at its result in Mixed, also when the receipt answers for it", () => {
    const settings = config()
    return Effect.gen(function* () {
      const held = gate()
      const { api, chat, events, mock } = yield* dispatched(
        turns(run(`await tools.tool_search({ query: "select:edit_card" }); throw new Error("too late")`), () =>
          held.promise.then(() => ({
            call: { name: "call_tool", args: { name: "edit_card", arguments: edit("Loaded.") }, id: "edit" }
          }))
        )
      )
      yield* chosen(api, "mixed")
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => parents(mock.requests()).length === 2)
      yield* api.StopGeneration({ versionId })
      yield* outcome(events, versionId)
      yield* cutAfterCall(settings.dataDir, versionId, "outer")
      held.open()
      const resumed = yield* resume(api, chat, versionId)
      assert.strictEqual((yield* outcome(events, resumed)).status, "complete")
      const sent = parents(mock.requests())
      assert.includeMembers(names(sent[0]!), ["call_tool", "tool_search", "run_js"])
      assert.notInclude(names(sent[0]!), "edit_card")
      for (const body of sent.slice(1)) {
        assert.deepStrictEqual(body.tools, sent[0]!.tools)
        const [first] = toolResults(body.messages)
        assert.include(first!, "too late")
        assert.include(first!, DISPATCH_DEFINITIONS)
        assert.include(first!, '{"name":"edit_card"')
      }
      const loads = (yield* transcriptOf(settings.dataDir, resumed)).flatMap((m) =>
        m.role === "toolResult" && m.toolName === "run_js" ? [m.details as Record<string, unknown>] : []
      )
      assert.deepStrictEqual(
        loads.map((d) => [d["scriptLoads"], d["loaded"]]),
        [[["edit_card"], undefined]]
      )
      assert.strictEqual(yield* description(api), "Loaded.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("Only offers no dispatcher, and scripts call every tool as it is", () => {
    const settings = config()
    return Effect.gen(function* () {
      const { api, chat, events, mock } = yield* dispatched(turns(run(editCode("Not loaded first."))))
      yield* chosen(api, "only")
      yield* outcome(events, yield* task(api, chat, "run it"))
      const sent = parents(mock.requests())
      for (const body of sent) assert.deepStrictEqual(names(body), ["run_js", "ask_user"])
      assert.notInclude(JSON.stringify(sent.at(-1)!.messages), DISPATCH_DEFINITIONS)
      assert.strictEqual(yield* description(api), "Not loaded first.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })
})

const stage = (overrides: Partial<WorkflowStage> & { readonly id: string }): WorkflowStage => ({
  name: overrides.id,
  enabled: true,
  kind: overrides.id === "reply" ? "reply" : "stage",
  after: [],
  blocking: true,
  modelSlot: "main",
  presetSlot: "main",
  builtinTools: ["roll_dice"],
  toolSlots: [],
  instructions: overrides.id === "reply" ? "" : `STAGE_${overrides.id}`,
  handoffs: [],
  ...overrides
})
/** A story reply on these stages, its requests as sent. */
const story = (stages: ReadonlyArray<WorkflowStage>, answer: (body: Body) => Reply) =>
  Effect.gen(function* () {
    const mock = yield* mockProvider((request: Recorded, res) => {
      const reply = answer(request.body as unknown as Body)
      sse(res, typeof reply === "string" ? completionChunks([reply], {}) : toolCall(reply.call, {}))
    })
    const api = yield* client()
    const workflow = yield* api.CreateWorkflow({
      label: "Synthetic",
      doc: {
        schema_version: WORKFLOW_SCHEMA_VERSION,
        slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
        stages: [...stages]
      }
    })
    const reply = yield* generateReply(api, {
      connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
      model: { tools: true, context: 200_000 },
      preset: { openai_max_context: 200_000, openai_max_tokens: 500 },
      before: (chat) =>
        api.ChangeCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: chat.activeLeafSlotId,
          change: { _tag: "Workflow", ref: workflow.id }
        })
    })
    const requests = mock
      .requests()
      .filter((r) => r.path === "/v1/chat/completions")
      .map((r) => r.body as unknown as Body)
    return { version: reply.version, requests }
  })

describe("a story with JavaScript", () => {
  for (const mode of MODES)
    it.live(`${mode === "only" ? "Only" : "Mixed"} rolls in a script, and ends stages and sends natively`, () =>
      Effect.gen(function* () {
        const roll = `const r = await tools.roll_dice({ expression: "2d6" }); return r.text`
        const { version, requests } = yield* story(
          [stage({ id: "scout", javaScript: mode }), stage({ id: "reply", after: ["scout"], javaScript: mode })],
          (body) =>
            // The same provider ids in both stages: each has its own receipts.
            toolsDone(body.messages.slice(body.messages.findLastIndex((m) => m.role === "user"))) === 0
              ? run(roll)
              : names(body).includes("finish_stage")
                ? { call: { name: "finish_stage", args: {}, id: "finish" } }
                : { call: { name: "send_message", args: { message: "Mira nods." }, id: "send" } }
        )
        assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
        assert.strictEqual(version.content, "Mira nods.")
        const scout = requests.filter((b) => names(b).includes("finish_stage"))
        const reply = requests.filter((b) => names(b).includes("send_message"))
        assert.lengthOf(scout, 2)
        assert.lengthOf(reply, 2)
        assert.deepStrictEqual(
          names(scout[0]!),
          mode === "only" ? ["run_js", "finish_stage"] : ["roll_dice", "finish_stage", "run_js"]
        )
        assert.strictEqual(names(reply[0]!).includes("roll_dice"), mode === "mixed")
        for (const body of [scout[1]!, reply[1]!]) {
          const result = toolResults(body.messages).at(-1)!
          assert.match(result, /2d6 = \d+ \(dsjs_/)
          assert.lengthOf(result.split(TOOL_DATA_NOTICE), 2)
        }
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config())))
    )

  for (const pager of [true, false])
    it.live(`pages a long result once ${pager ? "for read_result" : "without read_result"}`, () =>
      Effect.gen(function* () {
        // A story's scripts have it, and nothing else does.
        if (!pager)
          yield* changeRuns((agent) => ({
            ...scriptsMay(agent, (tools) => tools.filter((t) => t.name !== "read_result")),
            scriptTools: (agent.scriptTools ?? []).filter((t) => t.id !== "read_result")
          }))
        const { version, requests } = yield* story([stage({ id: "reply", javaScript: "only" })], (body) => {
          const done = toolsDone(body.messages)
          if (done === 0) return run(`return "a&b ".repeat(8000)`)
          if (done === 1 && pager)
            return run(`return (await tools.read_result({ call: "outer", offset: 31990 })).text`, "rest")
          return { call: { name: "send_message", args: { message: "Mira nods." }, id: "send" } }
        })
        assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
        const [page, rest] = toolResults(requests.at(-1)!.messages)
        assert.isAtMost(page!.length, 16_000)
        assert.lengthOf(page!.split(TOOL_DATA_NOTICE), 2)
        assert.include(page!, "a&amp;b")
        assert.notInclude(page!, "&amp;amp;")
        assert.include(page!, pager ? 'read_result with call "outer"' : "Return less from the script")
        if (pager) assert.include(toolDataParts(rest!).text, "a&b")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config())))
    )
})

describe("the direct actions of a run's stages", () => {
  const digest = (tool: string, args: unknown) => actionDigest(tool, args)
  const call = (toolCallId: string, args: unknown = { n: 1 }) => ({ toolCallId, tool: "send", args })

  it("settles one stage's call without clearing another's same action", () => {
    const uncertain = makeUncertainDirect()
    uncertain.add(call("a:call_0"))
    uncertain.settle(call("b:call_0"))
    assert.isTrue(uncertain.has("send", { n: 1 }, digest))
    assert.isFalse(uncertain.has("send", { n: 2 }, digest))
    uncertain.settle(call("a:call_0"))
    assert.isFalse(uncertain.has("send", { n: 1 }, digest))
  })

  it("keeps what a running stage settled when a later stage reads storage", () => {
    const uncertain = makeUncertainDirect()
    const saved = [{ ...call("a:call_0"), digest: null }]
    uncertain.restore(saved)
    assert.isTrue(uncertain.has("send", { n: 1 }, digest))
    uncertain.settle(call("a:call_0"))
    uncertain.restore(saved)
    assert.isFalse(uncertain.has("send", { n: 1 }, digest))
    // The same id with other arguments is another call: ids start again after a cut.
    uncertain.restore([{ ...call("a:call_0", { n: 2 }), digest: null }])
    assert.isTrue(uncertain.has("send", { n: 2 }, digest))
  })
})

const parameters = { type: "object", properties: {} }
const frozen = (name: string, extra: Partial<FrozenTool> = {}): FrozenTool => ({
  name,
  label: name,
  description: `Does ${name}.`,
  parameters,
  effect: "read",
  ...extra
})
const wire = ({ name, description: text }: FrozenTool): Tool => ({ name, description: text, parameters }) as never
const work = frozen("read_card")
const later = frozen("edit_card", { deferred: true })
const ask = frozen("ask_user")
const callTool = frozen("call_tool")
const WIRES = {
  dispatcher: { id: "dispatcher", declaresDeferred: false, dispatcher: true },
  declared: { id: "declared", declaresDeferred: true },
  late: { id: "late", declaresDeferred: false }
}
/** What a planner freezes for a run with these tools (`freezeJavaScript`): plain JSON. */
const plan = (
  mode: Mode,
  over: Partial<Parameters<typeof freezeJavaScript>[0]> = {},
  offered: ReadonlyArray<FrozenTool> = [work, later, ask, callTool]
): RunJavaScript => {
  const made = Effect.runSync(
    freezeJavaScript({
      actor: { execution: {}, reader: {}, userId: "user", chatId: "chat", forkId: null } as never,
      javaScript: { mode, source: "stage", apiVersion: 1 },
      offered,
      tools: [],
      cardSkills: [],
      loadingWire: WIRES.dispatcher,
      access: { functions: false, readResult: false },
      images: false,
      ...over
    })
  )
  if (made._tag !== "Run") throw new Error(made.message)
  return made.run.javaScript!
}
const live = (
  mode: Mode,
  javaScript: RunJavaScript | undefined = plan(mode),
  over: Partial<Parameters<typeof liveJavaScript>[0]> = {}
) =>
  liveJavaScript({
    javaScript,
    direct: [wire(work), wire(ask), wire(callTool)],
    deferred: [wire(later)],
    dispatch: true,
    ...over
  })!
const toolNames = (tools: ReadonlyArray<{ readonly name: string }>) => tools.map((t) => t.name)

describe("a run's own JavaScript", () => {
  it("is off without a record or with Off", () => {
    const over = { direct: [], deferred: [], dispatch: false }
    assert.isUndefined(liveJavaScript({ javaScript: undefined, ...over }))
    assert.isUndefined(liveJavaScript({ javaScript: { mode: "off", source: "chat", apiVersion: 1 }, ...over }))
  })

  it("is what was frozen, and refused when a part is missing or doesn't match the run", () => {
    for (const mode of MODES) {
      const frozenPlan = plan(mode)
      const made = live(mode, frozenPlan)
      const { native, ...offer } = made.offer
      assert.deepStrictEqual({ ...offer, native: native && [...native] }, frozenPlan.offer)
      assert.deepStrictEqual(made.tool, frozenPlan.wire!.tool)
      assert.deepStrictEqual([...toolNames(made.catalog.tools)].sort(), ["edit_card", "read_card"])
      assert.isNull(made.catalog.functions)
      assert.deepStrictEqual(live(mode, { ...frozenPlan, functions: [] }).catalog.functions, [])
      assert.deepStrictEqual(live(mode, { ...frozenPlan, functions: [TOTAL] }).catalog.functions, ["total"])
      // Never made up: a mode alone is no plan.
      assert.throws(() => live(mode, { mode, source: "chat", apiVersion: 1 }), /wasn't saved whole/)
      for (const part of ["wire", "offer", "loading", "catalog", "functions", "libraryVersion"] as const) {
        const { [part]: _gone, ...rest } = frozenPlan
        assert.throws(() => live(mode, rest), /wasn't saved whole/, part)
      }
      const other = plan(mode === "only" ? "mixed" : "only")
      assert.throws(() => live(mode, { ...frozenPlan, wire: other.wire! }), /wasn't saved whole/)
      assert.throws(() => live(mode, { ...frozenPlan, libraryVersion: "another" }), /another version/)
    }
    const changed = (mode: Mode, change: Partial<FrozenWireOffer>) => {
      const frozenPlan = plan(mode)
      return () => live(mode, { ...frozenPlan, offer: { ...frozenPlan.offer!, ...change } })
    }
    assert.throws(changed("only", { native: null }), /don't match/)
    assert.throws(changed("mixed", { dispatch: false }), /don't match/)
    assert.throws(changed("mixed", { tools: [wire(work)] }), /don't match/)
    assert.throws(changed("mixed", { deferred: [] }), /don't match/)
    assert.throws(() => live("mixed", undefined, { direct: [wire(work), wire(callTool)] }), /don't match/)
  })

  it("binds the functions it froze, and prepares no script while its journal can't be read", () => {
    const bound = (functions: RunJavaScript["functions"], journal: object) => {
      const javaScript = { ...plan("only"), functions: functions! }
      const { catalog } = live("only", javaScript)
      const context = () => ({ reader: {}, userId: "user", rolloutId: "run" }) as unknown as ToolContext
      return { catalog, made: liveFunctions({ javaScript, catalog, scope: null, journal: journal as never, context }) }
    }
    const asked = { scriptId: "script", callId: "outer", restarted: false }
    assert.isUndefined(bound(null, {}).made)
    let readable = false
    const { catalog, made } = bound([TOTAL], {
      scripts: () =>
        readable
          ? Effect.succeed([{ id: "script", scope: null, calls: [] }])
          : Effect.fail(new Error("Synthetic fault"))
    })
    assert.isTrue(Exit.hasDies(Effect.runSyncExit(made!.prepare(asked))))
    readable = true
    const prepared = Effect.runSync(made!.prepare(asked))
    assert.deepStrictEqual(prepared.functions?.table, [TOTAL])
    assert.strictEqual(prepared.catalog, catalog)
  })

  it("gives a fork its parent's definitions and its own tools", () => {
    for (const mode of MODES) {
      const parent = plan(mode)
      const fork = plan(mode, { parent }, [work])
      const over = { direct: parent.offer!.tools, forkOwn: [work] }
      const made = live(mode, fork, over)
      assert.deepStrictEqual(made.offer.tools, parent.offer!.tools)
      assert.deepStrictEqual(toolNames(made.catalog.tools), ["read_card"])
      assert.deepStrictEqual(made.offer.native, mode === "only" ? new Set(["run_js"]) : null)
      assert.throws(() => live(mode, fork, { ...over, direct: [wire(work)] }), /don't match/)
    }
    // A control its parent has and it hasn't is never its own.
    assert.throws(() => {
      const parent = plan("only")
      return live("only", parent, { direct: parent.offer!.tools, forkOwn: [work] })
    }, /don't match/)
  })

  it("counts the definitions each request sends", () => {
    const loaded = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "a", name: "run_js", arguments: {} }],
        stopReason: "toolUse"
      },
      { role: "toolResult", toolCallId: "a", toolName: "run_js", content: [], details: { scriptLoads: ["edit_card"] } }
    ] as unknown as ReadonlyArray<AgentMessage>
    const counted = (
      loadingWire: (typeof WIRES)[keyof typeof WIRES],
      messages: ReadonlyArray<AgentMessage>,
      mode: Mode = "mixed"
    ) => {
      const { offer } = plan(mode, { loadingWire }, loadingWire === WIRES.dispatcher ? undefined : [work, later])
      return countedOffer({ ...offer!, native: null }, messages).map((t) => (t.deferred ? `${t.name}*` : t.name))
    }
    assert.deepStrictEqual(counted(WIRES.dispatcher, loaded), [
      "read_card",
      "ask_user",
      "call_tool",
      "run_js",
      "edit_card*"
    ])
    assert.deepStrictEqual(counted(WIRES.dispatcher, loaded, "only"), ["run_js", "ask_user"])
    assert.deepStrictEqual(counted(WIRES.late, []), ["read_card", "run_js"])
    assert.deepStrictEqual(counted(WIRES.late, loaded), ["read_card", "run_js", "edit_card*"])
    assert.deepStrictEqual(counted(WIRES.declared, []), ["read_card", "run_js"])
    // Only defers nothing, so a load there marks nothing.
    assert.deepStrictEqual(counted(WIRES.declared, loaded, "only"), ["run_js"])
    assert.deepStrictEqual(counted(WIRES.declared, loaded), ["read_card", "edit_card*", "run_js"])
  })

  it("refuses a script whose arguments the parser had to repair", () => {
    const message = (args: object) =>
      ({
        role: "assistant",
        content: [{ type: "toolCall", id: "a", name: "run_js", arguments: args }]
      }) as unknown as AssistantMessage
    const refusal = (args: object, raw?: string) => {
      const part = refuseRepairedScripts(message(args), raw === undefined ? undefined : { a: raw }).content[0]
      if (part?.type !== "toolCall") throw new Error("Expected the script call")
      return dispatchRefusal(part)
    }
    assert.isUndefined(refusal({ code: "return 1" }, '{"code":"return 1"}'))
    assert.isUndefined(refusal({ code: "return 1" }))
    assert.strictEqual(refusal({ code: "return" }, '{"code":"return'), BAD_ARGS)
    assert.strictEqual(refusal({ code: "a" }, '{"code":"b"}'), BAD_ARGS)
  })
})
