// A run's frozen JavaScript record as the Request Inspector shows it (spec/JAVASCRIPT.md §3, §7),
// from offers planned for each provider's wire. Synthetic definitions only; nothing is sent.
import { JavaScriptOffer } from "@dreamspan/shared/javaScriptOffer.ts"
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { CALL_TOOL } from "../src/agent/dispatcher.ts"
import { javaScriptCatalog, RUN_JS } from "../src/agent/javascript/catalog.ts"
import { capturedNames, recordedDefinitions, recordedJavaScript } from "../src/agent/javascript/recordedOffer.ts"
import { forkOffer, type JavaScriptMode } from "../src/agent/javascript/wireOffer.ts"
import type { FrozenTool } from "../src/agent/tools.ts"
import {
  ask,
  chat,
  deferredTools,
  definition,
  dice,
  finish,
  names,
  plan,
  type Planned,
  tool,
  type Wire,
  wires,
  work
} from "./support/javascriptWire.ts"

const SECRET = "synthetic-function-source"
const remote = tool("mcp_atlas_lookup", {
  mcp: {
    connection: "c1",
    connectionName: "Atlas",
    host: "atlas.invalid",
    key: "atlas",
    catalogRevision: 1,
    tool: "lookup"
  }
})
const offered = [...work, remote, finish]
const input = { tools: offered }
const frozenFunction = {
  name: "scout_room",
  source: { kind: "chat" },
  functionId: "f1",
  revisionId: "r1",
  description: `Description ${SECRET}`,
  body: SECRET,
  parameters: {},
  result: null,
  uses: { tools: [], functions: [] }
}
/** What the planner adds to `RunJavaScript`, read back from a stored snapshot. */
const stored = ({ offer, javaScript }: Planned, mode: JavaScriptMode, over: Record<string, unknown> = {}): unknown =>
  JSON.parse(
    JSON.stringify({
      mode,
      source: "account",
      apiVersion: 1,
      wire: javaScript,
      offer: { ...offer, native: offer.native ? [...offer.native] : null },
      offered: [...offered, javaScript?.tool],
      loading: null,
      catalog: input,
      functions: [frozenFunction],
      libraryVersion: "1",
      ...over
    })
  )
const planned = (wire: Wire, mode: JavaScriptMode) =>
  plan(wire, mode, javaScriptCatalog(input), [...work, remote], [finish])

describe.each(wires)("$label", (wire) => {
  it("names what scripts could call, apart from the controls called natively", () => {
    const callable = javaScriptCatalog(input).tools
    for (const mode of ["mixed", "only"] as const) {
      const shown = recordedJavaScript(stored(planned(wire, mode), mode), [])!
      assert.deepStrictEqual(Schema.decodeUnknownSync(JavaScriptOffer)(JSON.parse(JSON.stringify(shown))), shown)
      assert.strictEqual(shown.mode, mode)
      assert.strictEqual(shown.source, "account")
      assert.deepStrictEqual(names(shown.callable!.tools), names(callable))
      assert.deepStrictEqual(shown.callable!.tools.at(-1), { name: remote.name, server: "Atlas" })
      assert.deepStrictEqual(shown.callable!.functions, ["scout_room"])
      assert.deepStrictEqual(shown.controls?.toSorted(), names([ask, finish]).toSorted())
      assert.notProperty(shown, "refused")
      assert.notInclude(JSON.stringify(shown), SECRET)
      assert.notInclude(JSON.stringify(shown), "Definition of")
      // Only loads nothing on the wire: its scripts call deferred tools as they are.
      assert.deepStrictEqual(
        shown.loading,
        mode === "only"
          ? undefined
          : { how: wire.loading === "dispatcher" ? "dispatcher" : "native", names: names(deferredTools) }
      )
    }
  })

  it("gives a fork its own calls, not those its parent's definitions declare", () => {
    const own: ReadonlyArray<FrozenTool> = [dice]
    for (const mode of ["mixed", "only"] as const) {
      const parent = planned(wire, mode)
      const offer = forkOffer({ parent: parent.offer, javaScript: parent.javaScript, own })
      const shown = recordedJavaScript(
        stored({ ...parent, offer }, mode, { catalog: { tools: own }, functions: undefined }),
        [],
        { own: names(own), fork: names(offered) }
      )!
      assert.strictEqual(shown.actor, "fork")
      assert.deepStrictEqual(shown.callable, { tools: [{ name: dice.name }], functions: null })
      assert.deepStrictEqual(shown.controls, [], "its parent's endings are declared, never its own")
      assert.includeMembers([...shown.refused!], names([ask, finish]))
      for (const name of [RUN_JS, CALL_TOOL, dice.name]) assert.notInclude(shown.refused!, name)
      if (mode === "mixed") assert.includeMembers([...shown.refused!], names([remote, ...deferredTools]))
      assert.notProperty(shown, "loading", "its parent's deferred tools never load for it")
    }
  })

  it("says a fork loads only the deferred tools it has itself", () => {
    const own: ReadonlyArray<FrozenTool> = [dice, deferredTools[0]!]
    const parent = planned(wire, "mixed")
    const offer = forkOffer({ parent: parent.offer, javaScript: parent.javaScript, own })
    const shown = recordedJavaScript(stored({ ...parent, offer }, "mixed", { catalog: { tools: own } }), [], {
      own: names(own),
      fork: names(offered)
    })!
    assert.deepStrictEqual(shown.loading, {
      how: wire.loading === "dispatcher" ? "dispatcher" : "native",
      names: [deferredTools[0]!.name]
    })
    assert.include(shown.refused!, deferredTools[1]!.name)
  })
})

describe("what a record doesn't hold", () => {
  it("is nothing for a run from before the feature or a stage never planned", () => {
    assert.isUndefined(recordedJavaScript(undefined, [RUN_JS]))
    assert.isUndefined(recordedJavaScript(null, [RUN_JS]))
  })

  it("is said not to be recorded, never worked out from the tools the run had", () => {
    const early = { mode: "mixed", source: "release", apiVersion: 1 }
    assert.deepStrictEqual(recordedJavaScript(early, []), {
      mode: "mixed",
      source: "release",
      callable: null,
      controls: null
    })
    // The controls its requests were captured with are what was sent.
    assert.deepStrictEqual(recordedJavaScript(early, [dice.name, finish.name, CALL_TOOL, RUN_JS])!.controls, [
      finish.name
    ])
    // Nor are a fork's its parent's, in Only as in Mixed, before its offer is frozen.
    for (const mode of ["mixed", "only"] as const) {
      const fork = { own: [dice.name], fork: names([dice, ask, finish]) }
      const shown = recordedJavaScript({ ...early, mode }, names([dice, ask, finish]), fork)!
      assert.deepStrictEqual(shown.controls, [])
      assert.deepStrictEqual(shown.refused, names([ask, finish]))
      const asks = { ...fork, own: names([dice, ask]) }
      assert.deepStrictEqual(recordedJavaScript({ ...early, mode }, [], asks)!.controls, [ask.name])
    }
    // A subagent's is marked its own even with nothing more recorded.
    assert.strictEqual(recordedJavaScript(early, [], { own: [] })!.actor, "subagent")
  })

  it("keeps Off to its mode, source and what was withheld", () => {
    const off = { mode: "off", source: "account", apiVersion: 1, withheld: "only" }
    assert.deepStrictEqual(recordedJavaScript(off, [finish.name]), {
      mode: "off",
      source: "account",
      withheld: "only",
      callable: null,
      controls: null
    })
  })

  it("shows a record it can't read as unreadable, part by part", () => {
    for (const record of ["mixed", [], { mode: "later", source: 4, withheld: {} }])
      assert.deepStrictEqual(recordedJavaScript(record, []), { mode: null, callable: null, controls: null })
    const odd = { mode: "mixed", source: "later", offer: [], wire: 3, catalog: { tools: [null, { name: 2 }, dice] } }
    assert.deepStrictEqual(recordedJavaScript(odd, []), {
      mode: "mixed",
      callable: { tools: [{ name: dice.name }], functions: null },
      controls: null
    })
    assert.deepStrictEqual(recordedDefinitions({ offered: [null, { name: "x" }, dice], wire: { tool: 1 } }), [dice])
    assert.deepStrictEqual(recordedDefinitions(null), [])
  })

  it("names the captured definitions once each", () => {
    const json = JSON.stringify(definition(dice))
    assert.deepStrictEqual(capturedNames({ definitions: { a: json, b: json } }), [dice.name])
    assert.deepStrictEqual(capturedNames(undefined), [])
    assert.deepStrictEqual(recordedJavaScript(stored(planned(chat, "off"), "off"), [])!.callable, null)
  })
})
