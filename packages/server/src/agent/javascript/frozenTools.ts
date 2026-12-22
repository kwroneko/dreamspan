// The `run_js` a saved run was sent, for its steps' labels and for a step's edit (spec/JAVASCRIPT.md
// §7). It's never one of the run's own tools (`agent.tools`): each actor froze its own definition with
// its JavaScript record, so it's read from there, for that actor alone. Pure, and light enough for
// the database workers. Nothing here grants a call: a run that goes on checks its whole record.
import { RUN_JS } from "@dreamspan/shared/scriptJournal.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { FrozenTool } from "../tools.ts"

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/** The `run_js` definition of an actor's saved record; undefined when it's off, has none or can't be read. */
const frozenRunJs = (record: unknown): FrozenTool | undefined => {
  if (!isObject(record) || (record.mode !== "mixed" && record.mode !== "only")) return undefined
  const { wire } = record
  if (!isObject(wire) || wire.mode !== record.mode || !isObject(wire.tool)) return undefined
  const { name, label, description, parameters, effect } = wire.tool
  return name === RUN_JS &&
    typeof label === "string" &&
    typeof description === "string" &&
    typeof effect === "string" &&
    isObject(parameters)
    ? (wire.tool as unknown as FrozenTool)
    : undefined
}

/**
 * An actor's tools with the `run_js` it was sent. Without one they're the same array, a plugin's
 * own tool called `run_js` included. Where the actor has one it stands for that name: a turn's tools
 * are those of all its stages, and another stage's plugin tool isn't this one's.
 */
export const withRunJs = (tools: ReadonlyArray<FrozenTool>, record: unknown): ReadonlyArray<FrozenTool> => {
  const own = frozenRunJs(record)
  return own ? [...tools.filter((tool) => tool.name !== RUN_JS), own] : tools
}

/** One stage's record of a turn's (`savedStageJavaScript`), by its exact id. */
export const stageRecord = (stages: unknown, stageId: string): unknown =>
  isObject(stages) && Object.hasOwn(stages, stageId) ? stages[stageId] : undefined

/** Whether a transcript calls `run_js`, so whether its record is worth reading. */
export const callsRunJs = (messages: ReadonlyArray<AgentMessage>): boolean =>
  messages.some(
    (m) => m.role === "assistant" && m.content.some((part) => part.type === "toolCall" && part.name === RUN_JS)
  )
