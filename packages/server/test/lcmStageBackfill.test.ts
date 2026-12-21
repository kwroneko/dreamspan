import {recordResearch} from "./support/stageFixture.ts"
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION } from "@dreamspan/shared/docs/workflow.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { LcmEstimateChanged } from "@dreamspan/shared/lcm.ts"
import type { LlmRequestId } from "@dreamspan/shared/usage.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"

const setup = (server: Parameters<typeof lcmHarness>[0]) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 8, settings: { withPreset: "raw", when: "next-reply" } })
    const { userId, chat, rows } = h
    const at = { chatId: chat.id, leafSlotId: rows.at(-1)!.slotId, forkId: chat.currentForkId! }
    const position = { userId, ...at }
    const approved = { jobs: 1, tokens: 100, cost: 1, currency: "USD" }
    // A pre-existing ordinary backfill remains independent even after Writer becomes persistent.
    yield* h.writer.EnableLcm({ ...position, choice: "scratch", approved })
    const wf = yield* h.api.CreateWorkflow({
      label: "Backfill histories",
      doc: {
        schema_version: WORKFLOW_SCHEMA_VERSION,
        slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
        stages: ["research", "review", "reply"].map((id) => ({
          id,
          name: id,
          kind: id === "reply" ? ("reply" as const) : ("stage" as const),
          enabled: true,
          after: id === "reply" ? ["research", "review"] : [],
          blocking: true,
          modelSlot: "main",
          presetSlot: "main",
          builtinTools: [],
          toolSlots: [],
          instructions: "",
          handoffs: [],
          continuity: "persistent" as const
        }))
      }
    })
    yield* h.api.ChangeCast({
      chatId: chat.id,
      slotId: at.leafSlotId,
      forkId: at.forkId,
      change: { _tag: "Workflow", ref: wf.id }
    })
    const token = (stage: string) => stageToken(wf.id, stage)
    const status = (stageId: string) =>
      h.reader.GetBackfill({ userId, chatId: chat.id, forkId: at.forkId, stageId })
    const enable = (stageId: string) => h.writer.EnableLcm({ ...position, stageId, choice: "scratch", approved })
    return { h, at, position, status, token, approved, enable,ref:wf.id }
  })

lcmTest("offers count only the selected history's cues and approval cannot move between stages", (server) =>
  Effect.gen(function* () {
    const { h, at, status, token,ref } = yield* setup(server)
    yield* recordResearch(h.dataDir,at.chatId,ref,h.rows)
    assert.isNull(yield* h.api.GetLcmBackfill(at))
    yield* fixtureSql(
      h.dataDir,
      h.rows.map((r) => ({
        sql: "INSERT INTO turn_reminders(id,chat_id,slot_id,version_id,stage_id,kind,content,created_at) VALUES (?,?,?,?,'research','turn_cue',?,1)",
        params: [uuidv7(), at.chatId, r.slotId, r.version.id, "Private research result. ".repeat(150)]
      }))
    )
    const research = { ...at, stageId: "research" }
    const offer = yield* h.api.GetLcmEnableOffer(research)
    assert.strictEqual(offer.fromScratch.stageToken, token("research"))
    assert.isAbove(offer.fromScratch.l1Jobs, 0)
    assert.isNull(offer.imported)
    const writer = yield* h.api.GetLcmEnableOffer(at)
    assert.strictEqual(writer.fromScratch.stageToken, token(""))
    assert.strictEqual(writer.fromScratch.l1Jobs, 0)
    const wrong = yield* Effect.flip(h.api.EnableLcm({ ...at, choice: "scratch", approved: offer.fromScratch }))
    assert.instanceOf(wrong, LcmEstimateChanged)
    assert.isNull(yield* status(""))
    const started = yield* h.api.EnableLcm({ ...research, choice: "scratch", approved: offer.fromScratch })
    assert.strictEqual(started?.state, "waiting")
    assert.isNull(yield* status("review"))
    assert.isNull(yield* status(""))
  }).pipe(Effect.scoped)
)

lcmTest("pausing, driving, resetting and finishing affect only one workflow history", (server) =>
  Effect.gen(function* () {
    const { h, position, status, token, approved, enable } = yield* setup(server)
    const { userId, chatId, forkId } = position
    const key = { userId, chatId, forkId }
    for (const stageId of ["", "research", "review"]) {
      yield* enable(stageId)
      yield* h.writer.EnqueueSummaries({
        ...position,
        audience: JSON.stringify([token(stageId)]),
        requestClass: "background",
        chunks: [
          {
            target: 100,
            inputs: h.rows.slice(0, 2).map((r) => ({ slotId: r.slotId, versionId: r.version.id, amendCount: 0 }))
          }
        ]
      })
    }
    yield* h.writer.SetBackfill({ ...key, action: "drive", stageId: "research" })
    yield* h.writer.SetBackfill({ ...key, action: "pause", stageId: "research" })
    assert.isNull(yield* h.writer.ClaimSummaryJob({ userId }))
    yield* h.writer.SetBackfill({ ...key, action: "drive" })
    const claimed = yield* h.writer.ClaimSummaryJob({ userId })
    assert.strictEqual(claimed?.audience, JSON.stringify([token("")]))
    assert.isNull(yield* h.writer.ClaimSummaryJob({ userId }))
    assert.strictEqual((yield* status("research"))?.state, "paused")
    assert.strictEqual((yield* status("review"))?.state, "waiting")
    yield* h.writer.ResetSummaries({ ...position, stageId: "research", approved: { ...approved, tokens: 200 } })
    assert.strictEqual((yield* status("research"))?.capTokens, 300)
    assert.isTrue((yield* status("research"))?.drive)
    const restart = yield* h.writer.ResetSummaryJobs()
    assert.deepEqual(restart.filter(r=>r.chatId===chatId && r.stageToken).map(r=>r.stageToken).sort(),[token("research"),token("")].sort())
    yield* h.writer.SetBackfill({ ...key, backfillToken: token("research"), action: "finish" })
    assert.strictEqual((yield* status("research"))?.state, "done")
    assert.strictEqual((yield* status(""))?.state, "running")
    assert.strictEqual((yield* status("review"))?.state, "waiting")
    const [ordinary] = yield* fixtureSql(h.dataDir, [
      {
        sql: "SELECT status FROM jobs WHERE kind='lcm-backfill' AND json_extract(payload_json,'$.chatId')=? AND json_extract(payload_json,'$.stageToken') IS NULL",
        params: [chatId]
      }
    ])
    assert.deepStrictEqual(ordinary!.map((r) => r.status), ["processing"])
  }).pipe(Effect.scoped)
)

lcmTest("a stage's character views and judge share its cap through retries and Continue", (server) =>
  Effect.gen(function* () {
    const { h, at, status, token, approved, enable } = yield* setup(server)
    const { userId } = h
    const { chatId, forkId, leafSlotId } = at
    yield* enable("research")
    yield* enable("")
    const attempt = (stageId: string) =>
      Effect.gen(function* () {
        const jobId = uuidv7()
        const rolloutId = uuidv7()
        // The job no longer points at this earlier attempt. Attribution still follows the attempt.
        yield* fixtureSql(h.dataDir, [
          {
            sql: `INSERT INTO summarization_jobs(id,chat_id,fork_id,level,first_slot_id,last_slot_id,status,
              target_token_count,audience_json,created_at,updated_at) VALUES(?,?,?,1,?,?,'pending',100,?,1,1)`,
            params: [jobId, chatId, forkId, leafSlotId, leafSlotId, JSON.stringify(["character", token(stageId)].sort())]
          },
          {
            sql: `INSERT INTO rollouts(id,chat_id,fork_id,kind,status,role,request_class,created_at,updated_at)
              VALUES(?,?,?,'summarize','running','summarizer','background',1,1)`,
            params: [rolloutId, chatId, forkId]
          },
          {
            sql: "INSERT INTO summary_attempts(job_id,epoch,rollout_id) VALUES(?,1,?)",
            params: [jobId, rolloutId]
          }
        ])
        return rolloutId
      })
    const research = yield* attempt("research")
    const writer = yield* attempt("")
    const open = (rolloutId: string, purpose: "summarize" | "decision", tokens: number) =>
      h.writer.OpenLlmRequest({
        userId,
        request: {
          id: uuidv7() as LlmRequestId,
          connectionId: h.connection.id,
          modelId: h.primary.model,
          chatId,
          rolloutId,
          versionId: null,
          purpose,
          api: "openai-completions",
          provider: "openai",
          modelKey: "primary-model",
          startedAt: Date.now(),
          reservation: { tokens, cost: tokens / 100, currency: "USD" }
        }
      })
    assert.isTrue(yield* open(research, "summarize", 80))
    assert.isTrue(yield* open(research, "decision", 50))
    assert.isFalse(yield* open(research, "decision", 30))
    assert.isTrue(yield* open(writer, "summarize", 60))
    yield* h.writer.InterruptRunningLlmRequests()
    assert.strictEqual((yield* status("research"))?.state, "capped")
    assert.strictEqual((yield* status("research"))?.spentTokens, 130)
    assert.strictEqual((yield* status(""))?.spentTokens, 60)
    yield* h.writer.SetBackfill({ userId, chatId, forkId, stageId: "research", action: "continue", approved })
    const continued = yield* status("research")
    assert.strictEqual(continued?.state, "running")
    assert.strictEqual(continued?.capTokens, 280)
    assert.closeTo(continued!.capCost!, 2.8, 1e-10)
    assert.strictEqual((yield* status(""))?.capTokens, 150)
  }).pipe(Effect.scoped)
)
