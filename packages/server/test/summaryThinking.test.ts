import { Effect } from "effect"
import { assert, describe, it } from "@effect/vitest"
import type { ReasoningEffort } from "@dreamspan/shared/modelSettings.ts"
import type { ContextSnapshot } from "../src/assembler/types.ts"
import { expectedThinking, THINKING_TOKENS, thinkingAllowance } from "../src/lcm/request.ts"
import { fitSummaryOutput } from "../src/lcm/requestBudget.ts"

type Model = NonNullable<ContextSnapshot["inputs"]["model"]>

const model = (
  api: string,
  key: string,
  effort: ReasoningEffort | "auto" | null,
  extra: { reasoning?: boolean; maxOutput?: number } = {}
): Model =>
  ({
    api,
    key,
    kind: api,
    modelId: key,
    connectionId: "c",
    prefill: "none",
    cacheBreakpoints: "auto",
    context: 1_000_000,
    maxOutput: extra.maxOutput ?? null,
    presetOverride: null,
    mapping: { reasoning: extra.reasoning ?? true, supportsDeveloperRole: true, revision: "r" },
    ...(effort === null ? {} : { settings: { samplers: { reasoning_effort: effort } } })
  }) as unknown as Model

describe("thinking estimates for backfill", () => {
  it("Anthropic adaptive models: the effort level's tokens, and each model's documented default on auto", () => {
    for (const key of ["claude-sonnet-5-5", "claude-opus-4-7", "claude-fable-5-2", "claude-mythos-5-1"]) {
      assert.strictEqual(thinkingAllowance(model("anthropic-messages", key, "max")), THINKING_TOKENS.max)
      assert.strictEqual(thinkingAllowance(model("anthropic-messages", key, "high")), 16384)
      assert.strictEqual(thinkingAllowance(model("anthropic-messages", key, "auto")), 16384)
    }
    for (const key of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5", "claude-haiku-5-5"]) {
      assert.strictEqual(thinkingAllowance(model("anthropic-messages", key, "max")), THINKING_TOKENS.max)
      assert.strictEqual(thinkingAllowance(model("anthropic-messages", key, "high")), 16384)
      assert.strictEqual(thinkingAllowance(model("anthropic-messages", key, "auto")), 8192)
    }
  })

  it("budget-based Claude models: pi-ai adds its budget itself, so nothing is added", () => {
    for (const key of ["claude-sonnet-4-5", "claude-haiku-4-5", "claude-3-7-sonnet-latest"])
      assert.strictEqual(thinkingAllowance(model("anthropic-messages", key, "high")), 0)
    assert.strictEqual(
      thinkingAllowance(model("bedrock-converse-stream", "anthropic.claude-sonnet-4-5-v1:0", "high")),
      0
    )
    assert.strictEqual(
      thinkingAllowance(model("bedrock-converse-stream", "us.anthropic.claude-opus-5-v1:0", "xhigh")),
      THINKING_TOKENS.xhigh
    )
  })

  it("OpenAI Chat and Responses count reasoning in the limit: the level's tokens, medium when none is set", () => {
    for (const api of ["openai-responses", "openai-completions"]) {
      assert.strictEqual(thinkingAllowance(model(api, "gpt-5.5", "high")), 16384)
      assert.strictEqual(thinkingAllowance(model(api, "gpt-5.5", "minimal")), 1024)
      assert.strictEqual(thinkingAllowance(model(api, "gpt-5.5", "auto")), 8192)
      assert.strictEqual(thinkingAllowance(model(api, "gpt-5.5", null)), 8192)
    }
  })

  it("Gemini: a 2.5 model's level budget, a level model's level tokens, off with no level on 2.5", () => {
    const google = "google-generative-ai"
    assert.strictEqual(thinkingAllowance(model(google, "gemini-2.5-flash", "medium")), 8192)
    assert.strictEqual(thinkingAllowance(model(google, "gemini-2.5-pro", "high")), 32768)
    assert.strictEqual(thinkingAllowance(model(google, "gemini-2.5-flash", "max")), 24576)
    assert.strictEqual(thinkingAllowance(model(google, "gemini-2.5-flash", "auto")), 0)
    assert.strictEqual(thinkingAllowance(model(google, "gemini-4-pro", "auto")), 16384)
    assert.strictEqual(thinkingAllowance(model(google, "gemini-3-pro-preview", "low")), 2048)
  })

  it("leaves room for Gemini 4 reasoning on summary requests through routers", () => {
    for (const key of ["google/gemini-4-neon", "or-gemini-4-neon"]) {
      const routed = (effort: ReasoningEffort | "auto") => model("openai-completions", key, effort)
      assert.strictEqual(thinkingAllowance(routed("minimal")), 8192)
      assert.strictEqual(thinkingAllowance(routed("low")), 8192)
      assert.strictEqual(thinkingAllowance(routed("auto")), 16384)
      assert.strictEqual(thinkingAllowance(routed("xhigh")), 32768)
    }
    assert.strictEqual(thinkingAllowance(model("google-generative-ai", "google/gemini-4-neon", null)), 16384)
  })

  it("a model that doesn't reason gets none", () => {
    assert.strictEqual(thinkingAllowance(model("openai-completions", "plain", "high", { reasoning: false })), 0)
    // Older snapshots without the mapping: reasoning only with a level set.
    const { mapping: _mapping, ...unmapped } = model("openai-completions", "old", null)
    assert.strictEqual(thinkingAllowance(unmapped as Model), 0)
  })

  it("the estimate expects a measured average of thinking, else an eighth of the room, never more than the room", () => {
    const opus = (effort: ReasoningEffort | null) => model("anthropic-messages", "claude-opus-5-5", effort)
    assert.deepStrictEqual(expectedThinking(opus("high"), null), { tokens: 2048, measured: false })
    assert.deepStrictEqual(expectedThinking(opus("max"), null), { tokens: 8192, measured: false })
    assert.deepStrictEqual(expectedThinking(opus("low"), null), { tokens: 256, measured: false })
    assert.deepStrictEqual(expectedThinking(opus("high"), 1000.4), { tokens: 1000, measured: true })
    assert.deepStrictEqual(expectedThinking(opus("low"), 9000), { tokens: 2048, measured: true })
    // A budget-based Claude model thinks within the budget pi-ai adds: an eighth of its level.
    assert.deepStrictEqual(expectedThinking(model("anthropic-messages", "claude-sonnet-4-5", "high"), null), {
      tokens: 2048,
      measured: false
    })
    // No thinking at this setting, whatever was measured before.
    assert.deepStrictEqual(expectedThinking(model("openai-completions", "plain", "high", { reasoning: false }), 800), {
      tokens: 0,
      measured: false
    })
    assert.deepStrictEqual(expectedThinking(model("google-generative-ai", "gemini-2.5-flash", "auto"), 800), {
      tokens: 0,
      measured: false
    })
  })
})

describe("summary generation uses the model's reply length", () => {
  const fit = (limit: number, context: number, maxOutput: number, recorded?: number) => {
    const snapshot = {
      inputs: { model: { ...model("openai-completions", "google/gemini-4-neon", "minimal", { maxOutput }), context } },
      request: { messages: [{ role: "user", content: "Test" }], samplers: { max_tokens: limit } }
    } as unknown as ContextSnapshot
    return Effect.runSync(fitSummaryOutput(snapshot, recorded)).request.samplers.max_tokens
  }

  it("uses the configured length up to the model's output limit and remaining context", () => {
    assert.strictEqual(fit(65536, 1048576, 65536), 65536)
    assert.strictEqual(fit(512, 1048576, 65536), 512)
    assert.strictEqual(fit(65536, 1048576, 32000), 32000)
    assert.strictEqual(fit(65536, 4096, 65536), 4096 - 4)
  })

  it("keeps the original limit on a historical summary request", () => {
    assert.strictEqual(fit(65536, 1048576, 65536, 2524), 2524)
  })
})
