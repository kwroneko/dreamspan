// A redo request (Re-summarize) is answered by exactly one job, however the scheduler's
// planning passes and the jobs' completions interleave.
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import type { SummaryId } from "@dreamspan/shared/lcm.ts"

type Id = typeof SummaryId.Type
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"

const jobsBySource = (dataDir: string, chatId: string) =>
  Effect.map(
    fixtureSql(
      dataDir,
      [
        {
          sql: "SELECT source_summary_id AS source, count(*) AS n FROM summarization_jobs WHERE chat_id=? AND source_summary_id IS NOT NULL GROUP BY source_summary_id",
          params: [chatId]
        }
      ],
      { readOnly: true }
    ),
    ([rows]) => new Map(rows!.map((r) => [String(r.source), Number(r.n)]))
  )

for (const fanout of [10, 2])
  lcmTest(`each redo makes one job across passes and completions (fanout ${fanout})`, (server) =>
    Effect.gen(function* () {
      let n = 0
      const h = yield* lcmHarness(server, {
        messages: 10,
        settings: { fanout },
        summarizer: () => ({ text: `Summary ${++n}.` })
      })
      for (let i = 0; i < 4; i++) {
        yield* h.enqueue(i * 2, i * 2 + 1)
        yield* h.drain
      }
      yield* h.settle
      const leaf = h.rows.at(-1)!.slotId
      const state = yield* h.api.GetLcmState({ chatId: h.chat.id, leafSlotId: leaf })
      const leaves: Array<Id> = []
      const collect = (id: Id): Effect.Effect<void, unknown, never> =>
        Effect.gen(function* () {
          const s = yield* h.api.GetSummary({ summaryId: id })
          if (s.level === 1) leaves.push(s.id)
          else for (const c of s.children) yield* collect(c.summaryId)
        }) as never
      for (const s of state.layer) yield* collect(s.id)
      assert.lengthOf(leaves, 4)
      for (const summaryId of leaves)
        yield* h.writer.SetSummaryRerun({
          userId: h.userId,
          chatId: h.chat.id,
          target: { _tag: "Summary", summaryId },
          requested: true
        })
      // The reply's pass, then completions each followed by another pass, as the pool does.
      yield* h.plan("reply")
      for (let pass = 0; pass < 12; pass++) {
        const job = yield* h.runNext
        yield* h.plan("completion")
        if (!job) break
      }
      yield* h.settle
      const counts = yield* jobsBySource(h.dataDir, h.chat.id)
      for (const summaryId of leaves) assert.strictEqual(counts.get(summaryId), 1, `one redo job for ${summaryId}`)
      const [standing, stored] = yield* fixtureSql(
        h.dataDir,
        [
          {
            sql: "SELECT count(*) AS n FROM fork_overrides WHERE chat_id=? AND kind='summary_rerun' AND flag=1",
            params: [h.chat.id]
          },
          { sql: "SELECT count(*) AS n FROM summary_reruns WHERE chat_id=?", params: [h.chat.id] }
        ],
        { readOnly: true }
      )
      assert.strictEqual(Number(standing![0]!.n), 0, "no redo is left pending once its job ran")
      assert.strictEqual(Number(stored![0]!.n), 0, "a consumed redo is deleted with its job's creation")
    })
  )
