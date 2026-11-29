// A backfill with a reasoning model at high effort (ARCHITECTURE §16, Enabling and backfill):
// every summary request reserves its whole output limit, thinking room included, but thinks far
// less. The estimate counts the expected thinking as output, priced at the output rate, and the
// cap follows actual spending, so the work is not held until it has really spent 150% of it.
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { environment } from "./support/backfillReview.ts"
import { PAIRS_8K, lcmTest } from "./support/lcmHarness.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { completionChunks, sse } from "./support/mockProvider.ts"
import { THINKING_TOKENS } from "../src/lcm/request.ts"

const flat = (x: unknown) =>
  typeof x === "string" ? x : ((x ?? []) as Array<{ text?: string }>).map((p) => p.text ?? "").join("")

const THOUGHT = 1000
const PRICE = { input: 1, output: 4, cacheRead: 0.1 }

lcmTest("a high-effort backfill that thinks 1,000 tokens a request is held only by actual spending", (server) =>
  Effect.gen(function* () {
    const h = yield* environment(
      server,
      ["Bob - thinking"],
      (req, res) => {
        const ms = req.body?.messages as Array<{ content: unknown }>
        const n = flat(ms.at(-1)?.content).includes("Condense the last") ? 150 : 100
        sse(
          res,
          completionChunks(["Summary. ".padEnd(n * 4, "s")], {
            prompt_tokens: ms.reduce((s, m) => s + Math.ceil(flat(m.content).length / 4) + 3, 0),
            completion_tokens: n + THOUGHT,
            completion_tokens_details: { reasoning_tokens: THOUGHT }
          })
        )
      },
      { hidden: 20, visible: 12 },
      undefined,
      {
        overrides: {
          context: 200_000,
          maxOutput: 64_000,
          reasoning: true,
          settings: { samplers: { openai_max_context: 200_000, openai_max_tokens: 512, reasoning_effort: "high" } }
        },
        knobs: PAIRS_8K
      }
    )
    const p = yield* h.prepare("Bob - thinking")
    const args = { chatId: p.chatId, leafSlotId: p.leaf }

    // --- The estimate: a default share of the high-effort room per request, as output.
    const offer = (yield* h.api.GetLcmEnableOffer(args)).fromScratch
    const requests = offer.l1Jobs + offer.condensations
    assert.isAbove(requests, 1)
    const guess = THINKING_TOKENS.high / 8
    assert.strictEqual(offer.thinking, requests * guess)
    assert.isFalse(offer.thinkingMeasured)
    assert.strictEqual(offer.output - offer.thinking!, offer.l1Jobs * 100 + offer.condensations * 150)
    for (const r of offer.plannedRequests!) assert.strictEqual(r.thinking, guess)
    // Thinking is priced at the output rate.
    const priced = offer.plannedRequests!.reduce(
      (n, r) => n + (r.uncachedInput * PRICE.input + r.cachedInput * PRICE.cacheRead + r.output * PRICE.output) / 1e6,
      0
    )
    assert.closeTo(offer.cost!.amount, priced, 1e-9)

    // --- The work, approved exactly as estimated.
    yield* h.api.EnableLcm({ ...args, choice: "scratch", approved: offer })
    yield* h.settle(p.chatId, p.leaf)
    const state = yield* h.api.GetLcmBackfill(args)
    assert.strictEqual(state?.state, "done", "never held: actual spending stays under the cap")
    const ledger = (yield* h.ledger(p.chatId)).filter((r) => r.status === "complete")
    assert.isAbove(ledger.length, 0)
    for (const r of ledger) assert.strictEqual(r.counts.reasoning, THOUGHT)

    // Counting each request's reservation, as admission did before, would have held the work
    // early: some request's worst case on top of what was spent before it passes the cap.
    const [rows] = yield* fixtureSql(
      h.config.dataDir,
      [
        {
          sql: "SELECT reserved_tokens AS reserved, input_uncached + coalesce(cache_read, 0) + output AS used FROM llm_requests WHERE chat_id = ? AND purpose IN ('summarize', 'condense') ORDER BY started_at, id",
          params: [p.chatId]
        }
      ],
      { readOnly: true }
    )
    const cap = Math.ceil((offer.uncachedInput + offer.cachedInput + offer.cacheWrite + offer.output) * 1.5)
    let spent = 0
    let wouldHold = false
    for (const row of rows!) {
      const reserved = Number(row["reserved"])
      assert.isAbove(reserved, THINKING_TOKENS.high, "each request reserves the high-effort thinking room")
      if (spent + reserved > cap) wouldHold = true
      spent += Number(row["used"])
    }
    assert.isTrue(wouldHold, "the fixture is one the worst-case count would have held")
    assert.isAtMost(spent, cap)

    // --- Once summaries are measured, the estimate uses their average thinking.
    const again = (yield* h.api.GetLcmEnableOffer({ ...args, reset: true })).fromScratch
    assert.isTrue(again.thinkingMeasured)
    assert.strictEqual(again.thinking, (again.l1Jobs + again.condensations) * THOUGHT)
  }).pipe(Effect.scoped)
)
