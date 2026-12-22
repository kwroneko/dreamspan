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
export interface SentCall extends ModelCall {
  readonly id: string
}
type Json = Record<string, unknown>

/** A tool call or a tool result in a request, by the id the provider would match them on. */
export type ToolItem =
  | { readonly kind: "call"; readonly id: unknown; readonly name: unknown }
  | {
      readonly kind: "result"
      readonly id: unknown
      /** The tool's name, where the wire repeats it. */
      readonly name?: unknown
      readonly text: string
      /** Whether the wire marks it as an error; absent where it has no such mark. */
      readonly failed?: boolean
    }

export interface AcceptanceWire {
  readonly label: string
  readonly kind: string
  readonly basePath: string
  readonly model: string
  /** The local tokenizer its requests are counted with; a stand-in for Claude's and Gemini's own. */
  readonly encoding: LocalEncoding
  /** The tool definitions as the request declares them. */
  readonly definitions: (body: Json) => ReadonlyArray<Json>
  /** Every tool call and tool result in the request, earlier turns' too, in order. */
  readonly items: (body: Json) => ReadonlyArray<ToolItem>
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

export interface PairedResult {
  readonly id: string
  readonly name: string
  readonly text: string
  readonly failed?: boolean
}
/** What pi-ai sends for a call the app gave it no result for. */
const NO_RESULT = "No result provided"

/**
 * Every tool call in a request with its own result, matched by id and in the calls' order. Throws
 * where a provider would refuse the request or a model would read the wrong result.
 */
export const pairedResults = (wire: AcceptanceWire, body: Json): ReadonlyArray<PairedResult> => {
  const refuse = (problem: string): never => {
    throw new Error(`${wire.label} request: ${problem}`)
  }
  const pairs = new Map<string, { readonly name: string; result?: PairedResult }>()
  for (const item of wire.items(body)) {
    const { id, name } = item
    if (typeof id !== "string" || id === "") return refuse(`a tool ${item.kind} has no id`)
    const pair = pairs.get(id)
    if (item.kind === "call") {
      if (pair) return refuse(`two tool calls have the id ${id}`)
      pairs.set(id, { name: String(name) })
      continue
    }
    if (!pair) return refuse(`the result ${id} answers no call before it`)
    if (pair.result) return refuse(`the call ${id} has two results`)
    if (name !== undefined && name !== pair.name)
      return refuse(`the result ${id} is from ${String(name)}, but its call was to ${pair.name}`)
    const { text, failed } = item
    if (text === NO_RESULT) return refuse(`the call ${id} has no result`)
    pair.result = { id, name: pair.name, text, ...(failed === undefined ? {} : { failed }) }
  }
  return [...pairs].map(([id, { result }]) => result ?? refuse(`the call ${id} has no result`))
}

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
  items: (body) =>
    list(body.messages).flatMap((m): ReadonlyArray<ToolItem> =>
      m.role === "tool"
        ? [{ kind: "result", id: m.tool_call_id, text: textOf(m.content) }]
        : list(m.tool_calls).map((call) => ({ kind: "call", id: call.id, name: (call.function as Json).name }))
    ),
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
export const responses: AcceptanceWire = {
  label: "Responses",
  kind: "openai-responses",
  basePath: "/v1",
  model: "mock-model",
  encoding: "o200k_base",
  definitions: (body) => list(body.tools),
  items: (body) =>
    list(body.input).flatMap((item): ReadonlyArray<ToolItem> => {
      if (item.type === "function_call") return [{ kind: "call", id: item.call_id, name: item.name }]
      return item.type === "function_call_output"
        ? [{ kind: "result", id: item.call_id, text: textOf(item.output) }]
        : []
    }),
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
  items: (body) =>
    list(body.messages)
      .flatMap((m) => list(m.content))
      .flatMap((block): ReadonlyArray<ToolItem> => {
        if (block.type === "tool_use") return [{ kind: "call", id: block.id, name: block.name }]
        return block.type === "tool_result"
          ? [
              {
                kind: "result",
                id: block.tool_use_id,
                text: textOf(block.content),
                failed: block.is_error === true
              }
            ]
          : []
      }),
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
  items: (body) =>
    list(body.contents)
      .flatMap((content) => list(content.parts))
      .flatMap((part): ReadonlyArray<ToolItem> => {
        const call = part.functionCall as Json | undefined
        if (call) return [{ kind: "call", id: call.id, name: call.name }]
        const result = part.functionResponse as Json | undefined
        if (!result) return []
        const { output, error } = (result.response ?? {}) as Json
        const text = String(output ?? error ?? "")
        return [{ kind: "result", id: result.id, name: result.name, text, failed: error !== undefined }]
      }),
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
