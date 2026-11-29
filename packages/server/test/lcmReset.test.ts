// Reset summaries (DESIGN §8): one branch stops using every summary it has, its summary work
// ends, and it is summarized again from its first message, while a branch sharing the messages
// keeps its own view.
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { type ForkId, NewVersion, type SlotId } from "@dreamspan/shared/chat.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"

const said = (content: string) =>
  new NewVersion({
    speakerEntityId: null,
    writer: "human",
    content,
    status: "complete",
    macroMode: "verbatim",
    origin: "user_written"
  })

lcmTest(
  "Reset summaries retires this branch's summaries and work, plans from the first message, and leaves another branch alone",
  (server) =>
    Effect.gen(function* () {
      const h = yield* lcmHarness(server, {
        messages: 40,
        settings: { recentTarget: 400, recentMax: 1400, leafInput: 400 }
      })
      const main = h.chat.currentForkId! as ForkId
      const chatId = h.chat.id
      yield* h.settle
      // Another branch from message 26, sharing the first 26 messages and their summaries.
      const other = (yield* h.writer.CreateFork({
        userId: h.userId,
        chatId,
        fromForkId: main,
        atSlotId: h.rows[25]!.slotId
      })).fork.id as ForkId
      let otherLeaf: SlotId = h.rows[25]!.slotId
      for (let n = 0; n < 3; n++)
        otherLeaf = (yield* h.writer.AppendMessage({
          userId: h.userId,
          chatId,
          forkId: other,
          parentSlotId: otherLeaf,
          branch: false,
          commitDraft: null,
          version: said(`Other branch ${n}. ` + "The river ran on. ".repeat(10))
        })).slotId
      // More messages on this branch, with queued, running and failed work over them.
      let leaf: SlotId = h.rows.at(-1)!.slotId
      for (let n = 0; n < 24; n++)
        leaf = (yield* h.writer.AppendMessage({
          userId: h.userId,
          chatId,
          forkId: main,
          parentSlotId: leaf,
          branch: false,
          commitDraft: null,
          version: said(`Later ${n}. ` + "The road ran on. ".repeat(10))
        })).slotId
      const at = { chatId, forkId: main, leafSlotId: leaf }
      const queued = yield* h.summarizer.planNow({ userId: h.userId, ...at }, "reply")
      assert.isAtLeast(queued.length, 3)
      const failing = (yield* h.writer.ClaimSummaryJob({ userId: h.userId }))!
      yield* fixtureSql(h.dataDir, [
        { sql: "UPDATE summarization_jobs SET attempts=1,max_retries=0 WHERE id=?", params: [failing.id] }
      ])
      yield* h.writer.FailSummaryAttempt({
        userId: h.userId,
        jobId: failing.id,
        attempt: failing.epoch,
        rolloutId: null,
        error: "Synthetic terminal failure."
      })
      const running = (yield* h.writer.ClaimSummaryJob({ userId: h.userId }))!
      const rolloutId = "01900000-0000-7000-8000-00000000aaaa"
      yield* fixtureSql(h.dataDir, [
        {
          sql: "INSERT INTO rollouts(id,chat_id,fork_id,kind,status,role,request_class,created_at,updated_at) VALUES(?,?,?,'summarize','running','summarizer','background',1,1)",
          params: [rolloutId, chatId, main]
        },
        { sql: "UPDATE summarization_jobs SET rollout_id=? WHERE id=?", params: [rolloutId, running.id] }
      ])

      const before = yield* h.api.GetLcmState(at)
      assert.isAbove(before.layer.length, 0)
      assert.isAbove(before.failed.length, 0)
      const otherAt = { chatId, forkId: other, leafSlotId: otherLeaf }
      const otherBefore = yield* h.api.GetLcmState(otherAt)
      assert.isAbove(otherBefore.layer.length, 0)
      const [counted] = yield* fixtureSql(h.dataDir, [
        { sql: "SELECT count(*) AS n FROM summaries WHERE chat_id=?", params: [chatId] }
      ])
      const summaryCount = counted![0]!.n as number

      // The estimate covers the whole branch again, not only what the summaries leave.
      const usual = yield* h.api.GetLcmEnableOffer(at)
      const offer = yield* h.api.GetLcmEnableOffer({ ...at, reset: true })
      assert.isAbove(offer.fromScratch.tokens, usual.fromScratch.tokens)
      assert.isAbove(offer.fromScratch.l1Jobs, 0)
      assert.isNull(offer.imported)

      const backfill = yield* h.api.ResetSummaries({ ...at, approved: offer.fromScratch })
      assert.strictEqual(backfill?.state, "running")

      // This branch: nothing in use, nothing failed, the cursor back at the start.
      const after = yield* h.api.GetLcmState(at)
      assert.deepStrictEqual(after.layer, [])
      assert.deepStrictEqual(after.failed, [])
      assert.strictEqual(after.cursorDepth, -1)
      // Its old work ended without a result; the running attempt's rollout was stopped.
      const [old, rollout, fresh, kept] = yield* fixtureSql(h.dataDir, [
        {
          sql: `SELECT id,status,result_summary_id FROM summarization_jobs WHERE id IN (${queued.map(() => "?").join(",")})`,
          params: queued.map((j) => j.id)
        },
        { sql: "SELECT status FROM rollouts WHERE id=?", params: [rolloutId] },
        {
          sql: "SELECT first_slot_id FROM summarization_jobs WHERE chat_id=? AND fork_id=? AND status='pending' ORDER BY created_at,id",
          params: [chatId, main]
        },
        { sql: "SELECT count(*) AS n FROM summaries WHERE chat_id=?", params: [chatId] }
      ])
      assert.strictEqual(old!.length, queued.length)
      for (const job of old!) {
        assert.strictEqual(job.status, "complete")
        assert.isNull(job.result_summary_id)
      }
      assert.strictEqual(rollout![0]!.status, "interrupted")
      // Planned again from message 1.
      assert.strictEqual(fresh![0]!.first_slot_id, h.rows[0]!.slotId)
      // Nothing was deleted: the other branch still selects the same rows.
      assert.strictEqual(kept![0]!.n, summaryCount)
      const otherAfter = yield* h.api.GetLcmState(otherAt)
      assert.deepStrictEqual(
        otherAfter.layer.map((s) => [s.id, s.revisionId, s.fresh]),
        otherBefore.layer.map((s) => [s.id, s.revisionId, s.fresh])
      )
      assert.strictEqual(otherAfter.cursorDepth, otherBefore.cursorDepth)
      // The other branch has no new work over the messages it shares.
      const otherPlan = yield* h.reader.PlanSummaries({ userId: h.userId, ...otherAt, reason: "reply" })
      assert.notInclude(
        otherPlan.chunks.flatMap((c) => c.inputs.map((i) => i.slotId)),
        h.rows[0]!.slotId
      )

      // The backfill writes this branch's summaries again from the first message.
      yield* h.drain
      const rewritten = yield* h.api.GetLcmState(at)
      assert.isAbove(rewritten.layer.length, 0)
      assert.strictEqual(rewritten.layer[0]!.from, 1)
      for (const s of rewritten.layer)
        assert.notInclude(
          before.layer.map((b) => b.id),
          s.id
        )
      // Nor do the new ones replace the other branch's: they are this branch's rewrite.
      const otherFinal = yield* h.api.GetLcmState(otherAt)
      assert.deepStrictEqual(
        otherFinal.layer.map((s) => s.id),
        otherBefore.layer.map((s) => s.id)
      )
      // A branch made from this one afterwards starts with its new summaries.
      const later = (yield* h.writer.CreateFork({ userId: h.userId, chatId, fromForkId: main, atSlotId: leaf })).fork
        .id as ForkId
      const inherited = yield* h.api.GetLcmState({ chatId, forkId: later, leafSlotId: leaf })
      assert.deepStrictEqual(
        inherited.layer.map((s) => s.id),
        rewritten.layer.map((s) => s.id)
      )
    }).pipe(Effect.scoped),
  { timeout: 120_000 }
)
