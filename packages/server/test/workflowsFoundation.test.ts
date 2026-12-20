// Unit 1 comprehensive test suite for Story Workflows & Slot-Based Agentic Configuration
// (spec/WORKFLOWS.md): schemas, DAG/slot validation, disabled-stage bridging, topological waves,
// pure slot resolution, built-in registries, portable import/export, branch causal state,
// GenerationDefaults.workflow, and WorkflowApi RPCs + ownership checks.
import { assert, describe, it, layer } from "@effect/vitest"
import { canonicalDocHash } from "@dreamspan/shared/builtins/docHash.ts"
import {
  BUILTIN_PRESETS,
  builtinDefaultLegacyPreset,
  DEFAULT_PRESET_REF,
  getBuiltinPreset,
  listBuiltinPresets
} from "@dreamspan/shared/builtins/presets.ts"
import {
  BUILTIN_MODEL_SLOTS,
  BUILTIN_PRESET_SLOTS,
  BUILTIN_TOOL_SLOTS,
  builtinIdOf,
  builtinModelSlot,
  builtinPresetSlot,
  builtinRefOf,
  builtinToolSlot,
  isBuiltinRef,
  parseSlotScopeKey,
  slotScopeKey
} from "@dreamspan/shared/builtins/slots.ts"
import {
  BUILTIN_WORKFLOWS,
  DEFAULT_WORKFLOW_REF,
  getBuiltinWorkflow,
  listBuiltinWorkflows
} from "@dreamspan/shared/builtins/workflows.ts"
import {
  newWorkflowDoc,
  ToolSlotItem,
  validateWorkflowDoc,
  WORKFLOW_SCHEMA_VERSION,
  type WorkflowDoc,
  type WorkflowStage
} from "@dreamspan/shared/docs/workflow.ts"
import { textField, validateDoc, valueField } from "@dreamspan/shared/editing.ts"
import type { RefId } from "@dreamspan/shared/library.ts"
import { libraryTextFields } from "@dreamspan/shared/libraryText.ts"
import type { McpConnectionId } from "@dreamspan/shared/mcp.ts"
import { agentInstructionsPrompt, stageHandoffsPrompt } from "@dreamspan/shared/presetOrder.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import {
  cascadeAutoBackgroundStages,
  effectiveStageTrigger,
  EMPTY_SLOT_BINDINGS,
  formatModelSlotPick,
  manualSkippedBackgroundIds,
  planWorkflowStages,
  resolveWorkflowSlots,
  SLOT_SAME,
  type SlotBindingsDoc
} from "@dreamspan/shared/workflowResolution.ts"
import { Effect, Exit, Result, Schema } from "effect"
import { DatabaseSync } from "node:sqlite"
import { builtinPreset } from "../src/db/assemblySources.ts"
import { databaseFile } from "../src/db/connection.ts"
import { docHash } from "../src/db/documents.ts"
import { exportFile } from "../src/importer/exporters.ts"
import { layer as ImportersLayer, parseFile } from "../src/importer/importers.ts"
import { client, login, outcome, serverLayer, testConfig } from "./support/config.ts"

const stage = (overrides: Partial<WorkflowStage> & { readonly id: string; readonly name: string }): WorkflowStage => ({
  enabled: true,
  kind: "stage",
  after: [],
  blocking: true,
  modelSlot: "agent",
  presetSlot: "agent",
  builtinTools: [],
  toolSlots: [],
  instructions: "",
  handoffs: [],
  ...overrides
})

const replyStage = (overrides: Partial<WorkflowStage> = {}): WorkflowStage => ({
  id: "reply",
  name: "Reply",
  enabled: true,
  kind: "reply",
  after: [],
  blocking: true,
  modelSlot: "main",
  presetSlot: "main",
  builtinTools: [],
  toolSlots: [],
  instructions: "",
  handoffs: [],
  ...overrides
})

describe("built-in slots, presets, and workflows registries", () => {
  it("declares the settled built-in shared slot catalog and parses scope keys including colons", () => {
    assert.deepStrictEqual(
      BUILTIN_MODEL_SLOTS.map((s) => s.id),
      ["main", "agent", "fast", "vision", "subagents"]
    )
    assert.deepStrictEqual(
      BUILTIN_PRESET_SLOTS.map((s) => s.id),
      ["main", "agent", "fast", "vision"]
    )
    assert.deepStrictEqual(
      BUILTIN_TOOL_SLOTS.map((s) => s.id),
      ["research", "images", "extra"]
    )

    assert.isTrue(isBuiltinRef("builtin:plain"))
    assert.isFalse(isBuiltinRef("builtin:"))
    assert.isFalse(isBuiltinRef("0190a000-0000-7000-8000-000000000000"))
    assert.strictEqual(builtinIdOf("builtin:ttrpg-gm"), "ttrpg-gm")
    assert.strictEqual(builtinRefOf("plain"), "builtin:plain")

    const builtInKey = slotScopeKey("builtin:ttrpg-gm", "builtin", "model", "agent")
    assert.strictEqual(builtInKey, "builtin:model:agent")
    assert.deepStrictEqual(parseSlotScopeKey(builtInKey), { scope: "builtin", kind: "model", slotId: "agent" })

    const customBuiltinWfKey = slotScopeKey("builtin:ttrpg-gm", "custom", "tool", "maps")
    assert.strictEqual(customBuiltinWfKey, "custom:builtin:ttrpg-gm:tool:maps")
    assert.deepStrictEqual(parseSlotScopeKey(customBuiltinWfKey), {
      scope: "custom",
      workflowKey: "builtin:ttrpg-gm",
      kind: "tool",
      slotId: "maps"
    })

    const customEntityKey = slotScopeKey("0190a000-0000-7000-8000-000000000001", "custom", "preset", "critic")
    assert.deepStrictEqual(parseSlotScopeKey(customEntityKey), {
      scope: "custom",
      workflowKey: "0190a000-0000-7000-8000-000000000001",
      kind: "preset",
      slotId: "critic"
    })

    assert.isNull(parseSlotScopeKey("invalid"))
    assert.isNull(parseSlotScopeKey("builtin:unknown:agent"))
    assert.isNull(parseSlotScopeKey("custom::model:x"))
    assert.isNull(parseSlotScopeKey("custom:builtin:plain:model:constructor"))
    assert.isNull(parseSlotScopeKey("custom:builtin:plain:model:prototype"))
    assert.isNull(parseSlotScopeKey("custom:builtin:plain:model:__proto__"))
  })

  it("matches server docHash byte-for-byte with pure canonicalDocHash", () => {
    for (const wf of listBuiltinWorkflows()) {
      assert.strictEqual(wf.docHash, docHash(wf.doc), `docHash mismatch for ${wf.ref}`)
      assert.strictEqual(canonicalDocHash(wf.doc), wf.docHash)
    }
    for (const preset of listBuiltinPresets()) {
      assert.strictEqual(preset.docHash, docHash(preset.doc), `docHash mismatch for ${preset.ref}`)
    }
  })

  it("keeps all 7 built-in workflows valid and plannable", () => {
    assert.strictEqual(DEFAULT_WORKFLOW_REF, "builtin:plain")
    assert.deepStrictEqual(
      BUILTIN_WORKFLOWS.map((w) => w.ref),
      [
        "builtin:plain",
        "builtin:story-tools",
        "builtin:research-writer",
        "builtin:ttrpg-gm",
        "builtin:ttrpg-research-gm",
        "builtin:illustrated",
        "builtin:ttrpg-illustrated"
      ]
    )
    for (const wf of BUILTIN_WORKFLOWS) {
      assert.strictEqual(getBuiltinWorkflow(wf.id)?.ref, wf.ref)
      assert.strictEqual(getBuiltinWorkflow(wf.ref)?.id, wf.id)
      assert.deepStrictEqual(validateWorkflowDoc(wf.doc), [], `invalid built-in ${wf.ref}`)
      const checked = validateDoc("workflow", wf.doc)
      assert.isTrue(checked.ok, `validateDoc failed for ${wf.ref}`)
      const plan = planWorkflowStages(wf.doc)
      assert.strictEqual(plan.reply.stage.kind, "reply")
    }
  })

  it("keeps starter newWorkflowDoc valid across all toggle combinations", () => {
    const starter = newWorkflowDoc()
    assert.deepStrictEqual(
      starter.stages.map((s) => [s.id, s.enabled]),
      [
        ["prep", false],
        ["reply", true],
        ["post", false],
        ["sidecar", false]
      ]
    )
    for (const prepOn of [false, true]) {
      for (const postOn of [false, true]) {
        for (const sidecarOn of [false, true]) {
          const toggled: WorkflowDoc = {
            ...starter,
            stages: starter.stages.map((s) =>
              s.id === "prep"
                ? { ...s, enabled: prepOn }
                : s.id === "post"
                  ? { ...s, enabled: postOn }
                  : s.id === "sidecar"
                    ? { ...s, enabled: sidecarOn }
                    : s
            )
          }
          assert.deepStrictEqual(validateWorkflowDoc(toggled), [])
          const plan = planWorkflowStages(toggled)
          assert.strictEqual(plan.upstreamWaves.length, prepOn ? 1 : 0)
          assert.strictEqual(plan.downstreamWaves.length, postOn ? 1 : 0)
          assert.strictEqual(plan.backgroundStages.length, sidecarOn ? 1 : 0)
        }
      }
    }
  })

  it("shares builtin:default preset as a single source of truth with assemblySources and updates placement markers", () => {
    assert.strictEqual(DEFAULT_PRESET_REF, "builtin:default")
    assert.lengthOf(BUILTIN_PRESETS, 2)
    assert.strictEqual(getBuiltinPreset("default")?.ref, "builtin:default")
    assert.strictEqual(getBuiltinPreset("append-only-rp")?.ref, "builtin:append-only-rp")
    assert.strictEqual(getBuiltinPreset("builtin:default")?.id, "default")
    assert.strictEqual(builtinPreset, builtinDefaultLegacyPreset)
    assert.strictEqual(agentInstructionsPrompt.identifier, "agentInstructions")
    assert.strictEqual(agentInstructionsPrompt.name, "Workflow / stage instructions")
    assert.strictEqual(agentInstructionsPrompt.marker, true)
    assert.strictEqual(stageHandoffsPrompt.identifier, "stageHandoffs")
    assert.strictEqual(stageHandoffsPrompt.name, "Stage handoffs")
    assert.strictEqual(stageHandoffsPrompt.marker, true)
  })
})

describe("WorkflowDoc validation, disabled-stage bridging, and DAG waves", () => {
  const baseSlots = (): WorkflowDoc["slots"] => ({
    models: [builtinModelSlot("main"), builtinModelSlot("agent"), builtinModelSlot("subagents")],
    presets: [builtinPresetSlot("main"), builtinPresetSlot("agent")],
    tools: [builtinToolSlot("research")]
  })

  it("rejects missing, duplicate, disabled, non-blocking, or mis-slotted reply stages", () => {
    const noReply: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: baseSlots(),
      stages: [stage({ id: "prep", name: "Prep" })]
    }
    assert.isTrue(validateWorkflowDoc(noReply).some((i) => i.code === "missing_reply_stage"))

    const twoReplies: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: baseSlots(),
      stages: [replyStage({ id: "r1" }), replyStage({ id: "r2" })]
    }
    assert.isTrue(validateWorkflowDoc(twoReplies).some((i) => i.code === "multiple_reply_stages"))

    const badReply: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: baseSlots(),
      stages: [
        replyStage({
          enabled: false,
          blocking: false,
          modelSlot: "agent",
          presetSlot: "agent",
          allowPass: true
        })
      ]
    }
    const issues = validateWorkflowDoc(badReply).filter((i) => i.code === "invalid_reply_stage")
    assert.isAtLeast(issues.length, 5)
  })

  it("detects direct cycles and cycles bridged through disabled stages", () => {
    const directCycle: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: baseSlots(),
      stages: [
        stage({ id: "a", name: "A", after: ["b"] }),
        stage({ id: "b", name: "B", after: ["a"] }),
        replyStage({ after: ["b"] })
      ]
    }
    assert.isTrue(validateWorkflowDoc(directCycle).some((i) => i.code === "cycle"))

    const bridgedCycle: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: baseSlots(),
      stages: [
        stage({ id: "a", name: "A", after: ["mid"] }),
        stage({ id: "mid", name: "Mid", enabled: false, after: ["b"] }),
        stage({ id: "b", name: "B", after: ["a"] }),
        replyStage()
      ]
    }
    assert.isTrue(validateWorkflowDoc(bridgedCycle).some((i) => i.code === "cycle"))

    // 2-node disabled cycle is also rejected consistently with 1-node self-cycles
    const disabledCycle: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: baseSlots(),
      stages: [
        stage({ id: "d1", name: "D1", enabled: false, after: ["d2"] }),
        stage({ id: "d2", name: "D2", enabled: false, after: ["d1"] }),
        replyStage()
      ]
    }
    assert.isTrue(validateWorkflowDoc(disabledCycle).some((i) => i.code === "cycle"))
  })

  it("enforces canonical built-in slot labels, tool ID hygiene, forbidden slugs, and strict DAG stage options", () => {
    const spoofed: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: {
        models: [builtinModelSlot("main"), { ...builtinModelSlot("agent"), label: "Spoofed Agent Label" }],
        presets: [{ ...builtinPresetSlot("main"), label: "Not Main" }],
        tools: [{ ...builtinToolSlot("images"), label: "Totally Innocent" }]
      },
      stages: [replyStage()]
    }
    const spoofedIssues = validateWorkflowDoc(spoofed).filter((i) => i.code === "invalid_builtin_slot")
    assert.lengthOf(spoofedIssues, 3)

    // Forbidden prototype slugs
    for (const badSlug of ["constructor", "prototype", "__proto__"]) {
      const badSlotDoc: WorkflowDoc = {
        schema_version: WORKFLOW_SCHEMA_VERSION,
        slots: {
          models: [builtinModelSlot("main"), { id: badSlug, scope: "custom", label: "Bad", cardinality: "single" }],
          presets: [builtinPresetSlot("main")],
          tools: []
        },
        stages: [replyStage()]
      }
      assert.isFalse(validateDoc("workflow", badSlotDoc).ok, `expected schema to reject slug "${badSlug}"`)
      assert.isTrue(validateWorkflowDoc(badSlotDoc).some((i) => i.code === "invalid_slug"))
    }

    // Invalid & duplicate builtinTools
    const badToolsDoc: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: baseSlots(),
      stages: [
        stage({
          id: "prep",
          name: "Prep",
          builtinTools: ["roll_dice", "roll_dice", "mcp_srv_tool", "mcp:srv", "bad\x00tool", "123bad"],
          outputContract: "send_message",
          sendNudge: "Not allowed on non-reply",
          receiveReplyReasoning: true
        }),
        replyStage({ after: ["prep", "prep"], receiveReplyReasoning: true }),
        stage({ id: "post", name: "Post", after: ["reply"], allowPass: true })
      ]
    }
    const issues = validateWorkflowDoc(badToolsDoc)
    const codes = new Set(issues.map((i) => i.code))
    assert.isTrue(codes.has("duplicate_builtin_tool"))
    assert.isTrue(codes.has("invalid_tool_id"))
    assert.isTrue(codes.has("duplicate_dependency"))
    assert.isTrue(codes.has("invalid_stage_option"))
    assert.isTrue(codes.has("invalid_reply_stage"))
    assert.isFalse(validateDoc("workflow", badToolsDoc).ok)
  })

  it("rejects blocking stages depending on background stages (directly or through a disabled stage)", () => {
    const direct: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: baseSlots(),
      stages: [stage({ id: "bg", name: "BG", blocking: false }), replyStage({ after: ["bg"] })]
    }
    assert.isTrue(validateWorkflowDoc(direct).some((i) => i.code === "blocking_depends_on_background"))

    const bridged: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: baseSlots(),
      stages: [
        stage({ id: "bg", name: "BG", blocking: false }),
        stage({ id: "mid", name: "Mid", enabled: false, blocking: true, after: ["bg"] }),
        replyStage({ after: ["mid"] })
      ]
    }
    assert.isTrue(validateWorkflowDoc(bridged).some((i) => i.code === "blocking_depends_on_background"))
  })

  it("validates slot declarations, cardinalities, references, and downstream handoff reachability", () => {
    const badSlots: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: {
        models: [
          builtinModelSlot("main"),
          { id: "agent", scope: "custom", label: "Shadow Agent", cardinality: "single" },
          builtinModelSlot("subagents")
        ],
        presets: [builtinPresetSlot("main")],
        tools: []
      },
      stages: [
        stage({
          id: "prep",
          name: "Prep",
          modelSlot: "subagents",
          presetSlot: "missing_preset",
          subagentModelSlot: "main",
          toolSlots: ["missing_tool"],
          handoffs: [{ to: "reply", mode: "required" }]
        }),
        replyStage() // reply does NOT depend on prep -> handoff not downstream!
      ]
    }
    const codes = new Set(validateWorkflowDoc(badSlots).map((i) => i.code))
    assert.isTrue(codes.has("reserved_slot_id"))
    assert.isTrue(codes.has("invalid_slot_cardinality"))
    assert.isTrue(codes.has("unknown_slot_ref"))
    assert.isTrue(codes.has("handoff_not_downstream"))
  })

  it("bridges disabled intermediates, computes parallel waves, classifies background timing, and drops disabled handoff targets", () => {
    const doc: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      slots: baseSlots(),
      stages: [
        stage({
          id: "lore",
          name: "Lore",
          after: [],
          handoffs: [{ to: "gm", mode: "required" }]
        }),
        stage({
          id: "facts",
          name: "Facts",
          after: [],
          handoffs: [{ to: "gm", mode: "optional" }]
        }),
        stage({
          id: "skipped_mid",
          name: "Skipped Mid",
          enabled: false,
          after: ["lore", "facts"],
          handoffs: [{ to: "gm", mode: "optional" }]
        }),
        stage({
          id: "gm",
          name: "Game Master",
          after: ["skipped_mid"],
          handoffs: [
            { to: "reply", mode: "required" },
            { to: "bg_art", mode: "optional" },
            { to: "disabled_target", mode: "optional" }
          ]
        }),
        stage({
          id: "bg_early",
          name: "Early Sidecar",
          after: ["gm"],
          blocking: false
        }),
        stage({
          id: "bg_early_chain",
          name: "Early Sidecar Step 2",
          after: ["bg_early"],
          blocking: false
        }),
        replyStage({ after: ["gm"] }),
        stage({
          id: "scribe",
          name: "State Scribe",
          after: ["reply"]
        }),
        stage({
          id: "bg_art",
          name: "Illustrator",
          after: ["reply"],
          blocking: false
        }),
        stage({
          id: "bg_after_scribe",
          name: "Post Scribe BG",
          after: ["scribe"],
          blocking: false
        }),
        stage({
          id: "disabled_target",
          name: "Disabled Target",
          enabled: false,
          after: ["reply"],
          blocking: false
        })
      ]
    }

    assert.deepStrictEqual(validateWorkflowDoc(doc), [])
    const plan = planWorkflowStages(doc)

    assert.deepStrictEqual(plan.skippedStageIds, ["skipped_mid", "disabled_target"])
    assert.deepStrictEqual(
      plan.upstreamWaves.map((w) => w.map((s) => s.stage.id)),
      [["lore", "facts"], ["gm"]]
    )
    assert.deepStrictEqual(plan.byId["gm"]!.effectiveAfter, ["lore", "facts"])
    assert.deepStrictEqual(plan.reply.effectiveAfter, ["gm"])
    assert.deepStrictEqual(
      plan.downstreamWaves.map((w) => w.map((s) => s.stage.id)),
      [["scribe"]]
    )

    // Background stages in topological order with accurate startsBeforeReply flags
    assert.deepStrictEqual(
      plan.backgroundStages.map((b) => ({ id: b.stage.id, before: b.startsBeforeReply, after: b.effectiveAfter })),
      [
        { id: "bg_early", before: true, after: ["gm"] },
        { id: "bg_art", before: false, after: ["reply"] },
        { id: "bg_after_scribe", before: false, after: ["scribe"] },
        { id: "bg_early_chain", before: true, after: ["bg_early"] }
      ]
    )

    // Disabled handoff target dropped cleanly; active inbound/outbound handoffs preserved
    assert.deepStrictEqual(
      plan.byId["gm"]!.outboundHandoffs.map((h) => ({ to: h.to, mode: h.mode })),
      [
        { to: "reply", mode: "required" },
        { to: "bg_art", mode: "optional" }
      ]
    )
    assert.deepStrictEqual(
      plan.byId["bg_art"]!.inboundHandoffs.map((h) => h.from),
      ["gm"]
    )
    assert.deepStrictEqual(
      plan.byId["gm"]!.inboundHandoffs.map((h) => h.from),
      ["lore", "facts"]
    )
  })
})

describe("pure resolveWorkflowSlots precedence and fallbacks", () => {
  const connA = "0190a000-0000-7000-8000-000000000010" as ConnectionId
  const modelMain = "0190a000-0000-7000-8000-000000000011" as ModelId
  const modelAgent = "0190a000-0000-7000-8000-000000000012" as ModelId
  const modelFast = "0190a000-0000-7000-8000-000000000013" as ModelId
  const modelImg = "0190a000-0000-7000-8000-000000000014" as ModelId
  const presetAcct = "0190a000-0000-7000-8000-000000000021" as RefId
  const presetConn = "0190a000-0000-7000-8000-000000000022" as RefId
  const presetChat = "0190a000-0000-7000-8000-000000000023" as RefId
  const mcpA = "0190a000-0000-7000-8000-000000000031" as McpConnectionId

  const customDoc: WorkflowDoc = {
    schema_version: WORKFLOW_SCHEMA_VERSION,
    slots: {
      models: [
        builtinModelSlot("main"),
        builtinModelSlot("agent"),
        builtinModelSlot("subagents"),
        { id: "critic", scope: "custom", label: "Critic", cardinality: "single" }
      ],
      presets: [
        builtinPresetSlot("main"),
        builtinPresetSlot("agent"),
        { id: "critic", scope: "custom", label: "Critic Preset" }
      ],
      tools: [
        builtinToolSlot("images", { required: true }),
        { id: "maps", scope: "custom", label: "Map tools", required: false }
      ]
    },
    stages: [replyStage()]
  }

  it("falls back secondary single/multi models and presets to effective Main and flags missing required tool slots", () => {
    const resolved = resolveWorkflowSlots({
      workflowKey: "wf-entity-1",
      doc: customDoc,
      accountBindings: EMPTY_SLOT_BINDINGS,
      accountMainModel: { connection: connA, model: modelMain },
      accountMainPresetRef: presetAcct
    })

    assert.deepStrictEqual(resolved.models["main"]!.models, [{ connection: connA, model: modelMain }])
    assert.strictEqual(resolved.models["main"]!.source, "account")
    assert.strictEqual(resolved.models["main"]!.locked, false)
    assert.strictEqual(resolved.models["main"]!.isFollowingMain, false)

    assert.deepStrictEqual(resolved.models["agent"]!.models, [{ connection: connA, model: modelMain }])
    assert.strictEqual(resolved.models["agent"]!.source, "default")
    assert.strictEqual(resolved.models["agent"]!.isFollowingMain, true)

    assert.deepStrictEqual(resolved.models["subagents"]!.models, [{ connection: connA, model: modelMain }])
    assert.strictEqual(resolved.models["subagents"]!.isFollowingMain, true)

    assert.deepStrictEqual(resolved.presets["main"]!.preset, { ref: presetAcct })
    assert.deepStrictEqual(resolved.presets["agent"]!.preset, { ref: presetAcct })
    assert.strictEqual(resolved.presets["agent"]!.isFollowingMain, true)

    assert.deepStrictEqual(resolved.tools["images"]!.items, [])
    assert.isTrue(resolved.tools["images"]!.needsSetup)
    assert.isTrue(resolved.hasMissingRequiredTools)
    assert.isFalse(resolved.tools["maps"]!.needsSetup)
  })

  it("enforces chat lock > account binding > default per slot and isolates custom slots by workflowKey", () => {
    const imgItem: ToolSlotItem = { kind: "image_model", connection: connA, model: modelImg, note: "wide scenes" }
    const mcpItem: ToolSlotItem = { kind: "mcp_server", connectionId: mcpA }

    const accountBindings: SlotBindingsDoc = {
      models: {
        "builtin:model:agent": [formatModelSlotPick({ connection: connA, model: modelAgent })],
        "builtin:model:subagents": [SLOT_SAME, formatModelSlotPick({ connection: connA, model: modelFast })],
        "custom:wf-entity-1:model:critic": [formatModelSlotPick({ connection: connA, model: modelFast })]
      },
      presets: {
        "builtin:preset:agent": { ref: DEFAULT_PRESET_REF },
        "custom:wf-entity-1:preset:critic": { ref: presetAcct }
      },
      tools: {
        "builtin:tool:images": [imgItem],
        "custom:wf-entity-1:tool:maps": [mcpItem]
      }
    }

    const chatSlotBindings: Partial<SlotBindingsDoc> = {
      models: {
        "builtin:model:agent": [formatModelSlotPick({ connection: connA, model: modelFast })]
      },
      presets: {
        "builtin:preset:agent": { ref: presetChat }
      }
    }

    // Workflow 1 sees both shared built-in slots (with branch lock winning on `agent`) and its own custom slots
    const resolved1 = resolveWorkflowSlots({
      workflowKey: "wf-entity-1",
      doc: customDoc,
      accountBindings,
      chatSlotBindings,
      accountMainModel: { connection: connA, model: modelMain },
      connectionMainPresetRef: presetConn,
      accountMainPresetRef: presetAcct
    })

    assert.deepStrictEqual(resolved1.models["agent"]!.models, [{ connection: connA, model: modelFast }])
    assert.strictEqual(resolved1.models["agent"]!.source, "chat")
    assert.strictEqual(resolved1.models["agent"]!.locked, true)
    assert.strictEqual(resolved1.models["agent"]!.isFollowingMain, false)

    assert.deepStrictEqual(resolved1.models["subagents"]!.models, [
      { connection: connA, model: modelMain },
      { connection: connA, model: modelFast }
    ])
    assert.strictEqual(resolved1.models["subagents"]!.source, "account")
    assert.strictEqual(resolved1.models["subagents"]!.isFollowingMain, false)

    assert.deepStrictEqual(resolved1.models["critic"]!.models, [{ connection: connA, model: modelFast }])
    assert.deepStrictEqual(resolved1.presets["main"]!.preset, { ref: presetConn })
    assert.deepStrictEqual(resolved1.presets["agent"]!.preset, { ref: presetChat })
    assert.strictEqual(resolved1.presets["agent"]!.locked, true)
    assert.deepStrictEqual(resolved1.tools["images"]!.items, [imgItem])
    assert.isFalse(resolved1.hasMissingRequiredTools)
    assert.deepStrictEqual(resolved1.tools["maps"]!.items, [mcpItem])

    // Workflow 2 shares `builtin:tool:images` and `builtin:model:agent`, but NEVER collides with wf-entity-1's custom slots
    const resolved2 = resolveWorkflowSlots({
      workflowKey: "wf-entity-2",
      doc: customDoc,
      accountBindings,
      accountMainModel: { connection: connA, model: modelMain },
      chatMainPreset: { ref: null, locked: true }
    })

    assert.deepStrictEqual(resolved2.presets["main"]!.preset, { ref: DEFAULT_PRESET_REF })
    assert.strictEqual(resolved2.presets["main"]!.locked, true)
    assert.deepStrictEqual(resolved2.models["critic"]!.models, [{ connection: connA, model: modelMain }])
    assert.strictEqual(resolved2.models["critic"]!.source, "default")
    assert.isTrue(resolved2.models["critic"]!.isFollowingMain)
    assert.deepStrictEqual(resolved2.tools["maps"]!.items, [])
    assert.deepStrictEqual(resolved2.tools["images"]!.items, [imgItem])
  })

  it("handles empty/malformed picks cleanly without wiping out Main fallback or misreporting multi isFollowingMain", () => {
    const resolved = resolveWorkflowSlots({
      workflowKey: "wf-edge",
      doc: customDoc,
      accountBindings: {
        models: {
          "builtin:model:agent": ["malformed-no-space"],
          "builtin:model:subagents": [SLOT_SAME, SLOT_SAME],
          "custom:wf-edge:model:critic": []
        },
        presets: {},
        tools: {}
      },
      chatSlotBindings: {
        models: {
          // Empty picks on main slot must never wipe out accountMainModel
          "builtin:model:main": []
        }
      },
      accountMainModel: { connection: connA, model: modelMain }
    })

    assert.deepStrictEqual(resolved.models["main"]!.models, [{ connection: connA, model: modelMain }])
    assert.strictEqual(resolved.models["main"]!.source, "account")
    // Single slots with malformed or empty picks fall back cleanly to effectiveMainModel
    assert.deepStrictEqual(resolved.models["agent"]!.models, [{ connection: connA, model: modelMain }])
    assert.deepStrictEqual(resolved.models["agent"]!.rawPicks, [SLOT_SAME])
    assert.isTrue(resolved.models["agent"]!.isFollowingMain)
    assert.deepStrictEqual(resolved.models["critic"]!.models, [{ connection: connA, model: modelMain }])
    assert.deepStrictEqual(resolved.models["critic"]!.rawPicks, [SLOT_SAME])
    assert.isTrue(resolved.models["critic"]!.isFollowingMain)
    // Multi slot with ["same", "same"] reports isFollowingMain: true
    assert.deepStrictEqual(resolved.models["subagents"]!.models, [{ connection: connA, model: modelMain }])
    assert.isTrue(resolved.models["subagents"]!.isFollowingMain)

    // Multi slot explicitly bound to [] reports isFollowingMain: false
    const emptyMulti = resolveWorkflowSlots({
      workflowKey: "wf-edge",
      doc: customDoc,
      accountBindings: {
        models: { "builtin:model:subagents": [] },
        presets: {},
        tools: {}
      },
      accountMainModel: { connection: connA, model: modelMain }
    })
    assert.deepStrictEqual(emptyMulti.models["subagents"]!.models, [])
    assert.isTrue(emptyMulti.models["subagents"]!.isFollowingMain === false)
  })

  it.effect(
    "validates background stage trigger ('auto' | 'manual'), preserves it on import, and computes manual skips and cascades",
    () =>
      Effect.gen(function* () {
        const manualDoc: WorkflowDoc = {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: {
            models: [builtinModelSlot("main"), builtinModelSlot("agent")],
            presets: [builtinPresetSlot("main"), builtinPresetSlot("agent")],
            tools: []
          },
          stages: [
            replyStage(),
            stage({ id: "bg_a", name: "Art", blocking: false, trigger: "manual", after: ["reply"] }),
            stage({ id: "bg_b", name: "Caption", blocking: false, after: ["bg_a"] }),
            stage({ id: "bg_c", name: "Recap", blocking: false, trigger: "manual", after: ["reply"] }),
            stage({ id: "bg_join", name: "Digest", blocking: false, after: ["bg_a", "bg_c"] }),
            stage({ id: "bg_manual_2", name: "Upscale", blocking: false, trigger: "manual", after: ["bg_b"] }),
            stage({ id: "bg_auto", name: "Music", blocking: false, after: ["reply"] })
          ]
        }
        assert.deepStrictEqual(validateWorkflowDoc(manualDoc), [])

        // Rejects `trigger: "manual"` on reply or blocking stages
        const badReply: WorkflowDoc = { ...manualDoc, stages: [replyStage({ trigger: "manual" })] }
        assert.isTrue(validateWorkflowDoc(badReply).some((i) => i.code === "invalid_reply_stage"))
        const badBlocking: WorkflowDoc = {
          ...manualDoc,
          stages: [
            replyStage(),
            stage({ id: "post", name: "Post", blocking: true, trigger: "manual", after: ["reply"] })
          ]
        }
        assert.isTrue(validateWorkflowDoc(badBlocking).some((i) => i.code === "invalid_stage_option"))

        // Portable JSON import preserves `trigger: "manual"` without stripping warnings
        const exportedBytes = yield* exportFile({
          format: "dreamspan-workflow",
          docJson: JSON.stringify(manualDoc),
          noteDocJson: null,
          notesDocJson: [],
          avatar: null,
          assets: []
        })
        const parsed = yield* parseFile(exportedBytes, "manual-bg.json").pipe(Effect.provide(ImportersLayer))
        assert.isNotNull(parsed.library)
        assert.lengthOf(parsed.report.issues, 0)
        assert.strictEqual(
          (JSON.parse(parsed.library!.docJson) as WorkflowDoc).stages.find((s) => s.id === "bg_a")?.trigger,
          "manual"
        )

        // Pure trigger & skip/cascade helpers
        const plan = planWorkflowStages(manualDoc)
        assert.strictEqual(effectiveStageTrigger(manualDoc.stages[0]!, { reply: "manual" }), "auto")
        assert.strictEqual(effectiveStageTrigger(manualDoc.stages[1]!, undefined), "manual")
        assert.strictEqual(effectiveStageTrigger(manualDoc.stages[1]!, { bg_a: "auto" }), "auto")

        // Default skips: bg_a (manual), bg_b (after bg_a), bg_c (manual), bg_join (after bg_a+bg_c), bg_manual_2 (manual); bg_auto still runs
        assert.deepStrictEqual(
          [...manualSkippedBackgroundIds(plan)],
          ["bg_a", "bg_c", "bg_b", "bg_join", "bg_manual_2"]
        )
        // Per-chat override flipping bg_a -> auto and bg_auto -> manual
        assert.deepStrictEqual(
          [...manualSkippedBackgroundIds(plan, { bg_a: "auto", bg_auto: "manual" })],
          ["bg_c", "bg_auto", "bg_join", "bg_manual_2"]
        )

        // Cascade when manually running bg_a: chains bg_b (auto), stops before bg_manual_2 (manual), waits on bg_join (needs bg_c)
        assert.deepStrictEqual(
          cascadeAutoBackgroundStages(plan, "bg_a", undefined, new Set()).map((s) => s.stage.id),
          ["bg_a", "bg_b"]
        )
        // Once bg_a is completed, running bg_c ALSO launches bg_join!
        assert.deepStrictEqual(
          cascadeAutoBackgroundStages(plan, "bg_c", undefined, new Set(["bg_a"])).map((s) => s.stage.id),
          ["bg_c", "bg_join"]
        )
      })
  )
})

describe("workflow libraryTextFields and portable JSON import/export", () => {
  it("extracts searchable text fields with read-only built-in labels, markers, and inactive sendNudge excluded", () => {
    const gm = getBuiltinWorkflow("ttrpg-gm")!
    const fields = libraryTextFields("workflow", gm.doc)
    assert.isTrue(fields.some((f) => f.path.join("/") === "description"))
    assert.isTrue(fields.some((f) => f.path.join("/") === "stages/id=game_master/instructions"))
    assert.isTrue(fields.some((f) => f.path.join("/") === "slots/models/id=agent/description"))
    // Built-in slot labels are read-only and excluded from library search/replace
    assert.isFalse(fields.some((f) => f.path.join("/") === "slots/models/id=agent/label"))
    assert.isFalse(fields.some((f) => f.path.join("/") === "slots/presets/id=main/label"))
    assert.isFalse(fields.some((f) => f.path.join("/") === "slots/tools/id=research/label"))

    // Custom slot labels ARE included; sendNudge only on reply stages with tools
    const customWf: WorkflowDoc = {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      description: "Custom",
      slots: {
        models: [
          builtinModelSlot("main"),
          { id: "critic", scope: "custom", label: "Critic Label", description: "Critic Desc", cardinality: "single" }
        ],
        presets: [builtinPresetSlot("main")],
        tools: []
      },
      stages: [replyStage({ builtinTools: ["roll_dice"], sendNudge: "Call send_message." })]
    }
    const customFields = libraryTextFields("workflow", customWf)
    assert.isTrue(customFields.some((f) => f.path.join("/") === "slots/models/id=critic/label"))
    assert.isTrue(customFields.some((f) => f.path.join("/") === "stages/id=reply/sendNudge"))

    // Zero-tool reply stage excludes sendNudge
    const zeroToolReply: WorkflowDoc = {
      ...customWf,
      stages: [replyStage({ builtinTools: [], toolSlots: [], sendNudge: "Should be excluded" })]
    }
    assert.isFalse(
      libraryTextFields("workflow", zeroToolReply).some((f) => f.path.join("/") === "stages/id=reply/sendNudge")
    )

    // Preset placement markers (`agentInstructions`, `stageHandoffs`) exclude `content`
    const presetDoc = {
      ...builtinDefaultLegacyPreset,
      prompts: [
        ...builtinDefaultLegacyPreset.prompts.map((p) =>
          p.identifier === agentInstructionsPrompt.identifier ? { ...p, content: "MARKER_NOISE" } : p
        ),
        { ...stageHandoffsPrompt, content: "HANDOFF_NOISE" }
      ]
    }
    const presetFields = libraryTextFields("preset", presetDoc)
    assert.isTrue(presetFields.some((f) => f.path.join("/") === "prompts/identifier=main/content"))
    assert.isFalse(presetFields.some((f) => f.path.join("/") === "prompts/identifier=agentInstructions/content"))
    assert.isFalse(presetFields.some((f) => f.path.join("/") === "prompts/identifier=stageHandoffs/content"))
  })

  it.effect("round-trips workflow JSON via exporter/importer and strips local fields on import", () =>
    Effect.gen(function* () {
      const gm = getBuiltinWorkflow("ttrpg-gm")!
      const exportedBytes = yield* exportFile({
        format: "dreamspan-workflow",
        docJson: JSON.stringify(gm.doc),
        noteDocJson: null,
        notesDocJson: [],
        avatar: null,
        assets: []
      })
      const parsed = yield* parseFile(exportedBytes, "gm-workflow.json").pipe(Effect.provide(ImportersLayer))
      assert.isNotNull(parsed.library)
      assert.strictEqual(parsed.library!.kind, "workflow")
      assert.deepStrictEqual(JSON.parse(parsed.library!.docJson), gm.doc)
      assert.lengthOf(parsed.report.issues, 0)

      // Smuggling instance-local connection/MCP fields strips them with a warning
      const dirty = {
        ...gm.doc,
        name: "My Portable Workflow",
        bindings: { models: { "builtin:model:agent": ["conn-1 model-1"] } },
        mcp_servers: ["mcp-secret"],
        stages: gm.doc.stages.map((s) => ({ ...s, connectionId: "secret-conn" }))
      }
      const importedDirty = yield* parseFile(
        new TextEncoder().encode(JSON.stringify(dirty)),
        "dirty-workflow.json"
      ).pipe(Effect.provide(ImportersLayer))
      assert.isNotNull(importedDirty.library)
      assert.strictEqual(importedDirty.library!.label, "My Portable Workflow")
      assert.isTrue(importedDirty.report.issues.some((i) => i.code === "workflow.field_stripped"))
      const sanitized = JSON.parse(importedDirty.library!.docJson) as Record<string, unknown>
      assert.isUndefined(sanitized.bindings)
      assert.isUndefined(sanitized.mcp_servers)
      assert.notInclude(importedDirty.library!.docJson, "secret-conn")
      assert.notInclude(importedDirty.library!.docJson, "mcp-secret")

      // Spoofing a built-in slot's label or smuggling mcp_ tool IDs is rejected on import
      const spoofedImport = {
        ...gm.doc,
        slots: {
          ...gm.doc.slots,
          models: gm.doc.slots.models.map((s) => (s.id === "agent" ? { ...s, label: "Spoofed" } : s))
        }
      }
      const parsedSpoofed = yield* parseFile(
        new TextEncoder().encode(JSON.stringify(spoofedImport)),
        "spoofed.json"
      ).pipe(Effect.provide(ImportersLayer))
      assert.isNull(parsedSpoofed.library)
      assert.isTrue(parsedSpoofed.report.issues.some((i) => i.code === "workflow.invalid"))
    })
  )
})

const config = testConfig()

layer(serverLayer(config), { excludeTestServices: true, timeout: "60 seconds" })(
  "WorkflowApi RPCs, storage, Cast locks, and ownership checks",
  (it) => {
    it.effect("serves live built-ins, duplicates with origin_ref + custom bindings, and validates ownership", () =>
      Effect.gen(function* () {
        const local = yield* client()
        const aliceUser = yield* local.Whoami()
        yield* local.SetPassword({ userId: aliceUser.id, currentPassword: null, newPassword: "alice-password-123" })
        const aliceCookie = (yield* login(aliceUser.handle, "alice-password-123")).cookie
        const alice = yield* client({ cookie: aliceCookie })
        // Create a second user (bob) for cross-user ownership checks
        yield* alice.CreateUser({ handle: "bob_wf", displayName: "Bob", role: "user", password: "bob-password-123" })
        const bobCookie = (yield* login("bob_wf", "bob-password-123")).cookie
        const bob = yield* client({ cookie: bobCookie })

        // 1. Live built-in registries & ListReplyTools opt-in reference tools
        const replyTools = yield* alice.ListReplyTools({})
        for (const refToolId of ["ref_list_files", "ref_search_files", "ref_read_file"]) {
          const entry = replyTools.tools.find((t) => t.id === refToolId)
          assert.isDefined(entry, `expected ListReplyTools to include ${refToolId}`)
          assert.isAbove(entry!.explanation.length, 10)
          assert.notInclude(replyTools.defaultTools, refToolId)
        }

        const builtins = yield* alice.ListBuiltinWorkflows({})
        assert.lengthOf(builtins, 7)
        const gm = yield* alice.GetBuiltinWorkflow({ id: "ttrpg-gm" })
        assert.strictEqual(gm.ref, "builtin:ttrpg-gm")
        assert.strictEqual((yield* alice.GetBuiltinWorkflow({ id: "builtin:ttrpg-gm" })).docHash, gm.docHash)
        assert.strictEqual(yield* outcome(alice.GetBuiltinWorkflow({ id: "does-not-exist" })), "NotFound")

        const builtinPresets = yield* alice.ListBuiltinPresets({})
        assert.lengthOf(builtinPresets, 2)
        const defPreset = yield* alice.GetBuiltinPreset({ id: "builtin:default" })
        assert.strictEqual(defPreset.ref, "builtin:default")
        assert.strictEqual(yield* outcome(alice.GetBuiltinPreset({ id: "nope" })), "NotFound")

        // 2. Setup connections, models, presets, MCP servers for alice and bob
        const aliceConn = yield* alice.CreateConnection({
          kind: "openai-chat",
          settings: {
            name: "Alice Conn",
            baseUrl: "http://127.0.0.1:9/v1",
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          }
        })
        const aliceModel = yield* alice.AddUserModel({ connectionId: aliceConn.id, key: "alice-m", overrides: {} })
        const aliceModel2 = yield* alice.AddUserModel({ connectionId: aliceConn.id, key: "alice-m2", overrides: {} })
        const alicePreset = yield* alice.CreatePreset({ label: "Alice Preset" })
        const aliceMcp = (yield* alice.CreateMcpConnection({
          settings: {
            name: "Alice MCP",
            about: "",
            transport: "streamable-http",
            url: "http://127.0.0.1:9/mcp",
            timeoutS: 60
          }
        })).connection

        const bobConn = yield* bob.CreateConnection({
          kind: "openai-chat",
          settings: {
            name: "Bob Conn",
            baseUrl: "https://example.com/v1",
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          }
        })
        const bobModel = yield* bob.AddUserModel({ connectionId: bobConn.id, key: "bob-m", overrides: {} })
        const bobPreset = yield* bob.CreatePreset({ label: "Bob Preset" })
        const bobWorkflow = yield* bob.CreateWorkflow({ label: "Bob Workflow" })

        // 3. Create, edit, validate, and list workflow Library entities
        const created = yield* alice.CreateWorkflow({ label: "My Custom Flow" })
        assert.strictEqual(created.kind, "workflow")
        const listed = yield* alice.ListLibrary({ kind: "workflow" })
        assert.isTrue(listed.some((r) => r.id === created.id))

        const snap = yield* alice.OpenEditor({ refId: created.id })
        const descDraft = yield* alice.SaveEditorDraft({
          refId: created.id,
          field: textField(["description"]),
          draftId: null,
          content: "Updated workflow description",
          expectedRowVersion: null,
          expectedSession: null,
          baseRevisionId: snap.ref.headRevisionId
        })
        const togglePrepDraft = yield* alice.SaveEditorDraft({
          refId: created.id,
          field: valueField(["stages", "id=prep", "enabled"]),
          draftId: null,
          content: "true",
          expectedRowVersion: null,
          expectedSession: null,
          baseRevisionId: snap.ref.headRevisionId
        })
        const saved = yield* alice.CommitEditorDrafts({
          refId: created.id,
          expectedRowVersion: snap.ref.rowVersion,
          fields: [
            { field: descDraft.key.field, draftId: descDraft.id, expectedRowVersion: descDraft.rowVersion },
            {
              field: togglePrepDraft.key.field,
              draftId: togglePrepDraft.id,
              expectedRowVersion: togglePrepDraft.rowVersion
            }
          ],
          message: "Enable prep"
        })
        const reopened = yield* alice.OpenEditor({ refId: created.id })
        assert.strictEqual(reopened.doc.description, "Updated workflow description")

        // Attempting to commit an invalid workflow edit (disabling reply) fails with InvalidDocument
        const badDraft = yield* alice.SaveEditorDraft({
          refId: created.id,
          field: valueField(["stages", "id=reply", "enabled"]),
          draftId: null,
          content: "false",
          expectedRowVersion: null,
          expectedSession: null,
          baseRevisionId: saved.ref.headRevisionId
        })
        assert.strictEqual(
          yield* outcome(
            alice.CommitEditorDrafts({
              refId: created.id,
              expectedRowVersion: saved.ref.rowVersion,
              fields: [{ field: badDraft.key.field, draftId: badDraft.id, expectedRowVersion: badDraft.rowVersion }],
              message: null
            })
          ),
          "InvalidDocument"
        )

        // 4. Account slot bindings (builtin + custom) and ownership enforcement
        const alicePick = formatModelSlotPick({ connection: aliceConn.id, model: aliceModel.id })
        const alicePick2 = formatModelSlotPick({ connection: aliceConn.id, model: aliceModel2.id })
        const bobPick = formatModelSlotPick({ connection: bobConn.id, model: bobModel.id })

        // Split-brain main slots and reserved built-in IDs under custom scope are rejected
        assert.strictEqual(
          yield* outcome(alice.SetSlotModelBinding({ scopeKey: "builtin:model:main", picks: [alicePick] })),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            alice.SetSlotPresetBinding({ scopeKey: "builtin:preset:main", binding: { ref: alicePreset.id } })
          ),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            alice.SetSlotModelBinding({
              scopeKey: `custom:${created.entityId}:model:agent`,
              picks: [alicePick]
            })
          ),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            alice.SetSlotToolBinding({
              scopeKey: `custom:${created.entityId}:tool:images`,
              items: [{ kind: "builtin", toolId: "roll_dice" }]
            })
          ),
          "NotFound"
        )

        // Built-in single model slots reject >1 pick; multi slot (`subagents`) accepts >1 pick
        assert.strictEqual(
          yield* outcome(
            alice.SetSlotModelBinding({ scopeKey: "builtin:model:agent", picks: [alicePick, alicePick2] })
          ),
          "ServerError"
        )
        const multiSub = yield* alice.SetSlotModelBinding({
          scopeKey: "builtin:model:subagents",
          picks: [alicePick, alicePick2]
        })
        assert.deepStrictEqual(multiSub.models["builtin:model:subagents"], [alicePick, alicePick2])
        yield* alice.SetSlotModelBinding({ scopeKey: "builtin:model:subagents", picks: null })

        // Invalid toolIds (`mcp_*`, `mcp:*`, control chars) are rejected by ToolSlotItem schema & RPC
        for (const badId of ["mcp_evil_tool", "mcp:srv", "bad\x00id", "123bad"]) {
          assert.isTrue(Result.isFailure(Schema.decodeUnknownResult(ToolSlotItem)({ kind: "builtin", toolId: badId })))
        }
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              alice.SetSlotToolBinding({
                scopeKey: "builtin:tool:extra",
                items: [{ kind: "builtin", toolId: "mcp_evil_tool" }]
              })
            )
          )
        )

        const afterModel = yield* alice.SetSlotModelBinding({
          scopeKey: "builtin:model:agent",
          picks: [alicePick]
        })
        assert.deepStrictEqual(afterModel.models["builtin:model:agent"], [alicePick])

        // Bind a custom slot on builtin:ttrpg-gm so DuplicateBuiltinWorkflow can copy it
        const customGmKey = slotScopeKey("builtin:ttrpg-gm", "custom", "tool", "maps")
        yield* alice.SetSlotToolBinding({
          scopeKey: customGmKey,
          items: [
            { kind: "mcp_server", connectionId: aliceMcp.id, tools: ["lookup"] },
            { kind: "image_model", connection: aliceConn.id, model: aliceModel.id, note: "portraits" },
            { kind: "builtin", toolId: "roll_dice" }
          ]
        })
        yield* alice.SetSlotPresetBinding({
          scopeKey: "builtin:preset:agent",
          binding: { ref: alicePreset.id }
        })

        // Cross-user ownership rejections on account slot bindings (including clear/unbind!)
        assert.strictEqual(
          yield* outcome(alice.SetSlotModelBinding({ scopeKey: "builtin:model:agent", picks: [bobPick] })),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            alice.SetSlotModelBinding({
              scopeKey: `custom:${bobWorkflow.entityId}:model:x`,
              picks: [alicePick]
            })
          ),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(bob.SetSlotModelBinding({ scopeKey: `custom:${created.entityId}:model:x`, picks: null })),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(bob.SetSlotPresetBinding({ scopeKey: `custom:${created.entityId}:preset:x`, binding: null })),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(bob.SetSlotToolBinding({ scopeKey: `custom:${created.entityId}:tool:x`, items: null })),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(alice.SetSlotModelBinding({ scopeKey: "custom:builtin:nonexistent:model:x", picks: null })),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            alice.SetSlotPresetBinding({ scopeKey: "builtin:preset:agent", binding: { ref: bobPreset.id } })
          ),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            alice.SetSlotToolBinding({
              scopeKey: "builtin:tool:images",
              items: [{ kind: "image_model", connection: bobConn.id, model: bobModel.id }]
            })
          ),
          "NotFound"
        )

        // 5. DuplicateBuiltinWorkflow (origin_ref + copying custom slot bindings) & DuplicateBuiltinPreset
        const dupWf = yield* alice.DuplicateBuiltinWorkflow({
          id: "ttrpg-gm",
          label: "My GM Fork",
          copyCustomBindings: true
        })
        assert.strictEqual(dupWf.kind, "workflow")
        assert.strictEqual(dupWf.label, "My GM Fork")

        const bindingsAfterDup = yield* alice.GetSlotBindings({})
        const copiedKey = slotScopeKey(dupWf.entityId, "custom", "tool", "maps")
        assert.deepStrictEqual(bindingsAfterDup.tools[copiedKey], bindingsAfterDup.tools[customGmKey])

        const dupWfNoCopy = yield* alice.DuplicateBuiltinWorkflow({
          id: "ttrpg-gm",
          label: "My GM Fork No Copy",
          copyCustomBindings: false
        })
        assert.isUndefined(
          (yield* alice.GetSlotBindings({})).tools[slotScopeKey(dupWfNoCopy.entityId, "custom", "tool", "maps")]
        )

        const dupPreset = yield* alice.DuplicateBuiltinPreset({ id: "default", label: "My Default Copy" })
        assert.strictEqual(dupPreset.kind, "preset")

        // Verify origin_ref recorded in SQLite for both duplicates
        const db = new DatabaseSync(databaseFile(config.dataDir), { readOnly: true })
        try {
          const wfRev = db
            .prepare("SELECT origin_ref FROM entity_revisions WHERE id = ?")
            .get(dupWf.headRevisionId) as { origin_ref: string | null }
          assert.strictEqual(wfRev.origin_ref, `${gm.ref}@${gm.docHash}`)

          const presetRev = db
            .prepare("SELECT origin_ref FROM entity_revisions WHERE id = ?")
            .get(dupPreset.headRevisionId) as { origin_ref: string | null }
          assert.strictEqual(presetRev.origin_ref, `${defPreset.ref}@${defPreset.docHash}`)
        } finally {
          db.close()
        }

        // Clearing a slot binding with null resets it
        const cleared = yield* alice.SetSlotModelBinding({ scopeKey: "builtin:model:agent", picks: null })
        assert.isUndefined(cleared.models["builtin:model:agent"])

        // 6. Account GenerationDefaults.workflow
        const defaultsWithBuiltin = yield* alice.ChangeGenerationDefaults({
          change: { workflow: "builtin:ttrpg-gm" }
        })
        assert.strictEqual(defaultsWithBuiltin.workflow, "builtin:ttrpg-gm")

        const defaultsWithCustom = yield* alice.ChangeGenerationDefaults({
          change: { workflow: created.id }
        })
        assert.strictEqual(defaultsWithCustom.workflow, created.id)

        assert.strictEqual(
          yield* outcome(alice.ChangeGenerationDefaults({ change: { workflow: bobWorkflow.id } })),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(alice.ChangeGenerationDefaults({ change: { workflow: "builtin:nonexistent" } })),
          "NotFound"
        )

        const defaultsReset = yield* alice.ChangeGenerationDefaults({ change: { workflow: null } })
        assert.isUndefined(defaultsReset.workflow)

        // 7. Per-chat workflow semantics & opt-in default for new chats + fork inheritance
        const existingPlainChat = yield* alice.CreateChat({ title: "Existing Plain Chat" })
        assert.isUndefined(
          (yield* alice.GetCast({ chatId: existingPlainChat.id, slotId: null })).workflowBinding,
          "new chat created while default is Plain chat has no explicit non-plain override"
        )

        // Setting GenerationDefaults.workflow only applies to NEW chats, never existing ones
        yield* alice.ChangeGenerationDefaults({ change: { workflow: "builtin:ttrpg-gm" } })
        const inheritedChat = yield* alice.CreateChat({ title: "Inherited Default Chat" })
        assert.deepStrictEqual(
          (yield* alice.GetCast({ chatId: inheritedChat.id, slotId: null })).workflowBinding,
          { ref: "builtin:ttrpg-gm" },
          "newly created chat copies the opt-in default workflow"
        )
        assert.isUndefined(
          (yield* alice.GetCast({ chatId: existingPlainChat.id, slotId: null })).workflowBinding,
          "existing chat stays unchanged when new-chat default changes"
        )

        // StartChat inherits default or honors explicit per-chat workflow override
        const card = yield* alice.CreateCard({ label: "Workflow Card", name: "Workflow Card" })
        const startedDefault = yield* alice.StartChat({
          title: "Started Default Chat",
          cards: [card.entityId],
          persona: null,
          greeting: null,
          greeters: [],
          first: { _tag: "Send", content: "Hello", speakerEntityId: null }
        })
        assert.deepStrictEqual(
          (yield* alice.GetCast({ chatId: startedDefault.chat.id, slotId: null })).workflowBinding,
          { ref: "builtin:ttrpg-gm" }
        )
        const startedExplicit = yield* alice.StartChat({
          title: "Started Explicit Chat",
          cards: [card.entityId],
          persona: null,
          greeting: null,
          greeters: [],
          workflow: created.id,
          stageTriggers: { illustrator: "manual" },
          first: { _tag: "Send", content: "Hello", speakerEntityId: null }
        })
        const startedExplicitCast = yield* alice.GetCast({ chatId: startedExplicit.chat.id, slotId: null })
        assert.deepStrictEqual(startedExplicitCast.workflowBinding, { ref: created.id })
        assert.deepStrictEqual(startedExplicitCast.stageTriggers, { illustrator: "manual" })

        // Forking carries over both workflow and stageTriggers, and forks diverge independently
        const forked = yield* alice.CreateFork({
          chatId: startedExplicit.chat.id,
          fromForkId: startedExplicit.chat.currentForkId,
          atSlotId: startedExplicit.chat.activeLeafSlotId
        })
        const forkedInitialCast = yield* alice.GetCast({
          chatId: startedExplicit.chat.id,
          forkId: forked.fork.id,
          slotId: startedExplicit.chat.activeLeafSlotId
        })
        assert.deepStrictEqual(
          forkedInitialCast.workflowBinding,
          { ref: created.id },
          "fork inherits workflow from parent"
        )
        assert.deepStrictEqual(
          forkedInitialCast.stageTriggers,
          { illustrator: "manual" },
          "fork inherits per-chat stageTriggers from parent"
        )
        yield* alice.ChangeCast({
          chatId: startedExplicit.chat.id,
          forkId: forked.fork.id,
          slotId: startedExplicit.chat.activeLeafSlotId,
          change: { _tag: "StageTrigger", stageId: "illustrator", trigger: null }
        })
        assert.isUndefined(
          (yield* alice.GetCast({
            chatId: startedExplicit.chat.id,
            forkId: forked.fork.id,
            slotId: startedExplicit.chat.activeLeafSlotId
          })).stageTriggers,
          "clearing StageTrigger on fork removes the override on that fork"
        )
        assert.deepStrictEqual(
          (yield* alice.GetCast({
            chatId: startedExplicit.chat.id,
            forkId: startedExplicit.chat.currentForkId,
            slotId: startedExplicit.chat.activeLeafSlotId
          })).stageTriggers,
          { illustrator: "manual" },
          "clearing StageTrigger on a fork does not affect the parent fork"
        )
        yield* alice.ChangeCast({
          chatId: startedExplicit.chat.id,
          forkId: forked.fork.id,
          slotId: startedExplicit.chat.activeLeafSlotId,
          change: { _tag: "Workflow", ref: "builtin:story-tools" }
        })
        assert.deepStrictEqual(
          (yield* alice.GetCast({
            chatId: startedExplicit.chat.id,
            forkId: forked.fork.id,
            slotId: startedExplicit.chat.activeLeafSlotId
          })).workflowBinding,
          { ref: "builtin:story-tools" }
        )
        assert.deepStrictEqual(
          (yield* alice.GetCast({
            chatId: startedExplicit.chat.id,
            forkId: startedExplicit.chat.currentForkId,
            slotId: startedExplicit.chat.activeLeafSlotId
          })).workflowBinding,
          { ref: created.id },
          "changing workflow on a fork does not affect the parent fork"
        )

        // Changing workflow on one chat never affects another chat or the account default
        yield* alice.ChangeCast({
          chatId: existingPlainChat.id,
          slotId: null,
          change: { _tag: "Workflow", ref: created.id }
        })
        assert.deepStrictEqual((yield* alice.GetCast({ chatId: existingPlainChat.id, slotId: null })).workflowBinding, {
          ref: created.id
        })
        assert.deepStrictEqual((yield* alice.GetCast({ chatId: inheritedChat.id, slotId: null })).workflowBinding, {
          ref: "builtin:ttrpg-gm"
        })
        assert.strictEqual((yield* alice.GetGenerationDefaults()).workflow, "builtin:ttrpg-gm")

        // Reset default back to Plain chat
        yield* alice.ChangeGenerationDefaults({ change: { workflow: null } })

        // 8. Branch causal state events via ChangeCast & GetCast
        const chat = yield* alice.CreateChat({ title: "Workflow State Chat" })
        const cast1 = yield* alice.ChangeCast({
          chatId: chat.id,
          slotId: null,
          change: { _tag: "Workflow", ref: created.id }
        })
        assert.deepStrictEqual(cast1.workflowBinding, { ref: created.id })

        const cast2 = yield* alice.ChangeCast({
          chatId: chat.id,
          slotId: null,
          change: { _tag: "SlotModel", scopeKey: "builtin:model:agent", picks: [alicePick] }
        })
        assert.deepStrictEqual(cast2.slotModelBindings, { "builtin:model:agent": [alicePick] })

        const cast3 = yield* alice.ChangeCast({
          chatId: chat.id,
          slotId: null,
          change: { _tag: "SlotPreset", scopeKey: "builtin:preset:agent", ref: alicePreset.id }
        })
        assert.deepStrictEqual(cast3.slotPresetBindings, { "builtin:preset:agent": { ref: alicePreset.id } })

        const toolItems: ReadonlyArray<ToolSlotItem> = [
          { kind: "mcp_server", connectionId: aliceMcp.id },
          { kind: "image_model", connection: aliceConn.id, model: aliceModel.id }
        ]
        const cast4 = yield* alice.ChangeCast({
          chatId: chat.id,
          slotId: null,
          change: { _tag: "SlotTool", scopeKey: "builtin:tool:images", items: [...toolItems] }
        })
        assert.deepStrictEqual(cast4.slotToolBindings, { "builtin:tool:images": [...toolItems] })

        // Cross-user rejection on ChangeCast workflow/slot locks and unbinds
        const bobChat = yield* bob.CreateChat({ title: "Bob Isolation Chat" })
        assert.strictEqual(
          yield* outcome(
            bob.ChangeCast({
              chatId: bobChat.id,
              slotId: null,
              change: { _tag: "SlotModel", scopeKey: `custom:${created.entityId}:model:x`, picks: null }
            })
          ),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            bob.ChangeCast({
              chatId: bobChat.id,
              slotId: null,
              change: { _tag: "SlotPreset", scopeKey: `custom:${created.entityId}:preset:x`, ref: null }
            })
          ),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            bob.ChangeCast({
              chatId: bobChat.id,
              slotId: null,
              change: { _tag: "SlotTool", scopeKey: `custom:${created.entityId}:tool:x`, items: null }
            })
          ),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            alice.ChangeCast({
              chatId: chat.id,
              slotId: null,
              change: { _tag: "SlotModel", scopeKey: "builtin:model:main", picks: [alicePick] }
            })
          ),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            alice.ChangeCast({
              chatId: chat.id,
              slotId: null,
              change: { _tag: "SlotPreset", scopeKey: "builtin:preset:main", ref: alicePreset.id }
            })
          ),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            alice.ChangeCast({
              chatId: chat.id,
              slotId: null,
              change: { _tag: "Workflow", ref: bobWorkflow.id }
            })
          ),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            alice.ChangeCast({
              chatId: chat.id,
              slotId: null,
              change: { _tag: "SlotModel", scopeKey: "builtin:model:agent", picks: [bobPick] }
            })
          ),
          "NotFound"
        )
        assert.strictEqual(
          yield* outcome(
            alice.ChangeCast({
              chatId: chat.id,
              slotId: null,
              change: { _tag: "SlotPreset", scopeKey: "builtin:preset:agent", ref: bobPreset.id }
            })
          ),
          "NotFound"
        )

        // Unlocking clears branch locks cleanly
        yield* alice.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "Workflow", ref: null } })
        yield* alice.ChangeCast({
          chatId: chat.id,
          slotId: null,
          change: { _tag: "SlotModel", scopeKey: "builtin:model:agent", picks: null }
        })
        yield* alice.ChangeCast({
          chatId: chat.id,
          slotId: null,
          change: { _tag: "SlotPreset", scopeKey: "builtin:preset:agent", ref: null }
        })
        const castCleared = yield* alice.ChangeCast({
          chatId: chat.id,
          slotId: null,
          change: { _tag: "SlotTool", scopeKey: "builtin:tool:images", items: null }
        })
        assert.isUndefined(castCleared.workflowBinding)
        assert.isUndefined(castCleared.slotModelBindings)
        assert.isUndefined(castCleared.slotPresetBindings)
        assert.isUndefined(castCleared.slotToolBindings)

        // 8. DeleteWorkflow moves to bin, owner can still clear own deleted custom slot, restores, and purging drops custom branch slot locks
        const customCreatedKey = slotScopeKey(created.entityId, "custom", "model", "critic")
        yield* alice.SetSlotModelBinding({ scopeKey: customCreatedKey, picks: [alicePick] })
        yield* alice.ChangeCast({
          chatId: chat.id,
          slotId: null,
          change: { _tag: "SlotModel", scopeKey: customCreatedKey, picks: [alicePick] }
        })
        assert.deepStrictEqual((yield* alice.GetCast({ chatId: chat.id, slotId: null })).slotModelBindings, {
          [customCreatedKey]: [alicePick]
        })

        const binned = yield* alice.DeleteWorkflow({ refId: created.id })
        assert.strictEqual(binned.kind, "entity")
        assert.isFalse((yield* alice.ListLibrary({ kind: "workflow" })).some((r) => r.id === created.id))
        // Owner can clear their own deleted custom slot binding, while another user still gets NotFound
        yield* alice.SetSlotModelBinding({ scopeKey: customCreatedKey, picks: null })
        assert.strictEqual(
          yield* outcome(bob.SetSlotModelBinding({ scopeKey: customCreatedKey, picks: null })),
          "NotFound"
        )
        yield* alice.RestoreBinItem({ itemId: binned.id })
        assert.isTrue((yield* alice.ListLibrary({ kind: "workflow" })).some((r) => r.id === created.id))

        // Purging a workflow removes its custom slot locks from ChatState (`withoutPurged`)
        const ephemeralWf = yield* alice.CreateWorkflow({ label: "Ephemeral Workflow" })
        const ephKey = slotScopeKey(ephemeralWf.entityId, "custom", "model", "critic")
        yield* alice.ChangeCast({
          chatId: chat.id,
          slotId: null,
          change: { _tag: "SlotModel", scopeKey: ephKey, picks: [alicePick] }
        })
        assert.deepStrictEqual((yield* alice.GetCast({ chatId: chat.id, slotId: null })).slotModelBindings?.[ephKey], [
          alicePick
        ])
        const ephBin = yield* alice.DeleteWorkflow({ refId: ephemeralWf.id })
        yield* alice.PurgeBinItem({ itemId: ephBin.id })
        assert.isUndefined((yield* alice.GetCast({ chatId: chat.id, slotId: null })).slotModelBindings?.[ephKey])

        // Deleting all items of a tool slot omits the key from GetSlotBindings (consistent with models)
        const tempMcp = (yield* alice.CreateMcpConnection({
          settings: {
            name: "Temp MCP",
            about: "",
            transport: "streamable-http",
            url: "http://127.0.0.1:9/temp-mcp",
            timeoutS: 60
          }
        })).connection
        yield* alice.SetSlotToolBinding({
          scopeKey: "builtin:tool:research",
          items: [{ kind: "mcp_server", connectionId: tempMcp.id }]
        })
        assert.lengthOf((yield* alice.GetSlotBindings({})).tools["builtin:tool:research"] ?? [], 1)
        yield* alice.DeleteMcpConnection({ connectionId: tempMcp.id })
        assert.isUndefined((yield* alice.GetSlotBindings({})).tools["builtin:tool:research"])

        // Map cap enforcement (max 256 keys per category in SlotBindingsDoc)
        for (let i = 0; i < 256; i++) {
          yield* bob.SetSlotModelBinding({
            scopeKey: slotScopeKey(bobWorkflow.entityId, "custom", "model", `slot_${i}`),
            picks: [bobPick]
          })
        }
        assert.strictEqual(
          yield* outcome(
            bob.SetSlotModelBinding({
              scopeKey: slotScopeKey(bobWorkflow.entityId, "custom", "model", "slot_overflow"),
              picks: [bobPick]
            })
          ),
          "ServerError"
        )
      })
    )
  }
)
