import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options"
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript"
import { describe, expect, it } from "vitest"
import { googleRequest } from "../src/providers/googleRequest.ts"
import { outputLimiters, ThinkingRoomError, withReplyRoom } from "../src/providers/outputLimit.ts"

describe("final provider output ceilings", () => {
  it.each([
    ["openai-completions", { max_tokens: 200, n: 8 }, { max_tokens: 7, n: 1 }],
    [
      "openai-completions",
      { max_completion_tokens: 200, max_tokens: 3 },
      { max_completion_tokens: 7, max_tokens: 3, n: 1 }
    ],
    ["openai-completions", { max_completion_tokens: 200 }, { max_completion_tokens: 7, n: 1 }],
    // A field set to undefined (the wire removing the SDK's) stays without a limit.
    [
      "openai-completions",
      { max_tokens: 200, max_completion_tokens: undefined },
      { max_tokens: 7, max_completion_tokens: undefined, n: 1 }
    ],
    [
      "openai-completions",
      { max_completion_tokens: undefined },
      { max_completion_tokens: undefined, max_tokens: 7, n: 1 }
    ],
    ["openai-responses", { max_output_tokens: 200 }, { max_output_tokens: 7 }],
    ["anthropic-messages", { max_tokens: 200 }, { max_tokens: 7 }],
    [
      "google-generative-ai",
      { config: { maxOutputTokens: 200, candidateCount: 8 } },
      { config: { maxOutputTokens: 7, candidateCount: 1 } }
    ]
  ])("caps %s after preset fields without increasing smaller limits", (api, payload, expected) => {
    const original = JSON.stringify(payload)
    expect(outputLimiters[api as string]!(payload as Record<string, unknown>, 7)).toEqual(expected)
    expect(JSON.stringify(payload)).toBe(original)
  })
  it("never sends a Chat Completions limit above the reply's through an unset field", () => {
    const limited = outputLimiters["openai-completions"]!(
      { max_tokens: 101_000, max_completion_tokens: undefined },
      500_000
    )
    expect(JSON.parse(JSON.stringify(limited))).toEqual({ max_tokens: 101_000, n: 1 })
  })
  it("keeps an Anthropic thinking budget below a lowered limit", () => {
    const limit = outputLimiters["anthropic-messages"]!
    const thinking = (budget: number) => ({ max_tokens: 17_408, thinking: { type: "enabled", budget_tokens: budget } })
    // At most the limit less a quarter of it (at least 1,024) for the answer.
    expect(limit(thinking(16_384), 5_000)).toEqual({
      max_tokens: 5_000,
      thinking: { type: "enabled", budget_tokens: 3_750 }
    })
    expect(limit(thinking(2_000), 5_000)).toEqual({ ...thinking(2_000), max_tokens: 5_000 })
    // A budget just below the limit still leaves the answer real room, not 8 tokens.
    expect(limit(thinking(8_192), 8_200)).toEqual({
      max_tokens: 8_200,
      thinking: { type: "enabled", budget_tokens: 6_150 }
    })
    expect(limit({ max_tokens: 9_000, thinking: { type: "adaptive" } }, 5_000)).toEqual({
      max_tokens: 5_000,
      thinking: { type: "adaptive" }
    })
  })
  it("always keeps an Anthropic thinking budget of at least 1,024 below max_tokens, or isn't sent", () => {
    const limit = outputLimiters["anthropic-messages"]!
    const thinking = { max_tokens: 17_408, thinking: { type: "enabled", budget_tokens: 16_384 } }
    for (const ceiling of [2_048, 2_049, 3_000, 4_096, 8_200, 17_407]) {
      const sent = limit(thinking, ceiling) as { max_tokens: number; thinking: { budget_tokens: number } }
      expect(sent.max_tokens).toBe(ceiling)
      expect(sent.thinking.budget_tokens).toBeGreaterThanOrEqual(1_024)
      expect(sent.max_tokens - sent.thinking.budget_tokens).toBeGreaterThanOrEqual(1_024)
    }
    // Too small for a 1,024 budget and an answer: fails clearly rather than a 400.
    for (const ceiling of [400, 1_024, 2_047]) {
      expect(() => limit(thinking, ceiling)).toThrow(ThinkingRoomError)
      expect(() => limit(thinking, ceiling)).toThrow(/too few for this model to think/)
    }
    // Without thinking a small limit is fine.
    expect(limit({ max_tokens: 17_408 }, 400)).toEqual({ max_tokens: 400 })
  })
  it("leaves pi-ai's thinking budget alone when the limit doesn't lower max_tokens", () => {
    const limit = outputLimiters["anthropic-messages"]!
    const thinking = { max_tokens: 20_384, thinking: { type: "enabled", budget_tokens: 16_384 } }
    expect(limit(thinking, 500_000)).toEqual(thinking)
    expect(limit(thinking, Number.MAX_SAFE_INTEGER)).toEqual(thinking)
  })
  it("the Google SDK-shaped ceiling reaches the REST request", () => {
    const limited = outputLimiters["google-generative-ai"]!(
      {
        model: "gemini-test",
        contents: [{ role: "user", parts: [{ text: "Synthetic." }] }],
        config: { maxOutputTokens: 300 }
      },
      4
    )
    expect(googleRequest(limited).body).toMatchObject({ generationConfig: { maxOutputTokens: 4, candidateCount: 1 } })
  })
})

describe("the window pi-ai sizes the output limit against", () => {
  const model = { contextWindow: 20_000 } as Parameters<typeof clampMaxTokensToContext>[0]
  const context = normalizeContext({
    messages: [{ role: "user", content: "Barley, salt and lamp oil. ".repeat(2_000), timestamp: 0 }]
  })
  it("holds the whole reply length where pi-ai's estimate says it wouldn't fit", () => {
    expect(clampMaxTokensToContext(model, context, 4_000)).toBeLessThan(4_000)
    const widened = withReplyRoom(model, context, 4_000)
    expect(clampMaxTokensToContext(widened, context, 4_000)).toBe(4_000)
    // What pi-ai adds over it (a thinking budget) is still trimmed to the room, never below the reply.
    expect(clampMaxTokensToContext(widened, context, 20_384)).toBe(4_000)
  })
  it("keeps pi-ai's own 4,096 margin beside its estimate in the window it widens", () => {
    const widened = withReplyRoom(model, context, 4_000)
    // Widened by exactly what its clamp needs: one token less and the reply would be trimmed.
    expect(clampMaxTokensToContext({ ...widened, contextWindow: widened.contextWindow - 1 }, context, 4_000)).toBe(
      3_999
    )
    expect(widened.contextWindow - 4_000 - 4_096).toBeGreaterThan(0)
  })
  it("is the model's own when that holds the reply, or with no reply length", () => {
    const short = normalizeContext({ messages: [{ role: "user", content: "Barley.", timestamp: 0 }] })
    expect(withReplyRoom(model, short, 4_000)).toBe(model)
    expect(withReplyRoom(model, context, undefined)).toBe(model)
    const unknown = { ...model, contextWindow: 0 }
    expect(withReplyRoom(unknown, context, 4_000)).toBe(unknown)
  })
})
