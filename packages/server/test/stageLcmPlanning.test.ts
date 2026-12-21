import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION } from "@dreamspan/shared/docs/workflow.ts"
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"

lcmTest("a stage plans separately and its summary sees its own cues even when the job predates the binding", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 14, settings: { withPreset: "raw" } })
    const { chat, userId, rows } = h
    const wf = yield* h.api.CreateWorkflow({
      label: "Scoped planning",
      doc: {
        schema_version: WORKFLOW_SCHEMA_VERSION,
        slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
        stages: ["research", "reply"].map((id, n) => ({
          id,
          name: id,
          enabled: true,
          kind: n ? ("reply" as const) : ("stage" as const),
          after: n ? ["research"] : [],
          blocking: true,
          modelSlot: "main",
          presetSlot: "main",
          builtinTools: [],
          toolSlots: [],
          instructions: "",
          handoffs: [],
          continuity: n ? ("per_turn" as const) : ("persistent" as const)
        }))
      }
    })
    const position = { userId, chatId: chat.id, leafSlotId: rows.at(-1)!.slotId, forkId: chat.currentForkId! }
    yield* h.api.ChangeCast({
      chatId: chat.id,
      forkId: position.forkId,
      slotId: position.leafSlotId,
      change: { _tag: "Workflow", ref: wf.id }
    })
    const audience = JSON.stringify([stageToken(wf.id, "research")])
    const plan = yield* h.reader.PlanSummaries({ ...position, reason: "reply" })
    assert.include(plan.views ?? [], audience)
    const source = rows[1]!
    yield* fixtureSql(
      h.dataDir,
      ["research", "other"].map((stage) => ({
        sql: "INSERT INTO turn_reminders(id,chat_id,slot_id,version_id,stage_id,kind,content,created_at) VALUES (?,?,?,?,?,'turn_cue',?,1)",
        params: [stage, chat.id, source.slotId, source.version.id, stage, "SYNTHETIC-" + stage]
      }))
    )
    const own = yield* h.reader.PlanSummaries({ ...position, reason: "reply", audience })
    assert.isTrue(own.enabled)
    yield* h.writer.EnqueueSummaries({
      ...position,
      audience,
      requestClass: "interactive",
      chunks: [
        {
          target: 100,
          inputs: rows.slice(0, 4).map((r) => ({ slotId: r.slotId, versionId: r.version.id, amendCount: 0 }))
        }
      ]
    })
    const job = yield* h.writer.ClaimSummaryJob({ userId })
    assert.isNotNull(job)
    const built = yield* h.reader.AssembleSummary({ userId, jobId: job!.id, attempt: job!.epoch })
    const sent = JSON.stringify(JSON.parse(built.snapshot).request.messages)
    assert.include(sent, "SYNTHETIC-research")
    assert.notInclude(sent, "SYNTHETIC-other")
  })
)
