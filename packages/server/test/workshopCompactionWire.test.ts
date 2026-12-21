// Exercise pi's actual provider serializers; onPayload stops every request before transport.
import { workshopHistory } from "../src/agent/workshopHistory.ts"
import { assert, it } from "@effect/vitest"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { normalizeContext, type Api, type Model, type Tool } from "@earendil-works/pi-ai"
import { activeRunSummaries, compactionBoundaries } from "../src/agent/compaction.ts"
import { liveSuffix } from "../src/agent/messages.ts"
import { forTarget, rolloutRequest } from "../src/agent/wire.ts"

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}
const tools: Tool[] = ["load_skill", "read_card", "edit_card"].map((name) => ({
  name,
  description: name,
  parameters: { type: "object", properties: {} }
})) as Tool[]

for (const api of ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const)
  for (const deepseek of api === "openai-completions" ? [false, true] : [false])
    it(`keeps complete pairs after compaction on ${deepseek ? "DeepSeek" : api}`, async () => {
      const provider = deepseek
        ? "deepseek"
        : api === "anthropic-messages"
          ? "anthropic"
          : api === "google-generative-ai"
            ? "google"
            : "openai"
      const model: Model<Api> = {
        id: api === "google-generative-ai" ? "gemini-2.5-pro" : "synthetic",
        name: "Synthetic",
        api,
        provider,
        baseUrl: "http://127.0.0.1:1",
        input: ["text"],
        reasoning: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32768,
        maxTokens: 1024
      }
      const turn = (id: string, name: string): AgentMessage => ({
        role: "assistant",
        api,
        provider,
        model: model.id,
        stopReason: "toolUse",
        usage,
        timestamp: 0,
        content: [
          ...(deepseek
            ? [
                {
                  type: "thinking" as const,
                  thinking: "Check the saved result.",
                  thinkingSignature: "reasoning_content"
                }
              ]
            : []),
          { type: "toolCall", id, name, arguments: {} }
        ]
      })
      const result = (id: string, name: string, denied = false): AgentMessage => ({
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        isError: denied,
        timestamp: 0,
        content: [
          { type: "text", text: denied ? "User declined. No change was made." : "Read keeper card id card-7." }
        ],
        details: name === "load_skill" ? { loaded: ["edit_card"], sentText: "paged loader" } : null
      })
      const messages: AgentMessage[] = [
        { role: "rpRequest", timestamp: 0 },
        turn("load", "load_skill"),
        result("load", "load_skill"),
        turn("old", "read_card"),
        result("old", "read_card"),
        turn("declined", "edit_card"),
        result("declined", "edit_card", true),
        {
          role: "rpCompaction",
          id: "notes",
          from: 1,
          through: 5,
          content: "Read card-7; loaded editing. No permission granted.",
          timestamp: 0
        }
      ]
      const rebuilt = JSON.stringify(workshopHistory(messages, "version"))
      assert.include(rebuilt, "paged loader")
      assert.notInclude(rebuilt, "sentText")
      assert.notInclude(rebuilt, '"old"')
      const pending = [...messages, turn("pending", "edit_card")]
      assert.notInclude(compactionBoundaries(pending, 1), pending.length)
      assert.include(JSON.stringify(liveSuffix(pending)), '"id":"pending"')
      assert.lengthOf(activeRunSummaries(messages), 1)
      const target = { api, key: model.id, kind: deepseek ? "deepseek" : provider, provider }
      const suffix = forTarget(liveSuffix(messages), target)
      const wire = rolloutRequest(
        { context: { messages: [] }, payload: { messages: [] }, breakpoints: [] } as never,
        api,
        suffix,
        tools,
        { replayReasoning: true, reasoningTarget: target as never }
      )
      let payload: unknown
      const adapter = await import(`@earendil-works/pi-ai/api/${api}`)
      const stream = adapter.streamSimple(model, normalizeContext(wire.context), {
        apiKey: "synthetic-key",
        onPayload: (body: unknown) => {
          payload = api === "openai-completions" ? { ...(body as object), messages: wire.payload.messages } : body
          throw new Error("Captured before transport")
        },
        ...(api === "google-generative-ai"
          ? {}
          : {
              fetch: () => {
                throw new Error("Must not send")
              }
            })
      })
      await stream.result()
      assert.isDefined(payload)
      const sent = JSON.stringify(payload)
      assert.include(sent, "card-7")
      assert.include(sent, "paged loader")
      assert.include(sent, "User declined. No change was made.")
      assert.notInclude(sent, '"old"')
      const calls: string[] = [],
        results: string[] = []
      const walk = (value: unknown): void => {
        if (!value || typeof value !== "object") return
        const v = value as Record<string, unknown>
        if (v.type === "tool_use") calls.push(String(v.id))
        if (v.type === "tool_result") results.push(String(v.tool_use_id))
        if (v.type === "function_call") calls.push(String(v.call_id))
        if (v.type === "function_call_output") results.push(String(v.call_id))
        if (v.type === "function" && typeof v.id === "string") calls.push(v.id)
        if (v.role === "tool") results.push(String(v.tool_call_id))
        if (v.functionCall) calls.push(String((v.functionCall as { name: string }).name))
        if (v.functionResponse) results.push(String((v.functionResponse as { name: string }).name))
        for (const part of Object.values(v)) walk(part)
      }
      walk(payload)
      assert.lengthOf(calls, 2)
      assert.deepStrictEqual(results.toSorted(), calls.toSorted())
      if (deepseek) {
        const turns = (payload as { messages: Record<string, unknown>[] }).messages.filter((m) => m.tool_calls)
        assert.strictEqual(turns[0]!.reasoning_content, "")
        assert.strictEqual(turns[1]!.reasoning_content, "Check the saved result.")
      }
    })

for (const [api, provider, id] of [
  ["openai-responses", "openai", "gpt-5.4"],
  ["anthropic-messages", "anthropic", "claude-sonnet-4-6"],
  ["google-generative-ai", "google", "gemini-3-pro-preview"]
] as const)
  it(`${api} keeps signed parallel exchanges and their pages across reconstruction`, async () => {
    const model: Model<Api> = {
      api,
      provider,
      id,
      name: "Synthetic",
      baseUrl: "http://127.0.0.1:1",
      input: ["text"],
      reasoning: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
      maxTokens: 1024
    }
    const meta = { role: "assistant", api, provider, model: id, usage, timestamp: 0 } as const
    const signed = "c2lnbmVkLWNhbGw="
    const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque_reasoning" }
    const prose = (text: string, phase: string) => ({
      type: "text" as const,
      text,
      ...(provider === "openai" ? { textSignature: JSON.stringify({ v: 1, id: "msg_" + phase, phase }) } : {})
    })
    const messages: AgentMessage[] = [
      { role: "rpRequest", timestamp: 0 },
      {
        ...meta,
        stopReason: "toolUse",
        content: [
          {
            type: "thinking",
            thinking: "Inspect both.",
            thinkingSignature: provider === "openai" ? JSON.stringify(reasoning) : signed
          },
          prose("Checking.", "commentary"),
          {
            type: "toolCall",
            id: "a",
            name: "read_card",
            arguments: {},
            ...(provider === "google" ? { thoughtSignature: signed } : {})
          },
          { type: "toolCall", id: "b", name: "edit_card", arguments: {} }
        ]
      },
      ...["a", "b"].map((call, i): AgentMessage => ({
        role: "toolResult",
        toolCallId: call,
        toolName: i ? "edit_card" : "read_card",
        isError: i === 1,
        timestamp: 0,
        content: [{ type: "text", text: "archived-only" }],
        details: { sentText: "page_" + call, internal: "out-of-band" }
      })),
      { ...meta, stopReason: "stop", content: [prose("Complete.", "final_answer")] }
    ]
    const saved = structuredClone(messages)
    const trace = workshopHistory(saved, "version")
    assert.notInclude(JSON.stringify(trace), "out-of-band")
    const adapter = await import(`@earendil-works/pi-ai/api/${api}`)
    const serialize = async (history: ReturnType<typeof liveSuffix>) => {
      let payload: unknown
      const stream = adapter.streamSimple(
        model,
        normalizeContext({ messages: [{ role: "user", content: "Check", timestamp: 0 }, ...history], tools }),
        {
          apiKey: "synthetic",
          onPayload: (body: unknown) => {
            payload = body
            throw new Error("Captured before transport")
          },
          ...(provider === "google"
            ? {}
            : {
                fetch: () => {
                  throw new Error("Must not send")
                }
              })
        }
      )
      await stream.result()
      assert.isDefined(payload)
      return payload
    }
    const rebuilt = await serialize([...trace])
    assert.deepStrictEqual(rebuilt, await serialize(liveSuffix(messages)))
    const sent = JSON.stringify(rebuilt)
    assert.notInclude(sent, "archived-only")
    assert.match(sent, /page_a.*page_b/)
    if (provider === "openai") assert.match(sent, /opaque_reasoning.*commentary.*page_b.*final_answer/)
    if (provider === "google") assert.match(sent, /functionCall.*c2lnbmVkLWNhbGw=.*functionCall/)
    if (provider === "anthropic") {
      assert.include(sent, signed)
      const turns = (rebuilt as { messages: { role: string; content: { type: string }[] }[] }).messages
      assert.deepStrictEqual(
        turns.find((m) => m.role === "user" && m.content[0]?.type === "tool_result")?.content.map((p) => p.type),
        ["tool_result", "tool_result"]
      )
    }
    const stripped = JSON.stringify(await serialize(forTarget(trace, { api, provider, key: id }, true)))
    assert.notInclude(stripped, "opaque_reasoning")
    assert.notInclude(stripped, signed)
    if (provider === "openai") assert.match(stripped, /commentary.*page_b.*final_answer/)
    const switched = JSON.stringify(
      forTarget(
        trace,
        provider === "google"
          ? { api: "anthropic-messages", provider: "anthropic", key: "claude-sonnet-4-6" }
          : { api: "google-generative-ai", provider: "google", key: "gemini-3-pro-preview" }
      )
    )
    assert.match(switched, /page_a.*page_b/)
    for (const confidential of [signed, "opaque_reasoning", "archived-only", "out-of-band", "textSignature"])
      assert.notInclude(switched, confidential)
    assert.deepStrictEqual(saved, messages)
  })

it("pages only the first text block and keeps accompanying images and notices", () => {
  const attachment = { type: "image" as const, data: "AA==", mimeType: "image/png" }
  const notice = { type: "text" as const, text: "One more image omitted." }
  const messages: AgentMessage[] = [
    { role: "rpRequest", timestamp: 0 },
    {
      role: "assistant",
      api: "openai-responses",
      provider: "openai",
      model: "synthetic",
      stopReason: "toolUse",
      usage,
      timestamp: 0,
      content: [{ type: "toolCall", id: "x", name: "inspect_image", arguments: {} }]
    },
    {
      role: "toolResult",
      toolCallId: "x",
      toolName: "inspect_image",
      timestamp: 0,
      isError: false,
      content: [{ type: "text", text: "archived" }, attachment, notice],
      details: { sentText: "short" }
    }
  ]
  for (const trace of [liveSuffix(messages), workshopHistory(messages, "version")])
    assert.deepStrictEqual(trace.at(-1)?.content, [{ type: "text", text: "short" }, attachment, notice])
})
