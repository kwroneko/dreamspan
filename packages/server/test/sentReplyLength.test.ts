// The output limit each API's request carries: the model's Reply length, lowered only by an Auto
// run's token limit or, with a note, by a context that can't hold the whole reply.
import { assert, describe, it } from "@effect/vitest"
import { Type } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import type { ServerResponse } from "node:http"
import type { RolloutTool } from "../src/agent/tools.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { replyShortenedNote } from "../src/providers/outputLimit.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { anthropicSse, completionChunks, type Recorded, sse, startMockProvider } from "./support/mockProvider.ts"

type Kind = "anthropic" | "openai-responses" | "google" | "openrouter"

const reply = (kind: Kind, request: Recorded, res: ServerResponse): void => {
  if (request.path.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ data: [] }))
    return
  }
  if (kind === "anthropic")
    return anthropicSse(res, [
      {
        type: "message_start",
        message: {
          id: "synthetic",
          type: "message",
          role: "assistant",
          content: [],
          model: "mock-model",
          usage: { input_tokens: 10, output_tokens: 0 }
        }
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "The ledger balances." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
      { type: "message_stop" }
    ])
  if (kind === "google")
    return sse(
      res,
      [
        {
          candidates: [{ content: { role: "model", parts: [{ text: "The ledger balances." }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 }
        }
      ],
      { done: false }
    )
  if (kind === "openai-responses")
    return sse(
      res,
      [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] }
        },
        {
          type: "response.content_part.added",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "" }
        },
        {
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 0,
          content_index: 0,
          delta: "The ledger balances."
        },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "message",
            id: "msg_1",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "The ledger balances." }]
          }
        },
        {
          type: "response.completed",
          response: {
            id: "synthetic",
            status: "completed",
            model: "mock-model",
            output: [],
            usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 }
          }
        }
      ],
      { done: false }
    )
  return sse(res, completionChunks(["The ledger balances."], { prompt_tokens: 20, completion_tokens: 4 }))
}

const connection = (kind: Kind, url: string) => ({
  kind,
  baseUrl: kind === "openai-responses" ? `${url}/v1` : kind === "openrouter" ? `${url}/api/v1` : url,
  apiKey: "synthetic-key-0000"
})

/** The output limit field the API's body carries. */
const sentLimit = (kind: Kind, body: Record<string, unknown>) =>
  kind === "anthropic"
    ? body["max_tokens"]
    : kind === "openai-responses"
      ? body["max_output_tokens"]
      : kind === "google"
        ? ((body["generationConfig"] ?? {}) as Record<string, unknown>)["maxOutputTokens"]
        : body["max_tokens"]

const KINDS: ReadonlyArray<Kind> = ["anthropic", "openai-responses", "google", "openrouter"]

const mockFor = (kind: Kind) =>
  Effect.acquireRelease(
    Effect.promise(() => startMockProvider((request, res) => reply(kind, request, res))),
    (mock) => Effect.promise(() => mock.close())
  )

const providerBodies = (requests: ReadonlyArray<Recorded>) =>
  requests.filter((r) => r.body !== null && !r.path.endsWith("/models")).map((r) => r.body!)

describe("the output limit sent", () => {
  for (const kind of KINDS) {
    it.live(`${kind}: a history that nearly fills the window still gets the whole Reply length`, () =>
      Effect.gen(function* () {
        const mock = yield* mockFor(kind)
        const api = yield* client()
        // About 12,000 tokens of card in a 20,000-token window with a 4,000-token reply:
        // it fits, but not with a 4,096-token margin on top of a four-characters estimate.
        const { version } = yield* generateReply(api, {
          connection: connection(kind, mock.url),
          model: {
            context: 20_000,
            maxOutput: 8_000,
            settings: { samplers: { openai_max_tokens: 4_000, openai_max_context: 20_000 } }
          },
          mira: { description: "{{char}}'s ledger lists barley, salt and lamp oil. ".repeat(1_200) }
        })
        assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
        const body = providerBodies(mock.requests()).at(-1)!
        assert.strictEqual(sentLimit(kind, body), 4_000, JSON.stringify(sentLimit(kind, body)))
        if (kind === "openrouter") assert.notProperty(body, "max_completion_tokens")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
    )

    it.live(`${kind}: an Auto token limit lowers the Reply length and never raises it`, () =>
      Effect.gen(function* () {
        const mock = yield* mockFor(kind)
        const api = yield* client()
        const { chat, version, events } = yield* generateReply(api, {
          connection: connection(kind, mock.url),
          model: {
            context: 1_048_576,
            maxOutput: 943_718,
            settings: { samplers: { openai_max_tokens: 101_000, openai_max_context: 197_000 } }
          }
        })
        assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
        const sent: Array<unknown> = []
        for (const outputLimit of [500_000, 5_000]) {
          const budgeted = yield* posted(
            api.Generate({ chatId: chat.id, parentSlotId: version.slotId, branch: true, outputLimit })
          )
          yield* eventually(() => finished(events, budgeted.entry.version.id) !== undefined)
          const body = providerBodies(mock.requests()).at(-1)!
          sent.push(sentLimit(kind, body))
          if (kind === "openrouter") assert.notProperty(body, "max_completion_tokens")
        }
        assert.deepStrictEqual(sent, [101_000, 5_000])
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
    )
  }
})

/** A read tool whose result is about 3,000 tokens: what the ledger's back pages say. */
const ledger: RolloutTool<{ readonly page: string }> = {
  id: "read_ledger",
  label: "Read the ledger",
  effect: "read",
  description: "Reads a page of the ledger.",
  parameters: Type.Object({ page: Type.String() }),
  summarize: ({ page }) => page,
  execute: () => Effect.succeed({ text: "Ansel owes two lamps of oil. ".repeat(500) })
}

const chunk = (choice: Record<string, unknown> | null, usage?: Record<string, unknown>) => ({
  id: "cmpl-t",
  object: "chat.completion.chunk",
  model: "served-model",
  choices: choice ? [{ index: 0, ...choice }] : [],
  ...(usage ? { usage } : {})
})

const ledgerCall = [
  chunk({
    delta: {
      role: "assistant",
      tool_calls: [
        { index: 0, id: "call_1", type: "function", function: { name: "read_ledger", arguments: '{"page":"back"}' } }
      ]
    },
    finish_reason: null
  }),
  chunk({ delta: {}, finish_reason: "tool_calls" }),
  chunk(null, { prompt_tokens: 90, completion_tokens: 5 })
]

describe("an agent run's later requests", () => {
  it.live("get a reply length lowered to the room tool results left, with a note in the inspector", () =>
    Effect.gen(function* () {
      const registry = yield* ExecutionRegistry
      yield* registry.rolloutTools.register(ledger as RolloutTool<never>)
      yield* registry.orchestrationModes.register({
        ...registry.orchestrationModes.get("default")!,
        plan: () => ({ strategy: "agent", tools: ["read_ledger"], contract: "final_text", turnCap: 4 })
      })
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((request, res) => {
            const messages = (request.body?.messages ?? []) as Array<{ role: string }>
            if (messages.at(-1)?.role === "tool")
              sse(res, completionChunks(["The ledger balances."], { prompt_tokens: 120, completion_tokens: 4 }))
            else sse(res, ledgerCall)
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      // About 13,000 tokens of card in a 20,000-token window with a 4,000-token reply: the first
      // request fits with the whole reply, the second, with the tool's result, can't.
      const { version } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
        model: {
          context: 20_000,
          maxOutput: 8_000,
          settings: { samplers: { openai_max_tokens: 4_000, openai_max_context: 20_000 } }
        },
        mira: { description: "{{char}}'s ledger lists barley, salt and lamp oil. ".repeat(1_250) },
        state: [{ key: "agent.enabled", value: { on: true } }]
      })
      assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
      const bodies = providerBodies(mock.requests())
      assert.strictEqual(bodies.length, 2)
      assert.strictEqual(bodies[0]!["max_tokens"], 4_000)
      const lowered = bodies[1]!["max_tokens"] as number
      assert.isBelow(lowered, 4_000)
      assert.isAbove(lowered, 500)
      assert.notProperty(bodies[1], "max_completion_tokens")
      const run = yield* api.GetRunContext({ versionId: version.id })
      assert.isTrue(
        run.issues.some((i) => i.kind === "reply_shortened" && i.message === replyShortenedNote(lowered, 4_000)),
        JSON.stringify(run.issues)
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
