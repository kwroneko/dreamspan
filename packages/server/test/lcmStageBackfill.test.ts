import { recordResearch } from "./support/stageFixture.ts"
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { LcmEstimateChanged } from "@dreamspan/shared/lcm.ts"
import type { LlmRequestId } from "@dreamspan/shared/usage.ts"
import { environment } from "./support/backfillReview.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"

const workflow = (perTurn?: string): WorkflowDoc => ({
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
    continuity: id === perTurn ? ("per_turn" as const) : ("persistent" as const)
  }))
})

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
      doc: workflow()
    })
    yield* h.api.ChangeCast({
      chatId: chat.id,
      slotId: at.leafSlotId,
      forkId: at.forkId,
      change: { _tag: "Workflow", ref: wf.id }
    })
    const token = (stage: string) => stageToken(wf.id, stage)
    const status = (stageId: string) => h.reader.GetBackfill({ userId, chatId: chat.id, forkId: at.forkId, stageId })
    const enable = (stageId: string) => h.writer.EnableLcm({ ...position, stageId, choice: "scratch", approved })
    const open = (
      rolloutId: string,
      purpose: "summarize" | "decision" | "generation",
      tokens: number,
      stageId?: string,
      id = uuidv7() as LlmRequestId
    ) =>
      h.writer.OpenLlmRequest({
        userId,
        request: {
          id,
          connectionId: h.connection.id,
          modelId: h.primary.model,
          chatId: chat.id,
          rolloutId,
          versionId: null,
          purpose,
          ...(stageId === undefined ? {} : { summaryStageToken: token(stageId) }),
          api: "openai-completions",
          provider: "openai",
          modelKey: "primary-model",
          startedAt: Date.now(),
          reservation: { tokens, cost: tokens / 100, currency: "USD" }
        }
      })
    return { h, at, position, status, token, approved, enable, open, ref: wf.id }
  })

const addCues = (h: Effect.Success<ReturnType<typeof lcmHarness>>, stageId: string, repeats: number) =>
  fixtureSql(
    h.dataDir,
    h.rows.map((r) => ({
      sql: "INSERT INTO turn_reminders(id,chat_id,slot_id,version_id,stage_id,kind,content,created_at) VALUES (?,?,?,?,?,'turn_cue',?,1)",
      params: [uuidv7(), h.chat.id, r.slotId, r.version.id, stageId, "Private research result. ".repeat(repeats)]
    }))
  )

lcmTest("offers count only the selected history's cues and approval cannot move between stages", (server) =>
  Effect.gen(function* () {
    const { h, at, status, token, ref } = yield* setup(server)
    yield* recordResearch(h.dataDir, at.chatId, ref, h.rows)
    assert.isNull(yield* h.api.GetLcmBackfill(at))
    yield* addCues(h, "research", 150)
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
    const activity = yield* h.reader.GetLcmState(position)
    assert.deepEqual(activity.agentWork?.map((i) => i.stageId).sort(), ["research", "review"])
    assert.isTrue(activity.agentWork!.every((i) => i.active && !i.failed))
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
    assert.deepEqual(
      restart
        .filter((r) => r.chatId === chatId && r.stageToken)
        .map((r) => r.stageToken)
        .sort(),
      [token("research"), token("")].sort()
    )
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
    assert.deepStrictEqual(
      ordinary!.map((r) => r.status),
      ["processing"]
    )
  }).pipe(Effect.scoped)
)

lcmTest("a stage's character views and judge share its cap through retries and Continue", (server) =>
  Effect.gen(function* () {
    const { h, at, status, token, approved, enable, open } = yield* setup(server)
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
            params: [
              jobId,
              chatId,
              forkId,
              leafSlotId,
              leafSlotId,
              JSON.stringify(["character", token(stageId)].sort())
            ]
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

lcmTest("in-run summaries and their judges spend only their stage's allowance on a shared reply rollout", (server) =>
  Effect.gen(function* () {
    const { h, position, status, approved, enable, open } = yield* setup(server)
    const { userId, chatId, forkId } = position
    const rollout = uuidv7()
    yield* fixtureSql(h.dataDir, [
      {
        sql: `INSERT INTO rollouts(id,chat_id,fork_id,kind,status,role,request_class,created_at,updated_at)
          VALUES(?,?,?,'generation','running','reply','interactive',1,1)`,
        params: [rollout, chatId, forkId]
      }
    ])
    yield* enable("research")
    yield* enable("")
    const research = { userId, chatId, forkId, stageId: "research" }
    yield* h.writer.SetBackfill({ ...research, action: "pause" })
    assert.isFalse(yield* open(rollout, "summarize", 10, "research"))
    assert.isFalse(yield* open(rollout, "decision", 10, "research"))
    // Exhaust the ordinary story's allowance. Neither the Writer nor Research shares it.
    assert.isTrue(yield* open(rollout, "summarize", 90))
    assert.isFalse(yield* open(rollout, "summarize", 70))
    assert.isTrue(yield* open(rollout, "summarize", 90, ""))
    assert.isTrue(yield* open(rollout, "generation", 200))
    assert.isTrue(yield* open(rollout, "decision", 200))
    yield* h.writer.SetBackfill({ ...research, action: "continue", approved })
    const id = uuidv7() as LlmRequestId
    assert.isTrue(yield* open(rollout, "summarize", 95, "research", id))
    assert.isTrue(yield* open(rollout, "decision", 50, "research"))
    // The summary settles below its reservation. The interrupted judge retains its full charge.
    yield* h.writer.CloseLlmRequest({
      userId,
      request: {
        id,
        status: "complete",
        endedAt: Date.now(),
        firstTokenAt: null,
        responseModel: null,
        upstream: null,
        counts: { inputUncached: 60, cacheRead: 10, cacheWrite: 0, cacheWriteLong: 0, output: 10, reasoning: null },
        usageSource: "reported",
        rawUsage: null,
        reportedCost: 0.8,
        cost: { amount: 0.8, currency: "USD", formula: "reported" },
        error: null
      }
    })
    yield* h.writer.InterruptRunningLlmRequests()
    assert.strictEqual((yield* status("research"))?.spentTokens, 130)
    assert.closeTo((yield* status("research"))!.spentCost!, 1.3, 1e-10)
    assert.strictEqual((yield* status(""))?.spentTokens, 90)
    assert.isFalse(yield* open(rollout, "summarize", 30, "research"))
    assert.strictEqual((yield* status("research"))?.state, "capped")
    assert.isFalse(yield* open(rollout, "summarize", 1, "research"))
    assert.isTrue(yield* open(rollout, "summarize", 10, ""))
    assert.isTrue(yield* open(rollout, "summarize", 10, "review"))
  }).pipe(Effect.scoped)
)

lcmTest("Follow the Writer previews and approves the inherited model and sizes before removing overrides", (server) =>
  Effect.gen(function* () {
    const { h, at, status, ref } = yield* setup(server)
    yield* recordResearch(h.dataDir, at.chatId, ref, h.rows)
    const stageId = "research"
    const agent = { ...at, stageId }
    yield* addCues(h, stageId, 150)
    yield* h.api.ChangeLcmSettings({
      chatId: at.chatId,
      stageId,
      change: { enabled: false, summarizer: h.fallback, leafTarget: 300 }
    })
    const preview = (agentEnable: "on" | "follow" | "followAll") =>
      Effect.map(h.api.GetLcmEnableOffer({ ...agent, agentEnable }), (offer) => offer.fromScratch)
    const on = yield* preview("on")
    const follow = yield* preview("follow")
    const all = yield* preview("followAll")
    assert.strictEqual(on.model?.model, h.fallback.model)
    assert.strictEqual(follow.model?.model, h.fallback.model)
    assert.strictEqual(all.model?.model, h.primary.model)
    assert.isAbove(all.l1Jobs, 0)
    assert.isAbove(follow.output, all.output)
    const enable = { ...agent, choice: "scratch", agentEnable: "followAll" } as const
    // Even the larger estimate is specific to its settings choice.
    const wrong = yield* Effect.flip(h.api.EnableLcm({ ...enable, approved: follow }))
    assert.instanceOf(wrong, LcmEstimateChanged)
    assert.isNull(yield* status(stageId))
    assert.isFalse((yield* h.api.GetLcmSettings(agent)).resolved.enabled)
    yield* h.api.EnableLcm({ ...enable, approved: all })
    const view = yield* h.api.GetLcmSettings(agent)
    assert.deepStrictEqual(view.stage!.customized, [])
    assert.strictEqual(view.stage!.summaryModel?.model, all.model?.model)
    assert.strictEqual((yield* status(stageId))?.state, "waiting")
  }).pipe(Effect.scoped)
)

lcmTest("Main revalidates each follower's price and atomically arms independent allowances", (server) =>
  Effect.gen(function* () {
    const { h, at, position, status, token, approved, ref } = yield* setup(server)
    for (const stage of ["research", "review"]) yield* recordResearch(h.dataDir, at.chatId, ref, h.rows, stage)
    const { chatId } = at
    yield* h.api.ChangeLcmSettings({ chatId, change: { enabled: false } })
    yield* h.api.ChangeLcmSettings({ chatId, stageId: "research", change: { summarizer: h.fallback } })
    yield* h.api.ChangeLcmSettings({ chatId, stageId: "review", change: { enabled: false } })
    yield* addCues(h, "research", 150)
    yield* addCues(h, "review", 220)
    const price = (input: number) =>
      fixtureSql(h.dataDir, [
        {
          sql: "UPDATE models SET upstream_json=? WHERE id=?",
          params: [JSON.stringify({ price: { input, output: 4, cacheRead: 0.1, cacheWrite: 0 } }), h.fallback.model]
        }
      ])
    yield* price(1)
    const preview = Effect.map(h.api.GetLcmEnableOffer(at), (offer) => offer.fromScratch)
    const single = yield* preview
    assert.deepStrictEqual(
      single.followers?.map((e) => e.stageToken),
      [token("research")]
    )
    assert.isUndefined((yield* h.api.GetLcmEnableOffer({ ...at, reset: true })).fromScratch.followers)
    yield* h.api.ChangeLcmSettings({ chatId, stageId: "review", change: { enabled: null } })
    const enable = { ...at, choice: "scratch" } as const
    const changed = yield* Effect.flip(h.api.EnableLcm({ ...enable, approved: single }))
    assert.instanceOf(changed, LcmEstimateChanged)
    const both = yield* preview
    assert.strictEqual(both.l1Jobs, 0)
    assert.deepStrictEqual(
      both.followers?.map((e) => e.name),
      ["research", "review"]
    )
    assert.isAbove(both.followers![0]!.cost!.amount, 0)
    yield* price(1000)
    const stale = yield* Effect.flip(h.api.EnableLcm({ ...enable, approved: both }))
    assert.instanceOf(stale, LcmEstimateChanged)
    // The writer also refuses an incomplete set if the workflow changed after revalidation.
    yield* Effect.flip(h.writer.EnableLcm({ ...position, choice: "scratch", approved }))
    assert.isFalse((yield* h.api.GetLcmSettings(at)).resolved.enabled)
    for (const stageId of ["", "research", "review"]) assert.isNull(yield* status(stageId))
    const current = yield* preview
    yield* h.api.EnableLcm({ ...enable, approved: current })
    assert.isNull(yield* status(""))
    for (const history of current.followers!) {
      const row = yield* status(history.name)
      assert.strictEqual(row?.state, "waiting")
      const billed = history.uncachedInput + history.cachedInput + history.cacheWrite + history.output
      assert.isAbove(billed, 0)
      assert.strictEqual(row?.capTokens, Math.ceil(1.5 * billed))
      assert.strictEqual(row?.capCost, history.cost ? history.cost.amount * 1.5 : null)
    }
    yield* h.writer.SetBackfill({ ...position, stageId: "research", action: "pause" })
    assert.strictEqual((yield* status("research"))?.state, "paused")
    assert.strictEqual((yield* status("review"))?.state, "waiting")
    assert.lengthOf(h.mock.requests(), 0)
  }).pipe(Effect.scoped)
)

lcmTest("Main previews one shared pass for per-turn stages beside a persistent Writer", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 8, settings: { enabled: false } })
    const at = { chatId: h.chat.id, leafSlotId: h.rows.at(-1)!.slotId }
    const wf = yield* h.api.CreateWorkflow({ label: "Mixed", doc: workflow("review") })
    yield* h.api.ChangeCast({
      chatId: at.chatId,
      slotId: at.leafSlotId,
      change: { _tag: "Workflow", ref: wf.id }
    })
    yield* h.api.ChangeLcmSettings({ chatId: at.chatId, stageId: "research", change: { enabled: true } })
    const { fromScratch } = yield* h.api.GetLcmEnableOffer(at)
    assert.strictEqual(fromScratch.stageToken, stageToken(wf.id, ""))
    assert.deepStrictEqual(
      fromScratch.followers?.map((e) => e.name),
      ["Shared story"]
    )
    assert.isUndefined(fromScratch.followers![0]!.stageToken)
  }).pipe(Effect.scoped)
)

lcmTest("followers reuse the eligible imported prefix and need no allowance when the tail fits", (server) =>
  Effect.gen(function* () {
    const h = yield* environment(server, ["Bob - inherited"], undefined, { hidden: 60, visible: 3 })
    const { chatId, leaf } = yield* h.prepare("Bob - inherited")
    const at = { chatId, leafSlotId: leaf }
    const wf = yield* h.api.CreateWorkflow({ label: "Sharing", doc: workflow("reply") })
    yield* h.api.ChangeCast({ chatId, slotId: leaf, change: { _tag: "Workflow", ref: wf.id } })
    const offer = yield* h.api.GetLcmEnableOffer(at)
    assert.lengthOf(offer.fromScratch.followers!, 2)
    for (const history of offer.fromScratch.followers!) assert.isAbove(history.l1Jobs, 0)
    assert.deepStrictEqual(
      offer.adopted!.followers?.map((e) => e.l1Jobs),
      [0, 0]
    )
    yield* h.api.EnableLcm({ ...at, choice: "adopt", approved: offer.adopted! })
    const shared = (yield* h.api.GetLcmState(at)).layer[0]!
    for (const stageId of ["research", "review"]) {
      assert.isNull(yield* h.api.GetLcmBackfill({ ...at, stageId }))
      const inherited = (yield* h.api.GetLcmState({ ...at, stageId })).layer[0]!
      assert.strictEqual(inherited.id, shared.id)
    }
    assert.lengthOf(h.mock.requests(), 0)
  }).pipe(Effect.scoped)
)
