// The backfill estimate's arithmetic (spec/LCM.md §2.11) apart from any chat: the worked
// example of the spec, and the rules it follows from the planner.
import { assert, describe, it } from "@effect/vitest"
import { backfillSeconds, estimateBackfill } from "../src/lcm/backfill.ts"
import { MAX_CHUNK_SLOTS } from "../src/db/lcmLimits.ts"

/** 750k tokens before the window, and the window (three quarters of 120k) after them. */
const story = {
  tokens: 840_000,
  messages: 3360,
  // The old window of 120,000: kept down to half, triggered above three quarters.
  recentTarget: 60_000,
  recentMax: 120_000,
  layerMax: 30_000,
  prefix: 6000,
  layer: 0,
  leafInput: 4000,
  leafTarget: 600,
  fanout: 5,
  condenseTarget: 800,
  cached: true,
  cacheWrites: false
}

describe("estimateBackfill", () => {
  it("matches the worked example: a 750k-token story is about 190 summaries and a quarter as many condensations", () => {
    const totals = estimateBackfill(story)
    // The spec's figures are rounded: 188 + 46 jobs, 0.95M uncached, 2.4M cached, 0.15M returned.
    assert.closeTo(totals.l1Jobs, 188, 25)
    assert.closeTo(totals.condensations, 46, 10)
    assert.closeTo(totals.uncachedInput, 950_000, 250_000)
    assert.closeTo(totals.cachedInput, 2_400_000, 700_000)
    assert.closeTo(totals.output, 150_000, 20_000)
  })

  it("without a cache everything is sent afresh, about the story times the layer and the prefix", () => {
    const totals = estimateBackfill({ ...story, cached: false })
    assert.strictEqual(totals.cachedInput, 0)
    assert.closeTo(totals.uncachedInput, 3_400_000, 700_000)
  })

  it("summarizes nothing while the window is under its trigger, and keeps the newest half", () => {
    assert.strictEqual(estimateBackfill({ ...story, tokens: 80_000, messages: 320 }).l1Jobs, 0)
    const some = estimateBackfill({ ...story, tokens: 100_000, messages: 400 })
    assert.isAbove(some.l1Jobs, 0)
    // The window ends under its trigger: what is summarized is at least the excess over it.
    assert.isAtLeast(some.summarized, 100_000 - 120_000 * 0.75)
    assert.isAtMost(some.summarized, 100_000 - 120_000 * 0.5)
  })

  it("uses the usual summary length across the maximum and the older-history length at two full chunks", () => {
    const input = {
      ...story,
      messages: 100,
      recentTarget: 12_000,
      recentMax: 20_000,
      leafInput: 8000,
      backlogInput: 32_000,
      backlogTarget: 2400
    }
    const outputs = (tokens: number) => estimateBackfill({ ...input, tokens }).plannedRequests.map((r) => r.output)
    assert.deepStrictEqual(outputs(19_999), [])
    assert.deepStrictEqual(outputs(20_000), [600])
    assert.deepStrictEqual(outputs(27_999), [600])
    assert.deepStrictEqual(outputs(28_000), [2400])
    // After a large chunk, leave a short remainder for the next round.
    assert.deepStrictEqual(outputs(48_000), [2400])
    assert.strictEqual(estimateBackfill({ ...input, tokens: 19_500, triggerFraction: 0.9 }).l1Jobs, 1)
  })

  it("charges cache writes for the prefix and the summaries added, where the price has them", () => {
    const priced = estimateBackfill({ ...story, cacheWrites: true })
    const free = estimateBackfill(story)
    assert.isAbove(priced.cacheWrite, story.prefix)
    assert.isBelow(priced.uncachedInput, free.uncachedInput)
    assert.strictEqual(priced.cachedInput, free.cachedInput)
  })

  it("costs more the more the story has, and a smaller window needs more passes", () => {
    const small = estimateBackfill({ ...story, tokens: 200_000, messages: 800 })
    const large = estimateBackfill(story)
    assert.isBelow(small.uncachedInput, large.uncachedInput)
    assert.isBelow(small.l1Jobs, large.l1Jobs)
  })

  it("takes its duration from the model's speed, and none without a history", () => {
    const totals = estimateBackfill(story)
    assert.isNull(backfillSeconds(totals, null))
    const seconds = backfillSeconds(totals, { latencyS: 2, tokensPerSecond: 50 })!
    assert.closeTo(seconds, totals.requests * 2 + totals.output / 50, 1)
    // About one to two hours for the example, one request at a time.
    assert.isAbove(seconds, 1800)
  })

  it("includes the planner's slot limit when messages are short", () => {
    // One token a message: a chunk ends at the slot limit long before its tokens.
    const totals = estimateBackfill({ ...story, tokens: 400_000, messages: 400_000 })
    assert.isAtLeast(totals.l1Jobs, Math.ceil(totals.summarized / MAX_CHUNK_SLOTS))
  })

  it("cuts older history into backlog chunks, and only the last stretch before the kept part into the band's", () => {
    const steady = estimateBackfill(story)
    const wide = estimateBackfill({ ...story, backlogInput: 32_000, backlogTarget: 2400 })
    // 780k before the kept 60k: about 24 chunks of 32k, against about 190 of 4k.
    assert.closeTo(wide.l1Jobs, 25, 3)
    assert.isBelow(wide.l1Jobs * 5, steady.l1Jobs)
    // Both end with recent messages between their target and the trigger.
    assert.isAtLeast(wide.summarized, story.tokens - 90_000)
    assert.isAtMost(wide.summarized, story.tokens - 60_000)
    const outputs = wide.plannedRequests.map((r) => r.output)
    // Backlog summaries ask for the longer length; the work as a whole is far fewer requests.
    assert.isAbove(outputs.filter((o) => o === 2400).length, 20)
    assert.isBelow(wide.requests, steady.requests / 4)
    // A chat whose stretch before the kept part is less than one band chunk uses the band chunk alone.
    const small = { ...story, tokens: 95_000, messages: 380, leafInput: 40_000 }
    assert.deepStrictEqual(
      estimateBackfill({ ...small, backlogInput: 50_000, backlogTarget: 2400 }).plannedRequests,
      estimateBackfill(small).plannedRequests
    )
  })

  it("condenses as the planner does: a pass's condensations run after its chunks, over the layer up to their parts", () => {
    // Eight chunks in two passes of four, condensed three at a time.
    const totals = estimateBackfill({
      ...story,
      tokens: 7000,
      messages: 50,
      recentTarget: 1500,
      recentMax: 3000,
      layerMax: 100_000,
      prefix: 40,
      leafInput: 600,
      leafTarget: 100,
      fanout: 3,
      condenseTarget: 150
    })
    assert.deepStrictEqual(
      totals.plannedRequests.map((r) => r.output),
      [100, 100, 100, 100, 100, 100, 100, 100, 150, 150]
    )
    // The layer grows through the second pass: each summary request reads one summary more.
    const reads = totals.plannedRequests.map((r) => r.cachedInput)
    for (let n = 2; n < 8; n++) assert.isAbove(reads[n]!, reads[n - 1]!)
    // The first condensation sends the layer up to its three parts, all of them read back; the
    // second follows the first one's summary, so it reads only the prefix.
    assert.isBelow(reads[8]!, reads[7]!)
    assert.closeTo(reads[8]!, reads[4]!, 1)
    assert.strictEqual(reads[9], 40)
  })

  it("counts a reasoning model's expected thinking as output of every request, and leaves input alone", () => {
    const plain = estimateBackfill(story)
    const thinking = estimateBackfill({ ...story, thinking: 2048 })
    assert.strictEqual(plain.thinking, 0)
    assert.strictEqual(thinking.thinking, thinking.requests * 2048)
    assert.strictEqual(thinking.output, plain.output + thinking.requests * 2048)
    assert.strictEqual(thinking.uncachedInput, plain.uncachedInput)
    assert.strictEqual(thinking.cachedInput, plain.cachedInput)
    for (const [at, r] of thinking.plannedRequests.entries()) {
      assert.strictEqual(r.thinking, 2048)
      assert.strictEqual(r.output, plain.plannedRequests[at]!.output + 2048)
    }
    // The duration includes the thinking the model writes.
    const speed = { latencyS: 2, tokensPerSecond: 50 }
    assert.isAbove(backfillSeconds(thinking, speed)!, backfillSeconds(plain, speed)!)
  })

  it("handles an empty chat and a missing window", () => {
    assert.strictEqual(estimateBackfill({ ...story, tokens: 0, messages: 0 }).l1Jobs, 0)
    assert.strictEqual(estimateBackfill({ ...story, recentTarget: 0, recentMax: 0 }).l1Jobs, 0)
  })
})
