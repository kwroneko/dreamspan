// Tools loaded inside scripts (spec/JAVASCRIPT.md §§3–7): they stay load points when the script
// fails, in later turns, under reused ids, after a compaction, through the dispatcher and in token
// counts, and nothing but the host's own record makes one. Synthetic transcripts; nothing is sent.
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import {
  CALL_TOOL,
  countedTools,
  deferredLoading,
  DISPATCH_DEFINITIONS,
  dispatcherDefinition,
  wireDefinitions
} from "../src/agent/dispatcher.ts"
import { RUN_JS } from "../src/agent/javascript/catalog.ts"
import { countedOffer } from "../src/agent/javascript/liveRun.ts"
import { loadedTools, requestLoading, scriptLoads, wireMessages } from "../src/agent/javascript/wireOffer.ts"
import { liveSuffix, runProjection } from "../src/agent/messages.ts"
import { planResume, planStepResume, StepNotResumable } from "../src/agent/resume.ts"
import { rolloutBudget } from "../src/agent/rolloutBudget.ts"
import {
  LOAD_SKILL,
  loadedBy,
  loadedSet,
  loadPoints,
  pairedLoads,
  scriptLoadDetails,
  TOOL_SEARCH
} from "../src/agent/toolLoading.ts"
import type { FrozenTool } from "../src/agent/tools.ts"
import { forTarget } from "../src/agent/wire.ts"
import { workshopCompactor } from "../src/agent/workshopCompactor.ts"
import { workshopHistory } from "../src/agent/workshopHistory.ts"
import type { Reader } from "../src/db/Database.ts"
import { legacyRequestToolCapture } from "../src/db/inspectorReads.ts"
import type { Providers, StreamRequest } from "../src/providers/Providers.ts"
import { captureRequestTools } from "../src/providers/requestTools.ts"
import {
  anthropic,
  callId,
  chat,
  deferredTools,
  directRun,
  finish,
  names,
  opening,
  plan,
  request,
  responses,
  tool,
  turn,
  user,
  type Wire,
  wires,
  work
} from "./support/javascriptWire.ts"

type CompactRequest = Parameters<Providers["Service"]["compact"]>[0]

const deferred = new Set(names(deferredTools))
const loadCall = (loads: ReadonlyArray<string>, status = "completed", name = LOAD_SKILL) => ({
  tool: name,
  status,
  loads
})
/** A script's turn as its host records it, stored and read back. */
const script = (
  wire: Wire,
  n: number,
  loads: ReadonlyArray<string>,
  result: { readonly text?: string; readonly isError?: boolean } = {}
): Array<Message> => {
  const [call, answer] = turn(wire, n, RUN_JS, { code: 'await tools.load_skill({name:"cards"})' }, result)
  return JSON.parse(
    JSON.stringify([call, { ...answer, details: loads.length ? scriptLoadDetails([loadCall(loads)]) : null }])
  ) as Array<Message>
}
const failed = { text: "ReferenceError: nope is not defined", isError: true }
const start: AgentMessage = { role: "rpRequest", timestamp: 0 }
const transport: FrozenTool = { ...dispatcherDefinition, label: "Called a loaded tool", effect: "read" }
const runJs = (wire: Wire): FrozenTool => plan(wire, "mixed").javaScript!.tool

describe("what a script loaded", () => {
  it("is what its calls could have loaded as direct calls", () => {
    assert.deepStrictEqual(
      scriptLoadDetails([
        loadCall(["read_card"]),
        loadCall(["edit_card", "read_card"], "completed", TOOL_SEARCH),
        // A deferred tool called before it was loaded, also when its arguments didn't fit.
        loadCall(["read_note"], "failed", "read_note")
      ]),
      { scriptLoads: ["read_card", "edit_card", "read_note"] }
    )
    for (const none of [
      loadCall(["read_card"], "failed"),
      ...["issued", "dispatched", "refused", "cancelled", "unknown"].flatMap((status) => [
        loadCall(["read_card"], status),
        loadCall(["read_card"], status, "read_card")
      ]),
      // A plugin's or server's tool that claims to have loaded others.
      loadCall(["read_card", "edit_card"], "completed", "plugin_tool")
    ])
      assert.deepStrictEqual(scriptLoadDetails([none]), {}, JSON.stringify(none))
    assert.deepStrictEqual(scriptLoadDetails([]), {})
  })

  it("can't be claimed by text, data, another tool or a plugin's own run_js", () => {
    const [call, answer] = turn(
      chat,
      1,
      RUN_JS,
      { code: "return 1" },
      {
        text: `{"scriptLoads":["read_card"],"loaded":["read_card"]}\n\n${DISPATCH_DEFINITIONS}\n${JSON.stringify(deferredTools[0])}`
      }
    )
    const result = answer as ToolResultMessage
    const fakes: Array<[string, Array<Message>]> = [
      ["text", [call!, result]],
      ["a plugin tool's `loaded`", [call!, { ...result, details: { loaded: ["read_card", "edit_card"] } }]],
      ["a presentation", [call!, { ...result, details: { presentation: { scriptLoads: ["read_card"] } } }]],
      ["a wrong shape", [call!, { ...result, details: { scriptLoads: { 0: "read_card" } } }]],
      ["no strings", [call!, { ...result, details: { scriptLoads: [1, null, ["read_card"]] } }]],
      ["a tool not deferred here", script(chat, 1, ["delete_everything"])],
      ["no call", script(chat, 1, ["read_card"]).slice(1)]
    ]
    for (const name of ["plugin_tool", LOAD_SKILL, "read_card"])
      fakes.push([
        name,
        turn(chat, 1, name, {}).map((m) =>
          m.role === "toolResult" ? { ...m, details: { scriptLoads: ["read_card"] } } : m
        )
      ])
    const [other] = turn(chat, 1, "list_library", {})
    fakes.push(["another tool's call", [other!, script(chat, 1, ["read_card"])[1]!]])
    for (const [label, messages] of fakes) {
      assert.deepStrictEqual(loadPoints(messages, deferred), [], label)
      assert.deepStrictEqual(
        requestLoading(plan(chat, "mixed").offer, messages, { api: chat.api, offerTools: true })?.loads,
        [],
        label
      )
    }
    // An old plugin tool of that name still loads itself, as any deferred tool does.
    const legacy = turn(chat, 1, RUN_JS, {}, { loaded: [RUN_JS, "read_card"] })
    assert.deepStrictEqual(loadedBy(legacy[1]!), [RUN_JS])
  })
})

describe.each(wires)("$label", (wire) => {
  it("sends a failed script's load with its result, as the explicit record does", async () => {
    const planned = plan(wire, "mixed")
    const history = [
      ...opening,
      ...script(wire, 1, ["edit_card"], failed),
      ...turn(wire, 2, "edit_card", { card: "A" })
    ]
    const bare = history.map((m) => (m.role === "toolResult" ? { ...m, details: null } : m))
    const record = scriptLoads([{ messages: bare, loads: new Map([[callId(wire, 1), ["edit_card"]]]) }])
    const body = await request(wire, planned, history)
    assert.deepStrictEqual(body, await request(wire, planned, bare, { scripts: record }))
    assert.notDeepEqual(body, await request(wire, planned, bare))
    assert.include(JSON.stringify(body), "ReferenceError: nope is not defined")
    assert.deepStrictEqual([...loadedTools(history, deferred)], ["edit_card"])
    const loading = requestLoading(planned.offer, history, { api: wire.api, offerTools: true })
    // Gemini's contents carry no result ids to find a dispatched load by.
    if (wire.api !== "google-generative-ai") {
      const { definitions } = captureRequestTools(body, "test", loading, (text) => text).declarations
      const shown = Object.values(definitions).map((d) => JSON.parse(d) as { name: string; loadedBy?: string })
      assert.strictEqual(shown.find((d) => d.name === "edit_card")?.loadedBy, RUN_JS)
      assert.isUndefined(shown.find((d) => d.name === "read_card"))
    }
    // Only sends no load, whatever the scripts loaded, and still knows them.
    const only = plan(wire, "only")
    assert.isUndefined(requestLoading(only.offer, history, { api: wire.api, offerTools: true }))
    assert.deepStrictEqual(wireMessages(only.offer, history), history)
  })
})

it("goes by an explicit record where there is one, and by the result elsewhere", () => {
  const history = [...opening, ...script(anthropic, 1, ["read_card"]), ...script(anthropic, 2, ["edit_card"])]
  const { offer } = plan(anthropic, "mixed")
  const loads = (record: ReadonlyArray<string>) =>
    requestLoading(offer, history, {
      api: anthropic.api,
      offerTools: true,
      scripts: [{ toolCallId: callId(anthropic, 1), occurrence: 0, names: record }]
    })?.loads.map((l) => l.names)
  assert.deepStrictEqual(loads([]), [["edit_card"]])
  assert.deepStrictEqual(loads(["edit_card"]), [["edit_card"]])
})

it("places and labels each load by its own call when a later turn reuses the id", () => {
  // A persistent stage carries its earlier turn; this one's provider counts from call 1 again.
  const history = [
    ...opening,
    ...turn(chat, 1, LOAD_SKILL, { name: "cards" }, { loaded: ["read_card"] }),
    user("The next turn."),
    ...script(chat, 1, ["edit_card"], failed),
    ...turn(chat, 1, "list_library", {})
  ]
  const id = callId(chat, 1)
  const loads = [
    { toolCallId: id, names: ["read_card"], callsAfter: 2, loader: LOAD_SKILL },
    { toolCallId: id, names: ["edit_card"], callsAfter: 1, loader: RUN_JS }
  ]
  assert.deepStrictEqual(pairedLoads(history, deferred), loads)
  const { offer } = plan(chat, "mixed")
  assert.deepStrictEqual(deferredLoading(offer, chat.api, history), {
    api: "dispatcher",
    deferred: offer.deferred,
    loads
  })
  const results = wireMessages(offer, history).filter((m) => m.role === "toolResult")
  assert.deepStrictEqual(
    results.map((m) =>
      ["read_card", "edit_card"].filter((n) => JSON.stringify(m.content).includes(`"name\\":\\"${n}`))
    ),
    [["read_card"], ["edit_card"], []]
  )
  // The estimate for runs from before requests were captured names the same loaders.
  const legacy = legacyRequestToolCapture(
    "request",
    work,
    [start, ...history, turn(chat, 9, "list_library", {})[0]!] as Array<AgentMessage>,
    undefined,
    null
  )!
  const loader = (name: string) => (JSON.parse(legacy.definitions[name]!) as { loadedBy?: string }).loadedBy
  assert.deepStrictEqual(
    [loader("read_card"), loader("edit_card"), loader("list_library")],
    [LOAD_SKILL, RUN_JS, undefined]
  )
})

const summary = (from: number, through: number): AgentMessage => ({
  role: "rpCompaction",
  id: "notes",
  from,
  through,
  content: "Loaded editing in a script that then failed.",
  timestamp: 0
})

/** A stub's two messages: the call's id and name, and nothing else of the script's. */
const stubOf = (messages: ReadonlyArray<Message>, id: string) => {
  const at = messages.findIndex(
    (m) => m.role === "assistant" && m.content.some((p) => p.type === "toolCall" && p.id === id)
  )
  const [call, result] = messages.slice(at, at + 2)
  if (at < 0 || call?.role !== "assistant" || result?.role !== "toolResult") return undefined
  return { call, result }
}

it("keeps a script's load beside a summary, through Resume and a result's edit", () => {
  const messages = [
    start,
    ...script(chat, 1, ["edit_card"], failed),
    ...script(chat, 2, [], { text: "UNRELATED RESULT" }),
    ...turn(chat, 3, "edit_card", { card: "A" }),
    summary(1, 5)
  ] as Array<AgentMessage>
  const stored = JSON.stringify(messages)
  const projected = liveSuffix(messages)
  assert.deepStrictEqual(pairedLoads(projected, deferred), [
    { toolCallId: callId(chat, 1), names: ["edit_card"], loader: RUN_JS }
  ])
  // The host's own words stand for the script; its source, error and thinking are gone.
  const { call, result } = stubOf(projected, callId(chat, 1))!
  assert.deepStrictEqual(call.content, [
    {
      type: "toolCall",
      id: callId(chat, 1),
      name: RUN_JS,
      arguments: { code: "// This script is in the summary above." }
    }
  ])
  assert.deepInclude(result, {
    toolCallId: callId(chat, 1),
    toolName: RUN_JS,
    details: { scriptLoads: ["edit_card"] },
    isError: false
  })
  for (const gone of ["UNRELATED RESULT", "ReferenceError", "tools.load_skill", "Private thought 1"])
    assert.notInclude(JSON.stringify(projected), gone)
  assert.strictEqual(JSON.stringify(messages), stored)
  assert.include(JSON.stringify(wireMessages(plan(chat, "mixed").offer, projected)), "Loaded tool definitions")
  // JavaScript only sends no load points, and an earlier reply's trace has none.
  const only = liveSuffix(messages, { deferred: new Set() })
  assert.isUndefined(stubOf(only, callId(chat, 1)))
  assert.lengthOf(only, projected.length - 2)
  const trace = workshopHistory(messages, "version")
  assert.include(JSON.stringify(trace), "Loaded editing in a script")
  for (const gone of [RUN_JS, "ReferenceError", "scriptLoads"]) assert.notInclude(JSON.stringify(trace), gone)

  const json = JSON.stringify(messages)
  const resumed = planResume(json, { prefill: false })
  assert.deepStrictEqual([...loadedSet(resumed.transcript, deferred)], ["edit_card"])
  const edited = planStepResume(json, [], 1, { kind: "result", text: "Edited." }, "unused")
  assert.isFalse(edited instanceof StepNotResumable)
  if (!(edited instanceof StepNotResumable))
    assert.deepStrictEqual([...loadedSet(edited.transcript, deferred)], ["edit_card"])
})

it("keeps one stub for each load a request needs, and direct loads whole", () => {
  const history = [
    ...script(chat, 1, ["edit_card", "delete_everything"]),
    ...script(chat, 2, ["edit_card"]),
    ...turn(chat, 3, LOAD_SKILL, { name: "cards" }, { text: "DIRECT LOAD", loaded: ["read_card"] }),
    ...script(chat, 4, ["read_card", "edit_card"]),
    ...turn(chat, 5, RUN_JS, { code: "OLD PLUGIN CALL" }, { loaded: [RUN_JS] })
  ]
  const messages = [start, ...history, summary(1, 5), summary(5, 11)] as Array<AgentMessage>
  const kept = (options?: { readonly deferred: ReadonlySet<string> }) =>
    liveSuffix(messages, options).flatMap((m) => (m.role === "toolResult" ? [[m.toolCallId, m.details]] : []))
  const direct = [
    [callId(chat, 3), { loaded: ["read_card"] }],
    [callId(chat, 5), { loaded: [RUN_JS] }]
  ]
  assert.deepStrictEqual(kept({ deferred }), [[callId(chat, 1), { scriptLoads: ["edit_card"] }], ...direct])
  assert.deepStrictEqual(kept()[0], [callId(chat, 1), { scriptLoads: ["edit_card", "delete_everything"] }])
  assert.deepStrictEqual(kept({ deferred: new Set() }), direct)
  assert.include(JSON.stringify(liveSuffix(messages, { deferred })), "DIRECT LOAD")
  assert.include(JSON.stringify(liveSuffix(messages, { deferred })), "OLD PLUGIN CALL")
  // What the run has loaded is read from the transcript itself, the same in every mode.
  assert.deepStrictEqual([...loadedSet(messages, deferred)], ["edit_card", "read_card"])
})

it.each(wires)("sends a stub as a load point on $label", async (wire) => {
  const messages = [start, ...script(wire, 1, ["edit_card"], failed), ...turn(wire, 2, "edit_card", { card: "A" })]
  const planned = plan(wire, "mixed")
  const send = (history: ReadonlyArray<unknown>, options = { deferred }) =>
    request(wire, planned, liveSuffix(history as Array<AgentMessage>, options)).then((body) => JSON.stringify(body))
  const summarized = [...messages, summary(1, 3)]
  const body = await send(summarized)
  assert.include(body, "This script is in the summary above.")
  assert.notInclude(body, "ReferenceError")
  assert.notInclude(body, "tools.load_skill")
  // The definition still travels at its load, in this wire's own form.
  const mark = wire.api === "anthropic-messages" ? "tool_reference" : "Definition of edit_card."
  assert.strictEqual(body.split(mark).length, (await send(messages)).split(mark).length)
  assert.isAbove(body.split(mark).length, (await send(summarized, { deferred: new Set() })).split(mark).length)
})

describe("token counts", () => {
  const target = (wire: Wire) =>
    ({ api: wire.api, key: wire.model, provider: wire.provider, kind: wire.provider, settings: {} }) as never
  const prefix = { messages: [], breakpoints: [], samplers: {}, prefill: null } as never
  const budget = (wire: Wire, history: ReadonlyArray<Message>, definitions: ReadonlyArray<FrozenTool>) =>
    rolloutBudget(target(wire), prefix, [start, ...history] as Array<AgentMessage>, definitions)

  it("count a script's definitions once, at its result, through the dispatcher", () => {
    const history = [
      ...opening,
      ...script(chat, 1, ["edit_card"], failed),
      ...turn(chat, 2, "edit_card", { card: "A" })
    ]
    const wire = plan(chat, "mixed").offer
    const definitions = countedTools([...work, finish, runJs(chat)], deferred, history, transport)
    const counted = budget(chat, history, definitions)
    assert.sameMembers(names(counted.declared), names(wire.tools))
    assert.include(names(counted.declared), RUN_JS)
    assert.deepStrictEqual(
      counted.messagesText,
      budget(chat, wireMessages(wire, history), counted.declared).messagesText,
      "the same messages as the request's"
    )
    assert.lengthOf(counted.messagesText.split("Definition of edit_card."), 2)
    assert.notInclude(counted.messagesText, "Definition of read_card.")
    assert.include(counted.messagesText, CALL_TOOL)
  })

  it("count a loaded definition as declared where the provider defers", () => {
    const history = [...opening, ...script(anthropic, 1, ["edit_card"], failed)]
    const count = (messages: ReadonlyArray<Message>) =>
      budget(anthropic, messages, countedTools([...work, runJs(anthropic)], deferred, messages, null))
    const loaded = names(count(history).declared)
    const before = names(count(opening).declared)
    assert.deepStrictEqual(
      loaded.filter((n) => !before.includes(n)),
      ["edit_card"]
    )
    assert.notInclude(count(history).messagesText, "Definition of")
  })

  it("count a summarized script as each mode's request sends it", () => {
    const history = [
      start,
      ...script(chat, 1, ["edit_card"], { text: "x".repeat(50_000) }),
      ...turn(chat, 2, "list_library", {}),
      summary(1, 3)
    ] as Array<AgentMessage>
    for (const mode of ["mixed", "only"] as const) {
      const { offer } = plan(chat, mode)
      const definitions =
        mode === "only"
          ? offer.tools.map((t) => tool(t.name, t))
          : countedTools([...work, finish, runJs(chat)], deferred, history, transport)
      const counted = rolloutBudget(target(chat), prefix, history, definitions)
      const sent = wireMessages(offer, liveSuffix(history, { deferred: new Set(names(offer.deferred)) }))
      assert.strictEqual(counted.messagesText, budget(chat, sent, counted.declared).messagesText, mode)
      assert.isBelow(counted.messagesText.length, 2000)
      assert.strictEqual(counted.messagesText.includes(callId(chat, 1)), mode === "mixed")
    }
  })

  it("count no tool as deferred where the wire doesn't defer", () => {
    const counted = countedTools(work, new Set(), opening, null)
    assert.deepStrictEqual(names(counted), names(work))
    assert.isEmpty(wireDefinitions(counted).deferred)
  })

  it("count JavaScript only without definitions or a dispatcher, earlier direct calls included", () => {
    const { offer } = plan(chat, "only")
    const history = [...directRun(chat), ...script(chat, 3, ["edit_card"], failed)]
    const counted = budget(
      chat,
      history,
      offer.tools.map((t) => tool(t.name, t))
    )
    assert.deepStrictEqual(names(counted.declared), names(offer.tools))
    assert.notInclude(counted.messagesText, "Definition of")
    assert.notInclude(counted.messagesText, CALL_TOOL)
    assert.include(counted.messagesText, "read_card")
  })
})

describe("summarizing a run", () => {
  const model = {
    connectionId: "connection",
    modelId: "model",
    api: "anthropic-messages",
    kind: "anthropic",
    provider: "anthropic",
    key: "claude-opus-5-5",
    context: 12_000,
    maxOutput: 1024,
    samplers: {},
    cacheBreakpoints: "auto"
  }
  const live: Wire = { ...anthropic, model: model.key }
  const history = [
    start,
    ...script(live, 1, ["edit_card"], failed),
    ...turn(live, 2, "edit_card", { card: "A" }, { text: "Edited. ".repeat(2500) }),
    ...turn(live, 3, "list_library", {}),
    ...turn(live, 4, "list_library", {})
  ] as Array<AgentMessage>
  const compact = (tools: ReadonlyArray<FrozenTool>, native: boolean) =>
    Effect.gen(function* () {
      const sent: Array<StreamRequest> = []
      const compacted: Array<CompactRequest> = []
      const count = (value: unknown) => Math.ceil(JSON.stringify(value).length / 4)
      const reader = {
        CountRolloutContext: (input: { text?: string; transcript: string }) =>
          Effect.succeed(
            input.text === undefined
              ? 100 + count(liveSuffix(JSON.parse(input.transcript) as Array<AgentMessage>))
              : count(input.text)
          ),
        WorkshopSummaryContext: () =>
          Effect.succeed(
            JSON.stringify({
              enabled: true,
              withPreset: "current",
              providerCompaction: native ? "auto" : "off",
              thinkingMode: "all",
              recentMax: 2000,
              recentTarget: 1000,
              target: 128,
              changes: "[]",
              tail: null,
              model
            })
          )
      } as unknown as Reader["Service"]
      const providers = {
        compact: (input: CompactRequest) => {
          compacted.push(input)
          return Effect.fail(new Error("Synthetic endpoint unavailable"))
        },
        stream: (input: StreamRequest) => {
          sent.push(input)
          return Stream.succeed({ type: "text", delta: "Loaded editing; edited the card." })
        }
      } as unknown as Providers["Service"]
      const messages = yield* workshopCompactor.compact({
        reader,
        providers,
        request: { userId: "synthetic", chatId: "workshop" } as never,
        rolloutId: "run",
        model: model as never,
        prefix: { messages: [], breakpoints: [], samplers: {}, prefill: null } as never,
        messages: history,
        tools,
        leafSlotId: null,
        reserve: 1024
      })
      return { sent, compacted, messages }
    })

  it.effect("sends the dispatcher's declarations and calls, and keeps the script's load point", () =>
    Effect.gen(function* () {
      const tools = countedTools([...work, runJs(live)], deferred, history, transport)
      const { sent, compacted, messages } = yield* compact(tools, true)
      assert.isNotEmpty(sent)
      assert.isNotEmpty(compacted)
      for (const [context, loading] of [
        [compacted[0]!.context!, compacted[0]!.toolLoading],
        [sent[0]!.context, sent[0]!.options?.toolLoading]
      ] as const) {
        assert.deepStrictEqual(names(context.tools ?? []), names(wireDefinitions(tools).declared))
        assert.notInclude(names(context.tools ?? []), "edit_card")
        const text = JSON.stringify(context.messages)
        assert.lengthOf(text.split("Definition of edit_card."), 2)
        assert.include(text, `"name":"${CALL_TOOL}","arguments":{"name":"edit_card"`)
        assert.deepStrictEqual(
          [loading?.api, loading?.loads.map((l) => [l.names, l.loader])],
          ["dispatcher", [[["edit_card"], RUN_JS]]]
        )
      }
      assert.deepStrictEqual([...loadedSet(liveSuffix(messages), deferred)], ["edit_card"])
    })
  )

  it.effect("labels a script's load for a provider that defers", () =>
    Effect.gen(function* () {
      const { compacted } = yield* compact(countedTools([...work, runJs(live)], deferred, history, null), true)
      assert.strictEqual(compacted[0]!.toolLoading?.api, live.api)
      assert.deepStrictEqual(compacted[0]!.toolLoading?.loads, [
        { toolCallId: callId(live, 1), names: ["edit_card"], loader: RUN_JS }
      ])
      assert.include(names(compacted[0]!.context!.tools ?? []), "edit_card")
      assert.notInclude(JSON.stringify(compacted[0]!.context!.messages), CALL_TOOL)
    })
  )

  // What the session itself counts and hands over (`countedOffer`), on the offer it sends.
  it.effect("sends a live run's own definitions: a loaded one still marked, and none in JavaScript only", () =>
    Effect.gen(function* () {
      for (const mode of ["mixed", "only"] as const) {
        const { offer } = plan(live, mode)
        const waits = new Set(names(offer.deferred))
        const tools = countedOffer(offer, history)
        const marked = names(tools.filter((t) => t.deferred))
        assert.deepStrictEqual(marked, mode === "mixed" ? ["edit_card"] : [], mode)
        assert.isEmpty(countedOffer(offer, [start]).filter((t) => t.deferred))
        const count = (list: ReadonlyArray<FrozenTool>) =>
          rolloutBudget(
            { ...model, settings: {} } as never,
            { messages: [], breakpoints: [], samplers: {}, prefill: null } as never,
            history,
            list
          )
        if (mode === "mixed")
          // The same count as today's direct tools with run_js beside them.
          assert.deepStrictEqual(
            [...names(count(tools).declared)].sort(),
            [...names(count(countedTools([...work, finish, runJs(live)], deferred, history, null)).declared)].sort()
          )
        else assert.deepStrictEqual(names(count(tools).declared), names(offer.tools))

        const { sent, compacted, messages } = yield* compact(tools, true)
        for (const { tools: declared } of [compacted[0]!.context!, sent[0]!.context]) {
          assert.deepStrictEqual(names(declared ?? []), names(tools), mode)
          assert.strictEqual(names(declared ?? []).includes("edit_card"), mode === "mixed")
        }
        assert.deepStrictEqual(
          compacted[0]!.toolLoading?.loads ?? [],
          mode === "mixed" ? [{ toolCallId: callId(live, 1), names: ["edit_card"], loader: RUN_JS }] : []
        )
        // The next request loads it again from a stub, or in Only has nothing to load.
        const next = runProjection(undefined, waits).convert(messages, "")
        assert.deepStrictEqual([...loadedSet(next, waits)], marked, mode)
        assert.strictEqual(JSON.stringify(next).includes("scriptLoads"), mode === "mixed", mode)
      }
    })
  )
})

// The real compactor over the real projection, with characters / 4 for a tokenizer.
describe.each([anthropic, chat])("summarizing scripts that loaded a tool on $label", (wire) => {
  const model = (context: number) => ({
    connectionId: "connection",
    modelId: "model",
    api: wire.api,
    kind: wire.provider,
    provider: wire.provider,
    key: wire.model,
    context,
    maxOutput: 1024,
    samplers: {},
    cacheBreakpoints: "auto"
  })
  const prefix = {
    messages: [],
    breakpoints: [],
    samplers: {},
    prefill: null,
    names: { group: [], user: null, char: null }
  } as never
  const big = (n: number, chars: number, loads: ReadonlyArray<string>, isError = false) => {
    const [call, answer] = turn(
      wire,
      n,
      RUN_JS,
      { code: `// ${"x".repeat(chars)}` },
      { text: "SCRIPT RESULT", isError }
    )
    return [
      call!,
      { ...answer!, details: loads.length ? scriptLoadDetails([loadCall(loads)]) : null }
    ] as Array<AgentMessage>
  }
  const small = (n: number, text = "Result.") => turn(wire, n, "list_library", {}, { text }) as Array<AgentMessage>
  const offerFor = (mode: "mixed" | "only", history: ReadonlyArray<AgentMessage>): ReadonlyArray<FrozenTool> => {
    const js = plan(wire, mode).javaScript!.tool
    return mode === "only"
      ? [js, finish]
      : countedTools([...work, js], deferred, history, wire.loading === "dispatcher" ? transport : null)
  }
  const measure = (context: number, history: ReadonlyArray<AgentMessage>, tools: ReadonlyArray<FrozenTool>) => {
    const counted = rolloutBudget(model(context) as never, prefix, history, tools)
    return Math.ceil(
      (counted.messagesText.length + counted.systemPrompt.length + JSON.stringify(counted.declared).length) / 4
    )
  }
  const compact = (
    mode: "mixed" | "only",
    history: ReadonlyArray<AgentMessage>,
    limits: { readonly context: number; readonly recentMax: number; readonly recentTarget: number }
  ) =>
    Effect.gen(function* () {
      const sent: Array<StreamRequest> = []
      const tools = offerFor(mode, history)
      const reader = {
        CountRolloutContext: (input: { text?: string; transcript: string }) =>
          Effect.sync(() =>
            input.text === undefined
              ? measure(limits.context, JSON.parse(input.transcript) as Array<AgentMessage>, tools)
              : Math.ceil(input.text.length / 4)
          ),
        WorkshopSummaryContext: () =>
          Effect.succeed(
            JSON.stringify({
              enabled: true,
              withPreset: "current",
              providerCompaction: "off",
              thinkingMode: "all",
              recentMax: limits.recentMax,
              recentTarget: limits.recentTarget,
              target: 128,
              changes: "[]",
              tail: null,
              model: model(limits.context)
            })
          )
      } as unknown as Reader["Service"]
      const providers = {
        stream: (input: StreamRequest) => {
          sent.push(input)
          return Stream.succeed({ type: "text", delta: "Did the work." })
        }
      } as unknown as Providers["Service"]
      const messages = yield* workshopCompactor.compact({
        reader,
        providers,
        request: { userId: "synthetic", chatId: "workshop" } as never,
        rolloutId: "run",
        model: model(limits.context) as never,
        prefix,
        messages: history,
        tools,
        leafSlotId: null,
        reserve: 1024
      })
      return { sent, messages, tokens: measure(limits.context, messages, offerFor(mode, messages)) }
    })
  /** The run's next request, as the session projects it. */
  const next = (mode: "mixed" | "only", messages: ReadonlyArray<AgentMessage>) => {
    const { offer } = plan(wire, mode)
    const projected = liveSuffix(messages, { deferred: new Set(names(offer.deferred)) })
    const loads = requestLoading(offer, projected, { api: wire.api, offerTools: true })?.loads
    return { projected, text: JSON.stringify(wireMessages(offer, projected)), loads }
  }

  for (const mode of ["mixed", "only"] as const) {
    it.effect(`fits a small window after one script fills it (${mode})`, () =>
      Effect.gen(function* () {
        const limits = { context: 12_000, recentMax: 9000, recentTarget: 2000 }
        for (const isError of [false, true]) {
          const history = [start, ...big(1, 48_000, ["edit_card"], isError), ...small(2), ...small(3)]
          const stored = JSON.stringify(history)
          const plain = yield* compact(mode, [start, ...big(1, 48_000, []), ...small(2), ...small(3)], limits)
          const { sent, messages, tokens } = yield* compact(mode, history, limits)
          assert.isNotEmpty(sent)
          assert.lengthOf(sent, plain.sent.length, "as many requests as for a script that loaded nothing")
          assert.isBelow(tokens, limits.recentTarget)
          assert.strictEqual(JSON.stringify(messages.slice(0, history.length)), stored, "the transcript is whole")
          const { text, loads, projected } = next(mode, messages)
          assert.notInclude(text, "xxxx")
          assert.notInclude(text, "SCRIPT RESULT")
          assert.deepStrictEqual(
            loads,
            mode === "mixed" ? [{ toolCallId: callId(wire, 1), names: ["edit_card"], loader: RUN_JS }] : undefined
          )
          assert.strictEqual(stubOf(projected, callId(wire, 1)) !== undefined, mode === "mixed")
          // Resume reads the load from the transcript, and projects the same request.
          const resumed = planResume(JSON.stringify(messages), { prefill: false }).transcript
          assert.deepStrictEqual([...loadedSet(resumed, deferred)], ["edit_card"])
          assert.strictEqual(next(mode, resumed).text, text)
        }
      })
    )

    it.effect(`summarizes a large script once, not at each later turn (${mode})`, () =>
      Effect.gen(function* () {
        const limits = { context: 200_000, recentMax: 20_000, recentTarget: 12_000 }
        const run = Effect.fnUntraced(function* (loads: ReadonlyArray<string>) {
          let history: ReadonlyArray<AgentMessage> = [start, ...big(1, 100_000, loads)]
          const requests: Array<number> = []
          for (let n = 2; n < 14; n++) {
            history = [...history, ...small(n, "Result. ".repeat(400))]
            const { sent, messages, tokens } = yield* compact(mode, history, limits)
            history = messages
            requests.push(sent.length)
            assert.isBelow(tokens, limits.recentMax)
          }
          return { history, requests }
        })
        const { history, requests } = yield* run(["edit_card"])
        assert.deepStrictEqual(requests, (yield* run([])).requests)
        assert.strictEqual(
          requests.reduce((a, b) => a + b, 0),
          1
        )
        // A later turn loads another tool; the first load keeps its place before it.
        const later = [...history, ...script(wire, 20, ["edit_card", "read_card"], failed)] as Array<AgentMessage>
        const { loads, text } = next(mode, later)
        assert.deepStrictEqual(
          loads?.map((l) => [l.toolCallId, l.names]),
          mode === "mixed"
            ? [
                [callId(wire, 1), ["edit_card"]],
                [callId(wire, 20), ["read_card"]]
              ]
            : undefined
        )
        assert.include(text, "ReferenceError")
        assert.deepStrictEqual([...loadedSet(later, deferred)], ["edit_card", "read_card"])
        assert.notInclude(JSON.stringify(workshopHistory(history, "version")), RUN_JS)
      })
    )
  }
})

it("finds a load on Responses by the id's first half, once per call", () => {
  const history = [...opening, ...script(responses, 1, ["edit_card"], failed), ...script(responses, 2, ["edit_card"])]
  assert.deepStrictEqual(
    pairedLoads(forTarget(history, { api: responses.api, key: responses.model } as never), deferred),
    [{ toolCallId: callId(responses, 1), names: ["edit_card"], loader: RUN_JS }]
  )
})
