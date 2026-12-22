import { Type } from "@earendil-works/pi-ai"
import type { ExecutionRegistry } from "../execution.ts"
import type { Skill } from "./toolLoading.ts"
import { toolData } from "./toolData.ts"

export interface Inheritance {
  readonly inherit_skills?: ReadonlyArray<string>
  readonly references?: ReadonlyArray<string>
}

export const inheritanceParameters = {
  inherit_skills: Type.Optional(
    Type.Array(Type.String({ maxLength: 128 }), {
      maxItems: 8,
      description:
        "For task context, include these installed skill instructions by ID. Card and MCP skills must be loaded by the child with load_skill."
    })
  ),
  references: Type.Optional(
    Type.Array(Type.String({ maxLength: 512 }), {
      maxItems: 16,
      description:
        "For task context, pass selected paths, IDs, citations or short excerpts as quoted data. Nothing is opened and permissions are unchanged."
    })
  )
}

export const inheritContext = (
  args: Inheritance,
  fork: boolean,
  skills: ReadonlyArray<Skill>,
  registry: ExecutionRegistry["Service"]["skills"]
) => {
  const ids = args.inherit_skills ?? []
  const refs = args.references ?? []
  if (
    !Array.isArray(ids) ||
    ids.length > 8 ||
    ids.some((id) => typeof id !== "string" || id.length > 128) ||
    !Array.isArray(refs) ||
    refs.length > 16 ||
    refs.some((ref) => typeof ref !== "string" || ref.length > 512)
  )
    return { error: "Provide up to eight skill IDs and sixteen short references." }
  if (fork && (ids.length || refs.length)) return { error: "Use task context for selected skills or references." }
  const lines: string[] = []
  for (const id of new Set(ids)) {
    const skill = skills.find((s) => s.id === id)
    // Only installed instructions, as frozen in the parent and still present unchanged.
    // The absence of a card source alone doesn't prove trust (e.g. MCP instructions).
    if (!skill || skill.source || registry.get(id)?.instructions !== skill.instructions)
      return {
        error: "Only installed skills available to this child can be inherited. Use load_skill for other skills."
      }
    lines.push(`Installed skill ${id}:\n${skill.instructions}`)
  }
  if (refs.length) lines.push(`References from the parent:\n${toolData(JSON.stringify(refs))}`)
  return { text: lines.map((line) => "\n\n" + line).join("") }
}

export const forkCapabilities = (
  names: ReadonlyArray<string>,
  skills: ReadonlyArray<Skill>,
  /** Its parent calls tools from JavaScript alone, and so does it. */
  scriptsOnly = false
) =>
  [
    "The tool definitions above belong to the parent. Your calls are restricted to this list and remain subject to approval.",
    `Effective tools${scriptsOnly ? ", called through run_js" : ""}: ${names.join(", ") || "none"}.`,
    `Available skills: ${skills.map((s) => s.id).join(", ") || "none"}.`
  ].join("\n")
