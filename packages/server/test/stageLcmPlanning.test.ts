import { recordResearch } from "./support/stageFixture.ts"
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION } from "@dreamspan/shared/docs/workflow.ts"
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { newChatNote } from "@dreamspan/shared/editing.ts"
import type { ContextSnapshot } from "../src/assembler/types.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"
import { completeFixture, fixtureSql } from "./support/lcmFixtures.ts"

const setup = (server: Parameters<typeof lcmHarness>[0], withNotes = false) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 14, settings: { withPreset: "raw", fanout: 3, withNotes } })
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
    return { h, position, audience, rows, chat, userId, ref: wf.id }
  })
lcmTest("a stage plans separately and its summary sees its own cues even when the job predates the binding", (server) =>
  Effect.gen(function* () {
    const { h, position, audience, rows, chat, userId, ref } = yield* setup(server)
    const source = rows[1]!
    yield* recordResearch(h.dataDir, chat.id, ref, [source])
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

lcmTest("revoking a cue's note screens replay, a stage summary and its descendants", (server) =>
  Effect.gen(function* () {
    const { h, position, audience, rows, chat, userId, ref } = yield* setup(server, true)
    const { entityId: note } = yield* h.writer.CreateEntity({
      userId,
      kind: "note",
      label: "Ledger",
      subtitle: "",
      schemaVersion: 1,
      origin: "user",
      sourcePath: null,
      doc: { ...newChatNote(chat.id, "Ledger"), content: "THE LEDGER" } as never
    })
    // The note is off. Only a historical cue can supply its text or its dependency.
    const turn = rows[1]!
    yield* recordResearch(h.dataDir, chat.id, ref, [turn])
    const [runs] = yield* fixtureSql(h.dataDir, [
      { sql: "SELECT workflow_key FROM stage_rollouts WHERE version_id=?", params: [turn.version.id] }
    ])
    yield* h.writer.RecordTurnReminders({
      userId,
      chatId: chat.id,
      slotId: turn.slotId,
      versionId: turn.version.id,
      stageId: "research",
      reminders: [
        {
          kind: "turn_cue",
          dedupeKey: "turn_cue:next",
          content: "Recall THE LEDGER",
          metaJson: JSON.stringify({ noteInputs: [note] })
        },
        { kind: "turn_cue", dedupeKey: "turn_cue:legacy", content: "UNTRACKED" },
        { kind: "turn_cue", dedupeKey: "stage_cue:research", content: "PUBLIC CUE" }
      ]
    })
    const replay = () =>
      h.reader
        .AssembleContext({
          ...position,
          slotId: position.leafSlotId,
          versionId: rows.at(-1)!.version.id,
          includeVersionState: true,
          workflowKey: String(runs![0]!.workflow_key),
          noteAgent: `${ref}/research`,
          now: 1,
          timeZone: "UTC",
          frozen: null,
          agent: {
            workflowRef: ref,
            stageId: "research",
            stageKind: "stage",
            stageContinuity: "persistent",
            instructions: "",
            speakerCardOnly: false
          }
        })
        .pipe(Effect.map(({ snapshot }) => JSON.parse(snapshot) as ContextSnapshot))
    const inputs = rows.map((r) => ({ slotId: r.slotId, versionId: r.version.id, amendCount: 0 }))
    const enqueue = (start: number) =>
      h.writer.EnqueueSummaries({
        ...position,
        audience,
        requestClass: "interactive",
        chunks: [{ target: 100, inputs: inputs.slice(start, start + 2) }]
      })
    const layer = () => h.reader.GetLcmState({ ...position, stageId: "research" }).pipe(Effect.map((s) => s.layer))
    const before = yield* replay()
    assert.include(JSON.stringify(before.request), "Recall THE LEDGER")
    assert.notInclude(JSON.stringify(before), "UNTRACKED")
    assert.deepEqual(before.noteInputs, [note])
    for (const start of [0, 2]) {
      yield* enqueue(start)
      yield* h.runNext
      if (start === 0) assert.include(JSON.stringify(h.mock.requests().at(-1)!.body), "Recall THE LEDGER")
    }
    const children = (yield* layer()).map((s) => s.id)
    assert.lengthOf(children, 2)
    yield* h.writer.EnqueueCondensations({
      ...position,
      audience,
      requestClass: "interactive",
      jobs: [{ level: 2, children, target: 100, eager: false }]
    })
    yield* h.runNext
    assert.strictEqual((yield* layer())[0]!.level, 2)
    yield* h.writer.SetNoteAudience({ ...position, slotId: position.leafSlotId, note, agents: ["main"] })
    assert.isEmpty(yield* layer())
    const after = yield* replay()
    assert.notInclude(JSON.stringify(after), "Recall THE LEDGER")
    assert.include(JSON.stringify(after.request), "PUBLIC CUE")
    yield* enqueue(0)
    const job = (yield* h.writer.ClaimSummaryJob({ userId }))!
    const rebuilt = yield* h.reader.AssembleSummary({ userId, jobId: job.id, attempt: job.epoch })
    assert.notInclude(rebuilt.snapshot, "Recall THE LEDGER")
    assert.include(rebuilt.snapshot, "PUBLIC CUE")
    assert.deepEqual((JSON.parse(rebuilt.snapshot) as ContextSnapshot).summaryJob!.noteInputs, [])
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
    const parent = () => h.reader.GetSummary({ userId, stageId: "research", summaryId: parents![0]!.id as typeof a.id })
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

lcmTest("a forced rerun under a selected parent uses its inherited grandchildren at the pinned revisions", (server) =>
  Effect.gen(function* () {
    const { h, position, audience, rows, chat, userId } = yield* setup(server)
    const inputs = rows.map((r) => ({ slotId: r.slotId, versionId: r.version.id, amendCount: 0 }))
    const a = yield* completeFixture(h.dataDir, h.writer, userId, chat.id, inputs.slice(0, 2))
    const b = yield* completeFixture(h.dataDir, h.writer, userId, chat.id, inputs.slice(2, 4))
    const c = yield* completeFixture(h.dataDir, h.writer, userId, chat.id, inputs.slice(4, 6))
    const condense = (level: number, children: (typeof a.id)[]) =>
      Effect.gen(function* () {
        yield* h.writer.EnqueueCondensations({
          ...position,
          audience,
          requestClass: "interactive",
          jobs: [{ level, children, target: 100, eager: false }]
        })
        yield* h.runNext
        const state = yield* h.reader.GetLcmState({ ...position, stageId: "research" })
        assert.strictEqual(state.layer[0]?.level, level)
        return state.layer[0]!.id
      })
    const lower = yield* condense(2, [a.id, b.id])
    yield* condense(3, [lower, c.id])
    const plan = yield* h.reader.PlanSummaries({ ...position, reason: "reply", audience })
    assert.deepStrictEqual(JSON.parse(plan.maintenancePins!).inherited, [])
    yield* h.writer.SaveLcmMaintenance({ ...position, pins: plan.maintenancePins!, audience })
    yield* h.api.EditSummary({
      summaryId: a.id,
      forkId: position.forkId,
      expectedRowVersion: a.rowVersion,
      content: "A newer story revision.",
      commitDraft: null
    })
    const request = yield* h.writer.AskSummaryNow({
      ...position,
      stageId: "research",
      target: { _tag: "Summary", summaryId: lower }
    })
    assert.strictEqual(yield* h.summarizer.startRequest(position, request!), "started")
    const job = yield* h.writer.ClaimSummaryJob({ userId })
    assert.strictEqual(job?.level, 2)
    const assemble = () => h.reader.AssembleSummary({ userId, jobId: job!.id, attempt: job!.epoch })
    const snapshot = JSON.parse((yield* assemble()).snapshot)
    assert.deepStrictEqual(
      snapshot.summaryJob.children,
      [a, b].map((s) => ({ summaryId: s.id, revisionId: s.revisionId }))
    )
    yield* h.writer.RecordTurnReminders({
      userId,
      chatId: chat.id,
      slotId: rows[0]!.slotId,
      versionId: rows[0]!.version.id,
      stageId: "research",
      reminders: [{ kind: "stage_handoff", content: "New work since enqueue." }]
    })
    assert.strictEqual((yield* Effect.flip(assemble()))._tag, "AssemblyFailed")
  })
)

lcmTest(
  "an interactive wait pins newly available coverage even when it removes the need for any job",
  (server) =>
    Effect.gen(function* () {
      const { h, position, audience, rows, chat, userId, ref: workflowKey } = yield* setup(server)
      const first = yield* h.reader.PlanSummaries({ ...position, reason: "reply", audience })
      yield* h.writer.SaveLcmMaintenance({ ...position, audience, pins: first.maintenancePins! })
      for (let n = 0; n < 24; n++) yield* h.append("The moon shone. ".repeat(85))
      const at = { ...position, leafSlotId: rows.at(-1)!.slotId }
      const shared = yield* completeFixture(
        h.dataDir,
        h.writer,
        userId,
        chat.id,
        rows.slice(0, -2).map((r) => ({ slotId: r.slotId, versionId: r.version.id, amendCount: 0 }))
      )
      const before = yield* h.reader.PlanSummaries({ ...at, audience })
      assert.isTrue(before.over)
      assert.isNotEmpty(before.chunks)
      yield* h.summarizer.beforeReply({ ...at, stage: { workflowKey, stageId: "research" } })
      const state = yield* h.reader.GetLcmState({ ...at, stageId: "research" })
      assert.deepStrictEqual(
        state.layer.map((s) => [s.id, s.revisionId]),
        [[shared.id, shared.revisionId]]
      )
      const [paid] = yield* fixtureSql(h.dataDir, [
        { sql: "SELECT id FROM summarization_jobs WHERE chat_id=? AND audience_json=?", params: [chat.id, audience] }
      ])
      assert.isEmpty(paid!)
      const after = yield* h.reader.PlanSummaries({ ...at, audience, reason: "completion" })
      assert.isFalse(after.over)
      assert.isEmpty(after.chunks)
    }),
  { pool: true }
)
