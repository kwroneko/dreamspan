// The next request's preview against the turn it previews (spec/JAVASCRIPT.md §3, §4, §10): the
// mode and its source, what scripts can call and the definitions of the first request, for a
// reply, a workflow's stages and a Workshop; what stops a run; and that nothing is saved or sent.
// No script runs here. Synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { type DraftRequest, NextRequestUnavailable, type NextRunOffer } from "@dreamspan/shared/inspectorApi.ts"
import type { StateEventData } from "@dreamspan/shared/state.ts"
import { Effect, Stream } from "effect"
import { type RunJavaScript, runWire } from "../src/agent/javaScript.ts"
import { recordedJavaScript } from "../src/agent/javascript/recordedOffer.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { client, posted } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import {
  account,
  type Api,
  captureRuns,
  chooseMode,
  DICE,
  ended,
  failDefaults,
  followsAccount,
  plainAnswer,
  provider,
  rowVersion,
  savedChildren,
  savedSnapshot,
  savedStages,
  server,
  setup,
  sidecarEnded,
  stage,
  TURNED_OFF
} from "./support/javaScriptPlanner.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import type { Recorded } from "./support/mockProvider.ts"
import { mockProvider, scripted, task } from "./support/subagentFlow.ts"
import { tempDir } from "./support/tempDir.ts"

type Definition = { readonly name: string; readonly description: string; readonly parameters?: unknown }
const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown
const bare = ({ name, description, parameters }: Definition) => ({ name, description, parameters })
const sentTools = (request: Recorded | undefined) =>
  ((request?.body?.["tools"] ?? []) as ReadonlyArray<{ readonly function: Definition }>).map((t) => bare(t.function))
const definitionsOf = (run: NextRunOffer | undefined) => {
  const sent = run?.toolDeclarations
  return sent ? sent.attempts[sent.latest]!.map((id) => bare(sent.definitions[id]!)) : undefined
}
const names = (run: NextRunOffer | undefined) => definitionsOf(run)?.map((t) => t.name) ?? []
const runOf = (request: DraftRequest | null, id?: string) =>
  request!.runs!.find((run) => id === undefined || run.stage?.id === id)

/** A preview has what the run then froze: its mode, its offer, and the definitions of its first request. */
const sameAsFrozen = (run: NextRunOffer | undefined, frozen: RunJavaScript | undefined) => {
  assert.isDefined(frozen?.offer)
  assert.deepStrictEqual(run?.javaScript, recordedJavaScript(frozen, []))
  const { tools, deferred } = runWire(frozen)!
  const waiting = new Set(deferred.map((t) => t.name))
  assert.deepStrictEqual(definitionsOf(run), plain(tools.filter((t) => !waiting.has(t.name)).map(bare)) as never)
  for (const tool of Object.values(run!.toolDeclarations!.definitions)) assert.isAbove(tool.tokens, 0)
}

/** Only's instructions, as its frozen guidance begins. */
const GUIDANCE = "Do all work through run_js."

const preview = (api: Api, chatId: ChatId, leafSlotId: SlotId | null, forkId?: ForkId) =>
  api.GetNextRequest({ chatId, leafSlotId, ...(forkId ? { forkId } : {}) })

const swipe = (
  api: Api,
  events: ReadonlyArray<ChatEvent>,
  version: { readonly id: VersionId; readonly slotId: SlotId }
) =>
  Effect.gen(function* () {
    const again = yield* api.Regenerate({ slotId: version.slotId, expectedRowVersion: yield* rowVersion(api, version) })
    return yield* ended(events, again.version.id)
  })

/** The chat's next turn: its message is sent, previewed, then replied to. */
const nextTurn = (api: Api, events: ReadonlyArray<ChatEvent>, chatId: ChatId) =>
  Effect.gen(function* () {
    const { activeLeafSlotId } = yield* api.GetChat({ chatId })
    const sent = yield* posted(
      api.SendMessage({ chatId, parentSlotId: activeLeafSlotId, branch: false, content: "And then?" })
    )
    const parentSlotId = sent.entry.slotId
    const next = yield* preview(api, chatId, parentSlotId)
    const { entry } = yield* posted(api.Generate({ chatId, parentSlotId, branch: false }))
    yield* ended(events, entry.version.id)
    return { next, versionId: entry.version.id }
  })

/** A state change at one message of the chat's current branch. */
const stateAt = (api: Api, chatId: ChatId, slotId: SlotId | null, data: StateEventData) =>
  Effect.gen(function* () {
    const { id: userId } = yield* api.Whoami()
    yield* (yield* Writer).AddStateEvent({ userId, chatId, slotId, versionId: null, scope: null, data })
  })

const saveFunction = (api: Api, chatId: ChatId, name: string, forkId?: ForkId) =>
  Effect.gen(function* () {
    const { currentForkId } = yield* api.GetChat({ chatId })
    return yield* api.ChangeBranchFunction({
      chatId,
      forkId: forkId ?? currentForkId,
      change: {
        _tag: "Save",
        definition: {
          name,
          description: `Adds for ${name}.`,
          parameters: { type: "object", properties: { n: { type: "number" } } },
          body: "return args.n + 41 // SOURCE_FIRST"
        },
        expectedRevision: null
      }
    })
  })

/** What a preview must leave as it is. */
const counts = (dataDir: string) =>
  Effect.map(
    fixtureSql(
      dataDir,
      ["rollouts", "rollout_payloads", "versions", "slots", "state_events", "llm_requests"].map((table) => ({
        sql: `SELECT count(*) AS n FROM ${table}`
      })),
      { readOnly: true }
    ),
    (rows) => rows.map((result) => result[0]!["n"])
  )

/** A story with agent settings of its own and no workflow, from before the JavaScript settings. */
const legacyStory = Effect.gen(function* () {
  const mock = yield* provider({ answer: plainAnswer })
  const runs = yield* captureRuns
  const api = yield* client()
  const reply = yield* generateReply(api, {
    connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
    model: { tools: true },
    state: [
      followsAccount(false),
      { key: "agent.enabled", value: { on: true } },
      { key: "agent.tools", value: { tools: ["roll_dice"] } }
    ]
  })
  return { ...reply, api, runs, requests: () => mock.requests().filter((r) => r.path === "/v1/chat/completions") }
})

describe("a reply's preview", () => {
  for (const mode of ["mixed", "only"] as const)
    it.live(`offers what its run then freezes (${mode})`, () => {
      const dataDir = tempDir("javascript-preview")
      return Effect.gen(function* () {
        const { api, requests, story } = yield* setup
        yield* account(api, mode)
        const { chat, events } = yield* story([stage({ id: "reply", ...DICE })])
        yield* saveFunction(api, chat.id, "bonus")
        const before = yield* counts(dataDir)
        const asked = requests().length
        const next = yield* preview(api, chat.id, null)
        assert.deepStrictEqual(yield* counts(dataDir), before)
        assert.lengthOf(requests(), asked)
        assert.lengthOf(next!.runs!, 1)
        assert.notInclude(JSON.stringify(next), "SOURCE_")
        const run = runOf(next)
        assert.deepStrictEqual(run!.stage, { id: "reply", name: "reply", when: "reply" })
        assert.deepStrictEqual(run!.javaScript!.callable!.functions, ["bonus"])
        assert.strictEqual(run!.javaScript!.source, "account")
        // The same after the user's message is sent, and what the reply to it froze.
        const turn = yield* nextTurn(api, events, chat.id)
        assert.deepStrictEqual(turn.next!.runs, next!.runs)
        sameAsFrozen(run, (yield* savedSnapshot(api, turn.versionId)).agent!.javaScript)
        // Only's instructions are in the messages, so they aren't counted again.
        assert.strictEqual(JSON.stringify(next!.messages).includes(GUIDANCE), mode === "only")
        assert.notProperty(run, "guidanceTokens")
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })

  it.live("has the direct offer the provider is sent where JavaScript is off", () => {
    const dataDir = tempDir("javascript-preview")
    return Effect.gen(function* () {
      const { api, requests, story } = yield* setup
      // A chat from before the feature keeps direct calls, whatever the account's default is.
      yield* account(api, "only")
      const { chat, version, events, sent } = yield* story([stage({ id: "reply", ...DICE })], false)
      const run = runOf(yield* preview(api, chat.id, sent.slotId))
      assert.deepStrictEqual(run!.javaScript, { mode: "off", source: "chat", callable: null, controls: null })
      yield* swipe(api, events, version)
      assert.deepStrictEqual(definitionsOf(run), sentTools(requests().at(-1)))
      assert.include(names(run), "roll_dice")
      yield* chooseMode(api, "reply", "mixed")
      const chosen = runOf(yield* preview(api, chat.id, sent.slotId))
      assert.strictEqual(chosen!.javaScript!.source, "stage")
      assert.strictEqual(chosen!.javaScript!.mode, "mixed")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("stays plain without tools, unless its stage chooses JavaScript", () => {
    const dataDir = tempDir("javascript-preview")
    return Effect.gen(function* () {
      const { api, requests, story } = yield* setup
      const { chat, version, events, sent } = yield* story([stage({ id: "reply" })])
      const run = runOf(yield* preview(api, chat.id, sent.slotId))
      assert.deepStrictEqual(run!.javaScript, { mode: "off", source: "no_tools", callable: null, controls: null })
      assert.notProperty(run, "toolDeclarations")
      assert.notProperty(run, "addsToolRun")
      assert.isEmpty(sentTools(requests().at(-1)))
      yield* chooseMode(api, "reply", "only")
      const chosen = runOf(yield* preview(api, chat.id, sent.slotId))
      assert.isTrue(chosen!.addsToolRun)
      const again = yield* swipe(api, events, version)
      sameAsFrozen(chosen, (yield* savedSnapshot(api, again.id)).agent!.javaScript)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("follows a chat's own agent settings", () => {
    const dataDir = tempDir("javascript-preview")
    return Effect.gen(function* () {
      const { api, requests, runs, chat, sent } = yield* legacyStory
      const run = runOf(yield* preview(api, chat.id, sent.slotId))
      assert.deepStrictEqual(definitionsOf(run), sentTools(requests().at(-1)))
      assert.deepStrictEqual(names(run), ["roll_dice", "send_message", "no_reply"])
      assert.strictEqual(run!.javaScript!.source, "chat")
      assert.lengthOf(runs, 1)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("reads the functions of the branch it's for", () => {
    const dataDir = tempDir("javascript-preview")
    return Effect.gen(function* () {
      const { api, story } = yield* setup
      const { chat, sent } = yield* story([stage({ id: "reply", ...DICE })])
      const main = (yield* api.GetChat({ chatId: chat.id })).currentForkId!
      const { fork } = yield* api.CreateFork({ chatId: chat.id, fromForkId: null, atSlotId: sent.slotId })
      const other = fork.id
      yield* saveFunction(api, chat.id, "elsewhere", other)
      const functions = (forkId: ForkId) =>
        Effect.map(preview(api, chat.id, sent.slotId, forkId), (next) => runOf(next)!.javaScript!.callable!.functions)
      assert.deepStrictEqual(yield* functions(other), ["elsewhere"])
      assert.deepStrictEqual(yield* functions(main), [])
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("a preview's position", () => {
  it.live("is below what's inserted under the last message, as its turn's is", () => {
    const dataDir = tempDir("javascript-preview")
    return Effect.gen(function* () {
      const { api, story } = yield* setup
      const workflow = (label: string, reply: WorkflowStage) =>
        Effect.map(
          api.CreateWorkflow({
            label,
            doc: {
              schema_version: WORKFLOW_SCHEMA_VERSION,
              slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
              stages: [reply]
            }
          }),
          ({ id }): StateEventData => ({ key: "workflow.binding", value: { ref: id } })
        )
      const tools = yield* workflow("Tools", stage({ id: "reply", ...DICE }))
      const plain = yield* workflow("Plain", stage({ id: "reply" }))
      // The reply has no tools until the inserted message, which has a function too.
      const { chat, events } = yield* story([stage({ id: "reply" })])
      const forkId = chat.currentForkId!
      const sent = (yield* posted(
        api.SendMessage({
          chatId: chat.id,
          parentSlotId: (yield* api.GetChat({ chatId: chat.id })).activeLeafSlotId,
          branch: false,
          content: "And then?"
        })
      )).entry
      const inserted = (yield* api.InsertMessage({
        chatId: chat.id,
        forkId,
        anchor: sent.slotId,
        expectedRowVersion: sent.rowVersion,
        body: { _tag: "Duplicate", versionId: sent.version.id }
      })).entry
      assert.strictEqual((yield* preview(api, chat.id, sent.slotId))!.runs![0]!.javaScript!.mode, "off")
      yield* stateAt(api, chat.id, inserted.slotId, tools)
      yield* saveFunction(api, chat.id, "inserted")
      const run = runOf(yield* preview(api, chat.id, sent.slotId))
      assert.strictEqual(run!.javaScript!.mode, "mixed")
      assert.deepStrictEqual(run!.javaScript!.callable!.functions, ["inserted"])

      const { entry } = yield* posted(
        api.Generate({ chatId: chat.id, forkId, parentSlotId: sent.slotId, branch: false })
      )
      yield* ended(events, entry.version.id)
      sameAsFrozen(run, (yield* savedSnapshot(api, entry.version.id)).agent!.javaScript)

      // What's set at the reply itself is after it: a swipe of it reads the same state as before.
      yield* stateAt(api, chat.id, entry.slotId, plain)
      const again = yield* swipe(api, events, entry.version)
      sameAsFrozen(run, (yield* savedSnapshot(api, again.id)).agent!.javaScript)
      assert.strictEqual(runOf(yield* preview(api, chat.id, entry.slotId))!.javaScript!.mode, "off")
      // A reply on a branch from the message itself is above what's inserted under it.
      const cut = runOf(yield* preview(api, chat.id, sent.slotId))
      assert.strictEqual(cut!.javaScript!.mode, "off")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("a preview's messages", () => {
  it.live("have what the plan says at the first run in a mode, and no prefill for a tool run", () => {
    const dataDir = tempDir("javascript-preview")
    return Effect.gen(function* () {
      const mock = yield* provider({ answer: plainAnswer })
      const api = yield* client()
      const { chat, events } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
        model: { tools: true, prefill: "assistant" },
        preset: { assistant_prefill: "SYNTHETIC_PREFILL" },
        state: [followsAccount(true)]
      })
      const leaf = (yield* api.GetChat({ chatId: chat.id })).activeLeafSlotId
      const has = (next: DraftRequest | null, text: string) => JSON.stringify(next!.messages).includes(text)
      const same = (next: DraftRequest | null) =>
        Effect.gen(function* () {
          const { size } = yield* api.GetNextContext({ chatId: chat.id, leafSlotId: leaf })
          assert.strictEqual(
            size!.tokens,
            next!.messages.reduce((sum, message) => sum + message.tokens, 0),
            "the chip counts the request it opens"
          )
        })
      const plain = yield* preview(api, chat.id, leaf)
      assert.isTrue(has(plain, "SYNTHETIC_PREFILL"))
      yield* same(plain)

      yield* stateAt(api, chat.id, null, { key: "agent.enabled", value: { on: true } })
      yield* stateAt(api, chat.id, null, { key: "agent.tools", value: { tools: ["roll_dice"] } })
      const mixed = yield* preview(api, chat.id, leaf)
      assert.strictEqual(runOf(mixed)!.javaScript!.mode, "mixed")
      assert.isFalse(has(mixed, "SYNTHETIC_PREFILL"))
      assert.isFalse(has(mixed, GUIDANCE))
      assert.include(JSON.stringify(mixed!.issues), "prefill wasn't sent")
      yield* same(mixed)

      yield* account(api, "only")
      const only = yield* preview(api, chat.id, leaf)
      assert.isTrue(has(only, GUIDANCE))
      yield* same(only)
      const turn = yield* nextTurn(api, events, chat.id)
      const frozen = (yield* savedSnapshot(api, turn.versionId)).agent!.javaScript!
      assert.isTrue(
        turn.next!.messages.some((m) => JSON.stringify(m).includes(JSON.stringify(frozen.wire!.guidance).slice(1, -1)))
      )
      assert.include(JSON.stringify(mock.requests().at(-1)!.body), GUIDANCE)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("the context chip", () => {
  for (const mode of ["mixed", "off"] as const)
    it.live(`counts the prefill of a reply whose listed tools resolve to none (${mode})`, () => {
      const dataDir = tempDir("javascript-preview")
      return Effect.gen(function* () {
        const mock = yield* provider({ answer: plainAnswer })
        const api = yield* client()
        yield* account(api, mode)
        // A reference tool, and no reference folder.
        const workflow = yield* api.CreateWorkflow({
          label: "Synthetic",
          doc: {
            schema_version: WORKFLOW_SCHEMA_VERSION,
            slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
            stages: [stage({ id: "reply", builtinTools: ["ref_read_file"] })]
          }
        })
        const { chat } = yield* generateReply(api, {
          connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
          model: { tools: true, prefill: "assistant" },
          preset: { assistant_prefill: "SYNTHETIC_PREFILL" },
          state: [followsAccount(true)],
          before: (chat) =>
            api.ChangeCast({
              chatId: chat.id,
              forkId: chat.currentForkId,
              slotId: chat.activeLeafSlotId,
              change: { _tag: "Workflow", ref: workflow.id }
            })
        })
        const sent = mock.requests().at(-1)
        assert.isEmpty(sentTools(sent))
        assert.include(JSON.stringify(sent!.body), "SYNTHETIC_PREFILL")
        const leafSlotId = (yield* api.GetChat({ chatId: chat.id })).activeLeafSlotId
        const next = yield* preview(api, chat.id, leafSlotId)
        assert.include(JSON.stringify(next!.messages), "SYNTHETIC_PREFILL")
        const { size } = yield* api.GetNextContext({ chatId: chat.id, leafSlotId })
        assert.strictEqual(
          size!.tokens,
          next!.messages.reduce((sum, message) => sum + message.tokens, 0)
        )
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })
})

describe("a workflow's preview", () => {
  it.live("plans each stage as the turn does, in its order", () => {
    const dataDir = tempDir("javascript-preview")
    return Effect.gen(function* () {
      const { api, story } = yield* setup
      yield* account(api, "only")
      const { chat, version, events, sent } = yield* story([
        stage({ id: "scout", ...DICE }),
        stage({ id: "reply", after: ["scout"], ...DICE }),
        stage({ id: "scribe", after: ["reply"], ...DICE, javaScript: "mixed" }),
        stage({ id: "ledger", after: ["reply"], blocking: false, ...DICE })
      ])
      yield* sidecarEnded(events, version.id, "ledger")
      const next = yield* preview(api, chat.id, sent.slotId)
      assert.deepStrictEqual(
        next!.runs!.map(({ stage: at }) => [at!.id, at!.when]),
        [
          ["scout", "before"],
          ["reply", "reply"],
          ["scribe", "after"],
          ["ledger", "background"]
        ]
      )
      const saved = (yield* savedStages(api, version.id)) as Record<string, RunJavaScript>
      // The reply's instructions are in its messages; the other stages' messages aren't shown.
      assert.isAbove(runOf(next, "scout")!.guidanceTokens!, 0)
      assert.notProperty(runOf(next, "reply"), "guidanceTokens")
      assert.notProperty(runOf(next, "scribe"), "guidanceTokens")
      for (const id of ["scout", "reply", "scribe"]) sameAsFrozen(runOf(next, id), saved[id])
      sameAsFrozen(runOf(next, "ledger"), savedChildren(dataDir, "sidecar")[0]!.agent!.javaScript)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("a preview of what can't run", () => {
  it.live("says what refuses the turn, and what an inherited mode is withheld for", () => {
    const dataDir = tempDir("javascript-preview")
    return Effect.gen(function* () {
      const { api, story } = yield* setup
      const { chat, version, events, sent } = yield* story([
        stage({ id: "reply", ...DICE }),
        stage({ id: "ledger", after: ["reply"], blocking: false, ...DICE })
      ])
      yield* sidecarEnded(events, version.id, "ledger")
      const withheld = runOf(yield* preview(api, chat.id, sent.slotId), "reply")!
      assert.deepStrictEqual(withheld.javaScript, {
        mode: "off",
        source: "release",
        withheld: "mixed",
        callable: null,
        controls: null
      })
      assert.strictEqual(withheld.withheldReason, TURNED_OFF)
      assert.include(names(withheld), "roll_dice")

      yield* chooseMode(api, "ledger", "only")
      const next = yield* preview(api, chat.id, sent.slotId)
      const ledger = runOf(next, "ledger")!
      assert.include(ledger.refused, TURNED_OFF)
      assert.notProperty(ledger, "javaScript")
      assert.notProperty(ledger, "toolDeclarations")
      assert.notProperty(runOf(next, "reply"), "refused")

      // Without a model there's no request: it says what else is wrong, or only that.
      yield* account(api, null)
      yield* api.ChangeGenerationDefaults({ change: { model: null } })
      const refused = yield* Effect.flip(preview(api, chat.id, sent.slotId))
      assert.instanceOf(refused, NextRequestUnavailable)
      assert.deepStrictEqual((refused as NextRequestUnavailable).runs, [ledger])
      yield* chooseMode(api, "ledger", "off")
      assert.isNull(yield* preview(api, chat.id, sent.slotId))
    }).pipe(Effect.scoped, Effect.provide(server(dataDir, false)))
  })

  it.live("says when the account default or the functions can't be read, as the turn would", () => {
    const dataDir = tempDir("javascript-preview")
    return Effect.gen(function* () {
      const { api, story } = yield* setup
      const { chat, sent } = yield* story([stage({ id: "reply", ...DICE })])
      const defaults = yield* failDefaults
      assert.include(runOf(yield* preview(api, chat.id, sent.slotId))!.refused, "couldn't be read. Try again")
      defaults.restore()
      const { rolloutTools } = yield* ExecutionRegistry
      const dice = rolloutTools.get("roll_dice")!
      // `tools.then` would make the namespace a promise: an inherited mode falls back, a chosen one doesn't.
      yield* rolloutTools.register({ ...dice, id: "then" })
      const other = yield* story([stage({ id: "reply", builtinTools: ["then"] })])
      const kept = runOf(yield* preview(api, other.chat.id, other.sent.slotId))!
      assert.strictEqual(kept.javaScript!.withheld, "mixed")
      assert.strictEqual(kept.withheldReason, "Its tools can't be called from JavaScript")
      assert.include(names(kept), "then")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("a Workshop's preview", () => {
  it.live("has its library functions, its grants and only the tools it starts with", () => {
    const dataDir = tempDir("javascript-preview")
    return Effect.gen(function* () {
      const mock = yield* mockProvider(scripted({ parent: () => "Done.", child: () => "Two cards." }).handler)
      const api = yield* client()
      yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "dispatcher" } },
        model: { tools: true },
        state: [followsAccount(true)]
      })
      const chat = yield* api.CreateWorkshop({ grants: [{ capability: "library.write", mode: "allow" }] })
      const events: Array<ChatEvent> = []
      yield* api.SubscribeChat({ chatId: chat.id }).pipe(
        Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
        Effect.forkScoped
      )
      yield* eventually(() => events.length > 0)
      for (const mode of ["off", "allow"] as const) {
        const seen = events.length
        yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode })
        yield* eventually(() => events.slice(seen).some((event) => event._tag === "State"))
        const versionId = yield* task(api, chat, `look ${mode}`)
        yield* eventually(() => finished(events, versionId) !== undefined)
        const { id: userId } = yield* api.Whoami()
        const reader = yield* Reader
        const leaf = (yield* api.GetChat({ chatId: chat.id })).activeLeafSlotId!
        const parent = (yield* reader.GetSlot({ userId, slotId: leaf })).entry.parentSlotId
        const run = runOf(yield* preview(api, chat.id, parent))!
        assert.notProperty(run, "stage")
        assert.isTrue(run.loadsTools)
        sameAsFrozen(run, (yield* savedSnapshot(api, versionId)).agent!.javaScript)
        const callable = run.javaScript!.callable!.tools.map((t) => t.name)
        assert.strictEqual(callable.includes("save_library_function"), mode === "allow")
      }
      // An open preview is built again with each estimate: the library's functions are offered here.
      const seen = events.length
      yield* api.ChangeLibraryFunction({
        change: {
          _tag: "Create",
          definition: { name: "tidy", description: "Tidies.", parameters: { type: "object" }, body: "return 1" }
        }
      })
      yield* eventually(() => events.slice(seen).some((event) => event._tag === "Cache"))
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})
