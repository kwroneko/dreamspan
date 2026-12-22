// Story Workflow document schema, structural/DAG validation, and starter template
// (spec/WORKFLOWS.md §4–§5). Portable Dreamspan library documents never name concrete local
// connections, models, user preset refs, MCP servers, or file paths — only typed Slots.
import { Schema } from "effect"
import { MAX_REQUEST_CAP, MAX_WORKING_BUDGET, MIN_WORKING_BUDGET } from "../agentLimits.ts"
import { DEFAULT_POST_SYNC_PROMPT, DEFAULT_PREP_PROMPT, DEFAULT_SIDECAR_PROMPT } from "../agentInstructions.ts"
import {
  builtinModelSlot,
  builtinPresetSlot,
  builtinToolSlot,
  FORBIDDEN_WORKFLOW_SLUGS,
  getBuiltinModelSlot,
  getBuiltinPresetSlot,
  getBuiltinToolSlot,
  isBuiltinSlotId,
  isValidBuiltinToolId,
  isValidWorkflowSlug,
  ModelSlotCardinality,
  SlotScope,
  ToolSlotSuggestedKind,
  WORKFLOW_SLUG_PATTERN,
  WorkflowStageKind
} from "../builtins/slots.ts"
import { JavaScriptMode } from "../javaScriptMode.ts"
import { McpConnectionId } from "../mcp.ts"
import { ConnectionId, ModelId } from "../providers.ts"
import { ContinuityMode, StageThinkingPreservation } from "../thinkingPreservation.ts"

export { ModelSlotCardinality, SlotScope, ToolSlotSuggestedKind, WorkflowStageKind }

export const WORKFLOW_SCHEMA_VERSION = 1

export const WorkflowSlug = Schema.String.check(
  Schema.isPattern(WORKFLOW_SLUG_PATTERN),
  Schema.makeFilter((slug) => !FORBIDDEN_WORKFLOW_SLUGS.has(slug) || `Slug "${slug}" is reserved.`)
)
export type WorkflowSlug = typeof WorkflowSlug.Type

export const BuiltinToolId = Schema.String.check(
  Schema.makeFilter(
    (toolId) =>
      isValidBuiltinToolId(toolId) ||
      `Invalid built-in tool ID "${toolId}" (must be a valid identifier and never use mcp_/mcp: prefixes).`
  )
)
export type BuiltinToolId = typeof BuiltinToolId.Type

export const WorkflowModelSlot = Schema.Struct({
  id: WorkflowSlug,
  scope: SlotScope,
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  cardinality: ModelSlotCardinality
})
export type WorkflowModelSlot = typeof WorkflowModelSlot.Type

export const WorkflowPresetSlot = Schema.Struct({
  id: WorkflowSlug,
  scope: SlotScope,
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500)))
})
export type WorkflowPresetSlot = typeof WorkflowPresetSlot.Type

export const WorkflowToolSlot = Schema.Struct({
  id: WorkflowSlug,
  scope: SlotScope,
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  required: Schema.optionalKey(Schema.Boolean),
  suggestedKinds: Schema.optionalKey(Schema.Array(ToolSlotSuggestedKind).check(Schema.isMaxLength(3)))
})
export type WorkflowToolSlot = typeof WorkflowToolSlot.Type

export const StageHandoffMode = Schema.Literals(["required", "optional"])
export type StageHandoffMode = typeof StageHandoffMode.Type

export const StageHandoffTarget = Schema.Struct({
  to: WorkflowSlug,
  mode: StageHandoffMode,
  allowEmpty: Schema.optionalKey(Schema.Boolean)
})
export type StageHandoffTarget = typeof StageHandoffTarget.Type

export const WorkflowOutputContract = Schema.Literals(["send_message", "final_text", "both"])
export type WorkflowOutputContract = typeof WorkflowOutputContract.Type

export const StageTrigger = Schema.Literals(["auto", "manual"])
export type StageTrigger = typeof StageTrigger.Type

export const WorkflowStage = Schema.Struct({
  id: WorkflowSlug,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  enabled: Schema.Boolean,
  kind: WorkflowStageKind,
  after: Schema.Array(WorkflowSlug).check(Schema.isMaxLength(64)),
  blocking: Schema.Boolean,
  /** When `"manual"` on a background (`blocking: false`) stage, skips auto-run and runs only on demand. */
  trigger: Schema.optionalKey(StageTrigger),
  modelSlot: WorkflowSlug,
  presetSlot: WorkflowSlug,
  subagentModelSlot: Schema.optionalKey(WorkflowSlug),
  builtinTools: Schema.Array(BuiltinToolId).check(Schema.isMaxLength(100)),
  toolSlots: Schema.Array(WorkflowSlug).check(Schema.isMaxLength(32)),
  instructions: Schema.String.check(Schema.isMaxLength(100_000)),
  handoffs: Schema.Array(StageHandoffTarget).check(Schema.isMaxLength(32)),
  includeAutoSummary: Schema.optionalKey(Schema.Boolean),
  receiveReplyReasoning: Schema.optionalKey(Schema.Boolean),
  allowPass: Schema.optionalKey(Schema.Boolean),
  outputContract: Schema.optionalKey(WorkflowOutputContract),
  sendNudge: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(10_000))),
  requestCap: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_REQUEST_CAP }))),
  /** Per-stage continuity (`per_turn` reset vs `persistent` agent rollout history). */
  continuity: Schema.optionalKey(ContinuityMode),
  /** Per-stage thinking preservation override (`inherit` follows the chat setting). */
  thinkingPreservation: Schema.optionalKey(StageThinkingPreservation),
  /** Number of recent turns to keep when `thinkingPreservation === "last_n"`. */
  thinkingLastN: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Whether the stage calls its tools from JavaScript (spec/JAVASCRIPT.md §3); absent inherits, an explicit Off included as a choice. */
  javaScript: Schema.optionalKey(JavaScriptMode),
  /** The mode an imported file asked for. A suggestion shown in the editor, never used by a run until adopted as `javaScript`. */
  importedJavaScript: Schema.optionalKey(JavaScriptMode)
})
export type WorkflowStage = typeof WorkflowStage.Type

export const WorkflowDoc = Schema.Struct({
  schema_version: Schema.Literal(WORKFLOW_SCHEMA_VERSION),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
  spoiler_safe: Schema.optionalKey(Schema.Boolean),
  working_budget: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: MIN_WORKING_BUDGET, maximum: MAX_WORKING_BUDGET }))
  ),
  slots: Schema.Struct({
    models: Schema.Array(WorkflowModelSlot).check(Schema.isMaxLength(32)),
    presets: Schema.Array(WorkflowPresetSlot).check(Schema.isMaxLength(32)),
    tools: Schema.Array(WorkflowToolSlot).check(Schema.isMaxLength(32))
  }),
  stages: Schema.Array(WorkflowStage).check(Schema.isMinLength(1), Schema.isMaxLength(64))
})
export type WorkflowDoc = typeof WorkflowDoc.Type

/** One concrete user-bound item inside a Tool slot (account or branch lock; never inside portable WorkflowDoc). */
export const ToolSlotItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("mcp_server"),
    connectionId: McpConnectionId,
    tools: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(Schema.isMaxLength(200))
    )
  }),
  Schema.Struct({
    kind: Schema.Literal("image_model"),
    connection: ConnectionId,
    model: ModelId,
    label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
    note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300)))
  }),
  Schema.Struct({
    kind: Schema.Literal("builtin"),
    toolId: BuiltinToolId
  })
])
export type ToolSlotItem = typeof ToolSlotItem.Type

export type WorkflowValidationCode =
  | "invalid_slug"
  | "duplicate_slot"
  | "invalid_builtin_slot"
  | "reserved_slot_id"
  | "missing_main_slot"
  | "duplicate_stage"
  | "missing_reply_stage"
  | "multiple_reply_stages"
  | "invalid_reply_stage"
  | "invalid_stage_option"
  | "unknown_dependency"
  | "duplicate_dependency"
  | "cycle"
  | "blocking_depends_on_background"
  | "unknown_slot_ref"
  | "invalid_slot_cardinality"
  | "duplicate_tool_slot"
  | "duplicate_builtin_tool"
  | "invalid_tool_id"
  | "invalid_handoff"
  | "duplicate_handoff"
  | "handoff_not_downstream"

export interface WorkflowValidationIssue {
  readonly code: WorkflowValidationCode
  readonly message: string
  readonly path: ReadonlyArray<string | number>
}

export interface BridgedStageGraph {
  readonly enabledStages: ReadonlyArray<WorkflowStage>
  readonly skippedStageIds: ReadonlyArray<string>
  /** Nearest enabled ancestors for each enabled stage after transparently bridging disabled intermediates. */
  readonly effectiveAfter: ReadonlyMap<string, ReadonlyArray<string>>
}

/**
 * Transparently skips disabled stages (spec/WORKFLOWS.md §5.3 [D]): for every enabled stage,
 * follows `after` edges through any disabled intermediates to collect its nearest enabled
 * dependencies in deterministic order without duplicates.
 */
export const bridgeDisabledDependencies = (stages: ReadonlyArray<WorkflowStage>): BridgedStageGraph => {
  const byId = new Map<string, WorkflowStage>()
  for (const stage of stages) {
    if (!byId.has(stage.id)) byId.set(stage.id, stage)
  }
  const enabledStages: Array<WorkflowStage> = []
  const skippedStageIds: Array<string> = []
  for (const stage of stages) {
    if (stage.enabled) enabledStages.push(stage)
    else skippedStageIds.push(stage.id)
  }

  const effectiveAfter = new Map<string, ReadonlyArray<string>>()
  for (const stage of enabledStages) {
    const deps: Array<string> = []
    const seenDeps = new Set<string>()
    const visitedDisabled = new Set<string>()
    const walk = (afterList: ReadonlyArray<string>) => {
      for (const depId of afterList) {
        const dep = byId.get(depId)
        if (!dep) continue
        if (dep.enabled) {
          if (!seenDeps.has(dep.id)) {
            seenDeps.add(dep.id)
            deps.push(dep.id)
          }
        } else if (!visitedDisabled.has(dep.id)) {
          visitedDisabled.add(dep.id)
          walk(dep.after)
        }
      }
    }
    walk(stage.after)
    effectiveAfter.set(stage.id, deps)
  }

  return { enabledStages, skippedStageIds, effectiveAfter }
}

/**
 * Validates all structural, slot, Reply-stage, DAG, blocking, and handoff invariants of a
 * `WorkflowDoc` (spec/WORKFLOWS.md §5.3). Returns an empty list when valid.
 */
export const validateWorkflowDoc = (doc: WorkflowDoc): ReadonlyArray<WorkflowValidationIssue> => {
  const issues: Array<WorkflowValidationIssue> = []

  // --- 1. Declared slots
  const modelSlots = new Map<string, WorkflowModelSlot>()
  doc.slots.models.forEach((slot, i) => {
    const path = ["slots", "models", i]
    if (!isValidWorkflowSlug(slot.id)) {
      issues.push({
        code: "invalid_slug",
        message: `Model slot ID "${slot.id}" is invalid or reserved.`,
        path: [...path, "id"]
      })
    }
    if (modelSlots.has(slot.id)) {
      issues.push({ code: "duplicate_slot", message: `Duplicate model slot "${slot.id}".`, path })
    } else {
      modelSlots.set(slot.id, slot)
    }
    if (slot.scope === "builtin") {
      const def = getBuiltinModelSlot(slot.id)
      if (!def) {
        issues.push({
          code: "invalid_builtin_slot",
          message: `"${slot.id}" is not a built-in model slot.`,
          path
        })
      } else {
        if (slot.cardinality !== def.cardinality) {
          issues.push({
            code: "invalid_slot_cardinality",
            message: `Built-in model slot "${slot.id}" must have cardinality "${def.cardinality}".`,
            path: [...path, "cardinality"]
          })
        }
        if (slot.label !== def.label) {
          issues.push({
            code: "invalid_builtin_slot",
            message: `Built-in model slot "${slot.id}" must keep its canonical label "${def.label}".`,
            path: [...path, "label"]
          })
        }
      }
    } else if (isBuiltinSlotId("model", slot.id)) {
      issues.push({
        code: "reserved_slot_id",
        message: `Custom model slot cannot reuse built-in slot ID "${slot.id}".`,
        path
      })
    }
  })

  const mainModel = modelSlots.get("main")
  if (!mainModel || mainModel.scope !== "builtin" || mainModel.cardinality !== "single") {
    issues.push({
      code: "missing_main_slot",
      message: 'Workflow must declare the built-in single-cardinality "main" model slot.',
      path: ["slots", "models"]
    })
  }

  const presetSlots = new Map<string, WorkflowPresetSlot>()
  doc.slots.presets.forEach((slot, i) => {
    const path = ["slots", "presets", i]
    if (!isValidWorkflowSlug(slot.id)) {
      issues.push({
        code: "invalid_slug",
        message: `Preset slot ID "${slot.id}" is invalid or reserved.`,
        path: [...path, "id"]
      })
    }
    if (presetSlots.has(slot.id)) {
      issues.push({ code: "duplicate_slot", message: `Duplicate preset slot "${slot.id}".`, path })
    } else {
      presetSlots.set(slot.id, slot)
    }
    if (slot.scope === "builtin") {
      const def = getBuiltinPresetSlot(slot.id)
      if (!def) {
        issues.push({
          code: "invalid_builtin_slot",
          message: `"${slot.id}" is not a built-in preset slot.`,
          path
        })
      } else if (slot.label !== def.label) {
        issues.push({
          code: "invalid_builtin_slot",
          message: `Built-in preset slot "${slot.id}" must keep its canonical label "${def.label}".`,
          path: [...path, "label"]
        })
      }
    } else if (isBuiltinSlotId("preset", slot.id)) {
      issues.push({
        code: "reserved_slot_id",
        message: `Custom preset slot cannot reuse built-in slot ID "${slot.id}".`,
        path
      })
    }
  })

  const mainPreset = presetSlots.get("main")
  if (!mainPreset || mainPreset.scope !== "builtin") {
    issues.push({
      code: "missing_main_slot",
      message: 'Workflow must declare the built-in "main" preset slot.',
      path: ["slots", "presets"]
    })
  }

  const toolSlots = new Map<string, WorkflowToolSlot>()
  doc.slots.tools.forEach((slot, i) => {
    const path = ["slots", "tools", i]
    if (!isValidWorkflowSlug(slot.id)) {
      issues.push({
        code: "invalid_slug",
        message: `Tool slot ID "${slot.id}" is invalid or reserved.`,
        path: [...path, "id"]
      })
    }
    if (toolSlots.has(slot.id)) {
      issues.push({ code: "duplicate_slot", message: `Duplicate tool slot "${slot.id}".`, path })
    } else {
      toolSlots.set(slot.id, slot)
    }
    if (slot.scope === "builtin") {
      const def = getBuiltinToolSlot(slot.id)
      if (!def) {
        issues.push({
          code: "invalid_builtin_slot",
          message: `"${slot.id}" is not a built-in tool slot.`,
          path
        })
      } else if (slot.label !== def.label) {
        issues.push({
          code: "invalid_builtin_slot",
          message: `Built-in tool slot "${slot.id}" must keep its canonical label "${def.label}".`,
          path: [...path, "label"]
        })
      }
    } else if (isBuiltinSlotId("tool", slot.id)) {
      issues.push({
        code: "reserved_slot_id",
        message: `Custom tool slot cannot reuse built-in slot ID "${slot.id}".`,
        path
      })
    }
  })

  // --- 2. Stages, Reply invariants, slot references, and direct dependency existence
  const stagesById = new Map<string, { readonly stage: WorkflowStage; readonly index: number }>()
  const replyIndices: Array<number> = []

  doc.stages.forEach((stage, i) => {
    const path = ["stages", i]
    if (!isValidWorkflowSlug(stage.id)) {
      issues.push({
        code: "invalid_slug",
        message: `Stage ID "${stage.id}" is invalid or reserved.`,
        path: [...path, "id"]
      })
    }
    if (stagesById.has(stage.id)) {
      issues.push({ code: "duplicate_stage", message: `Duplicate stage ID "${stage.id}".`, path })
    } else {
      stagesById.set(stage.id, { stage, index: i })
    }
    if (stage.kind === "reply") {
      replyIndices.push(i)
    } else {
      if (stage.outputContract !== undefined) {
        issues.push({
          code: "invalid_stage_option",
          message: `Stage "${stage.id}" cannot set outputContract (only the "reply" stage uses outputContract).`,
          path: [...path, "outputContract"]
        })
      }
      if (stage.sendNudge !== undefined) {
        issues.push({
          code: "invalid_stage_option",
          message: `Stage "${stage.id}" cannot set sendNudge (only the "reply" stage uses sendNudge).`,
          path: [...path, "sendNudge"]
        })
      }
    }

    const seenBuiltinTools = new Set<string>()
    stage.builtinTools.forEach((toolId, tIdx) => {
      if (!isValidBuiltinToolId(toolId)) {
        issues.push({
          code: "invalid_tool_id",
          message: `Stage "${stage.id}" references invalid built-in tool ID "${toolId}".`,
          path: [...path, "builtinTools", tIdx]
        })
      } else if (seenBuiltinTools.has(toolId)) {
        issues.push({
          code: "duplicate_builtin_tool",
          message: `Stage "${stage.id}" lists built-in tool "${toolId}" more than once.`,
          path: [...path, "builtinTools", tIdx]
        })
      }
      seenBuiltinTools.add(toolId)
    })

    // Slot references
    const mSlot = modelSlots.get(stage.modelSlot)
    if (!mSlot) {
      issues.push({
        code: "unknown_slot_ref",
        message: `Stage "${stage.id}" references undeclared model slot "${stage.modelSlot}".`,
        path: [...path, "modelSlot"]
      })
    } else if (mSlot.cardinality !== "single") {
      issues.push({
        code: "invalid_slot_cardinality",
        message: `Stage "${stage.id}" modelSlot "${stage.modelSlot}" must be a single-cardinality model slot.`,
        path: [...path, "modelSlot"]
      })
    }

    if (!presetSlots.has(stage.presetSlot)) {
      issues.push({
        code: "unknown_slot_ref",
        message: `Stage "${stage.id}" references undeclared preset slot "${stage.presetSlot}".`,
        path: [...path, "presetSlot"]
      })
    }

    if (stage.subagentModelSlot !== undefined) {
      const subSlot = modelSlots.get(stage.subagentModelSlot)
      if (!subSlot) {
        issues.push({
          code: "unknown_slot_ref",
          message: `Stage "${stage.id}" references undeclared subagentModelSlot "${stage.subagentModelSlot}".`,
          path: [...path, "subagentModelSlot"]
        })
      } else if (subSlot.cardinality !== "multi") {
        issues.push({
          code: "invalid_slot_cardinality",
          message: `Stage "${stage.id}" subagentModelSlot "${stage.subagentModelSlot}" must be a multi-cardinality model slot.`,
          path: [...path, "subagentModelSlot"]
        })
      }
    }

    const seenTools = new Set<string>()
    stage.toolSlots.forEach((toolSlotId, tIdx) => {
      if (!toolSlots.has(toolSlotId)) {
        issues.push({
          code: "unknown_slot_ref",
          message: `Stage "${stage.id}" references undeclared tool slot "${toolSlotId}".`,
          path: [...path, "toolSlots", tIdx]
        })
      } else if (seenTools.has(toolSlotId)) {
        issues.push({
          code: "duplicate_tool_slot",
          message: `Stage "${stage.id}" lists tool slot "${toolSlotId}" more than once.`,
          path: [...path, "toolSlots", tIdx]
        })
      }
      seenTools.add(toolSlotId)
    })
  })

  if (replyIndices.length === 0) {
    issues.push({
      code: "missing_reply_stage",
      message: 'Workflow must contain exactly one stage with kind "reply".',
      path: ["stages"]
    })
  } else if (replyIndices.length > 1) {
    for (const idx of replyIndices.slice(1)) {
      issues.push({
        code: "multiple_reply_stages",
        message: 'Workflow cannot contain more than one stage with kind "reply".',
        path: ["stages", idx, "kind"]
      })
    }
  }

  for (const idx of replyIndices) {
    const reply = doc.stages[idx]!
    const path = ["stages", idx]
    if (!reply.enabled) {
      issues.push({
        code: "invalid_reply_stage",
        message: 'The "reply" stage must always be enabled.',
        path: [...path, "enabled"]
      })
    }
    if (!reply.blocking) {
      issues.push({
        code: "invalid_reply_stage",
        message: 'The "reply" stage must have blocking: true.',
        path: [...path, "blocking"]
      })
    }
    if (reply.modelSlot !== "main") {
      issues.push({
        code: "invalid_reply_stage",
        message: 'The "reply" stage must use modelSlot "main".',
        path: [...path, "modelSlot"]
      })
    }
    if (reply.presetSlot !== "main") {
      issues.push({
        code: "invalid_reply_stage",
        message: 'The "reply" stage must use presetSlot "main".',
        path: [...path, "presetSlot"]
      })
    }
    if (reply.handoffs.length > 0) {
      issues.push({
        code: "invalid_handoff",
        message: 'The "reply" stage cannot declare outbound handoffs.',
        path: [...path, "handoffs"]
      })
    }
    if (reply.allowPass === true) {
      issues.push({
        code: "invalid_reply_stage",
        message: 'The "reply" stage cannot set allowPass.',
        path: [...path, "allowPass"]
      })
    }
    if (reply.receiveReplyReasoning === true) {
      issues.push({
        code: "invalid_reply_stage",
        message: 'The "reply" stage cannot set receiveReplyReasoning.',
        path: [...path, "receiveReplyReasoning"]
      })
    }
    if (reply.trigger === "manual") {
      issues.push({
        code: "invalid_reply_stage",
        message: 'The "reply" stage cannot set trigger "manual".',
        path: [...path, "trigger"]
      })
    }
  }

  // Dependency & handoff target existence across all stages
  doc.stages.forEach((stage, i) => {
    const path = ["stages", i]
    if (stage.kind !== "reply" && stage.blocking && stage.trigger === "manual") {
      issues.push({
        code: "invalid_stage_option",
        message: `Stage "${stage.id}" can only set trigger "manual" when blocking is false (Background).`,
        path: [...path, "trigger"]
      })
    }
    const seenAfter = new Set<string>()
    stage.after.forEach((depId, depIdx) => {
      if (depId === stage.id) {
        issues.push({
          code: "cycle",
          message: `Stage "${stage.id}" cannot depend on itself.`,
          path: [...path, "after", depIdx]
        })
      } else if (!stagesById.has(depId)) {
        issues.push({
          code: "unknown_dependency",
          message: `Stage "${stage.id}" depends on unknown stage "${depId}".`,
          path: [...path, "after", depIdx]
        })
      } else if (seenAfter.has(depId)) {
        issues.push({
          code: "duplicate_dependency",
          message: `Stage "${stage.id}" lists dependency "${depId}" more than once.`,
          path: [...path, "after", depIdx]
        })
      }
      seenAfter.add(depId)
    })

    const seenTargets = new Set<string>()
    stage.handoffs.forEach((handoff, hIdx) => {
      if (!stagesById.has(handoff.to)) {
        issues.push({
          code: "invalid_handoff",
          message: `Stage "${stage.id}" hands off to unknown stage "${handoff.to}".`,
          path: [...path, "handoffs", hIdx, "to"]
        })
      } else if (handoff.to === stage.id) {
        issues.push({
          code: "handoff_not_downstream",
          message: `Stage "${stage.id}" cannot hand off to itself.`,
          path: [...path, "handoffs", hIdx, "to"]
        })
      } else if (seenTargets.has(handoff.to)) {
        issues.push({
          code: "duplicate_handoff",
          message: `Stage "${stage.id}" declares duplicate handoff to "${handoff.to}".`,
          path: [...path, "handoffs", hIdx, "to"]
        })
      }
      seenTargets.add(handoff.to)
    })
  })

  // --- 3. Full-graph acyclicity, position-dependent stage options, and bridged enabled DAG checks
  const { enabledStages, effectiveAfter } = bridgeDisabledDependencies(doc.stages)
  const enabledById = new Map(enabledStages.map((s) => [s.id, s]))

  // 3a. Cycle detection over the full stage graph (both enabled and disabled stages)
  const color = new Map<string, 0 | 1 | 2>() // 0 unvisited, 1 visiting, 2 done
  const cyclic = new Set<string>()
  const dfsCycle = (id: string, stack: Array<string>) => {
    color.set(id, 1)
    stack.push(id)
    const entry = stagesById.get(id)
    for (const depId of entry?.stage.after ?? []) {
      if (!stagesById.has(depId)) continue
      const state = color.get(depId) ?? 0
      if (state === 1) {
        const start = stack.indexOf(depId)
        for (const member of stack.slice(start)) cyclic.add(member)
      } else if (state === 0) {
        dfsCycle(depId, stack)
      }
    }
    stack.pop()
    color.set(id, 2)
  }
  for (const stage of doc.stages) {
    if ((color.get(stage.id) ?? 0) === 0) dfsCycle(stage.id, [])
  }
  for (const id of cyclic) {
    const entry = stagesById.get(id)
    if (entry && !entry.stage.after.includes(id)) {
      issues.push({
        code: "cycle",
        message: `Stage "${id}" is part of a dependency cycle.`,
        path: ["stages", entry.index, "after"]
      })
    }
  }

  // 3b. No blocking: true stage depending on a blocking: false stage
  for (const stage of enabledStages) {
    if (!stage.blocking) continue
    const entry = stagesById.get(stage.id)!
    for (const depId of effectiveAfter.get(stage.id) ?? []) {
      const dep = enabledById.get(depId)
      if (dep && !dep.blocking) {
        issues.push({
          code: "blocking_depends_on_background",
          message: `Blocking stage "${stage.id}" cannot depend on background stage "${dep.id}".`,
          path: ["stages", entry.index, "after"]
        })
      }
    }
  }

  // 3c. Position-dependent stage options (`allowPass` / `receiveReplyReasoning`) & handoff reachability
  if (cyclic.size === 0) {
    if (replyIndices.length === 1) {
      const replyStage = doc.stages[replyIndices[0]!]!
      const fullAncestorsMemo = new Map<string, Set<string>>()
      const fullAncestorsOf = (id: string): Set<string> => {
        const cached = fullAncestorsMemo.get(id)
        if (cached) return cached
        const set = new Set<string>()
        const entry = stagesById.get(id)
        for (const depId of entry?.stage.after ?? []) {
          if (!stagesById.has(depId)) continue
          set.add(depId)
          for (const anc of fullAncestorsOf(depId)) set.add(anc)
        }
        fullAncestorsMemo.set(id, set)
        return set
      }
      const replyAncestors = fullAncestorsOf(replyStage.id)
      doc.stages.forEach((stage, i) => {
        if (stage.kind === "reply") return
        if (stage.allowPass === true && fullAncestorsOf(stage.id).has(replyStage.id)) {
          issues.push({
            code: "invalid_stage_option",
            message: `Stage "${stage.id}" cannot set allowPass because it runs after the "reply" stage.`,
            path: ["stages", i, "allowPass"]
          })
        }
        if (stage.receiveReplyReasoning === true && replyAncestors.has(stage.id)) {
          issues.push({
            code: "invalid_stage_option",
            message: `Stage "${stage.id}" cannot set receiveReplyReasoning because it runs before the "reply" stage.`,
            path: ["stages", i, "receiveReplyReasoning"]
          })
        }
      })
    }

    const ancestorsMemo = new Map<string, Set<string>>()
    const ancestorsOf = (id: string): Set<string> => {
      const cached = ancestorsMemo.get(id)
      if (cached) return cached
      const set = new Set<string>()
      for (const depId of effectiveAfter.get(id) ?? []) {
        set.add(depId)
        for (const anc of ancestorsOf(depId)) set.add(anc)
      }
      ancestorsMemo.set(id, set)
      return set
    }

    for (const stage of enabledStages) {
      if (stage.kind === "reply") continue
      const entry = stagesById.get(stage.id)!
      stage.handoffs.forEach((handoff, hIdx) => {
        if (handoff.to === stage.id || !enabledById.has(handoff.to)) return
        if (!ancestorsOf(handoff.to).has(stage.id)) {
          issues.push({
            code: "handoff_not_downstream",
            message: `Stage "${stage.id}" handoff target "${handoff.to}" must be strictly downstream of "${stage.id}".`,
            path: ["stages", entry.index, "handoffs", hIdx, "to"]
          })
        }
      })
    }
  }

  return issues
}

/**
 * Starter template for creating a new Library workflow (spec/WORKFLOWS.md §7.3 [D]):
 * 4 stages (`prep` off, `reply` on, `post` off, `sidecar` off) with built-in slots and starter
 * prompts so standard patterns take a few toggles while remaining fully customizable.
 */
export const newWorkflowDoc = (): WorkflowDoc => ({
  schema_version: WORKFLOW_SCHEMA_VERSION,
  description: "",
  slots: {
    models: [
      builtinModelSlot("main"),
      builtinModelSlot("agent", "Model used by the Prep, Post-sync, and Sidecar stages when enabled.")
    ],
    presets: [
      builtinPresetSlot("main"),
      builtinPresetSlot("agent", "Prompt preset used by the Prep, Post-sync, and Sidecar stages when enabled.")
    ],
    tools: [
      builtinToolSlot("extra", {
        description: "Optional extra MCP servers, image models, or tools offered to enabled agent stages."
      })
    ]
  },
  stages: [
    {
      id: "prep",
      name: "Prep",
      enabled: false,
      kind: "stage",
      after: [],
      blocking: true,
      modelSlot: "agent",
      presetSlot: "agent",
      builtinTools: [
        "expand_summary",
        "search_summaries",
        "search_chat",
        "read_messages",
        "lookup_lore",
        "list_notes",
        "write_note",
        "edit_note",
        "switch_note",
        "pin_context",
        "unpin_context",
        "ref_list_files",
        "ref_search_files",
        "ref_read_file",
        "roll_dice",
        "set_presence",
        "edit_card"
      ],
      toolSlots: ["extra"],
      instructions: DEFAULT_PREP_PROMPT,
      handoffs: [{ to: "reply", mode: "required" }],
      includeAutoSummary: true,
      allowPass: true
    },
    {
      id: "reply",
      name: "Reply",
      enabled: true,
      kind: "reply",
      after: ["prep"],
      blocking: true,
      modelSlot: "main",
      presetSlot: "main",
      builtinTools: [],
      toolSlots: [],
      instructions: "",
      handoffs: []
    },
    {
      id: "post",
      name: "Post-sync",
      enabled: false,
      kind: "stage",
      after: ["reply"],
      blocking: true,
      modelSlot: "agent",
      presetSlot: "agent",
      builtinTools: [
        "list_notes",
        "write_note",
        "edit_note",
        "switch_note",
        "set_presence",
        "edit_card",
        "unpin_context"
      ],
      toolSlots: [],
      instructions: DEFAULT_POST_SYNC_PROMPT,
      handoffs: [],
      receiveReplyReasoning: true
    },
    {
      id: "sidecar",
      name: "Sidecar",
      enabled: false,
      kind: "stage",
      after: ["reply"],
      blocking: false,
      modelSlot: "agent",
      presetSlot: "agent",
      builtinTools: ["list_assets", "inspect_image", "attach_image", "set_chat_background", "save_asset"],
      toolSlots: ["extra"],
      instructions: DEFAULT_SIDECAR_PROMPT,
      handoffs: []
    }
  ]
})
