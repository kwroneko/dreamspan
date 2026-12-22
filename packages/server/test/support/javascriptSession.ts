// What the tests of JavaScript in the session's loop share: turns that run scripts, a workshop's mode
// and card, and runs changed as another planner would freeze them. Synthetic data only.
import type { VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Effect } from "effect"
import type { RunJavaScript } from "../../src/agent/javaScript.ts"
import type { AgentRun } from "../../src/agent/session.ts"
import type { FrozenTool, RolloutTool } from "../../src/agent/tools.ts"
import { ExecutionRegistry } from "../../src/execution.ts"
import { testConfig } from "./config.ts"
import { eventually, finished } from "./generation.ts"
import { fixtureSql } from "./lcmFixtures.ts"
import { type Api, type Body, type Call, type Reply, scripted, toolsDone } from "./subagentFlow.ts"

export type Mode = "mixed" | "only"
export const MODES: ReadonlyArray<Mode> = ["mixed", "only"]
export const config = () => testConfig({ javaScriptTools: true })
export const names = (body: Body) => (body.tools ?? []).map((t) => t.function.name)
export const run = (code: string, id = "outer") => ({ call: { name: "run_js", args: { code }, id } })
/** One tool call the way a run in `mode` makes it: Only takes no work tool directly, so a script calls it. */
export const callIn = (mode: Mode | "off", name: string, args: unknown, id: string): { readonly call: Call } =>
  mode === "only" ? run(`return (await tools.${name}(${JSON.stringify(args)})).text`, id) : { call: { name, args, id } }
/** The reply's turns, one after each result. */
export const turns = (...replies: ReadonlyArray<Reply | (() => Promise<Reply>)>) =>
  scripted({
    parent: (messages) => {
      const next = replies[toolsDone(messages)] ?? "Done."
      return typeof next === "function" ? next() : next
    },
    child: () => ""
  }).handler
export const outcome = (events: ReadonlyArray<ChatEvent>, versionId: VersionId) =>
  eventually(() => finished(events, versionId) !== undefined).pipe(Effect.map(() => finished(events, versionId)!))
export const chosen = (api: Api, javaScript: Mode) => api.ChangeGenerationDefaults({ change: { javaScript } })
export const description = (api: Api) =>
  Effect.gen(function* () {
    const card = (yield* api.ListLibrary({ kind: "card" })).find((r) => r.label === "Assistant")!
    return (yield* api.OpenEditor({ refId: card.id })).doc["description"]
  })
export const edit = (text: string) => ({ card: "Assistant", changes: [{ field: "description", text }] })
export const editCode = (text: string) => `return (await tools.edit_card(${JSON.stringify(edit(text))})).text`

/** Offers a synthetic tool in workshops. */
export const offerTool = (tool: RolloutTool) =>
  Effect.gen(function* () {
    const registry = yield* ExecutionRegistry
    yield* registry.rolloutTools.register(tool)
    const planner = registry.orchestrationModes.get("workshop")!
    yield* registry.orchestrationModes.register({
      ...planner,
      plan: (input) => {
        const plan = planner.plan(input)
        return { ...plan, tools: [...plan.tools, tool.id] }
      }
    })
  })
/** A reply's stored transcript. */
export const transcriptOf = (dataDir: string, versionId: VersionId) =>
  Effect.map(
    fixtureSql(
      dataDir,
      [
        {
          sql: "SELECT p.transcript_json FROM rollout_payloads p JOIN versions v ON v.rollout_id = p.rollout_id WHERE v.id = ?",
          params: [versionId]
        }
      ],
      { readOnly: true }
    ),
    ([rows]) => JSON.parse(String(rows![0]!["transcript_json"])) as Array<AgentMessage>
  )

/** Changes every agent run a planner starts, as a later planner would, and keeps them. */
export const changeRuns = (change: (agent: AgentRun) => Partial<AgentRun>) =>
  Effect.gen(function* () {
    const registry = yield* ExecutionRegistry
    const strategy = registry.replyStrategies.get("agent")!
    const runs: Array<AgentRun> = []
    yield* registry.replyStrategies.register({
      ...strategy,
      run: (input) => {
        if (!input.agent) return strategy.run(input)
        const agent = { ...input.agent, ...change(input.agent) }
        runs.push(agent)
        return strategy.run({ ...input, agent })
      }
    })
    return runs
  })
/** The same run with its scripts' tools changed, in its plan and among those it can run. */
export const scriptsMay = (
  agent: AgentRun,
  change: (tools: ReadonlyArray<FrozenTool>) => ReadonlyArray<FrozenTool>
) => {
  const { catalog } = agent.javaScript!
  return { javaScript: { ...agent.javaScript!, catalog: { ...catalog!, tools: change(catalog!.tools) } } }
}

/** A saved function as a run's table has it. */
export const TOTAL = {
  name: "total",
  source: "attached",
  functionId: "function",
  revisionId: "revision",
  description: "Adds.",
  group: null,
  parameters: { type: "object", properties: {} },
  result: null,
  uses: { tools: [], functions: [] }
} as unknown as NonNullable<RunJavaScript["functions"]>[number]
