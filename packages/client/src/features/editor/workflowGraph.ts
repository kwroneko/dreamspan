import type { WorkflowDoc, WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"

type Stages = WorkflowDoc["stages"]

/** Show disabled stages in their authored positions. A cycle must stay editable too. */
export function workflowRows(stages: Stages) {
  const rows: WorkflowStage[][] = []
  const pending = new Set(stages.map((stage) => stage.id))
  while (pending.size) {
    const row = stages.filter((stage) => pending.has(stage.id) && stage.after.every((id) => !pending.has(id)))
    if (!row.length) {
      rows.push(stages.filter((stage) => pending.has(stage.id)))
      break
    }
    rows.push(row)
    for (const stage of row) pending.delete(stage.id)
  }
  return rows
}

export function descendants(stages: Stages, source: string) {
  const seen = new Set([source])
  for (const id of seen) {
    for (const stage of stages) if (stage.after.includes(id)) seen.add(stage.id)
  }
  seen.delete(source)
  return seen
}

export function toggled<T>(items: readonly T[], item: T, on: boolean) {
  return on ? [...new Set([...items, item])] : items.filter((value) => value !== item)
}

export function addStage(
  source: WorkflowStage,
  action: "after" | "parallel" | "duplicate",
  id: string,
  reply?: WorkflowStage
): WorkflowStage {
  const besideReply =
    action === "parallel" &&
    (source.kind === "reply" ||
      (reply && source.after.length === reply.after.length && source.after.every((id) => reply.after.includes(id))))
  const base: WorkflowStage = {
    id,
    kind: "stage",
    name: "New stage",
    enabled: true,
    blocking: besideReply ? false : source.blocking,
    after: action === "after" ? [source.id] : source.after,
    modelSlot: "main",
    presetSlot: "main",
    builtinTools: [],
    toolSlots: [],
    instructions: "",
    handoffs: []
  }
  if (action !== "duplicate") return base
  // Only the original Reply can own an output contract.
  const { outputContract: _contract, sendNudge: _nudge, ...copy } = source
  return { ...copy, id, kind: "stage", name: source.name.slice(0, 95) + " copy" }
}

export function bypass(stage: WorkflowStage, removed: WorkflowStage) {
  return {
    after: [...new Set(stage.after.flatMap((id) => (id === removed.id ? removed.after : [id])))].filter(
      (id) => id !== stage.id && id !== removed.id
    ),
    handoffs: stage.handoffs.filter((h) => h.to !== removed.id)
  }
}
