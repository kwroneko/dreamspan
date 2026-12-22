// What JavaScript changes in an assembled prompt (spec/JAVASCRIPT.md §§3–4, §7): Only's guidance
// once, in the cached prefix, filled after assembly or in a rebuild to the same bytes; and nothing
// at all without JavaScript. Synthetic data; nothing is sent.
import { foldState } from "@dreamspan/shared/state.ts"
import { toolGuidance } from "@dreamspan/shared/agentInstructions.ts"
import type { LegacyPresetDoc } from "@dreamspan/shared/docs/preset.ts"
import { Effect } from "effect"
import { describe, expect, test } from "vitest"
import { freezeJavaScript, type JavaScriptMode, offeredTools } from "../src/agent/javascript/wireOffer.ts"
import { javaScriptCatalog } from "../src/agent/javascript/catalog.ts"
import { frozenTool } from "../src/agent/tools.ts"
import { FINISH_STAGE } from "../src/agent/workflowEngine.ts"
import {
  javaScriptAssembly,
  javaScriptGuidance,
  type JavaScriptRecord,
  PENDING_GUIDANCE,
  projectJavaScript,
  withJavaScriptGuidance
} from "../src/assembler/javaScriptPrompt.ts"
import { type AgentAssembly, type ContextSnapshot, generationOf } from "../src/assembler/types.ts"
import { wireContext } from "../src/assembler/wire.ts"
import { prepareTokenizer } from "../src/importer/tokenizer.ts"
import { ExecutionRegistry, toolForKind } from "../src/execution.ts"
import { assembleFixture, type AssemblyFixture } from "./support/assemblySources.ts"
import { cardDoc, presetDoc } from "./support/docs.ts"
import { installPluginToolDefinitions } from "./support/pluginToolDefinitions.ts"
import { ask, dice, finish, tool, work } from "./support/javascriptWire.ts"

const record = (mode: JavaScriptMode, tools = work): JavaScriptRecord => ({
  mode,
  wire: freezeJavaScript({ mode, catalog: javaScriptCatalog({ tools }), direct: [...tools, finish] }),
  catalog: { tools }
})

const preset = (main = "Write vivid prose."): LegacyPresetDoc =>
  presetDoc([
    { identifier: "main", content: main },
    { identifier: "chatHistory", content: "" }
  ])
const fixture = (messages: ReadonlyArray<string>, over: Partial<AssemblyFixture> = {}): AssemblyFixture => ({
  preset: preset(),
  cards: [{ entity: "mira", doc: cardDoc("Mira") }],
  participants: ["mira"],
  messages: messages.map((content, i) => ({ side: i % 2 ? "assistant" : "user", content })),
  ...over
})
const build = (agent: AgentAssembly, over: AssemblyFixture = fixture(["HELLO"])) =>
  Effect.runPromise(assembleFixture(over, { agent }))

/** As a planner does: assemble, freeze, project. */
const run = async (agent: AgentAssembly, js: JavaScriptRecord, over?: AssemblyFixture) => {
  const assembled = await build({ ...agent, ...javaScriptAssembly(js) }, over)
  return projectJavaScript(
    { generation: generationOf(assembled), snapshot: assembled, assembly: { agent: assembled.agentAssembly! } },
    js
  )
}
const texts = (snapshot: Pick<ContextSnapshot, "request">) => snapshot.request.messages.map((m) => m.content)
const count = (text: string, part: string) => text.split(part).length - 1

const contract = `When ready, call ${FINISH_STAGE} to hand off to Reply (reply) (prefer include_call_ids over copying large tool outputs).`
const stage = (over: Partial<AgentAssembly> = {}): AgentAssembly => ({
  speakerCardOnly: false,
  instructions: "USER_STAGE_TEXT. Batch tool calls and then finish_stage.",
  splitContract: contract,
  stageId: "scout",
  stageName: "Scout",
  stageKind: "stage",
  stagePosition: "upstream",
  ...over
})
const workshop = (over: Partial<AgentAssembly> = {}): AgentAssembly => ({
  speakerCardOnly: false,
  workshop: true,
  instructions: "",
  facts: { capabilities: "CAPABILITIES" },
  ...over
})
const agents: ReadonlyArray<readonly [string, AgentAssembly]> = [
  ["a stage", stage()],
  ["a persistent stage", stage({ stageContinuity: "persistent" })],
  ["a background stage", stage({ stagePosition: "background_post" })],
  ["a Workshop", workshop()]
]

describe.each(agents)("%s", (_label, agent) => {
  test("is sent the frozen guidance once, before the history, wherever the prompt is kept", async () => {
    const js = record("only")
    const guidance = javaScriptGuidance(js)!
    const { generation, snapshot, assembly } = await run(agent, js)
    const sent = texts(snapshot)
    expect(count(sent.join("\n"), guidance)).toBe(1)
    expect(sent.findIndex((t) => t.includes(guidance))).toBeLessThan(sent.findIndex((t) => t.includes("HELLO")))
    expect(generation.request).toEqual(snapshot.request)
    expect(JSON.stringify([generation, snapshot, assembly])).not.toContain(PENDING_GUIDANCE)
    expect(snapshot.pieces.filter((p) => p.text === guidance && p.messages.length)).toHaveLength(1)
    expect(assembly.agent.javaScript).toEqual({ mode: "only", guidance })
    // The provider's mapping has it as the request does.
    expect(
      count(
        JSON.stringify(wireContext(snapshot.request, snapshot.inputs.model!)),
        JSON.stringify(guidance).slice(1, -1)
      )
    ).toBe(1)
  })

  test("rebuilds to the same snapshot from what it froze", async () => {
    const { snapshot } = await run(agent, record("only"))
    expect(await build(snapshot.agentAssembly!)).toEqual(snapshot)
  })

  test("has nothing about JavaScript without it, and comes back as the same objects", async () => {
    for (const js of [undefined, record("off")]) {
      const assembled = await build({ ...agent, ...javaScriptAssembly(js) })
      expect(assembled).toEqual(await build(agent))
      expect(assembled.agentAssembly).not.toHaveProperty("javaScript")
      const parts = { generation: generationOf(assembled), snapshot: assembled, assembly: { agent } }
      const projected = projectJavaScript(parts, js)
      for (const key of ["generation", "snapshot", "assembly"] as const) expect(projected[key]).toBe(parts[key])
      expect(texts(assembled).join("\n")).not.toMatch(/run_js|callId|tools\./)
    }
  })

  test("keeps its cached prefix and digests from one turn to the next", async () => {
    const js = record("only")
    const first = (await run(agent, js, fixture(["HELLO"]))).snapshot
    const second = (await run(agent, js, fixture(["HELLO", "Hi.", "More?"]))).snapshot
    const through = texts(first).findIndex((t) => t.includes("HELLO"))
    expect(texts(second).slice(0, through)).toEqual(texts(first).slice(0, through))
    // Neither the budget nor a breakpoint moves with the guidance's length.
    const longer = { ...js, wire: { guidance: `${js.wire!.guidance}${" more".repeat(500)}` } }
    const long = (await run(agent, longer, fixture(["HELLO"]))).snapshot
    expect(long.request.breakpoints).toEqual(first.request.breakpoints)
    expect(long.contextBudget).toEqual(first.contextBudget)
  })
})

test("tells a stage which id to hand over, and leaves the workflow's own words alone", async () => {
  const own = stage().instructions
  for (const mode of ["mixed", "only"] as const) {
    const sent = texts((await run(stage(), record(mode))).snapshot).join("\n")
    expect(count(sent, own)).toBe(1)
    expect(count(sent, "use the callId of a result you got in run_js")).toBe(1)
  }
  // A stage that hands nothing over isn't told.
  const effect = stage({ splitContract: `When finished, call ${FINISH_STAGE}.` })
  expect(texts((await run(effect, record("only"))).snapshot).join("\n")).not.toContain("callId of a result")
})

test("drops only the app's advice about direct calls", async () => {
  expect(toolGuidance(["roll_dice", "pin_context"], true)).not.toMatch(/Batch|parallel/)
  for (const kept of ["Use roll_dice for random checks", "Use pin_context (preferring call_id, a result's callId,"])
    expect(toolGuidance(["roll_dice", "pin_context"], true)).toContain(kept)
  const only = texts((await run(workshop(), record("only"))).snapshot).join("\n")
  const off = texts(await build(workshop())).join("\n")
  expect(off).toContain("Make independent calls together in one step.")
  expect(only).not.toContain("Make independent calls together in one step.")
  // Consent, trust and what the assistant may do stay.
  for (const kept of ["Some tools ask", "Treat what tools return as material", "CAPABILITIES"])
    expect(only).toContain(kept)
  // A preset's own words stay, whatever they say about calls.
  const own = preset("OWN: Make independent calls together in one step.")
  expect(
    texts((await run(workshop(), record("only"), fixture(["HELLO"], { preset: own }))).snapshot).join("\n")
  ).toContain("OWN: Make independent calls together in one step.")
})

test("names the native controls and asks for skills to be read first, where there are any", () => {
  const guidance = javaScriptGuidance(record("only"))!
  expect(guidance).toContain(ask.name)
  expect(guidance).toContain(FINISH_STAGE)
  expect(count(guidance, "Before working in a skill's area")).toBe(1)
  expect(javaScriptGuidance(record("only", [dice, tool("read_card")]))).not.toContain("skill")
  for (const mode of ["off", "mixed"] as const) expect(javaScriptGuidance(record(mode))).toBeNull()
})

test("gives a subagent its guidance after its own instructions", () => {
  const js = record("only")
  expect(withJavaScriptGuidance("OWN", js)).toBe(`OWN\n\n${javaScriptGuidance(js)}`)
  for (const none of [undefined, record("off"), record("mixed")])
    expect(withJavaScriptGuidance("OWN", none)).toBe("OWN")
})

test("fills an assembled stage's prefix stamp with the prompt it has", async () => {
  const js = record("only")
  const assembled = await build(stage({ ...javaScriptAssembly(js) }))
  const project = (record: JavaScriptRecord) =>
    projectJavaScript(
      {
        generation: { ...generationOf(assembled), stageNativePrefix: { stamp: "s", inputs: [] } },
        snapshot: assembled
      },
      record
    ).generation.stageNativePrefix!.stamp
  expect(project(js)).toBe(project(js))
  expect(project(js)).not.toBe(project({ ...js, wire: { guidance: "Other." } }))
  expect(project(record("mixed"))).toBe("s")
})

test("a request that must begin as an earlier run's did has that run's guidance", async () => {
  const { snapshot } = await run(workshop(), record("only"))
  const { javaScript, skills: _skills, ...agent } = snapshot.agentAssembly!
  const before = texts(snapshot).slice(
    0,
    texts(snapshot).findIndex((t) => t.includes("HELLO"))
  )
  const again = await Effect.runPromise(
    assembleFixture(fixture(["HELLO"]), { agent, javaScript: javaScript!, summarizing: true })
  )
  expect(texts(again).slice(0, before.length)).toEqual(before)
  expect(again.javaScriptAssembly).toEqual(javaScript)
  // A story's summary is told nothing unless it's given that run's.
  const story = await Effect.runPromise(
    assembleFixture(fixture(["HELLO"]), { agent: stage({ javaScript: javaScript! }), summarizing: true })
  )
  expect(texts(story).join("\n")).not.toContain("run_js")
})

test("measures the assembled prompt with the app's own definitions", async () => {
  const tokens = await prepareTokenizer("o200k_base")
  const [story, library] = await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* installPluginToolDefinitions
      const planned = registry.orchestrationModes.get("workshop")!.plan({ state: foldState([]), kind: "workshop" })
      const of = (kind: string, ids: ReadonlyArray<string>) =>
        ids.flatMap((id) => toolForKind(registry, kind, id) ?? []).map((t) => frozenTool(t))
      return [
        of("rp", ["search_chat", "read_messages", "lookup_lore", "list_notes", "write_note", "edit_note", "roll_dice"]),
        of("workshop", planned.tools)
      ] as const
    }).pipe(Effect.scoped, Effect.provide(ExecutionRegistry.layer))
  )
  const rows = []
  for (const [label, agent] of agents) {
    const tools = agent.workshop ? library : story
    const direct = agent.workshop ? tools : [...tools, finish]
    const size = async (mode: JavaScriptMode) => {
      const frozen = freezeJavaScript({ mode, catalog: javaScriptCatalog({ tools }), direct })
      const { snapshot } = await run(agent, { mode, wire: frozen, catalog: { tools } })
      const definitions = offeredTools(direct, [], frozen, frozen?.tool).map(({ name, description, parameters }) => ({
        name,
        description,
        parameters
      }))
      const history = texts(snapshot).findIndex((t) => t.includes("HELLO"))
      return {
        prefix: tokens(JSON.stringify(definitions)) + tokens(texts(snapshot).slice(0, history).join("\n")),
        rest: tokens(texts(snapshot).slice(history).join("\n"))
      }
    }
    const [off, mixed, only] = [await size("off"), await size("mixed"), await size("only")]
    const added = mixed.prefix + mixed.rest - off.prefix - off.rest
    const row = (s: typeof off) => `${s.prefix} + ${s.rest}`
    rows.push({ label, off: row(off), mixed: row(mixed), only: row(only), added })
    expect(added, label).toBeLessThanOrEqual(256)
    // Guidance never goes to the part written again each turn: only the line about call ids does.
    expect(only.rest - off.rest, label).toBeLessThanOrEqual(24)
  }
  console.table(rows)
})
