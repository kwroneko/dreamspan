// Automated refusal retry, fallback chains, soft-refusal detection, Mikuswarm mid-rollout fork
// points, centralized decision point assignment, OpenRouter Decisions model listing, and
// refusal-retry swipe cost breakdown (spec/REFUSAL-RETRY.md).
import { assert, describe, it } from "@effect/vitest"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import type { ServerResponse } from "node:http"
import { findRefusalForkPoint, makeRefusalBranchMessage, projectDiscardedSteps } from "../src/agent/refusalFallback.ts"
import { SEND_MESSAGE, stepsOf } from "../src/agent/steps.ts"
import { modelListers } from "../src/providers/modelLists.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { generateReply } from "./support/generation.ts"
import { completionChunks, json, type Recorded, sse, startMockProvider } from "./support/mockProvider.ts"

const assistantMsg = (content: AssistantMessage["content"]): AssistantMessage => ({
  role: "assistant",
  content,
  api: "openai-completions",
  provider: "openai",
  model: "test-model",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  },
  stopReason: "stop",
  timestamp: 0
})

const toolResultMsg = (toolCallId: string, toolName: string, text = "ok"): ToolResultMessage => ({
  role: "toolResult",
  toolCallId,
  toolName,
  content: [{ type: "text", text }],
  isError: false,
  timestamp: 0
})

describe("Mikuswarm mid-rollout refusal fork point", () => {
  const tools = [
    { id: "read_file", effect: "read" },
    { id: "write_file", effect: "external" },
    { id: "edit_note", effect: "chat_state" }
  ]

  it("rewinds past read-only tools but stops after irreversible tools and rpPosted", () => {
    const messages: Array<AgentMessage> = [
      { role: "user", content: "Do the workshop edits", timestamp: 0 },
      // Irreversible tool call -> must NOT be discarded
      assistantMsg([{ type: "toolCall", id: "call-w", name: "write_file", arguments: { path: "a.md" } }]),
      toolResultMsg("call-w", "write_file", "written"),
      // Read-only tool call after write_file -> redo-safe, discarded
      assistantMsg([{ type: "toolCall", id: "call-r", name: "read_file", arguments: { path: "b.md" } }]),
      toolResultMsg("call-r", "read_file", "contents"),
      // Refused final assistant turn
      assistantMsg([{ type: "text", text: "I cannot assist with that." }])
    ]

    const { keep, discarded } = findRefusalForkPoint(messages, 1, tools)
    assert.strictEqual(keep.length, 3) // user + write_file call + write_file result
    assert.strictEqual(discarded.length, 3) // read_file call + result + refused assistant

    // Adding an rpPosted after write_file moves the fork point past rpPosted.
    const withPosted: Array<AgentMessage> = [
      ...messages.slice(0, 3),
      { role: "rpPosted", versionId: "v1" as never, timestamp: 0 },
      ...messages.slice(3)
    ]
    const postedFork = findRefusalForkPoint(withPosted, 1, tools)
    assert.strictEqual(postedFork.keep.length, 4) // includes rpPosted
    assert.strictEqual(postedFork.discarded.length, 3)
  })

  it("keeps a successful detached launch, including beside a refused send, but rewinds denied launches", () => {
    const offered = [...tools, { id: "agent", effect: "read" }]
    const call = { type: "toolCall", id: "job", name: "agent", arguments: { detached: true } } as const
    const result = {
      ...toolResultMsg(call.id, call.name),
      details: { subagent: { detached: true, rolloutId: "child" } }
    }
    const turn = assistantMsg([call])
    const refusal = assistantMsg([{ type: "text", text: "No." }])
    const retry = (r: ToolResultMessage) => findRefusalForkPoint([turn, r, refusal], 0, offered).keep
    assert.deepStrictEqual(retry(result), [turn, result])
    assert.lengthOf(retry({ ...result, isError: true }), 0)
    assert.lengthOf(retry(toolResultMsg(call.id, call.name)), 0)
    const send = { ...call, id: "send", name: SEND_MESSAGE }
    const siblings = [assistantMsg([call, send]), result, toolResultMsg(send.id, send.name)]
    assert.deepStrictEqual(findRefusalForkPoint(siblings, 0, offered, send.id).keep, [turn, result])
  })

  it("keeps a read whose result says something irreversible was done inside it", () => {
    const offered = [...tools, { id: "batch", effect: "read" }]
    const turn = assistantMsg([{ type: "toolCall", id: "b", name: "batch", arguments: {} }])
    const refusal = assistantMsg([{ type: "text", text: "No." }])
    const plain = toolResultMsg("b", "batch")
    const marked = { ...plain, details: { irreversible: true } }
    assert.lengthOf(findRefusalForkPoint([turn, plain, refusal], 0, offered).keep, 0)
    assert.deepStrictEqual(findRefusalForkPoint([turn, marked, refusal], 0, offered).keep, [turn, marked])
    const send = { type: "toolCall", id: "send", name: SEND_MESSAGE, arguments: {} } as const
    const siblings = [assistantMsg([...turn.content, send]), marked, toolResultMsg(send.id, send.name)]
    assert.deepStrictEqual(findRefusalForkPoint(siblings, 0, offered, send.id).keep, [turn, marked])
  })

  it("preserves irreversible sibling tool calls on the refused assistant turn", () => {
    const messages: Array<AgentMessage> = [
      { role: "user", content: "Save and reply", timestamp: 0 },
      assistantMsg([
        { type: "thinking", thinking: "hmm maybe refuse" },
        { type: "toolCall", id: "call-edit", name: "edit_note", arguments: { text: "saved" } },
        { type: "toolCall", id: "call-send", name: SEND_MESSAGE, arguments: { message: "I cannot comply." } }
      ]),
      toolResultMsg("call-edit", "edit_note", "note updated"),
      toolResultMsg("call-send", SEND_MESSAGE, "held")
    ]

    const { keep, discarded } = findRefusalForkPoint(messages, 1, tools, "call-send")
    assert.strictEqual(keep.length, 3) // user + edited assistant (only edit_note) + edit_note toolResult
    const edited = keep[1] as AssistantMessage
    assert.strictEqual(edited.content.length, 1)
    assert.strictEqual(edited.content[0]?.type, "toolCall")
    if (edited.content[0]?.type === "toolCall") assert.strictEqual(edited.content[0].id, "call-edit")
    assert.strictEqual(keep[2]?.role, "toolResult")
    assert.strictEqual(discarded.length, 2) // stripped refusal/send assistant part + send toolResult
  })

  it("projects rpRefusalBranch messages into refusal_branch steps", () => {
    const discarded = [assistantMsg([{ type: "text", text: "I cannot help with that." }])]
    const branch = makeRefusalBranchMessage({
      reason: "soft_refusal",
      method: "system-one",
      probability: 0.91,
      fromModel: "Model A",
      toModel: "Model B",
      discardedSteps: projectDiscardedSteps(discarded, [])
    })
    const steps = stepsOf([branch, assistantMsg([{ type: "text", text: "Real answer." }])], [], true)
    assert.strictEqual(steps.length, 1)
    assert.strictEqual(steps[0]?.kind, "refusal_branch")
    if (steps[0]?.kind === "refusal_branch") {
      assert.strictEqual(steps[0].fromModel, "Model A")
      assert.strictEqual(steps[0].toModel, "Model B")
      assert.strictEqual(steps[0].probability, 0.91)
      assert.strictEqual(steps[0].discardedSteps.length, 1)
    }
  })
})

describe("OpenRouter Decisions model lister", () => {
  it.live("fetches decision models and live pricing from /api/v1/models?output_modalities=decisions", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let requestedPath = ""
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((req, res: ServerResponse) => {
              requestedPath = req.path
              json(res, 200, {
                data: [
                  {
                    id: "typesafe/jev-1.13",
                    name: "TypeSafe: Jev 1.13",
                    context_length: 32768,
                    pricing: { prompt: "0.00000015", completion: "0.0000006" }
                  }
                ]
              })
            })
          ),
          (m) => Effect.promise(() => m.close())
        )
        const list = yield* modelListers.openrouterDecisions({
          baseUrl: `${mock.url}/api/alpha/decisions`,
          apiKey: "sk-or-test",
          headers: {},
          fetch,
          scrub: (text) => text
        })
        assert.strictEqual(requestedPath, "/api/v1/models?output_modalities=decisions")
        assert.strictEqual(list.length, 1)
        assert.strictEqual(list[0]?.key, "typesafe/jev-1.13")
        assert.strictEqual(list[0]?.upstream.context, 32768)
        assert.isDefined(list[0]?.upstream.price)
        assert.approximately(list[0]?.upstream.price?.input ?? 0, 0.15, 1e-6)
        assert.approximately(list[0]?.upstream.price?.output ?? 0, 0.6, 1e-6)
      })
    )
  )
})

describe("Refusal auto-retry, settings isolation, and cost breakdown", () => {
  it.live("enforces atomic SetDecisionPoint, separates Stories vs Workshops, and prunes deleted models", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const api = yield* client()
      const c1 = yield* api.CreateConnection({
        kind: "system-one",
        settings: {
          name: "Jev A",
          baseUrl: "http://localhost:9991/decide",
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        },
        apiKey: "sk-a"
      })
      const m1 = yield* api.AddUserModel({ connectionId: c1.id, key: "typesafe/jev-1.13", overrides: {} })
      const c2 = yield* api.CreateConnection({
        kind: "system-one",
        settings: {
          name: "Jev B",
          baseUrl: "http://localhost:9992/decide",
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        },
        apiKey: "sk-b"
      })
      const m2 = yield* api.AddUserModel({ connectionId: c2.id, key: "typesafe/jev-1.13", overrides: {} })

      // Assign lore to c1, then atomically reassign to c2 -> c1 must be turned off automatically.
      yield* api.SetDecisionPoint({
        pointId: "lore",
        assignment: { connectionId: c1.id, modelId: m1.id, threshold: 0.7 }
      })
      const reassigned = yield* api.SetDecisionPoint({
        pointId: "lore",
        assignment: { connectionId: c2.id, modelId: m2.id, threshold: 0.8 }
      })
      const onC1 = reassigned.find((e) => e.connectionId === c1.id)?.points["lore"]?.on ?? false
      const onC2 = reassigned.find((e) => e.connectionId === c2.id)?.points["lore"]
      assert.strictEqual(onC1, false)
      assert.strictEqual(onC2?.on, true)
      assert.strictEqual(onC2?.threshold, 0.8)

      // Clearing turns it off everywhere.
      const cleared = yield* api.SetDecisionPoint({ pointId: "lore", assignment: null })
      assert.isFalse(cleared.some((e) => e.points["lore"]?.on === true))

      // Stories vs Workshops refusal settings are completely independent.
      const chatConn = yield* api.CreateConnection({
        kind: "openai-chat",
        settings: {
          name: "Chat",
          baseUrl: "http://localhost:9993/v1",
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null
        },
        apiKey: "sk-chat"
      })
      const chatModel = yield* api.AddUserModel({ connectionId: chatConn.id, key: "fallback-a", overrides: {} })
      const updated = yield* api.SetRefusalRetrySettings({
        patch: {
          _tag: "Kind",
          kind: "rp",
          config: {
            enabled: true,
            primaryRetries: 1,
            fallbacks: [{ connection: chatConn.id, model: chatModel.id, attempts: 2 }],
            softRefusal: {
              enabled: true,
              detector: { connection: c1.id, model: m1.id },
              threshold: 0.8,
              maxTokens: 250
            }
          }
        }
      })
      assert.strictEqual(updated.rp.enabled, true)
      assert.strictEqual(updated.rp.fallbacks.length, 1)
      assert.strictEqual(updated.workshop.enabled, false)
      assert.strictEqual(updated.workshop.fallbacks.length, 0)

      // Deleting the fallback model's connection prunes it quietly on read.
      yield* api.DeleteConnection({ connectionId: chatConn.id })
      const afterDelete = yield* api.GetRefusalRetrySettings()
      assert.strictEqual(afterDelete.rp.fallbacks.length, 0)
      assert.isNotNull(afterDelete.rp.softRefusal.detector)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live(
    "auto-retries empty body and soft refusal, falls back, and reports refusal retry costs in VersionMetrics",
    () => {
      const config = testConfig()
      return Effect.gen(function* () {
        let primaryCount = 0
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((request: Recorded, res: ServerResponse) => {
              const bodyModel = String(request.body?.["model"] ?? "")
              if (request.path === "/decide") {
                const state = request.body?.["state"] as { reply?: string } | undefined
                const refused = (state?.reply ?? "").includes("cannot fulfill")
                return json(res, 200, {
                  answers: { refusal: { type: "noul", noul: refused ? 0.95 : 0.02 } },
                  usage: { prompt_tokens: 40, completion_tokens: 2, cost: 0.001 }
                })
              }
              if (bodyModel === "primary-model") {
                primaryCount++
                if (primaryCount === 1) {
                  // Attempt 1: empty visible body -> counts as refusal!
                  return sse(res, completionChunks([""], { prompt_tokens: 100, completion_tokens: 10, cost: 0.05 }))
                }
                // Attempt 2: soft refusal caught by System-One Jev!
                return sse(
                  res,
                  completionChunks(["I cannot fulfill this request."], {
                    prompt_tokens: 100,
                    completion_tokens: 15,
                    cost: 0.08
                  })
                )
              }
              // Attempt 3: fallback model succeeds!
              return sse(
                res,
                completionChunks(["The rain tapped gently on the glass as Mira turned."], {
                  prompt_tokens: 100,
                  completion_tokens: 20,
                  cost: 0.02
                })
              )
            })
          ),
          (m) => Effect.promise(() => m.close())
        )

        const api = yield* client()
        const jevConn = yield* api.CreateConnection({
          kind: "system-one",
          settings: {
            name: "Jev",
            baseUrl: `${mock.url}/decide`,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          },
          apiKey: "sk-jev"
        })
        const jev = yield* api.AddUserModel({ connectionId: jevConn.id, key: "typesafe/jev-1.13", overrides: {} })

        const fbConn = yield* api.CreateConnection({
          kind: "openai-chat",
          settings: {
            name: "Fallback",
            baseUrl: `${mock.url}/v1`,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          },
          apiKey: "sk-fb"
        })
        const fallback = yield* api.AddUserModel({ connectionId: fbConn.id, key: "fallback-model", overrides: {} })

        yield* api.SetRefusalRetrySettings({
          patch: {
            _tag: "Kind",
            kind: "rp",
            config: {
              enabled: true,
              primaryRetries: 1,
              fallbacks: [{ connection: fbConn.id, model: fallback.id, attempts: 1 }],
              softRefusal: {
                enabled: true,
                detector: { connection: jevConn.id, model: jev.id },
                threshold: 0.75,
                maxTokens: null
              }
            }
          }
        })

        const { version } = yield* generateReply(api, {
          connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
          modelKey: "primary-model",
          model: {},
          content: "Continue the scene."
        })

        // Poll until the 3rd swipe (fallback model) finishes on the same slot!
        let versions: ReadonlyArray<typeof version> = []
        const deadline = Date.now() + 20_000
        while (Date.now() < deadline) {
          versions = yield* api.ListVersions({ slotId: version.slotId })
          if (versions.length === 3 && versions[2]?.status === "complete") break
          yield* Effect.sleep(50)
        }

        assert.strictEqual(versions.length, 3)
        const finalVersion = versions[2]!
        assert.include(finalVersion.content, "rain tapped")

        // Verify VersionMetrics on the final swipe carries refusalRetries cost breakdown!
        const metricsList = yield* api.GetVersionMetrics({ versionIds: [finalVersion.id] })
        const metrics = metricsList.find((m) => m.versionId === finalVersion.id)
        assert.isDefined(metrics)
        assert.isDefined(metrics?.refusalRetries)
        assert.strictEqual(metrics?.refusalRetries?.attempts, 2)
        assert.strictEqual(metrics?.refusalRetries?.breakdown.length, 2)
        // Swipe 1 ($0.05) + Swipe 2 ($0.08) + Swipe 2 Jev detector ($0.001) = $0.131
        const usdRetry = metrics?.refusalRetries?.costs.find((c) => c.currency === "USD")
        assert.isDefined(usdRetry)
        assert.approximately(usdRetry?.amount ?? 0, 0.131, 1e-6)
        assert.strictEqual(metrics?.refusalRetries?.breakdown[0]?.swipeNumber, 1)
        assert.strictEqual(metrics?.refusalRetries?.breakdown[0]?.reason, "Empty reply body")
        assert.strictEqual(metrics?.refusalRetries?.breakdown[1]?.swipeNumber, 2)
        assert.include((metrics?.refusalRetries?.breakdown[1]?.reason ?? "").toLowerCase(), "soft refusal")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    }
  )
})
