// A summary's output limit leaves room for the model's thinking as its provider counts it
// (lcm/request.ts `thinkingAllowance`, ARCHITECTURE §16 "Output limit"): effort-based models
// count reasoning inside the limit, so the request's level sizes the room; budget-based Claude
// models get pi-ai's own budget added, so nothing more; a model that doesn't reason gets none.
import { assert, describe, it } from "@effect/vitest"
import type { ReasoningEffort } from "@dreamspan/shared/modelSettings.ts"
import type { ContextSnapshot } from "../src/assembler/types.ts"
import { expectedThinking, summaryOutput, THINKING_TOKENS, thinkingAllowance } from "../src/lcm/request.ts"
import { fittedSummaryOutput, plannedSummaryOutput } from "../src/lcm/requestBudget.ts"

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

describe("a summary's thinking allowance", () => {
  it("Anthropic adaptive models: the effort level's tokens, high when none is set", () => {
    for (const key of ["claude-opus-5-5", "claude-opus-4-7", "claude-fable-5-2", "claude-mythos-5-1"]) {
      assert.strictEqual(thinkingAllowance(model("anthropic-messages", key, "max")), THINKING_TOKENS.max)
      assert.strictEqual(thinkingAllowance(model("anthropic-messages", key, "high")), 16384)
      assert.strictEqual(thinkingAllowance(model("anthropic-messages", key, "auto")), 16384)
    }
    // Opus 5.x at max effort, which hit the limit with the reply length on top.
    assert.strictEqual(
      summaryOutput(
        { inputs: { model: model("anthropic-messages", "claude-opus-5-5", "max") } } as ContextSnapshot,
        600
      ),
      1500 + 65536
    )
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
    assert.strictEqual(
      summaryOutput(
        { inputs: { model: model("anthropic-messages", "claude-sonnet-4-5", "high") } } as ContextSnapshot,
        600
      ),
      1500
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
      assert.strictEqual(summaryOutput({ inputs: { model: routed("minimal") } } as ContextSnapshot, 600), 1500 + 8192)
      assert.strictEqual(thinkingAllowance(routed("low")), 8192)
      assert.strictEqual(thinkingAllowance(routed("auto")), 16384)
      assert.strictEqual(thinkingAllowance(routed("xhigh")), 32768)
    }
    assert.strictEqual(thinkingAllowance(model("google-generative-ai", "google/gemini-4-neon", null)), 16384)
  })

  it("a model that doesn't reason gets none; the room stays within the model's output limit", () => {
    assert.strictEqual(thinkingAllowance(model("openai-completions", "plain", "high", { reasoning: false })), 0)
    assert.strictEqual(
      summaryOutput(
        { inputs: { model: model("openai-completions", "plain", "high", { reasoning: false }) } } as ContextSnapshot,
        600
      ),
      1500
    )
    // Older snapshots without the mapping: reasoning only with a level set.
    const { mapping: _mapping, ...unmapped } = model("openai-completions", "old", null)
    assert.strictEqual(thinkingAllowance(unmapped as Model), 0)
    assert.strictEqual(
      summaryOutput(
        {
          inputs: { model: model("anthropic-messages", "claude-opus-5-5", "max", { maxOutput: 32000 }) }
        } as ContextSnapshot,
        600
      ),
      32000
    )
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

describe("a summary's output fitted to a small context", () => {
  it("planning reserves what the request is fitted to, thinking giving way before the summary", () => {
    const full = 1500 + THINKING_TOKENS.high
    // A large context keeps the whole limit.
    assert.strictEqual(plannedSummaryOutput({ full, minimum: 1500, space: 100_000, chunk: 2000 }), full)
    // A small one: thinking keeps what the chunk leaves, or half the rest when the chunk wants more.
    assert.strictEqual(plannedSummaryOutput({ full, minimum: 1500, space: 9000, chunk: 2000 }), 6000)
    assert.strictEqual(plannedSummaryOutput({ full, minimum: 1500, space: 3800, chunk: 2000 }), 1500 + 1150)
    // The summary's own allowance always stays, even where it leaves no chunk.
    assert.strictEqual(plannedSummaryOutput({ full, minimum: 1500, space: 1400, chunk: 2000 }), 1500)
    // Whatever chunk the room then allows, the request's fitted limit is at least the reserve.
    for (const space of [1600, 3800, 9000, 40_000])
      for (const chunk of [1, 500, 2000, 30_000]) {
        const reserved = plannedSummaryOutput({ full, minimum: 1500, space, chunk })
        const room = Math.max(0, Math.floor((space - reserved) / 1.5))
        const sent = Math.ceil(Math.min(chunk, room) * 1.5)
        assert.isAtLeast(fittedSummaryOutput(full, space - sent), Math.min(reserved, space))
      }
  })
})
