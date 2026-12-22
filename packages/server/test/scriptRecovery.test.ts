// What an interruption can prove about each real tool a script may call (spec/JAVASCRIPT.md §7),
// from the tools as the server registers them.
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { HARMLESS_READS, scriptRecovery } from "../src/agent/scriptJournal.ts"
import { readResultTool } from "../src/agent/tools/mcp.ts"
import { rollDice } from "../src/agent/tools/dice.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { serverLayer, testConfig } from "./support/config.ts"

/** Of the effect class `read`, and still not safe to call again: paid, or it acts on something. */
const READS_THAT_ACT = [
  "agent",
  "ask_helper",
  "ask_user",
  "cancel_agent",
  "check_card_update",
  "generate_image",
  "message_agent",
  "open_remote_card",
  "plugin_check"
]

it.live("every registered tool is classed by what it does, and only harmless reads as reads", () =>
  Effect.gen(function* () {
    const registry = yield* ExecutionRegistry
    const tools = [
      ...registry.rolloutTools.list(),
      ...registry.kindTools.list().map((entry) => entry.tool),
      ...registry.operationTools.list().map(registry.operationTool),
      ...registry.toolLoaders.list(),
      readResultTool
    ]
    const named = (recovery: string, effect: string) => [
      ...new Set(
        tools.filter((t) => t.effect === effect && scriptRecovery(t as never) === recovery).map((tool) => tool.id)
      )
    ]
    // A new `read` tool fails here until someone decides whether it is harmless.
    assert.deepStrictEqual(named("external", "read").toSorted(), READS_THAT_ACT)
    // `report_progress` is a subagent's own and in no registry here.
    assert.deepStrictEqual([...named("read", "read"), "report_progress"].toSorted(), [...HARMLESS_READS].toSorted())
    assert.isEmpty(named("receipted", "read"))
    assert.includeMembers(named("receipted", "chat_state"), ["write_note", "set_presence", "attach_image"])
    assert.isEmpty(named("external", "chat_state"))
    for (const effect of ["library", "setup", "outside", "files"]) {
      assert.isEmpty(named("read", effect))
      assert.isEmpty(named("receipted", effect))
      assert.isNotEmpty(named("external", effect))
    }
  }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
)

it("a plugin's tool under a shipped name proves nothing", () => {
  assert.strictEqual(scriptRecovery(rollDice), "read")
  const unnamed: { source?: string } = { ...rollDice }
  delete unnamed.source
  for (const tool of [unnamed, { ...rollDice, source: "file:///data/plugins/dice/server.mjs" }])
    for (const effect of ["read", "chat_state"] as const)
      assert.strictEqual(scriptRecovery({ ...rollDice, ...tool, effect, source: tool.source } as never), "external")
  const mcp = { connection: "c", connectionName: "S", host: "h", key: "s", catalogRevision: 1, tool: "send" }
  assert.strictEqual(scriptRecovery({ id: "mcp_s_send", effect: "mcp", mcp }), "mcp")
  assert.strictEqual(scriptRecovery({ id: "mcp_s_send", effect: "mcp" }), "external")
})
