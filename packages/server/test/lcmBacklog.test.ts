// Older history in large chunks (DESIGN §8, 2026-11-29): what lies before the kept part beyond one
// pass's worth is cut at the backlog size, fitted to the summary model; the running chat's last
// stretch keeps the band-sized chunk; the estimate counts what the planner would do.
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { tokensOf } from "../src/assembler/st.ts"
import { MAX_CHUNK_SLOTS } from "../src/db/lcmLimits.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"

/** About 810 tokens a message. */
const long = (n: number) => `Message ${n}. ` + "The road ran on. ".repeat(190)

/** The owner's pairs, the chunk sizes automatic and built in, the summary length built in. */
const OWNER = {
  recentTarget: 12_000,
  recentMax: 20_000,
  layerTarget: 14_000,
  layerMax: 18_000,
  leafTarget: 600,
  backlogInput: 32_000
}

const chunkTokens = (chunk: { inputs: ReadonlyArray<{ slotId: string }> }, content: Map<string, string>) =>
  chunk.inputs.reduce((n, i) => n + tokensOf({ content: content.get(i.slotId) ?? "" }), 0)

lcmTest(
  "a 200-message chat's older history is cut into 32,000-token chunks that ask for the longer length",
  (server) =>
    Effect.gen(function* () {
      const h = yield* lcmHarness(server, { messages: 200, message: long, context: 200_000, settings: OWNER })
      // The harness's chunk size back to automatic: the band, 8,000.
      yield* h.api.ChangeLcmSettings({ chatId: h.chat.id, change: { leafInput: null } })
      const content = new Map(h.rows.map((r, n) => [r.slotId as string, long(n)]))
      const one = tokensOf({ content: long(0) })
      const position = { userId: h.userId, chatId: h.chat.id, leafSlotId: h.rows.at(-1)!.slotId }
      const plan = yield* h.reader.PlanSummaries(position)
      // About 150,000 tokens before the kept 12,000: a pass plans its limit of four, each a backlog chunk.
      assert.lengthOf(plan.chunks, 4)
      for (const chunk of plan.chunks) {
        const tokens = chunkTokens(chunk, content)
        assert.isAtLeast(tokens, 32_000)
        assert.isBelow(tokens, 32_000 + one)
        assert.strictEqual(chunk.target, 2400)
        assert.strictEqual(chunk.clipTokens, 48_000)
      }
      // Run to quiescence: the rest of the backlog, then the last stretch in the band's chunk.
      yield* h.settle
      const jobs = (yield* fixtureSql(
        h.dataDir,
        [
          {
            sql: "SELECT level, status, target_token_count AS target FROM summarization_jobs WHERE chat_id = ? ORDER BY created_at, id",
            params: [h.chat.id]
          }
        ],
        { readOnly: true }
      ))[0] as Array<{ level: number; status: string; target: number }>
      const leaves = jobs.filter((j) => j.level === 1)
      assert.isTrue(jobs.every((j) => j.status === "complete"))
      // 150,000 tokens is four full chunks and a fifth that is less; then at most one in the band's size.
      assert.isAtMost(leaves.length, 6)
      assert.isAtLeast(leaves.filter((j) => j.target === 2400).length, 4)
      const after = yield* h.reader.PlanSummaries(position)
      assert.lengthOf(after.chunks, 0)
      assert.isFalse(after.over)
    }),
  { timeout: 120_000 }
)

lcmTest("automatic chunks wait for the full band and leave a reply's excess for the next round", (server) =>
  Effect.gen(function* () {
    // Exactly 1,000 planner tokens per message, including the three tokens of overhead.
    const message = (n: number) => `Message ${n}. `.padEnd(3988, "x")
    const h = yield* lcmHarness(server, { messages: 19, message, context: 200_000, settings: OWNER })
    yield* h.api.ChangeLcmSettings({ chatId: h.chat.id, change: { leafInput: null } })
    const position = () => ({ userId: h.userId, chatId: h.chat.id, leafSlotId: h.rows.at(-1)!.slotId })
    const check = (first: number | null) =>
      Effect.gen(function* () {
        const plan = yield* h.reader.PlanSummaries(position())
        const estimate = yield* h.reader.EstimateBackfill(position())
        assert.strictEqual(estimate.fromScratch.l1Jobs, first === null ? 0 : 1)
        assert.lengthOf(plan.chunks, first === null ? 0 : 1)
        if (first === null) return
        assert.strictEqual(plan.chunks[0]!.target, 600)
        assert.deepStrictEqual(
          plan.chunks[0]!.inputs.map((i) => i.slotId),
          h.rows.slice(first, first + 8).map((r) => r.slotId)
        )
      })
    yield* check(null)
    yield* h.append(message(19))
    yield* check(0)
    yield* h.append(message(20))
    yield* check(0)
    yield* h.settle
    // 13,000 remain. At 19,000 the next round still isn't due.
    for (let n = 21; n < 27; n++) yield* h.append(message(n))
    yield* check(null)
    yield* h.append(message(27))
    yield* check(8)
  })
)

lcmTest("the running chat's last stretch keeps the band's chunk, after the backlog", (server) =>
  Effect.gen(function* () {
    // 50 messages, about 40,500 tokens: 28,500 before the kept 12,000.
    const h = yield* lcmHarness(server, { messages: 50, message: long, context: 200_000, settings: OWNER })
    // The harness's chunk size back to automatic: the band, 8,000.
    yield* h.api.ChangeLcmSettings({ chatId: h.chat.id, change: { leafInput: null } })
    const content = new Map(h.rows.map((r, n) => [r.slotId as string, long(n)]))
    const position = { userId: h.userId, chatId: h.chat.id, leafSlotId: h.rows.at(-1)!.slotId }
    const plan = yield* h.reader.PlanSummaries(position)
    // Less than one backlog chunk but more than the band: one backlog chunk takes it all.
    assert.lengthOf(plan.chunks, 1)
    assert.isAbove(chunkTokens(plan.chunks[0]!, content), 28_000)
    assert.strictEqual(plan.chunks[0]!.target, 2400)
    yield* h.settle
    // Now the running chat: reaching the maximum plans one summary in the band's size.
    const one = tokensOf({ content: long(0) })
    for (let n = 50; n < 70; n++) {
      yield* h.append(long(n))
      content.set(h.rows.at(-1)!.slotId, long(n))
      const next = yield* h.reader.PlanSummaries({ ...position, leafSlotId: h.rows.at(-1)!.slotId })
      if (!next.chunks.length) continue
      assert.lengthOf(next.chunks, 1, "one summary a round")
      const tokens = chunkTokens(next.chunks[0]!, content)
      assert.isAtLeast(tokens, 8_000 - one)
      assert.isAtMost(tokens, 8_000 + one)
      assert.strictEqual(next.chunks[0]!.target, 600)
      return
    }
    assert.fail("the running chat never planned")
  })
)

lcmTest("a backlog chunk is fitted to a small summary model, and its requests still assemble", (server) =>
  Effect.gen(function* () {
    // 32,000-token models: after the preset, the summary block at its maximum (1,920) and the
    // model's reply length (512), 32,000 can't fit, so it is made smaller.
    const h = yield* lcmHarness(server, {
      messages: 40,
      message: long,
      context: 32_000,
      settings: { backlogInput: 32_000 }
    })
    const leaf = h.rows.at(-1)!.slotId
    const view = yield* h.api.GetLcmSettings({ chatId: h.chat.id, leafSlotId: leaf })
    const backlog = view.fitted!.backlog
    assert.isTrue(backlog.clamped)
    assert.isBelow(backlog.chunk, (32_000 - 1920 - 512) / 1.5)
    assert.isAbove(backlog.chunk, 10_000)
    // A smaller chunk asks for a shorter summary (100 is the harness's length: 100 per 8,000 tokens, in hundreds).
    assert.strictEqual(backlog.length, Math.max(100, Math.round((100 * backlog.chunk) / 8000 / 100) * 100))
    const content = new Map(h.rows.map((r, n) => [r.slotId as string, long(n)]))
    const plan = yield* h.reader.PlanSummaries({ userId: h.userId, chatId: h.chat.id, leafSlotId: leaf })
    const sizes = plan.chunks.map((c) => chunkTokens(c, content))
    // About 29,000 tokens before the kept part: the first chunk is the fitted size, not 32,000.
    assert.isAtLeast(sizes[0]!, backlog.chunk)
    assert.isBelow(sizes[0]!, backlog.chunk + tokensOf({ content: long(0) }))
    // Every job's request fits the model: none fails for its budget.
    yield* h.settle
    const failed = (yield* fixtureSql(
      h.dataDir,
      [
        {
          sql: "SELECT count(*) AS n FROM summarization_jobs WHERE chat_id = ? AND status = 'failed'",
          params: [h.chat.id]
        }
      ],
      { readOnly: true }
    ))[0]![0]!.n
    assert.strictEqual(failed, 0)
  })
)

lcmTest("the estimate counts the backlog chunks the planner would cut", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 200, message: long, context: 200_000, settings: OWNER })
    // The harness's chunk size back to automatic: the band, 8,000.
    yield* h.api.ChangeLcmSettings({ chatId: h.chat.id, change: { leafInput: null } })
    const estimate = () =>
      Effect.map(
        h.reader.EstimateBackfill({ userId: h.userId, chatId: h.chat.id, leafSlotId: h.rows.at(-1)!.slotId }),
        (e) => e.fromScratch
      )
    const wide = yield* estimate()
    // About 150,000 tokens before the kept part: five backlog chunks and at most one more.
    assert.isAtLeast(wide.l1Jobs, 5)
    assert.isAtMost(wide.l1Jobs, 6)
    yield* h.api.ChangeLcmSettings({ chatId: h.chat.id, change: { backlogInput: 4_000 } })
    const narrow = yield* estimate()
    // Without large chunks (4,000 is under the band's 8,000, so the band's applies): about twenty.
    assert.isAtLeast(narrow.l1Jobs, 17)
    assert.isBelow(wide.output, narrow.output)
    assert.isBelow(wide.uncachedInput + wide.cachedInput, narrow.uncachedInput + narrow.cachedInput)
  })
)

lcmTest(
  "a backlog chunk of short messages holds up to the slot limit, and the writer accepts it",
  (server) =>
    Effect.gen(function* () {
      const h = yield* lcmHarness(server, { messages: 0, context: 200_000, settings: OWNER })
      // The harness's chunk size back to automatic: the band, 8,000.
      yield* h.api.ChangeLcmSettings({ chatId: h.chat.id, change: { leafInput: null } })
      const count = 5000
      const seq = `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i < ${count - 1})`
      yield* fixtureSql(h.dataDir, [
        {
          sql: `${seq} INSERT INTO version_records(id,slot_id,ordinal,status,writer,content,macro_mode,origin,created_at,updated_at,authoring_fork_id) SELECT 'short-v-'||i,'short-s-'||i,0,'complete','human',?,'verbatim','user_written',1,1,'${h.chat.currentForkId!}' FROM n`,
          params: ["A nod. ".repeat(4)]
        },
        {
          sql: `${seq} INSERT INTO slots(id,chat_id,parent_slot_id,depth,selected_version_id,created_at) SELECT 'short-s-'||i,?,CASE WHEN i=0 THEN NULL ELSE 'short-s-'||(i-1) END,i,'short-v-'||i,1 FROM n`,
          params: [h.chat.id]
        },
        { sql: "UPDATE chats SET active_leaf_slot_id=? WHERE id=?", params: [`short-s-${count - 1}`, h.chat.id] }
      ])
      const position = { userId: h.userId, chatId: h.chat.id, leafSlotId: `short-s-${count - 1}` as never }
      const plan = yield* h.reader.PlanSummaries(position)
      assert.isAbove(plan.chunks.length, 0)
      // About ten tokens a message: the slot limit ends the chunk before its 32,000 tokens.
      assert.strictEqual(plan.chunks[0]!.inputs.length, MAX_CHUNK_SLOTS)
      assert.isAbove(MAX_CHUNK_SLOTS, 128)
      const started = performance.now()
      const jobs = yield* h.writer.EnqueueSummaries({ ...position, chunks: plan.chunks, requestClass: "background" })
      assert.isBelow(performance.now() - started, 1000, "the writer checks the larger chunks briefly")
      assert.lengthOf(jobs, plan.chunks.length)
    }),
  { timeout: 120_000 }
)
