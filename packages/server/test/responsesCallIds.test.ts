// Call ids a model gives back (spec/JAVASCRIPT.md §§4, 7). A Responses call is kept as
// `<call_id>|<item id>` while its model is shown `call_id` alone, so `read_result`, its notice and
// a stage's `include_call_ids` go by that. A scripted Responses provider and a local fake MCP
// server only.
import type { ServerResponse } from "node:http"
import { assert, describe, it } from "@effect/vitest"
import { builtinModelSlot, builtinPresetSlot, builtinToolSlot, slotScopeKey } from "@dreamspan/shared/builtins/slots.ts"
import type { VersionId } from "@dreamspan/shared/chat.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { SCRIPT_CALL_PREFIX } from "@dreamspan/shared/scriptJournal.ts"
import { formatModelSlotPick, planWorkflowStages } from "@dreamspan/shared/workflowResolution.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Effect } from "effect"
import { callsNamed, nameOfCall } from "../src/agent/callIdentity.ts"
import { toolData } from "../src/agent/toolData.ts"
import type { ToolContext } from "../src/agent/tools.ts"
import { readResultTool, storyMcpResultPage } from "../src/agent/tools/mcp.ts"
import { buildIncomingHandoffs, type CompletedStageResult } from "../src/agent/workflowEngine.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { fakeTool, startFakeMcpServer } from "./support/fakeMcpServer.ts"
import { generateReply } from "./support/generation.ts"
import { type Recorded, sse, startMockProvider } from "./support/mockProvider.ts"

interface Call {
  readonly id: string
  readonly name: string
  readonly args: unknown
}
interface Item {
  readonly type?: string
  readonly call_id?: string
  readonly output?: unknown
}

/** One Responses answer: these calls, each with an item id of its own, or a message. */
const respond = (res: ServerResponse, answer: ReadonlyArray<Call> | string) => {
  const output =
    typeof answer === "string"
      ? [
          {
            type: "message",
            id: "msg_1",
            role: "assistant",
            content: [{ type: "output_text", text: answer, annotations: [] }]
          }
        ]
      : answer.map((call) => ({
          type: "function_call",
          id: `fc_${call.id}`,
          call_id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.args)
        }))
  sse(res, [
    ...output.flatMap((item, i) => [
      {
        type: "response.output_item.added",
        output_index: i,
        item: item.type === "message" ? { ...item, content: [] } : item
      },
      ...(typeof answer === "string"
        ? [{ type: "response.output_text.delta", output_index: i, content_index: 0, delta: answer }]
        : []),
      { type: "response.output_item.done", output_index: i, item }
    ]),
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        model: "mock-model",
        output,
        usage: { input_tokens: 20, output_tokens: 5 }
      }
    }
  ])
}
const inputOf = (request: Recorded) => (request.body as { readonly input?: ReadonlyArray<Item> }).input ?? []
const outputsOf = (request: Recorded) => inputOf(request).filter((item) => item.type === "function_call_output")
/** What the last request sent as the result of the call the wire calls `id`. */
const resultOf = (requests: ReadonlyArray<Recorded>, id: string) => {
  const output = requests.flatMap(outputsOf).findLast((item) => item.call_id === id)?.output
  return typeof output === "string" ? output : JSON.stringify(output)
}

const turn = (api: string, ...calls: ReadonlyArray<readonly [id: string, name: string, text: string]>) =>
  [
    {
      role: "assistant",
      api,
      content: calls.map(([id, name]) => ({ type: "toolCall", id, name, arguments: {} }))
    },
    ...calls.map(([toolCallId, toolName, text]) => ({
      role: "toolResult",
      toolCallId,
      toolName,
      content: [{ type: "text", text }],
      isError: false
    }))
  ] as unknown as ReadonlyArray<AgentMessage>
const RESPONSES = "openai-responses"

const stage = (overrides: Partial<WorkflowStage> & { readonly id: string; readonly name: string }): WorkflowStage => ({
  enabled: true,
  kind: "stage",
  after: [],
  blocking: true,
  modelSlot: "main",
  presetSlot: "main",
  builtinTools: [],
  toolSlots: [],
  instructions: "",
  handoffs: [],
  ...overrides
})
const twoStages: WorkflowDoc = {
  schema_version: WORKFLOW_SCHEMA_VERSION,
  slots: {
    models: [builtinModelSlot("main"), builtinModelSlot("agent")],
    presets: [builtinPresetSlot("main"), builtinPresetSlot("agent")],
    tools: [builtinToolSlot("research")]
  },
  stages: [
    stage({
      id: "gm",
      name: "Game Master",
      toolSlots: ["research"],
      instructions: "SYNTHETIC_GM_STAGE",
      handoffs: [{ to: "reply", mode: "required" }]
    }),
    stage({ id: "reply", name: "Writer", kind: "reply", after: ["gm"] })
  ]
}

const servers = (handler: (request: Recorded, res: ServerResponse) => void, text: string) =>
  Effect.gen(function* () {
    const mock = yield* Effect.acquireRelease(
      Effect.promise(() => startMockProvider(handler)),
      (m) => Effect.promise(() => m.close())
    )
    const big = yield* Effect.acquireRelease(
      Effect.promise(() => startFakeMcpServer({ tools: [fakeTool("dump")] })),
      (server) => Effect.promise(() => server.close())
    )
    big.state.call = async () => ({ content: [{ type: "text", text }] })
    const api = yield* client()
    const created = yield* api.CreateMcpConnection({
      settings: { name: "Big", about: "", transport: "streamable-http", url: big.streamableUrl, timeoutS: 30 }
    })
    assert.isTrue(created.check.ok, created.check.detail)
    return { mock, api, mcp: created.connection.id }
  })
const model = { context: 200_000, tools: true } as const

describe("the id a model knows a call by", () => {
  it("is the part a Responses wire shows, and the whole id on any other", () => {
    const calls = [...turn(RESPONSES, ["call_1|fc_1", "a", ""]), ...turn("openai-completions", ["x|y", "a", ""])]
    assert.strictEqual(nameOfCall(calls, "call_1|fc_1"), "call_1")
    assert.deepStrictEqual(callsNamed(calls, "call_1"), ["call_1|fc_1"])
    assert.deepStrictEqual(callsNamed(calls, "call_1|fc_1"), ["call_1|fc_1"])
    assert.strictEqual(nameOfCall(calls, "x|y"), "x|y")
    assert.deepStrictEqual(callsNamed(calls, "x|y"), ["x|y"])
    // Neither another API's id, nor an item id, nor a lookalike is an alias.
    for (const id of ["x", "y", "fc_1", "call", "call_1|", "call_1|fc_2", "CALL_1", ""])
      assert.deepStrictEqual(callsNamed(calls, id), [], id)
  })

  it("is the whole id where the short one could mean another call", () => {
    const shared = turn(RESPONSES, ["call_1|fc_1", "a", ""], ["call_1|fc_2", "a", ""])
    assert.deepStrictEqual(callsNamed(shared, "call_1"), ["call_1|fc_1", "call_1|fc_2"])
    assert.strictEqual(nameOfCall(shared, "call_1|fc_2"), "call_1|fc_2")
    // An exact id always means its own call, also after a model switch.
    const switched = [...turn("openai-completions", ["call_1", "a", ""]), ...turn(RESPONSES, ["call_1|fc_1", "a", ""])]
    assert.deepStrictEqual(callsNamed(switched, "call_1"), ["call_1"])
    assert.strictEqual(nameOfCall(switched, "call_1|fc_1"), "call_1|fc_1")
    assert.strictEqual(nameOfCall(switched, "call_1"), "call_1")
  })
})

describe("read_result", () => {
  const read = (messages: ReadonlyArray<AgentMessage>, call: string) =>
    Effect.runPromise(
      readResultTool.execute(
        { offer: { tools: [{ name: "mcp_x", mcp: {} }] }, transcript: () => messages } as unknown as ToolContext,
        { call }
      )
    )

  it("refuses an id two calls share, and reads each by its whole id", async () => {
    const messages = turn(
      RESPONSES,
      ["call_1|fc_1", "mcp_x", toolData("first words")],
      ["call_1|fc_2", "mcp_x", toolData("second words")]
    )
    const refused = await read(messages, "call_1")
    assert.isTrue(refused.isError)
    assert.include(refused.text, 'Use the whole id: "call_1|fc_1" or "call_1|fc_2".')
    assert.notInclude(refused.text, "words")
    assert.include((await read(messages, "call_1|fc_2")).text, "second words")
    assert.include(
      storyMcpResultPage("x".repeat(20_000), nameOfCall(messages, "call_1|fc_2")),
      'read_result with call "call_1|fc_2" and offset='
    )
  })

  it("still reads only a server's results", async () => {
    const messages = turn(RESPONSES, ["call_1|fc_1", "roll_dice", "1d20 = 4"])
    const refused = await read(messages, "call_1")
    assert.isTrue(refused.isError)
    assert.notInclude(refused.text, "1d20")
  })

  it.live("pages a long MCP result by the id a Responses request shows", () =>
    Effect.gen(function* () {
      const whole = Array.from({ length: 1500 }, (_, i) => `line ${i} of the archive`).join("\n")
      let offset = 0
      const { mock, api, mcp } = yield* servers((request, res) => {
        const outputs = outputsOf(request)
        if (outputs.length === 0) return respond(res, [{ id: "call_1", name: "mcp_big_dump", args: {} }])
        if (outputs.length > 1) return respond(res, "Mira writes it down.")
        // The model does as the notice says.
        const notice = /read_result with call \\?"([^"\\]+)\\?" and offset=(\d+)/.exec(
          JSON.stringify(outputs[0]!.output)
        )
        offset = Number(notice?.[2])
        respond(res, [{ id: "call_2", name: "read_result", args: { call: notice?.[1] ?? "none", offset } }])
      }, whole)
      yield* api.SetMcpUse({ connectionId: mcp, stories: true })
      const { version } = yield* generateReply(api, {
        connection: { kind: RESPONSES, baseUrl: `${mock.url}/v1`, apiKey: "made-up-for-tests-0000" },
        model,
        state: [
          { key: "agent.enabled", value: { on: true } },
          { key: "agent.tools", value: { tools: [] } },
          { key: "output.contract", value: "both" }
        ]
      })
      assert.strictEqual(version.status, "complete", JSON.stringify(version))
      const first = resultOf(mock.requests(), "call_1")
      assert.include(first, `read_result with call "call_1" and offset=${offset} continues it.`)
      assert.isAbove(offset, 0)
      const page = resultOf(mock.requests(), "call_2")
      assert.include(page, `&quot;offset&quot;:${offset}`)
      assert.include(page, `<tool_data>\n${whole.slice(offset, offset + 200)}`)
      // The run keeps the whole id, and each request shows the same first page.
      const kept = JSON.stringify(yield* api.GetRunTranscript({ versionId: version.id as VersionId }))
      assert.include(kept, "call_1|fc_call_1")
      const pages = mock
        .requests()
        .flatMap(outputsOf)
        .filter((item) => item.call_id === "call_1")
      assert.isAbove(pages.length, 1)
      assert.lengthOf(new Set(pages.map((item) => JSON.stringify(item.output))), 1)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("include_call_ids", () => {
  const plan = planWorkflowStages(twoStages)
  const handoff = (
    messages: ReadonlyArray<AgentMessage>,
    includeCallIds: ReadonlyArray<string>,
    more: Partial<CompletedStageResult> = {}
  ) =>
    buildIncomingHandoffs(
      plan.byId["reply"]!,
      new Map([
        [
          "gm",
          {
            stageId: "gm",
            stageName: "Game Master",
            stageKind: "stage",
            includeAutoSummary: true,
            handoff: { briefs: { reply: "Go on." }, includeCallIds },
            messages,
            tools: [],
            steps: [],
            outboundHandoffs: plan.byId["gm"]!.outboundHandoffs,
            ...more
          }
        ]
      ])
    )
  const times = (text: string, part: string) => text.split(part).length - 1

  it("hands on a Responses result once, by either form of its id", () => {
    const messages = turn(RESPONSES, ["call_1|fc_1", "lookup", "The gate is oak."], ["call_2|fc_2", "lookup", "SECRET"])
    for (const ids of [["call_1"], ["call_1|fc_1"], ["call_1", " call_1|fc_1 "]]) {
      const text = handoff(messages, ids)
      assert.strictEqual(times(text, "The gate is oak."), 1, ids.join())
      assert.notInclude(text, "SECRET")
    }
  })

  it("hands on nothing for an id two calls share, or that only another API's id begins with", () => {
    const shared = turn(RESPONSES, ["call_1|fc_1", "lookup", "SECRET_A"], ["call_1|fc_2", "lookup", "SECRET_B"])
    assert.notInclude(handoff(shared, ["call_1"]), "SECRET")
    const one = handoff(shared, ["call_1|fc_2"])
    assert.include(one, "SECRET_B")
    assert.notInclude(one, "SECRET_A")
    assert.notInclude(handoff(turn("openai-completions", ["x|y", "lookup", "SECRET"]), ["x"]), "SECRET")
  })

  it("keeps a script's own calls exact beside the outer call's short id", () => {
    const child = (callId: string, text: string) => ({
      callId,
      tool: "lookup",
      status: "completed" as const,
      args: {},
      changed: false,
      state: [],
      attached: null,
      saved: null,
      output: { text },
      truncated: false,
      error: null
    })
    const id = `${SCRIPT_CALL_PREFIX}1`
    const scripts = [
      {
        outerCallId: "call_1|fc_1",
        scope: "gm",
        hiddenRoll: false,
        calls: [child(id, "The bridge is out."), child(`${id}|2`, "SECRET")]
      }
    ]
    const messages = turn(RESPONSES, ["call_1|fc_1", "run_js", "Outer words."])
    const nested = handoff(messages, [id], { scripts })
    assert.include(nested, "The bridge is out.")
    assert.notInclude(nested, "Outer words.")
    assert.notInclude(nested, "SECRET")
    const outer = handoff(messages, ["call_1"], { scripts })
    assert.include(outer, "Outer words.")
    assert.notInclude(outer, "The bridge is out.")
  })

  it.live("a stage on Responses hands on the MCP result it chose by the id it was shown", () =>
    Effect.gen(function* () {
      const whole = `The gate is oak. ${"sample ".repeat(2600)}END_OF_RESULT`
      const { mock, api, mcp } = yield* servers((request, res) => {
        if (!JSON.stringify(request.body).includes("SYNTHETIC_GM_STAGE")) return respond(res, "Mira nods.")
        const [first] = outputsOf(request)
        respond(res, [
          first
            ? { id: "call_2", name: "finish_stage", args: { brief: "Go on.", include_call_ids: [first.call_id] } }
            : { id: "call_1", name: "mcp_big_dump", args: {} }
        ])
      }, whole)
      const workflow = yield* api.CreateWorkflow({ label: "Synthetic", doc: twoStages })
      const { version } = yield* generateReply(api, {
        connection: { kind: RESPONSES, baseUrl: `${mock.url}/v1`, apiKey: "made-up-for-tests-0000" },
        model,
        before: (chat) =>
          Effect.gen(function* () {
            const connection = (yield* api.ListConnections())[0]!.id
            const picked = (yield* api.ListModels({ connectionId: connection, includeHidden: false }))[0]!.id
            yield* api.SetSlotModelBinding({
              scopeKey: slotScopeKey(workflow.id, "builtin", "model", "agent"),
              picks: [formatModelSlotPick({ connection, model: picked })]
            })
            yield* api.SetSlotToolBinding({
              scopeKey: slotScopeKey(workflow.id, "builtin", "tool", "research"),
              items: [{ kind: "mcp_server", connectionId: mcp }]
            })
            yield* api.ChangeCast({
              chatId: chat.id,
              forkId: chat.currentForkId,
              slotId: chat.activeLeafSlotId,
              change: { _tag: "Workflow", ref: workflow.id }
            })
          })
      })
      assert.strictEqual(version.status, "complete", JSON.stringify(version))
      assert.include(resultOf(mock.requests(), "call_1"), 'read_result with call "call_1"')
      const writer = JSON.stringify(mock.requests().at(-1)!.body)
      assert.notInclude(writer, "SYNTHETIC_GM_STAGE")
      assert.include(writer, "Retrieved references:")
      assert.strictEqual(times(writer, "The gate is oak."), 1)
      // The whole result, not the first page its own model was shown.
      assert.include(writer, "END_OF_RESULT")
      assert.include(writer, "Go on.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
