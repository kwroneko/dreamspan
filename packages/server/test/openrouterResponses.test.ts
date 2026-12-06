import { assert, describe, it } from "@effect/vitest"
import { providerRequest } from "../src/assembler/wire.ts"
import { emptyCapture, usageObservers } from "../src/providers/usage.ts"
import type { AssembledRequest, ModelInput } from "../src/assembler/types.ts"

const baseRequest: AssembledRequest = {
  messages: [{ role: "user", content: "Hello" }],
  prefill: null,
  samplers: {
    temperature: 0.7,
    top_p: 1,
    top_k: 0,
    min_p: 0,
    top_a: 0,
    frequency_penalty: 0,
    presence_penalty: 0,
    repetition_penalty: 1,
    max_tokens: 256,
    seed: -1
  },
  names: { user: "User", char: "Char", group: [] },
  useSystemPrompt: true,
  breakpoints: []
}

const makeModel = (overrides: Partial<ModelInput>): ModelInput => ({
  connectionId: "conn-1",
  connectionRevision: 1,
  modelId: "model-1",
  kind: "openrouter-responses",
  api: "openai-responses",
  provider: "openrouter",
  key: "openai/gpt-5.4",
  prefill: "tool_schema",
  cacheBreakpoints: "auto",
  cacheLayout: {},
  vision: true,
  maxImages: 4,
  context: 128000,
  contextSource: "upstream",
  maxOutput: 16384,
  cacheTtlOverride: false,
  cacheTtlS: null,
  cacheContract: "openrouter",
  presetOverride: null,
  settings: {
    routing: {
      only: ["openai"],
      zdr: true,
      sort: "price"
    }
  },
  ...overrides
})

describe("OpenRouter Responses wire routing and usage capture", () => {
  it("emits provider routing on built-in openrouter-responses connections", () => {
    const wire = providerRequest(baseRequest, makeModel({}))
    assert.deepEqual(wire.payload.provider, { only: ["openai"], zdr: true, sort: "price" })
  })

  it("emits provider routing on custom openai-responses connections pointed at openrouter.ai", () => {
    const wire = providerRequest(
      baseRequest,
      makeModel({
        kind: "openai-responses",
        provider: "openai-compatible",
        openRouterResponses: true
      })
    )
    assert.deepEqual(wire.payload.provider, { only: ["openai"], zdr: true, sort: "price" })
  })

  it("does not emit provider routing on non-OpenRouter openai-responses connections", () => {
    const wire = providerRequest(
      baseRequest,
      makeModel({
        kind: "openai-responses",
        provider: "openai",
        openRouterResponses: false
      })
    )
    assert.isUndefined(wire.payload.provider)
  })

  it("captures OpenRouter reported usage.cost and response.provider on openai-responses", () => {
    const capture = emptyCapture()
    usageObservers["openai-responses"]!(
      {
        type: "response.completed",
        response: {
          provider: "OpenAI",
          usage: {
            input_tokens: 100,
            output_tokens: 40,
            cost: 0.00125
          }
        }
      },
      capture
    )
    assert.strictEqual(capture.reportedCost, 0.00125)
    assert.strictEqual(capture.upstream, "OpenAI")
    assert.isNotNull(capture.rawUsage)
  })
})
