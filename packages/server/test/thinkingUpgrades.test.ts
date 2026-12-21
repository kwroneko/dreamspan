// Comprehensive verification for unified router connections + per-model wire dispatch,
// automatic OpenAI GPT-6.2+ ephemeral tail routing, compaction mode (`auto`/`native`/`lcm`) +
// OpenRouter inline threshold compaction, `thinkingBinding` post-reset recovery, delete/fork/swipe
// thinking recovery, reference-point reset, and Thinking Health 1-click CTAs.
import { assert, describe, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { SqlClient } from "effect/sql"
import type { ServerResponse } from "node:http"
import type { AssistantMessage, Message } from "@earendil-works/pi-ai"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { LOREBOOK_SCHEMA_VERSION, newLorebookEntry, type LorebookDoc } from "@dreamspan/shared/docs/lorebook.ts"
import { NOTE_SCHEMA_VERSION, type NoteDoc } from "@dreamspan/shared/docs/note.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import {
  compactionMode,
  effectiveProviderCompaction,
  LCM_BUILTIN,
  resolveLcm
} from "@dreamspan/shared/lcmSettings.ts"
import {
  defaultRouterWireApi,
  resolveEffectiveWireApi,
  routerWireOptions,
  wireBaseUrl
} from "@dreamspan/shared/providerWire.ts"
import {
  applyInlineThresholdCompaction,
  compactionScopeForModel,
  computeCoveredPrefixHash,
  createInlineCompactionCollector,
  injectNativeCompaction,
  nativeCompactionFormat,
  nativeCompactionStrategy
} from "../src/providers/compaction.ts"
import {
  anthropicBinding,
  bindThinking,
  responsesBinding,
  thinkingRecord
} from "../src/providers/thinkingBinding.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { defaultLeafPlanner } from "../src/lcm/planning.ts"
import { migrate, migrationDefinitions } from "../src/db/migrations.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { enforcingAnthropic, type AnthropicBody } from "./support/enforcingAnthropic.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { anthropicSse, json, startMockProvider } from "./support/mockProvider.ts"

const responsesSse = (res: ServerResponse, events: ReadonlyArray<{ readonly type: string } & Record<string, unknown>>) => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  for (const ev of events) {
    res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
  }
  res.end()
}

describe("1. Unified router wire dispatch & OpenRouter Anthropic Messages", () => {
  it("resolves per-model wire dialects and base URLs automatically with manual override support", () => {
    const def = (provider: string, key: string) =>
      defaultRouterWireApi({ provider, kind: provider, api: "openai-completions", key })
    assert.strictEqual(def("openrouter", "anthropic/claude-opus-5-5"), "anthropic-messages")
    assert.strictEqual(def("openrouter", "openai/gpt-6.2"), "openai-responses")
    assert.strictEqual(def("openrouter", "openai/o3-mini"), "openai-responses")
    assert.strictEqual(def("openrouter", "deepseek/deepseek-r1"), "openai-completions")
    assert.strictEqual(def("unorouter", "claude-fable-5-2"), "openai-completions")
    assert.strictEqual(def("unorouter", "gpt-6.3-astra"), "openai-responses")
    assert.strictEqual(def("unorouter", "uno.gpt-6.3-astra"), "openai-responses")
    assert.strictEqual(def("unorouter", "or-gpt-6.3-astra"), "openai-responses")
    assert.strictEqual(def("unorouter", "gpt-5.6-sol"), "openai-responses")
    assert.strictEqual(def("unorouter", "gpt-6:free"), "openai-responses")
    assert.strictEqual(def("unorouter", "o3-mini"), "openai-responses")
    assert.strictEqual(def("unorouter", "gpt-oss-120b:free"), "openai-completions")
    assert.strictEqual(def("unorouter", "gpt-4.1:free"), "openai-completions")
    assert.strictEqual(def("unorouter", "or-gemini-4-neon"), "openai-completions")
    assert.strictEqual(def("inferhub", "cc/claude-sonnet-5"), "anthropic-messages")
    assert.strictEqual(def("inferhub", "google/gemini-3-pro"), "google-generative-ai")
    assert.strictEqual(def("naga", "gpt-5.4"), "openai-responses")
    assert.include(routerWireOptions("unorouter", "unorouter") ?? [], "openai-responses")

    // Explicit per-model wireApi override takes precedence over automatic detection
    assert.strictEqual(
      resolveEffectiveWireApi({
        provider: "openrouter",
        kind: "openrouter",
        api: "openai-completions",
        key: "anthropic/claude-opus-5-5",
        wireApi: "openai-completions"
      }),
      "openai-completions"
    )
    assert.strictEqual(
      resolveEffectiveWireApi({
        provider: "unorouter",
        kind: "unorouter",
        api: "openai-completions",
        key: "claude-fable-5-2",
        wireApi: "anthropic-messages"
      }),
      "anthropic-messages"
    )
    assert.strictEqual(
      resolveEffectiveWireApi({
        provider: "unorouter",
        kind: "unorouter",
        api: "openai-completions",
        key: "gpt-6.3-astra",
        wireApi: "openai-completions"
      }),
      "openai-completions"
    )
    assert.strictEqual(
      resolveEffectiveWireApi({
        provider: "unorouter",
        kind: "unorouter",
        api: "openai-completions",
        key: "gpt-4.1:free",
        wireApi: "openai-responses"
      }),
      "openai-responses"
    )
    assert.strictEqual(
      resolveEffectiveWireApi({
        provider: "openrouter",
        kind: "openrouter",
        api: "openai-completions",
        key: "anthropic/claude-opus-5-5"
      }),
      "anthropic-messages"
    )

    // Wire base URLs normalize cleanly across router dialects
    assert.strictEqual(
      wireBaseUrl("https://openrouter.ai/api/v1", "anthropic-messages", "openai-completions"),
      "https://openrouter.ai/api"
    )
    assert.strictEqual(
      wireBaseUrl("https://openrouter.ai/api/v1", "openai-responses", "openai-completions"),
      "https://openrouter.ai/api/v1"
    )
    assert.strictEqual(
      wireBaseUrl("https://api.unorouter.com/v1", "anthropic-messages", "openai-completions"),
      "https://api.unorouter.com"
    )
    assert.strictEqual(
      wireBaseUrl("https://api.inferhub.dev/v1", "google-generative-ai", "openai-completions"),
      "https://api.inferhub.dev/v1beta"
    )
  })

  it.live("dispatches Claude models on a unified OpenRouter connection to /api/v1/messages with Bearer auth and no x-api-key", () =>
    Effect.gen(function* () {
      const seen: Array<{ path: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }> = []
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((req, res) => {
            seen.push({ path: req.path, headers: req.headers, body: (req.body ?? {}) as Record<string, unknown> })
            if (req.path.split("?")[0]!.endsWith("/messages")) {
              return anthropicSse(res, [
                {
                  type: "message_start",
                  message: {
                    id: "msg_or_ant_1",
                    type: "message",
                    role: "assistant",
                    model: "anthropic/claude-opus-5-5",
                    provider: "Anthropic",
                    content: [],
                    stop_reason: null,
                    usage: { input_tokens: 42, output_tokens: 1 }
                  }
                },
                { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
                { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Routed via Messages." } },
                { type: "content_block_stop", index: 0 },
                {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn" },
                  usage: { output_tokens: 12, cost: 0.0012 }
                },
                { type: "message_stop" }
              ])
            }
            return json(res, 404, { error: `unexpected path ${req.path}` })
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const first = yield* generateReply(api, {
        connection: { kind: "openrouter", baseUrl: `${mock.url}/api/v1`, apiKey: "sk-or-test-key-0000" },
        modelKey: "anthropic/claude-opus-5-5",
        model: {},
        content: "Hello OpenRouter Claude.",
        before: (c) =>
          api.ChangeThinkingSettings({
            chatId: c.id,
            change: { mode: "all" }
          })
      })
      assert.strictEqual(
        first.version.content,
        "Routed via Messages.",
        JSON.stringify({ status: first.version.status, error: first.version.error, seen })
      )
      assert.lengthOf(seen, 1)
      assert.strictEqual(
        seen[0]!.path.split("?")[0],
        "/api/v1/messages",
        "unified openrouter dispatches Claude to /api/v1/messages"
      )
      assert.strictEqual(seen[0]!.headers["authorization"], "Bearer sk-or-test-key-0000")
      assert.isUndefined(seen[0]!.headers["x-api-key"], "OpenRouter Anthropic Messages must omit x-api-key")
      // No Anthropic clear_at beta header sent to OpenRouter (OpenRouter auto-attaches)
      const betaHeader = String(seen[0]!.headers["anthropic-beta"] ?? "")
      assert.notInclude(betaHeader, "mid-conversation-system-clear-at-2026-08-21")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("dispatches GPT-6.3 Astra on a unified UnoRouter connection to /v1/responses with ephemeral instructions and encrypted thinking replay", () =>
    Effect.gen(function* () {
      const seen: Array<{ path: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }> = []
      let turn = 0
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((req, res) => {
            const path = req.path.split("?")[0]!
            if (path === "/api/pricing/catalog/model") {
              return json(res, 200, {
                model_name: "gpt-6.3-astra",
                online: true,
                model_ratio: 5,
                completion_ratio: 5,
                cache_ratio: 0.1,
                enable_groups: ["CX-pro-ts1-gpt-6.3-astra"],
                auto_chain: ["CX-pro-ts1-gpt-6.3-astra"],
                group_ratio: { "CX-pro-ts1-gpt-6.3-astra": 0.5 }
              })
            }
            if (path === "/v1/responses") {
              seen.push({ path, headers: req.headers, body: (req.body ?? {}) as Record<string, unknown> })
              turn += 1
              const rsId = `rs_uno_${turn}`
              const enc = `enc_uno_astra_${turn}`
              const itemId = `msg_uno_${turn}`
              const text = `Astra reply ${turn}.`
              return responsesSse(res, [
                { type: "response.created", response: { id: `resp_uno_${turn}`, status: "in_progress" } },
                {
                  type: "response.output_item.added",
                  output_index: 0,
                  item: { type: "reasoning", id: rsId, summary: [] }
                },
                {
                  type: "response.output_item.done",
                  output_index: 0,
                  item: {
                    type: "reasoning",
                    id: rsId,
                    encrypted_content: enc,
                    summary: [{ type: "summary_text", text: `Astra thought ${turn}` }]
                  }
                },
                {
                  type: "response.output_item.added",
                  output_index: 1,
                  item: { type: "message", id: itemId, role: "assistant", status: "in_progress", content: [] }
                },
                {
                  type: "response.content_part.added",
                  output_index: 1,
                  content_index: 0,
                  part: { type: "output_text", text: "" }
                },
                {
                  type: "response.output_text.delta",
                  output_index: 1,
                  content_index: 0,
                  delta: text
                },
                {
                  type: "response.output_item.done",
                  output_index: 1,
                  item: {
                    type: "message",
                    id: itemId,
                    role: "assistant",
                    status: "completed",
                    content: [{ type: "output_text", text }]
                  }
                },
                {
                  type: "response.completed",
                  response: {
                    id: `resp_uno_${turn}`,
                    status: "completed",
                    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
                    output: [
                      {
                        type: "reasoning",
                        id: rsId,
                        encrypted_content: enc,
                        summary: [{ type: "summary_text", text: `Astra thought ${turn}` }]
                      },
                      {
                        type: "message",
                        id: itemId,
                        role: "assistant",
                        status: "completed",
                        content: [{ type: "output_text", text }]
                      }
                    ]
                  }
                }
              ])
            }
            return json(res, 404, { error: `unexpected path ${req.path}` })
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const first = yield* generateReply(api, {
        connection: {
          kind: "unorouter",
          provider: "unorouter",
          baseUrl: `${mock.url}/v1`,
          apiKey: "sk-uno-test-0000",
          providerSettings: {
            unorouter: {
              routingMode: "managed",
              protection: "off",
              only: ["CX-pro-ts1-gpt-6.3-astra"]
            }
          }
        },
        modelKey: "gpt-6.3-astra",
        model: { reasoning: true, settings: { samplers: { reasoning_effort: "medium" } } },
        content: "Turn 1 on UnoRouter.",
        presetFields: {
          prompts: [
            {
              identifier: "main",
              name: "Main",
              role: "system",
              content: "You are a steady harbor chronicler.",
              system_prompt: true,
              marker: false,
              injection_position: "relative" as const,
              injection_depth: 4,
              injection_order: 100,
              injection_trigger: [],
              forbid_overrides: false
            },
            {
              identifier: "chatHistory",
              name: "Chat History",
              role: "system",
              content: "",
              system_prompt: false,
              marker: true,
              injection_position: "relative" as const,
              injection_depth: 4,
              injection_order: 100,
              injection_trigger: [],
              forbid_overrides: false
            },
            {
              identifier: "tail_rule",
              name: "End of request",
              role: "system",
              content: "Stay concise and vivid.",
              system_prompt: false,
              marker: false,
              injection_position: "relative" as const,
              injection_depth: 4,
              injection_order: 100,
              injection_trigger: [],
              forbid_overrides: false
            }
          ],
          order: [
            { identifier: "main", enabled: true },
            { identifier: "chatHistory", enabled: true },
            { identifier: "tail_rule", enabled: true }
          ]
        },
        before: (c) =>
          api.ChangeThinkingSettings({
            chatId: c.id,
            change: { mode: "all" }
          })
      })
      assert.strictEqual(
        first.version.content,
        "Astra reply 1.",
        JSON.stringify({ status: first.version.status, error: first.version.error, seen })
      )
      assert.lengthOf(seen, 1)
      assert.strictEqual(seen[0]!.path, "/v1/responses", "UnoRouter GPT-6.3 Astra must auto-dispatch to /v1/responses")
      assert.strictEqual(seen[0]!.headers["x-group"], "CX-pro-ts1-gpt-6.3-astra", "X-Group header must be sent on Responses")
      assert.include(String(seen[0]!.body.instructions ?? ""), "Stay concise and vivid.", "End-of-request preset prompt routes to top-level instructions")
      assert.deepStrictEqual(seen[0]!.body.reasoning, { effort: "medium", summary: "auto", context: "all_turns" })

      const branch1 = yield* api.ReadPath({ chatId: first.chat.id, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
      const leaf1 = branch1.entries.at(-1)!
      const health = (yield* api.GetNextContext({ chatId: first.chat.id, leafSlotId: leaf1.slotId })).thinking?.health
      assert.isDefined(health)
      assert.strictEqual(health!.binding, "prefix_bound")
      assert.strictEqual(health!.preservedCount, 1)
      assert.strictEqual(health!.totalCount, 1)
      assert.isFalse(
        health!.blockers.some((b) => b.code === "volatile_tail"),
        `UnoRouter GPT-6.3 Astra must not warn about volatile_tail, got: ${JSON.stringify(health!.blockers)}`
      )

      // Turn 2 replays Turn 1's encrypted reasoning cleanly on /v1/responses
      const m2 = yield* posted(
        api.SendMessage({ chatId: first.chat.id, parentSlotId: leaf1.slotId, branch: false, content: "Turn 2." })
      )
      const r2 = yield* posted(api.Generate({ chatId: first.chat.id, parentSlotId: m2.entry.slotId, branch: false }))
      yield* eventually(() => finished(first.events, r2.entry.version.id) !== undefined)
      assert.lengthOf(seen, 2)
      assert.strictEqual(seen[1]!.path, "/v1/responses")
      assert.include(JSON.stringify(seen[1]!.body.input), "enc_uno_astra_1", "Turn 1 encrypted reasoning must replay on Turn 2")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("migration 0053 unifies legacy specialized router connections and preserves explicit wireApi overrides", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const pre0053 = Object.fromEntries(
        Object.entries(migrationDefinitions).filter(([key]) => key < "0053_")
      )
      yield* migrate(pre0053)
      const now = Date.now()
      const userId = "u-mig-test"
      yield* sql`INSERT INTO users (id, handle, display_name, role, created_at, password_hash) VALUES (${userId}, 'miguser', 'Mig User', 'user', ${now}, 'hash')`
      const makeLegacy = (id: string, kind: string, api: string, provider: string, baseUrl: string) =>
        sql`INSERT INTO connections (id, owner_user_id, name, kind, api, provider, base_url, created_at, updated_at)
            VALUES (${id}, ${userId}, ${id}, ${kind}, ${api}, ${provider}, ${baseUrl}, ${now}, ${now})`
      yield* makeLegacy("c-or-resp", "openrouter-responses", "openai-responses", "openrouter", "https://openrouter.ai/api/v1")
      yield* makeLegacy("c-uno-ant", "unorouter-anthropic", "anthropic-messages", "unorouter", "https://api.unorouter.com")
      yield* makeLegacy("c-ih-goog", "inferhub-google", "google-generative-ai", "inferhub", "https://api.inferhub.dev/v1beta")
      yield* makeLegacy("c-naga-resp", "naga-responses", "openai-responses", "naga", "https://api.naga.ac/v1")

      const makeModel = (id: string, connId: string, key: string) =>
        sql`INSERT INTO models (id, connection_id, model_key, source, overrides_json, created_at)
            VALUES (${id}, ${connId}, ${key}, 'user', '{}', ${now})`
      yield* makeModel("m-or-gpt", "c-or-resp", "openai/gpt-6.2")
      yield* makeModel("m-or-custom", "c-or-resp", "x-ai/grok-4")
      yield* makeModel("m-uno-claude", "c-uno-ant", "claude-opus-5-5")
      yield* makeModel("m-ih-gem", "c-ih-goog", "gemini-3-pro")

      // Run migration 0053 against the pre-0053 DB!
      const report = yield* migrate(migrationDefinitions)
      assert.include(report.applied, "0053_unified_routers_and_ephemeral_tail")

      const conns = yield* sql<{ id: string; kind: string; api: string; base_url: string }>`
        SELECT id, kind, api, base_url FROM connections WHERE id IN ('c-or-resp', 'c-uno-ant', 'c-ih-goog', 'c-naga-resp')`
      const byConn = new Map(conns.map((c) => [c.id, c]))
      assert.strictEqual(byConn.get("c-or-resp")!.kind, "openrouter")
      assert.strictEqual(byConn.get("c-uno-ant")!.kind, "unorouter")
      assert.strictEqual(byConn.get("c-uno-ant")!.base_url, "https://api.unorouter.com/v1")
      assert.strictEqual(byConn.get("c-ih-goog")!.kind, "inferhub")
      assert.strictEqual(byConn.get("c-ih-goog")!.base_url, "https://api.inferhub.dev/v1")
      assert.strictEqual(byConn.get("c-naga-resp")!.kind, "naga")

      const models = yield* sql<{ id: string; wire: string | null }>`
        SELECT id, json_extract(overrides_json, '$.settings.wireApi') AS wire FROM models WHERE id IN ('m-or-gpt', 'm-or-custom', 'm-uno-claude', 'm-ih-gem')`
      const byModel = new Map(models.map((m) => [m.id, m.wire]))
      assert.isNull(byModel.get("m-or-gpt"))
      assert.strictEqual(byModel.get("m-or-custom"), "openai-responses")
      assert.strictEqual(byModel.get("m-uno-claude"), "anthropic-messages")
      assert.strictEqual(byModel.get("m-ih-gem"), "google-generative-ai")

      // Verify provider_compactions.trigger_kind column exists and defaults to 'on_demand'
      const cols = yield* sql<{ name: string }>`PRAGMA table_info(provider_compactions)`
      assert.isTrue(cols.some((c) => c.name === "trigger_kind"))
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
  )
})

describe("2. OpenAI GPT-6.2+ automatic ephemeral tail routing", () => {
  it("omits top-level instructions from responsesBinding head on GPT-6.2+ while keeping them bound on older models", () => {
    const item = { type: "reasoning", id: "rs_1", encrypted_content: "enc-gpt62", summary: [] }
    const written = { connectionId: "c1", modelId: "m1" }
    const base62 = {
      model: "gpt-6.2",
      instructions: "Turn 1 ephemeral direction: whisper.",
      tools: [],
      input: [
        { role: "developer", content: "Static system prompt." },
        { role: "user", content: "Hello." }
      ]
    }
    const rec62 = thinkingRecord(responsesBinding, base62, written, [item])
    const context: Array<Message> = [
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(item) }],
        thinkingRecord: rec62
      } as unknown as AssistantMessage
    ]
    // Changing top-level `instructions` on Turn 2 MUST keep GPT-6.2 encrypted reasoning intact!
    const next62 = {
      ...base62,
      instructions: "Turn 2 completely different ephemeral direction: shout!",
      input: [...base62.input, item, { role: "user", content: "Next turn." }]
    }
    const bound62 = bindThinking(responsesBinding, next62, { context, ...written, mode: "check", run: true })
    assert.strictEqual(bound62.dropped, 0, "GPT-6.2+ ignores top-level instructions changes in prefix binding")

    // On an older model (gpt-5.4), changing `instructions` STILL invalidates prefix binding as expected.
    const base54 = { ...base62, model: "gpt-5.4" }
    const rec54 = thinkingRecord(responsesBinding, base54, written, [item])
    const ctx54: Array<Message> = [
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(item) }],
        thinkingRecord: rec54
      } as unknown as AssistantMessage
    ]
    const next54 = { ...next62, model: "gpt-5.4" }
    const bound54 = bindThinking(responsesBinding, next54, { context: ctx54, ...written, mode: "check", run: true })
    assert.strictEqual(bound54.dropped, 1, "Older models still bind top-level instructions")
  })

  it.live("routes volatile tail prompts (direction + tail notes) into top-level instructions on GPT-6.2+ while keeping static system prompt in input[0]", () =>
    Effect.gen(function* () {
      const seenBodies: Array<Record<string, unknown>> = []
      let turn = 0
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((req, res) => {
            const body = (req.body ?? {}) as Record<string, unknown>
            seenBodies.push(structuredClone(body))
            turn++
            const itemId = `msg_gpt62_${turn}`
            const rsId = `rs_gpt62_${turn}`
            const enc = `enc_gpt62_${turn}`
            const text = `GPT-6.2 reply ${turn}.`
            return responsesSse(res, [
              {
                type: "response.created",
                response: { id: `resp_${turn}`, status: "in_progress", output: [] }
              },
              {
                type: "response.output_item.added",
                output_index: 0,
                item: { type: "reasoning", id: rsId, summary: [] }
              },
              {
                type: "response.output_item.done",
                output_index: 0,
                item: { type: "reasoning", id: rsId, encrypted_content: enc, summary: [{ type: "summary_text", text: `Think ${turn}` }] }
              },
              {
                type: "response.output_item.added",
                output_index: 1,
                item: { type: "message", id: itemId, role: "assistant", content: [] }
              },
              {
                type: "response.output_text.delta",
                item_id: itemId,
                output_index: 1,
                content_index: 0,
                delta: text
              },
              {
                type: "response.output_item.done",
                output_index: 1,
                item: { type: "message", id: itemId, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }
              },
              {
                type: "response.completed",
                response: {
                  id: `resp_${turn}`,
                  status: "completed",
                  usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
                  output: [
                    { type: "reasoning", id: rsId, encrypted_content: enc, summary: [{ type: "summary_text", text: `Think ${turn}` }] },
                    { type: "message", id: itemId, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }
                  ]
                }
              }
            ])
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const first = yield* generateReply(api, {
        connection: { kind: "openai-responses", baseUrl: mock.url, apiKey: "sk-oai-test-0000" },
        modelKey: "gpt-6.2",
        model: { reasoning: true },
        content: "Turn 1 hello.",
        before: (c) =>
          api.ChangeThinkingSettings({
            chatId: c.id,
            change: { mode: "all" }
          })
      })
      const chatId = first.chat.id
      const branch1 = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
      const leaf1 = branch1.entries.at(-1)!
      // Turn 2 with a one-turn OOC direction
      const m2 = yield* posted(api.SendMessage({ chatId, parentSlotId: leaf1.slotId, branch: false, content: "Turn 2 question." }))
      const r2 = yield* posted(
        api.Generate({ chatId, parentSlotId: m2.entry.slotId, branch: false, direction: "Speak like a lighthouse keeper." })
      )
      yield* eventually(() => finished(first.events, r2.entry.version.id) !== undefined)

      // Turn 3 without direction — Turn 1 & Turn 2 encrypted reasoning MUST stay intact!
      const m3 = yield* posted(api.SendMessage({ chatId, parentSlotId: r2.entry.slotId, branch: false, content: "Turn 3 follow-up." }))
      const r3 = yield* posted(api.Generate({ chatId, parentSlotId: m3.entry.slotId, branch: false }))
      yield* eventually(() => finished(first.events, r3.entry.version.id) !== undefined)

      assert.lengthOf(seenBodies, 3)
      const req2 = seenBodies[1]!
      const req3 = seenBodies[2]!
      const input2 = req2.input as Array<{ role?: string; type?: string; content?: unknown }>
      assert.strictEqual(input2[0]!.role, "developer", "Static system prompt stays in input[0] as developer")
      assert.include(String(req2.instructions ?? ""), "Speak like a lighthouse keeper.", "OOC direction routes to top-level instructions")
      assert.notInclude(JSON.stringify(input2), "Speak like a lighthouse keeper.", "OOC direction does not pollute input[] history")
      // Turn 3 carries Turn 2's encrypted reasoning item despite Turn 2's instructions disappearing!
      assert.include(JSON.stringify(req3.input), "enc_gpt62_2", "Turn 2 encrypted reasoning survived into Turn 3")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("3. Compaction mode (`auto`/`native`/`lcm`) & OpenRouter inline threshold compaction", () => {
  it("resolves compactionMode defaults, legacy booleans, and nativeCompactionStrategy accurately", () => {
    assert.strictEqual(LCM_BUILTIN.providerCompaction, "auto")
    assert.strictEqual(compactionMode(true), "native")
    assert.strictEqual(compactionMode(false), "lcm")
    assert.strictEqual(compactionMode("auto"), "auto")
    assert.strictEqual(resolveLcm({ enabled: true, providerCompaction: true }, null).providerCompaction, "native")
    assert.strictEqual(resolveLcm({ enabled: true, providerCompaction: false }, null).providerCompaction, "lcm")
    assert.strictEqual(resolveLcm({ enabled: true }, null).providerCompaction, "auto")

    assert.isTrue(effectiveProviderCompaction("auto", "all"))
    assert.isTrue(effectiveProviderCompaction("auto", "last_n"))
    assert.isFalse(effectiveProviderCompaction("auto", "off"))
    assert.isTrue(effectiveProviderCompaction("native", "off"))
    assert.isFalse(effectiveProviderCompaction("lcm", "all"))

    // Unified routers (unorouter/inferhub/naga) on anthropic-messages support on_demand compaction
    assert.strictEqual(nativeCompactionFormat({ kind: "unorouter", api: "anthropic-messages", key: "claude-opus-5-5" }), "anthropic_compaction")
    assert.strictEqual(nativeCompactionFormat({ kind: "inferhub", api: "anthropic-messages", key: "cc/claude-opus-5-5" }), "anthropic_compaction")
    assert.strictEqual(nativeCompactionFormat({ kind: "naga", api: "anthropic-messages", key: "claude-sonnet-5" }), "anthropic_compaction")

    // OpenRouter uses inline_threshold (50K floor for Claude Anthropic Messages, 1K floor for OpenAI Responses)
    assert.deepStrictEqual(
      nativeCompactionStrategy({ kind: "openrouter", provider: "openrouter", api: "anthropic-messages", key: "anthropic/claude-opus-5-5" }),
      { mode: "inline_threshold", format: "anthropic_compaction", minThreshold: 50_000 }
    )
    assert.deepStrictEqual(
      nativeCompactionStrategy({ kind: "openrouter", provider: "openrouter", api: "openai-responses", key: "openai/gpt-6.2" }),
      { mode: "inline_threshold", format: "openai_encrypted", minThreshold: 1_000 }
    )
    assert.isNull(
      nativeCompactionStrategy({ kind: "openrouter", provider: "openrouter", api: "openai-responses", key: "deepseek/deepseek-r1" })
    )
  })

  it("applies inline threshold compaction, captures SSE compaction blocks, merges inline Anthropic blocks cleanly, and verifies kept thinking via coveredPrefixHash", () => {
    // A. Anthropic compact_20260112 on OpenRouter (clamps 20K -> 50K, omits beta header on OpenRouter)
    const antPayload = applyInlineThresholdCompaction(
      { model: "anthropic/claude-opus-5-5", messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }] },
      { format: "anthropic_compaction", threshold: 20_000, isOpenRouter: true }
    )
    assert.deepStrictEqual(antPayload.context_management, {
      edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 50_000 }, pause_after_compaction: false }]
    })
    assert.isUndefined(antPayload.betas)

    // Capture Anthropic compaction block from SSE deltas
    const antCollector = createInlineCompactionCollector("anthropic-messages")
    antCollector.observe({ type: "content_block_start", index: 0, content_block: { type: "compaction", content: "" } })
    antCollector.observe({ type: "content_block_delta", index: 0, delta: { type: "compaction_delta", content: "Summary of " } })
    antCollector.observe({ type: "content_block_delta", index: 0, delta: { type: "compaction_delta", content: "turns 1-10." } })
    antCollector.observe({ type: "content_block_stop", index: 0 })
    const capturedAnt = antCollector.finish()
    assert.isNotNull(capturedAnt)
    assert.strictEqual(capturedAnt!.format, "anthropic_compaction")
    assert.strictEqual(capturedAnt!.contentText, "Summary of turns 1-10.")

    // Verify coveredPrefixHash + merged injection keeps A_{n+1}'s thinking valid across compaction!
    const written = { connectionId: "c-or", modelId: "m-claude" }
    const preCompReq = {
      model: "anthropic/claude-opus-5-5",
      system: [{ type: "text", text: "System." }],
      tools: [],
      messages: [
        { role: "user", content: [{ type: "text", text: "Turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "Reply 1" }] },
        { role: "user", content: [{ type: "text", text: "Turn 2" }] }
      ]
    }
    const coveredHash = computeCoveredPrefixHash(anthropicBinding, preCompReq, written)
    const replyRec = thinkingRecord(anthropicBinding, preCompReq, written)
    const injected = injectNativeCompaction(
      "anthropic-messages",
      {
        model: "anthropic/claude-opus-5-5",
        system: [{ type: "text", text: "System." }],
        tools: [],
        messages: [
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Post-compaction thought.", signature: "sig-after-inline" },
              { type: "text", text: "Reply 2." }
            ]
          },
          { role: "user", content: [{ type: "text", text: "Turn 3." }] }
        ]
      },
      {
        format: "anthropic_compaction",
        payloadJson: capturedAnt!.payloadJson,
        coveredPrefixHash: coveredHash,
        degraded: false,
        triggerKind: "inline"
      },
      undefined,
      { isOpenRouter: true }
    )
    // Inline Anthropic compaction merges into existing[0] assistant message (no consecutive assistant messages!)
    const msgs = injected.payload.messages as Array<{ role: string; content: Array<{ type: string }> }>
    assert.lengthOf(msgs, 2)
    assert.strictEqual(msgs[0]!.role, "assistant")
    assert.strictEqual(msgs[0]!.content[0]!.type, "compaction")
    assert.strictEqual(msgs[0]!.content[1]!.type, "thinking")
    assert.strictEqual(msgs[1]!.role, "user")
    assert.isUndefined(injected.payload.betas)
    assert.isDefined(injected.compactionPrefixes)

    const ctx: Array<Message> = [
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "Post-compaction thought.", thinkingSignature: "sig-after-inline" }],
        thinkingRecord: replyRec
      } as unknown as AssistantMessage
    ]
    const bound = bindThinking(anthropicBinding, injected.payload, {
      context: ctx,
      ...written,
      mode: "check",
      compactionPrefixes: injected.compactionPrefixes,
      run: true
    })
    assert.strictEqual(bound.dropped, 0, "kept assistant thinking immediately following inline compaction survives bindThinking")

    // B. OpenAI Responses inline compaction preserves leading developer item at input[0]
    const oaiPayload = applyInlineThresholdCompaction(
      { model: "openai/gpt-6.2", input: [{ role: "developer", content: "Sys" }] },
      { format: "openai_encrypted", threshold: 20_000, isOpenRouter: true }
    )
    assert.deepStrictEqual(oaiPayload.context_management, [{ type: "compaction", compact_threshold: 20_000 }])
    const oaiCollector = createInlineCompactionCollector("openai-responses")
    oaiCollector.observe({
      type: "response.output_item.done",
      item: { type: "compaction", id: "cmp_or_1", encrypted_content: "enc-cmp-or-1" }
    })
    const capturedOai = oaiCollector.finish()
    assert.isNotNull(capturedOai)
    const injectedOai = injectNativeCompaction(
      "openai-responses",
      {
        model: "openai/gpt-6.2",
        input: [
          { role: "developer", content: "Static system" },
          { role: "user", content: "Next turn" }
        ]
      },
      {
        format: "openai_encrypted",
        payloadJson: capturedOai!.payloadJson,
        coveredPrefixHash: "h1:c1",
        degraded: false,
        triggerKind: "inline"
      }
    )
    const oaiInput = injectedOai.payload.input as Array<{ role?: string; type?: string }>
    assert.strictEqual(oaiInput[0]!.role, "developer", "Leading developer prompt stays at input[0]")
    assert.strictEqual(oaiInput[1]!.type, "compaction")
    assert.strictEqual(oaiInput[2]!.role, "user")
  })

  it.live("runs OpenRouter Responses inline compaction end-to-end: sends context_management, persists trigger_kind='inline', replays on next turn, skips on swipe, and suppresses rolling LCM", () =>
    Effect.gen(function* () {
      const seenBodies: Array<Record<string, unknown>> = []
      let turn = 0
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((req, res) => {
            const body = (req.body ?? {}) as Record<string, unknown>
            seenBodies.push(structuredClone(body))
            turn++
            const itemId = `msg_or_oai_${turn}`
            const text = `OpenRouter GPT reply ${turn}.`
            // Emit an inline compaction item on Turn 2!
            const emitCompaction = turn === 2
            const compItem = { type: "compaction", id: "cmp_inline_t2", encrypted_content: "enc-inline-t2" }
            return responsesSse(res, [
              {
                type: "response.created",
                response: { id: `resp_${turn}`, status: "in_progress", output: [] }
              },
              ...(emitCompaction
                ? [{ type: "response.output_item.done", output_index: 0, item: compItem }]
                : []),
              {
                type: "response.output_text.delta",
                item_id: itemId,
                output_index: 1,
                content_index: 0,
                delta: text
              },
              {
                type: "response.output_item.done",
                output_index: 1,
                item: { type: "message", id: itemId, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }
              },
              {
                type: "response.completed",
                response: {
                  id: `resp_${turn}`,
                  status: "completed",
                  usage: { input_tokens: 500, output_tokens: 30, total_tokens: 530 },
                  output: [
                    ...(emitCompaction ? [compItem] : []),
                    { type: "message", id: itemId, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }
                  ]
                }
              }
            ])
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const reader = yield* Reader
      const user = yield* api.Whoami()
      const first = yield* generateReply(api, {
        connection: { kind: "openrouter", baseUrl: `${mock.url}/api/v1`, apiKey: "sk-or-test-0000" },
        modelKey: "openai/gpt-6.2",
        model: { reasoning: true },
        content: "Turn 1 prompt. " + "alpha ".repeat(120),
        before: (c) =>
          Effect.gen(function* () {
            yield* api.ChangeThinkingSettings({ chatId: c.id, change: { mode: "all" } })
            yield* api.ChangeLcmSettings({
              chatId: c.id,
              change: { enabled: true, providerCompaction: "auto", recentTarget: 100, recentMax: 350, leafInput: 150, leafTarget: 80 }
            })
          })
      })
      const chatId = first.chat.id
      const branch1 = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
      const leaf1 = branch1.entries.at(-1)!

      // Turn 2: sends context_management with compact_threshold >= 1000, server returns inline compaction item!
      const m2 = yield* posted(
        api.SendMessage({ chatId, parentSlotId: leaf1.slotId, branch: false, content: "Turn 2 prompt. " + "beta ".repeat(120) })
      )
      const r2 = yield* posted(api.Generate({ chatId, parentSlotId: m2.entry.slotId, branch: false }))
      yield* eventually(() => finished(first.events, r2.entry.version.id) !== undefined)

      assert.deepStrictEqual(seenBodies[1]!.context_management, [{ type: "compaction", compact_threshold: 1000 }])
      const comps = yield* api.ListProviderCompactions({ chatId, leafSlotId: r2.entry.slotId })
      assert.lengthOf(comps, 1, "inline compaction persisted in provider_compactions")
      assert.strictEqual(comps[0]!.format, "openai_encrypted")
      assert.strictEqual(comps[0]!.lastSlotId, m2.entry.slotId)

      // PlanSummaries defers rolling text LCM while inline threshold compaction is active!
      const planned = yield* reader.PlanSummaries({ userId: user.id, chatId, leafSlotId: r2.entry.slotId, reason: "reply" })
      assert.lengthOf(planned.chunks, 0, "rolling LCM chunks are suppressed while inline threshold compaction handles compaction")

      // Swiping Turn 2 (assembling at leaf = m2) MUST NOT select the inline compaction covering m2 itself!
      const swipeCtx = yield* reader.AssembleContext({
        userId: user.id,
        chatId,
        slotId: r2.entry.slotId,
        versionId: r2.entry.version.id,
        now: Date.now(),
        timeZone: "UTC",
        frozen: {}
      })
      const swipeGen = JSON.parse(swipeCtx.generation) as { request: { providerCompaction?: unknown } }
      assert.isUndefined(swipeGen.request.providerCompaction, "swiping the turn that triggered inline compaction skips full-coverage inline compaction")

      // Turn 3: sends the persisted inline compaction item in input[] after developer!
      const m3 = yield* posted(api.SendMessage({ chatId, parentSlotId: r2.entry.slotId, branch: false, content: "Turn 3 prompt." }))
      const r3 = yield* posted(api.Generate({ chatId, parentSlotId: m3.entry.slotId, branch: false }))
      yield* eventually(() => finished(first.events, r3.entry.version.id) !== undefined)

      const req3Input = seenBodies[2]!.input as Array<{ role?: string; type?: string; encrypted_content?: string }>
      assert.strictEqual(req3Input[0]!.role, "developer")
      assert.isTrue(
        req3Input.some((i) => i.type === "compaction" && i.encrypted_content === "enc-inline-t2"),
        "Turn 3 injects the stored inline compaction item"
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

describe("4. Thinking recovery, post-reset latch fix, reference-point reset & Thinking Health CTAs", () => {
  it("bindThinking recovers post-reset thinking blocks instead of latching dropping=true forever", () => {
    const written = { connectionId: "conn-a", modelId: "model-a" }
    const base = {
      model: "claude-opus-5-5",
      system: [{ type: "text", text: "System." }],
      tools: [],
      messages: [{ role: "user", content: [{ type: "text", text: "Turn 1 (edited)" }] }]
    }
    // Turn 1 was recorded under a DIFFERENT earlier prefix ("Turn 1 (original)") -> will fail prefix match!
    const oldReq = { ...base, messages: [{ role: "user", content: [{ type: "text", text: "Turn 1 (original)" }] }] }
    const rec1 = thinkingRecord(anthropicBinding, oldReq, written)

    // Turn 2 was generated AFTER the edit (with Turn 1's thinking stripped, so prev: null)
    const msg1Wire = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Stale T1.", signature: "sig-t1" },
        { type: "text", text: "Reply 1." }
      ]
    }
    const req2 = {
      ...base,
      messages: [
        base.messages[0]!,
        { role: "assistant", content: [{ type: "text", text: "Reply 1." }] },
        { role: "user", content: [{ type: "text", text: "Turn 2" }] }
      ]
    }
    const rec2 = thinkingRecord(anthropicBinding, req2, written)

    // Turn 3 followed Turn 2 cleanly (prev = keyOf("sig-t2"))
    const msg2Wire = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Fresh T2.", signature: "sig-t2" },
        { type: "text", text: "Reply 2." }
      ]
    }
    const req3 = {
      ...base,
      messages: [...req2.messages, msg2Wire, { role: "user", content: [{ type: "text", text: "Turn 3" }] }]
    }
    const rec3 = thinkingRecord(anthropicBinding, req3, written)
    const msg3Wire = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Fresh T3.", signature: "sig-t3" },
        { type: "text", text: "Reply 3." }
      ]
    }

    const turn4Payload = {
      ...base,
      messages: [
        base.messages[0]!,
        msg1Wire,
        { role: "user", content: [{ type: "text", text: "Turn 2" }] },
        msg2Wire,
        { role: "user", content: [{ type: "text", text: "Turn 3" }] },
        msg3Wire,
        { role: "user", content: [{ type: "text", text: "Turn 4" }] }
      ]
    }
    const pi: Array<Message> = [
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "Stale T1.", thinkingSignature: "sig-t1" }],
        thinkingRecord: rec1
      } as unknown as AssistantMessage,
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "Fresh T2.", thinkingSignature: "sig-t2" }],
        thinkingRecord: rec2
      } as unknown as AssistantMessage,
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "Fresh T3.", thinkingSignature: "sig-t3" }],
        thinkingRecord: rec3
      } as unknown as AssistantMessage
    ]
    const bound = bindThinking(anthropicBinding, turn4Payload, {
      context: pi,
      ...written,
      mode: "check",
      run: true
    })
    const remainingSigs = (bound.payload.messages as Array<{ role: string; content: Array<{ type: string; signature?: string }> }>)
      .flatMap((m) => (m.role === "assistant" ? m.content : []))
      .filter((b) => b.type === "thinking")
      .map((b) => b.signature)
    assert.strictEqual(bound.dropped, 1, "only stale Turn 1 thinking is dropped")
    assert.deepStrictEqual(remainingSigs, ["sig-t2", "sig-t3"], "post-reset chain Turn 2 & Turn 3 BOTH survive")
  })

  it.live(
    "recovers preserved thinking via delete, fork, and MoveNoteToTail + swipe, resets Thinking Health reference point, and supports 1-click CTAs",
    () =>
      Effect.gen(function* () {
        let turn = 0
        const bodies: Array<AnthropicBody> = []
        const fake = enforcingAnthropic({
          reply: (body) => {
            bodies.push(structuredClone(body))
            turn++
            return { thinking: `Recovery thought ${turn}.`, text: `Recovery reply ${turn}.` }
          }
        })
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockProvider(fake.handler)),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const writer = yield* Writer
        const user = yield* api.Whoami()

        const first = yield* generateReply(api, {
          connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
          modelKey: "claude-opus-5-5",
          model: {},
          content: "Turn 1 start.",
          before: (c) =>
            api.ChangeThinkingSettings({
              chatId: c.id,
              change: { mode: "all" }
            })
        })
        const chatId = first.chat.id
        const path1 = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        const r1 = path1.entries.at(-1)!

        // 1. Check Thinking Health CTAs: summaries_off, lore_above_history, and sliding_note (`depth: 2` warns, `depth: 0` does not)
        const bookDoc: LorebookDoc = {
          schema_version: LOREBOOK_SCHEMA_VERSION,
          name: "Test Book",
          description: "",
          scan_depth: null,
          token_budget: null,
          recursive_scanning: null,
          extensions: {},
          entries: [{ ...newLorebookEntry(1), keys: ["beacon"], content: "Beacon note." }]
        }
        const book = yield* writer.CreateEntity({
          userId: user.id,
          kind: "lorebook",
          label: "Test Book",
          subtitle: "",
          schemaVersion: 1,
          origin: "user",
          sourcePath: null,
          doc: bookDoc
        })
        yield* api.ChangeCast({ chatId, slotId: r1.slotId, change: { _tag: "Lorebook", ref: book.ref.id, active: true } })
        yield* api.ChangeCast({ chatId, slotId: r1.slotId, change: { _tag: "LoreBelowHistory", on: false } })
        yield* api.ChangeLcmSettings({ chatId, change: { enabled: false } })

        const depth2Note = yield* writer.CreateEntity({
          userId: user.id,
          kind: "note",
          label: "Sliding Note",
          subtitle: "",
          schemaVersion: NOTE_SCHEMA_VERSION,
          origin: "user",
          sourcePath: null,
          doc: {
            schema_version: NOTE_SCHEMA_VERSION,
            owner: { chat: chatId },
            title: "Sliding Note",
            content: "Slides every turn.",
            placement: { mode: "depth", depth: 2, role: "system" },
            exportable: true
          } satisfies NoteDoc
        })
        const depth0Note = yield* writer.CreateEntity({
          userId: user.id,
          kind: "note",
          label: "Tail Depth-0 Note",
          subtitle: "",
          schemaVersion: NOTE_SCHEMA_VERSION,
          origin: "user",
          sourcePath: null,
          doc: {
            schema_version: NOTE_SCHEMA_VERSION,
            owner: { chat: chatId },
            title: "Tail Depth-0 Note",
            content: "Sits at depth 0.",
            placement: { mode: "depth", depth: 0, role: "system" },
            exportable: true
          } satisfies NoteDoc
        })
        yield* writer.AddStateEvent({ userId: user.id, chatId, slotId: r1.slotId, versionId: r1.version.id, scope: null, data: { key: "note.activate", value: { note: depth2Note.ref.entityId } } })
        yield* writer.AddStateEvent({ userId: user.id, chatId, slotId: r1.slotId, versionId: r1.version.id, scope: null, data: { key: "note.activate", value: { note: depth0Note.ref.entityId } } })

        const healthBefore = (yield* api.GetNextContext({ chatId, leafSlotId: r1.slotId })).thinking?.health
        assert.isDefined(healthBefore)
        const codesBefore = healthBefore!.blockers.map((b) => b.code)
        assert.include(codesBefore, "summaries_off")
        assert.include(codesBefore, "lore_above_history")
        assert.include(codesBefore, "sliding_note")
        assert.lengthOf(healthBefore!.depthNotes ?? [], 1, "only depth > 0 notes appear in depthNotes (depth 0 excluded)")
        assert.strictEqual(healthBefore!.depthNotes![0]!.entity, depth2Note.ref.entityId)

        // Execute all 3 one-click CTAs!
        yield* api.ChangeLcmSettings({ chatId, change: { enabled: true, providerCompaction: "auto" } })
        yield* api.ChangeCast({ chatId, slotId: r1.slotId, change: { _tag: "LoreBelowHistory", on: true } })
        yield* api.MoveNoteToTail({ chatId, entityId: depth2Note.ref.entityId })

        const healthAfterCtas = (yield* api.GetNextContext({ chatId, leafSlotId: r1.slotId })).thinking?.health
        const codesAfter = healthAfterCtas!.blockers.map((b) => b.code)
        assert.notInclude(codesAfter, "summaries_off")
        assert.notInclude(codesAfter, "lore_above_history")
        assert.notInclude(codesAfter, "sliding_note")

        // Edit Turn 1's user message so Turn 1's thinking genuinely breaks (simulating a mid-chat reset),
        // then generate Turn 2 and Turn 3 cleanly so Thinking Health resets the reference point!
        const u1 = path1.entries.find((e) => e.side === "user")!
        yield* api.EditVersion({
          slotId: u1.slotId,
          sourceVersionId: u1.version.id,
          expectedRowVersion: u1.version.rowVersion,
          content: "Turn 1 start (edited after Turn 1)."
        })

        // Generate Turn 2 cleanly (Turn 1 was broken by the edit -> Turn 2 starts a fresh post-reset chain!)
        const m2 = yield* posted(api.SendMessage({ chatId, parentSlotId: r1.slotId, branch: false, content: "Turn 2 fresh." }))
        const r2 = yield* posted(api.Generate({ chatId, parentSlotId: m2.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r2.entry.version.id) !== undefined)

        // Generate Turn 3 cleanly -> Turn 2's thinking MUST be preserved, and Thinking Health resets reference point!
        const m3 = yield* posted(api.SendMessage({ chatId, parentSlotId: r2.entry.slotId, branch: false, content: "Turn 3 steady." }))
        const r3 = yield* posted(api.Generate({ chatId, parentSlotId: m3.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r3.entry.version.id) !== undefined)

        const healthPostReset = (yield* api.GetNextContext({ chatId, leafSlotId: r3.entry.slotId })).thinking?.health
        assert.isDefined(healthPostReset)
        assert.isAtLeast(healthPostReset!.preservedCount, 2, "Turn 2 & Turn 3 thinking are preserved after reset")
        assert.isDefined(healthPostReset!.preservedSinceNumber, "reference point recorded after earlier reset")
        assert.isAbove(healthPostReset!.historicalDroppedCount ?? 0, 0, "pre-reset Turn 1 recorded as historical info")
        assert.isFalse(
          healthPostReset!.blockers.some((b) => b.code === "thinking_dropped"),
          "no live warning when newest chain is healthy"
        )
        assert.isTrue(
          healthPostReset!.blockers.some((b) => b.code === "thinking_reset_history" && b.severity === "info"),
          "historical pre-reset turns reported as neutral info note"
        )

        // 2. Recovery via DELETE: send Turn 4, edit Turn 3 (breaks Turn 3 thinking), verify warning, then delete Turn 4/broken edit OR delete a broken trailing turn!
        // First test FORK recovery from r2 (before any break on r3):
        const m3Fork = yield* posted(
          api.SendMessage({ chatId, parentSlotId: r2.entry.slotId, branch: true, content: "Forked Turn 3." })
        )
        const forkNext = yield* api.GetNextContext({ chatId, leafSlotId: m3Fork.entry.slotId })
        assert.isTrue(
          (forkNext.thinking?.items ?? []).some((i) => i.versionId === r2.entry.version.id && i.sent === true),
          "forking from r2 recovers r2's signed thinking cleanly"
        )

        // 3. Recovery via DELETE of a broken trailing turn (on the original main fork `first.chat.currentForkId`):
        // Edit m3 (the user message before r3), which breaks r3's prefix while keeping r3's recorded thinking ->
        // surfaces active `thinking_dropped` warning! Deleting r3 restores clean preserved thinking from r2.
        const mainForkId = first.chat.currentForkId
        yield* api.EditVersion({
          slotId: m3.entry.slotId,
          forkId: mainForkId,
          sourceVersionId: m3.entry.version.id,
          expectedRowVersion: m3.entry.version.rowVersion,
          content: "Turn 3 edited before r3 -> invalidates r3 prefix."
        })
        const afterEditHealth = (
          yield* api.GetNextContext({ chatId, forkId: mainForkId, leafSlotId: r3.entry.slotId })
        ).thinking?.health
        assert.isTrue(
          afterEditHealth!.blockers.some((b) => b.code === "thinking_dropped" && b.severity === "warning"),
          `editing message before latest reply surfaces active thinking_dropped warning: ${JSON.stringify(afterEditHealth)}`
        )
        // Delete the broken r3 slot -> active leaf falls back to m3, where r2's thinking is preserved again!
        yield* api.DeleteMessage({ slotId: r3.entry.slotId, forkId: mainForkId })
        const afterDeleteNext = yield* api.GetNextContext({ chatId, forkId: mainForkId, leafSlotId: m3.entry.slotId })
        assert.isTrue(
          (afterDeleteNext.thinking?.items ?? []).some((i) => i.versionId === r2.entry.version.id && i.sent === true),
          "deleting broken trailing reply restores preserved thinking from r2"
        )
        assert.isFalse(
          (afterDeleteNext.thinking?.health?.blockers ?? []).some((b) => b.code === "thinking_dropped"),
          "warning clears once broken trailing reply is deleted"
        )

        // 4. Recovery via FIX-SETTINGS + SWIPE: regenerate reply at m3 -> new reply restores clean preserved chain!
        const r3Recovered = yield* posted(
          api.Generate({ chatId, forkId: mainForkId, parentSlotId: m3.entry.slotId, branch: false })
        )
        yield* eventually(() => finished(first.events, r3Recovered.entry.version.id) !== undefined)
        const afterSwipeNext = yield* api.GetNextContext({
          chatId,
          forkId: mainForkId,
          leafSlotId: r3Recovered.entry.slotId
        })
        assert.isTrue(
          (afterSwipeNext.thinking?.items ?? []).some((i) => i.versionId === r3Recovered.entry.version.id && i.sent === true) &&
            (afterSwipeNext.thinking?.items ?? []).some((i) => i.versionId === r2.entry.version.id && i.sent === true),
          "generating a fresh swipe restores full unbroken preserved thinking chain"
        )
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it("defaultLeafPlanner keepTurnPairs never splits a human turn from its model reply", () => {
    const mk = (id: string, pos: number, writer: "human" | "model", len: number) => ({
      id: id as never,
      parent: pos === 0 ? null : `s${pos - 1}`,
      depth: pos,
      position: pos,
      previous: pos === 0 ? null : `s${pos - 1}`,
      inserted: 0,
      content: "x".repeat(len),
      contentLength: len,
      versionId: `v${pos}` as never,
      writer,
      amendCount: 0,
      generating: 0,
      children: 1
    })
    // [greeting (model), U1 (human), A1 (model), U2 (human), A2 (model), U3 (human), A3 (model)]
    const raw = [
      mk("s0", 0, "model", 60),
      mk("s1", 1, "human", 60),
      mk("s2", 2, "model", 60),
      mk("s3", 3, "human", 60),
      mk("s4", 4, "model", 60),
      mk("s5", 5, "human", 60),
      mk("s6", 6, "model", 60)
    ]
    // Without keepTurnPairs, recent.target = 40 keeps [s4, s5, s6] and cuts right after s3 (U2)!
    const splitChunks = defaultLeafPlanner.plan({
      raw,
      recent: { target: 40, maximum: 80 },
      leafInput: 90,
      target: 50,
      covered: new Set(),
      held: new Set(),
      limit: 4
    })
    assert.strictEqual(splitChunks[0]!.inputs.at(-1)!.slotId, "s3")

    // With keepTurnPairs: true, trims s3 (U2) back to s2 (A1) so (U2, A2) stay together for clear_at + thinking replay.
    const pairChunks = defaultLeafPlanner.plan({
      raw,
      recent: { target: 40, maximum: 80 },
      leafInput: 90,
      target: 50,
      covered: new Set(),
      held: new Set(),
      limit: 4,
      keepTurnPairs: true
    })
    assert.lengthOf(pairChunks, 1)
    assert.strictEqual(pairChunks[0]!.inputs.at(-1)!.slotId, "s2", "chunk must end on completed model turn s2, not user turn s3")
  })

  it.live(
    "warns in Thinking Health when a tool-using reply stage has Persistent Agent off on a prefix-locked model, and clears when enabled on the stage",
    () =>
      Effect.gen(function* () {
        const fake = enforcingAnthropic({
          reply: () => ({ thinking: "Think.", text: "Reply." })
        })
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockProvider(fake.handler)),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const writer = yield* Writer
        const user = yield* api.Whoami()

        const makeWorkflowDoc = (continuity: "per_turn" | "persistent"): WorkflowDoc => ({
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: {
            models: [builtinModelSlot("main")],
            presets: [builtinPresetSlot("main")],
            tools: []
          },
          stages: [
            {
              id: "reply",
              name: "Story Writer",
              enabled: true,
              kind: "reply",
              after: [],
              blocking: true,
              modelSlot: "main",
              presetSlot: "main",
              builtinTools: ["search_history"],
              toolSlots: [],
              instructions: "",
              handoffs: [],
              continuity
            }
          ]
        })

        const perTurnWf = yield* writer.CreateEntity({
          userId: user.id,
          kind: "workflow",
          label: "Per-turn Tool Writer",
          subtitle: "",
          schemaVersion: WORKFLOW_SCHEMA_VERSION,
          origin: "user",
          sourcePath: null,
          doc: makeWorkflowDoc("per_turn")
        })
        const persistentWf = yield* writer.CreateEntity({
          userId: user.id,
          kind: "workflow",
          label: "Persistent Tool Writer",
          subtitle: "",
          schemaVersion: WORKFLOW_SCHEMA_VERSION,
          origin: "user",
          sourcePath: null,
          doc: makeWorkflowDoc("persistent")
        })

        const first = yield* generateReply(api, {
          connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
          modelKey: "claude-opus-5-5",
          model: {},
          before: (c) => api.ChangeThinkingSettings({ chatId: c.id, change: { mode: "all" } })
        })
        const chatId = first.chat.id
        const branch = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        const leaf = branch.entries.at(-1)!

        // Plain chat (no tool workflow): no non_persistent_tool_stage warning
        const plainHealth = (yield* api.GetNextContext({ chatId, leafSlotId: leaf.slotId })).thinking?.health
        assert.isDefined(plainHealth)
        assert.isFalse(plainHealth!.blockers.some((b) => b.code === "non_persistent_tool_stage"))

        // Attach tool-using reply workflow with Persistent Agent OFF -> surfaces warning
        yield* api.ChangeCast({
          chatId,
          slotId: leaf.slotId,
          change: { _tag: "Workflow", ref: perTurnWf.ref.id }
        })
        const perTurnHealth = (yield* api.GetNextContext({ chatId, leafSlotId: leaf.slotId })).thinking?.health
        assert.isDefined(perTurnHealth)
        assert.strictEqual(perTurnHealth!.continuity, "per_turn")
        assert.isTrue(
          perTurnHealth!.blockers.some((b) => b.code === "non_persistent_tool_stage" && b.severity === "warning"),
          `expected non_persistent_tool_stage warning, got ${JSON.stringify(perTurnHealth!.blockers)}`
        )

        // Switch to Persistent Agent ON on the workflow stage -> warning clears and continuity reflects persistent
        yield* api.ChangeCast({
          chatId,
          slotId: leaf.slotId,
          change: { _tag: "Workflow", ref: persistentWf.ref.id }
        })
        const persistentHealth = (yield* api.GetNextContext({ chatId, leafSlotId: leaf.slotId })).thinking?.health
        assert.isDefined(persistentHealth)
        assert.strictEqual(persistentHealth!.continuity, "persistent")
        assert.isFalse(
          persistentHealth!.blockers.some((b) => b.code === "non_persistent_tool_stage"),
          "warning clears once Persistent Agent is enabled on the workflow stage"
        )
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live(
    "replays OpenRouter Gemini reasoning_details as unrestricted across edits and connection setting changes",
    () =>
      Effect.gen(function* () {
        let turn = 0
        const seenBodies: Array<Record<string, unknown>> = []
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((req, res) => {
              if (req.path.endsWith("/chat/completions")) {
                seenBodies.push(structuredClone((req.body ?? {}) as Record<string, unknown>))
                turn++
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
                const chunk1 = {
                  id: `chatcmpl-${turn}`,
                  object: "chat.completion.chunk",
                  created: 1,
                  model: "google/gemini-4-neon",
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: "assistant",
                        reasoning_details: [
                          { type: "reasoning.summary", summary: `Gemini summary ${turn}.` },
                          { type: "reasoning.encrypted", data: `enc-gem-${turn}`, id: `rs_${turn}` }
                        ]
                      },
                      finish_reason: null
                    }
                  ]
                }
                const chunk2 = {
                  id: `chatcmpl-${turn}`,
                  object: "chat.completion.chunk",
                  created: 1,
                  model: "google/gemini-4-neon",
                  choices: [{ index: 0, delta: { content: `Gemini reply ${turn}.` }, finish_reason: "stop" }],
                  usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
                }
                res.write(`data: ${JSON.stringify(chunk1)}\n\ndata: ${JSON.stringify(chunk2)}\n\ndata: [DONE]\n\n`)
                res.end()
                return
              }
              json(res, 404, {})
            })
          ),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const first = yield* generateReply(api, {
          connection: { kind: "openrouter", baseUrl: `${mock.url}/v1`, apiKey: "sk-or-test-0000" },
          modelKey: "google/gemini-4-neon",
          model: { reasoning: true },
          content: "First question for Gemini.",
          before: (c) => api.ChangeThinkingSettings({ chatId: c.id, change: { mode: "all" } })
        })
        const chatId = first.chat.id
        const path1 = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        const u1 = path1.entries.find((e) => e.side === "user")!
        const r1 = path1.entries.at(-1)!

        // Edit Turn 1 user message AND edit OpenRouter connection settings (bumping cache_revision):
        // Gemini 4 Neon is unrestricted -> reasoning_details MUST still be replayed cleanly!
        yield* api.EditVersion({
          slotId: u1.slotId,
          sourceVersionId: u1.version.id,
          expectedRowVersion: u1.version.rowVersion,
          content: "First question for Gemini (edited)."
        })
        const conns = yield* api.ListConnections()
        const orConn = conns.find((c) => c.id === first.connection.id)!
        yield* api.UpdateConnection({
          connectionId: orConn.id,
          expectedRowVersion: orConn.rowVersion,
          settings: {
            name: orConn.name,
            baseUrl: orConn.baseUrl,
            compat: { ...orConn.compat, supportsStore: false },
            cacheTtlS: orConn.cacheTtlS,
            maxConcurrent: orConn.maxConcurrent,
            presetOverrideRefId: orConn.presetOverrideRefId
          }
        })

        const next = yield* api.GetNextContext({ chatId, leafSlotId: r1.slotId })
        assert.strictEqual(next.thinking?.health?.binding, "unbound")
        assert.isTrue(
          (next.thinking?.items ?? []).some((i) => i.versionId === r1.version.id && i.sent === true),
          `expected Gemini reasoning_details to be sent despite edit + cache_revision bump, got ${JSON.stringify(next.thinking)}`
        )

        const m2 = yield* posted(api.SendMessage({ chatId, parentSlotId: r1.slotId, branch: false, content: "Second question." }))
        const r2 = yield* posted(api.Generate({ chatId, parentSlotId: m2.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r2.entry.version.id) !== undefined)
        const sentMessages = (seenBodies.at(-1)?.messages ?? []) as Array<Record<string, unknown>>
        const replayedAssistant = sentMessages.find((m) => m.role === "assistant" && m.content === "Gemini reply 1.")
        assert.isDefined(replayedAssistant?.reasoning_details, "OpenRouter Gemini Turn 2 carries Turn 1 reasoning_details")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live(
    "carries real unsigned thinking across providers (OpenRouter DeepSeek -> DeepSeek direct) while blocking signed summaries (Gemini -> DeepSeek)",
    () =>
      Effect.gen(function* () {
        const dsBodies: Array<Record<string, unknown>> = []
        const mockOr = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((req, res) => {
              const body = (req.body ?? {}) as Record<string, unknown>
              const modelKey = String(body.model ?? "")
              res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
              const chunk1 = modelKey.includes("gemini")
                ? {
                    id: "cmpl-gem",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: modelKey,
                    choices: [
                      {
                        index: 0,
                        delta: {
                          role: "assistant",
                          reasoning_details: [
                            { type: "reasoning.summary", summary: "Gemini summarized thought." },
                            { type: "reasoning.encrypted", data: "enc-gem-blob" }
                          ]
                        },
                        finish_reason: null
                      }
                    ]
                  }
                : {
                    id: "cmpl-ds-or",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: modelKey,
                    choices: [
                      {
                        index: 0,
                        delta: {
                          role: "assistant",
                          reasoning_details: [
                            { type: "reasoning.text", text: "Real DeepSeek verbatim CoT.", signature: null }
                          ],
                          reasoning: "Real DeepSeek verbatim CoT."
                        },
                        finish_reason: null
                      }
                    ]
                  }
              const chunk2 = {
                id: "cmpl-end",
                object: "chat.completion.chunk",
                created: 1,
                model: modelKey,
                choices: [
                  {
                    index: 0,
                    delta: { content: modelKey.includes("gemini") ? "Gemini answer." : "OR DeepSeek answer." },
                    finish_reason: "stop"
                  }
                ],
                usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 }
              }
              res.write(`data: ${JSON.stringify(chunk1)}\n\ndata: ${JSON.stringify(chunk2)}\n\ndata: [DONE]\n\n`)
              res.end()
            })
          ),
          (m) => Effect.promise(() => m.close())
        )
        const mockDs = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((req, res) => {
              dsBodies.push(structuredClone((req.body ?? {}) as Record<string, unknown>))
              res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
              res.write(
                `data: ${JSON.stringify({
                  id: "cmpl-ds-direct",
                  object: "chat.completion.chunk",
                  created: 1,
                  model: "deepseek-reasoner",
                  choices: [
                    {
                      index: 0,
                      delta: { role: "assistant", reasoning_content: "Direct DS thought.", content: "Direct DS answer." },
                      finish_reason: "stop"
                    }
                  ],
                  usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
                })}\n\ndata: [DONE]\n\n`
              )
              res.end()
            })
          ),
          (m) => Effect.promise(() => m.close())
        )

        const api = yield* client()
        const writer = yield* Writer
        const user = yield* api.Whoami()

        // Turn 1: DeepSeek R1 on OpenRouter (real unsigned CoT via reasoning.text)
        const first = yield* generateReply(api, {
          connection: { kind: "openrouter", baseUrl: `${mockOr.url}/v1`, apiKey: "sk-or-test-0000" },
          modelKey: "deepseek/deepseek-r1",
          model: { reasoning: true },
          content: "Turn 1 on OpenRouter DeepSeek.",
          before: (c) => api.ChangeThinkingSettings({ chatId: c.id, change: { mode: "all" } })
        })
        const chatId = first.chat.id
        const path1 = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        const r1 = path1.entries.at(-1)!

        // Turn 2: Gemini 4 Neon on OpenRouter (signed summary + encrypted blob)
        const orGem = yield* api.AddUserModel({
          connectionId: first.connection.id,
          key: "google/gemini-4-neon",
          overrides: { reasoning: true }
        })
        yield* writer.AddStateEvent({
          userId: user.id,
          chatId,
          slotId: null,
          versionId: null,
          scope: null,
          data: { key: "model.binding", value: { connection: first.connection.id, model: orGem.id } }
        })
        const m2 = yield* posted(api.SendMessage({ chatId, parentSlotId: r1.slotId, branch: false, content: "Turn 2 on Gemini." }))
        const r2 = yield* posted(api.Generate({ chatId, parentSlotId: m2.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r2.entry.version.id) !== undefined)

        // Turn 3: Switch to DeepSeek Direct (`deepseek-reasoner`)
        const dsConn = yield* api.CreateConnection({
          kind: "deepseek",
          provider: "deepseek",
          settings: {
            name: "DeepSeek Direct",
            baseUrl: `${mockDs.url}/v1`,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          },
          apiKey: "sk-ds-test-0000"
        })
        const dsModel = yield* api.AddUserModel({
          connectionId: dsConn.id,
          key: "deepseek-reasoner",
          overrides: { reasoning: true }
        })
        yield* writer.AddStateEvent({
          userId: user.id,
          chatId,
          slotId: null,
          versionId: null,
          scope: null,
          data: { key: "model.binding", value: { connection: dsConn.id, model: dsModel.id } }
        })

        const m3 = yield* posted(api.SendMessage({ chatId, parentSlotId: r2.entry.slotId, branch: false, content: "Turn 3 on DeepSeek Direct." }))
        const r3 = yield* posted(api.Generate({ chatId, parentSlotId: m3.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r3.entry.version.id) !== undefined)

        const sentMsgs = (dsBodies[0]?.messages ?? []) as Array<Record<string, unknown>>
        const dsOrTurn = sentMsgs.find((m) => m.role === "assistant" && m.content === "OR DeepSeek answer.")
        const gemTurn = sentMsgs.find((m) => m.role === "assistant" && m.content === "Gemini answer.")
        assert.strictEqual(
          dsOrTurn?.reasoning_content,
          "Real DeepSeek verbatim CoT.",
          "unsigned DeepSeek thinking from OpenRouter carries over to DeepSeek Direct"
        )
        assert.isUndefined(
          gemTurn?.reasoning_content,
          "signed/summarized Gemini thinking is NOT forwarded to DeepSeek Direct"
        )
        assert.isUndefined(dsOrTurn?.reasoning_details, "cross-provider carryover sends plain reasoning_content, not foreign reasoning_details")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live(
    "persists Workshop ephemeral_tail on the assistant reply so Anthropic clear_at preserves thinking on Turn 2, and replays/invalidates mid-run native compactions cleanly",
    () =>
      Effect.gen(function* () {
        let turn = 0
        const seenBodies: Array<AnthropicBody> = []
        const fake = enforcingAnthropic({
          reply: (body) => {
            seenBodies.push(structuredClone(body))
            turn++
            return { thinking: `Workshop thinking turn ${turn}.`, text: `Workshop reply ${turn}.` }
          }
        })
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockProvider(fake.handler)),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const reader = yield* Reader
        const writer = yield* Writer
        const user = yield* api.Whoami()

        const conn = yield* api.CreateConnection({
          kind: "anthropic",
          provider: "anthropic",
          settings: {
            name: "Anthropic Workshop",
            baseUrl: mock.url,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          },
          apiKey: "sk-ant-made-up-for-tests-0000"
        })
        const claude = yield* api.AddUserModel({
          connectionId: conn.id,
          key: "claude-opus-5-5",
          overrides: { reasoning: true }
        })
        const otherClaude = yield* api.AddUserModel({
          connectionId: conn.id,
          key: "claude-sonnet-4-6",
          overrides: { reasoning: true }
        })
        const created = yield* api.CreateWorkshop({})
        const chatId = created.id
        yield* writer.AddStateEvent({
          userId: user.id,
          chatId,
          slotId: null,
          versionId: null,
          scope: null,
          data: { key: "model.binding", value: { connection: conn.id, model: claude.id } }
        })
        const events: Array<ChatEvent> = []
        yield* api.SubscribeChat({ chatId }).pipe(
          Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
          Effect.forkScoped
        )
        yield* eventually(() => events.length > 0)
        const initial = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        const rootSlot = initial.entries.at(-1)!.slotId

        // Turn 1 with one-turn direction (creates an Anthropic `clear_at` ephemeral_tail in Workshop).
        const m1 = yield* posted(api.SendMessage({ chatId, parentSlotId: rootSlot, branch: false, content: "Help check card layout." }))
        const r1 = yield* posted(
          api.Generate({
            chatId,
            parentSlotId: m1.entry.slotId,
            branch: false,
            direction: "Keep answer concise."
          })
        )
        yield* eventually(() => finished(events, r1.entry.version.id) !== undefined)

        // Verify ephemeral_tail was persisted on the ASSISTANT reply slot (not the user slot).
        const remindersAfter1 = yield* reader.ListTurnReminders({
          userId: user.id,
          chatId,
          forkId: null,
          leafSlotId: r1.entry.slotId,
          stageId: ""
        })
        const tailRem = remindersAfter1.find((r) => r.kind === "ephemeral_tail")
        assert.isDefined(tailRem, "Workshop ephemeral_tail must be persisted")
        assert.strictEqual(tailRem!.slotId, r1.entry.slotId, "ephemeral_tail must attach to the assistant reply slot")
        assert.strictEqual(tailRem!.versionId, r1.entry.version.id)

        // Turn 2: Anthropic enforcing mock must receive Turn 1's cleared `clear_at` block + Turn 1's signed thinking!
        const m2 = yield* posted(api.SendMessage({ chatId, parentSlotId: r1.entry.slotId, branch: false, content: "Follow up question." }))
        const r2 = yield* posted(api.Generate({ chatId, parentSlotId: m2.entry.slotId, branch: false }))
        yield* eventually(() => finished(events, r2.entry.version.id) !== undefined)

        const r2Done = finished(events, r2.entry.version.id)
        assert.strictEqual(
          seenBodies.length,
          2,
          `expected 2 Anthropic calls, got ${seenBodies.length}; r2=${JSON.stringify(r2Done)}, verdicts=${JSON.stringify(fake.verdicts.map((v) => v.verdict))}`
        )
        const turn2Msgs = (seenBodies[1]!.messages ?? []) as Array<Record<string, unknown>>
        const clearedReplayed = turn2Msgs.find((m) => m.role === "system" && m.clear_at === "next_user_message")
        assert.isDefined(clearedReplayed, "Turn 2 replays Turn 1's cleared ephemeral_tail system message")
        const turn1Asst = turn2Msgs.find(
          (m) =>
            m.role === "assistant" &&
            Array.isArray(m.content) &&
            (m.content as Array<Record<string, unknown>>).some((b) => b.type === "thinking")
        )
        assert.isDefined(turn1Asst, "Turn 1 signed thinking survives on Turn 2 in Workshop with ephemeral_tail")

        // Now test Turn T+1 mid-run native compaction projection, PlanSummaries cursor advancement,
        // cross-provider readable handoff, and pre-compaction edit invalidation.
        const pathAfter2 = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        const r2Entry = pathAfter2.entries.find((e) => e.slotId === r2.entry.slotId)!
        const beforeR2 = pathAfter2.entries
          .slice(0, pathAfter2.entries.findIndex((e) => e.slotId === r2.entry.slotId))
          .map((e) => ({ slotId: e.slotId, versionId: e.version.id, amendCount: 0 }))
        const workshopAgent = { instructions: "", speakerCardOnly: false, workshop: true as const }
        const nextBefore = yield* reader.AssembleContext({
          userId: user.id,
          chatId,
          slotId: r2.entry.slotId,
          versionId: r2.entry.version.id,
          forkId: null,
          now: Date.now(),
          timeZone: "UTC",
          frozen: null,
          agent: workshopAgent,
          model: { connection: conn.id, model: claude.id }
        })
        const assembledModel = JSON.parse(nextBefore.snapshot).inputs.model
        const scopeKey = compactionScopeForModel(assembledModel)
        const rolloutMat = yield* reader.RolloutMaterial({ userId: user.id, versionId: r2Entry.version.id })
        const origTranscript = JSON.parse(rolloutMat.transcript!) as Array<Record<string, unknown>>
        const firstStepIdx = origTranscript.findIndex((m) => m.role === "assistant")
        assert.isAtLeast(firstStepIdx, 1)
        const patchedTranscript = [
          ...origTranscript.slice(0, firstStepIdx),
          {
            role: "assistant",
            api: "anthropic-messages",
            provider: "anthropic",
            model: "claude-opus-5-5",
            stopReason: "toolUse",
            timestamp: 0,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
            },
            content: [{ type: "toolCall", id: "call-early", name: "list_library", arguments: {} }]
          },
          {
            role: "toolResult",
            toolCallId: "call-early",
            toolName: "list_library",
            content: [{ type: "text", text: "EARLY_STEP_RESULT" }],
            details: null,
            isError: false,
            timestamp: 0
          },
          ...origTranscript.slice(firstStepIdx),
          {
            role: "rpCompaction",
            id: "midrun-native-1",
            from: firstStepIdx,
            through: firstStepIdx + 2,
            content: "Mid-run Anthropic compaction covering early turns and list_library.",
            nativeCompaction: {
              format: "anthropic_compaction",
              scopeKey,
              providerKind: "anthropic",
              payloadJson: JSON.stringify({
                type: "compaction",
                content: "Mid-run Anthropic compaction covering early turns and list_library.",
                signature: "sig-midrun-test"
              }),
              coveredPrefixHash: "v2:h:c",
              tokenCount: 42,
              coveredInputs: beforeR2
            },
            timestamp: Date.now()
          }
        ]
        yield* writer.SaveRolloutTranscript({
          userId: user.id,
          rolloutId: rolloutMat.rolloutId,
          transcript: JSON.stringify(patchedTranscript),
          steps: 2
        })

        // Same-scope Turn 3 assembly: drops pre-r2 slots, sets active native providerCompaction, skips early tool step.
        const m3 = yield* posted(api.SendMessage({ chatId, parentSlotId: r2.entry.slotId, branch: false, content: "Continue after mid-run compaction." }))
        const sameScopeAsm = yield* reader.AssembleContext({
          userId: user.id,
          chatId,
          slotId: m3.entry.slotId,
          versionId: m3.entry.version.id,
          forkId: null,
          now: Date.now(),
          timeZone: "UTC",
          frozen: null,
          agent: workshopAgent,
          model: { connection: conn.id, model: claude.id }
        })
        const sameGen = JSON.parse(sameScopeAsm.generation)
        assert.isDefined(sameGen.request.providerCompaction)
        assert.strictEqual(sameGen.request.providerCompaction.degraded, false)
        assert.strictEqual(sameGen.request.providerCompaction.id, "midrun-native-1")
        const sameMsgsJson = JSON.stringify(sameGen.request.messages)
        assert.notInclude(sameMsgsJson, "Help check card layout.", "pre-compaction slots are dropped for same-scope Turn 3")
        assert.notInclude(sameMsgsJson, "EARLY_STEP_RESULT", "compacted early in-run tool steps are omitted")
        assert.include(sameMsgsJson, "Workshop reply 2.", "kept post-compaction reply remains verbatim")

        // PlanSummaries does not re-summarize pre-compaction slots already folded into r2's mid-run compaction.
        const plan = yield* reader.PlanSummaries({
          userId: user.id,
          chatId,
          leafSlotId: m3.entry.slotId,
          forkId: null,
          reason: "reply"
        })
        for (const chunk of plan.chunks) {
          assert.isFalse(
            chunk.inputs.some((i) => i.slotId === m1.entry.slotId || i.slotId === r1.entry.slotId),
            "PlanSummaries must not re-plan slots already covered by r2's mid-run native compaction"
          )
        }

        // ListTurnReminders({ afterCompaction: true }) excludes Turn-1 working_folder folded into compaction
        // so the next turn re-emits Working folder: cleanly after compaction.
        const remindersFull = yield* reader.ListTurnReminders({
          userId: user.id,
          chatId,
          forkId: null,
          leafSlotId: m3.entry.slotId,
          stageId: ""
        })
        assert.isTrue(
          remindersFull.some((r) => r.kind === "working_folder"),
          "Turn 1 working_folder exists on full branch path"
        )
        const remindersPostComp = yield* reader.ListTurnReminders({
          userId: user.id,
          chatId,
          forkId: null,
          leafSlotId: m3.entry.slotId,
          stageId: "",
          afterCompaction: true
        })
        assert.isFalse(
          remindersPostComp.some((r) => r.kind === "working_folder"),
          "afterCompaction excludes pre-compaction working_folder so Turn 3 re-emits it once"
        )

        // Cross-model readable handoff (switching to Sonnet 4.6): degrades readable Anthropic compaction without losing context.
        const crossAsm = yield* reader.AssembleContext({
          userId: user.id,
          chatId,
          slotId: m3.entry.slotId,
          versionId: m3.entry.version.id,
          forkId: null,
          now: Date.now(),
          timeZone: "UTC",
          frozen: null,
          agent: workshopAgent,
          model: { connection: conn.id, model: otherClaude.id }
        })
        const crossGen = JSON.parse(crossAsm.generation)
        assert.isDefined(crossGen.request.providerCompaction)
        assert.strictEqual(crossGen.request.providerCompaction.degraded, true)
        assert.include(JSON.stringify(crossGen.request.messages), "Mid-run Anthropic compaction covering early turns")

        // Amending an earlier pre-compaction slot invalidates the mid-run compaction and restores raw history + raw steps!
        yield* api.AmendVersion({
          versionId: m1.entry.version.id,
          content: "Edited Turn 1 user prompt.",
          expectedRowVersion: m1.entry.version.rowVersion
        })
        const invalidatedAsm = yield* reader.AssembleContext({
          userId: user.id,
          chatId,
          slotId: m3.entry.slotId,
          versionId: m3.entry.version.id,
          forkId: null,
          now: Date.now(),
          timeZone: "UTC",
          frozen: null,
          agent: workshopAgent,
          model: { connection: conn.id, model: claude.id }
        })
        const invGen = JSON.parse(invalidatedAsm.generation)
        assert.isUndefined(invGen.request.providerCompaction, "editing a pre-compaction slot invalidates mid-run compaction")
        const invJson = JSON.stringify(invGen.request.messages)
        assert.include(invJson, "Edited Turn 1 user prompt.", "edited earlier slot is restored")
        assert.include(invJson, "EARLY_STEP_RESULT", "raw in-run steps are restored when mid-run compaction is invalidated")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live(
    "routes edited tail notes into Anthropic clear_at with preserved thinking, and never swallows chat history into GPT-6.2+ instructions when a depth > 0 note sets barrier",
    () =>
      Effect.gen(function* () {
        // Part A: Anthropic Claude 5.5 — editing a `mode: "tail"` note between Turn 1 and Turn 2
        // routes both versions via `clear_at: "next_user_message"` and preserves Turn 1's signed thinking.
        let antTurn = 0
        const antBodies: Array<AnthropicBody> = []
        const fakeAnt = enforcingAnthropic({
          reply: (body) => {
            antBodies.push(structuredClone(body))
            antTurn++
            return { thinking: `Anthropic note turn ${antTurn}.`, text: `Story beat ${antTurn}.` }
          }
        })
        const mockAnt = yield* Effect.acquireRelease(
          Effect.promise(() => startMockProvider(fakeAnt.handler)),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const writer = yield* Writer
        const user = yield* api.Whoami()

        let tailNoteRefId = ""
        let tailNoteRowVersion = 0
        const antFirst = yield* generateReply(api, {
          connection: { kind: "anthropic", baseUrl: mockAnt.url, apiKey: "sk-ant-made-up-for-tests-0000" },
          modelKey: "claude-opus-5-5",
          model: { reasoning: true },
          content: "Enter the tavern.",
          before: (chat) =>
            Effect.gen(function* () {
              yield* api.ChangeThinkingSettings({ chatId: chat.id, change: { mode: "all" } })
              const created = yield* writer.CreateEntity({
                userId: user.id,
                kind: "note",
                label: "HUD",
                subtitle: "",
                schemaVersion: NOTE_SCHEMA_VERSION,
                origin: "user",
                sourcePath: null,
                doc: {
                  schema_version: NOTE_SCHEMA_VERSION,
                  owner: { chat: chat.id },
                  title: "HUD",
                  content: "HP: 100, Location: Tavern",
                  placement: { mode: "tail", role: "system" },
                  exportable: true
                } satisfies NoteDoc
              })
              tailNoteRefId = created.ref.id
              tailNoteRowVersion = created.ref.rowVersion
              yield* writer.AddStateEvent({
                userId: user.id,
                chatId: chat.id,
                slotId: null,
                versionId: null,
                scope: null,
                data: { key: "note.activate", value: { note: created.ref.entityId } }
              })
            })
        })
        assert.strictEqual(antBodies.length, 1)
        const turn1ClearAt = (antBodies[0]!.messages as Array<Record<string, unknown>>).find(
          (m) => m.role === "system" && m.clear_at === "next_user_message"
        )
        assert.isDefined(turn1ClearAt)
        assert.include(JSON.stringify(turn1ClearAt), "HP: 100, Location: Tavern")

        // Edit the tail note between turns (like updating an RP HUD) and send Turn 2!
        yield* writer.EditRef({
          userId: user.id,
          refId: tailNoteRefId as never,
          expectedRowVersion: tailNoteRowVersion,
          doc: {
            schema_version: NOTE_SCHEMA_VERSION,
            owner: { chat: antFirst.chat.id },
            title: "HUD",
            content: "HP: 85, Location: Cellar",
            placement: { mode: "tail", role: "system" },
            exportable: true
          } satisfies NoteDoc,
          message: "Updated HUD",
          commitDraft: null
        })
        const antBranch = yield* api.ReadPath({
          chatId: antFirst.chat.id,
          leafSlotId: null,
          range: { _tag: "Bottom" },
          limit: 10
        })
        const m2 = yield* posted(
          api.SendMessage({
            chatId: antFirst.chat.id,
            parentSlotId: antBranch.entries.at(-1)!.slotId,
            branch: false,
            content: "Descend into the cellar."
          })
        )
        const r2 = yield* posted(api.Generate({ chatId: antFirst.chat.id, parentSlotId: m2.entry.slotId, branch: false }))
        yield* eventually(() => finished(antFirst.events, r2.entry.version.id) !== undefined)

        assert.strictEqual(antBodies.length, 2)
        const turn2Msgs = antBodies[1]!.messages as Array<Record<string, unknown>>
        const turn2ClearAtList = turn2Msgs.filter((m) => m.role === "system" && m.clear_at === "next_user_message")
        assert.lengthOf(turn2ClearAtList, 2, "Turn 2 carries Turn 1's replayed cleared tail AND Turn 2's updated tail note")
        assert.include(JSON.stringify(turn2ClearAtList[0]), "HP: 100, Location: Tavern")
        assert.include(JSON.stringify(turn2ClearAtList[1]), "HP: 85, Location: Cellar")
        assert.isTrue(
          turn2Msgs.some(
            (m) =>
              m.role === "assistant" &&
              Array.isArray(m.content) &&
              (m.content as Array<Record<string, unknown>>).some((b) => b.type === "thinking")
          ),
          "Turn 1's signed thinking survives unchanged when a tail note is edited mid-chat"
        )

        // Part B: OpenAI GPT-6.2 with a depth-2 sliding note + a tail note — chat history turns
        // after the depth-2 note must NEVER be swallowed into top-level `instructions`.
        const oaiBodies: Array<Record<string, unknown>> = []
        const mockOai = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((req, res) => {
              if (req.path.endsWith("/responses")) {
                oaiBodies.push(structuredClone((req.body ?? {}) as Record<string, unknown>))
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
                const item = {
                  id: `msg_${oaiBodies.length}`,
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: `GPT reply ${oaiBodies.length}.`, annotations: [] }]
                }
                res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } })}\n\n`)
                res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: `GPT reply ${oaiBodies.length}.` })}\n\n`)
                res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`)
                res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: `resp_${oaiBodies.length}`, status: "completed", output: [item], usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 } } })}\n\n`)
                res.end()
                return
              }
              res.writeHead(404).end()
            })
          ),
          (m) => Effect.promise(() => m.close())
        )
        const oaiFirst = yield* generateReply(api, {
          connection: { kind: "openai-responses", baseUrl: `${mockOai.url}/v1`, apiKey: "sk-oai-test-0000" },
          modelKey: "gpt-6.2",
          model: {},
          content: "USER_TURN_ONE_TEXT",
          before: (chat) =>
            Effect.gen(function* () {
              const depthNote = yield* writer.CreateEntity({
                userId: user.id,
                kind: "note",
                label: "Sliding Depth Note",
                subtitle: "",
                schemaVersion: NOTE_SCHEMA_VERSION,
                origin: "user",
                sourcePath: null,
                doc: {
                  schema_version: NOTE_SCHEMA_VERSION,
                  owner: { chat: chat.id },
                  title: "Sliding Depth Note",
                  content: "SLIDING_DEPTH_2_CONTENT",
                  placement: { mode: "depth", depth: 2, role: "system" },
                  exportable: true
                } satisfies NoteDoc
              })
              const tailNote2 = yield* writer.CreateEntity({
                userId: user.id,
                kind: "note",
                label: "Tail Note",
                subtitle: "",
                schemaVersion: NOTE_SCHEMA_VERSION,
                origin: "user",
                sourcePath: null,
                doc: {
                  schema_version: NOTE_SCHEMA_VERSION,
                  owner: { chat: chat.id },
                  title: "Tail Note",
                  content: "TAIL_ONLY_EPHEMERAL_CONTENT",
                  placement: { mode: "tail", role: "system" },
                  exportable: true
                } satisfies NoteDoc
              })
              yield* writer.AddStateEvent({
                userId: user.id,
                chatId: chat.id,
                slotId: null,
                versionId: null,
                scope: null,
                data: { key: "note.activate", value: { note: depthNote.ref.entityId } }
              })
              yield* writer.AddStateEvent({
                userId: user.id,
                chatId: chat.id,
                slotId: null,
                versionId: null,
                scope: null,
                data: { key: "note.activate", value: { note: tailNote2.ref.entityId } }
              })
            })
        })
        const oaiBranch = yield* api.ReadPath({
          chatId: oaiFirst.chat.id,
          leafSlotId: null,
          range: { _tag: "Bottom" },
          limit: 10
        })
        const om2 = yield* posted(
          api.SendMessage({
            chatId: oaiFirst.chat.id,
            parentSlotId: oaiBranch.entries.at(-1)!.slotId,
            branch: false,
            content: "USER_TURN_TWO_TEXT"
          })
        )
        const or2 = yield* posted(api.Generate({ chatId: oaiFirst.chat.id, parentSlotId: om2.entry.slotId, branch: false }))
        yield* eventually(() => finished(oaiFirst.events, or2.entry.version.id) !== undefined)

        assert.strictEqual(oaiBodies.length, 2)
        const body2 = oaiBodies[1]!
        const inputJson = JSON.stringify(body2.input ?? [])
        const instructionsStr = String(body2.instructions ?? "")
        assert.include(inputJson, "USER_TURN_TWO_TEXT", "newest user turn stays in input[], never swallowed into instructions")
        assert.include(inputJson, "GPT reply 1.", "prior assistant turn stays in input[], never swallowed into instructions")
        assert.include(inputJson, "SLIDING_DEPTH_2_CONTENT", "depth-2 sliding note stays in input[] at its depth")
        assert.notInclude(instructionsStr, "USER_TURN_TWO_TEXT", "chat history must not leak into top-level instructions")
        assert.notInclude(instructionsStr, "SLIDING_DEPTH_2_CONTENT", "depth > 0 sliding note must not move into instructions")
        assert.include(instructionsStr, "TAIL_ONLY_EPHEMERAL_CONTENT", "tail note routes cleanly into top-level instructions")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
