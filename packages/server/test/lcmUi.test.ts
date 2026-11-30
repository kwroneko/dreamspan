// What the summary UI reads and writes (ARCHITECTURE §16), over a real server with summaries
// written by fixtures: the layer in use, coverage windows, revisions, rerun requests that
// never generate, the LCM switch, the draft behind an edit, and the event open chats get.
// Cross-user access is in the isolation matrix.
import { assert, it } from "@effect/vitest"
import { NewVersion } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { Effect, Stream } from "effect"
import { Writer } from "../src/db/Database.ts"
import type { AppendResult } from "../src/db/ops.ts"
import { client, outcome, serverLayer, testConfig } from "./support/config.ts"
import { eventually } from "./support/generation.ts"
import { completeFixture, fixtureSql, summaryJob } from "./support/lcmFixtures.ts"

const config = testConfig()
const version = (content: string) =>
  new NewVersion({
    speakerEntityId: null,
    writer: "human",
    content,
    status: "complete",
    macroMode: "verbatim",
    origin: "user_written"
  })

it.live("the layer, coverage, revisions, reruns, the switch and the edit draft", () =>
  Effect.gen(function* () {
    const api = yield* client(),
      user = yield* api.Whoami(),
      writer = yield* Writer
    const chat = yield* writer.CreateChat({
      userId: user.id,
      kind: "rp",
      status: "active",
      title: "Synthetic",
      participants: [],
      greeting: null
    })
    const slots: Array<AppendResult> = []
    let parent: AppendResult["slotId"] | null = null
    for (let n = 0; n < 6; n++) {
      const entry: AppendResult = yield* writer.AppendMessage({
        userId: user.id,
        chatId: chat.id,
        parentSlotId: parent,
        branch: false,
        version: version(`message ${n}`),
        commitDraft: null
      })
      slots.push(entry)
      parent = entry.slotId
    }
    const leaf = slots.at(-1)!.slotId
    const input = (n: number) => ({ slotId: slots[n]!.slotId, versionId: slots[n]!.version.id, amendCount: 0 })
    const state = () => api.GetLcmState({ chatId: chat.id, leafSlotId: leaf })

    // No summaries yet; new chats have LCM on.
    const empty = yield* state()
    assert.isTrue(empty.enabled)
    assert.deepStrictEqual(
      [empty.layer.length, empty.failed.length, empty.jobs.length, empty.cursorDepth],
      [0, 0, 0, -1]
    )

    const a = yield* completeFixture(config.dataDir, writer, user.id, chat.id, [input(0), input(1)])
    const b = yield* completeFixture(config.dataDir, writer, user.id, chat.id, [input(2), input(3)])
    const top = yield* completeFixture(config.dataDir, writer, user.id, chat.id, [], [a, b])
    const unknown = yield* api.GetSummaryDetails({ summaryId: top.id })
    assert.isNull(unknown.model)
    assert.isNull(unknown.startedAt)
    assert.deepStrictEqual(unknown.requests, [])
    assert.isNull(unknown.request)
    const connection = yield* api.CreateConnection({
      kind: "openai-chat",
      settings: {
        name: "Synthetic summary source",
        baseUrl: "http://127.0.0.1:1/v1",
        compat: {},
        cacheTtlS: null,
        maxConcurrent: null,
        presetOverrideRefId: null
      }
    })
    const wire = {
      display: {
        model: {
          connection: "Historical connection",
          model: "Historical model",
          kind: "openai-chat",
          breakpoints: "none"
        },
        preset: { label: null, scope: "builtin" },
        issues: []
      },
      messages: [{ role: "user", content: "Captured synthetic summary request", inputs: [], digest: "private-digest" }],
      samplers: { temperature: 0.2 },
      mapping: { secret: "private-mapping" }
    }
    yield* fixtureSql(config.dataDir, [
      {
        sql: "UPDATE rollouts SET started_at=1000,completed_at=3500 WHERE id=(SELECT rollout_id FROM summaries WHERE id=?)",
        params: [top.id]
      },
      { sql: "UPDATE summarization_jobs SET attempts=2 WHERE result_summary_id=?", params: [top.id] },
      {
        sql: "INSERT INTO rollout_payloads(rollout_id,sent_context_json) SELECT rollout_id,? FROM summaries WHERE id=?",
        params: [JSON.stringify(wire), top.id]
      },
      {
        sql: `INSERT INTO llm_requests(id,owner_user_id,connection_id,chat_id,rollout_id,purpose,api,provider,model_key,status,started_at,ended_at,input_uncached,cache_read,cache_write,output,usage_source,cost,cost_currency,cost_formula,raw_usage_json)
          SELECT 'summary-provenance-request',?,?,chat_id,rollout_id,'summarize','openai','synthetic','writer-model','complete',1000,3500,120,30,NULL,40,'reported',0.0123,'USD','reported','{"private":"never-public"}' FROM summaries WHERE id=?`,
        params: [user.id, connection.id, top.id]
      }
    ])
    yield* fixtureSql(config.dataDir, [
      {
        sql: `INSERT INTO llm_requests(id,owner_user_id,connection_id,chat_id,rollout_id,purpose,api,provider,model_key,status,started_at,ended_at,input_uncached,output,usage_source)
        SELECT 'summary-judge-request',?,?,chat_id,rollout_id,'decision','openai','synthetic','judge-model','complete',3000,3500,10,1,'reported' FROM summaries WHERE id=?`,
        params: [user.id, connection.id, top.id]
      }
    ])
    const details = yield* api.GetSummaryDetails({ summaryId: top.id })
    assert.strictEqual(details.model, "writer-model")
    assert.strictEqual(details.requests.length, 2)
    assert.strictEqual(details.requests[1]!.purpose, "decision")
    assert.strictEqual(details.attempts, 2)
    assert.strictEqual(details.startedAt, 1000)
    assert.strictEqual(details.endedAt, 3500)
    assert.strictEqual(details.requests[0]!.counts.inputUncached, 120)
    assert.isNull(details.requests[0]!.counts.cacheWrite)
    assert.strictEqual(details.requests[0]!.cost?.amount, 0.0123)
    assert.strictEqual(details.request?.messages[0]!.content, "Captured synthetic summary request")
    for (const privateText of ["private-digest", "private-mapping", "never-public"])
      assert.isFalse(JSON.stringify(details).includes(privateText))
    assert.isNull((yield* api.GetSummaryDetails({ summaryId: a.id })).request)
    const layer = yield* state()
    // The level-2 summary stands in for both; the layer holds one.
    assert.deepStrictEqual(
      layer.layer.map((s) => [s.level, s.from, s.to, s.fresh, s.swipeCount]),
      [[2, 1, 4, true, 1]]
    )
    assert.deepStrictEqual(layer.layer[0]!.children, [a.id, b.id])
    assert.strictEqual(layer.cursorDepth, 3)
    assert.isString(layer.layer[0]!.content)

    // Coverage lists every level over the window, without text.
    const wide = yield* api.GetLcmCoverage({ chatId: chat.id, leafSlotId: leaf, fromDepth: 0, toDepth: 5 })
    assert.deepStrictEqual(
      wide.summaries.map((s) => [s.level, s.from, s.to]),
      [
        [1, 1, 2],
        [1, 3, 4],
        [2, 1, 4]
      ]
    )
    assert.isTrue(wide.summaries.every((s) => s.content === null))
    const narrow = yield* api.GetLcmCoverage({ chatId: chat.id, leafSlotId: leaf, fromDepth: 2, toDepth: 2 })
    assert.deepStrictEqual(
      narrow.summaries.map((s) => [s.level, s.from, s.to]),
      [
        [1, 3, 4],
        [2, 1, 4]
      ]
    )
    const outside = yield* api.GetLcmCoverage({ chatId: chat.id, leafSlotId: leaf, fromDepth: 4, toDepth: 5 })
    assert.deepStrictEqual(outside.summaries, [])

    // An edit of message 2 makes the L1 over it stale and the level above it.
    yield* writer.AmendVersion({
      userId: user.id,
      versionId: slots[2]!.version.id,
      content: "message 2, amended",
      expectedRowVersion: 1
    })
    const stale = yield* state()
    assert.isFalse(stale.layer[0]!.fresh)

    // Revisions: an edit adds one and selects it; any can be selected again.
    const draftKey = { summaryId: top.id }
    assert.isNull(yield* api.GetSummaryDraft(draftKey))
    const draft = yield* api.SaveSummaryDraft({
      ...draftKey,
      draftId: null,
      content: "my version",
      expectedRowVersion: null,
      expectedSession: null,
      baseRevisionId: top.revisionId
    })
    assert.strictEqual((yield* api.GetSummaryDraft(draftKey))?.content, "my version")
    // The edit's first state is the revision's text it was typed on (owner, 2026-11-02).
    assert.strictEqual((yield* api.SummaryDraftHistory({ ...draftKey, limit: 10 })).length, 2)
    const edited = yield* api.EditSummary({
      summaryId: top.id,
      content: "my version",
      expectedRowVersion: top.rowVersion,
      commitDraft: { draftId: draft.id, session: draft.session }
    })
    assert.strictEqual(edited.summary.origin, "user")
    assert.deepStrictEqual(yield* api.GetSummaryDetails({ summaryId: top.id }), details)
    assert.strictEqual((yield* api.GetSummaryDraft(draftKey))?.status, "committed")
    const revisions = yield* api.ListSummaryRevisions({ summaryId: top.id })
    assert.deepStrictEqual(
      revisions.map((r) => [r.number, r.origin, r.selected]),
      [
        [1, "generated", false],
        [2, "user", true]
      ]
    )
    yield* api.SelectSummaryRevision({
      summaryId: top.id,
      revisionId: revisions[0]!.id,
      expectedRowVersion: edited.summary.rowVersion
    })
    assert.strictEqual((yield* state()).layer[0]!.revisionNumber, 1)

    // A discarded edit goes back to the revision's text; its history outlives the save before it.
    const second = yield* api.SaveSummaryDraft({
      ...draftKey,
      draftId: null,
      content: "thrown away",
      expectedRowVersion: null,
      expectedSession: null,
      baseRevisionId: top.revisionId
    })
    const restored = yield* api.RestoreSummaryDraft({
      ...draftKey,
      draftId: second.id,
      seq: 0,
      expectedRowVersion: second.rowVersion
    })
    // The first state of all, from before the save: the generated revision's text.
    assert.strictEqual(restored.content, top.content)
    const discarded = yield* api.DiscardSummaryDraft({
      ...draftKey,
      draftId: second.id,
      expectedRowVersion: restored.rowVersion
    })
    assert.strictEqual(discarded.status, "discarded")
    assert.strictEqual(discarded.content, top.content)
    assert.strictEqual(discarded.recovered, 0)

    // A rerun is a request (only the server writes one now: a click answers it at once), and
    // withdrawing it removes it. Nothing was queued or run.
    const standing = (target: string) =>
      Effect.map(
        fixtureSql(config.dataDir, [
          {
            sql: "SELECT flag FROM fork_overrides WHERE kind = 'summary_rerun' AND target_id = ? ORDER BY seq DESC LIMIT 1",
            params: [target]
          }
        ]),
        ([rows]) => rows![0]?.["flag"] === 1
      )
    const jobsBefore = yield* fixtureSql(config.dataDir, [{ sql: "SELECT count(*) AS n FROM summarization_jobs" }])
    yield* writer.SetSummaryRerun({
      userId: user.id,
      chatId: chat.id,
      target: { _tag: "Summary", summaryId: top.id },
      requested: true
    })
    yield* writer.SetSummaryRerun({
      userId: user.id,
      chatId: chat.id,
      target: { _tag: "Summary", summaryId: top.id },
      requested: true
    })
    assert.isTrue(yield* standing(top.id))
    yield* writer.SetSummaryRerun({
      userId: user.id,
      chatId: chat.id,
      target: { _tag: "Summary", summaryId: top.id },
      requested: false
    })
    assert.isFalse(yield* standing(top.id))
    assert.deepStrictEqual(
      yield* fixtureSql(config.dataDir, [{ sql: "SELECT count(*) AS n FROM summarization_jobs" }]),
      jobsBefore
    )

    // Unfinished and failed work on the path, and a failed job's retry request.
    const pending = yield* summaryJob(config.dataDir, chat.id, slots[4]!.slotId, slots[5]!.slotId)
    yield* fixtureSql(config.dataDir, [
      { sql: "UPDATE summarization_jobs SET status='failed', error='refused' WHERE id=?", params: [pending.jobId] }
    ])
    const jobs = (yield* state()).jobs
    assert.deepStrictEqual(
      jobs.map((j) => [j.status, j.from, j.to, j.error]),
      [["failed", 5, 6, "refused"]]
    )
    yield* writer.SetSummaryRerun({
      userId: user.id,
      chatId: chat.id,
      target: { _tag: "Job", jobId: pending.jobId },
      requested: true
    })
    assert.isTrue(yield* standing(pending.jobId))
    // A job on another branch isn't on this path.
    const side = yield* writer.AppendMessage({
      userId: user.id,
      chatId: chat.id,
      parentSlotId: slots[3]!.slotId,
      branch: true,
      version: version("a side branch"),
      commitDraft: null
    })
    const other = yield* api.GetLcmState({ chatId: chat.id, leafSlotId: side.slotId })
    assert.deepStrictEqual(other.jobs, [])
    assert.strictEqual(
      yield* outcome(
        writer.SetSummaryRerun({
          userId: user.id,
          chatId: chat.id,
          target: { _tag: "Job", jobId: "nope" },
          requested: true
        }),
        () => "allowed"
      ),
      "NotFound"
    )

    // The table refuses a request naming something in another chat, and moving one.
    const elsewhere = yield* writer.CreateChat({
      userId: user.id,
      kind: "rp",
      status: "active",
      title: "Elsewhere",
      participants: [],
      greeting: null
    })
    const crossed = yield* Effect.exit(
      fixtureSql(config.dataDir, [
        {
          sql: "INSERT INTO summary_reruns (id, chat_id, summary_id, requested_at) VALUES ('crossed', ?, ?, 1)",
          params: [elsewhere.id, top.id]
        }
      ])
    )
    assert.isTrue(crossed._tag === "Failure")
    yield* writer.SetSummaryRerun({
      userId: user.id,
      chatId: chat.id,
      target: { _tag: "Summary", summaryId: top.id },
      requested: true
    })
    const moved = yield* Effect.exit(
      fixtureSql(config.dataDir, [{ sql: "UPDATE summary_reruns SET chat_id = ?", params: [elsewhere.id] }])
    )
    assert.isTrue(moved._tag === "Failure")
    yield* writer.SetSummaryRerun({
      userId: user.id,
      chatId: chat.id,
      target: { _tag: "Summary", summaryId: top.id },
      requested: false
    })

    // The switch keeps the other settings, and hides the layer.
    yield* fixtureSql(config.dataDir, [
      {
        sql: "INSERT INTO state_events (id, chat_id, slot_id, version_id, seq, key, scope, value_json, origin, created_at) VALUES ('tail', ?, NULL, NULL, 99, 'lcm.settings', NULL, ?, 'user', 1)",
        params: [chat.id, JSON.stringify({ enabled: true, tail: "Be brief.", leafTarget: 300 })]
      }
    ])
    yield* api.SetLcmEnabled({ chatId: chat.id, forkId: chat.currentForkId, enabled: false })
    const off = yield* state()
    assert.isFalse(off.enabled)
    assert.isTrue((yield* api.GetLcmState({ chatId: chat.id, leafSlotId: side.slotId })).enabled)
    assert.deepStrictEqual([off.layer.length, off.jobs.length], [0, 0])
    yield* api.SetLcmEnabled({ chatId: chat.id, forkId: chat.currentForkId, enabled: true })
    const settings = yield* fixtureSql(config.dataDir, [
      {
        sql: "SELECT value_json FROM state_events WHERE chat_id=? AND key='lcm.settings' ORDER BY seq DESC LIMIT 1",
        params: [chat.id]
      }
    ])
    assert.deepStrictEqual(JSON.parse(settings[0]![0]!["value_json"] as string), {
      enabled: true,
      tail: "Be brief.",
      leafTarget: 300
    })
  }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
)

it.live("open chats are told when summaries change", () =>
  Effect.gen(function* () {
    const api = yield* client(),
      user = yield* api.Whoami(),
      writer = yield* Writer
    const chat = yield* writer.CreateChat({
      userId: user.id,
      kind: "rp",
      status: "active",
      title: "Synthetic",
      participants: [],
      greeting: null
    })
    const entry = yield* writer.AppendMessage({
      userId: user.id,
      chatId: chat.id,
      parentSlotId: null,
      branch: false,
      version: version("only"),
      commitDraft: null
    })
    const summary = yield* completeFixture(config.dataDir, writer, user.id, chat.id, [
      { slotId: entry.slotId, versionId: entry.version.id, amendCount: 0 }
    ])
    const events: Array<ChatEvent> = []
    yield* api.SubscribeChat({ chatId: chat.id }).pipe(
      Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
      Effect.forkScoped
    )
    yield* eventually(() => events.length > 0)
    const seen = (tag: ChatEvent["_tag"]) => events.filter((e) => e._tag === tag).length
    assert.strictEqual(seen("Lcm"), 0)
    // A new swipe asked for: with no summarizer model it can't start, and still tells open chats.
    yield* Effect.ignore(api.GenerateSummarySwipe({ chatId: chat.id, leafSlotId: entry.slotId, summaryId: summary.id }))
    yield* eventually(() => seen("Lcm") >= 1)
    const before = seen("Lcm")
    yield* api.SetLcmEnabled({ chatId: chat.id, enabled: false })
    yield* eventually(() => seen("Lcm") > before && seen("State") === 1)
  }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
)
