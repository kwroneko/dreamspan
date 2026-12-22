// What a run freezes of its JavaScript besides the mode (spec/JAVASCRIPT.md §4, §7, §9): the wire
// offer, the callable catalog, how tools load and the saved functions, in the records real turns
// saved, and what Resume, a stage, a follow-up and a fork make of them. No script runs here.
// Synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import type { ChatId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { STORY_HELPER } from "@dreamspan/shared/subagents.ts"
import { Effect, Stream } from "effect"
import { CALL_TOOL } from "../src/agent/dispatcher.ts"
import {
  freezeJavaScript,
  mainScriptAccess,
  replannedJavaScript,
  resumedJavaScript,
  type RunJavaScript,
  runCatalog,
  runWire
} from "../src/agent/javaScript.ts"
import type { FrozenTool } from "../src/agent/tools.ts"
import { StorageError } from "../src/db/ops.ts"
import { Reader } from "../src/db/Database.ts"
import { extractSentMeta, extractSnapshotMeta, sentWire } from "../src/db/rolloutPayloadCodec.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { client } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import {
  account,
  type Answer,
  type Api,
  type Body,
  captureRuns,
  DICE,
  ended,
  FINISH,
  plainAnswer,
  record,
  resumeTurn,
  rowVersion,
  savedChildren,
  savedSnapshot,
  savedStages,
  SEND,
  server,
  setup,
  sidecarEnded,
  stage,
  startAgain
} from "./support/javaScriptPlanner.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import type { Recorded } from "./support/mockProvider.ts"
import { mockProvider, resume, scripted, task, text, workshop } from "./support/subagentFlow.ts"
import { isChild } from "./support/subagentScript.ts"
import { tempDir } from "./support/tempDir.ts"

/** The definitions a provider was sent, as an offer has them. */
const sentTools = (request: Recorded | undefined) =>
  ((request?.body?.["tools"] ?? []) as ReadonlyArray<{ readonly function: Record<string, unknown> }>).map(
    ({ function: { name, description, parameters } }) => ({ name, description, parameters })
  )
const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown
const names = (tools: ReadonlyArray<{ readonly name: string }> | undefined) => (tools ?? []).map((t) => t.name)
const ids = (tools: ReadonlyArray<{ readonly id: string }> | undefined) => (tools ?? []).map((t) => t.id)
const STORY_SCRIPTS = ["list_functions", "read_function", "save_function", "remove_function", "read_result"]

/** A function of the story's own, whose source must never be in a record. */
const saveFunction = (api: Api, chatId: ChatId, name: string, expectedRevision: string | null = null) =>
  Effect.gen(function* () {
    const { currentForkId } = yield* api.GetChat({ chatId })
    return yield* api.ChangeBranchFunction({
      chatId,
      forkId: currentForkId,
      change: {
        _tag: "Save",
        definition: {
          name,
          description: `Adds for ${name}.`,
          parameters: { type: "object", properties: { n: { type: "number" } } },
          body: `return args.n + 41 // SOURCE_${expectedRevision === null ? "FIRST" : "SECOND"}`
        },
        expectedRevision: expectedRevision as never
      }
    })
  })

const swipe = (
  api: Api,
  events: ReadonlyArray<ChatEvent>,
  version: { readonly id: VersionId; readonly slotId: SlotId }
) =>
  Effect.gen(function* () {
    const again = yield* api.Regenerate({
      slotId: version.slotId,
      expectedRowVersion: yield* rowVersion(api, version)
    })
    return yield* ended(events, again.version.id)
  })

/** A record is whole, holds no source, and makes the same offer and catalog after it was saved. */
const checkPlan = (javaScript: RunJavaScript | undefined) => {
  assert.strictEqual(resumedJavaScript(javaScript, { available: true })?._tag, "Run")
  assert.deepStrictEqual(plain(javaScript), javaScript)
  assert.notInclude(JSON.stringify(javaScript), "SOURCE_")
  const catalog = runCatalog(javaScript!)
  assert.strictEqual(catalog.bootstrap, runCatalog(plain(javaScript) as RunJavaScript).bootstrap)
  return { catalog, wire: runWire(javaScript)! }
}

/** Changes a run's saved record, as another version of the app would have left it. */
const rewrite = (dataDir: string, versionId: VersionId, snapshot: unknown) =>
  Effect.gen(function* () {
    const [triggers] = yield* fixtureSql(
      dataDir,
      [{ sql: "SELECT sql FROM sqlite_schema WHERE name = 'rollout_snapshot_frozen'" }],
      { readOnly: true }
    )
    yield* fixtureSql(dataDir, [
      { sql: "DROP TRIGGER rollout_snapshot_frozen" },
      {
        sql: `UPDATE rollout_payloads SET context_snapshot_json = ?, context_snapshot_blob = NULL
              WHERE rollout_id = (SELECT rollout_id FROM versions WHERE id = ?)`,
        params: [JSON.stringify(snapshot), versionId]
      },
      { sql: String(triggers![0]!.sql) }
    ])
  })

/** A roll, then a failure: a run stopped with work to carry on. */
const failAfterRoll = (body: Body): Answer =>
  JSON.stringify(body.messages).includes('"role":"tool"')
    ? { fail: true }
    : { call: { name: "roll_dice", args: { expression: "1d20", reason: "Crossing" }, id: "roll" } }

describe("a reply's plan", () => {
  it.live("is what it's sent, what its scripts can call and its story's functions, as saved", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      const { api, requests, runs, story } = yield* setup
      const { chat, version, events } = yield* story([stage({ id: "reply", ...DICE })])
      yield* saveFunction(api, chat.id, "bonus")
      const again = yield* swipe(api, events, version)
      const saved = (yield* savedSnapshot(api, again.id)).agent!.javaScript!
      const { catalog, wire } = checkPlan(saved)
      const { run } = runs.at(-1)!
      assert.deepStrictEqual(run.javaScript, saved)
      assert.deepStrictEqual(ids(run.scriptTools), STORY_SCRIPTS)
      assert.deepStrictEqual(names(catalog.tools), ["roll_dice", ...STORY_SCRIPTS])
      assert.deepStrictEqual(catalog.functions, ["bonus"])
      assert.isTrue(catalog.images)
      assert.isTrue(catalog.scratch)
      // Mixed: the offer as it is without JavaScript, byte for byte and in its order, then run_js.
      const direct = sentTools(requests().at(-1))
      assert.deepStrictEqual(names(wire.tools), [...names(direct as never), "run_js"])
      assert.deepStrictEqual(plain(wire.tools.slice(0, -1)), direct)
      assert.isNull(wire.native)
      // The first run's table was read before the function was there.
      assert.deepStrictEqual((yield* savedSnapshot(api, version.id)).agent!.javaScript!.functions, [])

      yield* account(api, "only")
      const only = yield* swipe(api, events, again)
      const own = checkPlan((yield* savedSnapshot(api, only.id)).agent!.javaScript)
      assert.deepStrictEqual(names(own.wire.tools), ["run_js", "send_message", "no_reply"])
      assert.deepStrictEqual([...own.wire.native!], ["run_js", "send_message", "no_reply"])
      assert.deepStrictEqual(names(own.catalog.tools), names(catalog.tools))
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("isn't made without JavaScript, and nothing is read for it", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      const { api, runs, story } = yield* setup
      const reader = (yield* Reader) as { ReadFunctionTable: Reader["Service"]["ReadFunctionTable"] }
      const original = reader.ReadFunctionTable
      let reads = 0
      reader.ReadFunctionTable = ((input: never) => (reads++, original(input))) as never
      const { version } = yield* story([stage({ id: "reply", ...DICE, javaScript: "off" })])
      assert.deepStrictEqual((yield* savedSnapshot(api, version.id)).agent!.javaScript, record("off", "stage"))
      assert.notProperty(runs.at(-1)!.run, "scriptTools")
      assert.strictEqual(reads, 0)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("stops the run before anything is sent where the functions can't be read", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      const { requests, runs, story } = yield* setup
      const reader = (yield* Reader) as { ReadFunctionTable: Reader["Service"]["ReadFunctionTable"] }
      reader.ReadFunctionTable = (() =>
        Effect.fail(
          new StorageError({ reason: "other", operation: "ReadFunctionTable", message: "Synthetic" })
        )) as never
      const { version } = yield* story([stage({ id: "reply", ...DICE })])
      assert.strictEqual(version.status, "failed")
      assert.include(JSON.stringify(version.error), "functions couldn't be read")
      assert.isEmpty(requests())
      assert.isEmpty(runs)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("refuses a chosen mode its tools can't have, and keeps direct calls for an inherited one", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      const { api, requests, runs, story } = yield* setup
      const { rolloutTools } = yield* ExecutionRegistry
      // `tools.then` would make the namespace a promise.
      yield* rolloutTools.register({ ...rolloutTools.get("roll_dice")!, id: "then" })
      const then = { builtinTools: ["then"] }
      const chosen = yield* story([stage({ id: "reply", ...then, javaScript: "mixed" })])
      assert.strictEqual(chosen.version.status, "failed")
      assert.include(JSON.stringify(chosen.version.error), "can't be used with this run's tools")
      assert.isEmpty(requests())
      const inherited = yield* story([stage({ id: "reply", ...then })])
      assert.strictEqual(inherited.version.status, "complete", JSON.stringify(inherited.version.error))
      const off = record("off", "release", "mixed")
      assert.deepStrictEqual((yield* savedSnapshot(api, inherited.version.id)).agent!.javaScript, off)
      assert.deepStrictEqual(runs.at(-1)!.run.javaScript, off)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("goes on with a resumed run as it was, whatever the settings and functions are now", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      const { api, control, requests, runs, story } = yield* setup
      const { chat, version, events } = yield* story([stage({ id: "reply", ...DICE })])
      const first = yield* saveFunction(api, chat.id, "bonus")
      control.answer = failAfterRoll
      const stopped = yield* swipe(api, events, version)
      assert.strictEqual(stopped.status, "failed")
      const before = yield* savedSnapshot(api, stopped.id)
      const frozen = before.agent!.javaScript!
      const [bonus] = frozen.functions!
      assert.strictEqual(bonus!.name, "bonus")
      yield* saveFunction(api, chat.id, "bonus", (first as { readonly revisionId: string }).revisionId)
      yield* saveFunction(api, chat.id, "later")
      yield* account(api, "off")
      control.answer = plainAnswer
      const resumed = yield* ended(events, (yield* resumeTurn(api, stopped)).id)
      assert.strictEqual(resumed.status, "complete", JSON.stringify(resumed.error))
      assert.deepStrictEqual((yield* savedSnapshot(api, resumed.id)).agent!.javaScript, frozen)
      assert.deepStrictEqual(runs.at(-1)!.run.javaScript, frozen)
      assert.deepStrictEqual(ids(runs.at(-1)!.run.scriptTools), STORY_SCRIPTS)

      // One frozen for another catalog, or whose plan is gone, never runs as something else.
      for (const [change, said] of [
        [{ libraryVersion: "0" }, "another version"],
        [{ wire: undefined, offer: undefined, catalog: undefined }, "another version"],
        [{ offer: undefined }, "couldn't be read"]
      ] as const) {
        control.answer = failAfterRoll
        const other = yield* swipe(api, events, version)
        const saved = yield* savedSnapshot(api, other.id)
        yield* rewrite(dataDir, other.id, {
          ...saved,
          agent: { ...saved.agent, javaScript: { ...frozen, ...change } }
        })
        const sent = requests().length
        const refused = yield* Effect.flip(resumeTurn(api, other))
        assert.strictEqual(refused._tag, "NotResumable")
        assert.include(JSON.stringify(refused), said)
        assert.lengthOf(requests(), sent)
      }
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("the stages of a turn", () => {
  it.live("each save their own plan before they send anything", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      const { api, control, requests, runs, story } = yield* setup
      yield* account(api, "only")
      const early: Array<unknown> = []
      control.answer = (body) => {
        early.push(runs.map((r) => [r.stage, r.run.javaScript?.wire !== undefined || r.run.javaScript?.mode === "off"]))
        return plainAnswer(body)
      }
      const { version, events } = yield* story([
        stage({ id: "scout", ...DICE }),
        stage({ id: "reply", after: ["scout"], ...DICE }),
        stage({ id: "scribe", after: ["reply"], ...DICE, javaScript: "mixed" }),
        stage({ id: "ledger", after: ["reply"], blocking: false, ...DICE })
      ])
      assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
      yield* sidecarEnded(events, version.id, "ledger")
      const saved = (yield* savedStages(api, version.id)) as Record<string, RunJavaScript>
      const ran = (id: string) => runs.find((r) => r.stage === id)!.run
      for (const [id, controls] of [
        ["scout", ["finish_stage"]],
        ["reply", ["send_message", "no_reply"]],
        ["scribe", ["finish_stage"]]
      ] as const) {
        const { catalog, wire } = checkPlan(saved[id])
        assert.deepStrictEqual(ran(id).javaScript, saved[id])
        assert.deepStrictEqual(names(catalog.tools), ["roll_dice", ...STORY_SCRIPTS])
        assert.deepStrictEqual(names(saved[id]!.offered), ["roll_dice", ...controls])
        assert.deepStrictEqual(
          names(wire.tools),
          id === "scribe" ? ["roll_dice", ...controls, "run_js"] : ["run_js", ...controls]
        )
      }
      // The scout's own offer, as it was sent.
      const scout = requests().find((r) => JSON.stringify(r.body?.messages).includes("STAGE_scout"))
      assert.deepStrictEqual(
        plain(saved["scout"]!.offered!.map(({ name, description, parameters }) => ({ name, description, parameters }))),
        sentTools(scout)
      )
      // A background stage's is with its own run.
      const [ledger] = savedChildren(dataDir, "sidecar")
      const own = checkPlan(ledger!.agent!.javaScript)
      assert.deepStrictEqual(ran("ledger").javaScript, ledger!.agent!.javaScript)
      assert.deepStrictEqual(names(own.wire.tools), ["run_js", "finish_stage"])
      assert.isNotEmpty(early)
      for (const seen of early) for (const [, planned] of seen as Array<[string, boolean]>) assert.isTrue(planned)
      // What lists of runs read stays small: the settings, never the plan.
      const [meta] = yield* fixtureSql(
        dataDir,
        [{ sql: "SELECT json_extract(snapshot_meta_json, '$.agent.javaScript') AS js FROM rollout_payloads" }],
        { readOnly: true }
      )
      const kept = meta!.flatMap((row) => (row["js"] === null ? [] : [JSON.parse(String(row["js"])) as unknown]))
      assert.deepInclude(kept, record("only", "account"))
      assert.notInclude(JSON.stringify(kept), "catalog")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  for (const background of [false, true])
    it.live(`${background ? "a background one" : "one"} goes on with its own plan when resumed`, () => {
      const dataDir = tempDir("javascript-planning")
      const id = background ? "ledger" : "scout"
      return Effect.gen(function* () {
        const { api, control, runs, story } = yield* setup
        control.answer = (body) =>
          JSON.stringify(body.messages).includes(`STAGE_${id}`) ? failAfterRoll(body) : plainAnswer(body)
        const { chat, version, events } = yield* story(
          background
            ? [stage({ id: "reply" }), stage({ id, after: ["reply"], blocking: false, ...DICE })]
            : [stage({ id, ...DICE }), stage({ id: "reply", after: [id] })]
        )
        if (background) yield* sidecarEnded(events, version.id, id)
        const frozen = runs.find((r) => r.stage === id)!.run
        checkPlan(frozen.javaScript)
        assert.isDefined(frozen.javaScript!.wire)

        yield* saveFunction(api, chat.id, "later")
        yield* account(api, "only")
        // A tool replaced since keeps the definition the stage was sent; its new code runs.
        const { rolloutTools } = yield* ExecutionRegistry
        yield* rolloutTools.register({ ...rolloutTools.get("roll_dice")!, description: "REPLACED" })
        runs.length = 0
        control.answer = (body) => (JSON.stringify(body.messages).includes("STAGE_") ? FINISH : plainAnswer(body))
        const resumed = yield* resumeTurn(api, version)
        if (background) yield* sidecarEnded(events, resumed.id, id)
        else assert.strictEqual((yield* ended(events, resumed.id)).status, "complete")
        const { run } = runs.find((r) => r.stage === id)!
        assert.deepStrictEqual(run.javaScript, frozen.javaScript)
        assert.deepStrictEqual(plain(run.offered), plain(frozen.offered))
        assert.notInclude(JSON.stringify(run.offered), "REPLACED")
        assert.strictEqual(run.tools.find((t) => t.id === "roll_dice")!.description, "REPLACED")
        assert.deepStrictEqual(ids(run.scriptTools), STORY_SCRIPTS)
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })

  it.live("a rerun plans its stage again, and the ones it keeps keep theirs", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      const { api, story } = yield* setup
      const { chat, version, events } = yield* story([
        stage({ id: "scout", ...DICE }),
        stage({ id: "reply", after: ["scout"], ...DICE })
      ])
      const source = (yield* savedStages(api, version.id)) as Record<string, RunJavaScript>
      yield* saveFunction(api, chat.id, "later")
      const again = yield* ended(events, (yield* startAgain(api, version, "reply")).id)
      assert.strictEqual(again.status, "complete", JSON.stringify(again.error))
      const saved = (yield* savedStages(api, again.id)) as Record<string, RunJavaScript>
      assert.deepStrictEqual(saved["scout"], source["scout"])
      assert.deepStrictEqual(names(saved["reply"]!.functions), ["later"])
      assert.deepStrictEqual(source["reply"]!.functions, [])
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("a workshop's plan", () => {
  it.live("has the user's function library, less what's off, and every tool that waits", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      const runs = yield* captureRuns
      const { api, chat, events, sent } = yield* dispatcherWorkshop
      const versionId = yield* task(api, chat, "look")
      yield* eventually(() => finished(events, versionId) !== undefined)
      const saved = (yield* savedSnapshot(api, versionId)).agent!.javaScript!
      const { catalog, wire } = checkPlan(saved)
      assert.deepStrictEqual(runs.at(-1)!.run.javaScript, saved)
      assert.strictEqual(saved.loading, "dispatcher")
      assert.isTrue(wire.dispatch)
      assert.isNotEmpty(wire.deferred)
      assert.deepStrictEqual(plain(wire.tools.slice(0, -1)), sentTools(sent().at(-1)))
      assert.include(names(wire.tools), CALL_TOOL)
      for (const { name } of wire.deferred) assert.include(names(catalog.tools), name)
      assert.include(names(catalog.tools), "save_library_function")
      assert.notInclude(names(catalog.tools), CALL_TOOL)
      assert.notInclude(names(catalog.tools), "read_result")

      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode: "off" })
      const next = yield* task(api, chat, "look again")
      yield* eventually(() => finished(events, next) !== undefined)
      const less = names((yield* savedSnapshot(api, next)).agent!.javaScript!.catalog!.tools)
      assert.notInclude(less, "save_library_function")
      assert.include(less, "list_library_functions")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

/** A workshop whose model takes waiting tools through the dispatcher. */
const dispatcherWorkshop = Effect.gen(function* () {
  const flow = scripted({ parent: () => "Done.", child: () => "Two cards." })
  const mock = yield* mockProvider(flow.handler)
  const api = yield* client()
  yield* generateReply(api, {
    connection: {
      kind: "openai-chat",
      baseUrl: `${mock.url}/v1`,
      providerSettings: { toolLoading: "dispatcher" }
    },
    model: { tools: true }
  })
  const chat = yield* api.CreateWorkshop({
    grants: [{ capability: "library.write", mode: "allow" }]
  })
  const events: Array<ChatEvent> = []
  yield* api.SubscribeChat({ chatId: chat.id }).pipe(
    Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
    Effect.forkScoped
  )
  yield* eventually(() => events.length > 0)
  return { api, chat, events, sent: () => mock.requests().filter((r) => r.path === "/v1/chat/completions") }
})

describe("a subagent's plan", () => {
  const spawn = (fork: boolean) => ({
    call: {
      name: "agent",
      args: { type: "research", task: "List the cards.", name: "cards", ...(fork ? { context: "fork" } : {}) },
      id: "spawn"
    }
  })
  const LIST = { call: { name: "list_library", args: { kind: "card" }, id: "child-list" } }

  for (const mode of ["mixed", "only"] as const)
    it.live(`is its own, and a fork's sends its parent's in ${mode}`, () => {
      const dataDir = tempDir("javascript-planning")
      return Effect.gen(function* () {
        let fork = false
        const flow = scripted({
          parent: (messages) => (messages.some((m) => m.role === "tool") ? "Done." : spawn(fork)),
          child: () => "Two cards."
        })
        const runs = yield* captureRuns
        const { api, chat, events } = yield* workshop(flow.handler)
        yield* account(api, mode)
        const ask = Effect.gen(function* () {
          runs.length = 0
          const versionId = yield* task(api, chat, "look")
          yield* eventually(() => finished(events, versionId) !== undefined)
          return {
            parent: (yield* savedSnapshot(api, versionId)).agent!.javaScript!,
            child: savedChildren(dataDir, "subagent").at(-1)!.agent as {
              readonly javaScript: RunJavaScript
              readonly tools: ReadonlyArray<FrozenTool>
            }
          }
        })
        const own = yield* ask
        const plan = checkPlan(own.child.javaScript)
        // Research only reads: its scripts get no more than that, and never what its parent hasn't.
        const scripts = names(plan.catalog.tools).filter((name) => !names(own.child.tools).includes(name))
        assert.include(scripts, "list_functions")
        assert.notInclude(scripts, "save_function")
        assert.isEmpty(scripts.filter((name) => !names(own.parent.catalog!.tools).includes(name)))
        assert.deepStrictEqual(
          names(plan.wire.tools),
          mode === "only" ? ["run_js"] : [...names(own.child.tools), "run_js"]
        )

        fork = true
        const forked = yield* ask
        const shared = checkPlan(forked.child.javaScript)
        // The parent's bytes, its own calls.
        assert.deepStrictEqual(forked.child.javaScript.wire, forked.parent.wire)
        assert.deepStrictEqual(forked.child.javaScript.offer!.tools, forked.parent.offer!.tools)
        assert.deepStrictEqual(forked.child.javaScript.offer!.deferred, forked.parent.offer!.deferred)
        assert.deepStrictEqual(shared.wire.native && [...shared.wire.native], mode === "only" ? ["run_js"] : null)
        assert.notInclude(names(shared.catalog.tools), "agent")
        assert.include(names(forked.parent.catalog!.tools), "agent")
        assert.isBelow(shared.catalog.tools.length, forked.parent.catalog!.tools.length)
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })

  it.live("lets a story's helper read the story's functions and never change them", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      const { api, control, story } = yield* setup
      control.answer = (body) =>
        isChild(body as never)
          ? "Nobody has it."
          : JSON.stringify(body.messages).includes('"role":"tool"')
            ? SEND
            : { call: { name: STORY_HELPER, args: { task: "Who has the key?" }, id: "look" } }
      const { version } = yield* story([
        stage({ id: "reply", builtinTools: ["roll_dice", STORY_HELPER], javaScript: "only" })
      ])
      assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
      const parent = checkPlan((yield* savedSnapshot(api, version.id)).agent!.javaScript)
      assert.include(names(parent.catalog.tools), "save_function")
      const helper = checkPlan(savedChildren(dataDir, "subagent")[0]!.agent!.javaScript)
      assert.includeMembers(names(helper.catalog.tools), ["roll_dice", "list_functions", "read_function"])
      for (const never of ["save_function", "remove_function", "read_result", STORY_HELPER])
        assert.notInclude(names(helper.catalog.tools), never)
      assert.deepStrictEqual([...helper.wire.native!], ["run_js"])
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("comes back whole when a fork is resumed with its reply", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      const listed = (messages: ReadonlyArray<{ readonly role: string }>) =>
        JSON.stringify(messages).includes('"child-list"')
      // A fork's requests are its parent's and then its own task.
      let held = false
      const isFork = ({ messages }: { readonly messages: Parameters<typeof listed>[0] }) =>
        messages.some((m) => m.role === "user" && text(m as never).includes("List the cards."))
      const flow: ReturnType<typeof scripted> = scripted({
        parent: (messages) => (messages.some((m) => m.role === "tool") ? "Done." : spawn(true)),
        child: (messages) => (listed(messages) ? "Two cards." : LIST),
        isChild: (body) => {
          if (!isFork(body)) return false
          if (!held && listed(body.messages)) {
            held = true
            flow.holdChild(body.messages.filter((m) => m.role === "tool").length)
          }
          return true
        }
      })
      const { api, chat, events, mock } = yield* workshop(flow.handler)
      const versionId = yield* task(api, chat, "look")
      yield* eventually(() => flow.isHeld())
      yield* api.StopGeneration({ versionId })
      yield* eventually(() => finished(events, versionId) !== undefined)
      flow.holdChild(null)
      const [before] = savedChildren(dataDir, "subagent")
      checkPlan(before!.agent!.javaScript)
      yield* account(api, "off")
      const resumed = yield* resume(api, chat, versionId)
      yield* eventually(() => finished(events, resumed)?.status === "complete")
      const forks = mock.requests().filter((r) => r.path === "/v1/chat/completions" && isFork(r.body as never))
      assert.isAtLeast(forks.length, 3)
      for (const request of forks) assert.deepStrictEqual(sentTools(request), sentTools(forks[0]))
      const after = savedChildren(dataDir, "subagent")
      assert.isAbove(after.length, 1)
      for (const child of after) assert.deepStrictEqual(child.agent!.javaScript, before!.agent!.javaScript)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("freezing an offer", () => {
  const tool = (name: string, more: Partial<FrozenTool> = {}): FrozenTool => ({
    name,
    label: name,
    description: `Does ${name}.`,
    parameters: { type: "object", properties: {} },
    effect: "read",
    ...more
  })
  const mcp = {
    connection: "c",
    connectionName: "Alpha",
    host: "alpha.invalid",
    key: "alpha",
    catalogRevision: 1,
    tool: "find"
  }
  const OFFER = [
    tool("roll_dice"),
    tool("mcp_alpha_find", { deferred: true, effect: "mcp", mcp }),
    tool("send_message")
  ]
  const wires = {
    declared: { id: "declared", declaresDeferred: true },
    late: { id: "late", declaresDeferred: false },
    dispatcher: { id: "dispatcher", declaresDeferred: false, dispatcher: true }
  }
  const freeze = (mode: "mixed" | "only", loadingWire?: (typeof wires)[keyof typeof wires], images = true) =>
    freezeJavaScript({
      actor: {
        execution: {} as never,
        reader: { ReadFunctionTable: () => Effect.succeed([]) } as never,
        userId: "user" as never,
        chatId: "chat" as never,
        forkId: null,
        slotId: "slot" as never,
        versionId: "version" as never
      },
      javaScript: record(mode, "stage"),
      offered: loadingWire === wires.dispatcher ? [...OFFER, tool(CALL_TOOL)] : OFFER,
      tools: [],
      cardSkills: [
        { id: "mcp-alpha", label: "Alpha", description: "Finds.", instructions: "PRIVATE", tools: ["mcp_alpha_*"] },
        {
          id: "card",
          label: "Card",
          description: "CARD",
          instructions: "",
          tools: [],
          source: { card: "a", name: "A" }
        }
      ],
      loadingWire,
      access: mainScriptAccess(false),
      outputs: new Map([
        ["mcp_alpha_find", { type: "object", properties: { found: { type: "integer" } } }],
        ["mcp_alpha_other", { type: "string" }]
      ]),
      images
    }).pipe(Effect.map((frozen) => (frozen._tag === "Run" ? frozen.run.javaScript! : assert.fail(frozen.message))))

  it.effect("puts tools that wait where each wire has them", () =>
    Effect.gen(function* () {
      for (const [wire, sent] of [
        [undefined, ["roll_dice", "mcp_alpha_find", "send_message", "run_js"]],
        [wires.declared, ["roll_dice", "send_message", "mcp_alpha_find", "run_js"]],
        [wires.late, ["roll_dice", "send_message", "run_js"]],
        [wires.dispatcher, ["roll_dice", "send_message", "call_tool", "run_js"]]
      ] as const) {
        const mixed = checkPlan(yield* freeze("mixed", wire)).wire
        assert.deepStrictEqual(names(mixed.tools), sent)
        assert.deepStrictEqual(names(mixed.deferred), wire ? ["mcp_alpha_find"] : [])
        assert.strictEqual(mixed.dispatch, wire === wires.dispatcher)
        const only = checkPlan(yield* freeze("only", wire)).wire
        assert.deepStrictEqual(names(only.tools), ["run_js", "send_message"])
        assert.isEmpty(only.deferred)
        assert.isFalse(only.dispatch)
      }
    })
  )

  it.effect("keeps what the tools return and their groups, and nothing a card or another tool said", () =>
    Effect.gen(function* () {
      const frozen = yield* freeze("mixed", wires.late)
      assert.deepStrictEqual(Object.keys(frozen.catalog!.outputs!), ["mcp_alpha_find"])
      assert.deepStrictEqual(ids(frozen.catalog!.groups), ["mcp-alpha"])
      assert.notInclude(JSON.stringify(frozen), "PRIVATE")
      assert.notInclude(JSON.stringify(frozen), "CARD")
      const { catalog } = checkPlan(frozen)
      assert.include(catalog.signatures.get("mcp_alpha_find"), "found")
      assert.include(JSON.stringify(catalog.data.groups), "Finds.")
    })
  )

  it.effect("follows a Resume's changed tools, model or wire, in the mode it had", () =>
    Effect.gen(function* () {
      const frozen = yield* freeze("mixed", wires.late)
      const now = { offered: OFFER, loadingWire: wires.late, images: true }
      const run = (next: Partial<typeof now> & { readonly loadingWire?: (typeof wires)[keyof typeof wires] }) => {
        const planned = replannedJavaScript(frozen, OFFER, { ...now, ...next } as never)
        assert.strictEqual(planned._tag, "Run")
        return planned.javaScript!
      }
      assert.strictEqual(run({}), frozen)
      // Another wire carries the same tools: the run_js it was sent stays.
      const declared = run({ loadingWire: wires.declared })
      assert.deepStrictEqual(declared.wire, frozen.wire)
      assert.strictEqual(declared.loading, "declared")
      assert.include(names(declared.offer!.tools), "mcp_alpha_find")
      // A tool turned off is gone from the scripts too, and one turned on is there.
      const less = run({ offered: [OFFER[0]!, tool("lookup_lore"), OFFER[2]!] })
      assert.deepStrictEqual(names(less.catalog!.tools), ["roll_dice", "lookup_lore", ...STORY_SCRIPTS])
      assert.deepStrictEqual(names(less.offer!.tools), ["roll_dice", "lookup_lore", "send_message", "run_js"])
      // Mixed names no tool in what it sends, so its bytes stay.
      assert.deepStrictEqual(less.wire, frozen.wire)
      checkPlan(less)
      // A model without vision has no showImage.
      assert.isFalse(checkPlan(run({ images: false })).catalog.images)
    })
  )
})

describe("a turn's saved context", () => {
  it("isn't taken for a request while it only holds how its stages call their tools", () => {
    const before = { javaScript: { scout: record("mixed", "release") } }
    assert.isNull(sentWire(before))
    assert.deepStrictEqual(JSON.parse(extractSentMeta(before)), { unsent: true })
    for (const sent of [{ messages: [] }, { ...before, stages: {} }, { phases: {} }]) {
      assert.strictEqual(sentWire<object>(sent), sent)
      assert.notProperty(JSON.parse(extractSentMeta(sent)), "unsent")
    }
    assert.deepStrictEqual(
      JSON.parse(
        extractSnapshotMeta({ agent: { javaScript: { ...record("mixed", "chat"), catalog: { tools: [] } } } })
      ),
      { agent: { javaScript: record("mixed", "chat") } }
    )
  })
})
