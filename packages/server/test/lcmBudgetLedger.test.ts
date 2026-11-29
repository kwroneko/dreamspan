import { assert } from "@effect/vitest"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { LlmRequestId } from "@dreamspan/shared/usage.ts"
import { Effect } from "effect"
import { lcmHarness, type lcmServer, lcmTest } from "./support/lcmHarness.ts"
import { summaryJob } from "./support/lcmFixtures.ts"

lcmTest("atomic admission counts concurrent reservations, reconciles usage and retains crash exposure", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 1 })
    const leaf = h.rows[0]!.slotId
    yield* h.writer.EnableLcm({
      userId: h.userId,
      chatId: h.chat.id,
      leafSlotId: leaf,
      choice: "scratch",
      approved: { jobs: 1, tokens: 100, cost: 1, currency: "USD" }
    })
    const job = yield* summaryJob(h.dataDir, h.chat.id, leaf, leaf)
    const open = (tokens: number, cost: number, summary = true) =>
      Effect.gen(function* () {
        const id = uuidv7() as LlmRequestId
        const allowed = yield* h.writer.OpenLlmRequest({
          userId: h.userId,
          request: {
            id,
            connectionId: h.connection.id,
            modelId: h.primary.model,
            chatId: h.chat.id,
            rolloutId: summary ? job.rolloutId : null,
            versionId: null,
            purpose: "decision",
            api: "openai-completions",
            provider: "openai",
            modelKey: "primary-model",
            startedAt: Date.now(),
            reservation: { tokens, cost, currency: "USD" }
          }
        })
        return { id, allowed }
      })
    const [first, second] = yield* Effect.all([open(70, 0.7), open(70, 0.7)], { concurrency: 2 })
    assert.isTrue(first.allowed)
    assert.isTrue(second.allowed)
    assert.isFalse(
      (yield* open(20, 0.2)).allowed,
      "nothing completed, but the running requests already reserve 140/150 tokens and $1.40/$1.50"
    )
    assert.strictEqual((yield* h.reader.GetBackfill({ userId: h.userId, chatId: h.chat.id }))!.state, "capped")
    yield* h.writer.CloseLlmRequest({
      userId: h.userId,
      request: {
        id: first.id,
        status: "complete",
        endedAt: Date.now(),
        firstTokenAt: null,
        responseModel: null,
        upstream: null,
        counts: { inputUncached: 10, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 10, reasoning: null },
        usageSource: "reported",
        rawUsage: null,
        reportedCost: null,
        cost: { amount: 0.2, currency: "USD", formula: "fixture" },
        error: null
      }
    })
    yield* h.writer.InterruptRunningLlmRequests()
    const recovered = yield* h.reader.GetBackfill({ userId: h.userId, chatId: h.chat.id })
    assert.closeTo(recovered!.spentCost!, 0.9, 1e-12)
    assert.strictEqual(
      recovered!.spentTokens,
      90,
      "the interrupted request may have been billed; its reservation survives"
    )
    assert.isTrue((yield* open(10000, 100, false)).allowed, "a narrator decision in the same chat has its own budget")
    yield* h.writer.InterruptRunningLlmRequests()
    const isolated = yield* h.reader.GetBackfill({ userId: h.userId, chatId: h.chat.id })
    assert.closeTo(isolated!.spentCost!, 0.9, 1e-12)
    assert.strictEqual(isolated!.spentTokens, 90)
  }).pipe(Effect.scoped)
)

/** The bound rates a backfill is approved at, per token, and the same prices as a request sees them. */
const RATES = { input: 3e-6, output: 15e-6, request: 0, currency: "USD" }

/** A backfill of four requests estimated at 100 tokens and $1 each: the cap is 600 tokens and $6. */
const fourJobs = (server: ReturnType<typeof lcmServer>) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 1 })
    const leaf = h.rows[0]!.slotId
    yield* h.writer.EnableLcm({
      userId: h.userId,
      chatId: h.chat.id,
      leafSlotId: leaf,
      choice: "scratch",
      approved: { jobs: 4, tokens: 400, cost: 4, currency: "USD", rates: RATES }
    })
    return { h, job: yield* summaryJob(h.dataDir, h.chat.id, leaf, leaf) }
  })

lcmTest("requests in flight count the estimate's share per request, and settled ones their usage", (server) =>
  Effect.gen(function* () {
    const { h, job } = yield* fourJobs(server)
    // Each reserves its whole output limit, as a request at high reasoning effort does.
    const open = Effect.gen(function* () {
      const id = uuidv7() as LlmRequestId
      const allowed = yield* h.writer.OpenLlmRequest({
        userId: h.userId,
        request: {
          id,
          connectionId: h.connection.id,
          modelId: h.primary.model,
          chatId: h.chat.id,
          rolloutId: job.rolloutId,
          versionId: null,
          purpose: "summarize",
          api: "openai-completions",
          provider: "openai",
          modelKey: "primary-model",
          startedAt: Date.now(),
          reservation: { tokens: 5000, cost: 50, currency: "USD", rates: RATES }
        }
      })
      return { id, allowed }
    })
    const first = yield* open
    assert.isTrue(first.allowed, "the first request of a run is never held when its estimate fits")
    assert.isTrue((yield* open).allowed)
    assert.isTrue((yield* open).allowed)
    yield* h.writer.CloseLlmRequest({
      userId: h.userId,
      request: {
        id: first.id,
        status: "complete",
        endedAt: Date.now(),
        firstTokenAt: null,
        responseModel: null,
        upstream: null,
        counts: { inputUncached: 10, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 10, reasoning: 5 },
        usageSource: "reported",
        rawUsage: null,
        reportedCost: null,
        cost: { amount: 0.2, currency: "USD", formula: "fixture" },
        error: null
      }
    })
    const settled = yield* h.reader.GetBackfill({ userId: h.userId, chatId: h.chat.id })
    assert.strictEqual(settled!.spentTokens, 20, "a settled request counts its usage, not its reservation")
    // 20 spent and two in flight at 100: three more fit (520 of 600), a fourth would pass the cap.
    for (let i = 0; i < 3; i++) assert.isTrue((yield* open).allowed, `request ${i + 4} fits`)
    assert.isFalse((yield* open).allowed, "20 spent and five in flight at 100 each leave no room for 100 more")
    assert.strictEqual((yield* h.reader.GetBackfill({ userId: h.userId, chatId: h.chat.id }))!.state, "capped")
  }).pipe(Effect.scoped)
)

lcmTest("a request priced dearer than the approved estimate counts its share at its own prices", (server) =>
  Effect.gen(function* () {
    const { h, job } = yield* fourJobs(server)
    const open = (rates: typeof RATES | null, cost = 50) =>
      Effect.gen(function* () {
        const allowed = yield* h.writer.OpenLlmRequest({
          userId: h.userId,
          request: {
            id: uuidv7() as LlmRequestId,
            connectionId: h.connection.id,
            modelId: h.primary.model,
            chatId: h.chat.id,
            rolloutId: job.rolloutId,
            versionId: null,
            purpose: "summarize",
            api: "openai-completions",
            provider: "openai",
            modelKey: "primary-model",
            startedAt: Date.now(),
            reservation: { tokens: 5000, cost, currency: "USD", rates }
          }
        })
        return allowed
      })
    // Output now costs three times as much: each request counts $3 of its share, so two fit $6.
    const dearer = { ...RATES, output: RATES.output * 3 }
    assert.isTrue(yield* open(dearer))
    assert.isTrue(yield* open(dearer))
    assert.isFalse(yield* open(dearer), "two in flight at $3 leave no room for a third under $6")
    const capped = yield* h.reader.GetBackfill({ userId: h.userId, chatId: h.chat.id })
    assert.strictEqual(capped!.state, "capped")
  }).pipe(Effect.scoped)
)

for (const [why, rates] of [
  ["unknown", null],
  ["in another currency", { ...RATES, currency: "EUR" }],
  ["with a fee that was free", { ...RATES, request: 0.01 }]
] as const)
  lcmTest(`prices ${why} count the reservation, not the approved share`, (server) =>
    Effect.gen(function* () {
      const { h, job } = yield* fourJobs(server)
      const allowed = yield* h.writer.OpenLlmRequest({
        userId: h.userId,
        request: {
          id: uuidv7() as LlmRequestId,
          connectionId: h.connection.id,
          modelId: h.primary.model,
          chatId: h.chat.id,
          rolloutId: job.rolloutId,
          versionId: null,
          purpose: "summarize",
          api: "openai-completions",
          provider: "openai",
          modelKey: "primary-model",
          startedAt: Date.now(),
          reservation: { tokens: 5000, cost: 50, currency: "USD", rates }
        }
      })
      assert.isFalse(allowed, "a $50 reservation is past the $6 cap")
    }).pipe(Effect.scoped)
  )
