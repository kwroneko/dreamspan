// Router provider-block inspection, mutation, and synchronous Version.servedRoute population.
import { assert, describe, it } from "@effect/vitest"
import { type ForkId, NewVersion, type SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import {
  Connection,
  type ConnectionId,
  type ConnectionSettings,
  Model,
  type ModelId
} from "@dreamspan/shared/providers.ts"
import { unknownCounts, type LlmRequestId } from "@dreamspan/shared/usage.ts"
import { Effect } from "effect"
import { applyIgnoreMutation, inspectRouterBlockState, resolveOpenRouterRoute } from "../src/api/routerBlocks.ts"
import * as Database from "../src/db/Database.ts"
import { testWorkers } from "./support/bundles.ts"
import { tempDir } from "./support/tempDir.ts"

const makeConnection = (overrides: Partial<Connection> = {}): Connection =>
  new Connection({
    id: "conn-1" as ConnectionId,
    name: "Unorouter",
    provider: "unorouter",
    providerSettings: {},
    kind: "unorouter",
    api: "openai-completions",
    baseUrl: null,
    credentialId: null,
    credentialName: null,
    hasKey: false,
    keyHint: null,
    headerNames: [],
    compat: {},
    cacheTtlS: null,
    maxConcurrent: null,
    proxyMode: "inherit",
    presetOverrideRefId: null,
    disabled: false,
    rowVersion: 1,
    createdAt: 0,
    updatedAt: 0,
    ...overrides
  })

const makeModel = (overrides: Partial<Model> = {}): Model =>
  new Model({
    id: "model-1" as ModelId,
    connectionId: "conn-1" as ConnectionId,
    key: "gemini-4-argon",
    source: "fetched",
    upstream: {},
    overrides: {},
    hidden: false,
    fetchedAt: null,
    missingSince: null,
    rowVersion: 1,
    ...overrides
  })

describe("routerBlocks pure logic", () => {
  it("keeps Dreamspan blocks separate from the personal scope radios", () => {
    const key = "gemini-4-neon"
    const state = inspectRouterBlockState({
      router: "unorouter",
      connection: makeConnection(),
      model: makeModel({ key }),
      modelKey: key,
      route: "zhen1-gemini-4-neon"
    })
    assert.strictEqual(state.builtInStatus, "blocked")
    assert.isFalse(state.blockedOnModel)
    assert.isFalse(state.blockedOnConnection)
  })
  it("inspects UnoRouter groups cleanly (short label, group vs supplier scope, conflicts & replace mode)", () => {
    const conn = makeConnection({
      providerSettings: {
        unorouter: {
          only: ["gemini-pol-2-gemini-4-argon"]
        }
      }
    })
    const model = makeModel({
      overrides: {
        settings: {
          unorouter: {
            ignoreMode: "replace",
            ignore: []
          }
        }
      }
    })
    const state = inspectRouterBlockState({
      router: "unorouter",
      connection: conn,
      model,
      modelKey: "gemini-4-argon",
      route: "gemini-pol-2-gemini-4-argon"
    })
    assert.strictEqual(state.displayName, "gemini-pol-2")
    assert.strictEqual(state.modelEntry, "gemini-pol-2-gemini-4-argon")
    assert.strictEqual(state.connectionEntry, "gemini-pol-2")
    assert.isFalse(state.blockedOnModel)
    assert.isFalse(state.blockedOnConnection)
    assert.isTrue(state.modelReplacesIgnore)
    assert.isTrue(state.modelWarnings.some((w) => w.includes("allowlist")))
    assert.isTrue(state.connectionWarnings.some((w) => w.includes("Replace blocklist mode")))
  })

  it("extracts shortened supplier display names for a7-supplier-id UnoRouter groups", () => {
    const state = inspectRouterBlockState({
      router: "unorouter",
      connection: makeConnection(),
      model: makeModel({ key: "claude-opus-4-6" }),
      modelKey: "claude-opus-4-6",
      route: "a7-supplier-id-883-6915-claude-opus-4-6"
    })
    assert.strictEqual(state.displayName, "883-6915")
    assert.strictEqual(state.modelEntry, "a7-supplier-id-883-6915-claude-opus-4-6")
    assert.strictEqual(state.connectionEntry, "a7-supplier-id-883-6915")
  })

  it("normalizes OpenRouter display names to slugs and warns when blocking leaves 0 eligible providers", () => {
    const conn = makeConnection({
      name: "OpenRouter",
      provider: "openrouter",
      kind: "openrouter"
    })
    const model = makeModel({
      key: "anthropic/claude-sonnet-4",
      upstream: {
        endpoints: {
          fetchedAt: Date.now(),
          list: [{ tag: "amazon-bedrock", name: "Amazon Bedrock" }]
        }
      }
    })
    const resolved = resolveOpenRouterRoute("Amazon Bedrock", model.upstream.endpoints?.list)
    assert.deepStrictEqual(resolved, { slug: "amazon-bedrock", displayName: "Amazon Bedrock" })

    const state = inspectRouterBlockState({
      router: "openrouter",
      connection: conn,
      model,
      modelKey: "anthropic/claude-sonnet-4",
      route: "Amazon Bedrock"
    })
    assert.strictEqual(state.displayName, "Amazon Bedrock")
    assert.strictEqual(state.modelEntry, "amazon-bedrock")
    assert.strictEqual(state.connectionEntry, "amazon-bedrock")
    assert.isTrue(state.modelWarnings.some((w) => w.includes("leaves no eligible providers")))
    assert.isTrue(state.connectionWarnings.some((w) => w.includes("leaves no eligible providers")))
  })

  it("applies case-insensitive idempotent block and unblock mutations", () => {
    const blocked = applyIgnoreMutation(["DeepInfra"], "deepinfra", "block")
    assert.isFalse(blocked.changed)
    assert.deepStrictEqual(blocked.next, ["DeepInfra"])

    const added = applyIgnoreMutation(["DeepInfra"], "amazon-bedrock", "block")
    assert.isTrue(added.changed)
    assert.deepStrictEqual(added.next, ["DeepInfra", "amazon-bedrock"])

    const unblocked = applyIgnoreMutation(added.next, "AMAZON-BEDROCK", "unblock")
    assert.isTrue(unblocked.changed)
    assert.deepStrictEqual(unblocked.next, ["DeepInfra"])
  })
})

describe("Version.servedRoute database projection", () => {
  const database = (dataDir = tempDir("router-blocks")) =>
    Database.layer({
      dataDir,
      readers: 1,
      allowNetworkFs: false,
      ...testWorkers
    })

  it.effect(
    "populates servedRoute synchronously for UnoRouter and OpenRouter versions, and omits it for direct providers and deleted connections",
    () =>
      Effect.gen(function* () {
        const writer = yield* Database.Writer
        const reader = yield* Database.Reader
        const userId = (yield* writer.EnsureUser({ handle: "ana", displayName: "Ana" })).id as UserId

        const makeConn = (name: string, provider: string, kind: string, baseUrl: string | null = null) => {
          const settings: ConnectionSettings = {
            name,
            baseUrl,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          }
          return writer.CreateConnection({
            userId,
            connectionId: uuidv7() as ConnectionId,
            provider,
            kind,
            api: "openai-completions",
            settings,
            credential: { existing: null }
          })
        }

        const unoConn = yield* makeConn("My UnoRouter", "unorouter", "unorouter")
        const orConn = yield* makeConn("My OpenRouter", "openrouter", "openrouter")
        const directConn = yield* makeConn("Direct OpenAI", "openai", "openai-chat")

        const unoModel = yield* writer.AddUserModel({
          userId,
          connectionId: unoConn.id,
          key: "gemini-4-argon",
          overrides: {}
        })
        const orModel = yield* writer.AddUserModel({
          userId,
          connectionId: orConn.id,
          key: "anthropic/claude-sonnet-4",
          overrides: {}
        })
        const directModel = yield* writer.AddUserModel({
          userId,
          connectionId: directConn.id,
          key: "gpt-4o",
          overrides: {}
        })

        const chat = yield* writer.CreateChat({
          userId,
          kind: "rp",
          status: "active",
          title: "Router test",
          participants: [],
          greeting: null
        })
        const chatId = chat.id
        const forkId = chat.currentForkId! as ForkId

        const addGenerated = (
          parentSlotId: SlotId | null,
          connectionId: ConnectionId,
          modelId: ModelId,
          modelKey: string,
          upstream: string | null,
          status: "complete" | "failed" = "complete"
        ) =>
          Effect.gen(function* () {
            const added = yield* writer.AppendMessage({
              userId,
              chatId,
              forkId,
              parentSlotId,
              branch: false,
              commitDraft: null,
              version: new NewVersion({
                speakerEntityId: null,
                writer: "model",
                content: status === "complete" ? "Hello" : "",
                macroMode: "verbatim",
                origin: "generated",
                status,
                ...(status === "failed" ? { error: { class: "provider", message: "Refused by upstream" } } : {})
              })
            })
            const reqId = uuidv7() as LlmRequestId
            yield* writer.OpenLlmRequest({
              userId,
              request: {
                id: reqId,
                connectionId,
                modelId,
                chatId,
                rolloutId: null,
                versionId: added.version.id,
                purpose: "generation",
                api: "openai-completions",
                provider: "test",
                modelKey,
                startedAt: Date.now()
              }
            })
            yield* writer.CloseLlmRequest({
              userId,
              request: {
                id: reqId,
                status: status === "complete" ? "complete" : "failed",
                endedAt: Date.now(),
                firstTokenAt: Date.now(),
                firstReasoningAt: null,
                firstReplyAt: null,
                reasoningEstimated: false,
                responseModel: null,
                upstream,
                finishReason: null,
                nativeFinishReason: null,
                usageSource: "reported",
                counts: unknownCounts,
                rawUsage: null,
                reportedCost: null,
                cost: null,
                route: null,
                error: null
              }
            })
            return added
          })

        const unoMsg = yield* addGenerated(null, unoConn.id, unoModel.id, unoModel.key, "gemini-pol-2-gemini-4-argon")
        const orMsg = yield* addGenerated(unoMsg.slotId, orConn.id, orModel.id, orModel.key, "Amazon Bedrock", "failed")
        const directMsg = yield* addGenerated(
          orMsg.slotId,
          directConn.id,
          directModel.id,
          directModel.key,
          "openai-direct"
        )
        const humanMsg = yield* writer.AppendMessage({
          userId,
          chatId,
          forkId,
          parentSlotId: directMsg.slotId,
          branch: false,
          commitDraft: null,
          version: new NewVersion({
            speakerEntityId: null,
            writer: "human",
            content: "User message",
            macroMode: "verbatim",
            origin: "user_written",
            status: "complete"
          })
        })

        const page = yield* reader.ReadPath({
          userId,
          chatId,
          forkId,
          leafSlotId: humanMsg.slotId,
          range: { _tag: "Bottom" },
          limit: 20
        })
        const byVersion = new Map(page.entries.map((e) => [e.version.id, e.version]))

        assert.deepStrictEqual(byVersion.get(unoMsg.version.id)?.servedRoute, {
          router: "unorouter",
          connectionId: unoConn.id,
          connectionName: "My UnoRouter",
          modelId: unoModel.id,
          modelKey: "gemini-4-argon",
          route: "gemini-pol-2-gemini-4-argon"
        })
        assert.deepStrictEqual(byVersion.get(orMsg.version.id)?.servedRoute, {
          router: "openrouter",
          connectionId: orConn.id,
          connectionName: "My OpenRouter",
          modelId: orModel.id,
          modelKey: "anthropic/claude-sonnet-4",
          route: "Amazon Bedrock"
        })
        assert.isUndefined(byVersion.get(directMsg.version.id)?.servedRoute)
        assert.isUndefined(byVersion.get(humanMsg.version.id)?.servedRoute)

        // VersionMetrics exposes router + connectionName for both routers.
        const metrics = yield* reader.VersionMetrics({
          userId,
          versionIds: [unoMsg.version.id, orMsg.version.id, directMsg.version.id]
        })
        const metricsById = new Map(metrics.map((m) => [m.versionId, m]))
        assert.strictEqual(metricsById.get(unoMsg.version.id)?.last.router, "unorouter")
        assert.strictEqual(metricsById.get(unoMsg.version.id)?.last.connectionName, "My UnoRouter")
        assert.strictEqual(metricsById.get(orMsg.version.id)?.last.router, "openrouter")
        assert.strictEqual(metricsById.get(orMsg.version.id)?.last.connectionName, "My OpenRouter")
        assert.isUndefined(metricsById.get(directMsg.version.id)?.last.router)

        // Deleting the connection removes servedRoute cleanly so no stale action appears.
        yield* writer.DeleteConnection({ userId, connectionId: orConn.id })
        const afterDelete = yield* reader.ReadPath({
          userId,
          chatId,
          forkId,
          leafSlotId: humanMsg.slotId,
          range: { _tag: "Bottom" },
          limit: 20
        })
        const orAfter = afterDelete.entries.find((e) => e.version.id === orMsg.version.id)
        assert.isUndefined(orAfter?.version.servedRoute)
      }).pipe(Effect.provide(database()))
  )
})
