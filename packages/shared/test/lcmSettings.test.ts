// The summarization settings' small rules (DESIGN §8): a maximum lowered past its target takes
// the target with it, and the instruction asks for the summary length in words.
import { describe, expect, it } from "vitest"
import {
  backlogLength,
  chunkSize,
  isStStockSummaryPrompt,
  lcmMisfits,
  loweredTarget,
  newChatLcm,
  resolveLcm,
  ST_STOCK_SUMMARY_PROMPTS,
  summaryWords
} from "../src/lcmSettings.ts"

describe("loweredTarget", () => {
  it("keeps the target while it is below the new maximum", () => {
    expect(loweredTarget(14_000, 18_000, 16_000)).toBeNull()
  })
  it("lowers it to the same share of the maximum, in hundreds", () => {
    expect(loweredTarget(14_000, 18_000, 10_000)).toBe(7700)
    expect(loweredTarget(12_000, 20_000, 12_000)).toBe(7200)
  })
  it("stays below a small maximum", () => {
    expect(loweredTarget(14_000, 18_000, 50)).toBe(49)
    expect(loweredTarget(19_000, 18_000, 10_000)).toBe(9999)
  })
})

describe("summary length", () => {
  it("is asked for in words, about 0.75 a token", () => {
    expect(summaryWords(600)).toBe(450)
    expect(summaryWords(75)).toBe(56)
    expect(summaryWords(1)).toBe(1)
  })
})

describe("the built-ins", () => {
  it("are recent 12,000/20,000 and summaries 14,000/18,000, without notes in summary requests", () => {
    const r = resolveLcm(null, null)
    expect([r.recentTarget, r.recentMax, r.layerTarget, r.layerMax, r.withNotes]).toEqual([
      12_000,
      20_000,
      14_000,
      18_000,
      false
    ])
  })
})

describe("summary preset choice", () => {
  it("resolves all three modes, preserves legacy booleans and gives a chat precedence", () => {
    expect(resolveLcm(null, null).withPreset).toBe("current")
    expect(resolveLcm({ withPreset: true }, null).withPreset).toBe("current")
    expect(resolveLcm({ withPreset: false }, null).withPreset).toBe("raw")
    expect(resolveLcm(null, { withPreset: "raw" }).withPreset).toBe("raw")
    const specific = "specific" as const
    expect(resolveLcm(null, { withPreset: specific }).withPreset).toEqual(specific)
    expect(resolveLcm({ withPreset: "current" }, { withPreset: specific }).withPreset).toBe("current")
    expect(resolveLcm({ withPreset: specific }, { withPreset: "raw" }).withPreset).toEqual(specific)
    expect(resolveLcm({}, { withPreset: specific }).from.withPreset).toBe("account")
    expect(resolveLcm({ withPreset: specific }, null).from.withPreset).toBe("chat")
    const accountRef = "account-summary" as import("../src/library.ts").RefId
    const chatRef = "chat-summary" as import("../src/library.ts").RefId
    const defaults = { withPreset: specific, preset: accountRef }
    expect(newChatLcm(defaults)).toMatchObject(defaults)
    expect(resolveLcm({ withPreset: specific, preset: chatRef }, defaults).preset).toBe(chatRef)
    expect(resolveLcm({}, defaults).preset).toBe(accountRef)
  })
})

describe("summary style", () => {
  it("is a reply by default, follows the account, and a chat takes precedence", () => {
    expect(resolveLcm(null, null).style).toBe("direct")
    expect(resolveLcm({}, { style: "tool" }).style).toBe("tool")
    expect(resolveLcm({}, { style: "tool" }).from.style).toBe("account")
    expect(resolveLcm({ style: "direct" }, { style: "tool" }).style).toBe("direct")
    expect(newChatLcm({ style: "tool" }).style).toBe("tool")
  })
})

describe("the instruction", () => {
  it("is never copied into a new chat, which follows the account's", () => {
    const chat = newChatLcm({ tail: "My instruction." })
    expect(chat.tail).toBeUndefined()
    expect(resolveLcm(chat, { tail: "Changed later." }).tail).toBe("Changed later.")
    expect(resolveLcm(chat, { tail: "Changed later." }).from.tail).toBe("account")
  })
  it("recognizes ST's stock Summarize prompts, with or without brackets", () => {
    for (const prompt of ST_STOCK_SUMMARY_PROMPTS) {
      expect(isStStockSummaryPrompt(prompt)).toBe(true)
      expect(isStStockSummaryPrompt(`[${prompt}]`)).toBe(true)
      expect(isStStockSummaryPrompt(` [${prompt}]\n`)).toBe(true)
      expect(isStStockSummaryPrompt(prompt.replace("{{words}}", "200"))).toBe(false)
    }
    expect(ST_STOCK_SUMMARY_PROMPTS).toHaveLength(3)
    expect(isStStockSummaryPrompt("Summarize the story.")).toBe(false)
  })
})

describe("chunk sizes", () => {
  const owner = { target: 12_000, maximum: 20_000 }
  it("is the whole recent band when automatic: one summary a round", () => {
    expect(chunkSize(null, owner)).toBe(8000)
    expect(chunkSize(3000, owner)).toBe(3000)
  })
  it("says so only when the chunk is more than the band", () => {
    const r = { recentTarget: 12_000, recentMax: 20_000, layerTarget: 14_000, layerMax: 18_000 }
    expect(lcmMisfits({ ...r, leafInput: 8000 }, null)).toEqual([])
    expect(lcmMisfits({ ...r, leafInput: 8001 }, null).map((m) => m.field)).toEqual(["leafInput"])
  })
  it("older history is 32,000 built in and asks for a longer summary, capped at four times", () => {
    expect(resolveLcm(null, null).backlogInput).toBe(32_000)
    expect(backlogLength(600, 32_000)).toBe(2400)
    expect(backlogLength(600, 16_000)).toBe(1200)
    expect(backlogLength(600, 4000)).toBe(600)
    expect(backlogLength(600, 100_000)).toBe(2400)
    expect(backlogLength(1000, 12_000)).toBe(1500)
  })
  it("a new chat copies the older-history size only when the account sets it", () => {
    expect(newChatLcm(null).backlogInput).toBeUndefined()
    expect(newChatLcm({ backlogInput: 20_000 }).backlogInput).toBe(20_000)
  })
})
