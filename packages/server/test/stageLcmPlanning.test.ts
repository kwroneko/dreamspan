import {recordResearch} from "./support/stageFixture.ts"
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION } from "@dreamspan/shared/docs/workflow.ts"
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"
import { completeFixture, fixtureSql } from "./support/lcmFixtures.ts"

const setup = (server: Parameters<typeof lcmHarness>[0]) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 14, settings: { withPreset: "raw", fanout: 3 } })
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
    return { h, position, audience, rows, chat, userId,ref:wf.id }
  })
lcmTest("a stage plans separately and its summary sees its own cues even when the job predates the binding", (server) =>
  Effect.gen(function* () {
    const { h, position, audience, rows, chat, userId,ref } = yield* setup(server)
    const source = rows[1]!
    yield* recordResearch(h.dataDir,chat.id,ref,[source])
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

lcmTest("a private parent can condense inherited parts and becomes stale when a late cue changes one", (server) =>
  Effect.gen(function* () {
    const { h, position, audience, rows, chat, userId } = yield* setup(server)
    const inputs = rows.map((r) => ({ slotId: r.slotId, versionId: r.version.id, amendCount: 0 }))
    const a = yield* completeFixture(h.dataDir, h.writer, userId, chat.id, inputs.slice(0, 2))
    const b = yield* completeFixture(h.dataDir, h.writer, userId, chat.id, inputs.slice(2, 4))
    const plan = () => h.reader.PlanSummaries({ ...position, audience, reason: "reply" })
    yield* h.writer.EnqueueSummaries({
      ...position,
      audience,
      requestClass: "interactive",
      chunks: [{ target: 100, inputs: inputs.slice(4, 6) }]
    })
    yield* h.runNext
    const next = yield* plan()
    assert.lengthOf(next.condensations, 1)
    assert.deepStrictEqual(next.condensations[0]!.children.slice(0, 2), [a.id, b.id])
    yield* h.writer.EnqueueCondensations({
      ...position,
      audience,
      requestClass: "interactive",
      jobs: next.condensations
    })
    yield* h.runNext
    const [parents] = yield* fixtureSql(h.dataDir, [
      { sql: "SELECT id FROM summaries WHERE level=2 AND status='complete' AND audience_json=?", params: [audience] }
    ])
    assert.lengthOf(parents!, 1)
    const parent = () => h.reader.GetSummary({ userId, stageId:"research",summaryId: parents![0]!.id as typeof a.id })
    assert.isTrue((yield* parent()).fresh)
    yield* fixtureSql(h.dataDir, [
      {
        sql: "INSERT INTO turn_reminders(id,chat_id,slot_id,version_id,stage_id,kind,content,created_at) VALUES ('late',?,?,?,'research','turn_cue','late private work',2)",
        params: [chat.id, rows[0]!.slotId, rows[0]!.version.id]
      }
    ])
    assert.isFalse((yield* parent()).fresh)
    assert.isTrue((yield* h.reader.GetSummary({ userId, summaryId: a.id })).fresh)
    // The vanished coverage must be planned again from originals as soon as the agent needs room.
    const extra = yield* h.append("Big next turn. ".repeat(1700))
    const recovery = yield* h.reader.PlanSummaries({ ...position, leafSlotId: extra.slotId, audience, reason: "reply" })
    assert.strictEqual(recovery.chunks[0]?.inputs[0]?.slotId, rows[0]!.slotId)
  })
)

lcmTest("later prose coverage does not move a persistent stage's boundary when it has room", (server) =>
  Effect.gen(function* () {
    const { h, position, audience, rows, chat, userId } = yield* setup(server)
    const inputs = rows.map((r) => ({ slotId: r.slotId, versionId: r.version.id, amendCount: 0 }))
    const a = yield* completeFixture(h.dataDir, h.writer, userId, chat.id, inputs.slice(0, 2))
    const plan = () => h.reader.PlanSummaries({ ...position, audience, reason: "reply" })
    const first = yield* plan()
    assert.deepStrictEqual(JSON.parse(first.maintenancePins!).inherited, [[a.id, a.revisionId]])
    yield* h.writer.SaveLcmMaintenance({ ...position, audience, pins: first.maintenancePins! })
    yield* completeFixture(h.dataDir, h.writer, userId, chat.id, inputs.slice(2, 4))
    const later = yield* plan()
    assert.deepStrictEqual(JSON.parse(later.maintenancePins!).inherited, [[a.id, a.revisionId]])
    assert.isEmpty(later.chunks)
  })
)

lcmTest("activation alone never condenses inherited leaves at fanout when the layer fits", (server) =>
  Effect.gen(function* () {
    const { h, position, audience, rows, chat, userId } = yield* setup(server)
    const inputs = rows.map((r) => ({ slotId: r.slotId, versionId: r.version.id, amendCount: 0 }))
    for (const start of [0, 2, 4])
      yield* completeFixture(h.dataDir, h.writer, userId, chat.id, inputs.slice(start, start + 2))
    const plan = yield* h.reader.PlanSummaries({ ...position, audience, reason: "reply" })
    assert.lengthOf(JSON.parse(plan.maintenancePins!).inherited, 3)
    assert.isEmpty(plan.condensations)
    assert.isEmpty(plan.chunks)
  })
)
