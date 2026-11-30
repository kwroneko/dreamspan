// A summary's request in the request inspector's shape (GetSummaryRunContext): the same messages
// the loopback provider received, with the reply inspector's usage, and the summary's own facts.
// Synthetic chat and provider only.
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { summaryResponseParts } from "../src/db/inspectorReads.ts"
import { lcmHarness, lcmTest, requestsTo } from "./support/lcmHarness.ts"

it("a stored summary response reads as its parts: reasoning, text, a tool call, an error", () => {
  const stored = JSON.stringify({
    content: [
      { type: "thinking", thinking: "Weighing the opening." },
      { type: "text", text: "Synthetic text." },
      { type: "toolCall", id: "call-1", name: "write_summary", arguments: { text: "Synthetic." } }
    ],
    stopReason: "toolUse",
    error: "synthetic failure"
  })
  assert.deepStrictEqual(summaryResponseParts(stored), {
    parts: [
      { kind: "reasoning", text: "Weighing the opening." },
      { kind: "text", text: "Synthetic text." },
      { kind: "tool", text: JSON.stringify({ text: "Synthetic." }, null, 2), name: "write_summary" }
    ],
    error: "synthetic failure"
  })
  assert.deepStrictEqual(summaryResponseParts("not an envelope"), {
    parts: [{ kind: "text", text: "not an envelope" }],
    error: null
  })
})

lcmTest(
  "a summary's request reads as the inspector shows a reply's, with its range, response and asked length",
  (server) =>
    Effect.gen(function* () {
      const h = yield* lcmHarness(server, { summarizer: () => ({ text: "Synthetic summary of the opening." }) })
      yield* h.api.ChangeGenerationDefaults({ change: { summarizer: h.primary } })
      yield* h.enqueue(0, 1)
      yield* h.runNext
      const state = yield* h.api.GetLcmState({ chatId: h.chat.id, leafSlotId: h.rows.at(-1)!.slotId })
      const made = state.layer.find((s) => s.firstSlotId === h.rows[0]!.slotId)
      assert.isDefined(made)
      const run = yield* h.api.GetSummaryRunContext({ summaryId: made!.id })
      assert.strictEqual(run.chatId, h.chat.id)
      assert.strictEqual(run.capture, "captured")
      // Exactly what went out, in order: the instruction last.
      const sent = requestsTo(h.mock, "primary-model").at(-1)!.body as { messages: Array<{ content: unknown }> }
      assert.strictEqual(run.messages.length, sent.messages.length)
      assert.isTrue(run.messages.every((m) => m.tokens > 0 && m.sources !== undefined))
      assert.isTrue(run.messages.at(-1)!.sources.some((s) => s.kind === "assembler" || s.label.length > 0))
      assert.isAbove(run.messageTokens ?? 0, 0)
      // The reply inspector's usage, per attempt, with why it ended.
      assert.strictEqual(run.requests.length, 1)
      assert.strictEqual(run.requests[0]!.status, "complete")
      assert.strictEqual(run.requests[0]!.finishReason, "stop")
      // Only a summary's.
      assert.strictEqual(run.summary.summaryId, made!.id)
      assert.isNull(run.summary.revisionId)
      assert.deepStrictEqual([run.summary.level, run.summary.from, run.summary.to, run.summary.parts], [1, 1, 2, 0])
      // As the model named itself in its reply.
      assert.strictEqual(run.summary.model, "served-model")
      assert.isAbove(run.summary.target ?? 0, 0)
      assert.isAbove(run.summary.clipTokens ?? 0, 0)
      assert.strictEqual(run.summary.attempts, 1)
      assert.deepStrictEqual(
        run.summary.responses.map((r) => [r.requestId, r.parts, r.error]),
        [[run.requests[0]!.id, [{ kind: "text", text: "Synthetic summary of the opening." }], null]]
      )
      // One revision's request reads the same rollout.
      const revision = yield* h.api.GetSummaryRunContext({ summaryId: made!.id, revisionId: made!.revisionId })
      assert.strictEqual(revision.summary.revisionId, made!.revisionId)
      assert.deepStrictEqual(revision.messages, run.messages)
    }).pipe(Effect.scoped)
)
