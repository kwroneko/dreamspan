// Summary jobs of persistent workflow stages (spec/PERSISTENT-AGENTS.md §3, §4): whose history each
// pass plans, what a stage waits for before it starts, and whose native compactions it reads and writes.
import { assert, describe, it } from "@effect/vitest"
import { Context, Effect, Layer, type Scope } from "effect"
import type { ChatId, EntityId, SlotId } from "@dreamspan/shared/chat.ts"
import { builtinModelSlot, builtinPresetSlot, slotScopeKey } from "@dreamspan/shared/builtins/slots.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { formatModelSlotPick } from "@dreamspan/shared/workflowResolution.ts"
import { type Assembly, AssemblySources, nativeStageId } from "../src/assembler/pipeline.ts"
import { lcmStage } from "../src/assembler/lcm.ts"
import { AppConfig } from "../src/config.ts"
import { ChatHub } from "../src/chat/ChatHub.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { audienceKey } from "../src/db/lcmAudience.ts"
import type { SummaryJob, SummaryPlan } from "../src/db/lcmJobs.ts"
import { AssemblyFailed } from "../src/assembler/types.ts"
import { SummaryChecks } from "../src/lcm/OutputChecks.ts"
import {
  audienceAgent,
  isWriterToken,
  nativeStageOf,
  replySpeaker,
  stageAgentToken,
  stageAudience,
  type StageAgent
} from "../src/lcm/stageAgents.ts"
import { makeSummarizer, Summarizer } from "../src/lcm/Summarizer.ts"
import { Providers } from "../src/providers/Providers.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { enforcingAnthropic } from "./support/enforcingAnthropic.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { fixtureSql, summaryJob } from "./support/lcmFixtures.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"
import { foldState, type FoldableEvent } from "@dreamspan/shared/state.ts"
import { OPEN_LIBRARY } from "./support/libraryGrants.ts"
import { startMockProvider } from "./support/mockProvider.ts"

const scout: StageAgent = { workflowKey: "wf", stageId: "scout" }
const sketch: StageAgent = { workflowKey: "wf", stageId: "sketch" }
const pen: StageAgent = { workflowKey: "wf", stageId: "" }
const viewOf = (agent: StageAgent, ...characters: ReadonlyArray<string>) =>
  audienceKey([...characters, stageAgentToken(agent)])

describe("a stage's audience", () => {
  it("is told apart from the story's and a character's", () => {
    assert.strictEqual(stageAgentToken(scout), '@agent:["wf","scout"]')
    assert.isUndefined(audienceAgent(null))
    assert.isUndefined(audienceAgent(audienceKey(["mira"])))
    assert.strictEqual(audienceAgent(viewOf(scout, "mira")), stageAgentToken(scout))
    assert.isTrue(isWriterToken(stageAgentToken(pen)))
    assert.isFalse(isWriterToken(stageAgentToken(scout)))
  })

  it("has native compactions of its own, and none in a character's view", () => {
    assert.strictEqual(nativeStageOf(null), "")
    assert.strictEqual(nativeStageOf(viewOf(scout)), stageAgentToken(scout))
    // The persistent Writer's are not the story's.
    assert.strictEqual(nativeStageOf(viewOf(pen)), stageAgentToken(pen))
    assert.isNull(nativeStageOf(audienceKey(["mira"])))
    assert.isNull(nativeStageOf(viewOf(scout, "mira")))
  })

  it("is the speaker's view of the stage where there is one", () => {
    const views = [audienceKey(["mira"]), viewOf(scout, "mira"), viewOf(scout), viewOf(sketch, "wren")]
    assert.strictEqual(stageAudience(views, { ...scout, speaker: "mira" }), viewOf(scout, "mira"))
    assert.strictEqual(stageAudience(views, { ...scout, speaker: "wren" }), viewOf(scout))
    assert.strictEqual(stageAudience(views, scout), viewOf(scout))
    assert.isUndefined(stageAudience(views, { ...sketch, speaker: "mira" }))
    assert.isUndefined(stageAudience(undefined, scout))
  })
})

it("a reply that names nobody is spoken by the first character present", () => {
  const state = (events: ReadonlyArray<object>) => foldState(events as ReadonlyArray<FoldableEvent>)
  const event = (key: string, value: object) => ({ scope: null, data: { key, value } })
  const cast = [
    event("participant.join", { entity: "mira" }),
    event("participant.join", { entity: "wren" }),
    event("played_by_me.set", { entities: ["tobin"] })
  ]
  assert.strictEqual(replySpeaker(state(cast), null), "mira")
  assert.strictEqual(replySpeaker(state(cast), "wren"), "wren")
  assert.strictEqual(
    replySpeaker(state([...cast, event("presence.set", { entity: "mira", present: false })]), null),
    "wren"
  )
  assert.isNull(replySpeaker(state([]), null))
})

type Plan = typeof SummaryPlan.Type
const position = { userId: "u" as UserId, chatId: "c" as ChatId, leafSlotId: "leaf" as SlotId }
const chunk = { inputs: [], target: 100 }
const nothing: Plan = {
  chunks: [],
  refresh: [],
  condensations: [],
  flagged: [],
  enabled: true,
  over: false,
  partialBatch: false,
  windowMax: 1000,
  jobs: [],
  spendAhead: false,
  blocked: null,
  liveJobs: 0,
  backfill: null
}
/** A history with a chunk due, planned after the reply. */
const due: Plan = { ...nothing, chunks: [chunk], spendAhead: true }
const job = (id: string, audience: string | null = null) =>
  ({
    id,
    ...position,
    forkId: null,
    audience,
    status: "pending",
    level: 1,
    epoch: 1,
    attempts: 1
  }) as unknown as SummaryJob

/** The summarizer's scheduler over a synthetic plan per audience (`""`: the story's); nothing is stored. */
const scheduler = (plans: Record<string, Plan | "fails">) =>
  Effect.gen(function* () {
    const planned: Array<string> = []
    const enqueued: Array<{ audience: string; requestClass: string }> = []
    const escalated: Array<string> = []
    const backfills: Array<string> = []
    const reader = {
      PlanSummaries: ({ audience = "" }: { audience?: string }) =>
        Effect.suspend(() => {
          planned.push(audience)
          const plan = plans[audience] ?? { ...nothing, enabled: false }
          return plan === "fails"
            ? Effect.fail(new AssemblyFailed({ reason: "no_model", message: "No model." }))
            : Effect.succeed(plan)
        })
    }
    const writer = {
      ResetSummaryJobs: () => Effect.succeed([] as never),
      ReconcileSummaryJobs: () => Effect.void,
      ClaimSummaryJob: () => Effect.succeed(null),
      SaveLcmMaintenance: () => Effect.void,
      SetBackfill: ({ action }: { action: string }) => Effect.sync(() => void backfills.push(action)),
      EnqueueCondensations: () => Effect.succeed([]),
      EnqueueSummaries: ({ audience = "", requestClass }: { audience?: string; requestClass: string }) =>
        Effect.sync(() => {
          enqueued.push({ audience, requestClass })
          return [job(`job:${audience}`, audience || null)]
        }),
      EscalateSummaryJob: ({ jobId }: { jobId: string }) =>
        Effect.sync(() => {
          escalated.push(jobId)
          // The job is done, and the history fits again.
          plans[jobId.slice("job:".length)] = nothing
        })
    }
    const summarizer = yield* makeSummarizer(true).pipe(
      Effect.provideService(Reader, reader as unknown as Reader["Service"]),
      Effect.provideService(Writer, writer as unknown as Writer["Service"]),
      Effect.provideService(ChatHub, { publish: () => {} } as unknown as ChatHub["Service"]),
      Effect.provideService(Providers, {} as never),
      Effect.provideService(SummaryChecks, { list: () => [] } as never),
      Effect.provideService(AppConfig, testConfig())
    )
    /** Waits out the scheduler's delay; the audiences planned since the last call. */
    const passes = Effect.sleep(900).pipe(Effect.map(() => planned.splice(0)))
    return { summarizer, planned, enqueued, escalated, backfills, passes }
  })

describe("scheduling", () => {
  it.live("summaries off for the story still summarize a stage, on the stage's own timing", () =>
    Effect.gen(function* () {
      const s = yield* scheduler({
        "": { ...nothing, views: [viewOf(scout), viewOf(sketch)] },
        [viewOf(scout)]: due,
        // Summarizes when its next run needs it.
        [viewOf(sketch)]: { ...due, spendAhead: false }
      })
      yield* s.summarizer.planNow(position)
      assert.deepStrictEqual(s.enqueued, [{ audience: viewOf(scout), requestClass: "idle" }])
    }).pipe(Effect.scoped)
  )

  it.live("the story waiting for its next reply doesn't hold a stage back, nor the reverse", () =>
    Effect.gen(function* () {
      const late = yield* scheduler({
        "": { ...due, spendAhead: false, views: [viewOf(scout)] },
        [viewOf(scout)]: due
      })
      yield* late.summarizer.planNow(position)
      assert.deepStrictEqual(
        late.enqueued.map((e) => e.audience),
        [viewOf(scout)]
      )
      const early = yield* scheduler({
        "": { ...due, views: [viewOf(scout)] },
        [viewOf(scout)]: { ...due, spendAhead: false }
      })
      yield* early.summarizer.planNow(position)
      assert.deepStrictEqual(
        early.enqueued.map((e) => e.audience),
        [""]
      )
    }).pipe(Effect.scoped)
  )

  it.live("a held backfill of the story doesn't hold a stage, and a stage's failure stays its own", () =>
    Effect.gen(function* () {
      const s = yield* scheduler({
        "": {
          ...due,
          backfill: { armed: false, held: true, drive: false, settled: false },
          views: [viewOf(sketch), viewOf(scout)]
        },
        [viewOf(sketch)]: "fails",
        [viewOf(scout)]: due
      })
      yield* s.summarizer.planNow(position)
      assert.deepStrictEqual(
        s.enqueued.map((e) => e.audience),
        [viewOf(scout)]
      )
      assert.notInclude(s.backfills, "finish")
    }).pipe(Effect.scoped)
  )

  it.live("after a reply, plans the Writer and the stages started for it, not a dormant one", () =>
    Effect.gen(function* () {
      const views = [viewOf(pen), viewOf(scout), viewOf(sketch)]
      const s = yield* scheduler({
        "": { ...nothing, views },
        [viewOf(pen)]: nothing,
        [viewOf(scout)]: nothing,
        [viewOf(sketch)]: nothing
      })
      yield* s.summarizer.beforeReply(position)
      yield* s.summarizer.beforeReply({ ...position, stage: scout })
      s.planned.splice(0)
      yield* s.summarizer.afterReply(position)
      assert.deepStrictEqual(yield* s.passes, ["", viewOf(pen), viewOf(scout)])
      // The next reply starts no stage: the last one's are forgotten.
      yield* s.summarizer.beforeReply(position)
      s.planned.splice(0)
      yield* s.summarizer.afterReply(position)
      assert.deepStrictEqual(yield* s.passes, ["", viewOf(pen)])
    }).pipe(Effect.scoped)
  )

  it.live("a stage that ends after the reply is planned alone", () =>
    Effect.gen(function* () {
      const s = yield* scheduler({
        "": { ...due, views: [viewOf(pen), viewOf(scout)] },
        [viewOf(pen)]: due,
        [viewOf(scout)]: due
      })
      yield* s.summarizer.afterReply({ ...position, stage: scout })
      assert.deepStrictEqual(yield* s.passes, ["", viewOf(scout)])
      assert.deepStrictEqual(
        s.enqueued.map((e) => e.audience),
        [viewOf(scout)]
      )
    }).pipe(Effect.scoped)
  )
})

describe("waiting before a stage", () => {
  const over: Plan = { ...due, over: true, partialBatch: true }

  it.live("waits for the stage's own history alone, just before it starts", () =>
    Effect.gen(function* () {
      const s = yield* scheduler({
        "": { ...over, views: [viewOf(scout), viewOf(sketch)] },
        [viewOf(scout)]: over,
        [viewOf(sketch)]: over
      })
      // The turn itself waits for nothing: its stages may not read the story's history at all.
      yield* s.summarizer.beforeReply(position)
      assert.deepStrictEqual(s.enqueued, [])
      assert.isTrue(yield* s.summarizer.beforeReply({ ...position, stage: scout }))
      assert.deepStrictEqual(s.enqueued, [{ audience: viewOf(scout), requestClass: "interactive" }])
      assert.deepStrictEqual(s.escalated, [`job:${viewOf(scout)}`])
    }).pipe(Effect.scoped)
  )

  it.live("a per-turn stage beside persistent ones waits for the story's", () =>
    Effect.gen(function* () {
      const s = yield* scheduler({ "": { ...over, views: [viewOf(scout)] }, [viewOf(scout)]: over })
      yield* s.summarizer.beforeReply({ ...position, stage: "story" })
      assert.deepStrictEqual(s.enqueued, [{ audience: "", requestClass: "interactive" }])
    }).pipe(Effect.scoped)
  )

  it.live("without persistent stages the turn waits as before; a stage with summaries off doesn't", () =>
    Effect.gen(function* () {
      const s = yield* scheduler({ "": over })
      assert.isFalse(yield* s.summarizer.beforeReply({ ...position, stage: scout }))
      assert.deepStrictEqual(s.enqueued, [])
      assert.isTrue(yield* s.summarizer.beforeReply(position))
      assert.deepStrictEqual(s.enqueued, [{ audience: "", requestClass: "interactive" }])
    }).pipe(Effect.scoped)
  )
})

const model = { kind: "anthropic", provider: "anthropic", api: "anthropic-messages", key: "claude-opus-5-5" }

describe("a stage's context", () => {
  it("names its own native compactions; a per-turn stage's stay under its bare id", () => {
    const request = (agent?: object) => ({ request: { ...(agent ? { agent } : {}) } }) as unknown as Assembly
    assert.strictEqual(nativeStageId(request()), "")
    assert.strictEqual(nativeStageId(request({ stageKind: "reply", stageId: "reply" })), "")
    assert.strictEqual(nativeStageId(request({ stageKind: "stage", stageId: "scout" })), "scout")
    const agentScope = stageAgentToken(scout)
    assert.strictEqual(nativeStageId({ ...request({ stageKind: "stage", stageId: "scout" }), agentScope }), agentScope)
    assert.strictEqual(nativeStageId({ ...request(), agentScope: stageAgentToken(pen) }), stageAgentToken(pen))
  })

  const read = (input: { agentScope?: string; viewer?: string }) =>
    Effect.gen(function* () {
      const layers: Array<ReadonlyArray<string> | undefined> = []
      const natives: Array<string> = []
      yield* lcmStage
        .run({
          request: {},
          state: { lcm: { enabled: true } },
          target: { chatId: "c", slotId: null, versionId: null, leafSlotId: "leaf" },
          model,
          knowledge: { view: "shared", viewer: input.viewer ?? null },
          ...(input.agentScope ? { agentScope: input.agentScope } : {}),
          pieces: [],
          issues: []
        } as unknown as Assembly)
        .pipe(
          Effect.provideService(AssemblySources, {
            summaryLayer: (_leaf: string, identities?: ReadonlyArray<string>) => {
              layers.push(identities)
              return Effect.succeed({ summaries: [], cursorDepth: 0 })
            },
            providerCompactions: (_leaf: string, stageId: string) => {
              natives.push(stageId)
              return Effect.succeed({ compactions: [], slotDepths: new Map() })
            }
          } as never)
        )
      return { layers, natives }
    })

  it.effect("reads the stage's summaries and compactions, and no compaction in a character's view", () =>
    Effect.gen(function* () {
      const agentScope = stageAgentToken(scout)
      assert.deepStrictEqual(yield* read({}), { layers: [undefined], natives: [""] })
      assert.deepStrictEqual(yield* read({ agentScope }), { layers: [[agentScope]], natives: [agentScope] })
      assert.deepStrictEqual(yield* read({ agentScope, viewer: "mira" }), {
        layers: [["mira", agentScope]],
        natives: []
      })
    })
  )
})

lcmTest("a native compaction is saved only for the history its job summarizes", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server)
    const path = yield* h.reader.GetPath({ userId: h.userId, chatId: h.chat.id, leafSlotId: null, limit: 500 })
    const inputs = path.entries.map((e) => ({
      slotId: e.slotId,
      versionId: e.version.id,
      amendCount: e.version.rowVersion - 1
    }))
    const complete = (
      audience: string | null,
      stageId: string,
      from: number,
      to: number,
      parentCompactionId?: string
    ) =>
      Effect.gen(function* () {
        const made = yield* summaryJob(h.dataDir, h.chat.id, inputs[from]!.slotId, inputs[to]!.slotId)
        yield* fixtureSql(h.dataDir, [
          { sql: "UPDATE summarization_jobs SET audience_json=? WHERE id=?", params: [audience, made.jobId] }
        ])
        return yield* h.writer
          .CompleteProviderCompactionJob({
            userId: h.userId,
            ...made,
            scopeKey: "synthetic",
            providerKind: "anthropic",
            format: "anthropic_compaction",
            contentText: "A synthetic compaction.",
            payloadJson: "{}",
            stageId,
            inputs: inputs.slice(from, to + 1),
            ...(parentCompactionId ? { parentCompactionId } : {})
          })
          .pipe(
            // A refused job is still live, and would stand in the way of the next one over its range.
            Effect.tapError(() =>
              fixtureSql(h.dataDir, [
                { sql: "UPDATE summarization_jobs SET status='failed' WHERE id=?", params: [made.jobId] }
              ])
            )
          )
      })
    const own = stageAgentToken(scout)
    const refused = (attempt: ReturnType<typeof complete>) =>
      Effect.map(Effect.flip(attempt), (error) => assert.strictEqual(error._tag, "StorageError"))
    const first = yield* complete(viewOf(scout), own, 0, 1)
    assert.strictEqual(first.stageId, own)
    const story = yield* complete(null, "", 0, 1)
    // Another history's name, the bare stage id, a character's view, another history's predecessor, and
    // no predecessor at all.
    yield* refused(complete(viewOf(scout), "", 0, 1))
    yield* refused(complete(viewOf(scout), "scout", 0, 1))
    yield* refused(complete(null, own, 0, 1))
    yield* refused(complete(viewOf(scout, "mira"), own, 0, 1))
    yield* refused(complete(viewOf(scout), own, 2, 3, story.id))
    yield* refused(complete(viewOf(scout), own, 2, 3))
    assert.strictEqual((yield* complete(viewOf(scout), own, 2, 3, first.id)).lastSlotId, inputs[3]!.slotId)
    const active = (stageId: string) =>
      h.reader
        .FindActiveProviderCompactions({
          userId: h.userId,
          chatId: h.chat.id,
          leafSlotId: h.rows.at(-1)!.slotId,
          stageId,
          scopeKey: "synthetic"
        })
        .pipe(Effect.map((rows) => rows.length))
    assert.deepStrictEqual([yield* active(""), yield* active(own)], [1, 2])
  })
)

it.live(
  "a stage's job compacts natively under the stage's name; a character's view gets a written summary",
  () => {
    const server = testConfig()
    let manual: Summarizer["Service"]
    let start: (
      reader: Reader["Service"],
      writer: Writer["Service"]
    ) => Effect.Effect<Summarizer["Service"], unknown, Scope.Scope>
    const layer = Layer.effect(
      Summarizer,
      Effect.gen(function* () {
        const context = (yield* Effect.context<Providers | SummaryChecks | ChatHub | AppConfig>()).pipe(
          Context.pick(Providers, SummaryChecks, ChatHub, AppConfig)
        )
        start = (reader, writer) =>
          makeSummarizer(false).pipe(
            Effect.provide(context),
            Effect.provideService(Reader, reader),
            Effect.provideService(Writer, writer)
          )
        manual = yield* makeSummarizer(false)
        return manual
      })
    )
    return Effect.gen(function* () {
      let compactions = 0
      const fake = enforcingAnthropic({
        reply: () => ({ thinking: "Summing up.", text: "A synthetic summary." })
      })
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((request, res) => {
            if ((request.body as { compaction?: unknown } | null)?.compaction) compactions++
            return fake.handler(request, res)
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const reader = yield* Reader
      const writer = yield* Writer
      const userId = (yield* api.Whoami()).id as UserId
      const connection = yield* api.CreateConnection({
        kind: "anthropic",
        provider: "anthropic",
        settings: {
          name: "Synthetic",
          baseUrl: mock.url,
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        },
        apiKey: "sk-ant-made-up-for-tests-0000"
      })
      const added = yield* api.AddUserModel({
        connectionId: connection.id,
        key: "claude-opus-5-5",
        overrides: { context: 16_384, maxOutput: 2048 }
      })
      yield* api.ChangeGenerationDefaults({ change: { model: { connection: connection.id, model: added.id } } })
      const chat = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
      const one = yield* posted(
        api.SendMessage({
          chatId: chat.id,
          parentSlotId: chat.activeLeafSlotId,
          branch: false,
          content: "Turn 1. " + "alpha ".repeat(220)
        })
      )
      const two = yield* posted(
        api.SendMessage({
          chatId: chat.id,
          parentSlotId: one.entry.slotId,
          branch: false,
          content: "Turn 2. " + "beta ".repeat(220)
        })
      )
      yield* api.ChangeLcmSettings({
        chatId: chat.id,
        change: {
          enabled: true,
          providerCompaction: true,
          recentTarget: 100,
          recentMax: 350,
          leafInput: 200,
          leafTarget: 80,
          when: "next-reply"
        }
      })
      const at = { userId, chatId: chat.id, leafSlotId: two.entry.slotId }
      const plan = yield* reader.PlanSummaries({ ...at, reason: "reply" })
      yield* writer.EnqueueSummaries({ ...at, chunks: plan.chunks, requestClass: "interactive" })
      const claimed = yield* writer.ClaimSummaryJob({ userId })
      assert.isNotNull(claimed)

      const looked: Array<string | undefined> = []
      const saved: Array<string> = []
      let written = 0
      const summarizer = yield* start(
        Reader.of({
          ...reader,
          FindActiveProviderCompactions: (input) =>
            Effect.sync(() => {
              looked.push(input.stageId)
              return [] as never
            })
        }),
        Writer.of({
          ...writer,
          // A second summarizer over the same storage must not take the claimed job back.
          ResetSummaryJobs: () => Effect.succeed([] as never),
          // The job stays claimed, so the same one runs for each audience.
          CompleteProviderCompactionJob: (input) =>
            Effect.sync(() => {
              saved.push(input.stageId)
              return {} as never
            }),
          CompleteSummary: () =>
            Effect.sync(() => {
              written++
              return {} as never
            })
        })
      )
      let epoch = claimed!.epoch
      // Nothing is saved, so the job is claimed anew for each audience.
      const runFor = (audience: string) =>
        Effect.suspend(() => {
          epoch++
          return fixtureSql(server.dataDir, [
            {
              sql: "UPDATE summarization_jobs SET rollout_id=NULL, claim_epoch=? WHERE id=?",
              params: [epoch, claimed!.id]
            }
          ]).pipe(Effect.andThen(summarizer.runJob({ ...claimed!, epoch, audience })))
        })
      yield* runFor(viewOf(scout))
      yield* runFor(viewOf(pen))
      assert.deepStrictEqual(looked, [stageAgentToken(scout), stageAgentToken(pen)])
      assert.deepStrictEqual(saved, [stageAgentToken(scout), stageAgentToken(pen)])
      assert.strictEqual(written, 0)
      const before = compactions
      assert.isAtLeast(before, 2)
      yield* runFor(viewOf(scout, "mira"))
      assert.strictEqual(compactions, before)
      assert.lengthOf(looked, 2)
      assert.strictEqual(written, 1)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(server, undefined, layer)))
  },
  30_000
)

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

it.live(
  "each stage of a reply waits for its own summaries, and a background stage is planned when it ends, by hand too",
  () => {
    type Call = { when: "before" | "after"; reads: string; leaf: string }
    const calls: Array<Call> = []
    const note = (when: Call["when"], p: { leafSlotId: string; stage?: StageAgent | "story" }) => {
      const s = p.stage
      calls.push({
        when,
        reads:
          s === undefined ? "turn" : s === "story" ? s : `${s.stageId || "Writer"}:${s.speaker ? "speaker" : "none"}`,
        leaf: p.leafSlotId
      })
    }
    const keys = new Set<string>()
    const summaries = Layer.succeed(Summarizer)({
      afterReply: (p) => Effect.sync(() => note("after", p)),
      beforeReply: (p) =>
        Effect.sync(() => {
          note("before", p)
          if (p.stage && p.stage !== "story") keys.add(p.stage.workflowKey)
          return false
        }),
      runJob: () => Effect.void,
      planNow: () => Effect.succeed([]),
      startRequest: () => Effect.succeed("none" as const),
      stop: () => Effect.void
    })
    return Effect.gen(function* () {
      const fake = enforcingAnthropic({
        reply: (body) =>
          /STAGE_(SCOUT|CHECK)_INSTR/.test(JSON.stringify(body))
            ? { thinking: "Looking.", call: { name: "finish_stage", input: { brief: "The latch is brass." } } }
            : JSON.stringify(body).includes("STAGE_SKETCH_INSTR")
              ? { thinking: "Sketching.", text: "Sketched." }
              : { thinking: "Opening.", text: "Mira opens the vault." }
      })
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() => startMockProvider(fake.handler)),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const workflow = yield* api.CreateWorkflow({
        label: "Mixed",
        doc: {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: {
            models: [builtinModelSlot("main"), builtinModelSlot("agent")],
            presets: [builtinPresetSlot("main"), builtinPresetSlot("agent")],
            tools: []
          },
          stages: [
            stage({
              id: "scout",
              name: "Scout",
              continuity: "persistent",
              instructions: "STAGE_SCOUT_INSTR look around.",
              handoffs: [{ to: "reply", mode: "required" }]
            }),
            stage({
              id: "check",
              name: "Check",
              after: ["scout"],
              instructions: "STAGE_CHECK_INSTR check it.",
              handoffs: [{ to: "reply", mode: "required" }]
            }),
            stage({
              id: "reply",
              name: "Reply",
              kind: "reply",
              after: ["check"],
              modelSlot: "main",
              presetSlot: "main",
              continuity: "persistent"
            }),
            stage({
              id: "sketch",
              name: "Sketch",
              after: ["reply"],
              blocking: false,
              continuity: "persistent",
              instructions: "STAGE_SKETCH_INSTR sketch it."
            })
          ]
        }
      })
      const { chat, version, events } = yield* generateReply(api, {
        connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
        modelKey: "claude-opus-5-5",
        model: { tools: true },
        content: "Open the vault.",
        before: (c) =>
          Effect.gen(function* () {
            const [connection] = yield* api.ListConnections()
            const [found] = yield* api.ListModels({ connectionId: connection!.id, includeHidden: false })
            yield* api.SetSlotModelBinding({
              scopeKey: slotScopeKey(workflow.id, "builtin", "model", "agent"),
              picks: [formatModelSlotPick({ connection: connection!.id, model: found!.id })]
            })
            yield* api.ChangeCast({
              chatId: c.id,
              forkId: c.currentForkId,
              slotId: c.activeLeafSlotId,
              change: { _tag: "Workflow", ref: workflow.id }
            })
          })
      })
      yield* eventually(() => finished(events, version.id) !== undefined)
      const seen = (when: Call["when"], reads: string) => calls.filter((c) => c.when === when && c.reads === reads)
      yield* eventually(() => seen("after", "sketch:speaker").length === 1 && seen("after", "turn").length === 1, 8000)
      assert.deepStrictEqual(
        calls.filter((c) => c.when === "before").map((c) => c.reads),
        ["turn", "scout:speaker", "story", "Writer:speaker", "sketch:speaker"]
      )
      // Every wait is for the history before the reply; the plan after the sketch includes the reply.
      assert.lengthOf(new Set(calls.filter((c) => c.when === "before").map((c) => c.leaf)), 1)
      assert.strictEqual(seen("after", "sketch:speaker")[0]!.leaf, version.slotId)
      assert.deepStrictEqual([...keys], [workflow.id])
      const userId = (yield* api.Whoami()).id as UserId
      const writer = yield* Writer
      const reader = yield* Reader
      yield* writer.AddStateEvent({
        userId,
        chatId: chat.id,
        slotId: null,
        versionId: null,
        scope: null,
        data: { key: "lcm.settings", value: { enabled: true } }
      })
      const planner = yield* reader.PlanSummaries({
        userId,
        chatId: chat.id,
        leafSlotId: version.slotId,
        reason: "reply"
      })
      for (const stageId of ["scout", "", "sketch"])
        assert.include(planner.views ?? [], viewOf({ workflowKey: [...keys][0]!, stageId }))

      // Run again by hand once the story has gone on: planned at the branch's newest message.
      const next = yield* posted(
        api.SendMessage({ chatId: chat.id, parentSlotId: version.slotId, branch: false, content: "And then?" })
      )
      calls.splice(0)
      const { started } = yield* api.RunSidecar({
        versionId: version.id,
        forkId: chat.currentForkId as never,
        stageId: "sketch"
      })
      assert.isTrue(started)
      yield* eventually(() => seen("after", "sketch:speaker").length === 1)
      assert.lengthOf(seen("before", "sketch:speaker"), 1)
      assert.strictEqual(seen("after", "sketch:speaker")[0]!.leaf, next.entry.slotId)
      assert.lengthOf(keys, 1, "a run by hand continues the same history")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig(), undefined, summaries)))
  },
  30_000
)
