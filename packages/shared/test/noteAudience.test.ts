// Who receives a note (spec/NOTE-AUDIENCES.md): stage identities, the shared predicate, and the
// branch event it reads. Synthetic ids only.
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { getBuiltinWorkflow } from "../src/builtins/workflows.ts"
import type { EntityId } from "../src/chat.ts"
import {
  NoteAudience,
  noteAgentId,
  noteAgentsOf,
  receivesNote,
  sameAudience,
  WRITER_AGENT
} from "../src/noteAudience.ts"
import { foldState, type FoldableEvent } from "../src/state.ts"

const accepts = Schema.is(NoteAudience)
const note = "note-1" as EntityId
const set = (agents: ReadonlyArray<string> | null): FoldableEvent => ({
  scope: null,
  data: { key: "note.audience", value: { note, agents } }
})

describe("agent identities", () => {
  it("keeps one Writer across workflows, and tells equal stage ids of two workflows apart", () => {
    const reply = { id: "reply", kind: "reply" } as const
    const stage = { id: "researcher", kind: "stage" } as const
    expect(noteAgentId("builtin:plain", reply)).toBe(WRITER_AGENT)
    expect(noteAgentId("workflow-a", reply)).toBe(WRITER_AGENT)
    expect(noteAgentId("workflow-a", stage)).not.toBe(noteAgentId("workflow-b", stage))
  })
  it("names the stages of a workflow, the reply stage as Writer", () => {
    const { ref, doc } = getBuiltinWorkflow("builtin:research-writer")!
    expect(noteAgentsOf(ref, doc)).toEqual([
      { id: "builtin:research-writer/researcher", name: "Researcher" },
      { id: "main", name: "Writer" }
    ])
  })
  it("takes null or a nonempty selection of distinct agents", () => {
    expect(accepts(null)).toBe(true)
    expect(accepts(["main", "builtin:research-writer/researcher"])).toBe(true)
    for (const bad of [[], ["main", "main"], ["researcher"], ["/x"], ["wf/"], ["wf/__proto__"], ["w f/x"]])
      expect(accepts(bad)).toBe(false)
  })
  it("tells a selection of every agent from All agents", () => {
    expect(sameAudience(null, ["main"])).toBe(false)
    expect(sameAudience(["a/x", "main"], ["main", "a/x"])).toBe(true)
  })
})

describe("the branch event", () => {
  it("restricts a note until it's set back to all agents", () => {
    expect(foldState([]).noteAudiences).toBeUndefined()
    expect(foldState([set(["main"])]).noteAudiences).toEqual({ [note]: ["main"] })
    expect(foldState([set(["main"]), set(null)]).noteAudiences).toEqual({})
  })
  it("ignores a stored value that names nobody, rather than widening or emptying it", () => {
    const empty = { scope: null, data: { key: "note.audience", value: { note, agents: [] } } } as never
    expect(foldState([set(["main"]), empty]).noteAudiences).toEqual({ [note]: ["main"] })
  })
})

describe("who receives a note", () => {
  const plain = { entity: note, doc: {} }
  it("lets everyone read an unrestricted note, and only the chosen a restricted one", () => {
    expect(receivesNote(undefined, plain, undefined)).toBe(true)
    expect(receivesNote({ [note]: ["main"] }, plain, "main")).toBe(true)
    expect(receivesNote({ [note]: ["main"] }, plain, "wf/researcher")).toBe(false)
  })
  it("never lets a request that names no agent read a restricted note", () => {
    expect(receivesNote({ [note]: ["main"] }, plain, undefined)).toBe(false)
  })
  it("gives a moved passage's replacement to every agent", () => {
    const companion = { entity: note, doc: { move_group: "g", replaces: { kind: "card_field", field: "description" } } }
    expect(receivesNote({ [note]: ["main"] }, companion, "wf/researcher")).toBe(true)
  })
})
