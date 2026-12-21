// Who receives a note, as the Notes panel works it out (spec/NOTE-AUDIENCES.md §2).
import { assert, describe, it } from "@effect/vitest"
import {
  ALL_NOTES,
  audienceView,
  everyAgent,
  keptAfter,
  namedAgents,
  withAgent
} from "../src/features/chat/noteAudience.ts"

const agents = [
  { id: "main", name: "Writer" },
  { id: "w/researcher", name: "Researcher" },
  { id: "w/director", name: "Director" }
]

describe("choosing agents", () => {
  it("unticking one of All agents leaves the others, and the last one stays", () => {
    assert.deepStrictEqual(withAgent(null, agents, "main", false), ["w/researcher", "w/director"])
    assert.deepStrictEqual(withAgent(["main"], agents, "w/director", true), ["main", "w/director"])
    assert.isNull(withAgent(["main"], agents, "main", false))
  })

  it("keeps agents of another workflow through a tick", () =>
    assert.deepStrictEqual(withAgent(["old/scout", "main"], agents, "main", false), ["old/scout"]))
})

describe("the audience's name", () => {
  it("tells All agents from every agent ticked", () => {
    assert.strictEqual(audienceView(null, agents).label, "All agents")
    assert.strictEqual(audienceView(everyAgent(agents), agents).label, "Writer + 2 more")
    assert.strictEqual(audienceView(["w/director", "main"], agents).label, "Writer, Director")
  })

  it("says when nobody here receives it, and who it was for", () => {
    const view = audienceView(["old/scout"], agents, [{ id: "old/scout", name: "Scout", workflow: "Raid" }])
    assert.isTrue(view.nobody)
    assert.strictEqual(view.label, "No agent here")
    assert.strictEqual(view.full, "Scout (Raid)")
  })

  it("tells agents of one name apart", () =>
    assert.deepStrictEqual(
      namedAgents([
        { id: "w/a", name: "Critic" },
        { id: "w/b", name: "Critic" }
      ]).map((agent) => agent.name),
      ["Critic (a)", "Critic (b)"]
    ))
})

describe("a note taken from the tab's agent", () => {
  const tab = "w/researcher"
  it("stays in that tab with an undo, and nowhere else", () => {
    assert.deepStrictEqual(keptAfter(undefined, tab, null, ["main"]), { tab, undo: { before: null, after: ["main"] } })
    assert.isUndefined(keptAfter(undefined, ALL_NOTES, null, ["main"]))
    assert.isUndefined(keptAfter(undefined, "main", null, ["main"]))
  })

  it("undoes to when the agent had it after a further change, and is over once it has it again", () => {
    const kept = keptAfter(undefined, tab, [tab, "w/director"], ["w/director"])
    assert.deepStrictEqual(keptAfter(kept, tab, ["w/director"], ["main"]), {
      tab,
      undo: { before: [tab, "w/director"], after: ["main"] }
    })
    assert.isUndefined(keptAfter(kept, tab, ["w/director"], ["w/director", tab]))
  })
})
