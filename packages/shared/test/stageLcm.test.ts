// A persistent agent's summary settings over Main's (spec/PERSISTENT-AGENTS.md §4): what is stored,
// what follows Main live, and that Main is never changed by an agent.
import { describe, expect, it } from "vitest"
import type { WorkflowStage } from "../src/docs/workflow.ts"
import type { LcmDefaults } from "../src/lcmSettings.ts"
import { summaryModelBinding } from "../src/lcmSettings.ts"
import { persistentAgents, resolveStageLcm, stageLcmFields, stageLcmState, stageParam } from "../src/stageLcm.ts"
import { type ChatState, type FoldableEvent, foldState } from "../src/state.ts"

const event = (key: string, value: unknown, scope: string | null = null) =>
  ({ scope, data: { key, value } }) as FoldableEvent
const agent = (value: Record<string, unknown>, stageId = "research", workflow = "builtin:one") =>
  event("lcm.stage_settings", { workflow, stageId, ...value })
const main = [
  event("workflow.binding", { ref: "builtin:one" }),
  event("lcm.settings", { enabled: true, recentTarget: 12_000, recentMax: 20_000, tail: "Main's words" }),
  event("model.binding", { connection: "c", model: "chat" }),
  event("model.binding", { connection: "c", model: "narrator" }, "narrator")
]
const fold = (...events: ReadonlyArray<FoldableEvent>): ChatState => foldState([...main, ...events])

describe("stage summary settings", () => {
  it("the Writer's state is Main's own, untouched, whatever an agent sets", () => {
    const state = fold(agent({ enabled: false, tail: "Mine" }))
    expect(stageLcmState(state, "")).toBe(state)
    expect(state.lcm).toEqual({ enabled: true, recentTarget: 12_000, recentMax: 20_000, tail: "Main's words" })
    const before = JSON.stringify(state)
    stageLcmState(state, "research", { model: { connection: "c", model: "agent" } })
    expect(JSON.stringify(state)).toBe(before)
  })

  it("an agent without settings follows Main, and a later change of Main reaches it", () => {
    const plain = fold()
    expect(stageLcmState(plain, "research").lcm).toBe(plain.lcm)
    const own = agent({ tail: "Mine" })
    const later = fold(own, event("lcm.settings", { enabled: true, recentTarget: 5_000, recentMax: 9_000 }))
    expect(stageLcmState(later, "research").lcm).toEqual({
      enabled: true,
      recentTarget: 5_000,
      recentMax: 9_000,
      tail: "Mine"
    })
    expect(stageLcmState(later, "critic").lcm).toEqual(later.lcm)
  })

  it("a new entry replaces the agent's whole one, and an empty one follows Main again", () => {
    const set = fold(agent({ tail: "Mine", enabled: false }), agent({ enabled: false }))
    expect(stageLcmFields(set, "research")).toEqual({ enabled: false })
    const cleared = fold(agent({ tail: "Mine" }), agent({}))
    expect(stageLcmFields(cleared, "research")).toBeNull()
    expect("stageLcm" in cleared).toBe(false)
  })

  it("settings belong to their workflow: another with the same stage id has none, and coming back finds them", () => {
    const other = fold(agent({ enabled: false }), event("workflow.binding", { ref: "builtin:two" }))
    expect(stageLcmState(other, "research").lcm!.enabled).toBe(true)
    const back = foldState([event("workflow.binding", { ref: "builtin:one" })], other)
    expect(stageLcmState(back, "research").lcm!.enabled).toBe(false)
  })

  it("the summary model: same as current is the agent's, and Main's or its own chosen one stays", () => {
    const model = { connection: "c", model: "agent" }
    const summarizer = (state: ChatState, defaults: LcmDefaults | null = null) =>
      summaryModelBinding(stageLcmState(state, "research", { model }).modelBindings, defaults)?.model
    expect(summarizer(fold())).toBe("agent")
    const account = { summarizer: { connection: "c", model: "account" } } as unknown as LcmDefaults
    expect(summarizer(fold(), account)).toBe("account")
    const fixed = event("model.binding", { connection: "c", model: "fixed" }, "summarizer")
    expect(summarizer(fold(fixed), account)).toBe("fixed")
    expect(summarizer(fold(fixed, agent({ agentModel: true })), account)).toBe("agent")
    expect(summarizer(fold(fixed, agent({ connection: "d", model: "own" })), account)).toBe("own")
  })

  it("a pair left inverted by a change of Main is lowered where it is read, not in the store", () => {
    const state = fold(agent({ recentMax: 8_000 }))
    const { resolved, main: mains, customized, source } = resolveStageLcm(state, "research")
    expect(resolved.recentMax).toBe(8_000)
    expect(resolved.recentTarget).toBe(4_800)
    expect(mains.recentTarget).toBe(12_000)
    expect(customized).toEqual(["recentMax"])
    expect([source("recentMax"), source("recentTarget"), source("layerMax")]).toEqual(["agent", "chat", "builtin"])
    const target = resolveStageLcm(fold(agent({ recentTarget: 30_000 })), "research").resolved
    expect(target.recentTarget).toBeLessThan(target.recentMax)
  })

  it("only enabled persistent secondary stages have a history of their own", () => {
    const stage = (id: string, more: Partial<WorkflowStage>) =>
      ({ id, name: id, enabled: true, kind: "stage", continuity: "persistent", ...more }) as WorkflowStage
    const stages = [
      stage("a", {}),
      stage("off", { enabled: false }),
      stage("turn", { continuity: "per_turn" }),
      stage("reply", { kind: "reply" })
    ]
    expect(persistentAgents({ stages }).map((s) => s.id)).toEqual(["a"])
    expect(stageParam("")).toEqual({})
    expect(stageParam("a")).toEqual({ stageId: "a" })
  })
})
