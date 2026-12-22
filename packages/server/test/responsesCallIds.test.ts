// Call ids a model gives back (spec/JAVASCRIPT.md §§4, 7). A Responses call is kept as
// `<call_id>|<item id>` while its model is shown `call_id` alone, and pi-ai rewrites the ids of
// another model's turns, so `read_result`, its notice and a stage's `include_call_ids` go by what
// a request showed. Scripted providers and a local fake MCP server only.
import type { ServerResponse } from "node:http"
import { assert, describe, it } from "@effect/vitest"
import { builtinModelSlot, builtinPresetSlot, builtinToolSlot, slotScopeKey } from "@dreamspan/shared/builtins/slots.ts"
import type { VersionId } from "@dreamspan/shared/chat.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { RUN_JS, SCRIPT_CALL_PREFIX } from "@dreamspan/shared/scriptJournal.ts"
import { formatModelSlotPick, planWorkflowStages } from "@dreamspan/shared/workflowResolution.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { Message } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import { stream as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages"
import { convertMessages as googleMessages } from "@earendil-works/pi-ai/api/google-shared"
import { stream as responsesStream } from "@earendil-works/pi-ai/api/openai-responses"
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript"
import { callsNamed, nameOfCall, type ServingModel, wireCallId } from "../src/agent/callIdentity.ts"
import { completionsMessage } from "../src/agent/wire.ts"
import { toolData } from "../src/agent/toolData.ts"
import type { ToolContext } from "../src/agent/tools.ts"
import { readResultTool, storyMcpResultPage } from "../src/agent/tools/mcp.ts"
import { buildIncomingHandoffs, type CompletedStageResult } from "../src/agent/workflowEngine.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { fakeTool, startFakeMcpServer } from "./support/fakeMcpServer.ts"
import { generateReply } from "./support/generation.ts"
import { anthropicChunks, anthropicSse, type Recorded, sse, startMockProvider } from "./support/mockProvider.ts"

interface Call {
  readonly id: string
  /** The item id; by default one made from `id`. */
  readonly item?: string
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
          id: call.item ?? `fc_${call.id}`,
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

const turn = (
  from: string | ServingModel,
  ...calls: ReadonlyArray<readonly [id: string, name: string, text: string]>
) =>
  [
    {
      role: "assistant",
      ...(typeof from === "string" ? { api: from } : from),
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
const GPT: ServingModel = { api: RESPONSES, provider: "openai", model: "gpt" }
const ROUTED: ServingModel = { api: RESPONSES, provider: "openrouter", model: "gpt" }
const BEDROCK: ServingModel = { api: RESPONSES, provider: "amazon-bedrock", model: "gpt" }
const KIMI: ServingModel = { api: "openai-completions", provider: "openrouter", model: "kimi" }
const CLAUDE: ServingModel = { api: "anthropic-messages", provider: "anthropic", model: "claude" }
const GEMINI: ServingModel = { api: "google-generative-ai", provider: "google", model: "gemini-3-pro" }
/** A turn of `from` that calls nothing: the model that reads the calls before it. */
const reads = (from: ServingModel) => turn(from)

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
    const made = turn(RESPONSES, ["call_1|fc_1", "a", ""])
    const calls = [...made, ...turn("openai-completions", ["x|y", "a", ""])]
    assert.strictEqual(nameOfCall(made, "call_1|fc_1"), "call_1")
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
  })

  it("is what each API's own conversion sends, for its own turns and another model's", async () => {
    const ids = [
      "call_1|fc_1",
      "functions.lookup:0",
      "functions.lookup:0|fc_1",
      `${"a".repeat(70)}|fc_1`,
      `${"b".repeat(62)}|fc_1`,
      "ends_._|fc_1",
      "toolu_1"
    ]
    const idsIn = (value: unknown): Array<string> =>
      Array.isArray(value)
        ? value.flatMap(idsIn)
        : typeof value === "object" && value !== null
          ? Object.entries(value).flatMap(([key, v]) =>
              ["call_id", "tool_use_id", "tool_call_id"].includes(key) ? [String(v)] : idsIn(v)
            )
          : []
    const sent = async (to: ServingModel, messages: ReadonlyArray<Message>): Promise<unknown> => {
      const model = { ...to, id: to.model, input: ["text"], cost: {}, maxTokens: 100, baseUrl: "http://127.0.0.1:9" }
      if (to.api === KIMI.api) return messages.map((m) => completionsMessage(m))
      if (to.api === GEMINI.api)
        return googleMessages(model as never, normalizeContext({ messages: [...messages] })).flatMap((c) =>
          (c.parts ?? []).flatMap((p) => (p.functionResponse ? [{ call_id: p.functionResponse.id }] : []))
        )
      let payload: unknown
      const run = to.api === CLAUDE.api ? anthropicStream : responsesStream
      // The request is stopped once it is built: nothing is sent.
      const events = run(model as never, normalizeContext({ messages: [...messages] }), {
        apiKey: "made-up-for-tests-0000",
        maxRetries: 0,
        onPayload: (built: unknown) => {
          payload = built
          throw new Error("built")
        }
      } as never)
      await events.result()
      return payload
    }
    for (const to of [GPT, ROUTED, BEDROCK, KIMI, CLAUDE, GEMINI])
      for (const from of [to, GPT, KIMI, { ...GPT, model: "gpt-older" }])
        for (const id of ids) {
          const wire = idsIn(await sent(to, turn(from, [id, "lookup", "x"]) as unknown as ReadonlyArray<Message>))
          assert.isAbove(wire.length, 0, `${to.provider} ${to.api}`)
          assert.deepStrictEqual(
            [...new Set(wire)],
            [wireCallId(id, from, to)],
            `${id} from ${from.api}/${from.provider}/${from.model} to ${to.api}/${to.provider}`
          )
        }
  })

  it("is found by what the model after a switch was shown, and by earlier names", () => {
    const long = `call_${"x".repeat(80)}`
    for (const [from, id, to, shown] of [
      [GPT, "call_1|fc_1", CLAUDE, "call_1_fc_1"],
      [GPT, `${long}|fc_1`, CLAUDE, long.slice(0, 64)],
      [KIMI, "functions.lookup:0", GPT, "functions_lookup_0"],
      [KIMI, "functions.lookup:0", CLAUDE, "functions_lookup_0"],
      [ROUTED, "functions.lookup:0|fc_1", GPT, "functions_lookup_0"],
      [GPT, "call_1|fc_1", ROUTED, "call_1_fc_1"],
      [GPT, "call_1|fc_1", KIMI, "call_1|fc_1"]
    ] as const) {
      const made = turn(from, [id, "a", ""])
      const calls = [...made, ...reads(to)]
      assert.strictEqual(nameOfCall(calls, id), shown)
      assert.strictEqual(nameOfCall(made, id, to), shown, "for the next request, before its turn")
      // The name its own model was given stands in notices and earlier arguments.
      for (const name of [shown, id, nameOfCall(made, id)]) assert.deepStrictEqual(callsNamed(calls, name), [id], name)
    }
    // Not what a model that never read it would have been shown.
    assert.deepStrictEqual(callsNamed(turn(GPT, ["call_1|fc_1", "a", ""]), "call_1_fc_1"), [])
    assert.deepStrictEqual(callsNamed([...reads(CLAUDE), ...turn(GPT, ["call_1|fc_1", "a", ""])], "call_1_fc_1"), [])
  })

  it("is refused where two calls share it, also when one has exactly that id", () => {
    const switched = [...turn(KIMI, ["call_1", "a", ""]), ...turn(GPT, ["call_1|fc_1", "a", ""])]
    assert.deepStrictEqual(callsNamed(switched, "call_1"), ["call_1", "call_1|fc_1"])
    assert.deepStrictEqual(callsNamed(switched, "call_1|fc_1"), ["call_1|fc_1"])
    assert.strictEqual(nameOfCall(switched, "call_1|fc_1"), "call_1|fc_1")
    // Two ids alike in the 64 characters Anthropic takes.
    const [one, two] = ["1", "2"].map((n) => `${"a".repeat(70)}|fc_${n}`) as [string, string]
    const cut = [...turn(GPT, [one, "a", ""], [two, "a", ""]), ...reads(CLAUDE)]
    assert.deepStrictEqual(callsNamed(cut, "a".repeat(64)), [one, two])
    assert.deepStrictEqual(callsNamed(cut, two), [two])
  })

  it("never makes a script's own id of another", () => {
    const id = `${SCRIPT_CALL_PREFIX.slice(0, -1)}.1`
    const calls = [...turn(KIMI, [id, "a", ""]), ...reads(CLAUDE)]
    assert.strictEqual(wireCallId(id, KIMI, CLAUDE), `${SCRIPT_CALL_PREFIX}1`)
    assert.deepStrictEqual(callsNamed(calls, `${SCRIPT_CALL_PREFIX}1`), [])
    assert.strictEqual(nameOfCall(calls, id), id)
  })
})

describe("read_result", () => {
  const read = (messages: ReadonlyArray<AgentMessage>, call: string) =>
    Effect.runPromise(
      readResultTool.execute(
        {
          offer: { tools: [{ name: "mcp_x", mcp: {} }, { name: RUN_JS }] },
          transcript: () => messages
        } as unknown as ToolContext,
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

  it("reads a script's result by the short id a Responses request shows, or as a later model is shown it", async () => {
    const long = turn(GPT, ["call_1|fc_1", RUN_JS, toolData(`script words ${"x".repeat(20_000)}`)])
    const page = await read(long, "call_1")
    assert.isUndefined(page.isError)
    assert.include(page.text, "script words")
    assert.include(page.text, 'read_result with call "call_1" and offset=')
    assert.include((await read([...long, ...reads(CLAUDE)], "call_1_fc_1")).text, "script words")
  })

  it("never picks the older of two calls that share an id, and says which has none of its own", async () => {
    const messages = [
      ...turn(KIMI, ["call_1", "mcp_x", toolData("older words")]),
      ...turn(GPT, ["call_1|fc_1", RUN_JS, toolData("newer words")])
    ]
    const refused = await read(messages, "call_1")
    assert.isTrue(refused.isError)
    assert.strictEqual(
      refused.text,
      'More than one call here goes by the id "call_1". Use the whole id: "call_1|fc_1". Any other can\'t be told apart by id.'
    )
    assert.include((await read(messages, "call_1|fc_1")).text, "newer words")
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

describe("a run that falls back to another provider", () => {
  it.live("reads on by the id the new model is shown", () =>
    Effect.gen(function* () {
      const whole = Array.from({ length: 1500 }, (_, i) => `line ${i} of the archive`).join("\n")
      const shown: Array<string> = []
      const { mock, api, mcp } = yield* servers((request, res) => {
        if (request.path.includes("/messages")) {
          const blocks = (request.body as { messages: ReadonlyArray<{ content: unknown }> }).messages
            .flatMap((m) => (Array.isArray(m.content) ? (m.content as ReadonlyArray<Record<string, unknown>>) : []))
            .filter((block) => block["type"] === "tool_result")
          if (blocks.length > 1) {
            shown.push(JSON.stringify(blocks[1]))
            return anthropicSse(res, anthropicChunks())
          }
          const id = String(blocks[0]?.["tool_use_id"])
          shown.push(id)
          return anthropicSse(
            res,
            anthropicChunks({ id: "toolu_1", name: "read_result", input: { call: id, offset: 20_000 } })
          )
        }
        if (outputsOf(request).length === 0) return respond(res, [{ id: "call_1", name: "mcp_big_dump", args: {} }])
        // An empty reply counts as a refusal, and the run goes on with the fallback.
        respond(res, "")
      }, whole)
      yield* api.SetMcpUse({ connectionId: mcp, stories: true })
      const claude = yield* api.CreateConnection({
        kind: "anthropic",
        settings: {
          name: "Fallback",
          baseUrl: mock.url,
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        },
        apiKey: "made-up-for-tests-0000"
      })
      const fallback = yield* api.AddUserModel({
        connectionId: claude.id,
        key: "claude-sonnet-4-5",
        overrides: { context: 200_000, tools: true }
      })
      yield* api.SetRefusalRetrySettings({
        patch: {
          _tag: "Kind",
          kind: "rp",
          config: {
            enabled: true,
            primaryRetries: 0,
            fallbacks: [{ connection: claude.id, model: fallback.id, attempts: 1 }],
            softRefusal: { enabled: false, detector: null, threshold: 0.75, maxTokens: null }
          }
        }
      })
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
      assert.strictEqual(shown[0], "call_1_fc_call_1")
      // From the line the offset falls in, past its newline.
      assert.include(shown[1]!, whole.slice(20_002, 20_020))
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

  it("goes by the id a later model was shown, and not by one two calls share", () => {
    const made = turn(GPT, ["call_1|fc_1", "lookup", "The gate is oak."])
    assert.include(handoff([...made, ...reads(CLAUDE)], ["call_1_fc_1"]), "The gate is oak.")
    assert.notInclude(handoff(made, ["call_1_fc_1"]), "The gate is oak.")
    const both = [...turn(KIMI, ["call_1", "lookup", "OLDER"]), ...made]
    const text = handoff(both, ["call_1"])
    assert.notInclude(text, "OLDER")
    assert.notInclude(text, "The gate is oak.")
    assert.include(text, "Go on.")
    assert.include(handoff(both, ["call_1|fc_1"]), "The gate is oak.")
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
        usedMap: false,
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

  /** A story whose GM stage and Writer answer through `handler`; the GM has a server whose tool gives `text`. */
  const story = (handler: (request: Recorded, res: ServerResponse) => void, text: string) =>
    Effect.gen(function* () {
      const { mock, api, mcp } = yield* servers(handler, text)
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
      const writer = JSON.stringify(mock.requests().at(-1)!.body)
      assert.notInclude(writer, "SYNTHETIC_GM_STAGE")
      return { mock, writer }
    })
  const isGm = (request: Recorded) => JSON.stringify(request.body).includes("SYNTHETIC_GM_STAGE")
  const finish = (id: string, ...include_call_ids: ReadonlyArray<string>) => ({
    id,
    name: "finish_stage",
    args: { brief: "Go on.", include_call_ids }
  })

  it.live("a stage on Responses hands on the MCP result it chose by the id it was shown", () =>
    Effect.gen(function* () {
      const whole = `The gate is oak. ${"sample ".repeat(2600)}END_OF_RESULT`
      const { mock, writer } = yield* story((request, res) => {
        if (!isGm(request)) return respond(res, "Mira nods.")
        const [first] = outputsOf(request)
        respond(res, [first ? finish("call_2", first.call_id!) : { id: "call_1", name: "mcp_big_dump", args: {} }])
      }, whole)
      assert.include(resultOf(mock.requests(), "call_1"), 'read_result with call "call_1"')
      assert.include(writer, "Retrieved references:")
      assert.strictEqual(times(writer, "The gate is oak."), 1)
      // The whole result, not the first page its own model was shown.
      assert.include(writer, "END_OF_RESULT")
      assert.include(writer, "Go on.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  for (const [does, then, handed] of [
    ["corrects an id two calls share", (id: string) => [finish("call_3", id)], 1],
    ["may insist, and hands on no result", () => [finish("call_3", "call_1")], 0],
    ["may just stop, and its brief stands", () => "All done here.", 0]
  ] as const)
    it.live(`a stage ${does}`, () =>
      Effect.gen(function* () {
        const { mock, writer } = yield* story((request, res) => {
          if (!isGm(request)) return respond(res, "Mira nods.")
          const outputs = outputsOf(request)
          // A server that starts its call ids over in each answer.
          if (outputs.length < 2)
            return respond(res, [{ id: "call_1", item: `fc_${outputs.length}`, name: "mcp_big_dump", args: {} }])
          if (outputs.length === 2) return respond(res, [finish("call_2", "call_1", "never_made")])
          respond(res, then(/"(call_1\|fc_1)"/.exec(String(outputs[2]!.output))?.[1] ?? "none"))
        }, "The gate is oak.")
        const refused = resultOf(mock.requests(), "call_2")
        assert.include(refused, 'Use the whole id: "call_1|fc_0" or "call_1|fc_1".')
        // An unknown id is still passed over in silence.
        assert.notInclude(refused, "never_made")
        assert.lengthOf(mock.requests().filter(isGm), 4)
        assert.strictEqual(times(writer, "The gate is oak."), handed)
        assert.include(writer, "Go on.")
        assert.notInclude(writer, "All done here.")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
    )
})
