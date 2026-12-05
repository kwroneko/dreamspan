// Enforcement of per-connection concurrency (`maxConcurrent`) and sliding-window rate limits
// (`rateLimit`) across every provider request path: stream, decide, model lists, OpenRouter
// endpoints, price feeds, and remote text/image token counting.
import type { Context as PiContext } from "@earendil-works/pi-ai"
import { assert, describe, it } from "@effect/vitest"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { ConnectionSettings, LimitScope, ModelId, RateLimit } from "@dreamspan/shared/providers.ts"
import { Effect, Fiber, Layer, Stream } from "effect"
import * as Database from "../src/db/Database.ts"
import * as Network from "../src/net/Network.ts"
import * as ProviderBuiltins from "../src/providers/builtins.ts"
import * as Providers from "../src/providers/Providers.ts"
import { makeSecrets, Secrets } from "../src/secrets.ts"
import { completionChunks, json, sse, startMockProvider } from "./support/mockProvider.ts"
import { tempDir } from "./support/tempDir.ts"
import { testWorkers } from "./support/bundles.ts"

const layer = () =>
  Providers.layer({
    retry: { maxRetries: 1, baseDelayMs: 5, maxDelayMs: 1_000 },
    priceTimerMs: 0
  }).pipe(
    Layer.provideMerge(Network.layer),
    Layer.provideMerge(ProviderBuiltins.layer),
    Layer.provideMerge(
      Database.layer({
        dataDir: tempDir("provider-concurrency"),
        readers: 1,
        allowNetworkFs: false,
        ...testWorkers
      })
    ),
    Layer.provideMerge(Layer.succeed(Secrets)(makeSecrets("concurrency test secret")))
  )

const mock = (handler: Parameters<typeof startMockProvider>[0]) =>
  Effect.acquireRelease(
    Effect.promise(() => startMockProvider(handler)),
    (server) => Effect.promise(() => server.close())
  )

const makeSettings = (
  baseUrl: string,
  extra: {
    readonly maxConcurrent?: number | null
    readonly maxConcurrentScope?: LimitScope
    readonly rateLimit?: RateLimit
    readonly priceEndpoint?: boolean
  } = {}
): ConnectionSettings => ({
  name: "Test",
  baseUrl,
  compat: {},
  cacheTtlS: null,
  maxConcurrent: extra.maxConcurrent ?? null,
  presetOverrideRefId: null,
  ...(extra.maxConcurrentScope || extra.rateLimit || extra.priceEndpoint
    ? {
        providerSettings: {
          ...(extra.maxConcurrentScope ? { maxConcurrentScope: extra.maxConcurrentScope } : {}),
          ...(extra.rateLimit ? { rateLimit: extra.rateLimit } : {}),
          ...(extra.priceEndpoint ? { priceEndpoint: extra.priceEndpoint } : {})
        }
      }
    : {})
})

const context: PiContext = {
  systemPrompt: "You are a narrator.",
  messages: [{ role: "user", content: "Hello.", timestamp: 1 }]
}

/** Tracks live overlap at the HTTP server boundary. */
const makeTracker = () => {
  let inFlight = 0
  let maxInFlight = 0
  const events: Array<{ readonly path: string; readonly kind: "start" | "end"; readonly at: number }> = []
  return {
    get inFlight() {
      return inFlight
    },
    get maxInFlight() {
      return maxInFlight
    },
    events,
    enter: (path: string) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      events.push({ path, kind: "start", at: Date.now() })
    },
    leave: (path: string) => {
      inFlight--
      events.push({ path, kind: "end", at: Date.now() })
    }
  }
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("per-connection concurrency and rate-limit enforcement", () => {
  it.live(
    "maxConcurrent = 1 serializes concurrent streams, refreshModels, and price feeds on the same connection",
    () =>
      Effect.gen(function* () {
        const tracker = makeTracker()
        const server = yield* mock(async (request, res) => {
          tracker.enter(request.path)
          try {
            await delay(60)
            if (request.path.endsWith("/models")) {
              json(res, 200, { data: [{ id: "m1" }] })
              return
            }
            if (request.path.endsWith("/v1/prices")) {
              json(res, 200, {
                object: "list",
                unit: "USD per 1M tokens",
                data: [{ id: "m1", input: 1, output: 2 }]
              })
              return
            }
            sse(res, completionChunks(["Ok."], { prompt_tokens: 10, completion_tokens: 2 }))
          } finally {
            tracker.leave(request.path)
          }
        })

        const writer = yield* Database.Writer
        const reader = yield* Database.Reader
        const providers = yield* Providers.Providers
        const userId = (yield* writer.EnsureUser({ handle: "ana", displayName: "Ana" })).id as UserId
        const connection = yield* providers.createConnection({
          userId,
          kind: "openai-chat",
          settings: makeSettings(`${server.url}/v1`, { maxConcurrent: 1, priceEndpoint: true }),
          apiKey: "k"
        })
        yield* providers.refreshModels(userId, connection.id)
        const [model] = yield* reader.ListModels({ userId, connectionId: connection.id, includeHidden: true })
        const modelId = model!.id as ModelId

        const runStream = () =>
          Stream.runCollect(
            providers.stream({
              userId,
              connectionId: connection.id,
              modelId,
              context,
              attribution: { purpose: "generation" }
            })
          )

        yield* Effect.all(
          [runStream(), runStream(), providers.refreshModels(userId, connection.id), providers.priceTimerRound],
          { concurrency: "unbounded" }
        )

        assert.strictEqual(
          tracker.maxInFlight,
          1,
          "at most 1 HTTP request may ever be in flight when maxConcurrent = 1"
        )
      }).pipe(Effect.scoped, Effect.provide(layer()))
  )

  it.live("maxConcurrent = 1 serializes System-One decide requests", () =>
    Effect.gen(function* () {
      const tracker = makeTracker()
      const server = yield* mock(async (request, res) => {
        tracker.enter(request.path)
        try {
          await delay(60)
          json(res, 200, {
            model: "jev-1",
            answers: { proceed: { value: true, confidence: 0.9 } },
            usage: { input_tokens: 12, output_tokens: 4 }
          })
        } finally {
          tracker.leave(request.path)
        }
      })

      const writer = yield* Database.Writer
      const providers = yield* Providers.Providers
      const userId = (yield* writer.EnsureUser({ handle: "ana", displayName: "Ana" })).id as UserId
      const connection = yield* providers.createConnection({
        userId,
        kind: "system-one",
        settings: makeSettings(`${server.url}/decisions`, { maxConcurrent: 1 }),
        apiKey: "k"
      })
      const model = yield* writer.AddUserModel({
        userId,
        connectionId: connection.id,
        key: "jev-1",
        overrides: {}
      })

      const runDecide = () =>
        providers.decide({
          userId,
          connectionId: connection.id,
          modelId: model.id as ModelId,
          state: { turn: 1 },
          questions: { proceed: { type: "noul", instructions: "Proceed?" } },
          attribution: { chatId: null, rolloutId: null }
        })

      const results = yield* Effect.all([runDecide(), runDecide(), runDecide()], { concurrency: "unbounded" })
      assert.strictEqual(results.length, 3)
      assert.strictEqual(tracker.maxInFlight, 1)
    }).pipe(Effect.scoped, Effect.provide(layer()))
  )

  it.live("maxConcurrent = 1 serializes remote countTextTokens and countImageTokens with active streams", () =>
    Effect.gen(function* () {
      const tracker = makeTracker()
      const server = yield* mock(async (request, res) => {
        tracker.enter(request.path)
        try {
          await delay(40)
          if (request.path.endsWith("/count_tokens")) {
            const body = (request.body ?? {}) as { messages?: Array<{ content?: unknown }> }
            const content = body.messages?.[0]?.content
            const hasImage = Array.isArray(content) && content.some((b) => (b as { type?: string }).type === "image")
            json(res, 200, { input_tokens: hasImage ? 120 : 10 })
            return
          }
          if (request.path.endsWith("/v1/models")) {
            json(res, 200, { data: [{ id: "claude-sonnet-4-5" }] })
            return
          }
          // Anthropic SSE
          res.writeHead(200, { "content-type": "text/event-stream" })
          res.write(
            `event: message_start\ndata: ${JSON.stringify({
              type: "message_start",
              message: {
                id: "msg_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-5",
                content: [],
                stop_reason: null,
                usage: { input_tokens: 10, output_tokens: 1 }
              }
            })}\n\n`
          )
          res.write(
            `event: content_block_start\ndata: ${JSON.stringify({
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" }
            })}\n\n`
          )
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "Hi." }
            })}\n\n`
          )
          res.write(
            `event: message_delta\ndata: ${JSON.stringify({
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 2 }
            })}\n\n`
          )
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`)
          res.end()
        } finally {
          tracker.leave(request.path)
        }
      })

      const writer = yield* Database.Writer
      const providers = yield* Providers.Providers
      const userId = (yield* writer.EnsureUser({ handle: "ana", displayName: "Ana" })).id as UserId
      const connection = yield* providers.createConnection({
        userId,
        provider: "anthropic",
        kind: "anthropic",
        settings: makeSettings(server.url, { maxConcurrent: 1 }),
        apiKey: "sk-ant-test"
      })
      const model = yield* writer.AddUserModel({
        userId,
        connectionId: connection.id,
        key: "claude-sonnet-4-5",
        overrides: {}
      })

      const dummyEncode = () => Effect.succeed([1])

      // Remote text counting internally fans out with concurrency: 2, and here we run TWO
      // countTextTokens + countImageTokens + stream concurrently on the SAME connection.
      yield* Effect.all(
        [
          Stream.runCollect(
            providers.stream({
              userId,
              connectionId: connection.id,
              modelId: model.id as ModelId,
              context,
              attribution: { purpose: "generation" }
            })
          ),
          providers.countTextTokens({
            userId,
            connectionId: connection.id,
            modelKey: "claude-sonnet-4-5",
            texts: ["alpha", "beta", "gamma"],
            encode: dummyEncode,
            via: connection.id
          }),
          providers.countTextTokens({
            userId,
            connectionId: connection.id,
            modelKey: "claude-sonnet-4-5",
            texts: ["delta", "epsilon"],
            encode: dummyEncode,
            via: connection.id
          }),
          providers.countImageTokens({
            userId,
            connectionId: connection.id,
            modelKey: "claude-sonnet-4-5",
            image: { data: "AAAA", mimeType: "image/png" },
            detail: "auto",
            via: connection.id
          })
        ],
        { concurrency: "unbounded" }
      )

      assert.strictEqual(
        tracker.maxInFlight,
        1,
        "remote text/image counting and streaming must never exceed maxConcurrent = 1"
      )
    }).pipe(Effect.scoped, Effect.provide(layer()))
  )

  it.live("maxConcurrent = 1 keeps OpenRouter's background ensureEndpoints from overlapping with stream", () =>
    Effect.gen(function* () {
      const tracker = makeTracker()
      const server = yield* mock(async (request, res) => {
        tracker.enter(request.path)
        try {
          await delay(60)
          if (request.path.endsWith("/endpoints")) {
            json(res, 200, {
              data: {
                endpoints: [
                  {
                    tag: "together",
                    provider_name: "Together",
                    context_length: 32_000,
                    pricing: { prompt: "0.000001", completion: "0.000002" }
                  }
                ]
              }
            })
            return
          }
          sse(res, completionChunks(["Ok."], { prompt_tokens: 10, completion_tokens: 2 }))
        } finally {
          tracker.leave(request.path)
        }
      })

      const writer = yield* Database.Writer
      const providers = yield* Providers.Providers
      const userId = (yield* writer.EnsureUser({ handle: "ana", displayName: "Ana" })).id as UserId
      const connection = yield* providers.createConnection({
        userId,
        provider: "openrouter",
        kind: "openrouter",
        settings: makeSettings(`${server.url}/api/v1`, { maxConcurrent: 1 }),
        apiKey: "or-key"
      })
      const model = yield* writer.AddUserModel({
        userId,
        connectionId: connection.id,
        key: "vendor/storyteller",
        overrides: { settings: { routing: { only: ["together"] } } }
      })

      yield* Stream.runCollect(
        providers.stream({
          userId,
          connectionId: connection.id,
          modelId: model.id as ModelId,
          context,
          attribution: { purpose: "generation" }
        })
      )
      // Give the detached ensureEndpoints fiber a moment to finish after the stream releases the slot.
      yield* Effect.sleep("200 millis")

      const paths = tracker.events.filter((e) => e.kind === "start").map((e) => e.path)
      assert.isTrue(
        paths.some((p) => p.endsWith("/endpoints")),
        "ensureEndpoints should still complete after stream"
      )
      assert.strictEqual(tracker.maxInFlight, 1, "ensureEndpoints must not overlap with stream when maxConcurrent = 1")
    }).pipe(Effect.scoped, Effect.provide(layer()))
  )

  it.live("rateLimit queues requests across stream and listModels to respect the rolling window", () =>
    Effect.gen(function* () {
      const requestTimes: Array<number> = []
      const server = yield* mock((request, res) => {
        requestTimes.push(Date.now())
        if (request.path.endsWith("/models")) return json(res, 200, { data: [{ id: "m1" }] })
        sse(res, completionChunks(["Ok."], { prompt_tokens: 10, completion_tokens: 2 }))
      })

      const writer = yield* Database.Writer
      const providers = yield* Providers.Providers
      const userId = (yield* writer.EnsureUser({ handle: "ana", displayName: "Ana" })).id as UserId
      const connection = yield* providers.createConnection({
        userId,
        kind: "openai-chat",
        settings: makeSettings(`${server.url}/v1`, { rateLimit: { requests: 2, windowS: 1 } }),
        apiKey: "k"
      })
      assert.deepStrictEqual(connection.providerSettings.rateLimit, { requests: 2, windowS: 1 })
      const model = yield* writer.AddUserModel({
        userId,
        connectionId: connection.id,
        key: "m1",
        overrides: {}
      })

      const runStream = () =>
        Stream.runCollect(
          providers.stream({
            userId,
            connectionId: connection.id,
            modelId: model.id as ModelId,
            context,
            attribution: { purpose: "generation" }
          })
        )

      // 3 total requests (2 streams + 1 refreshModels) under a 2 requests / 1 second rate limit.
      yield* Effect.all([runStream(), runStream(), providers.refreshModels(userId, connection.id)], {
        concurrency: "unbounded"
      })

      assert.strictEqual(requestTimes.length, 3)
      const gap = requestTimes[2]! - requestTimes[0]!
      assert.isAtLeast(gap, 900, `3rd request should be queued until the 1s window rolls over (gap was ${gap}ms)`)
    }).pipe(Effect.scoped, Effect.provide(layer()))
  )

  it.live("syncLimits immediately unblocks queued requests when maxConcurrent is cleared", () =>
    Effect.gen(function* () {
      let releaseFirst!: () => void
      const firstHolding = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      let chatCalls = 0
      let secondReachedServer = false
      const server = yield* mock(async (request, res) => {
        if (request.path.endsWith("/models")) return json(res, 200, { data: [{ id: "m1" }] })
        chatCalls++
        if (chatCalls === 1) {
          await firstHolding
        } else {
          secondReachedServer = true
        }
        sse(res, completionChunks(["Ok."], { prompt_tokens: 10, completion_tokens: 2 }))
      })

      const writer = yield* Database.Writer
      const providers = yield* Providers.Providers
      const userId = (yield* writer.EnsureUser({ handle: "ana", displayName: "Ana" })).id as UserId
      const connection = yield* providers.createConnection({
        userId,
        kind: "openai-chat",
        settings: makeSettings(`${server.url}/v1`, { maxConcurrent: 1 }),
        apiKey: "k"
      })
      const model = yield* writer.AddUserModel({
        userId,
        connectionId: connection.id,
        key: "m1",
        overrides: {}
      })

      const runStream = () =>
        Stream.runCollect(
          providers.stream({
            userId,
            connectionId: connection.id,
            modelId: model.id as ModelId,
            context,
            attribution: { purpose: "generation" }
          })
        )

      const f1 = yield* Effect.forkChild(runStream())
      yield* Effect.sleep("50 millis")
      const f2 = yield* Effect.forkChild(runStream())
      yield* Effect.sleep("50 millis")
      assert.isFalse(secondReachedServer, "2nd request should be queued behind 1st while maxConcurrent = 1")

      // Clear maxConcurrent and sync limits live: f2 must start and finish while f1 is still held!
      const updated = yield* writer.UpdateConnection({
        userId,
        connectionId: connection.id,
        expectedRowVersion: connection.rowVersion,
        settings: makeSettings(`${server.url}/v1`, { maxConcurrent: null })
      })
      yield* providers.syncLimits(updated)
      yield* Fiber.join(f2)
      assert.isTrue(secondReachedServer, "2nd request should immediately proceed after clearing maxConcurrent")

      releaseFirst()
      yield* Fiber.join(f1)
    }).pipe(Effect.scoped, Effect.provide(layer()))
  )

  it.live(
    "inference-only scope leaves refreshModels and price feeds unblocked while maxConcurrent = 1 and rateLimit cap streams",
    () =>
      Effect.gen(function* () {
        let releaseStream!: () => void
        const holdStream = new Promise<void>((resolve) => {
          releaseStream = resolve
        })
        let modelsWhileStreaming = false
        let pricesWhileStreaming = false
        let streamActive = false
        const server = yield* mock(async (request, res) => {
          if (request.path.endsWith("/models")) {
            if (streamActive) modelsWhileStreaming = true
            json(res, 200, { data: [{ id: "m1" }] })
            return
          }
          if (request.path.endsWith("/v1/prices")) {
            if (streamActive) pricesWhileStreaming = true
            json(res, 200, { object: "list", unit: "USD per 1M tokens", data: [{ id: "m1", input: 1, output: 2 }] })
            return
          }
          streamActive = true
          try {
            await holdStream
            sse(res, completionChunks(["Ok."], { prompt_tokens: 10, completion_tokens: 2 }))
          } finally {
            streamActive = false
          }
        })

        const writer = yield* Database.Writer
        const providers = yield* Providers.Providers
        const userId = (yield* writer.EnsureUser({ handle: "ana", displayName: "Ana" })).id as UserId
        const connection = yield* providers.createConnection({
          userId,
          kind: "openai-chat",
          settings: makeSettings(`${server.url}/v1`, {
            maxConcurrent: 1,
            maxConcurrentScope: "inference",
            rateLimit: { requests: 1, windowS: 60, scope: "inference" },
            priceEndpoint: true
          }),
          apiKey: "k"
        })
        const model = yield* writer.AddUserModel({
          userId,
          connectionId: connection.id,
          key: "m1",
          overrides: {}
        })

        const fStream = yield* Effect.forkChild(
          Stream.runCollect(
            providers.stream({
              userId,
              connectionId: connection.id,
              modelId: model.id as ModelId,
              context,
              attribution: { purpose: "generation" }
            })
          )
        )
        yield* Effect.sleep("50 millis")

        // Even though 1 stream is holding maxConcurrent=1 and has spent the 1/60s inference rate limit,
        // refreshModels + price feed complete immediately while the stream is still open!
        yield* providers.refreshModels(userId, connection.id)
        assert.isTrue(modelsWhileStreaming, "refreshModels must run concurrently when scope is inference")
        assert.isTrue(pricesWhileStreaming, "price feed must run concurrently when scope is inference")

        releaseStream()
        yield* Fiber.join(fStream)
      }).pipe(Effect.scoped, Effect.provide(layer()))
  )
})
