// Synthetic JavaScript offers on each provider's wire, built by the real serializers and tool
// loading transforms as the session and provider layer do. Nothing is sent.
import {
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  normalizeContext,
  type Tool
} from "@earendil-works/pi-ai"
import { assert } from "@effect/vitest"
import { dispatcherDefinition } from "../../src/agent/dispatcher.ts"
import { type JavaScriptCatalog, javaScriptCatalog, RUN_JS } from "../../src/agent/javascript/catalog.ts"
import {
  type FrozenJavaScript,
  freezeJavaScript,
  type JavaScriptMode,
  requestLoading,
  type ScriptLoads,
  wireMessages,
  type WireOffer,
  wireOffer
} from "../../src/agent/javascript/wireOffer.ts"
import { LOAD_SKILL, TOOL_SEARCH } from "../../src/agent/toolLoading.ts"
import { type FrozenTool, frozenTool } from "../../src/agent/tools.ts"
import { rollDice } from "../../src/agent/tools/dice.ts"
import { completionsMessage, forTarget } from "../../src/agent/wire.ts"
import { FINISH_STAGE } from "../../src/agent/workflowEngine.ts"
import { askUser } from "../../src/agent/workshopInputs.ts"
import type { LocalEncoding } from "../../src/importer/tokenizer.ts"
import { streamSimple as google } from "../../src/providers/google.ts"
import { anthropicBlockContent } from "../../src/providers/thinkingBinding.ts"
import {
  applyAnthropicToolLoading,
  applyResponsesToolLoading,
  applyRouterToolLoading
} from "../../src/providers/toolLoading.ts"

export type Json = Record<string, unknown>

export const tool = (name: string, over: Partial<FrozenTool> = {}): FrozenTool => ({
  name,
  description: `Definition of ${name}.`,
  parameters: { type: "object", properties: { card: { type: "string" } }, required: ["card"] },
  effect: "read",
  label: name,
  ...over
})
export const definition = (t: Pick<FrozenTool, "name" | "description" | "parameters">): Tool => ({
  name: t.name,
  description: t.description,
  parameters: t.parameters as Tool["parameters"]
})
export const names = (tools: ReadonlyArray<{ readonly name: string }>) => tools.map((t) => t.name)

export const ask = frozenTool(askUser as never)
export const finish = tool(FINISH_STAGE)
export const dice = frozenTool(rollDice as never)
const immediate = [dice, tool("list_library"), ask, tool(TOOL_SEARCH), tool(LOAD_SKILL)]
export const deferredTools = [tool("read_card", { deferred: true }), tool("edit_card", { deferred: true })]
export const work = [...immediate, ...deferredTools]

export interface Wire {
  readonly label: string
  readonly api: "anthropic-messages" | "openai-responses" | "openai-completions" | "google-generative-ai"
  readonly provider: string
  readonly model: string
  /** How deferred tools travel; the session decides it from the registered wire. */
  readonly loading: "declared" | "at load" | "dispatcher"
  readonly encoding: LocalEncoding
}
export const anthropic: Wire = {
  label: "Anthropic",
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  loading: "declared",
  encoding: "o200k_base"
}
export const responses: Wire = {
  label: "Responses",
  api: "openai-responses",
  provider: "openai",
  model: "gpt-5.5",
  loading: "at load",
  encoding: "o200k_base"
}
export const chat: Wire = {
  label: "OpenAI-compatible",
  api: "openai-completions",
  provider: "deepseek",
  model: "deepseek-v4-pro",
  loading: "dispatcher",
  encoding: "deepseek-v4"
}
const gemini: Wire = {
  label: "Gemini",
  api: "google-generative-ai",
  provider: "google",
  model: "gemini-3.8-flash",
  loading: "dispatcher",
  encoding: "gemma2"
}
const router: Wire = {
  label: "OpenRouter Claude",
  api: "openai-completions",
  provider: "openrouter",
  model: "anthropic/claude-sonnet-5.5",
  loading: "declared",
  encoding: "o200k_base"
}
export const wires = [anthropic, responses, chat, gemini, router]

/** The direct offer in the session's order: immediate tools, endings, native declarations, dispatcher. */
export const assembled = (
  wire: Wire,
  tools: ReadonlyArray<FrozenTool>,
  endings: ReadonlyArray<FrozenTool>
): { direct: Array<Tool>; deferred: Array<Tool>; dispatch: boolean } => {
  const deferred = tools.filter((t) => t.deferred).map(definition)
  const dispatch = wire.loading === "dispatcher" && deferred.length > 0
  return {
    direct: [
      ...tools.filter((t) => !t.deferred).map(definition),
      ...endings.map(definition),
      ...(wire.loading === "declared" ? deferred : []),
      ...(dispatch ? [dispatcherDefinition] : [])
    ],
    deferred,
    dispatch
  }
}

export interface Planned {
  readonly offer: WireOffer
  readonly javaScript: FrozenJavaScript | null
}
export const plan = (
  wire: Wire,
  mode: JavaScriptMode,
  catalog: JavaScriptCatalog = javaScriptCatalog({ tools: work }),
  tools: ReadonlyArray<FrozenTool> = work,
  endings: ReadonlyArray<FrozenTool> = [finish]
): Planned => {
  const base = assembled(wire, tools, endings)
  const javaScript = freezeJavaScript({ mode, catalog, ...base })
  return { javaScript, offer: wireOffer({ ...base, javaScript }) }
}

const system = "You help with a synthetic library."

/** One request as the session and provider layer build it. */
export const request = async (
  wire: Wire,
  { offer, javaScript }: Planned,
  history: ReadonlyArray<Message>,
  more: { readonly offerTools?: boolean; readonly scripts?: ScriptLoads } = {}
): Promise<Json> => {
  const offerTools = more.offerTools ?? true
  const loading = requestLoading(offer, history, {
    api: wire.api,
    offerTools,
    ...(more.scripts ? { scripts: more.scripts } : {})
  })
  const target = { api: wire.api, key: wire.model, provider: wire.provider, kind: wire.provider }
  const messages = wireMessages(offer, forTarget(history, target), more.scripts)
  const systemPrompt = [system, javaScript?.guidance].filter(Boolean).join("\n\n")
  const adapter =
    wire.api === "google-generative-ai"
      ? { streamSimple: google }
      : await import(`@earendil-works/pi-ai/api/${wire.api}`)
  let body: Json | undefined
  await adapter
    .streamSimple(
      {
        id: wire.model,
        name: "Synthetic",
        api: wire.api,
        provider: wire.provider,
        baseUrl: "http://127.0.0.1:1",
        input: ["text"],
        reasoning: true,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 1024
      } as Model<Api>,
      normalizeContext({ systemPrompt, messages: [...messages], ...(offerTools ? { tools: [...offer.tools] } : {}) }),
      {
        apiKey: "synthetic-key",
        env: {},
        cacheRetention: "short",
        onPayload: (payload: Json) => {
          body = structuredClone(payload)
          throw new Error("Captured; nothing is sent")
        },
        fetch: () => {
          throw new Error("A wire test must never send")
        }
      }
    )
    .result()
  assert.isDefined(body)
  // Chat Completions sends Dreamspan's own messages beside pi-ai's tools.
  if (wire.api === "openai-completions")
    body!.messages = [
      { role: "system", content: systemPrompt },
      ...messages.map((message) => completionsMessage(message, true, target))
    ]
  if (wire.api === "anthropic-messages") anthropicBlockContent(body!)
  if (!loading || loading.api === "dispatcher") return body!
  const transform =
    wire.api === "anthropic-messages"
      ? applyAnthropicToolLoading
      : wire.api === "openai-responses"
        ? applyResponsesToolLoading
        : applyRouterToolLoading
  return transform(body!, loading)
}

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
export const callId = (wire: Wire, n: number) => (wire.api === "openai-responses" ? `call_${n}|fc_${n}` : `toolu_${n}`)
export const signature = "c3ludGhldGljLXNpZ25hdHVyZQ=="
/** One signed turn with a call, and its result. */
export const turn = (
  wire: Wire,
  n: number,
  name: string,
  args: Record<string, string>,
  result: { readonly text?: string; readonly loaded?: ReadonlyArray<string>; readonly isError?: boolean } = {}
): Array<Message> => {
  const thinkingSignature =
    wire.api === "openai-responses"
      ? JSON.stringify({ type: "reasoning", id: `rs_${n}`, summary: [], encrypted_content: signature })
      : wire === router
        ? JSON.stringify([{ type: "reasoning.encrypted", data: signature, index: n }])
        : wire === chat
          ? "reasoning_content"
          : signature
  return [
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: `Private thought ${n}.`, thinkingSignature },
        {
          type: "toolCall",
          id: callId(wire, n),
          name,
          arguments: args,
          ...(wire === gemini ? { thoughtSignature: signature } : {})
        }
      ],
      api: wire.api,
      provider: wire.provider,
      model: wire.model,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: zero },
      stopReason: "toolUse",
      timestamp: 0
    } as AssistantMessage,
    {
      role: "toolResult",
      toolCallId: callId(wire, n),
      toolName: name,
      content: [{ type: "text", text: result.text ?? `Result ${n}.` }],
      details: result.loaded ? { loaded: result.loaded } : null,
      isError: result.isError ?? false,
      timestamp: 0
    } as Message
  ]
}
export const user = (content: string) => ({ role: "user", content, timestamp: 0 }) as Message
export const opening = [user("Make the synthetic card warmer.")]
export const directRun = (wire: Wire) => [
  ...opening,
  ...turn(wire, 1, LOAD_SKILL, { name: "cards" }, { text: "Loaded 1 tool.", loaded: ["read_card"] }),
  ...turn(wire, 2, "read_card", { card: "Synthetic" })
]
export const scriptRun = (wire: Wire) => [
  ...opening,
  ...turn(wire, 1, RUN_JS, { code: 'return catalog.help("cards")' }),
  ...turn(wire, 2, RUN_JS, { code: "return nope" }, { text: "ReferenceError: nope is not defined", isError: true }),
  ...turn(wire, 3, RUN_JS, { code: 'return (await tools.read_card({card:"Synthetic"})).text' })
]
