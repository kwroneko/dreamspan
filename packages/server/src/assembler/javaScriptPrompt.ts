// What JavaScript changes in the assembled prompt (spec/JAVASCRIPT.md §§3–4, §7). Only's guidance
// comes from the run's frozen record, which can be made only after assembly: it needs the model and
// the loading plan, and assembly runs in the reader. So assembly leaves a placeholder where the
// guidance goes, and the planner fills it once the record is frozen. A rebuild knows the guidance
// already and fills it by the same function, so both give the same bytes. Off, and every run from
// before the feature, has neither.
import { createHash } from "node:crypto"
import { LOAD_SKILL } from "../agent/toolLoading.ts"

/** A run's JavaScript as its assembly reads it. Absent: off, and the request as it always was. */
export interface JavaScriptAssembly {
  readonly mode: "mixed" | "only"
  /** Only's guidance as sent (`javaScriptGuidance`). Absent until the run's record is frozen. */
  readonly guidance?: string
}

/** The part of `RunJavaScript` the prompt depends on. */
export interface JavaScriptRecord {
  readonly mode: "off" | "mixed" | "only"
  /** `FrozenJavaScript`: the record's wire offer. */
  readonly wire?: { readonly guidance: string | null } | null | undefined
  /** `CatalogInput`: the tools its scripts can call. */
  readonly catalog?: { readonly tools: ReadonlyArray<{ readonly name: string }> } | null | undefined
}

/** Stands for the guidance during assembly. Its size and digest never depend on the guidance. */
export const PENDING_GUIDANCE = "\uE0F0javascript guidance\uE0F1"

/** What to give `AssembleContext` as the agent's `javaScript`, or nothing when the run has none. */
export const javaScriptAssembly = (
  record: Pick<JavaScriptRecord, "mode"> | undefined
): { readonly javaScript?: JavaScriptAssembly } =>
  record === undefined || record.mode === "off" ? {} : { javaScript: { mode: record.mode } }

/** The native loader's definition says this, and a JavaScript-only run is sent none. */
const SKILLS_FIRST = `Before working in a skill's area, read it with tools.${LOAD_SKILL}; catalog.help("${LOAD_SKILL}") lists the skills.`

/**
 * What a run is told about JavaScript beside the `run_js` definition: Only's frozen guidance, with
 * the skill rule where scripts can load skills. Null for the other modes, whose tools say enough.
 */
export const javaScriptGuidance = (record: JavaScriptRecord | undefined): string | null => {
  if (record?.mode !== "only" || !record.wire?.guidance) return null
  const skills = record.catalog?.tools.some((tool) => tool.name === LOAD_SKILL) === true
  return skills ? `${record.wire.guidance}\n${SKILLS_FIRST}` : record.wire.guidance
}

/** Replaces the placeholder in every string of plain JSON data. What doesn't hold it is returned as it is. */
const filled = <T>(value: T, guidance: string): T => {
  if (typeof value === "string")
    return (value.includes(PENDING_GUIDANCE) ? value.replaceAll(PENDING_GUIDANCE, () => guidance) : value) as T
  if (typeof value !== "object" || value === null) return value
  if (Array.isArray(value)) {
    let next: Array<unknown> | undefined
    for (let i = 0; i < value.length; i++) {
      const item = filled(value[i] as unknown, guidance)
      if (item !== value[i]) (next ??= [...value])[i] = item
    }
    return (next ?? value) as T
  }
  const changed: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    const own = filled(item as unknown, guidance)
    if (own !== item) changed[key] = own
  }
  return Object.keys(changed).length ? { ...value, ...changed } : value
}

/** Puts the guidance into a snapshot or generation wherever assembly left its place. */
export const fillGuidance = <T extends object>(value: T, guidance: string): T => filled(value, guidance)

interface WithAgent {
  readonly agent?: { readonly javaScript?: JavaScriptAssembly } | undefined
}
interface Assembled {
  readonly generation: {
    readonly stageNativePrefix?: { readonly stamp: string } | undefined
  }
  readonly snapshot: { readonly agentAssembly?: { readonly javaScript?: JavaScriptAssembly } }
}

/**
 * Finishes a run's prompt from its frozen record: call it once, right after `freezeJavaScript` and
 * before the generation, the snapshot or the assembly is saved, counted or handed to the run. It
 * fills the request, the pieces, the inspector's texts and the captured wire alike, records the
 * guidance with the assembly options so that a rebuild sends it again, and gives a persistent
 * stage's prefix stamp the prompt it now has. Mixed, Off and runs without a record come back as
 * they are, the same objects.
 */
export const projectJavaScript = <
  G extends Assembled["generation"],
  S extends Assembled["snapshot"],
  A extends WithAgent = WithAgent
>(
  parts: { readonly generation: G; readonly snapshot: S; readonly assembly?: A },
  record: JavaScriptRecord | undefined
): { readonly generation: G; readonly snapshot: S; readonly assembly: A } => {
  const { generation, snapshot } = parts
  const assembly = parts.assembly ?? ({} as A)
  if (record?.mode !== "only") return { generation, snapshot, assembly }
  // A record without a wire offer says nothing: its place is left empty, never sent as it stands.
  const guidance = javaScriptGuidance(record) ?? ""
  const javaScript: JavaScriptAssembly = { mode: "only", guidance }
  const { stageNativePrefix } = generation
  return {
    generation: {
      ...fillGuidance(generation, guidance),
      ...(stageNativePrefix
        ? {
            stageNativePrefix: {
              ...stageNativePrefix,
              stamp: createHash("sha256")
                .update(JSON.stringify([stageNativePrefix.stamp, guidance]))
                .digest("hex")
            }
          }
        : {})
    },
    snapshot: {
      ...fillGuidance(snapshot, guidance),
      ...(snapshot.agentAssembly ? { agentAssembly: { ...snapshot.agentAssembly, javaScript } } : {})
    },
    assembly: assembly.agent ? { ...assembly, agent: { ...assembly.agent, javaScript } } : assembly
  }
}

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
