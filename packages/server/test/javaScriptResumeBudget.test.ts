// The size check of a Resume on another model (spec/AGENTIC.md §12.3), for a run with JavaScript
// (spec/JAVASCRIPT.md §§3, 10): before a new version is made it counts the definitions the run's plan
// sends, made again for that model, which are the ones its next request has. Without JavaScript they're
// the direct ones, as before. `countedOffer` alone is tested in javascriptSession.test.ts. Synthetic
// data only.
import { assert, describe, it } from "@effect/vitest"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { ChatId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import type { ConnectionId } from "@dreamspan/shared/providers.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Effect, Stream } from "effect"
import { CALL_TOOL, DISPATCH_DEFINITIONS } from "../src/agent/dispatcher.ts"
import { type RunJavaScript, runWire } from "../src/agent/javaScript.ts"
import { loadedBy } from "../src/agent/toolLoading.ts"
import type { FrozenTool } from "../src/agent/tools.ts"
import { javaScriptGuidance } from "../src/assembler/javaScriptPrompt.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client } from "./support/config.ts"
import { eventually, generateReply } from "./support/generation.ts"
import {
  account,
  type Api,
  type At,
  type Body,
  DICE,
  ended,
  plainAnswer,
  resumeTurn,
  rowVersion,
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
const times = (text: string, part: string) => text.split(part).length - 1

interface Definition {
  readonly name: string
  readonly description: string
  readonly schema: unknown
}
type Schema = { readonly properties?: unknown; readonly required?: unknown }
/** A counted tool as Chat Completions declares it: its whole schema. */
const whole = ({ name, description, parameters }: FrozenTool): Definition => ({ name, description, schema: parameters })
/** The same as pi-ai declares it to Anthropic, which is given a schema's properties and what it requires. */
const anthropic = ({ name, description, parameters }: FrozenTool): Definition => {
  const { properties = {}, required = [] } = parameters as Schema
  return { name, description, schema: { type: "object", properties, required } }
}
interface Declared {
  readonly name: string
  readonly description: string
  readonly input_schema?: unknown
  readonly parameters?: unknown
  readonly defer_loading?: boolean
}
/** pi-ai's own, declared to Anthropic beside a run's tools. The provider never shows it to the model. */
const PLACEHOLDER = "__pi_deferred_placeholder__"
/** The definitions a request declares, on either API: those for use now, and those it says are to be loaded. */
const declared = (request: Recorded) => {
  const tools = ((request.body?.["tools"] ?? []) as ReadonlyArray<Declared & { readonly function?: Declared }>).map(
    (t): Declared => t.function ?? t
  )
  const read = (t: Declared): Definition => ({
    name: t.name,
    description: t.description,
    schema: t.input_schema ?? t.parameters
  })
  return {
    now: tools.filter((t) => !t.defer_loading).map(read),
    waiting: tools.filter((t) => t.defer_loading && t.name !== PLACEHOLDER).map(read)
  }
}

type Count = Parameters<Reader["Service"]["CountRolloutContext"]>[0]
interface Agent {
  readonly javaScript?: RunJavaScript
  readonly tools: ReadonlyArray<FrozenTool>
}
interface Saved {
  readonly contextBudget: { readonly maximum: number; readonly responseReserve: number }
  readonly agent: Agent
}
const saved = (api: Api, id: VersionId) => Effect.map(savedSnapshot(api, id), (s) => s as unknown as Saved)

/** What the server counts, and where in that order a resumed version is made. */
const counts = Effect.gen(function* () {
  const reader = (yield* Reader) as { CountRolloutContext: Reader["Service"]["CountRolloutContext"] }
  const writer = (yield* Writer) as { StartResumedVersion: Writer["Service"]["StartResumedVersion"] }
  const { CountRolloutContext } = reader
  const { StartResumedVersion } = writer
  const log: Array<Count | "started"> = []
  reader.CountRolloutContext = ((input: Count) => {
    log.push(input)
    return CountRolloutContext(input)
  }) as never
  writer.StartResumedVersion = ((input: Parameters<typeof StartResumedVersion>[0]) => {
    log.push("started")
    return StartResumedVersion(input)
  }) as never
  return {
    /** The size check of what `resumed` resumes: the one count before its version is made. Later ones are the run's own. */
    checkOf: <A, E, R>(resumed: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const from = log.length
        const value = yield* resumed
        const started = log.indexOf("started", from)
        assert.isAtLeast(started, from, "a version was made")
        const before = log.slice(from, started).filter((entry) => entry !== "started")
        assert.lengthOf(before, 1, "counted once before the version was made")
        const checked = before[0]!
        return { checked, tools: JSON.parse(checked.tools) as ReadonlyArray<FrozenTool>, value }
      }),
    versions: () => log.filter((entry) => entry === "started").length,
    count: (input: Count, tools: ReadonlyArray<FrozenTool>) =>
      CountRolloutContext({ ...input, tools: JSON.stringify(tools) }),
    countText: (input: Count, text: string) => CountRolloutContext({ ...input, text })
  }
})

/** Only's guidance is in what is counted and in what is sent, once in each; no other mode has any. */
const assertGuidance = (checked: Count, request: Recorded, { javaScript }: Agent) => {
  const guidance = javaScriptGuidance(javaScript)
  assert.strictEqual(guidance !== null, javaScript?.mode === "only")
  const prompts = [
    JSON.stringify((JSON.parse(checked.request) as { readonly messages: unknown }).messages),
    JSON.stringify([request.body?.["system"], request.body?.["messages"]])
  ]
  for (const prompt of prompts) {
    assert.strictEqual(times(prompt, "Do all work through run_js."), guidance === null ? 0 : 1)
    if (guidance !== null) assert.strictEqual(times(prompt, JSON.stringify(guidance).slice(1, -1)), 1)
  }
}

/** Also what a run that grew its context keeps for its reply, so one at its limit still has room to answer. */
const REPLY = 2048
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
const ROLL = { expression: "1d20", reason: "Crossing" }
/** A roll, then a failure: a run stopped with work to carry on. Only can roll in a script alone. */
const failAfterRoll = (mode: JavaScriptMode) => (body: Body) => {
  if (JSON.stringify(body.messages).includes('"role":"tool"')) return { fail: true } as const
  const code = `return (await tools.roll_dice(${JSON.stringify(ROLL)})).text`
  return {
    call:
      mode === "only" ? { name: "run_js", args: { code }, id: "roll" } : { name: "roll_dice", args: ROLL, id: "roll" }
  } as const
}

describe("a reply resumed on another model", () => {
  const stopped = (mode: JavaScriptMode, builtinTools: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const { api, control, requests, story } = yield* setup
      control.answer = failAfterRoll(mode)
      const { chat, connection, events, version } = yield* story([
        stage({ id: "reply", builtinTools: [...builtinTools], javaScript: mode })
      ])
      assert.strictEqual(version.status, "failed")
      control.answer = plainAnswer
      const { checkOf, count, versions } = yield* counts
      const at = { chatId: chat.id, slotId: version.slotId }
      const on = (key: string, context: number) => switchTo(api, at, connection.id, key, context)
      const refused = Effect.gen(function* () {
        const [sent, made] = [requests().length, versions()]
        const error = yield* Effect.flip(resumeTurn(api, version))
        assert.include(JSON.stringify(error), "too large for this model's context window")
        assert.lengthOf(requests(), sent)
        assert.strictEqual(versions(), made)
      })
      /** It completes with one more request, which has the definitions that were counted. */
      const completes = <E, R>(resume: (at: At) => Effect.Effect<{ readonly id: VersionId }, E, R>) =>
        Effect.gen(function* () {
          const sent = requests().length
          const { checked, tools, value } = yield* checkOf(
            Effect.flatMap(resume(version), ({ id }) => ended(events, id))
          )
          assert.strictEqual(value.status, "complete", JSON.stringify(value.error))
          assert.lengthOf(requests(), sent + 1)
          const request = requests()[sent]!
          assert.deepStrictEqual(declared(request), { now: tools.map(whole), waiting: [] })
          const { agent, contextBudget } = yield* saved(api, value.id)
          assertGuidance(checked, request, agent)
          return { checked, contextBudget, tools }
        })
      const { agent } = yield* saved(api, version.id)
      // The first try finds what the check counts; `atItsLimit` then goes to its limit.
      yield* on("model-a", 100_000)
      const { checked, tools } = yield* completes((from) => resumeTurn(api, from))
      const rolled = (JSON.parse(checked.transcript) as ReadonlyArray<AgentMessage>).filter(
        (m) => m.role === "toolResult"
      )
      assert.deepStrictEqual(
        rolled.map((m) => m.isError),
        [false],
        "the roll is carried on"
      )
      return { api, agent, checked, completes, count, on, refused, tools }
    })
  type Stopped = Effect.Success<ReturnType<typeof stopped>>
  /** It goes on with exactly the room its request takes, and not with one token less. */
  const atItsLimit = (run: Stopped, tokens: number) =>
    Effect.gen(function* () {
      yield* run.on("model-b", tokens + REPLY - 1)
      yield* run.refused
      yield* run.on("model-c", tokens + REPLY)
      const { checked, contextBudget, tools } = yield* run.completes((from) => resumeTurn(run.api, from))
      assert.strictEqual(yield* run.count(checked, tools), tokens)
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

  it.live("in Mixed takes its direct tools and run_js, also from one of its steps", () =>
    Effect.gen(function* () {
      const run = yield* stopped("mixed", DICE.builtinTools)
      assert.deepStrictEqual(names(run.tools), [...names(run.agent.tools), "run_js"])
      const tokens = yield* run.count(run.checked, run.tools)
      assert.isAbove(tokens, yield* run.count(run.checked, run.tools.slice(0, -1)))
      yield* atItsLimit(run, tokens)
      yield* run.on("model-d", 100_000)
      const step = yield* run.completes((from) =>
        Effect.gen(function* () {
          return (yield* run.api.ResumeFromStep({
            versionId: from.id,
            step: 0,
            expectedRowVersion: yield* rowVersion(run.api, from)
          })).version
        })
      )
      assert.deepStrictEqual(step.tools, run.tools)
    }).pipe(Effect.scoped, Effect.provide(server(tempDir("javascript-budget"))))
  )

  it.live("without JavaScript takes its direct tools, here the ones it was frozen with", () =>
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
const calls = (name: string, args: unknown) =>
  anthropicTurn(
    { type: "tool_use", id: "toolu_load", name, input: {} },
    { type: "input_json_delta", partial_json: JSON.stringify(args) },
    "tool_use"
  )
/** How each mode loads `read_card`: with the loader itself, or in a script, which is all Only can call. */
const LOAD = {
  mixed: { name: "tool_search", args: { query: "select:read_card" } },
  only: { name: "run_js", args: { code: `await tools.tool_search({ query: "select:read_card" })` } }
}
/** Each result of a transcript that loaded something: its tool, and what it loaded. */
const loadsIn = (transcript: string) =>
  (JSON.parse(transcript) as ReadonlyArray<AgentMessage>).flatMap((message) => {
    const loaded = loadedBy(message)
    return message.role === "toolResult" && loaded.length ? [[message.toolName, loaded] as const] : []
  })

/** A workshop reply that loaded `read_card` on a wire that defers tools, then failed. */
const stoppedWorkshop = (mode: "mixed" | "only") =>
  Effect.gen(function* () {
    let turns = 0
    const { name, args } = LOAD[mode]
    const mock = yield* mockProvider((request, res) => {
      if (!(request.body?.["tools"] as ReadonlyArray<unknown> | undefined)?.length)
        return anthropicSse(res, said("Hello."))
      const turn = turns++
      if (turn === 0) return anthropicSse(res, calls(name, args))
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
    const { checkOf, count, countText } = yield* counts
    /** Resumes it on that model: what was counted, the plan it goes on with and its one request. */
    const resumeOn = (on: ConnectionId, key: string, requests: () => ReadonlyArray<Recorded>) =>
      Effect.gen(function* () {
        yield* switchTo(api, { chatId: chat.id, slotId: failed.slotId }, on, key, 150_000)
        const sent = requests().length
        const { checked, tools, value } = yield* checkOf(
          Effect.flatMap(resumeTurn(api, failed), ({ id }) => ended(events, id))
        )
        assert.strictEqual(value.status, "complete", JSON.stringify(value.error))
        assert.lengthOf(requests(), sent + 1)
        const request = requests()[sent]!
        const { agent } = yield* saved(api, value.id)
        assertGuidance(checked, request, agent)
        // The tool waits in the run's own offer, and the transcript that was counted has it loaded.
        assert.isTrue(agent.tools.find((t) => t.name === "read_card")?.deferred)
        assert.deepStrictEqual(loadsIn(checked.transcript), [[name, ["read_card"]]])
        return { agent, checked, request, sent: declared(request), tools, wire: runWire(agent.javaScript)! }
      })
    return { api, connection, count, countText, mock, resumeOn }
  })
const immediate = (tools: ReadonlyArray<FrozenTool>) => tools.filter((t) => !t.deferred)
const deferred = (tools: ReadonlyArray<FrozenTool>) => tools.filter((t) => t.deferred)

describe("a workshop reply resumed on another model", () => {
  it.live("in Mixed is counted with the definitions sent and those loaded so far", () =>
    Effect.gen(function* () {
      const { connection, mock, resumeOn } = yield* stoppedWorkshop("mixed")
      const { request, sent, tools, wire } = yield* resumeOn(connection.id, "claude-haiku-4-5", mock.requests)
      assert.isFalse(wire.dispatch)
      assert.include(names(sent.now), "run_js")
      assert.deepStrictEqual(sent.now, immediate(tools).map(anthropic))
      assert.deepStrictEqual(names(sent.waiting), names(wire.deferred))
      assert.isAbove(sent.waiting.length, 1, "others still wait")
      assert.deepStrictEqual(names(deferred(tools)), ["read_card"])
      assert.deepStrictEqual(
        sent.waiting.filter((t) => t.name === "read_card"),
        deferred(tools).map(anthropic)
      )
      const messages = JSON.stringify(request.body!["messages"])
      assert.strictEqual(times(messages, '"type":"tool_reference"'), 1)
      assert.include(messages, '{"type":"tool_reference","tool_name":"read_card"}')
    }).pipe(Effect.scoped, Effect.provide(server(tempDir("javascript-budget"))))
  )

  it.live("in Mixed is counted as the dispatcher sends it where the new model needs one", () =>
    Effect.gen(function* () {
      const { api, count, countText, resumeOn } = yield* stoppedWorkshop("mixed")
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
      const { checked, request, sent, tools, wire } = yield* resumeOn(other.id, "mock-model", completions)
      assert.isTrue(wire.dispatch)
      assert.includeMembers(names(sent.now), [CALL_TOOL, "run_js"])
      assert.deepStrictEqual(sent, { now: immediate(tools).map(whole), waiting: [] })
      assert.deepStrictEqual(names(deferred(tools)), names(wire.deferred))

      // Only the loaded definition travels, as text at its load point.
      const text = ({ name, description, parameters }: FrozenTool) => JSON.stringify({ name, description, parameters })
      const loaded = tools.find((t) => t.name === "read_card")!
      const waiting = deferred(tools).filter((t) => t !== loaded)
      assert.isAbove(waiting.length, 1, "others still wait")
      const messages = request.body!["messages"] as ReadonlyArray<{ readonly role: string; readonly content: unknown }>
      const [result, ...more] = messages.filter((m) => m.role === "tool").map((m) => String(m.content))
      assert.isEmpty(more)
      assert.strictEqual(result!.split(`${DISPATCH_DEFINITIONS}\n`)[1], text(loaded))

      // So that's all the check charges for: those that wait cost nothing.
      const tokens = yield* count(checked, tools)
      assert.strictEqual(yield* count(checked, [...immediate(tools), loaded]), tokens)
      const unloaded = yield* count(checked, [...immediate(tools), ...waiting])
      assert.isAtLeast(tokens - unloaded, yield* countText(checked, text(loaded)))
    }).pipe(Effect.scoped, Effect.provide(server(tempDir("javascript-budget"))))
  )

  it.live("in Only is counted with run_js and its controls, though a script loaded a tool", () =>
    Effect.gen(function* () {
      const { connection, mock, resumeOn } = yield* stoppedWorkshop("only")
      const { agent, request, sent, tools, wire } = yield* resumeOn(connection.id, "claude-haiku-4-5", mock.requests)
      assert.deepStrictEqual(names(tools), ["run_js", "ask_user"])
      assert.deepStrictEqual(sent, { now: tools.map(anthropic), waiting: [] })
      assert.isEmpty(deferred(tools))
      assert.isEmpty(wire.deferred)
      assert.isAbove(agent.tools.length, tools.length)
      assert.notInclude(JSON.stringify(request.body!["messages"]), "tool_reference")
    }).pipe(Effect.scoped, Effect.provide(server(tempDir("javascript-budget"))))
  )
})
