// What JavaScript changes in the assembled prompt (spec/JAVASCRIPT.md §§3–4, §7). A run's record is
// frozen after its first assembly, which gives the model and the cards that the plan needs. Where the
// record then says something else than that assembly was told (Only's guidance, or Off in place of a
// default the run can't use), the planner assembles once more with it (`finalJavaScript`). So every
// request is what assembly makes of the final record, and a rebuild of it gives the same bytes.
import { isDeepStrictEqual } from "node:util"
import { LOAD_SKILL } from "../agent/toolLoading.ts"

/** A run's JavaScript as its assembly reads it. Absent: off, and the request as it always was. */
export interface JavaScriptAssembly {
  readonly mode: "mixed" | "only"
  /** Only's guidance as sent (`javaScriptGuidance`). Absent until the record has its wire offer: nothing is said. */
  readonly guidance?: string
}

/** The part of an agent's assembly that says how it calls its tools: empty when it's off. */
export interface JavaScriptPrompt {
  readonly javaScript?: JavaScriptAssembly
}

/** The part of `RunJavaScript` the prompt depends on. */
export interface JavaScriptRecord {
  readonly mode: "off" | "mixed" | "only"
  /** `FrozenJavaScript`: the record's wire offer. */
  readonly wire?: { readonly guidance: string | null } | null | undefined
  /** `CatalogInput`: the tools its scripts can call. */
  readonly catalog?: { readonly tools: ReadonlyArray<{ readonly name: string }> } | null | undefined
}

/**
 * The native loader's definition says this, and a JavaScript-only run is sent none. `describe` gives
 * the whole list of skills, which `help` cuts short (javascript/toolDocs.ts).
 */
const SKILLS_FIRST = `Before working in a skill's area, read it with tools.${LOAD_SKILL}; catalog.describe("tools.${LOAD_SKILL}") lists the skills.`

/**
 * What a run is told about JavaScript beside the `run_js` definition: Only's frozen guidance, with
 * the skill rule where scripts can load skills. Null for the other modes, whose tools say enough.
 */
export const javaScriptGuidance = (record: JavaScriptRecord | undefined): string | null => {
  if (record?.mode !== "only" || !record.wire?.guidance) return null
  const skills = record.catalog?.tools.some((tool) => tool.name === LOAD_SKILL) === true
  return skills ? `${record.wire.guidance}\n${SKILLS_FIRST}` : record.wire.guidance
}

/** What to give `AssembleContext` as the agent's `javaScript`, or nothing when the run has none. */
export const javaScriptAssembly = (record: JavaScriptRecord | undefined): JavaScriptPrompt => {
  if (record === undefined || record.mode === "off") return {}
  const guidance = javaScriptGuidance(record)
  return { javaScript: { mode: record.mode, ...(guidance === null ? {} : { guidance }) } }
}

/** What to assemble the run's prompt with now that its record is frozen; undefined when `told` already says it. */
export const finalJavaScript = (
  told: JavaScriptPrompt,
  record: JavaScriptRecord | undefined
): JavaScriptPrompt | undefined => {
  const final = javaScriptAssembly(record)
  return isDeepStrictEqual(told, final) ? undefined : final
}

/** A run's assembly options with what its agent is told about JavaScript. */
export const tellJavaScript = <A extends { readonly agent: object }>(assembly: A, told: JavaScriptPrompt): A => ({
  ...assembly,
  agent: { ...assembly.agent, ...told }
})

type RunModel = {
  readonly connectionId: string
  readonly modelId: string
  readonly connectionRevision?: unknown
  readonly api?: unknown
  readonly vision?: unknown
} | null

/** Whether a plan made for one model still fits the other: the same one, its connection unedited. */
export const sameRunModel = (a: RunModel, b: RunModel) =>
  a !== null &&
  b !== null &&
  a.connectionId === b.connectionId &&
  a.modelId === b.modelId &&
  a.connectionRevision === b.connectionRevision &&
  a.api === b.api &&
  a.vision === b.vision

/** A run's own instructions with Only's guidance after them: a subagent's, whose request isn't assembled. */
export const withJavaScriptGuidance = (instructions: string, record: JavaScriptRecord | undefined): string => {
  const guidance = javaScriptGuidance(record)
  return guidance ? `${instructions}\n\n${guidance}` : instructions
}

/** The request with its first message, a run's own instructions, saying this instead. */
export const withSystem = <R extends { readonly messages: ReadonlyArray<object> }>(request: R, content: string): R => ({
  ...request,
  messages: request.messages.map((message, i) => (i === 0 ? { ...message, content } : message))
})
