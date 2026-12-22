import { describe, expect, it } from "vitest"
import { GenerationDefaults } from "../src/generation.ts"
import {
  type JavaScriptChatChoice,
  type JavaScriptMode,
  resolveStageJavaScript,
  resolveWorkshopJavaScript,
  stageHasTools
} from "../src/javaScriptMode.ts"
import { branchOwned, foldState, type FoldableEvent } from "../src/state.ts"

const before: JavaScriptChatChoice = {}
const follows: JavaScriptChatChoice = { javaScriptFollowsAccount: true }
const stage = (
  own: JavaScriptMode | undefined,
  chat: JavaScriptChatChoice,
  account: JavaScriptMode | null,
  { hasTools = true, available = true } = {}
) => resolveStageJavaScript({ stage: { javaScript: own }, chat, account, hasTools, available })

describe("JavaScript mode resolution", () => {
  it("resolves one workflow differently in a chat from before the feature and a new one", () => {
    expect(stage(undefined, before, "only")).toEqual({ _tag: "Resolved", mode: "off", source: "chat" })
    expect(stage(undefined, follows, "only")).toEqual({ _tag: "Resolved", mode: "only", source: "account" })
    expect(stage(undefined, follows, null)).toEqual({ _tag: "Resolved", mode: "mixed", source: "release" })
    expect(stage(undefined, follows, "off")).toEqual({ _tag: "Resolved", mode: "off", source: "account" })
  })

  it("puts the stage's own choice first, an explicit Off included", () => {
    expect(stage("off", follows, "only")).toEqual({ _tag: "Resolved", mode: "off", source: "stage" })
    expect(stage("mixed", before, "off")).toEqual({ _tag: "Resolved", mode: "mixed", source: "stage" })
  })

  it("never makes a run without tools a tool run unless the stage says so", () => {
    for (const chat of [before, follows])
      expect(stage(undefined, chat, "only", { hasTools: false })).toEqual({
        _tag: "Resolved",
        mode: "off",
        source: "no_tools"
      })
    expect(stage("only", before, null, { hasTools: false })).toEqual({
      _tag: "Resolved",
      mode: "only",
      source: "stage",
      addsToolRun: true
    })
    expect(stage("off", follows, null, { hasTools: false })).not.toHaveProperty("addsToolRun")
  })

  it("keeps direct calls where the runtime is missing, and refuses an explicit choice", () => {
    expect(stage(undefined, follows, "only", { available: false })).toEqual({
      _tag: "Resolved",
      mode: "off",
      source: "account",
      withheld: "only"
    })
    expect(stage(undefined, before, "only", { available: false })).toEqual({
      _tag: "Resolved",
      mode: "off",
      source: "chat"
    })
    expect(stage("off", follows, null, { available: false })).toEqual({
      _tag: "Resolved",
      mode: "off",
      source: "stage"
    })
    expect(stage("mixed", follows, null, { available: false })).toMatchObject({
      _tag: "Unavailable",
      requested: "mixed",
      source: "stage"
    })
    // An account's Off and a run without tools withhold nothing.
    expect(stage(undefined, follows, "off", { available: false })).not.toHaveProperty("withheld")
    expect(stage(undefined, follows, "only", { available: false, hasTools: false })).toEqual({
      _tag: "Resolved",
      mode: "off",
      source: "no_tools"
    })
  })

  it("resolves a workshop's own mode, which a story's stages ignore", () => {
    const chat = { ...follows, javaScript: "off" } as const
    expect(resolveWorkshopJavaScript({ available: true, chat, account: "only" })).toEqual({
      _tag: "Resolved",
      mode: "off",
      source: "workshop"
    })
    expect(stage(undefined, chat, "only")).toMatchObject({ mode: "only", source: "account" })
    expect(resolveWorkshopJavaScript({ available: true, chat: before, account: "only" })).toMatchObject({
      mode: "off",
      source: "chat"
    })
    expect(resolveWorkshopJavaScript({ available: false, chat: { javaScript: "only" }, account: null })).toMatchObject({
      _tag: "Unavailable",
      source: "workshop"
    })
    // Why, where that's known, and what to do about it.
    expect(
      resolveWorkshopJavaScript({
        available: false,
        unavailable: "Synthetic reason",
        chat: { javaScript: "only" },
        account: null
      })
    ).toMatchObject({
      message:
        "Synthetic reason. Set Tool calls to Off or Inherit for this workshop, or ask an administrator to make JavaScript available."
    })
  })

  it("counts a Tool slot only with something in it", () => {
    const slots = { builtinTools: [], toolSlots: ["research"] }
    expect(stageHasTools(slots, {})).toBe(false)
    expect(stageHasTools(slots, { research: { items: [] } })).toBe(false)
    expect(stageHasTools(slots, { research: { items: [1] } })).toBe(true)
    expect(stageHasTools({ builtinTools: ["roll_dice"], toolSlots: [] }, {})).toBe(true)
  })

  it("folds the branch's choices, and drops them when cleared", () => {
    const event = (key: string, value: unknown) => ({ scope: null, data: { key, value } }) as FoldableEvent
    const set = [event("agent.javascript_default", { on: true }), event("agent.javascript", { mode: "only" })]
    expect(foldState(set)).toMatchObject({ javaScriptFollowsAccount: true, javaScript: "only" })
    expect(
      foldState([...set, event("agent.javascript_default", { on: false }), event("agent.javascript", { mode: null })])
    ).toEqual(foldState([]))
    expect(branchOwned.has("agent.javascript") && branchOwned.has("agent.javascript_default")).toBe(true)
  })

  it("reads stored defaults that never chose", () => {
    expect(new GenerationDefaults({ model: null, preset: null })).not.toHaveProperty("javaScript")
  })
})
