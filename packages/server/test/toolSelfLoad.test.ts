// A deferred tool the model calls before loading it loads itself and runs (spec/TOOL-LOADING.md §4):
// in the same turn as load_skill, with no load at all, on a later turn and on Resume. Real loop,
// fake provider, synthetic cards only.
import { assert, it } from "@effect/vitest"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { TranscriptEntry } from "@dreamspan/shared/agent.ts"
import { Effect, Stream } from "effect"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { anthropicSse, completionChunks, sse, startMockProvider } from "./support/mockProvider.ts"
import { Reader } from "../src/db/Database.ts"
import { DISPATCH_DEFINITIONS } from "../src/agent/dispatcher.ts"
import { selfLoaded } from "../src/agent/toolLoading.ts"

type ChatBody = {
  tools?: Array<{ function: { name: string } }>
  messages: Array<{ role: string; content: string; tool_call_id?: string }>
}
const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
  id: "synthetic",
  object: "chat.completion.chunk",
  model: "mock",
  choices: [{ index: 0, delta, finish_reason: finish }]
})
/** One assistant turn of several calls, as Chat Completions streams parallel calls. */
const calls = (...list: ReadonlyArray<readonly [string, unknown, string]>) => [
  chunk(
    {
      role: "assistant",
      reasoning_content: "Synthetic reasoning.",
      tool_calls: list.map(([name, args, id], index) => ({
        index,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) }
      }))
    },
    null
  ),
  chunk({}, "tool_calls")
]
const edit = (text: string) => ({ card: "Assistant", changes: [{ field: "description", text }] })

const results = (entries: ReadonlyArray<TranscriptEntry>, tool: string) =>
  entries.flatMap((e) => (e.role === "toolResult" && e.tool === tool ? [e] : []))

it.live("dispatcher: edit_card runs with load_skill in the same turn, unloaded on the next turn and on Resume", () => {
  const config = testConfig()
  return Effect.gen(function* () {
    const mock = yield* Effect.acquireRelease(
      Effect.promise(() =>
        startMockProvider((request, res) => {
          const body = request.body as unknown as ChatBody
          if (!body?.messages) {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ data: [] }))
            return
          }
          const task = body.messages.findLastIndex((m) => m.role === "user" && String(m.content).includes("SELF TASK"))
          if (task < 0) return sse(res, completionChunks(["Ready."], {}))
          const done = body.messages.slice(task).filter((m) => m.role === "tool").length
          const turn = String(body.messages[task]!.content)
          if (turn.includes("SELF TASK ONE") && done === 0)
            // The skill and its tool in one turn: the call can't have seen the load's result.
            return sse(
              res,
              calls(
                ["load_skill", { name: "cards" }, "skill"],
                ["call_tool", { name: "edit_card", arguments: edit("First edit.") }, "first"]
              )
            )
          if (turn.includes("SELF TASK TWO") && done === 0)
            // A later turn: the model calls the tool it used before, with no load in this run.
            return sse(res, calls(["call_tool", { name: "edit_card", arguments: edit("Second edit.") }, "second"]))
          sse(res, completionChunks(["Done."], {}))
        })
      ),
      (m) => Effect.promise(() => m.close())
    )
    const api = yield* client()
    yield* generateReply(api, {
      connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "dispatcher" } },
      model: {}
    })
    const chat = yield* api.CreateWorkshop({})
    const events: Array<ChatEvent> = []
    yield* api.SubscribeChat({ chatId: chat.id }).pipe(
      Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
      Effect.forkScoped
    )
    yield* eventually(() => events.length > 0)
    const turn = (content: string, parentSlotId: typeof chat.activeLeafSlotId) =>
      Effect.gen(function* () {
        const user = yield* posted(api.SendMessage({ chatId: chat.id, parentSlotId, branch: false, content }))
        const reply = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: user.entry.slotId, branch: false }))
        const id = reply.entry.version.id
        yield* eventually(() => finished(events, id) !== undefined)
        assert.strictEqual(finished(events, id)!.status, "complete", JSON.stringify(finished(events, id)!.error))
        return reply
      })

    const from = mock.requests().length
    const one = yield* turn("SELF TASK ONE", chat.activeLeafSlotId)
    const first = results((yield* api.GetRunTranscript({ versionId: one.entry.version.id })).entries, "edit_card")
    assert.lengthOf(first, 1)
    assert.isFalse(first[0]!.isError, first[0]!.text)
    assert.notInclude(first[0]!.text, "not found")
    // The request after the turn carries edit_card's definition for later calls.
    const after = mock.requests()[from + 1]!.body as unknown as ChatBody
    assert.include(JSON.stringify(after.messages), DISPATCH_DEFINITIONS)
    assert.include(JSON.stringify(after.messages), "First edit.")

    const two = yield* turn("SELF TASK TWO", one.entry.slotId)
    const second = results((yield* api.GetRunTranscript({ versionId: two.entry.version.id })).entries, "edit_card")
    assert.lengthOf(second, 1)
    assert.isFalse(second[0]!.isError, second[0]!.text)

    // Resume from that call with new arguments: the tool still runs where it loaded itself.
    const reader = yield* Reader
    const me = yield* api.Whoami()
    const slot = yield* reader.GetSlot({ userId: me.id, slotId: two.entry.slotId })
    const steps = yield* api.GetRolloutSteps({ versionId: two.entry.version.id })
    const step = steps.findIndex((s) => s.kind === "tool" && s.id === "second")
    assert.isAtLeast(step, 0)
    const resumed = yield* api.ResumeFromStep({
      versionId: two.entry.version.id,
      step,
      edit: { kind: "arguments", arguments: edit("Resumed edit.") },
      expectedRowVersion: slot.entry.rowVersion
    })
    // A step edit asks before changing the card again: it ran with other arguments before.
    const asked = () => {
      const steps = events.flatMap((e) => (e._tag === "Steps" && e.versionId === resumed.version.id ? [e.steps] : []))
      const step = steps.at(-1)?.find((s) => s.kind === "tool" && s.status === "waiting")
      return step?.kind === "tool" ? step.approval : undefined
    }
    yield* eventually(() => asked() !== undefined)
    const approval = asked()!
    assert.strictEqual(approval.capability, "library.write")
    yield* api.AnswerToolApproval({
      rolloutId: approval.rolloutId,
      toolCallId: approval.toolCallId,
      digest: approval.digest,
      answer: "allow"
    })
    yield* eventually(() => finished(events, resumed.version.id) !== undefined)
    assert.strictEqual(finished(events, resumed.version.id)!.status, "complete")
    const third = results((yield* api.GetRunTranscript({ versionId: resumed.version.id })).entries, "edit_card")
    assert.isTrue(third.length > 0 && third.every((r) => !r.isError), JSON.stringify(third))
    const cards = yield* api.ListLibrary({ kind: "card" })
    const assistant = cards.find((c) => c.label === "Assistant")!
    const doc = JSON.stringify((yield* api.OpenEditor({ refId: assistant.id })).doc)
    assert.include(doc, "Resumed edit.")
  }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
})

type Block = {
  type: string
  text?: string
  tool_use_id?: string
  is_error?: boolean
  content?: string | Array<{ type: string; text?: string; tool_name?: string }>
}
type AnthropicBody = {
  tools?: Array<{ name: string }>
  messages: Array<{ role: string; content: string | Array<Block> }>
}
const start = {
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
}
const toolUse = (id: string, name: string, input: unknown) => [
  start,
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
  { type: "message_stop" }
]
const text = (value: string) => [
  start,
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
  { type: "message_stop" }
]
const toolResults = (body: AnthropicBody) =>
  body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "tool_result") : []))

it.live("native: edit_card called unloaded with wrong arguments loads its definition, then runs", () => {
  const config = testConfig()
  return Effect.gen(function* () {
    const mock = yield* Effect.acquireRelease(
      Effect.promise(() =>
        startMockProvider((request, res) => {
          const body = request.body as unknown as AnthropicBody
          if (!body?.tools?.length) return anthropicSse(res, text("Hello."))
          const ids = toolResults(body).map((b) => b.tool_use_id)
          if (ids.length === 0) return anthropicSse(res, toolUse("toolu_bad", "edit_card", { changes: "Guessed." }))
          if (ids.at(-1) === "toolu_bad")
            return anthropicSse(res, toolUse("toolu_good", "edit_card", edit("Native edit.")))
          anthropicSse(res, text("Done."))
        })
      ),
      (m) => Effect.promise(() => m.close())
    )
    const api = yield* client()
    yield* generateReply(api, {
      connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
      modelKey: "claude-sonnet-4-5",
      model: {}
    })
    const chat = yield* api.CreateWorkshop({})
    const events: Array<ChatEvent> = []
    yield* api.SubscribeChat({ chatId: chat.id }).pipe(
      Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
      Effect.forkScoped
    )
    yield* eventually(() => events.length > 0)
    const from = mock.requests().length
    const user = yield* posted(
      api.SendMessage({ chatId: chat.id, parentSlotId: chat.activeLeafSlotId, branch: false, content: "Edit it." })
    )
    const reply = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: user.entry.slotId, branch: false }))
    const id = reply.entry.version.id
    yield* eventually(() => finished(events, id) !== undefined)
    assert.strictEqual(finished(events, id)!.status, "complete", JSON.stringify(finished(events, id)!.error))
    const entries = (yield* api.GetRunTranscript({ versionId: id })).entries
    const edits = results(entries, "edit_card")
    assert.lengthOf(edits, 2)
    assert.isTrue(edits[0]!.isError)
    assert.include(edits[0]!.text, selfLoaded("edit_card"))
    assert.isFalse(edits[1]!.isError, edits[1]!.text)
    // The failed first call's result is the load point: the provider expands the reference there.
    const bodies = mock
      .requests()
      .slice(from)
      .filter((r) => r.path.startsWith("/v1/messages"))
      .map((r) => r.body as unknown as AnthropicBody)
    const load = toolResults(bodies[1]!).find((b) => b.tool_use_id === "toolu_bad")!
    assert.deepStrictEqual(load.content, [{ type: "tool_reference", tool_name: "edit_card" }])
    // Anthropic refuses anything but text in an error result: the reference goes in a plain one.
    assert.notStrictEqual(load.is_error, true)
    assert.notInclude(JSON.stringify(bodies[1]!.messages), "isn't loaded yet")
    // Only one load point: the second call found it loaded.
    assert.notInclude(
      JSON.stringify(toolResults(bodies[2]!).find((b) => b.tool_use_id === "toolu_good")),
      "tool_reference"
    )
  }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
})
