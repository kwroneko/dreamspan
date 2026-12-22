// Who receives a note in a story workflow (spec/NOTE-AUDIENCES.md): a stable identity for each
// workflow stage, and the one predicate the context assembler, note tools and writers share.
import { Schema } from "effect"
import { isValidWorkflowSlug } from "./builtins/slots.ts"
import type { WorkflowDoc } from "./docs/workflow.ts"

/** The agent writing the visible reply: the same one in every workflow and in a plain chat. */
export const WRITER_AGENT = "main"

export const MAX_NOTE_AGENTS = 64

/** `main`, or `<workflow ref>/<stage id>`: a workflow's ref id never changes, nor does a stage's id. */
const validAgentId = (id: string): boolean => {
  if (id === WRITER_AGENT) return true
  const at = id.lastIndexOf("/")
  return at > 0 && id.length <= 300 && !/\s/.test(id) && isValidWorkflowSlug(id.slice(at + 1))
}

/** One agent of a workflow, as notes and attached functions (functions.ts) name it. */
export const NoteAgentId = Schema.String.check(Schema.makeFilter(validAgentId, { expected: "a workflow agent" }))

/** An explicit selection: nonempty, each agent once. */
const NoteAgents = Schema.Array(NoteAgentId).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_NOTE_AGENTS),
  Schema.makeFilter((ids: ReadonlyArray<string>) => new Set(ids).size === ids.length, { expected: "distinct agents" })
)

/** null is All agents, future ones included; it stays distinct from a selection of every agent. */
export const NoteAudience = Schema.NullOr(NoteAgents)
export type NoteAudience = typeof NoteAudience.Type

/** The identity of a workflow's stage: its Writer is the same agent in every workflow. */
export const noteAgentId = (
  workflowRef: string,
  stage: { readonly id: string; readonly kind: "reply" | "stage" }
): string => (stage.kind === "reply" ? WRITER_AGENT : `${workflowRef}/${stage.id}`)

export interface NoteAgent {
  readonly id: string
  readonly name: string
}

/** The agents a workflow has, in its order; the reply stage is named Writer. */
export const noteAgentsOf = (workflowRef: string, doc: WorkflowDoc): ReadonlyArray<NoteAgent> =>
  doc.stages.map((stage) => ({
    id: noteAgentId(workflowRef, stage),
    name: stage.kind === "reply" ? "Writer" : stage.name
  }))

/**
 * The replacement a moved passage left behind (DESIGN §4.1): it hides the passage in the card's
 * own field, so it reaches every agent, whatever audience its notes have.
 */
export const isMoveCompanion = (doc: Readonly<Record<string, unknown>>): boolean =>
  typeof doc["move_group"] === "string" && typeof doc["replaces"] === "object" && doc["replaces"] !== null

/**
 * Whether an agent receives a note. `agent` undefined is a request made for no one agent (a
 * shared summary, or a caller that didn't say): it never sees a restricted note.
 */
export const receivesNote = (
  audiences: Readonly<Record<string, ReadonlyArray<string>>> | undefined,
  note: { readonly entity: string; readonly doc: Readonly<Record<string, unknown>> },
  agent: string | undefined
): boolean => {
  const agents = audiences?.[note.entity]
  return agents === undefined || isMoveCompanion(note.doc) || (agent !== undefined && agents.includes(agent))
}

export const sameAudience = (a: NoteAudience, b: NoteAudience): boolean =>
  a === null || b === null ? a === b : a.length === b.length && a.every((id) => b.includes(id))
