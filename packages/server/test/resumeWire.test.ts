// A run's suffix on the wire when it goes on (spec/AGENTIC.md §12.3): on the same model, and on
// another one, with DeepSeek's documented rule that a replayed tool-call turn in thinking mode
// carries `reasoning_content` (a 400 otherwise). Synthetic; no provider is contacted.
import { describe, expect, it } from "vitest"
import type { AssistantMessage, Message } from "@earendil-works/pi-ai"
import type { AssembledRequest, ModelInput } from "../src/assembler/types.ts"
import { providerRequest, rolloutPrefix, type ProviderRequest } from "../src/assembler/wire.ts"
import { budgetTokens } from "@dreamspan/shared/imageTokens.ts"
import { hasImageBlocks, limitImages } from "../src/providers/images.ts"
import { rolloutBudget } from "../src/agent/rolloutBudget.ts"
import { liveSuffix } from "../src/agent/messages.ts"
import { forTarget, rolloutRequest } from "../src/agent/wire.ts"

const prefix = {
  context: { messages: [{ role: "user", content: "Who keeps the lighthouse?", timestamp: 0 }] },
  payload: { model: "m", messages: [{ role: "user", content: "Who keeps the lighthouse?" }] },
  breakpoints: []
} as unknown as ProviderRequest

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}
const callTurn = (
  from: { api: string; provider: string; model: string },
  thinking?: { text: string; signature?: string }
): AssistantMessage =>
  ({
    role: "assistant",
    api: from.api,
    provider: from.provider,
    model: from.model,
    usage,
    stopReason: "toolUse",
    timestamp: 0,
    content: [
      ...(thinking
        ? [
            {
              type: "thinking",
              thinking: thinking.text,
              ...(thinking.signature ? { thinkingSignature: thinking.signature } : {})
            }
          ]
        : []),
      { type: "toolCall", id: "call_1", name: "look_up", arguments: { topic: "keeper" } }
    ]
  }) as AssistantMessage
const result: Message = {
  role: "toolResult",
  toolCallId: "call_1",
  toolName: "look_up",
  content: [{ type: "text", text: "keeper: the keeper is Ansel." }],
  isError: false,
  timestamp: 0
}

const deepseek = { api: "openai-completions", kind: "deepseek", key: "deepseek-flash" } as const
const deepseekWrote = { api: "openai-completions", provider: "deepseek", model: "deepseek-flash" }
const claudeWrote = { api: "anthropic-messages", provider: "anthropic", model: "claude-test" }

/** The suffix's assistant message as sent to `target` over Chat Completions. */
const sentTurn = (turn: AssistantMessage, target: { api: string; kind: string; key: string }) => {
  const suffix = forTarget([turn, result], target as never)
  const wire = rolloutRequest(prefix, target.api, suffix, undefined, {
    replayReasoning: true,
    reasoningTarget: target as never
  })
  return (wire.payload.messages as Array<Record<string, unknown>>).find((m) => m.role === "assistant")!
}

describe("a resumed run's suffix on DeepSeek", () => {
  it("on the same model, keeps the call turn's own reasoning_content", () => {
    const sent = sentTurn(callTurn(deepseekWrote, { text: "Check the log.", signature: "reasoning_content" }), deepseek)
    expect(sent.reasoning_content).toBe("Check the log.")
    expect(sent.tool_calls).toHaveLength(1)
  })

  it("switched to from another model, sends an empty reasoning_content and none of the other model's thinking", () => {
    const sent = sentTurn(callTurn(claudeWrote, { text: "Private plan.", signature: "c2lnbmVk" }), deepseek)
    expect(sent.reasoning_content).toBe("")
    expect(JSON.stringify(sent)).not.toContain("Private plan.")
    expect(sent.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "look_up", arguments: '{"topic":"keeper"}' } }
    ])
  })

  it("switched to from a model that wrote no thinking, sends an empty reasoning_content", () => {
    expect(sentTurn(callTurn(claudeWrote), deepseek).reasoning_content).toBe("")
  })

  it("leaves other Chat Completions providers without a reasoning field", () => {
    const sent = sentTurn(callTurn(claudeWrote), { api: "openai-completions", kind: "openai-chat", key: "gpt-test" })
    expect(sent).not.toHaveProperty("reasoning_content")
  })
})

describe("forTarget", () => {
  it("keeps the registered provider's own signatures when its kind has a different name", () => {
    const turn = callTurn(
      { api: "anthropic-messages", provider: "amazon-bedrock", model: "claude-test" },
      { text: "Plan.", signature: "signed" }
    )
    expect(forTarget([turn], { api: "anthropic-messages", key: "claude-test", provider: "amazon-bedrock" })[0]).toBe(
      turn
    )
  })
  it("drops thinking and signatures on a provider switch even when the API and model key match", () => {
    const turn = callTurn(
      { api: "openai-completions", provider: "openrouter", model: "shared-key" },
      { text: "Private plan.", signature: '[{"type":"reasoning.encrypted","data":"opaque"}]' }
    )
    const [converted] = forTarget([turn], {
      api: "openai-completions",
      key: "shared-key",
      provider: "deepseek"
    } as never) as [AssistantMessage]
    expect(converted.content).toEqual([
      { type: "toolCall", id: "call_1", name: "look_up", arguments: { topic: "keeper" } }
    ])
  })

  it("drops another model's thinking and call signatures, and keeps the same model's", () => {
    const signed = {
      ...callTurn(claudeWrote, { text: "Plan.", signature: "sig" }),
      content: [
        { type: "thinking", thinking: "Plan.", thinkingSignature: "sig" },
        { type: "toolCall", id: "call_1", name: "look_up", arguments: { topic: "keeper" }, thoughtSignature: "t" }
      ]
    } as AssistantMessage
    const [other] = forTarget([signed], { api: "openai-completions", key: "deepseek-flash" }) as [AssistantMessage]
    expect(other.content).toEqual([{ type: "toolCall", id: "call_1", name: "look_up", arguments: { topic: "keeper" } }])
    const [same] = forTarget([signed], { api: "anthropic-messages", key: "claude-test" })
    expect(same).toBe(signed)
  })
})

describe("tool results' images", () => {
  const image = (data: string) => ({ type: "image" as const, data, mimeType: "image/png" })
  const shot = (id: string, data?: string): Message => ({
    ...(result as Extract<Message, { role: "toolResult" }>),
    toolCallId: id,
    content: [{ type: "text", text: `shot ${id}` }, ...(data ? [image(data)] : [])]
  })
  const turn = callTurn(deepseekWrote)
  const suffix = [turn, shot("a", "AAAA"), shot("b"), shot("c", "CCCC"), turn, shot("d")]

  it("follow their group on Chat Completions as one user message, at the same index in both forms", () => {
    const wire = rolloutRequest(prefix, "openai-completions", suffix, undefined, { explicitTail: true })
    const sent = wire.payload.messages as ReadonlyArray<{ role: string; content: unknown }>
    expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "tool", "user", "assistant", "tool"])
    expect(wire.context.messages).toHaveLength(sent.length)
    expect(wire.context.messages[5]!.role).toBe("user")
    expect(sent[5]!.content).toMatchObject([
      { type: "text", text: expect.stringContaining('call "a"') },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      { type: "text", text: expect.stringContaining('call "c"') },
      { type: "image_url", image_url: { url: "data:image/png;base64,CCCC" } }
    ])
    expect(wire.breakpoints).toEqual([sent.length - 1])
  })

  const saved = {
    workshop: true,
    messages: [
      { role: "assistant", content: "", workshopMessage: turn },
      { role: "user", content: "", workshopMessage: shot("one", "AAAA") },
      { role: "user", content: "Again." }
    ],
    names: { user: "", char: "", group: [] },
    samplers: { seed: -1 },
    breakpoints: [
      { message: 2, reason: "history" },
      { message: 1, reason: "history" },
      { message: 0, reason: "prefix" }
    ]
  } as unknown as AssembledRequest
  const model = { ...deepseek, cacheBreakpoints: "explicit", vision: true } as ModelInput

  it("projects frozen history for each new target and remaps explicit and stable endpoints", () => {
    const chat = providerRequest(saved, model)
    expect(chat.breakpoints).toEqual([3, 2, 0])
    expect(chat.stable).toMatchObject({ message: 3, end: 4, workshop: { previous: 2, prefix: 0 } })
    expect(chat.context.messages.map((m) => m.role)).toEqual(["assistant", "toolResult", "user", "user"])
    expect(JSON.stringify(chat.payload)).toContain("AAAA")
    for (const api of ["openai-completions", "anthropic-messages"]) {
      const blind = { ...model, api, vision: false }
      const wire = rolloutRequest(rolloutPrefix(saved, blind), api, suffix, undefined, blind)
      expect(JSON.stringify(wire)).not.toContain("AAAA")
      expect(JSON.stringify(wire)).not.toContain("CCCC")
      expect(JSON.stringify(wire.context)).toContain("not shown")
      expect(wire.breakpoints).toEqual([2, 1, 0])
    }
    const native = providerRequest(saved, { ...model, api: "anthropic-messages" })
    expect(native.context.messages[1]).toEqual(shot("one", "AAAA"))
    expect(native.context.messages).toHaveLength(3)
  })

  it("shares the image limit across history and new results and removes stale attachment claims", () => {
    const earlier = {
      ...result,
      content: [{ type: "text" as const, text: "[image 1, attached: image/png]" }, image("BBBB")]
    } as Message
    const wire = rolloutRequest(rolloutPrefix(saved, model), model.api, [turn, earlier, shot("last", "CCCC")], undefined, {
      maxImages: 1,
      explicitTail: true
    })
    expect(JSON.stringify(wire)).not.toContain("AAAA")
    expect(JSON.stringify(wire)).not.toContain("BBBB")
    expect(JSON.stringify(wire)).not.toContain("attached:")
    expect(JSON.stringify(wire.payload)).toContain("image limit")
    expect(JSON.stringify(wire.payload)).toContain("CCCC")
    expect(wire.breakpoints).toEqual([2, 1, 0, 6])
    expect(wire.stable?.workshop?.previousTail).toBe(2)
  })

  it("keeps earlier images on bound models without changing the saved results", () => {
    const wire = rolloutRequest(prefix, "anthropic-messages", suffix, undefined, {
      thinkingBinding: "prefix_bound",
      maxImages: 1
    })
    expect(JSON.stringify(wire.context)).toContain("AAAA")
    expect(JSON.stringify(wire.context)).not.toContain("CCCC")
    expect(JSON.stringify(wire.context)).toContain("left out")
    expect(JSON.stringify(suffix)).toContain("CCCC")
  })

  it("keeps image blocks when the model gets a shorter version of the result text", () => {
    const message = shot("short", "AAAA")
    if (message.role !== "toolResult") throw new Error("expected a tool result")
    const [short] = liveSuffix([{ ...message, details: { sentText: "shorter" } }])
    expect(short?.content).toEqual([{ type: "text", text: "shorter" }, image("AAAA")])
  })

  it("budgets only admitted images and keeps image-shaped tool arguments as text", () => {
    const ordinary = { mediaId: "m", estimate: { basis: "counted" as const, tokens: 73 } }
    const user = { role: "user" as const, content: "attached", images: [ordinary] }
    const request = { ...saved, messages: [user, ...saved.messages] }
    const call: AssistantMessage = {
      ...turn,
      content: [
        {
          type: "toolCall",
          name: "draw",
          id: "last",
          arguments: { type: "image", data: "ordinary argument", nested: [{ type: "image_url", url: "also text" }] }
        }
      ]
    }
    const history = [call, shot("last", "BBBB")]
    for (const api of ["openai-completions", "anthropic-messages"]) {
      const target = { ...model, api, maxImages: 1 }
      const limited = rolloutBudget(target, request, history, [])
      expect(limited.imageTokens).toBe(budgetTokens(undefined))
      expect(limited.messagesText).toContain("ordinary argument")
      expect(limited.messagesText).toContain("also text")
      expect(limited.messagesText).not.toContain("BBBB")
      expect(rolloutBudget({ ...target, vision: false }, request, history, []).imageTokens).toBe(0)
      const all = rolloutBudget({ ...target, maxImages: 3 }, request, history, [])
      expect(all.imageTokens).toBe(73 + 2 * budgetTokens(undefined))
      expect(all.messagesText).not.toContain("AAAA")
      expect(all.messagesText).not.toContain("BBBB")
      const latest = rolloutBudget(target, request, [...history, { role: "rpUser", message: user, timestamp: 0 }], [])
      expect(latest.imageTokens).toBe(73)
    }
  })

  it("leaves image-shaped arguments intact in the provider's final limit pass", () => {
    const args = { parts: [image("argument"), { type: "image_url", image_url: { url: "field" } }] }
    const calls = [
      { type: "toolCall", arguments: args },
      { type: "tool_use", input: args },
      { functionCall: { args } }
    ]
    expect(hasImageBlocks(calls)).toBe(false)
    expect(limitImages([image("actual"), ...calls], 1)).toEqual([image("actual"), ...calls])
    expect(limitImages([image("actual"), ...calls], 0)).toEqual(calls)
  })

  it("are left out for a model that can't see them, and stay in the result on other APIs", () => {
    const blind = rolloutRequest(prefix, "openai-completions", suffix, undefined, { vision: false })
    expect(JSON.stringify(blind.payload)).not.toContain("AAAA")
    expect(blind.payload.messages).toHaveLength(suffix.length + 1)
    const claude = rolloutRequest(prefix, "anthropic-messages", suffix, undefined)
    expect(claude.context.messages.slice(1)).toEqual(suffix)
  })
})
