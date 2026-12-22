// What Mixed adds to the first request a live session sends (spec/JAVASCRIPT.md §3 "Prompt budget",
// §10 JS3): a workflow stage and a Workshop on a real server, each replying to the same message Off,
// Mixed and Off again as swipes of one reply. Only the account's default changes between them, so ids,
// history and tools are the same, and the two Off requests must match byte for byte.
// javascriptWireCost.test.ts measures requests built without a session. Synthetic data, loopback only.
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import type { SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { WORKFLOW_SCHEMA_VERSION } from "@dreamspan/shared/docs/workflow.ts"
import type { ModelOverrides, ProviderSettings } from "@dreamspan/shared/providers.ts"
import { afterAll, assert, describe, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import { CALL_TOOL } from "../src/agent/dispatcher.ts"
import { RUN_JS } from "../src/agent/javascript/catalog.ts"
import { FINISH_STAGE } from "../src/agent/workflowEngine.ts"
import { Reader } from "../src/db/Database.ts"
import { prepareTokenizer } from "../src/importer/tokenizer.ts"
import { type AcceptanceWire, acceptanceWires, chatCompletions } from "./support/acceptanceWires.ts"
import { client, posted, serverLayer } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { config } from "./support/javascriptSession.ts"
import { json, type Recorded } from "./support/mockProvider.ts"
import { type Api, mockProvider } from "./support/subagentFlow.ts"

/** §3: the most input tokens Mixed may add to a complete request. */
const BUDGET = 256
const STAGE = "LIVE_COST_STAGE: settle what the user asks with your tools, then hand off."
const WORKSHOP_TASK = "LIVE_COST_WORKSHOP: make the synthetic card warmer."
const STORY_TOOLS = [
  "search_chat",
  "read_messages",
  "lookup_lore",
  "list_notes",
  "write_note",
  "edit_note",
  "roll_dice"
]
/** All that Mixed says in a prompt: a stage that hands results over is told which id a script's have. */
const CALL_ID_LINE = "In include_call_ids, use the callId of a result you got in run_js."

type Json = Record<string, unknown>
/** How a Workshop's tools that wait to be loaded are sent, as the session decides it by itself. */
type Loading = "declared" | "at load" | "dispatcher" | "every tool"
interface Case {
  readonly wire: AcceptanceWire
  readonly loading: Loading
  readonly providerSettings?: ProviderSettings
  readonly settings?: ModelOverrides["settings"]
}
const native: Readonly<Record<string, Loading>> = {
  Anthropic: "declared",
  Responses: "at load",
  Gemini: "dispatcher"
}
const deepseek: AcceptanceWire = { ...chatCompletions, model: "deepseek-v4-pro", encoding: "deepseek-v4" }
const cases: ReadonlyArray<Case> = [
  { wire: deepseek, loading: "dispatcher" },
  { wire: deepseek, loading: "every tool", providerSettings: { toolLoading: "every" } },
  ...acceptanceWires.flatMap((wire) => (native[wire.label] ? [{ wire, loading: native[wire.label]! }] : [])),
  {
    wire: {
      ...chatCompletions,
      // By default the app speaks Messages to Claude there, the Anthropic row's format.
      label: "OpenRouter Claude (Chat Completions)",
      kind: "openrouter",
      basePath: "",
      model: "anthropic/claude-sonnet-4.5"
    },
    loading: "declared",
    settings: { wireApi: "openai-completions" }
  }
]

/** A definition's own fields, wherever the wire keeps them. */
const fields = (definition: Json) => (definition.function ?? definition) as Json
/** pi-ai declares it to Anthropic last, to anchor the cache; no model can call it. */
const PLACEHOLDER = "__pi_deferred_placeholder__"
const names = (wire: AcceptanceWire, body: Json) =>
  wire.definitions(body).flatMap((d) => (fields(d).name === PLACEHOLDER ? [] : [String(fields(d).name)]))
/** The definitions less `run_js` and the cache marker, which moves to whichever is last. */
const definitions = (wire: AcceptanceWire, body: Json) =>
  wire
    .definitions(body)
    .filter((d) => fields(d).name !== RUN_JS)
    .map(({ cache_control: _marker, ...definition }) => definition)
const aroundTools = ({ tools: _tools, ...rest }: Json) => JSON.stringify(rest)

/** A server whose provider only ends each run: the stage hands off, everyone else says a line. */
const served = ({ wire, providerSettings, settings }: Case) =>
  Effect.gen(function* () {
    let calls = 0
    const mock = yield* mockProvider((request, res) => {
      if (!request.body) return json(res, 200, { data: [] })
      if (names(wire, request.body).includes(FINISH_STAGE))
        return wire.call(res, [{ id: `call_${++calls}`, name: FINISH_STAGE, args: { brief: "The road is dry." } }])
      wire.say(res, "The lamp is lit.")
    })
    const api = yield* client()
    const mode = (javaScript: "off" | "mixed") => api.ChangeGenerationDefaults({ change: { javaScript } })

    const common = { enabled: true, blocking: true, modelSlot: "main", presetSlot: "main", toolSlots: [] } as const
    const workflow = yield* api.CreateWorkflow({
      label: "Live cost",
      doc: {
        schema_version: WORKFLOW_SCHEMA_VERSION,
        slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
        stages: [
          {
            ...common,
            id: "gm",
            name: "Game Master",
            kind: "stage",
            after: [],
            builtinTools: STORY_TOOLS,
            instructions: STAGE,
            handoffs: [{ to: "reply", mode: "required" }]
          },
          {
            ...common,
            id: "reply",
            name: "Writer",
            kind: "reply",
            after: ["gm"],
            builtinTools: [],
            instructions: "",
            handoffs: []
          }
        ]
      }
    })
    const storyEvents: Array<ChatEvent> = []
    const story = yield* generateReply(api, {
      connection: {
        kind: wire.kind,
        baseUrl: `${mock.url}${wire.basePath}`,
        apiKey: "synthetic-key",
        ...(providerSettings ? { providerSettings } : {})
      },
      modelKey: wire.model,
      // A model that sees images has `showImage` too, so its definition is the longest.
      model: { tools: true, vision: true, context: 200_000, ...(settings ? { settings } : {}) },
      content: "Is the road dry?",
      events: storyEvents,
      before: (chat) =>
        Effect.andThen(
          mode("off"),
          api.ChangeCast({
            chatId: chat.id,
            forkId: chat.currentForkId,
            slotId: chat.activeLeafSlotId,
            change: { _tag: "Workflow", ref: workflow.id }
          })
        )
    })

    /** What the provider got while a reply was made. */
    const during = <E, R>(events: ReadonlyArray<ChatEvent>, reply: Effect.Effect<VersionId, E, R>) =>
      Effect.gen(function* () {
        const from = mock.requests().length
        const id = yield* reply
        yield* eventually(() => finished(events, id) !== undefined)
        const version = finished(events, id)!
        assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
        return mock
          .requests()
          .slice(from)
          .filter((r) => r.body !== null)
      })
    const swipe = (slotId: SlotId) =>
      Effect.gen(function* () {
        const me = yield* api.Whoami()
        const { entry } = yield* (yield* Reader).GetSlot({ userId: me.id, slotId })
        return (yield* api.Regenerate({ slotId, expectedRowVersion: entry.rowVersion })).version.id
      })
    /** The reply Off, Mixed and Off again. */
    const swipes = (events: ReadonlyArray<ChatEvent>, slotId: SlotId) =>
      Effect.gen(function* () {
        yield* mode("off")
        const off = yield* during(events, swipe(slotId))
        yield* mode("mixed")
        const mixed = yield* during(events, swipe(slotId))
        yield* mode("off")
        return { off, mixed, again: yield* during(events, swipe(slotId)) }
      })
    return { api, swipes, storyEvents, storySlot: story.version.slotId }
  })

const workshopReply = (api: Api) =>
  Effect.gen(function* () {
    const chat = yield* api.CreateWorkshop({})
    const events: Array<ChatEvent> = []
    yield* api.SubscribeChat({ chatId: chat.id }).pipe(
      Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
      Effect.forkScoped
    )
    yield* eventually(() => events.length > 0)
    const sent = yield* posted(
      api.SendMessage({ chatId: chat.id, parentSlotId: chat.activeLeafSlotId, branch: false, content: WORKSHOP_TASK })
    )
    const { entry } = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: sent.entry.slotId, branch: false }))
    yield* eventually(() => finished(events, entry.version.id) !== undefined)
    return { events, slotId: entry.slotId }
  })

interface Swipes {
  readonly off: ReadonlyArray<Recorded>
  readonly mixed: ReadonlyArray<Recorded>
  readonly again: ReadonlyArray<Recorded>
}
/** The run's first request in each swipe: all that differs is what Mixed is meant to add. */
const paired = (wire: AcceptanceWire, swipes: Swipes, line = "") => {
  const [off, mixed, again] = [swipes.off[0]!, swipes.mixed[0]!, swipes.again[0]!]
  assert.strictEqual(again.raw, off.raw, "two Off requests differ, so the pair has noise in it")
  assert.notInclude(off.raw!, RUN_JS)
  assert.strictEqual(names(wire, mixed.body!).filter((name) => name === RUN_JS).length, 1)
  assert.strictEqual(names(wire, mixed.body!).at(-1), RUN_JS)
  assert.deepStrictEqual(definitions(wire, mixed.body!), definitions(wire, off.body!))
  const around = aroundTools(mixed.body!)
  if (line) assert.lengthOf(around.split(line), 2, "Mixed's line is sent once")
  assert.strictEqual(line ? around.replace(line, "") : around, aroundTools(off.body!))
  const definition = wire.definitions(mixed.body!).find((d) => fields(d).name === RUN_JS)!
  for (const part of ["tools.name(args)", "fn.name(args)", "showImage(handle)", "scratch.set("])
    assert.include(String(fields(definition).description), part, "the definition is the longest one")
  return { off: off.raw!, mixed: mixed.raw! }
}

describe("what Mixed adds to a live session's first request", () => {
  const rows: Array<Record<string, unknown>> = []
  afterAll(() => console.table(rows))

  for (const setup of cases) {
    const { wire, loading } = setup
    it.live(`${wire.label}, ${loading}: at most ${BUDGET} tokens, and nothing for a plain Writer`, () =>
      Effect.gen(function* () {
        const count = yield* Effect.promise(() => prepareTokenizer(wire.encoding))
        const { api, swipes, storyEvents, storySlot } = yield* served(setup)
        const measure = (run: string, { off, mixed }: { readonly off: string; readonly mixed: string }) => {
          const added = count(mixed) - count(off)
          rows.push({ wire: wire.label, loading, run, off: count(off), mixed: count(mixed), added })
          return added
        }

        const story = yield* swipes(storyEvents, storySlot)
        for (const requests of [story.off, story.mixed, story.again]) {
          assert.lengthOf(requests, 2, "one request for the stage, one for the Writer")
          assert.include(requests[0]!.raw!, STAGE)
          assert.includeMembers(names(wire, requests[0]!.body!), [...STORY_TOOLS, FINISH_STAGE])
        }
        const stage = measure("stage", paired(wire, story, `\\n\\n${CALL_ID_LINE}`))
        // The Writer inherits Mixed as well, and is still sent what it was: no tool, no word of scripts.
        const [writer, mixedWriter] = [story.off[1]!, story.mixed[1]!]
        assert.isEmpty(wire.definitions(writer.body!))
        assert.strictEqual(mixedWriter.raw, writer.raw)
        assert.notMatch(mixedWriter.raw!, /run_js|javascript/i)

        const { events, slotId } = yield* workshopReply(api)
        const replies = yield* swipes(events, slotId)
        for (const requests of [replies.off, replies.mixed, replies.again]) {
          assert.lengthOf(requests, 1)
          const { raw, body } = requests[0]!
          assert.include(raw!, WORKSHOP_TASK)
          const offered = names(wire, body!)
          assert.strictEqual(offered.includes(CALL_TOOL), loading === "dispatcher")
          assert.strictEqual(raw!.includes('"defer_loading":true'), loading === "declared")
          assert.strictEqual(offered.includes("edit_card"), loading === "declared" || loading === "every tool")
        }
        const workshop = measure("workshop", paired(wire, replies))

        assert.isAtMost(stage, BUDGET, "the stage")
        assert.isAtMost(workshop, BUDGET, "the Workshop")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config())))
    )
  }
})
