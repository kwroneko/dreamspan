// Migration 0040_summary_swipes on a realistic shape (spec/LCM-SWIPES.md §10): every branch shows
// exactly the text it showed before, and plans exactly the work it planned before. The data is
// written by the pipeline (redos of a level 1 and of the condensation over it, an edit, a pick, in
// three branches), turned back into the shape it had before 0040, read in every branch, grouped
// by the migration's own statement, and read again. Synthetic data only.
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import type { ForkId } from "@dreamspan/shared/chat.ts"
import type { Summary } from "@dreamspan/shared/lcm.ts"
import { summarySwipesMigration } from "../src/db/migrationSummarySwipes.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"

/** The triggers 0040 added or recreated, and those freezing revisions and overrides: dropped while the data is reshaped. */
const guards = [
  "summaries_immutable",
  "summary_revisions_immutable",
  "summaries_swipe_group",
  "summary_revisions_amends",
  "fork_overrides_summary_swipe",
  "fork_overrides_summary_swipe_update",
  "fork_overrides_summary_replace",
  "fork_overrides_summary_replace_update",
  "fork_overrides_go_with_chat",
  "fork_overrides_identity_fixed"
]

lcmTest(
  "0040 keeps every branch's summaries, texts, freshness and plan as they were",
  (server) =>
    Effect.gen(function* () {
      let written = 0
      const h = yield* lcmHarness(server, { messages: 8, summarizer: () => ({ text: `Summary ${++written}.` }) })
      const main = h.chat.currentForkId! as ForkId
      const leaf = h.rows.at(-1)!.slotId
      // X over messages 1-2, Q over 3-4, P condensing both.
      yield* h.enqueue(0, 1)
      yield* h.enqueue(2, 3)
      yield* h.drain
      const ids = () =>
        Effect.map(
          fixtureSql(
            h.dataDir,
            [{ sql: "SELECT id FROM summaries WHERE chat_id=? ORDER BY rowid", params: [h.chat.id] }],
            { readOnly: true }
          ),
          ([rows]) => rows!.map((r) => r.id as Summary["id"])
        )
      const [x, q] = yield* ids()
      yield* h.writer.EnqueueCondensations({
        userId: h.userId,
        chatId: h.chat.id,
        leafSlotId: leaf,
        requestClass: "interactive",
        jobs: [{ level: 2, children: [x!, q!], target: 100, eager: false }]
      })
      yield* h.drain
      const fork = (from: ForkId) =>
        Effect.map(
          h.writer.CreateFork({ userId: h.userId, chatId: h.chat.id, fromForkId: from, atSlotId: leaf }),
          (made) => made.fork.id as ForkId
        )
      const summary = (forkId: ForkId, id: Summary["id"]) =>
        h.reader.GetSummary({ userId: h.userId, forkId, summaryId: id })
      // A branch made before any redo.
      const before = yield* fork(main)
      // In the main branch X is written again, and the condensation over it after it.
      yield* h.writer.SetSummaryRerun({
        userId: h.userId,
        chatId: h.chat.id,
        forkId: main,
        target: { _tag: "Summary", summaryId: x! },
        requested: true
      })
      for (let pass = 0; pass < 4; pass++) {
        yield* h.summarizer.planNow(
          { userId: h.userId, chatId: h.chat.id, leafSlotId: leaf, forkId: main },
          pass ? "completion" : "reply"
        )
        if (!(yield* h.drain).length) break
      }
      // A branch made after the redos, which goes back to X's first text.
      const after = yield* fork(main)
      const firstOfX = (yield* summary(after, x!)).revisionId
      yield* h.api.SelectSummaryRevision({
        summaryId: x!,
        forkId: after,
        revisionId: firstOfX,
        expectedRowVersion: (yield* summary(after, x!)).rowVersion
      })
      // The early branch edits Q.
      yield* h.api.EditSummary({
        summaryId: q!,
        forkId: before,
        content: "Mine.",
        expectedRowVersion: (yield* summary(before, q!)).rowVersion,
        commitDraft: null
      })
      const all = yield* ids()
      assert.isAtLeast(all.length, 5, "the redos wrote rows of their own")

      const forks = [main, before, after]
      const read = Effect.forEach(forks, (forkId) =>
        Effect.gen(function* () {
          const state = yield* h.api.GetLcmState({ chatId: h.chat.id, forkId, leafSlotId: leaf })
          const summaries = yield* Effect.forEach(all, (id) =>
            Effect.map(summary(forkId, id), (s) => [s.id, s.revisionId, s.content, s.fresh, s.status] as const)
          )
          const plan = yield* h.reader.PlanSummaries({ userId: h.userId, chatId: h.chat.id, leafSlotId: leaf, forkId })
          return {
            layer: state.layer.map((s) => [s.id, s.revisionId, s.content, s.fresh, s.status] as const),
            summaries,
            plan: [plan.chunks.length, plan.refresh, plan.condensations, plan.flagged]
          }
        })
      )

      // Back to the shape before 0040: no groups, no pins, no amendments; a branch's pick is the
      // choice the old "Use" wrote (`summary_choice`); a redo's own pick in the main branch was
      // never written then (its row took over by freshness).
      const saved = yield* fixtureSql(h.dataDir, [
        {
          sql: `SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND name IN (SELECT value FROM json_each(?))`,
          params: [JSON.stringify(guards)]
        }
      ])
      const triggers = saved[0]! as Array<{ name: string; sql: string }>
      assert.lengthOf(triggers, guards.length)
      yield* fixtureSql(h.dataDir, [
        ...triggers.map((t) => ({ sql: `DROP TRIGGER ${t.name}` })),
        { sql: "UPDATE summaries SET swipe_of=NULL, swipe_pinned=0 WHERE chat_id=?", params: [h.chat.id] },
        { sql: "UPDATE summary_revisions SET amends_revision_id=NULL" },
        {
          sql: `DELETE FROM fork_overrides WHERE chat_id=? AND (kind='summary_replace' OR (kind='summary_swipe' AND fork_id=?))`,
          params: [h.chat.id, main]
        },
        {
          sql: "UPDATE fork_overrides SET kind='summary_choice' WHERE chat_id=? AND kind='summary_swipe'",
          params: [h.chat.id]
        }
      ])
      const legacy = yield* read
      // The legacy shape reads as a real one: the redo took over in the main branch, the later
      // branch went back to X's first text, the early branch shows its edit.
      const texts = legacy.map((branch) => branch.layer.map((s) => s[2]))
      assert.notDeepEqual(texts[0], texts[1])
      // The later branch reads X as it picked it: fresh there, replaced in the main branch.
      assert.notDeepEqual(legacy[0]!.summaries, legacy[2]!.summaries)
      assert.include(
        legacy[1]!.summaries.map((s) => s[2]),
        "Mine."
      )
      assert.notInclude(
        legacy[0]!.summaries.map((s) => s[2]),
        "Mine."
      )

      // 0040's grouping, as it ran, then its triggers back.
      const grouping = summarySwipesMigration.find((s) => s.trimStart().startsWith("WITH RECURSIVE"))!
      yield* fixtureSql(h.dataDir, [{ sql: grouping }, ...triggers.map((t) => ({ sql: t.sql }))])
      const [grouped] = yield* fixtureSql(
        h.dataDir,
        [{ sql: "SELECT count(*) AS n FROM summaries WHERE chat_id=? AND swipe_of IS NOT NULL", params: [h.chat.id] }],
        { readOnly: true }
      )
      assert.isAtLeast(Number(grouped![0]!.n), 2, "X's redo and P's redo joined their groups")

      assert.deepStrictEqual(yield* read, legacy)
    }),
  { timeout: 120_000 }
)
