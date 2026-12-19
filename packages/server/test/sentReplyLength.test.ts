// The output limit each API's request carries: the model's Reply length, lowered only by an Auto
// run's token limit or, with a note, by a context that can't hold the whole reply (and failing
// below a useful room), within the context size the assembler fits and a margin beside it.
import { assert, describe, it } from "@effect/vitest"
import { Type } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import type { ServerResponse } from "node:http"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { AssembledRequest, ModelInput } from "../src/assembler/types.ts"
import { declaredTools, replyRoomFor } from "../src/agent/replyRoom.ts"
import type { RolloutTool } from "../src/agent/tools.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { contextMargin, minimumReplyRoom, replyShortenedNote } from "../src/providers/outputLimit.ts"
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
  /** A run that reads the ledger once, then answers (`last`: the second response's chunks). */
  const toolRun = (options: {
    readonly model: Parameters<typeof generateReply>[1]["model"]
    readonly repeats: number
    readonly last?: ReadonlyArray<unknown>
  }) =>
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
              sse(
                res,
                options.last ?? completionChunks(["The ledger balances."], { prompt_tokens: 120, completion_tokens: 4 })
              )
            else sse(res, ledgerCall)
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const { version } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
        model: options.model,
        mira: { description: "{{char}}'s ledger lists barley, salt and lamp oil. ".repeat(options.repeats) },
        state: [{ key: "agent.enabled", value: { on: true } }]
      })
      return { api, version, bodies: providerBodies(mock.requests()) }
    })

  const tight = {
    context: 20_000,
    maxOutput: 8_000,
    settings: { samplers: { openai_max_tokens: 4_000, openai_max_context: 20_000 } }
  }

  it.live("get a reply length lowered to the room tool results left, with a note in the inspector", () =>
    Effect.gen(function* () {
      // About 12,500 tokens of card in a 20,000-token window with a 4,000-token reply: the first
      // request fits with the whole reply, the second, with the tool's result, can't.
      const { api, version, bodies } = yield* toolRun({ model: tight, repeats: 1_100 })
      assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
      assert.strictEqual(bodies.length, 2)
      assert.strictEqual(bodies[0]!["max_tokens"], 4_000)
      const lowered = bodies[1]!["max_tokens"] as number
      assert.isBelow(lowered, 4_000)
      assert.isAbove(lowered, 1_024)
      assert.notProperty(bodies[1], "max_completion_tokens")
      const run = yield* api.GetRunContext({ versionId: version.id })
      assert.isTrue(
        run.issues.some((i) => i.kind === "reply_shortened" && i.message === replyShortenedNote(lowered, 4_000)),
        JSON.stringify(run.issues)
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("fit the context size the user set, also on a model whose window nothing reports", () =>
    Effect.gen(function* () {
      // No window (128,000 assumed) and an explicit 20,000 input cap: the first request (~17,500
      // tokens) fits, and the second (~20,500 with the tool result) trims the reply length.
      // A 400,000 context size on the same unknown window is the user's to set.
      const { version, bodies } = yield* toolRun({
        model: { maxOutput: 8_000, settings: { samplers: { openai_max_tokens: 4_000, openai_max_context: 20_000 } } },
        repeats: 1_550
      })
      assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
      assert.strictEqual(bodies[0]!["max_tokens"], 4_000)
      assert.isBelow(bodies[1]!["max_tokens"] as number, 4_000)
      const large = yield* toolRun({
        model: { maxOutput: 8_000, settings: { samplers: { openai_max_tokens: 4_000, openai_max_context: 400_000 } } },
        repeats: 1_550
      })
      assert.strictEqual(large.version.status, "complete", JSON.stringify(large.version.error))
      assert.deepStrictEqual(
        large.bodies.map((b) => b["max_tokens"]),
        [4_000, 4_000]
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("fail with the context too full, never send a request with next to no room", () =>
    Effect.gen(function* () {
      // About 14,000 tokens of request: the first request fits; with the tool's result the room
      // left beside the margin is below 1,024 tokens.
      const { version, bodies } = yield* toolRun({ model: tight, repeats: 1_250 })
      assert.strictEqual(version.status, "failed")
      assert.strictEqual(version.error?.class, "context_overflow", JSON.stringify(version.error))
      assert.include(version.error?.message, "too full to leave room for this reply")
      assert.strictEqual(bodies.length, 1)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("say a length stop at the room came from the full context, not from Reply length", () =>
    Effect.gen(function* () {
      const cut = completionChunks(["The ledger"], { prompt_tokens: 120, completion_tokens: 4 }).map((c) =>
        c.choices[0]?.finish_reason === "stop" ? { ...c, choices: [{ ...c.choices[0], finish_reason: "length" }] } : c
      )
      const { version, bodies } = yield* toolRun({ model: tight, repeats: 1_100, last: cut })
      assert.isBelow(bodies[1]!["max_tokens"] as number, 4_000)
      const said = JSON.stringify(version.error ?? version)
      assert.include(said, "too full to leave this reply its full length", said)
      assert.notInclude(said, "Raise Reply length")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})

/** A counter of synthetic sizes: the request alone, each transcript message and the carried text. */
const fakeReader = (sizes: { readonly alone: number; readonly perMessage: number; readonly carried?: number }) => {
  const calls: Array<{ transcript: string; tools: string; continuation?: string }> = []
  return {
    calls,
    reader: {
      CountRolloutContext: (payload: { transcript: string; tools: string; continuation?: string }) => {
        calls.push(payload)
        const messages = (JSON.parse(payload.transcript) as Array<unknown>).length
        return Effect.succeed(
          sizes.alone + messages * sizes.perMessage + (payload.continuation === undefined ? 0 : (sizes.carried ?? 0))
        )
      }
    } as unknown as Parameters<typeof replyRoomFor>[0]["reader"]
  }
}

const roomModel = (context: number | null, setting?: number, key = "claude-sonnet-4-6") =>
  ({
    key,
    context,
    ...(setting === undefined ? {} : { settings: { samplers: { openai_max_context: setting } } })
  }) as unknown as ModelInput
const roomRequest = (maxTokens: number) => ({ samplers: { max_tokens: maxTokens } }) as unknown as AssembledRequest
const kickoff = { role: "rpRequest", timestamp: 0 } as unknown as AgentMessage
const toolResult = {
  role: "toolResult",
  toolCallId: "c1",
  toolName: "read_ledger",
  content: [],
  isError: false,
  timestamp: 0
} as unknown as AgentMessage
const call = { role: "assistant", content: [], timestamp: 0 } as unknown as AgentMessage

describe("the room an agent run's later request leaves", () => {
  const room = (
    input: Partial<Parameters<typeof replyRoomFor>[0]> & { readonly sizes: Parameters<typeof fakeReader>[0] }
  ) => {
    const fake = fakeReader(input.sizes)
    return {
      fake,
      result: replyRoomFor({
        reader: fake.reader,
        model: input.model ?? roomModel(20_000),
        request: input.request ?? roomRequest(4_000),
        messages: input.messages ?? [kickoff, call, toolResult],
        tools: input.tools ?? [],
        continuation: input.continuation
      })
    }
  }

  it.effect("uses the model's window when known, without letting a smaller Context cap crush Reply length", () =>
    Effect.gen(function* () {
      // 40,000-token window, 20,000 input cap: 16,000 + 4,000 fits 40,000 cleanly without shortening.
      assert.isUndefined(
        yield* room({ model: roomModel(40_000, 20_000), sizes: { alone: 13_000, perMessage: 1_000 } }).result
      )
      // Growing past the 40,000 model window still shortens the reply to leave room.
      const nearWindow = yield* room({
        model: roomModel(40_000, 20_000),
        sizes: { alone: 18_000, perMessage: 5_000 }
      }).result
      assert.isDefined(nearWindow)
      assert.isBelow(nearWindow!.tokens, 4_000)
      // 1M window, 80k Context cap, 65,536 Reply length: tool growth never triggers a false overflow.
      assert.isUndefined(
        yield* room({
          model: roomModel(1_048_576, 80_000),
          request: roomRequest(65_536),
          sizes: { alone: 70_000, perMessage: 3_000 }
        }).result
      )
      // No window reported: 400,000 set is the size (the old 128,000 left a room of 1).
      const unknown = yield* room({
        model: roomModel(null, 400_000),
        sizes: { alone: 114_000, perMessage: 2_000 }
      }).result
      assert.isUndefined(unknown)
      // Nothing set nor reported: the assumed 128,000.
      const assumed = yield* room({ model: roomModel(null), sizes: { alone: 114_000, perMessage: 2_000 } }).result
      assert.isDefined(assumed)
    })
  )

  it.effect("keeps a margin beside the counted context, larger for an approximate count", () =>
    Effect.gen(function* () {
      // 20,000 window, 4,000 reply, 13,000 + 3 × 1,000 = 16,000 counted: exactly full without a margin.
      const sizes = { alone: 13_000, perMessage: 1_000 }
      const exact = yield* room({ model: roomModel(20_000, undefined, "gpt-5.4"), sizes }).result
      assert.strictEqual(exact?.tokens, 4_000 - contextMargin(20_000, 3_000, true))
      assert.strictEqual(contextMargin(20_000, 3_000, true), 625)
      const approximate = yield* room({ model: roomModel(20_000), sizes }).result
      assert.strictEqual(approximate?.tokens, 4_000 - contextMargin(20_000, 3_000, false))
      assert.strictEqual(contextMargin(20_000, 3_000, false), 625 + 600)
      // pi-ai's 4,096 at most, on a large window.
      assert.strictEqual(contextMargin(1_000_000, 0, true), 4_096)
    })
  )

  it.effect("fails with a context-overflow message below the smallest useful room", () =>
    Effect.gen(function* () {
      const failed = yield* Effect.flip(room({ sizes: { alone: 15_000, perMessage: 1_000 } }).result)
      assert.strictEqual(failed.class, "context_overflow")
      assert.include(failed.message, "too full to leave room for this reply")
      assert.strictEqual(minimumReplyRoom(4_000), 1_024)
      assert.strictEqual(minimumReplyRoom(300), 150)
    })
  )

  it.effect("counts a resumed reply's carried text, with or without tool results", () =>
    Effect.gen(function* () {
      const { fake, result } = room({
        messages: [kickoff],
        continuation: "Ansel wa",
        sizes: { alone: 15_000, perMessage: 0, carried: 1_500 }
      })
      const carried = yield* result
      assert.isDefined(carried)
      assert.strictEqual(fake.calls.at(-1)?.continuation, "Ansel wa")
      // Without it and without tool results, nothing is counted.
      const plain = room({ messages: [kickoff], sizes: { alone: 15_000, perMessage: 0 } })
      assert.isUndefined(yield* plain.result)
      assert.strictEqual(plain.fake.calls.length, 0)
    })
  )

  it.effect("counts the send and pass tools the request declares", () =>
    Effect.gen(function* () {
      const pass = { name: "no_reply", description: "Pass this turn.", parameters: {}, execute: async () => ({}) }
      const send = { name: "send_message", description: "Send it.", parameters: {}, execute: async () => ({}) }
      const own = [{ name: "read_ledger", description: "Reads.", parameters: {}, effect: "read", label: "Read" }]
      const tools = declaredTools(own as never, [send as never, undefined, pass as never])
      assert.deepStrictEqual(
        tools.map((t) => t.name),
        ["read_ledger", "send_message", "no_reply"]
      )
      const { fake, result } = room({ tools, sizes: { alone: 1_000, perMessage: 10 } })
      yield* result
      assert.include(fake.calls[0]!.tools, "no_reply")
    })
  )
})
