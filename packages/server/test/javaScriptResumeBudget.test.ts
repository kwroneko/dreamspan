// The size check of a Resume on another model (spec/AGENTIC.md §12.3), for a run with JavaScript
// (spec/JAVASCRIPT.md §§3, 7): it counts the definitions the run's plan sends, made again for that
// model, which are the ones its next request has. Without JavaScript they're the direct ones, as
// before. `countedOffer` alone is tested in javascriptSession.test.ts. Synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { ChatId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import type { ConnectionId } from "@dreamspan/shared/providers.ts"
import { Effect, Stream } from "effect"
import { CALL_TOOL } from "../src/agent/dispatcher.ts"
import { type RunJavaScript, runWire } from "../src/agent/javaScript.ts"
import type { FrozenTool } from "../src/agent/tools.ts"
import { Reader } from "../src/db/Database.ts"
import { client } from "./support/config.ts"
import { eventually, generateReply } from "./support/generation.ts"
import {
  account,
  type Api,
  type Body,
  DICE,
  ended,
  plainAnswer,
  resumeTurn,
  savedSnapshot,
  server,
  setup,
  stage
} from "./support/javaScriptPlanner.ts"
import { anthropicSse, completionChunks, type Recorded, sse } from "./support/mockProvider.ts"
import { mockProvider, task } from "./support/subagentFlow.ts"
import { tempDir } from "./support/tempDir.ts"

type Marked = { readonly name: string; readonly deferred?: boolean }
const names = (tools: ReadonlyArray<Marked>) => tools.map((t) => t.name)
/** The definitions a request declares for use now, on either API: not those it says are to be loaded. */
const declared = (request: Recorded | undefined) =>
  (
    (request?.body?.["tools"] ?? []) as ReadonlyArray<{
      readonly name?: string
      readonly function?: { readonly name: string }
      readonly defer_loading?: boolean
    }>
  ).flatMap((t) => (t.defer_loading ? [] : [t.function?.name ?? t.name]))

type Count = Parameters<Reader["Service"]["CountRolloutContext"]>[0]
interface Saved {
  readonly contextBudget: { readonly maximum: number; readonly responseReserve: number }
  readonly agent: { readonly javaScript?: RunJavaScript; readonly tools: ReadonlyArray<FrozenTool> }
}
const saved = (api: Api, id: VersionId) => Effect.map(savedSnapshot(api, id), (s) => s as unknown as Saved)

/** What the server counts, in order; the size check of a Resume is the first after it's asked for. */
const counts = Effect.gen(function* () {
  const reader = (yield* Reader) as { CountRolloutContext: Reader["Service"]["CountRolloutContext"] }
  const original = reader.CountRolloutContext
  const inputs: Array<Count> = []
  reader.CountRolloutContext = ((input: Count) => {
    inputs.push(input)
    return original(input)
  }) as never
  return { inputs, count: (input: Count, tools: unknown) => original({ ...input, tools: JSON.stringify(tools) }) }
})

const REPLY = 256
/** The chat goes on with another model of the same connection, with this much room. */
const switchTo = (
  api: Api,
  at: { readonly chatId: ChatId; readonly slotId: SlotId },
  connection: ConnectionId,
  key: string,
  context: number
) =>
  Effect.gen(function* () {
    const model = yield* api.AddUserModel({
      connectionId: connection,
      key,
      overrides: { tools: true, context, settings: { samplers: { openai_max_tokens: REPLY } } }
    })
    yield* api.ChangeCast({
      chatId: at.chatId,
      slotId: at.slotId,
      change: { _tag: "Model", connection, model: model.id }
    })
  })

const RESEARCH = [
  "roll_dice",
  "expand_summary",
  "search_summaries",
  "search_chat",
  "read_messages",
  "lookup_lore",
  "list_notes",
  "write_note",
  "edit_note"
]
/** A roll, then a failure: a run stopped with work to carry on. */
const failAfterRoll = (body: Body) =>
  JSON.stringify(body.messages).includes('"role":"tool"')
    ? ({ fail: true } as const)
    : ({ call: { name: "roll_dice", args: { expression: "1d20", reason: "Crossing" }, id: "roll" } } as const)

describe("a reply resumed on another model", () => {
  const stopped = (mode: JavaScriptMode, builtinTools: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const { api, control, requests, story } = yield* setup
      control.answer = failAfterRoll
      const { chat, connection, events, version } = yield* story([
        stage({ id: "reply", builtinTools: [...builtinTools], javaScript: mode })
      ])
      assert.strictEqual(version.status, "failed")
      control.answer = plainAnswer
      const { inputs, count } = yield* counts
      const at = { chatId: chat.id, slotId: version.slotId }
      const on = (key: string, context: number) => switchTo(api, at, connection.id, key, context)
      const refused = Effect.gen(function* () {
        const sent = requests().length
        const error = yield* Effect.flip(resumeTurn(api, version))
        assert.include(JSON.stringify(error), "too large for this model's context window")
        assert.lengthOf(requests(), sent)
      })
      const { agent } = yield* saved(api, version.id)
      // The first try finds what the check counts; the next two are at its limit.
      yield* on("model-a", 100_000)
      const from = inputs.length
      const sent = requests().length
      const roomy = yield* Effect.exit(resumeTurn(api, version))
      assert.strictEqual(roomy._tag, "Success")
      if (roomy._tag === "Success") yield* ended(events, roomy.value.id)
      const checked = inputs[from]!
      const tools = JSON.parse(checked.tools) as ReadonlyArray<FrozenTool>
      assert.deepStrictEqual(declared(requests()[sent]), names(tools), "what is counted is what is sent")
      return { api, agent, checked, count, events, on, refused, tools, version }
    })
  type Stopped = Effect.Success<ReturnType<typeof stopped>>
  /** It goes on with exactly the room its request takes, and not with one token less. */
  const atItsLimit = (run: Stopped, tokens: number) =>
    Effect.gen(function* () {
      yield* run.on("model-b", tokens + REPLY - 1)
      yield* run.refused
      yield* run.on("model-c", tokens + REPLY)
      const resumed = yield* resumeTurn(run.api, run.version)
      yield* ended(run.events, resumed.id)
      const { contextBudget } = yield* saved(run.api, resumed.id)
      assert.deepInclude(contextBudget, { maximum: tokens + REPLY, responseReserve: REPLY })
    })

  it.live("in Only takes run_js and its controls, not the tools its scripts call", () =>
    Effect.gen(function* () {
      const run = yield* stopped("only", RESEARCH)
      assert.deepStrictEqual(names(run.tools), ["run_js", "send_message", "no_reply"])
      const tokens = yield* run.count(run.checked, run.tools)
      const direct = yield* run.count(run.checked, run.agent.tools)
      assert.isAbove(direct - tokens, 200, "the direct definitions would have been refused")
      yield* atItsLimit(run, tokens)
    }).pipe(Effect.scoped, Effect.provide(server(tempDir("javascript-budget"))))
  )

  it.live("in Mixed takes its direct tools and run_js", () =>
    Effect.gen(function* () {
      const run = yield* stopped("mixed", DICE.builtinTools)
      assert.deepStrictEqual(names(run.tools), [...names(run.agent.tools), "run_js"])
      const tokens = yield* run.count(run.checked, run.tools)
      assert.isAbove(tokens, yield* run.count(run.checked, run.tools.slice(0, -1)))
      yield* atItsLimit(run, tokens)
    }).pipe(Effect.scoped, Effect.provide(server(tempDir("javascript-budget"))))
  )

  it.live("without JavaScript takes its direct tools as they were frozen", () =>
    Effect.gen(function* () {
      const run = yield* stopped("off", DICE.builtinTools)
      assert.strictEqual(run.agent.javaScript?.mode, "off")
      assert.strictEqual(run.checked.tools, JSON.stringify(run.agent.tools))
      yield* atItsLimit(run, yield* run.count(run.checked, run.agent.tools))
    }).pipe(Effect.scoped, Effect.provide(server(tempDir("javascript-budget"))))
  )
})

const anthropicTurn = (block: object, delta: object, stop: string) => [
  {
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
  },
  { type: "content_block_start", index: 0, content_block: block },
  { type: "content_block_delta", index: 0, delta },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 3 } },
  { type: "message_stop" }
]
const said = (text: string) => anthropicTurn({ type: "text", text: "" }, { type: "text_delta", text }, "end_turn")
const search = anthropicTurn(
  { type: "tool_use", id: "toolu_load", name: "tool_search", input: {} },
  { type: "input_json_delta", partial_json: JSON.stringify({ query: "select:read_card" }) },
  "tool_use"
)

/** A workshop reply that loaded `read_card` on a wire that defers tools, then failed. */
const stoppedWorkshop = (mode: "mixed" | "only") =>
  Effect.gen(function* () {
    let turns = 0
    const mock = yield* mockProvider((request, res) => {
      if (!(request.body?.["tools"] as ReadonlyArray<unknown> | undefined)?.length)
        return anthropicSse(res, said("Hello."))
      const turn = turns++
      if (turn === 0) return anthropicSse(res, search)
      if (turn > 1) return anthropicSse(res, said("Done."))
      res.writeHead(400, { "content-type": "application/json" })
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Again." } }))
    })
    const api = yield* client()
    const { connection } = yield* generateReply(api, {
      connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
      modelKey: "claude-sonnet-4-5",
      model: { tools: true }
    })
    yield* account(api, mode)
    const chat = yield* api.CreateWorkshop({})
    const events: Array<ChatEvent> = []
    yield* api.SubscribeChat({ chatId: chat.id }).pipe(
      Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
      Effect.forkScoped
    )
    yield* eventually(() => events.length > 0)
    const failed = yield* ended(events, yield* task(api, chat, "read a card"))
    assert.strictEqual(failed.status, "failed")
    const { inputs } = yield* counts
    /** Resumes it on that model: the tools counted, the plan it goes on with and its first request. */
    const resumeOn = (on: ConnectionId, key: string, requests: () => ReadonlyArray<Recorded>) =>
      Effect.gen(function* () {
        yield* switchTo(api, { chatId: chat.id, slotId: failed.slotId }, on, key, 150_000)
        const [from, sent] = [inputs.length, requests().length]
        const resumed = yield* ended(events, (yield* resumeTurn(api, failed)).id)
        assert.strictEqual(resumed.status, "complete", JSON.stringify(resumed.error))
        const { agent } = yield* saved(api, resumed.id)
        const tools = JSON.parse(inputs[from]!.tools) as ReadonlyArray<FrozenTool>
        const wire = runWire(agent.javaScript)!
        return { agent, tools, wire, sent: declared(requests()[sent]) }
      })
    return { api, connection, mock, resumeOn }
  })

describe("a workshop reply resumed on another model", () => {
  it.live("in Mixed is counted with the definitions sent and those loaded so far", () =>
    Effect.gen(function* () {
      const { connection, mock, resumeOn } = yield* stoppedWorkshop("mixed")
      const { sent, tools, wire } = yield* resumeOn(connection.id, "claude-haiku-4-5", mock.requests)
      assert.isFalse(wire.dispatch)
      assert.isAbove(wire.deferred.length, 1, "others still wait")
      assert.include(sent, "run_js")
      const loaded = tools.filter((t) => t.deferred)
      assert.deepStrictEqual(names(loaded), ["read_card"])
      assert.deepStrictEqual(names(tools.filter((t) => !t.deferred)), sent)
    }).pipe(Effect.scoped, Effect.provide(server(tempDir("javascript-budget"))))
  )

  it.live("in Mixed is counted as the dispatcher sends it where the new model needs one", () =>
    Effect.gen(function* () {
      const { api, resumeOn } = yield* stoppedWorkshop("mixed")
      const second = yield* mockProvider((_request, res) => sse(res, completionChunks(["Done."], {})))
      const other = yield* api.CreateConnection({
        kind: "openai-chat",
        settings: {
          name: "Second",
          baseUrl: `${second.url}/v1`,
          compat: {},
          cacheTtlS: null,
          maxConcurrent: null,
          presetOverrideRefId: null,
          providerSettings: { toolLoading: "dispatcher" }
        }
      })
      const completions = () => second.requests().filter((r) => r.path === "/v1/chat/completions")
      const { sent, tools, wire } = yield* resumeOn(other.id, "mock-model", completions)
      assert.isTrue(wire.dispatch)
      assert.includeMembers(sent, [CALL_TOOL, "run_js"])
      assert.deepStrictEqual(names(tools.filter((t) => !t.deferred)), sent)
      assert.deepStrictEqual(names(tools.filter((t) => t.deferred)), names(wire.deferred))
      assert.include(names(wire.deferred), "read_card")
    }).pipe(Effect.scoped, Effect.provide(server(tempDir("javascript-budget"))))
  )

  it.live("in Only is counted with run_js and its controls, whatever was loaded", () =>
    Effect.gen(function* () {
      const { connection, mock, resumeOn } = yield* stoppedWorkshop("only")
      const { agent, sent, tools } = yield* resumeOn(connection.id, "claude-haiku-4-5", mock.requests)
      assert.deepStrictEqual(names(tools), ["run_js", "ask_user"])
      assert.deepStrictEqual(sent, names(tools))
      assert.isEmpty(tools.filter((t) => t.deferred))
      assert.isAbove(agent.tools.length, tools.length)
    }).pipe(Effect.scoped, Effect.provide(server(tempDir("javascript-budget"))))
  )
})
