import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options"
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript"
import { describe, expect, it } from "vitest"
import { googleRequest } from "../src/providers/googleRequest.ts"
import { outputLimiters, withReplyRoom } from "../src/providers/outputLimit.ts"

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
    expect(limit(thinking(16_384), 5_000)).toEqual({
      max_tokens: 5_000,
      thinking: { type: "enabled", budget_tokens: 3_976 }
    })
    expect(limit(thinking(2_000), 5_000)).toEqual({ ...thinking(2_000), max_tokens: 5_000 })
    expect(limit({ max_tokens: 9_000, thinking: { type: "adaptive" } }, 5_000)).toEqual({
      max_tokens: 5_000,
      thinking: { type: "adaptive" }
    })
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
  it("is the model's own when that holds the reply, or with no reply length", () => {
    const short = normalizeContext({ messages: [{ role: "user", content: "Barley.", timestamp: 0 }] })
    expect(withReplyRoom(model, short, 4_000)).toBe(model)
    expect(withReplyRoom(model, context, undefined)).toBe(model)
    const unknown = { ...model, contextWindow: 0 }
    expect(withReplyRoom(unknown, context, 4_000)).toBe(unknown)
  })
})
