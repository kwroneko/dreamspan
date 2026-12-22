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
import { loadedTools, requestLoading, scriptLoads, wireMessages } from "../src/agent/javascript/wireOffer.ts"
import { liveSuffix } from "../src/agent/messages.ts"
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

it("keeps a script's load beside a summary, through Resume and a result's edit", () => {
  const messages = [
    start,
    ...script(chat, 1, ["edit_card"], failed),
    ...script(chat, 2, [], { text: "UNRELATED RESULT" }),
    ...turn(chat, 3, "edit_card", { card: "A" }),
    summary(1, 5)
  ] as Array<AgentMessage>
  const projected = liveSuffix(messages)
  assert.deepStrictEqual(pairedLoads(projected, deferred), [
    { toolCallId: callId(chat, 1), names: ["edit_card"], loader: RUN_JS }
  ])
  assert.notInclude(JSON.stringify(projected), "UNRELATED RESULT")
  assert.include(JSON.stringify(wireMessages(plan(chat, "mixed").offer, projected)), "Loaded tool definitions")
  // An earlier reply's trace shows the pair and none of the host's metadata.
  const trace = JSON.stringify(workshopHistory(messages, "version"))
  assert.include(trace, "ReferenceError")
  assert.notInclude(trace, "scriptLoads")

  const json = JSON.stringify(messages)
  const resumed = planResume(json, { prefill: false })
  assert.deepStrictEqual([...loadedSet(resumed.transcript, deferred)], ["edit_card"])
  const edited = planStepResume(json, [], 1, { kind: "result", text: "Edited." }, "unused")
  assert.isFalse(edited instanceof StepNotResumable)
  if (!(edited instanceof StepNotResumable))
    assert.deepStrictEqual([...loadedSet(edited.transcript, deferred)], ["edit_card"])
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
})

it("finds a load on Responses by the id's first half, once per call", () => {
  const history = [...opening, ...script(responses, 1, ["edit_card"], failed), ...script(responses, 2, ["edit_card"])]
  assert.deepStrictEqual(
    pairedLoads(forTarget(history, { api: responses.api, key: responses.model } as never), deferred),
    [{ toolCallId: callId(responses, 1), names: ["edit_card"], loader: RUN_JS }]
  )
})
