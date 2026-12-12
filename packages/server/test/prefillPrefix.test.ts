// Preset prefill included in the saved reply (ST's "Start reply with"): whitespace joining,
// parser composition with reply-sections, and end-to-end generation with Anthropic and non-prefill models.
import { assert, it as effectIt } from "@effect/vitest"
import { Effect, Stream } from "effect"
import { describe, expect, it } from "vitest"
import { DEFAULT_REPLY_SECTIONS } from "@dreamspan/shared/replySections.ts"
import type { Generation } from "../src/assembler/types.ts"
import { joinPrefill, prefillPrefixParser } from "../src/chat/prefillPrefix.ts"
import { replySectionsParser, throughParse } from "../src/chat/replySections.ts"
import type { GenerationChunk, GenerationFailed } from "../src/chat/Generator.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { generateReply } from "./support/generation.ts"
import { anthropicSse, completionChunks, sse, startMockProvider } from "./support/mockProvider.ts"

const completion = (_request: unknown, res: Parameters<typeof sse>[0]) =>
  sse(res, completionChunks(["The ledger ", "says otherwise."], { prompt_tokens: 10, completion_tokens: 6 }))

const gen = (prefill: string | null, replyPrefix?: string): Generation =>
  ({
    request: {
      messages: [],
      prefill,
      ...(replyPrefix ? { replyPrefix } : {}),
      samplers: {
        temperature: 1,
        frequency_penalty: 0,
        presence_penalty: 0,
        top_p: 1,
        top_k: 0,
        top_a: 0,
        min_p: 0,
        repetition_penalty: 1,
        max_tokens: 200,
        seed: -1
      },
      useSystemPrompt: false,
      breakpoints: [],
      names: { user: "Tobin", char: "Mira", group: [] }
    },
    replySections: DEFAULT_REPLY_SECTIONS,
    model: null,
    issues: []
  }) as unknown as Generation

const runParsers = async (
  chunks: ReadonlyArray<GenerationChunk>,
  generation: Generation,
  initial?: { readonly text: string; readonly reasoning: string }
) => {
  const parsers = [prefillPrefixParser, replySectionsParser]
    .map((p) => p.create({ request: initial ? { initial } : {}, generation }))
    .filter((p) => p !== null)
  const initialStream: Stream.Stream<GenerationChunk, GenerationFailed> = Stream.fromIterable(chunks)
  const stream = parsers.reduce((s, parse) => throughParse(s, parse), initialStream)
  return Effect.runPromise(Stream.runCollect(stream))
}

describe("prefillPrefixParser", () => {
  it("joins trimmed trailing whitespace cleanly without duplicating model whitespace", () => {
    expect(joinPrefill("*Mira sighs.* ", "*Mira sighs.*", "Hello.")).toBe("*Mira sighs.* Hello.")
    expect(joinPrefill("*Mira sighs.* ", "*Mira sighs.*", " Hello.")).toBe("*Mira sighs.* Hello.")
    expect(joinPrefill("Chapter 1:\n\n", "Chapter 1:", "\nThe rain")).toBe("Chapter 1:\n\nThe rain")
    expect(joinPrefill("Chapter 1:\n\n", "Chapter 1:", "\n\nThe rain")).toBe("Chapter 1:\n\nThe rain")
    expect(joinPrefill("Chapter 1:\n\n", "Chapter 1:", "The rain")).toBe("Chapter 1:\n\nThe rain")
    expect(joinPrefill("<think>", "<think>", "\nPlan")).toBe("<think>\nPlan")
  })

  it("prepends expanded prefill on the first text chunk while preserving leading reasoning chunks", async () => {
    const out = await runParsers(
      [{ reasoning: "Quiet thought." }, " Late again."],
      gen("*Mira sighs.*", "*Mira sighs.* ")
    )
    expect(out).toEqual([{ reasoning: "Quiet thought." }, "*Mira sighs.* Late again."])
  })

  it("parses a section-opening prefill once when include_in_reply is on", async () => {
    const out = await runParsers(["Plan: rain.\n</thinking>\nMira looks up."], gen("<thinking>", "<thinking>\n"))
    const body = out.filter((c): c is string => typeof c === "string").join("")
    const section = [...out].reverse().find((c) => typeof c === "object" && c !== null && "sections" in c) as
      { sections: { sections: ReadonlyArray<{ open: string; text: string; close: string | null }> } } | undefined
    expect(body).toBe("Mira looks up.")
    expect(section?.sections.sections).toEqual([
      { lead: "", open: "<thinking>", text: "\nPlan: rain.\n", close: "</thinking>" }
    ])
  })

  it("skips prepending on Continue", async () => {
    const out = await runParsers(["more text."], gen("old", "old "), { text: "old", reasoning: "" })
    expect(out).toEqual(["more text."])
  })
})

describe("Start reply with (end-to-end generation)", () => {
  effectIt.live("prepends expanded prefill to the saved reply on Anthropic with clean whitespace", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((_request, res) =>
            anthropicSse(res, [
              {
                type: "message_start",
                message: {
                  id: "msg_1",
                  type: "message",
                  role: "assistant",
                  model: "claude-sonnet-4-5",
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 10, output_tokens: 1 }
                }
              },
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Late again." } },
              { type: "content_block_stop", index: 0 },
              { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
              { type: "message_stop" }
            ])
          )
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const { version } = yield* generateReply(api, {
        connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
        model: { prefill: "assistant" },
        preset: {
          use_sysprompt: true,
          assistant_prefill: "*{{char}} sighs.* ",
          prefill_include_in_reply: true
        }
      })
      assert.strictEqual(version.status, "complete")
      // Wire prefill is trimmed for Anthropic, while the saved reply keeps the trailing space.
      assert.strictEqual(version.content, "*Mira sighs.* Late again.")
      const body = mock.requests().find((r) => r.path.startsWith("/v1/messages"))!.body! as {
        messages: ReadonlyArray<{ role: string; content: ReadonlyArray<{ text: string }> }>
      }
      assert.strictEqual(
        body.messages
          .at(-1)!
          .content.map((c) => c.text)
          .join(""),
        "*Mira sighs.*"
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  effectIt.live("does not glue an unsent prefill onto a model whose prefill capability is none", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() => startMockProvider(completion)),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const { version } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
        model: { prefill: "none" },
        preset: { assistant_prefill: "*{{char}} sighs.* ", prefill_include_in_reply: true }
      })
      assert.strictEqual(version.status, "complete")
      assert.strictEqual(version.content, "The ledger says otherwise.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  effectIt.live("still fails with empty_reply when the model emits nothing after the prefill", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((_request, res) =>
            anthropicSse(res, [
              {
                type: "message_start",
                message: {
                  id: "msg_empty",
                  type: "message",
                  role: "assistant",
                  model: "claude-sonnet-4-5",
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 10, output_tokens: 0 }
                }
              },
              { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } },
              { type: "message_stop" }
            ])
          )
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const { version } = yield* generateReply(api, {
        connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
        model: { prefill: "assistant" },
        preset: { assistant_prefill: "*{{char}} sighs.* ", prefill_include_in_reply: true }
      })
      assert.strictEqual(version.status, "failed")
      assert.strictEqual(version.content, "")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})
