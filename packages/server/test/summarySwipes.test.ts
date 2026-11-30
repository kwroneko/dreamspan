// Summary swipes (spec/LCM-SWIPES.md): a summary's versions behave as a message's swipes. A new
// swipe, a pick, an edit or an amendment in one branch never changes another branch's layer;
// Reset retires a branch's summaries, not their swipes; a repair adds a swipe and never
// replaces text the user wrote. Synthetic data only.
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import type { ForkId } from "@dreamspan/shared/chat.ts"
import type { LcmSummary } from "@dreamspan/shared/lcm.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"

/** A chat of 8 messages whose first two are summarized in its first branch, with helpers per branch. */
const summarized = (server: Parameters<typeof lcmHarness>[0]) =>
  Effect.gen(function* () {
    let written = 0
    const h = yield* lcmHarness(server, { messages: 8, summarizer: () => ({ text: `Summary ${++written}.` }) })
    const main = h.chat.currentForkId! as ForkId
    yield* h.enqueue(0, 1)
    yield* h.drain
    const leaf = h.rows.at(-1)!.slotId
    const shown = (forkId: ForkId) =>
      Effect.map(h.api.GetLcmState({ chatId: h.chat.id, forkId, leafSlotId: leaf }), (state): LcmSummary =>
        state.layer.find((s) => s.from === 1)!
      )
    const fork = (from: ForkId) =>
      Effect.map(
        h.writer.CreateFork({ userId: h.userId, chatId: h.chat.id, fromForkId: from, atSlotId: leaf }),
        (made) => made.fork.id as ForkId
      )
    /** Asks for a new swipe in `forkId` and answers it as that branch's next reply does. */
    const newSwipe = (forkId: ForkId) =>
      Effect.gen(function* () {
        const summary = yield* shown(forkId)
        yield* h.api.SetSummaryRerun({
          chatId: h.chat.id,
          forkId,
          target: { _tag: "Summary", summaryId: summary.id },
          requested: true
        })
        yield* h.summarizer.planNow({ userId: h.userId, chatId: h.chat.id, leafSlotId: leaf, forkId }, "reply")
        yield* h.drain
      })
    const pick = (forkId: ForkId, number: number) =>
      Effect.gen(function* () {
        const summary = yield* shown(forkId)
        const swipes = yield* h.api.ListSummarySwipes({ summaryId: summary.id, forkId })
        yield* h.api.SelectSummaryRevision({
          summaryId: summary.id,
          forkId,
          revisionId: swipes[number - 1]!.swipeId,
          expectedRowVersion: summary.rowVersion
        })
      })
    const edit = (forkId: ForkId, content: string) =>
      Effect.gen(function* () {
        const summary = yield* shown(forkId)
        yield* h.api.EditSummary({
          summaryId: summary.id,
          forkId,
          content,
          expectedRowVersion: summary.rowVersion,
          commitDraft: null
        })
      })
    const view = (forkId: ForkId) => Effect.map(shown(forkId), (s) => [s.content, s.swipeNumber, s.swipeCount] as const)
    return { h, main, leaf, shown, fork, newSwipe, pick, edit, view }
  })

lcmTest("a new swipe and a pick in one branch leave another branch's layer as it was", (server) =>
  Effect.gen(function* () {
    const t = yield* summarized(server)
    const sibling = yield* t.fork(t.main)
    yield* t.newSwipe(t.main)
    assert.deepEqual(yield* t.view(t.main), ["Summary 2.", 2, 2])
    // The swipe is the summary's, so the sibling counts it, but keeps showing what it showed.
    assert.deepEqual(yield* t.view(sibling), ["Summary 1.", 1, 2])
    // A branch made from the main one afterwards inherits its pick.
    const later = yield* t.fork(t.main)
    assert.deepEqual(yield* t.view(later), ["Summary 2.", 2, 2])
    // Picks stay in their branch, in both directions.
    yield* t.pick(sibling, 2)
    assert.deepEqual(yield* t.view(sibling), ["Summary 2.", 2, 2])
    yield* t.pick(t.main, 1)
    assert.deepEqual(yield* t.view(t.main), ["Summary 1.", 1, 2])
    assert.deepEqual(yield* t.view(sibling), ["Summary 2.", 2, 2])
    assert.deepEqual(yield* t.view(later), ["Summary 2.", 2, 2])
    // Swiping back is free: the first swipe is as fresh as before, and nothing was planned.
    assert.isTrue((yield* t.shown(t.main)).fresh)
    const swipes = yield* t.h.api.ListSummarySwipes({ summaryId: (yield* t.shown(t.main)).id, forkId: t.main })
    assert.deepEqual(
      swipes.map((w) => [w.number, w.content, w.origin, w.selected]),
      [
        [1, "Summary 1.", "generated", true],
        [2, "Summary 2.", "generated", false]
      ]
    )
    // Each swipe has its own generation and its row's figures.
    assert.isString(swipes[0]!.rolloutId)
    assert.notStrictEqual(swipes[0]!.rolloutId, swipes[1]!.rolloutId)
    assert.isAbove(swipes[1]!.inputTokens ?? 0, 0)
  })
)

lcmTest("a new swipe taken up by the reply reads as on its way in its branch until it lands", (server) =>
  Effect.gen(function* () {
    const t = yield* summarized(server)
    const sibling = yield* t.fork(t.main)
    const summary = yield* t.shown(t.main)
    yield* t.h.api.SetSummaryRerun({
      chatId: t.h.chat.id,
      forkId: t.main,
      target: { _tag: "Summary", summaryId: summary.id },
      requested: true
    })
    assert.deepEqual([(yield* t.shown(t.main)).rerun, (yield* t.shown(t.main)).newSwipe], [true, undefined])
    // The reply's pass takes the ask up: the ask is gone, the job is queued, and the summary says so.
    yield* t.h.summarizer.planNow(
      { userId: t.h.userId, chatId: t.h.chat.id, leafSlotId: t.leaf, forkId: t.main },
      "reply"
    )
    const queued = yield* t.shown(t.main)
    assert.deepEqual([queued.rerun, queued.newSwipe], [false, "pending"])
    // Only in the branch that asked; the coverage read says the same.
    assert.isUndefined((yield* t.shown(sibling)).newSwipe)
    const coverage = yield* t.h.api.GetLcmCoverage({
      chatId: t.h.chat.id,
      forkId: t.main,
      leafSlotId: t.leaf,
      fromDepth: 0,
      toDepth: 7
    })
    assert.strictEqual(coverage.summaries.find((s) => s.id === queued.id)?.newSwipe, "pending")
    // Each swipe is listed with the one shown marked, before and after it lands.
    const listed = yield* t.h.api.ListSummarySwipes({ summaryId: queued.id, forkId: t.main })
    assert.deepEqual(
      listed.map((w) => w.selected),
      [true]
    )
    yield* t.h.drain
    const landed = yield* t.shown(t.main)
    assert.deepEqual(
      [landed.content, landed.swipeNumber, landed.swipeCount, landed.newSwipe],
      ["Summary 2.", 2, 2, undefined]
    )
  })
)

lcmTest("an edit makes a new swipe of a model's text and amends the user's own, per branch", (server) =>
  Effect.gen(function* () {
    const t = yield* summarized(server)
    const before = yield* t.fork(t.main)
    yield* t.edit(t.main, "Mine.")
    assert.deepEqual(yield* t.view(t.main), ["Mine.", 2, 2])
    assert.deepEqual(yield* t.view(before), ["Summary 1.", 1, 2])
    // Editing the user's swipe amends it: no new swipe.
    yield* t.edit(t.main, "Mine, amended.")
    assert.deepEqual(yield* t.view(t.main), ["Mine, amended.", 2, 2])
    const listed = yield* t.h.api.ListSummarySwipes({ summaryId: (yield* t.shown(t.main)).id, forkId: t.main })
    assert.deepEqual(
      listed.map((w) => [w.content, w.origin, w.amended]),
      [
        ["Summary 1.", "generated", false],
        ["Mine, amended.", "user", true]
      ]
    )
    // Swiping away and back keeps the amendment in this branch.
    yield* t.pick(t.main, 1)
    yield* t.pick(t.main, 2)
    assert.deepEqual(yield* t.view(t.main), ["Mine, amended.", 2, 2])
    // Another branch picking the user's swipe gets it as it was written, not this branch's amendment.
    yield* t.pick(before, 2)
    assert.deepEqual(yield* t.view(before), ["Mine.", 2, 2])
    // An edit never makes a summary fresh or stale: it keeps the inputs of the swipe it came from.
    assert.isTrue((yield* t.shown(t.main)).fresh)
  })
)

lcmTest("Reset retires the branch's summaries and their swipes, and the other branch keeps them", (server) =>
  Effect.gen(function* () {
    const t = yield* summarized(server)
    yield* t.newSwipe(t.main)
    const other = yield* t.fork(t.main)
    const at = { chatId: t.h.chat.id, forkId: t.main, leafSlotId: t.leaf }
    const offer = yield* t.h.api.GetLcmEnableOffer({ ...at, reset: true })
    yield* t.h.api.ResetSummaries({ ...at, approved: offer.fromScratch })
    const state = yield* t.h.api.GetLcmState(at)
    assert.isFalse(state.layer.some((s) => s.from === 1 && s.to === 2))
    assert.deepEqual(yield* t.view(other), ["Summary 2.", 2, 2])
  })
)

lcmTest("a repair adds a swipe, and never replaces text the user wrote", (server) =>
  Effect.gen(function* () {
    const t = yield* summarized(server)
    const sibling = yield* t.fork(t.main)
    const first = t.h.rows[0]!
    const changeInput = (content: string) =>
      t.h.api.EditVersion({
        slotId: first.slotId,
        forkId: t.main,
        sourceVersionId: first.version.id,
        content,
        expectedRowVersion: 1
      })
    yield* changeInput("Changed input.")
    assert.isFalse((yield* t.shown(t.main)).fresh)
    yield* t.h.summarizer.planNow(
      { userId: t.h.userId, chatId: t.h.chat.id, leafSlotId: t.leaf, forkId: t.main },
      "reply"
    )
    yield* t.h.drain
    // The repair is a new swipe, picked here because this branch showed the swipe it replaced.
    assert.deepEqual(yield* t.view(t.main), ["Summary 2.", 2, 2])
    assert.isTrue((yield* t.shown(t.main)).fresh)
    // The sibling never saw the edit: its summary stays fresh and its own.
    assert.deepEqual(yield* t.view(sibling), ["Summary 1.", 1, 2])
    assert.isTrue((yield* t.shown(sibling)).fresh)
    // Swiping back shows the old swipe, stale against the changed message.
    yield* t.pick(t.main, 1)
    assert.isFalse((yield* t.shown(t.main)).fresh)
    // The user writes their own; a change to the messages then flags it, and no repair runs.
    yield* t.pick(t.main, 2)
    yield* t.edit(t.main, "My own summary.")
    const second = t.h.rows[1]!
    yield* t.h.api.EditVersion({
      slotId: second.slotId,
      forkId: t.main,
      sourceVersionId: second.version.id,
      content: "Changed again.",
      expectedRowVersion: 1
    })
    const jobs = yield* t.h.summarizer.planNow(
      { userId: t.h.userId, chatId: t.h.chat.id, leafSlotId: t.leaf, forkId: t.main },
      "reply"
    )
    yield* t.h.drain
    assert.isFalse(jobs.some((j) => j.level === 1 && j.firstSlotId === first.slotId))
    const kept = yield* t.shown(t.main)
    assert.deepEqual([kept.content, kept.swipeNumber, kept.swipeCount, kept.fresh], ["My own summary.", 3, 3, false])
  })
)

lcmTest(
  "a Search and replace keeps its text on the swipe it changed, through swipes away and back, until undone",
  (server) =>
    Effect.gen(function* () {
      const t = yield* summarized(server)
      yield* t.newSwipe(t.main)
      const sibling = yield* t.fork(t.main)
      const shown = yield* t.shown(t.main)
      const applied = yield* t.h.writer.ApplyHistoryEdits({
        userId: t.h.userId,
        title: "Rename",
        applications: [
          {
            chatId: t.h.chat.id,
            forkId: t.main,
            summariesIncluded: true,
            edits: [
              {
                kind: "summary_revision",
                targetId: shown.id,
                beforeId: shown.revisionId,
                before: shown.content!,
                after: "Summary 2, replaced."
              }
            ]
          }
        ]
      })
      assert.deepEqual(yield* t.view(t.main), ["Summary 2, replaced.", 2, 2])
      // The change is to the text of swipe 2, not a swipe: it stays when the branch swipes away and back.
      yield* t.pick(t.main, 1)
      const listed = yield* t.h.api.ListSummarySwipes({ summaryId: (yield* t.shown(t.main)).id, forkId: t.main })
      assert.deepEqual(
        listed.map((w) => w.content),
        ["Summary 1.", "Summary 2, replaced."]
      )
      yield* t.pick(t.main, 2)
      assert.deepEqual(yield* t.view(t.main), ["Summary 2, replaced.", 2, 2])
      // Another branch keeps the text it had.
      assert.deepEqual(yield* t.view(sibling), ["Summary 2.", 2, 2])
      yield* t.pick(sibling, 1)
      yield* t.pick(sibling, 2)
      assert.deepEqual(yield* t.view(sibling), ["Summary 2.", 2, 2])
      // Undo restores the swipe's own text, also after swiping away and back.
      yield* t.h.writer.UndoHistoryEdit({
        userId: t.h.userId,
        chatId: t.h.chat.id,
        forkId: t.main,
        changesetId: applied.changesetIds[0]!
      })
      assert.deepEqual(yield* t.view(t.main), ["Summary 2.", 2, 2])
      yield* t.pick(t.main, 1)
      yield* t.pick(t.main, 2)
      assert.deepEqual(yield* t.view(t.main), ["Summary 2.", 2, 2])
    })
)
