// The four provider wires a scripted game master speaks in acceptanceStory.ts: how a scripted turn
// is streamed back, and how the tools and results of a request the app sent are read. None of them
// reports real token usage or cache reads: a scripted provider has neither.
import type { ServerResponse } from "node:http"
import type { LocalEncoding } from "../../src/importer/tokenizer.ts"
import { anthropicSse, sse } from "./mockProvider.ts"

/** One tool call a scripted model makes. */
export interface ModelCall {
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
}
interface SentCall extends ModelCall {
  readonly id: string
}
type Json = Record<string, unknown>

export interface AcceptanceWire {
  readonly label: string
  readonly kind: string
  readonly basePath: string
  readonly model: string
  /** The local tokenizer its requests are counted with; a stand-in for Claude's and Gemini's own. */
  readonly encoding: LocalEncoding
  /** The tool definitions as the request declares them. */
  readonly definitions: (body: Json) => ReadonlyArray<Json>
  /** The text of each tool result in the request, in order. */
  readonly results: (body: Json) => ReadonlyArray<string>
  readonly call: (res: ServerResponse, calls: ReadonlyArray<SentCall>) => void
  readonly say: (res: ServerResponse, text: string) => void
}

const list = (value: unknown) => (Array.isArray(value) ? value : []) as ReadonlyArray<Json>
/** Text sent as a string or as text blocks. */
const textOf = (value: unknown): string =>
  typeof value === "string"
    ? value
    : list(value)
        .map((block) => String(block.text ?? ""))
        .join("")

const chunk = (delta: Json, finish: string | null) => ({
  id: "cmpl-acceptance",
  object: "chat.completion.chunk",
  choices: [{ index: 0, delta, finish_reason: finish }]
})
export const chatCompletions: AcceptanceWire = {
  label: "OpenAI-compatible",
  kind: "openai-chat",
  basePath: "/v1",
  model: "mock-model",
  encoding: "o200k_base",
  definitions: (body) => list(body.tools),
  results: (body) =>
    list(body.messages)
      .filter((m) => m.role === "tool")
      .map((m) => textOf(m.content)),
  call: (res, calls) =>
    sse(res, [
      chunk(
        {
          role: "assistant",
          tool_calls: calls.map(({ id, name, args }, index) => ({
            index,
            id,
            type: "function",
            function: { name, arguments: JSON.stringify(args) }
          }))
        },
        null
      ),
      chunk({}, "tool_calls")
    ]),
  say: (res, text) => sse(res, [chunk({ role: "assistant", content: text }, null), chunk({}, "stop")])
}

const responsesOutput = (res: ServerResponse, output: ReadonlyArray<Json>) =>
  sse(res, [
    ...output.flatMap((item, output_index) => [
      {
        type: "response.output_item.added",
        output_index,
        item: item.type === "message" ? { ...item, content: [] } : item
      },
      ...(item.type === "message"
        ? [
            {
              type: "response.output_text.delta",
              output_index,
              content_index: 0,
              delta: textOf(item.content)
            }
          ]
        : []),
      { type: "response.output_item.done", output_index, item }
    ]),
    { type: "response.completed", response: { id: "resp_acceptance", status: "completed", output } }
  ])
const responses: AcceptanceWire = {
  label: "Responses",
  kind: "openai-responses",
  basePath: "/v1",
  model: "mock-model",
  encoding: "o200k_base",
  definitions: (body) => list(body.tools),
  results: (body) =>
    list(body.input)
      .filter((item) => item.type === "function_call_output")
      .map((item) => textOf(item.output)),
  call: (res, calls) =>
    responsesOutput(
      res,
      calls.map(({ id, name, args }) => ({
        type: "function_call",
        id: `fc_${id}`,
        call_id: id,
        name,
        arguments: JSON.stringify(args)
      }))
    ),
  say: (res, text) =>
    responsesOutput(res, [
      {
        type: "message",
        id: "msg_acceptance",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }]
      }
    ])
}

const anthropicMessage = (
  res: ServerResponse,
  blocks: ReadonlyArray<{ readonly block: Json; readonly delta: Json }>,
  stop_reason: string
) =>
  anthropicSse(res, [
    {
      type: "message_start",
      message: {
        id: "msg_acceptance",
        type: "message",
        role: "assistant",
        content: [],
        stop_reason: null,
        // The client can't read a message without it.
        usage: { input_tokens: 0, output_tokens: 0 }
      }
    },
    ...blocks.flatMap(({ block, delta }, index) => [
      { type: "content_block_start", index, content_block: block },
      { type: "content_block_delta", index, delta },
      { type: "content_block_stop", index }
    ]),
    { type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 0 } },
    { type: "message_stop" }
  ])
const anthropic: AcceptanceWire = {
  label: "Anthropic",
  kind: "anthropic",
  basePath: "",
  model: "claude-sonnet-4-5",
  encoding: "o200k_base",
  definitions: (body) => list(body.tools),
  results: (body) =>
    list(body.messages)
      .flatMap((m) => list(m.content))
      .filter((block) => block.type === "tool_result")
      .map((block) => textOf(block.content)),
  call: (res, calls) =>
    anthropicMessage(
      res,
      calls.map(({ id, name, args }) => ({
        block: { type: "tool_use", id, name, input: {} },
        delta: { type: "input_json_delta", partial_json: JSON.stringify(args) }
      })),
      "tool_use"
    ),
  say: (res, text) =>
    anthropicMessage(res, [{ block: { type: "text", text: "" }, delta: { type: "text_delta", text } }], "end_turn")
}

const candidate = (res: ServerResponse, parts: ReadonlyArray<Json>) =>
  sse(res, [{ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] }], { done: false })
const gemini: AcceptanceWire = {
  label: "Gemini",
  kind: "google",
  basePath: "",
  model: "gemini-3.8-flash",
  encoding: "gemma2",
  definitions: (body) => list(body.tools).flatMap((group) => list(group.functionDeclarations)),
  results: (body) =>
    list(body.contents)
      .flatMap((content) => list(content.parts))
      .flatMap((part) => (part.functionResponse ? [part.functionResponse as { response?: Json }] : []))
      .map(({ response }) => String(response?.output ?? response?.error ?? "")),
  call: (res, calls) =>
    candidate(
      res,
      calls.map(({ id, name, args }) => ({
        functionCall: { id, name, args },
        thoughtSignature: "c3ludGhldGljLXNpZ25hdHVyZQ=="
      }))
    ),
  say: (res, text) => candidate(res, [{ text }])
}

export const acceptanceWires = [chatCompletions, responses, anthropic, gemini]
