import { describe, expect, it } from "vitest"
import { claudeRules, modelRules, samplersSent } from "../src/samplerRules.ts"

describe("Claude models that accept either temperature or Top P", () => {
  it.each([
    "claude-opus-4-5-20251101",
    "uno.claude-opus-4.5[1m]",
    "or-claude-opus-4-5",
    "anthropic/claude-sonnet-4.6:beta",
    "us.anthropic.claude-haiku-4-5-20251001-v1:0"
  ])("selects one sampler for %s on Chat Completions and Messages", (key) => {
    const defaults = { temperature: 0.7, top_p: 1 }
    const custom = { temperature: 0.7, top_p: 0.9 }
    expect(modelRules({ ...defaults }, "unorouter", key)).toEqual({ temperature: 0.7 })
    expect(modelRules({ ...custom }, "unorouter", key)).toEqual({ top_p: 0.9 })
    expect(claudeRules({ ...defaults }, key)).toEqual({ temperature: 0.7 })
    expect(claudeRules({ ...custom }, key)).toEqual({ top_p: 0.9 })
    for (const api of ["openai-completions", "anthropic-messages"]) {
      expect(samplersSent({ kind: "unorouter", api, key })).toEqual(expect.arrayContaining(["temperature", "top_p"]))
    }
  })

  it.each(["claude-opus-4-20250514", "claude-opus-4-10", "other-model"])("leaves %s alone", (key) => {
    const fields = { temperature: 0.7, top_p: 0.9 }
    expect(modelRules({ ...fields }, "unorouter", key)).toEqual(fields)
    expect(claudeRules({ ...fields }, key)).toEqual(fields)
  })
})
