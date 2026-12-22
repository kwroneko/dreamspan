import { describe, expect, it } from "vitest"
import { resolveModel } from "../src/providers.ts"

const dialect = (kind: string, api: string, key: string, provider = "openai-compatible") =>
  resolveModel(key, {}, {}, {}, {}, { kind, api, provider }).prefill.value

describe("prefill without an unmeasured model exclusion", () => {
  for (const [kind, api, key, expected, provider] of [
    ["openai-chat", "openai-completions", "museum-gpt", "tool_schema", "openai"],
    ["openai-chat-bedrock", "openai-completions", "global.openai.gpt-5.6-sol", "tool_schema", "openai-bedrock"],
    [
      "openai-responses",
      "openai-responses",
      "ft:gpt-5.6-sol:synthetic::deployment",
      "tool_schema",
      "openai-compatible"
    ],
    ["openai-responses-bedrock", "openai-responses", "global.openai.gpt-5.6-sol", "tool_schema", "openai-bedrock"],
    ["openrouter", "openai-completions", "openai/gpt-5.6", "tool_schema", "openrouter"],
    ["openai-chat", "openai-completions", "deepseek-ai/DeepSeek-V4.1-Flash-1017", "none", "openai-compatible"],
    ["openai-chat", "openai-completions", "museum-gpt", "none", "openai-compatible"],
    ["openrouter", "openai-completions", "qwen/qwen3-235b", "none", "openrouter"],
    ["anthropic", "anthropic-messages", "museum-claude", "assistant", "anthropic"],
    ["anthropic", "anthropic-messages", "claude-sonnet-4-7", "assistant", "anthropic"],
    [
      "anthropic-bedrock",
      "anthropic-messages",
      "global.anthropic.claude-sonnet-4-7-v1:0",
      "assistant",
      "anthropic-bedrock"
    ],
    ["openrouter", "openai-completions", "anthropic/claude-opus-4.7", "assistant", "openrouter"]
  ] as const)
    it(`${provider} ${kind} ${key} defaults to ${expected}`, () =>
      expect(dialect(kind, api, key, provider)).toBe(expected))

  it("keeps generic openai-compatible Chat Completions prefill unknown rather than assuming tool_schema", () => {
    expect(
      resolveModel(
        "opaque-model",
        {},
        {},
        {},
        {},
        { kind: "openai-chat", api: "openai-completions", provider: "openai-compatible" }
      ).prefill
    ).toEqual({ value: "none", source: "unknown" })
  })

  it("keeps the recorded direct and routed Claude refusals, and explicit None", () => {
    for (const key of [
      "claude-sonnet-4-6",
      "claude-haiku-5-5",
      "claude-sonnet-5",
      "claude-fable-5-2",
      "claude-opus-5-6",
      "claude-sonnet-5-6"
    ])
      expect(dialect("anthropic", "anthropic-messages", key, "anthropic"), key).toBe("none")
    expect(
      dialect("anthropic-bedrock", "anthropic-messages", "global.anthropic.claude-opus-5-6", "anthropic-bedrock")
    ).toBe("none")
    expect(dialect("anthropic-vertex", "anthropic-messages", "claude-sonnet-5-6", "anthropic-vertex")).toBe("none")
    expect(dialect("openrouter", "openai-completions", "anthropic/claude-haiku-5.5", "openrouter")).toBe("none")
    expect(dialect("openrouter", "openai-completions", "anthropic/claude-opus-5.6", "openrouter")).toBe("none")
    expect(dialect("openrouter", "openai-completions", "anthropic/claude-sonnet-5.6", "openrouter")).toBe("none")
    expect(dialect("openrouter", "anthropic-messages", "~anthropic/claude-opus-latest", "openrouter")).toBe("none")
    expect(dialect("openrouter", "anthropic-messages", "~anthropic/claude-sonnet-latest", "openrouter")).toBe("none")
    expect(dialect("unorouter-anthropic", "anthropic-messages", "uno.claude-opus-5-6[1m]", "unorouter")).toBe("none")
    expect(dialect("unorouter-anthropic", "anthropic-messages", "claude-opus-5.6[1m]", "unorouter")).toBe("none")
    expect(dialect("unorouter-anthropic", "anthropic-messages", "or-claude-opus-5.6", "unorouter")).toBe("none")
    expect(
      resolveModel("claude-opus-5-6", {}, {}, {}, {}, { kind: "anthropic", api: "anthropic-messages" }).maxImages.value
    ).toBe(600)
    expect(
      resolveModel("~anthropic/claude-opus-latest", {}, {}, {}, {}, { kind: "openrouter", api: "anthropic-messages" })
        .maxImages.value
    ).toBe(600)
    expect(
      resolveModel(
        "or-claude-opus-5.6",
        {},
        { settings: { wireApi: "anthropic-messages" } },
        {},
        {},
        { kind: "unorouter", api: "openai-completions", provider: "unorouter" }
      ).maxImages.value
    ).toBe(600)
    expect(
      resolveModel("claude-haiku-4-5-20251001", {}, {}, {}, {}, { kind: "anthropic", api: "anthropic-messages" })
        .maxImages.value
    ).toBe(100)
    expect(
      resolveModel(
        "museum-gpt",
        {},
        { prefill: "none" },
        {},
        {},
        { kind: "openai-chat", api: "openai-completions", provider: "openai" }
      ).prefill
    ).toEqual({ value: "none", source: "user" })
  })
})
