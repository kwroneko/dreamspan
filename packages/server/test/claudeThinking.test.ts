import { ProviderRegistry } from "../src/providers/registry.ts"
// The thinking request per Claude model family (providers/claudeThinking.ts), as the wire bytes
// show it: a model pi-ai's catalog doesn't list, marked as reasoning, gets adaptive thinking and
// `output_config.effort` where Anthropic refuses budgets, and budgets where those are all a model
// takes. Scripted provider only; nothing reaches Anthropic.
import { assert, describe, it } from "@effect/vitest"
import type { Context as PiContext, ThinkingLevel } from "@earendil-works/pi-ai"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { ConnectionSettings, ModelOverrides } from "@dreamspan/shared/providers.ts"
import { Effect, Layer, Stream } from "effect"
import * as Database from "../src/db/Database.ts"
import * as Network from "../src/net/Network.ts"
import * as ProviderBuiltins from "../src/providers/builtins.ts"
import {
  claudeAlwaysOnThinking,
  claudeBoundThinking,
  claudeCompactionMaxTokens,
  claudeDefaultEffort,
  claudeThinkingDefaults,
  claudeThinkingForm,
  mapClaudeThinkingLevelToEffort,
  THINKING_TOKEN_COUNT_BETA
} from "../src/providers/claudeThinking.ts"
import { markWireSources, wireContext } from "../src/assembler/wire.ts"
import { bedrockKind } from "../src/providers/bedrock.ts"
import { cacheIdentity } from "../src/providers/cacheIdentity.ts"
import { baseModelId, piModelCatalog } from "../src/providers/contextCatalog.ts"
import { classify } from "../src/providers/errors.ts"
import { vertexKind } from "../src/providers/vertex.ts"
import * as Providers from "../src/providers/Providers.ts"
import { makeSecrets, Secrets } from "../src/secrets.ts"
import { anthropicSse, startMockProvider } from "./support/mockProvider.ts"
import { tempDir } from "./support/tempDir.ts"
import { testWorkers } from "./support/bundles.ts"

const layer = () =>
  Providers.layer({ retry: { maxRetries: 0, baseDelayMs: 5, maxDelayMs: 100 } }).pipe(
    Layer.provideMerge(Network.layer),
    Layer.provideMerge(ProviderBuiltins.layer),
    Layer.provideMerge(
      Database.layer({ dataDir: tempDir("claude-thinking"), readers: 1, allowNetworkFs: false, ...testWorkers })
    ),
    Layer.provideMerge(Layer.succeed(Secrets)(makeSecrets("a server secret for tests")))
  )

const settings = (baseUrl: string): ConnectionSettings => ({
  name: "Test",
  baseUrl,
  compat: {},
  cacheTtlS: null,
  maxConcurrent: null,
  presetOverrideRefId: null
})

const context: PiContext = {
  systemPrompt: "You are the narrator.",
  messages: [{ role: "user", content: "The harbor at dusk.", timestamp: 1 }]
}

const reply = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "m",
      content: [],
      stop_reason: null,
      usage: { input_tokens: 5, output_tokens: 1 }
    }
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Calm." } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
  { type: "message_stop" }
]

type Body = { thinking?: Record<string, unknown>; output_config?: Record<string, unknown>; max_tokens?: number }

/** The body the app sends for `key`, marked as reasoning (or as `overrides` say), at `reasoning`. */
const bodyFor = (
  key: string,
  reasoning: ThinkingLevel | undefined,
  overrides: ModelOverrides = { reasoning: true },
  maxTokens?: number
) =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.promise(() => startMockProvider((_request, res) => anthropicSse(res, reply))),
      (s) => Effect.promise(() => s.close())
    )
    const writer = yield* Database.Writer
    const providers = yield* Providers.Providers
    const userId = (yield* writer.EnsureUser({ handle: "ana", displayName: "Ana" })).id as UserId
    const connection = yield* providers.createConnection({
      userId,
      kind: "anthropic",
      settings: settings(server.url),
      apiKey: "sk-ant-made-up-for-tests-0000"
    })
    const model = yield* writer.AddUserModel({ userId, connectionId: connection.id, key, overrides })
    const events = yield* Stream.runCollect(
      providers.stream({
        userId,
        connectionId: connection.id,
        modelId: model.id,
        context,
        options: { ...(reasoning ? { reasoning } : {}), ...(maxTokens === undefined ? {} : { maxTokens }) },
        attribution: { purpose: "generation" }
      })
    )
    assert.strictEqual(events.at(-1)?.type, "done")
    return server.requests().find((r) => r.path.startsWith("/v1/messages"))!.body as unknown as Body
  }).pipe(Effect.scoped)

describe("the thinking request per Claude family", () => {
  it("requires a matching prefix unless a Claude family is known to allow arbitrary history", () => {
    assert.isTrue(claudeBoundThinking("application-inference-profile"))
    assert.isTrue(claudeBoundThinking("application-inference-profile", "us.anthropic.claude-opus-5-5-v1:0"))
    assert.isFalse(claudeBoundThinking("application-inference-profile", "claude-sonnet-4-6"))
    assert.isTrue(claudeBoundThinking("claude-opus-5-6", "claude-opus-5"))
    assert.isFalse(claudeBoundThinking("claude-3-5-sonnet-20241022"))
    assert.isTrue(claudeBoundThinking("claude-future-6"))
  })

  it("reads the family and version from direct, Bedrock and Vertex ids", () => {
    const cases: ReadonlyArray<readonly [string, ReturnType<typeof claudeThinkingForm>]> = [
      ["claude-fable-5-2", "adaptive-only"],
      ["claude-mythos-5-1", "adaptive-only"],
      ["claude-opus-5-5", "adaptive-only"],
      ["claude-opus-4-8", "adaptive-only"],
      ["claude-opus-4-7", "adaptive-only"],
      ["claude-opus-4-6", "adaptive"],
      ["claude-opus-4-5-20251101", null],
      ["claude-opus-4-20250514", null],
      ["claude-sonnet-5-5", "adaptive-only"],
      ["claude-sonnet-5", "adaptive-only"],
      ["claude-sonnet-4-6", "adaptive"],
      ["claude-sonnet-4-5-20250929", null],
      ["claude-haiku-5-5", "adaptive-only"],
      ["claude-haiku-4-5-20251001", null],
      ["claude-3-5-sonnet-20241022", null],
      ["us.anthropic.claude-opus-5-5-v1:0", "adaptive-only"],
      ["anthropic.claude-haiku-4-5-20251001-v1:0", null],
      ["claude-fable-5-2@20261001", "adaptive-only"],
      ["gpt-5.4", null],
      ["claude-future-6", "adaptive-only"],
      ["claude-sonnet-4-7", "adaptive-only"],
      ["claude-opus-4-20250514", null],
      ["claude-mythos-preview", "adaptive"]
    ]
    for (const [key, form] of cases) assert.strictEqual(claudeThinkingForm(key), form, key)
    assert.isNull(claudeThinkingDefaults("openai-completions", "anthropic/claude-fable-5.2"))
    // Sampling parameters are refused on the adaptive-only models: pi-ai then leaves temperature out.
    assert.strictEqual(
      claudeThinkingDefaults("anthropic-messages", "claude-fable-5-2")?.compat.supportsTemperature,
      false
    )
    assert.isUndefined(claudeThinkingDefaults("anthropic-messages", "claude-opus-4-6")?.compat.supportsTemperature)
  })

  for (const [key, level, effort] of [
    ["claude-fable-5-2", "medium", "medium"],
    ["claude-haiku-5-5", "xhigh", "xhigh"],
    ["claude-sonnet-5-5", "minimal", "low"],
    ["us.anthropic.claude-opus-5-5-v1:0", "max", "max"]
  ] as const)
    it.live(`${key} at ${level}: adaptive thinking, effort ${effort}, no budget`, () =>
      Effect.gen(function* () {
        const body = yield* bodyFor(key, level)
        assert.deepStrictEqual(body.thinking, { type: "adaptive", display: "summarized" })
        assert.deepStrictEqual(body.output_config, { effort })
      }).pipe(Effect.provide(layer()))
    )

  it.live(
    "an always-on adaptive model with no effort chosen sends display summarized without forcing effort or disabled",
    () =>
      Effect.gen(function* () {
        const body = yield* bodyFor("claude-fable-5-2", undefined)
        assert.deepStrictEqual(body.thinking, { type: "adaptive", display: "summarized" })
        assert.isUndefined(body.output_config)
      }).pipe(Effect.provide(layer()))
  )

  it.live(
    "Claude 5.6 supports default summarized display, configurable omitted display, token count beta gating, 400 fallback with caching and outputBudget, aborted omitted accounting, and schema_enforcement_failed",
    () =>
      Effect.gen(function* () {
        let mode: "normal" | "reject-generic-beta" | "error-mid-thinking" | "schema-failed" = "normal"
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((request, res) => {
              const beta = String(request.headers["anthropic-beta"] ?? "")
              if (mode === "reject-generic-beta" && beta.includes(THINKING_TOKEN_COUNT_BETA)) {
                res.writeHead(400, { "content-type": "application/json" })
                res.end(
                  JSON.stringify({
                    type: "error",
                    error: { type: "invalid_request_error", message: "invalid beta flag" }
                  })
                )
                return
              }
              if (mode === "error-mid-thinking") {
                anthropicSse(res, [
                  {
                    type: "message_start",
                    message: {
                      id: "msg_err_think",
                      type: "message",
                      role: "assistant",
                      model: "claude-opus-5-6",
                      content: [],
                      stop_reason: null,
                      usage: { input_tokens: 10, output_tokens: 1 }
                    }
                  },
                  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
                  {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "thinking_delta", thinking: "", estimated_tokens: 4000 }
                  },
                  { type: "error", error: { type: "overloaded_error", message: "Overloaded mid-thinking" } }
                ])
                return
              }
              if (mode === "schema-failed") {
                anthropicSse(res, [
                  {
                    type: "message_start",
                    message: {
                      id: "msg_schema",
                      type: "message",
                      role: "assistant",
                      model: "claude-opus-5-6",
                      content: [],
                      stop_reason: null,
                      usage: { input_tokens: 20, output_tokens: 1 }
                    }
                  },
                  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
                  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
                  { type: "content_block_stop", index: 0 },
                  {
                    type: "message_delta",
                    delta: { stop_reason: "schema_enforcement_failed" },
                    usage: { output_tokens: 400 }
                  },
                  { type: "message_stop" }
                ])
                return
              }
              anthropicSse(res, [
                {
                  type: "message_start",
                  message: {
                    id: "msg_56",
                    type: "message",
                    role: "assistant",
                    model: "claude-opus-5-6",
                    content: [],
                    stop_reason: null,
                    usage: { input_tokens: 10, output_tokens: 1 }
                  }
                },
                { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
                // 1 Hz empty keepalives carrying estimated_tokens increments
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "thinking_delta", thinking: "", estimated_tokens: 128 }
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "thinking_delta", thinking: "", estimated_tokens: 256 }
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "signature_delta", signature: "sig-56-omitted" }
                },
                { type: "content_block_stop", index: 0 },
                { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
                { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Steady." } },
                { type: "content_block_stop", index: 1 },
                { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 400 } },
                { type: "message_stop" }
              ])
            })
          ),
          (s) => Effect.promise(() => s.close())
        )
        const writer = yield* Database.Writer
        const reader = yield* Database.Reader
        const providers = yield* Providers.Providers
        const userId = (yield* writer.EnsureUser({ handle: "ana", displayName: "Ana" })).id as UserId
        const connection = yield* providers.createConnection({
          userId,
          kind: "anthropic",
          settings: settings(server.url),
          apiKey: "sk-ant-made-up-for-tests-0000"
        })
        const model = yield* writer.AddUserModel({
          userId,
          connectionId: connection.id,
          key: "claude-opus-5-6",
          overrides: { reasoning: true }
        })
        const defaultEvents = yield* Stream.runCollect(
          providers.stream({
            userId,
            connectionId: connection.id,
            modelId: model.id,
            context,
            attribution: { purpose: "generation" }
          })
        )
        const defaultReq = server.requests().at(-1)!
        assert.deepStrictEqual((defaultReq.body as unknown as Body).thinking, {
          type: "adaptive",
          display: "summarized"
        })
        assert.isUndefined((defaultReq.body as unknown as Body).output_config)
        assert.include(String(defaultReq.headers["anthropic-beta"] ?? ""), THINKING_TOKEN_COUNT_BETA)
        assert.deepStrictEqual(
          defaultEvents.flatMap((e) => (e.type === "thinking-tokens" ? [e.tokens] : [])),
          [128, 384]
        )
        assert.deepStrictEqual(
          defaultEvents.flatMap((e) => (e.type === "thinking" ? [e.delta] : [])),
          []
        )

        // Older adaptive models on default `summarized` do not send the beta (Anthropic omits counts there).
        const olderModel = yield* writer.AddUserModel({
          userId,
          connectionId: connection.id,
          key: "claude-opus-5-5",
          overrides: { reasoning: true }
        })
        yield* Stream.runCollect(
          providers.stream({
            userId,
            connectionId: connection.id,
            modelId: olderModel.id,
            context,
            options: { reasoning: "medium" },
            attribution: { purpose: "generation" }
          })
        )
        assert.notInclude(String(server.requests().at(-1)!.headers["anthropic-beta"] ?? ""), THINKING_TOKEN_COUNT_BETA)

        // Explicit `omitted` override + generic "invalid beta flag" 400 fallback even with outputBudget,
        // remembered so the subsequent request avoids a second 400 round trip.
        const omittedModel = yield* writer.AddUserModel({
          userId,
          connectionId: connection.id,
          key: "claude-sonnet-5-6",
          overrides: { reasoning: true, settings: { thinkingDisplay: "omitted" } }
        })
        mode = "reject-generic-beta"
        const beforeRetry = server.requests().length
        const retryEvents = yield* Stream.runCollect(
          providers.stream({
            userId,
            connectionId: connection.id,
            modelId: omittedModel.id,
            context,
            options: { reasoning: "high", outputBudget: { remaining: 2000 } },
            attribution: { purpose: "generation" }
          })
        )
        assert.strictEqual(retryEvents.at(-1)?.type, "done")
        const reqs = server.requests().slice(beforeRetry)
        assert.lengthOf(reqs, 2)
        assert.include(String(reqs[0]!.headers["anthropic-beta"] ?? ""), THINKING_TOKEN_COUNT_BETA)
        assert.notInclude(String(reqs[1]!.headers["anthropic-beta"] ?? ""), THINKING_TOKEN_COUNT_BETA)
        assert.deepStrictEqual((reqs[1]!.body as unknown as Body).thinking, {
          type: "adaptive",
          display: "omitted"
        })
        assert.deepStrictEqual((reqs[1]!.body as unknown as Body).output_config, { effort: "high" })
        // Second call remembers the beta rejection and succeeds in 1 request.
        const beforeCached = server.requests().length
        const cachedEvents = yield* Stream.runCollect(
          providers.stream({
            userId,
            connectionId: connection.id,
            modelId: omittedModel.id,
            context,
            options: { reasoning: "high" },
            attribution: { purpose: "generation" }
          })
        )
        assert.strictEqual(cachedEvents.at(-1)?.type, "done")
        assert.lengthOf(server.requests().slice(beforeCached), 1)

        // Error mid-thinking after estimated_tokens: marks afterTokens=true (no retry) and records estimated tokens.
        mode = "error-mid-thinking"
        const beforeMid = server.requests().length
        const midErr = yield* Stream.runCollect(
          providers.stream({
            userId,
            connectionId: connection.id,
            modelId: model.id,
            context,
            attribution: { purpose: "generation" }
          })
        ).pipe(Effect.flip)
        assert.lengthOf(server.requests().slice(beforeMid), 1, "must not retry after billed thinking tokens")
        assert.isTrue("afterTokens" in midErr && midErr.afterTokens === true)
        const [midRow] = yield* reader.ListLlmRequests({ userId, limit: 1, before: null })
        assert.strictEqual(midRow!.usageSource, "estimated")
        assert.strictEqual(midRow!.counts.reasoning, 4000)
        assert.strictEqual(midRow!.counts.output, 4000)

        // End-to-end SSE schema_enforcement_failed through pi-ai classifies as bad_request and preserves billed output.
        mode = "schema-failed"
        const schemaErr = yield* Stream.runCollect(
          providers.stream({
            userId,
            connectionId: connection.id,
            modelId: model.id,
            context,
            attribution: { purpose: "generation" }
          })
        ).pipe(Effect.flip)
        assert.strictEqual("reason" in schemaErr ? schemaErr.reason : null, "bad_request")
        assert.include(schemaErr.message, "strict schema enforcement")
        const [schemaRow] = yield* reader.ListLlmRequests({ userId, limit: 1, before: null })
        assert.strictEqual(schemaRow!.counts.output, 400)
      }).pipe(Effect.scoped, Effect.provide(layer()))
  )

  it("exposes Claude 5.6 defaults, catalogs (Anthropic, Bedrock, Vertex, OpenRouter), cacheIdentity invariance, and schema_enforcement_failed classification", async () => {
    assert.isTrue(claudeAlwaysOnThinking("claude-opus-5-6"))
    assert.isTrue(claudeAlwaysOnThinking("claude-sonnet-5-6"))
    assert.isTrue(
      claudeAlwaysOnThinking("arn:aws:bedrock:us-east-1:123:profile/abc", "global.anthropic.claude-opus-5-6")
    )
    assert.isFalse(claudeAlwaysOnThinking("claude-opus-4-7"))
    assert.strictEqual(claudeDefaultEffort("claude-opus-5-6"), "medium")
    assert.strictEqual(claudeDefaultEffort("claude-sonnet-5-6"), "medium")
    assert.strictEqual(claudeDefaultEffort("claude-opus-5-5"), "medium")
    assert.strictEqual(claudeDefaultEffort("claude-haiku-5-5"), "medium")
    assert.strictEqual(claudeDefaultEffort("claude-sonnet-5-5"), "high")
    assert.strictEqual(claudeDefaultEffort("claude-fable-5-2"), "high")
    assert.strictEqual(baseModelId("ca.anthropic.claude-sonnet-5-6"), "claude-sonnet-5-6")
    assert.strictEqual(baseModelId("in.anthropic.claude-opus-5-6"), "claude-opus-5-6")
    assert.strictEqual(baseModelId("us-gov.anthropic.claude-opus-5-6"), "claude-opus-5-6")
    assert.strictEqual(baseModelId("uno.claude-opus-5-6[1m]"), "claude-opus-5-6")
    assert.strictEqual(baseModelId("or-claude-sonnet-5.6"), "claude-sonnet-5-6")

    const openRouterOpus = await piModelCatalog.lookup("anthropic/claude-opus-5.6", "openrouter")
    assert.deepStrictEqual(openRouterOpus, { match: "claude-opus-5-6", context: 1_000_000, maxOutput: 128_000 })
    const bedrockCatalog = await bedrockKind.catalog!()
    assert.strictEqual(bedrockCatalog["global.anthropic.claude-opus-5-6"]?.contextWindow, 1_000_000)
    assert.strictEqual(bedrockCatalog["us.anthropic.claude-opus-5-6"]?.maxTokens, 128_000)
    assert.isUndefined(bedrockCatalog["eu.anthropic.claude-opus-5-6"])
    assert.strictEqual(bedrockCatalog["in.anthropic.claude-sonnet-5-6"]?.maxTokens, 128_000)
    const vertexCatalog = await vertexKind.catalog!()
    assert.strictEqual(vertexCatalog["claude-opus-5-6"]?.contextWindow, 1_000_000)
    assert.strictEqual(vertexCatalog["claude-sonnet-5-6"]?.maxTokens, 128_000)

    // Toggling `thinking.display` or `thinking-token-count-2026-05-13` keeps prompt cache identity identical.
    const wireSources = wireContext(
      {
        messages: [{ role: "user", content: "Hi" }],
        prefill: null,
        useSystemPrompt: true,
        names: { user: "", char: "", group: [] },
        breakpoints: [{ message: 0, reason: "prefix" }],
        samplers: {
          temperature: 1,
          frequency_penalty: 0,
          presence_penalty: 0,
          top_p: 1,
          top_k: 0,
          top_a: 0,
          min_p: 0,
          repetition_penalty: 1,
          max_tokens: 32,
          seed: -1
        }
      },
      {
        api: "anthropic-messages",
        kind: "anthropic",
        key: "claude-opus-5-6",
        modelId: "m" as never,
        connectionId: "c" as never,
        prefill: "none",
        cacheBreakpoints: "explicit",
        context: 1_000_000,
        maxOutput: 128_000,
        presetOverride: null
      }
    )
    const basePayload: Record<string, unknown> = {
      model: "claude-opus-5-6",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi", cache_control: { type: "ephemeral" } }] }]
    }
    markWireSources(basePayload, wireSources)
    const idSummarized = cacheIdentity({
      payload: {
        ...basePayload,
        thinking: { type: "adaptive", display: "summarized" },
        betas: [THINKING_TOKEN_COUNT_BETA]
      },
      api: "anthropic-messages",
      mode: "explicit",
      scope: ["u", "c", "m"],
      sources: wireSources,
      end: 0
    })
    const idOmitted = cacheIdentity({
      payload: { ...basePayload, thinking: { type: "adaptive", display: "omitted" } },
      api: "anthropic-messages",
      mode: "explicit",
      scope: ["u", "c", "m"],
      sources: wireSources,
      end: 0
    })
    assert.isNotNull(idSummarized.requested)
    assert.strictEqual(idSummarized.requested, idOmitted.requested)

    const schemaErr = classify(
      {
        role: "assistant",
        content: [],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-opus-5-6",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        },
        stopReason: "error",
        errorMessage: "Unhandled stop reason: schema_enforcement_failed",
        timestamp: 0
      },
      { status: 200, retryAfterMs: null, category: null },
      1_000_000,
      false
    )
    assert.strictEqual(schemaErr?.reason, "bad_request")
    assert.include(schemaErr?.message ?? "", "strict schema enforcement")
  })

  it.live("Opus 4.6 takes adaptive thinking, and xhigh becomes high", () =>
    Effect.gen(function* () {
      const body = yield* bodyFor("claude-opus-4-6-custom", "xhigh")
      assert.deepStrictEqual(body.thinking, { type: "adaptive", display: "summarized" })
      assert.deepStrictEqual(body.output_config, { effort: "high" })
    }).pipe(Effect.provide(layer()))
  )

  it.live("an older model keeps its budget form", () =>
    Effect.gen(function* () {
      const body = yield* bodyFor("claude-haiku-4-5-20251001", "medium")
      assert.strictEqual(body.thinking?.type, "enabled")
      assert.isNumber(body.thinking?.budget_tokens)
      assert.isUndefined(body.output_config)
    }).pipe(Effect.provide(layer()))
  )

  it.live("a room too small for a thinking budget isn't sent and says why; a larger one keeps answer room", () =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.promise(() => startMockProvider((_request, res) => anthropicSse(res, reply))),
        (s) => Effect.promise(() => s.close())
      )
      const writer = yield* Database.Writer
      const providers = yield* Providers.Providers
      const userId = (yield* writer.EnsureUser({ handle: "ana", displayName: "Ana" })).id as UserId
      const connection = yield* providers.createConnection({
        userId,
        kind: "anthropic",
        settings: settings(server.url),
        apiKey: "sk-ant-made-up-for-tests-0000"
      })
      const model = yield* writer.AddUserModel({
        userId,
        connectionId: connection.id,
        key: "claude-haiku-4-5-20251001",
        overrides: { reasoning: true }
      })
      const send = (tokens: number) =>
        Stream.runCollect(
          providers.stream({
            userId,
            connectionId: connection.id,
            modelId: model.id,
            context,
            options: { reasoning: "medium", maxTokens: 4_000, replyRoom: { tokens, replyLength: 4_000 } },
            attribution: { purpose: "generation" }
          })
        ).pipe(Effect.result)
      const sent = () => server.requests().filter((r) => r.path.startsWith("/v1/messages"))
      const small = yield* send(1_500)
      assert.isTrue(small._tag === "Failure", JSON.stringify(small))
      assert.include(JSON.stringify(small), "too few for this model to think")
      assert.strictEqual(sent().length, 0)
      yield* send(3_000)
      const body = sent().at(-1)!.body as unknown as { max_tokens: number; thinking: { budget_tokens: number } }
      assert.strictEqual(body.max_tokens, 3_000)
      assert.isAtMost(body.thinking.budget_tokens, 3_000 - 1_024)
      assert.isAtLeast(body.thinking.budget_tokens, 1_024)
    }).pipe(Effect.scoped, Effect.provide(layer()))
  )

  it.live("the model's own effort mapping wins over the family's", () =>
    Effect.gen(function* () {
      const body = yield* bodyFor("claude-fable-5-2", "low", { reasoning: true, thinkingLevels: { low: "medium" } })
      assert.deepStrictEqual(body.output_config, { effort: "medium" })
    }).pipe(Effect.provide(layer()))
  )
})

for (const key of ["claude-opus-4-7-custom", "claude-opus-4-8-custom", "claude-sonnet-5-custom"]) {
  it.live(`review: ${key} keeps thinking off when no effort is chosen`, () =>
    Effect.gen(function* () {
      const body = yield* bodyFor(key, undefined)
      assert.deepStrictEqual(body.thinking, { type: "disabled" })
      assert.isUndefined(body.output_config)
    }).pipe(Effect.provide(layer()))
  )
}
for (const key of [
  "claude-future-6",
  "claude-mythos-preview",
  "claude-sonnet-4-6-custom",
  "claude-fable-5-2@20261001"
]) {
  it.live(`review: ${key} uses adaptive thinking within the output cap`, () =>
    Effect.gen(function* () {
      const body = yield* bodyFor(key, "max", { reasoning: true }, 128)
      assert.deepStrictEqual(body.thinking, { type: "adaptive", display: "summarized" })
      assert.deepStrictEqual(body.output_config, { effort: "max" })
      assert.strictEqual(body.max_tokens, 128)
    }).pipe(Effect.provide(layer()))
  )
}

it.live("review: a plugin can replace the family's model defaults", () =>
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry
    const binding = registry.thinkingBindings.get("anthropic-messages")!
    yield* registry.thinkingBindings.register({ ...binding, modelDefaults: () => null })
    const body = yield* bodyFor("claude-future-6", "low")
    assert.strictEqual(body.thinking?.type, "enabled")
  }).pipe(Effect.provide(layer()))
)

describe("Anthropic native compaction effort mapping and max_tokens scaling", () => {
  it("maps effort levels identically to pi-ai and scales compaction max_tokens by effort", () => {
    assert.strictEqual(mapClaudeThinkingLevelToEffort("minimal", { max: "max" }), "low")
    assert.strictEqual(mapClaudeThinkingLevelToEffort("xhigh", { max: "max" }), "high")
    assert.strictEqual(mapClaudeThinkingLevelToEffort("max", { max: "max" }), "max")
    assert.strictEqual(
      mapClaudeThinkingLevelToEffort("minimal", { off: null, minimal: null, low: "low", xhigh: "xhigh", max: "max" }),
      "low"
    )
    assert.strictEqual(
      mapClaudeThinkingLevelToEffort("xhigh", { off: null, minimal: "low", xhigh: "xhigh", max: "max" }),
      "xhigh"
    )

    assert.strictEqual(claudeCompactionMaxTokens({ key: "claude-opus-5-6", maxOutput: 128_000 }), 16_384)
    assert.strictEqual(claudeCompactionMaxTokens({ key: "claude-opus-5-6", maxOutput: 128_000, effort: "low" }), 16_384)
    assert.strictEqual(
      claudeCompactionMaxTokens({ key: "claude-opus-5-6", maxOutput: 128_000, effort: "high" }),
      24_576
    )
    assert.strictEqual(
      claudeCompactionMaxTokens({ key: "claude-opus-5-6", maxOutput: 128_000, effort: "xhigh" }),
      64_000
    )
    assert.strictEqual(claudeCompactionMaxTokens({ key: "claude-opus-5-6", maxOutput: 128_000, effort: "max" }), 73_728)
    assert.strictEqual(claudeCompactionMaxTokens({ key: "claude-opus-5-6", maxOutput: 2_048, effort: "max" }), 2_048)
  })

  it.live(
    "compact() maps minimal/xhigh/max efforts, honors reasoning: false, and avoids adaptive on budget models",
    () =>
      Effect.gen(function* () {
        const seenBodies: Array<Record<string, unknown>> = []
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((req, res) => {
              seenBodies.push((req.body ?? {}) as Record<string, unknown>)
              res.writeHead(200, { "content-type": "application/json" })
              res.end(
                JSON.stringify({
                  id: "msg_compact_effort",
                  type: "message",
                  role: "assistant",
                  stop_reason: "compaction",
                  content: [
                    {
                      type: "compaction",
                      content: "Compacted summary.",
                      encrypted_content: "enc-1",
                      signature: "sig-1"
                    }
                  ],
                  usage: { input_tokens: 200, output_tokens: 40 }
                })
              )
            })
          ),
          (s) => Effect.promise(() => s.close())
        )
        const writer = yield* Database.Writer
        const providers = yield* Providers.Providers
        const userId = (yield* writer.EnsureUser({ handle: "compact-effort", displayName: "Compact Effort" }))
          .id as UserId
        const runCase = (key: string, overrides: ModelOverrides) =>
          Effect.gen(function* () {
            const conn = yield* providers.createConnection({
              userId,
              kind: "anthropic",
              settings: settings(server.url),
              apiKey: "sk-ant-made-up-for-tests-0000"
            })
            const model = yield* writer.AddUserModel({ userId, connectionId: conn.id, key, overrides })
            const idx = seenBodies.length
            yield* providers.compact({
              userId,
              connectionId: conn.id,
              modelId: model.id,
              context,
              instructions: "Summarize concisely.",
              attribution: { chatId: null, rolloutId: null }
            })
            return seenBodies[idx]!
          })

        // 1. minimal maps to low (never raw "minimal") and keeps 16K output floor
        const minimalBody = yield* runCase("claude-opus-5-6", {
          maxOutput: 128_000,
          settings: { samplers: { reasoning_effort: "minimal" } }
        })
        assert.deepStrictEqual(minimalBody.output_config, { effort: "low" })
        assert.deepStrictEqual(minimalBody.thinking, { type: "adaptive", display: "summarized" })
        assert.strictEqual(minimalBody.max_tokens, 16_384)

        // 2. xhigh on Opus 4.6 maps to high (4.6 doesn't support native xhigh) and scales max_tokens to 24,576
        const opus46Xhigh = yield* runCase("claude-opus-4-6", {
          maxOutput: 128_000,
          settings: { samplers: { reasoning_effort: "xhigh" } }
        })
        assert.deepStrictEqual(opus46Xhigh.output_config, { effort: "high" })
        assert.deepStrictEqual(opus46Xhigh.thinking, { type: "adaptive", display: "summarized" })
        assert.strictEqual(opus46Xhigh.max_tokens, 24_576)

        // 3. reasoning: false drops effort and omits adaptive thinking (matching wire.ts)
        const reasoningOff = yield* runCase("claude-opus-5-6", {
          reasoning: false,
          maxOutput: 128_000,
          settings: { samplers: { reasoning_effort: "high" } }
        })
        assert.isUndefined(reasoningOff.output_config)
        assert.isUndefined(reasoningOff.thinking)
        assert.strictEqual(reasoningOff.max_tokens, 16_384)

        // 4. max on Opus 5.6 preserves max effort and raises max_tokens above 64,000
        const opus56Max = yield* runCase("claude-opus-5-6", {
          maxOutput: 128_000,
          settings: { samplers: { reasoning_effort: "max" }, thinkingDisplay: "omitted" }
        })
        assert.deepStrictEqual(opus56Max.output_config, { effort: "max" })
        assert.deepStrictEqual(opus56Max.thinking, { type: "adaptive", display: "omitted" })
        assert.strictEqual(opus56Max.max_tokens, 73_728)

        // 5. xhigh on Opus 5.6 preserves xhigh effort and reserves 64,000 output tokens
        const opus56Xhigh = yield* runCase("claude-opus-5-6", {
          maxOutput: 128_000,
          settings: { samplers: { reasoning_effort: "xhigh" } }
        })
        assert.deepStrictEqual(opus56Xhigh.output_config, { effort: "xhigh" })
        assert.strictEqual(opus56Xhigh.max_tokens, 64_000)

        // 6. Budget-based Claude 4.5 never sends adaptive thinking or output_config.effort
        const sonnet45 = yield* runCase("claude-sonnet-4-5-20250929", {
          maxOutput: 64_000,
          settings: { samplers: { reasoning_effort: "high" } }
        })
        assert.isUndefined(sonnet45.output_config)
        assert.isUndefined(sonnet45.thinking)
        assert.strictEqual(sonnet45.max_tokens, 16_384)
      }).pipe(Effect.scoped, Effect.provide(layer()))
  )
})
