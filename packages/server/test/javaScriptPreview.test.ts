// The next request's preview against the turn it previews (spec/JAVASCRIPT.md §3, §4, §10): the
// mode and its source, what scripts can call and the definitions of the first request, for a
// reply, a workflow's stages and a Workshop; what stops a run; and that nothing is saved or sent.
// No script runs here. Synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { DraftRequest, NextRunOffer } from "@dreamspan/shared/inspectorApi.ts"
import { Effect, Stream } from "effect"
import { type RunJavaScript, runWire } from "../src/agent/javaScript.ts"
import { recordedJavaScript } from "../src/agent/javascript/recordedOffer.ts"
import { Reader } from "../src/db/Database.ts"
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
const names = (run: NextRunOffer | undefined) => definitionsOf(run)?.map((t) => t.name)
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
        // Only's instructions are counted apart: the previewed messages don't have them.
        if (mode === "only") assert.isAbove(run!.guidanceTokens!, 0)
        else assert.notProperty(run, "guidanceTokens")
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
        yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode })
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
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})
