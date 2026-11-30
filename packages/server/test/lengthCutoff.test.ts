// A reply's length stop, said by what came before it (only thinking, reply text, nothing) and by
// whose limit it hit (an Auto run's token limit or the reply's own), and the routed provider's own
// stop reason read from OpenRouter's stream chunks.
import { assert, describe, it } from "@effect/vitest"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { classify, type OutputCut } from "../src/providers/errors.ts"
import { outputLimiters, samePayloadLimits } from "../src/providers/outputLimit.ts"
import { emptyCapture, usageObservers } from "../src/providers/usage.ts"

const stopped = (content: AssistantMessage["content"]): AssistantMessage => ({
  role: "assistant",
  api: "openai-completions",
  provider: "openrouter",
  model: "synthetic",
  timestamp: 0,
  stopReason: "length",
  rawStopReason: "length",
  content,
  usage: {
    input: 10,
    output: 100,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 110,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
})
const seen = { status: null, retryAfterMs: null, category: null }
const thinking = { type: "thinking" as const, thinking: "Weigh the tide tables first." }
const text = { type: "text" as const, text: "Mira opens the" }
const said = (message: AssistantMessage, cut: OutputCut = null) => {
  const error = classify(message, seen, undefined, true, false, cut)
  assert.strictEqual(error?.reason, "length_cutoff")
  return error!.message
}

describe("length stop wording", () => {
  it("only thinking: the model spent the reply length on it; lower effort or raise Reply length", () => {
    const message = said(stopped([thinking]))
    assert.include(message, "whole reply length on thinking")
    assert.include(message, "Lower the reasoning effort or raise Reply length")
    assert.notInclude(message, "Continue")
    // Blank text after the thinking is no reply either.
    assert.strictEqual(said(stopped([thinking, { type: "text", text: "\n " }])), message)
  })

  it("partial reply text keeps the Continue message", () => {
    assert.include(said(stopped([thinking, text])), "Partial text is kept; use Continue")
    assert.include(said(stopped([text])), "Partial text is kept; use Continue")
  })

  it("nothing at all says so, without Continue", () => {
    const message = said(stopped([]))
    assert.include(message, "before any text was written")
    assert.notInclude(message, "Continue")
  })

  it("an Auto run's token limit says it cut the reply", () => {
    assert.strictEqual(
      said(stopped([thinking, text]), "budget"),
      "The Auto run's token limit cut this reply. Partial text is kept."
    )
    assert.strictEqual(
      said(stopped([thinking]), "budget"),
      "The Auto run's token limit ran out before the reply was written."
    )
  })

  it("a limit the context's room set says the context was too full, never to raise Reply length", () => {
    assert.strictEqual(
      said(stopped([thinking, text]), "room"),
      "The chat's context was too full to leave this reply its full length. Partial text is kept."
    )
    for (const content of [[thinking], []]) {
      const message = said(stopped(content), "room")
      assert.strictEqual(message, "The chat's context was too full to leave room for this reply.")
      assert.notInclude(message, "Reply length")
    }
  })

  it("non-reply requests keep their own length handling", () => {
    assert.isNull(classify(stopped([thinking]), seen, undefined, true, true, "budget"))
  })
})

describe("whose output limit", () => {
  const limit = outputLimiters["openai-completions"]!
  const binds = (payload: Record<string, unknown>, remaining: number) =>
    !samePayloadLimits(limit(payload, remaining), limit(payload, Number.MAX_SAFE_INTEGER))
  it("the run's limit binds when lower than the reply's own, or when the reply has none", () => {
    assert.isTrue(binds({ max_tokens: 101_000, n: 4 }, 500))
    assert.isTrue(binds({ messages: [] }, 500))
    assert.isFalse(binds({ max_tokens: 300 }, 500))
    assert.isFalse(binds({ max_tokens: 500 }, 500))
  })
  it("Google's limit is one level down", () => {
    const google = outputLimiters["google-generative-ai"]!
    const config = { config: { maxOutputTokens: 300, temperature: 1 } }
    assert.isFalse(samePayloadLimits(google(config, 200), google(config, Number.MAX_SAFE_INTEGER)))
    assert.isTrue(samePayloadLimits(google(config, 400), google(config, Number.MAX_SAFE_INTEGER)))
  })
})

describe("routed provider's stop reason", () => {
  it("reads OpenRouter's native_finish_reason from the final choice chunk", () => {
    const capture = emptyCapture()
    const observe = usageObservers["openai-completions"]!
    observe({ provider: "Google", choices: [{ index: 0, delta: { reasoning: "Hm." }, finish_reason: null }] }, capture)
    assert.isNull(capture.nativeFinishReason)
    observe(
      {
        provider: "Google",
        choices: [{ index: 0, delta: {}, finish_reason: "length", native_finish_reason: "MAX_TOKENS" }]
      },
      capture
    )
    // A usage-only chunk after it leaves it alone.
    observe({ provider: "Google", choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } }, capture)
    assert.strictEqual(capture.nativeFinishReason, "MAX_TOKENS")
    assert.strictEqual(capture.upstream, "Google")
  })
})
