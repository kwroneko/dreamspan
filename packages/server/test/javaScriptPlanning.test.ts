// What a run freezes of its JavaScript besides the mode (spec/JAVASCRIPT.md §4, §7, §9): the wire
// offer, the callable catalog, how tools load and the saved functions, in the records real turns
// saved, and what Resume, a stage, a follow-up and a fork make of them. Only makes its calls in scripts.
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
  type PlanOwner,
  replannedJavaScript,
  resumedJavaScript,
  type RunJavaScript,
  runCatalog,
  runWire
} from "../src/agent/javaScript.ts"
import type { FrozenTool } from "../src/agent/tools.ts"
import { StorageError } from "../src/db/ops.ts"
import { Reader, Writer } from "../src/db/Database.ts"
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
  type Snapshot,
  stage,
  startAgain
} from "./support/javaScriptPlanner.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import type { Recorded } from "./support/mockProvider.ts"
import { callIn, changeRuns, type Mode, names as sentNames } from "./support/javascriptSession.ts"
import {
  completions,
  type Message,
  mockProvider,
  resume,
  scripted,
  task,
  text,
  toolResults,
  workshop
} from "./support/subagentFlow.ts"
import { isChild } from "./support/subagentScript.ts"
import { tempDir } from "./support/tempDir.ts"

/** The definitions a provider was sent, as an offer has them. */
const sentTools = (request: Recorded | undefined) =>
  ((request?.body?.["tools"] ?? []) as ReadonlyArray<{ readonly function: Record<string, unknown> }>).map(
    ({ function: { name, description, parameters } }) => ({ name, description, parameters })
  )
const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown
/** Frozen tools as a provider gets them. */
const wireOf = (
  tools:
    | ReadonlyArray<{ readonly name: string; readonly description: string; readonly parameters: unknown }>
    | null
    | undefined
) => plain((tools ?? []).map(({ name, description, parameters }) => ({ name, description, parameters })))
const names = (tools: ReadonlyArray<{ readonly name: string }> | null | undefined) => (tools ?? []).map((t) => t.name)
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

/** Saved functions aren't bound to runs yet, and a plan with some is refused where no host does it: this one does. */
const bindFunctions = changeRuns(() => ({
  scriptHost: { prepare: () => Effect.succeed({ bootstrap: "globalThis.fn = {}" }) }
}))

type Agent = Snapshot["agent"]
const STAGE: PlanOwner = { _tag: "Stage", started: true }
const runOf = (agent: Agent): PlanOwner => ({ _tag: "Run", offered: agent!.tools! })
const checkRun = (agent: Agent) => checkPlan(agent!.javaScript, runOf(agent))

/** A record is whole, holds no source, and makes the same offer and catalog after it was saved. */
const checkPlan = (javaScript: RunJavaScript | undefined, owner: PlanOwner) => {
  assert.strictEqual(resumedJavaScript(javaScript, { available: true }, owner)?._tag, "Run")
  assert.deepStrictEqual(plain(javaScript), javaScript)
  assert.notInclude(JSON.stringify(javaScript), "SOURCE_")
  const catalog = runCatalog(javaScript!)
  assert.strictEqual(catalog.bootstrap, runCatalog(plain(javaScript) as RunJavaScript).bootstrap)
  return { catalog, wire: runWire(javaScript)! }
}

/** Changes a run's saved record, as another version of the app would have left it; `stage`: a background one's. */
const rewrite = (dataDir: string, versionId: VersionId, snapshot: unknown, stage = false) =>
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
              WHERE rollout_id = (${
                stage
                  ? `SELECT r.id FROM rollouts r JOIN versions v ON v.rollout_id = r.spawned_by_rollout_id
                     WHERE r.role = 'sidecar' AND v.id = ?`
                  : "SELECT rollout_id FROM versions WHERE id = ?"
              })`,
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
      yield* bindFunctions
      const { chat, version, events } = yield* story([stage({ id: "reply", ...DICE })])
      yield* saveFunction(api, chat.id, "bonus")
      const again = yield* swipe(api, events, version)
      assert.strictEqual(again.status, "complete", JSON.stringify(again.error))
      const { agent } = yield* savedSnapshot(api, again.id)
      const saved = agent!.javaScript!
      const { catalog, wire } = checkRun(agent)
      const { run } = runs.at(-1)!
      assert.deepStrictEqual(run.javaScript, saved)
      assert.deepStrictEqual(ids(run.scriptTools), STORY_SCRIPTS)
      assert.deepStrictEqual(names(catalog.tools), ["roll_dice", ...STORY_SCRIPTS])
      assert.deepStrictEqual(catalog.functions, ["bonus"])
      assert.isTrue(catalog.images)
      assert.isTrue(catalog.scratch)
      const sent = sentTools(requests().at(-1))
      assert.deepStrictEqual(sent, wireOf(wire.tools))
      assert.deepStrictEqual(sent.slice(0, -1), wireOf(agent!.tools))
      assert.isNull(wire.native)
      // The first run's table was read before the function was there.
      assert.deepStrictEqual((yield* savedSnapshot(api, version.id)).agent!.javaScript!.functions, [])

      yield* account(api, "only")
      const only = yield* swipe(api, events, again)
      assert.strictEqual(only.status, "complete", JSON.stringify(only.error))
      const own = checkRun((yield* savedSnapshot(api, only.id)).agent)
      assert.deepStrictEqual(names(own.wire.tools), ["run_js", "send_message", "no_reply"])
      assert.deepStrictEqual([...own.wire.native!], ["run_js", "send_message", "no_reply"])
      assert.deepStrictEqual(names(own.catalog.tools), names(catalog.tools))
      assert.deepStrictEqual(sentTools(requests().at(-1)), wireOf(own.wire.tools))

      // Mixed: the offer as it is without JavaScript, byte for byte and in its order, then run_js.
      yield* account(api, "off")
      assert.strictEqual((yield* swipe(api, events, only)).status, "complete")
      assert.deepStrictEqual(sent.slice(0, -1), sentTools(requests().at(-1)))
      assert.strictEqual(sent.at(-1)!.name, "run_js")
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
      yield* bindFunctions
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
      const [rolled, ...others] = toolResults(completions(requests()).at(-1)!.messages)
      assert.match(rolled!, /1d20/)
      assert.isEmpty(others)
      assert.deepStrictEqual(sentTools(requests().at(-1)), wireOf(frozen.offer!.tools))
      assert.deepStrictEqual((yield* savedSnapshot(api, resumed.id)).agent!.javaScript, frozen)
      assert.deepStrictEqual(runs.at(-1)!.run.javaScript, frozen)
      assert.deepStrictEqual(ids(runs.at(-1)!.run.scriptTools), STORY_SCRIPTS)

      // One frozen for another catalog, or whose plan is gone, never runs as something else.
      for (const [change, said] of [
        [{ libraryVersion: "0" }, "another version"],
        [{ wire: undefined, offer: undefined, catalog: undefined }, "couldn't be read"],
        [{ offer: undefined }, "couldn't be read"],
        [{ functions: undefined }, "couldn't be read"]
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
        const { catalog, wire } = checkPlan(saved[id], STAGE)
        assert.deepStrictEqual(ran(id).javaScript, saved[id])
        assert.deepStrictEqual(names(catalog.tools), ["roll_dice", ...STORY_SCRIPTS])
        assert.deepStrictEqual(names(saved[id]!.offered), ["roll_dice", ...controls])
        assert.deepStrictEqual(
          names(wire.tools),
          id === "scribe" ? ["roll_dice", ...controls, "run_js"] : ["run_js", ...controls]
        )
      }
      // Each stage's plan, as it was sent. Mixed has the stage's own offer in it, as it is.
      const sentBy = (id: string) =>
        sentTools(
          requests().find((r) => {
            const said = JSON.stringify(r.body?.messages)
            return id === "reply" ? !said.includes("STAGE_") : said.includes(`STAGE_${id}`)
          })
        )
      for (const id of ["scout", "reply", "scribe"])
        assert.deepStrictEqual(sentBy(id), wireOf(runWire(saved[id])!.tools), id)
      assert.deepStrictEqual(sentBy("scribe").slice(0, -1), wireOf(saved["scribe"]!.offered))
      // A background stage's is with its own run.
      const [ledger] = savedChildren(dataDir, "sidecar")
      const own = checkPlan(ledger!.agent!.javaScript, STAGE)
      assert.deepStrictEqual(ran("ledger").javaScript, ledger!.agent!.javaScript)
      assert.deepStrictEqual(names(own.wire.tools), ["run_js", "finish_stage"])
      assert.deepStrictEqual(sentBy("ledger"), wireOf(own.wire.tools))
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
        checkPlan(frozen.javaScript, STAGE)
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

  for (const background of [false, true])
    it.live(`${background ? "a background one" : "one"} is never resumed without what its plan lost`, () => {
      const dataDir = tempDir("javascript-planning")
      const id = background ? "ledger" : "scout"
      return Effect.gen(function* () {
        const { api, control, requests, story } = yield* setup
        control.answer = (body) =>
          JSON.stringify(body.messages).includes(`STAGE_${id}`) ? failAfterRoll(body) : plainAnswer(body)
        const { version, events } = yield* story(
          background
            ? [stage({ id: "reply" }), stage({ id, after: ["reply"], blocking: false, ...DICE })]
            : [stage({ id, ...DICE }), stage({ id: "reply", after: [id] })]
        )
        if (background) yield* sidecarEnded(events, version.id, id)
        const { id: userId } = yield* api.Whoami()
        const { rolloutId } = yield* (yield* Reader).SplitSwipeMaterial({ userId, versionId: version.id })
        const [sidecar] = savedChildren(dataDir, "sidecar")
        const whole = background
          ? sidecar!.agent!.javaScript!
          : ((yield* savedStages(api, version.id)) as Record<string, RunJavaScript>)[id]!
        checkPlan(whole, STAGE)
        const save = (javaScript: unknown) =>
          background
            ? rewrite(dataDir, version.id, { ...sidecar, agent: { ...sidecar!.agent, javaScript } }, true)
            : Effect.flatMap(Writer, (writer) =>
                writer.FreezeStageJavaScript({ userId, rolloutId, stages: JSON.stringify({ [id]: javaScript }) })
              )
        const sent = requests().length
        for (const lost of [{ offered: undefined }, { cardSkills: undefined }, { functions: undefined }]) {
          yield* save({ ...whole, ...lost })
          const refused = yield* Effect.flip(resumeTurn(api, version))
          assert.strictEqual(refused._tag, "NotResumable")
          assert.include(JSON.stringify(refused), "couldn't be read")
        }
        assert.lengthOf(requests(), sent)
        // Whole again, it goes on.
        yield* save(whole)
        control.answer = (body) => (JSON.stringify(body.messages).includes("STAGE_") ? FINISH : plainAnswer(body))
        const resumed = yield* resumeTurn(api, version)
        if (background) yield* sidecarEnded(events, resumed.id, id)
        else assert.strictEqual((yield* ended(events, resumed.id)).status, "complete")
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })

  it.live("a rerun plans its stage again, and the ones it keeps keep theirs", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      const { api, story } = yield* setup
      yield* bindFunctions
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
      const { agent } = yield* savedSnapshot(api, versionId)
      const saved = agent!.javaScript!
      const { catalog, wire } = checkRun(agent)
      assert.deepStrictEqual(runs.at(-1)!.run.javaScript, saved)
      assert.strictEqual(saved.loading, "dispatcher")
      assert.isTrue(wire.dispatch)
      assert.isNotEmpty(wire.deferred)
      assert.deepStrictEqual(sentTools(sent().at(-1)), wireOf(wire.tools))
      assert.strictEqual(names(wire.tools).at(-1), "run_js")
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
  const spawn = (fork: boolean, mode: Mode = "mixed") =>
    callIn(
      mode,
      "agent",
      { type: "research", task: "List the cards.", name: "cards", ...(fork ? { context: "fork" } : {}) },
      "spawn"
    )
  const list = (mode: Mode = "mixed") => callIn(mode, "list_library", { kind: "card" }, "child-list")
  /** A subagent's own first call is in its request. */
  const listed = (messages: ReadonlyArray<Message>) => JSON.stringify(messages).includes('"child-list"')
  /** A fork's requests are its parent's and then its own task. */
  const hasTask = ({ messages }: { readonly messages: ReadonlyArray<Message> }) =>
    messages.some((m) => m.role === "user" && text(m).includes("Your task:"))

  for (const mode of ["mixed", "only"] as const)
    it.live(`is its own, and a fork's sends its parent's in ${mode}`, () => {
      const dataDir = tempDir("javascript-planning")
      return Effect.gen(function* () {
        let fork = false
        const flow = scripted({
          parent: (messages) => (messages.some((m) => m.role === "tool") ? "Done." : spawn(fork, mode)),
          child: (messages) => (listed(messages) ? "Two cards." : list(mode)),
          isChild: hasTask
        })
        const runs = yield* captureRuns
        const { api, chat, events, mock } = yield* workshop(flow.handler)
        yield* account(api, mode)
        const ask = Effect.gen(function* () {
          runs.length = 0
          const before = mock.requests().length
          const versionId = yield* task(api, chat, "look")
          assert.strictEqual((yield* ended(events, versionId)).status, "complete")
          const sent = completions(mock.requests().slice(before))
          const [asked, reported, ...others] = sent.filter(hasTask)
          assert.isEmpty(others)
          assert.include(toolResults(reported!.messages).at(-1)!, "Assistant", "the subagent's own call ran")
          assert.include(toolResults(sent.at(-1)!.messages).at(-1)!, "Two cards.", "its report answers the call")
          return {
            asked: asked!,
            parent: (yield* savedSnapshot(api, versionId)).agent!.javaScript!,
            offered: (yield* savedSnapshot(api, versionId)).agent!.tools!,
            child: savedChildren(dataDir, "subagent").at(-1)!.agent as {
              readonly javaScript: RunJavaScript
              readonly tools: ReadonlyArray<FrozenTool>
            }
          }
        })
        const own = yield* ask
        const plan = checkPlan(own.child.javaScript, { _tag: "Child" })
        // Research only reads: its scripts get no more than that, and never what its parent hasn't.
        const scripts = names(plan.catalog.tools).filter((name) => !names(own.child.tools).includes(name))
        assert.include(scripts, "list_functions")
        assert.notInclude(scripts, "save_function")
        assert.isEmpty(scripts.filter((name) => !names(own.parent.catalog!.tools).includes(name)))
        assert.deepStrictEqual(
          names(plan.wire.tools),
          mode === "only" ? ["run_js"] : [...names(own.child.tools), "run_js"]
        )
        assert.deepStrictEqual(sentNames(own.asked), names(plan.wire.tools))

        fork = true
        const forked = yield* ask
        const shared = checkPlan(forked.child.javaScript, {
          _tag: "Fork",
          offered: forked.offered,
          own: forked.child.tools
        })
        // The parent's bytes, its own calls.
        assert.deepStrictEqual(forked.child.javaScript.wire, forked.parent.wire)
        assert.deepStrictEqual(sentNames(forked.asked), names(forked.parent.offer!.tools))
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
      const { api, control, requests, story } = yield* setup
      control.answer = (body) =>
        isChild(body as never)
          ? "Nobody has it."
          : JSON.stringify(body.messages).includes('"role":"tool"')
            ? SEND
            : callIn("only", STORY_HELPER, { task: "Who has the key?" }, "look")
      const { version } = yield* story([
        stage({ id: "reply", builtinTools: ["roll_dice", STORY_HELPER], javaScript: "only" })
      ])
      assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
      const [asked, helped, answered, ...others] = completions(requests())
      assert.isEmpty(others)
      assert.deepStrictEqual(sentNames(asked!), ["run_js", "send_message", "no_reply"])
      assert.deepStrictEqual(sentNames(helped!), ["run_js"])
      assert.include(toolResults(answered!.messages)[0]!, "Nobody has it.")
      const parent = checkRun((yield* savedSnapshot(api, version.id)).agent)
      assert.include(names(parent.catalog.tools), "save_function")
      const helper = checkPlan(savedChildren(dataDir, "subagent")[0]!.agent!.javaScript, { _tag: "Child" })
      assert.includeMembers(names(helper.catalog.tools), ["roll_dice", "list_functions", "read_function"])
      for (const never of ["save_function", "remove_function", "read_result", STORY_HELPER])
        assert.notInclude(names(helper.catalog.tools), never)
      assert.deepStrictEqual([...helper.wire.native!], ["run_js"])
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("comes back whole when a fork is resumed with its reply", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      let held = false
      const flow: ReturnType<typeof scripted> = scripted({
        parent: (messages) => (messages.some((m) => m.role === "tool") ? "Done." : spawn(true)),
        child: (messages) => (listed(messages) ? "Two cards." : list()),
        isChild: (body) => {
          if (!hasTask(body)) return false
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
      checkPlan(before!.agent!.javaScript, {
        _tag: "Fork",
        offered: (yield* savedSnapshot(api, versionId)).agent!.tools!,
        own: before!.agent!.tools!
      })
      yield* account(api, "off")
      const resumed = yield* resume(api, chat, versionId)
      yield* eventually(() => finished(events, resumed)?.status === "complete")
      const forks = mock.requests().filter((r) => r.path === "/v1/chat/completions" && hasTask(r.body as never))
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
  type LoadingWire = (typeof wires)[keyof typeof wires]
  const offerOn = (loadingWire: LoadingWire | undefined) =>
    loadingWire === wires.dispatcher ? [...OFFER, tool(CALL_TOOL)] : OFFER
  const runOn = (loadingWire: LoadingWire | undefined): PlanOwner => ({ _tag: "Run", offered: offerOn(loadingWire) })
  const refusal = (planned: ReturnType<typeof resumedJavaScript>) =>
    planned?._tag === "Refused" ? planned.message : undefined
  const frozenAs = (
    mode: "mixed" | "only",
    loadingWire: LoadingWire | undefined,
    more: Partial<Parameters<typeof freezeJavaScript>[0]> = {}
  ) =>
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
      offered: offerOn(loadingWire),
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
      images: true,
      ...more
    })
  const freeze = (...input: Parameters<typeof frozenAs>) =>
    frozenAs(...input).pipe(
      Effect.map((frozen) => (frozen._tag === "Run" ? frozen.run.javaScript! : assert.fail(frozen.message)))
    )

  it.effect("puts tools that wait where each wire has them", () =>
    Effect.gen(function* () {
      for (const [wire, sent] of [
        [undefined, ["roll_dice", "mcp_alpha_find", "send_message", "run_js"]],
        [wires.declared, ["roll_dice", "send_message", "mcp_alpha_find", "run_js"]],
        [wires.late, ["roll_dice", "send_message", "run_js"]],
        [wires.dispatcher, ["roll_dice", "send_message", "call_tool", "run_js"]]
      ] as const) {
        const mixed = checkPlan(yield* freeze("mixed", wire), runOn(wire)).wire
        assert.deepStrictEqual(names(mixed.tools), [...sent])
        assert.deepStrictEqual(names(mixed.deferred), wire ? ["mcp_alpha_find"] : [])
        assert.strictEqual(mixed.dispatch, wire === wires.dispatcher)
        const only = checkPlan(yield* freeze("only", wire), runOn(wire)).wire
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
      const { catalog } = checkPlan(frozen, runOn(wires.late))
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
      const fewer = [OFFER[0]!, tool("lookup_lore"), OFFER[2]!]
      const less = run({ offered: fewer })
      assert.deepStrictEqual(names(less.catalog!.tools), ["roll_dice", "lookup_lore", ...STORY_SCRIPTS])
      assert.deepStrictEqual(names(less.offer!.tools), ["roll_dice", "lookup_lore", "send_message", "run_js"])
      // Mixed names no tool in what it sends, so its bytes stay.
      assert.deepStrictEqual(less.wire, frozen.wire)
      checkPlan(less, { _tag: "Run", offered: fewer })
      // A model without vision has no showImage.
      assert.isFalse(checkPlan(run({ images: false }), runOn(wires.late)).catalog.images)
      // The same name with other arguments is another tool: scripts and direct calls get the same one.
      const parameters = { type: "object", properties: { sides: { type: "integer" } } }
      const changed = [tool("roll_dice", { parameters }), OFFER[1]!, OFFER[2]!]
      const { catalog } = checkPlan(run({ offered: changed }), { _tag: "Run", offered: changed })
      assert.deepStrictEqual(catalog.tools[0]!.parameters, parameters)
      // What the record lost isn't made up again.
      const { functions: _lost, ...without } = frozen
      assert.include(refusal(replannedJavaScript(without, OFFER, now)), "couldn't be read")
    })
  )

  it.effect("tells no saved functions from scripts that have none to call", () =>
    Effect.gen(function* () {
      for (const mode of ["mixed", "only"] as const) {
        const empty = yield* freeze(mode, undefined)
        assert.deepStrictEqual(empty.functions, [])
        assert.deepStrictEqual(checkPlan(empty, runOn(undefined)).catalog.functions, [])
        assert.include(empty.wire!.tool.description, "fn.name(args)")
        const disabled = yield* freeze(mode, undefined, { access: { functions: false, readResult: false } })
        assert.isNull(disabled.functions)
        assert.isNull(checkPlan(disabled, runOn(undefined)).catalog.functions)
        assert.notInclude(disabled.wire!.tool.description, "fn.name(args)")
        for (const whole of [empty, disabled])
          assert.include(
            refusal(resumedJavaScript({ ...whole, functions: undefined }, { available: true }, runOn(undefined))),
            "couldn't be read"
          )
      }
    })
  )

  it.effect("refuses a saved plan whose parts don't agree", () =>
    Effect.gen(function* () {
      type Damage = (whole: RunJavaScript) => object
      const offer = (change: (offer: NonNullable<RunJavaScript["offer"]>) => object): Damage => {
        return (whole) => ({ offer: { ...whole.offer, ...change(whole.offer!) } })
      }
      const wire = (change: object): Damage => {
        return (whole) => ({ wire: { ...whole.wire, ...change } })
      }
      const catalogTools = (change: (tools: ReadonlyArray<FrozenTool>) => ReadonlyArray<unknown>): Damage => {
        return (whole) => ({ catalog: { ...whole.catalog, tools: change(whole.catalog!.tools) } })
      }
      const other = { type: "object", properties: { other: {} } }
      const both: Record<string, Damage> = {
        "another run_js": offer(({ tools }) => ({
          tools: tools.map((t) => (t.name === "run_js" ? { ...t, description: "Other." } : t))
        })),
        "no run_js": offer(({ tools }) => ({ tools: tools.filter((t) => t.name !== "run_js") })),
        "another schema": offer(({ tools }) => ({
          tools: tools.map((t) => (t.name === "send_message" ? { ...t, parameters: other } : t))
        })),
        "a tool twice": offer(({ tools }) => ({ tools: [...tools, tools[0]] })),
        "a tool nobody froze": offer(({ tools }) => ({
          tools: [...tools, tools[0] && { ...tools[0], name: "extra" }]
        })),
        "a schema that is none": offer(({ tools }) => ({ tools: tools.map((t) => ({ ...t, parameters: null })) })),
        "a control lost": wire({ controls: [] }),
        "a control nobody has": wire({ controls: ["send_message", "finish_stage"] }),
        "a script tool lost": catalogTools((tools) => tools.filter((t) => t.name !== "roll_dice")),
        "a script tool changed": catalogTools((tools) =>
          tools.map((t) => (t.name === "roll_dice" ? { ...t, parameters: other } : t))
        ),
        "a control for scripts": catalogTools((tools) => [...tools, tool("send_message")]),
        "no word on images": (whole) => ({ catalog: { ...whole.catalog, images: undefined } })
      }
      const mixed: Record<string, Damage> = {
        "native names": offer(() => ({ native: ["run_js", "send_message"] })),
        "guidance of Only": wire({ guidance: "Do all work through run_js." }),
        "a direct tool lost": offer(({ tools }) => ({ tools: tools.filter((t) => t.name !== "roll_dice") })),
        "waiting tools lost": offer(() => ({ deferred: [] })),
        "no loading for what waits": () => ({ loading: null }),
        "another way to call": offer(({ dispatch }) => ({ dispatch: !dispatch }))
      }
      const only: Record<string, Damage> = {
        "no native names": offer(() => ({ native: null })),
        "a native name lost": offer(() => ({ native: ["run_js"] })),
        "a native name more": offer(({ native }) => ({ native: [...native!, "roll_dice"] })),
        "no guidance": wire({ guidance: null }),
        "a direct tool": offer(({ tools }) => ({
          tools: [...tools, { name: "roll_dice", description: "Does roll_dice.", parameters: other }]
        })),
        "waiting tools": offer(({ tools }) => ({ deferred: [tools[0]] })),
        "a dispatcher": offer(() => ({ dispatch: true }))
      }
      for (const [mode, own] of [
        ["mixed", mixed],
        ["only", only]
      ] as const)
        for (const on of [wires.declared, wires.late, wires.dispatcher]) {
          const whole = yield* freeze(mode, on)
          const resumed = (record: unknown, owner = runOn(on)) =>
            refusal(resumedJavaScript(record, { available: true }, owner))
          assert.isUndefined(resumed(whole))
          for (const [what, damage] of Object.entries({ ...both, ...own }))
            assert.include(
              resumed({ ...whole, ...damage(whole) }) ?? "",
              "couldn't be read",
              `${mode} ${on.id}: ${what}`
            )
          // Nor does another run's: the direct offer it was made from is checked too.
          assert.include(resumed(whole, { _tag: "Run", offered: [...offerOn(on), tool("lookup_lore")] }), "be read")
        }
    })
  )

  it.effect("holds a fork to its parent's definitions and its own calls", () =>
    Effect.gen(function* () {
      const own = [OFFER[0]!]
      for (const mode of ["mixed", "only"] as const) {
        const parent = yield* freeze(mode, wires.late)
        const forked = yield* freeze(mode, undefined, { offered: own, parent })
        const fork: PlanOwner = { _tag: "Fork", offered: OFFER, own }
        checkPlan(forked, fork)
        const { offer } = forked
        const native = mode === "only" ? ["run_js"] : null
        assert.deepStrictEqual(offer!.native, native)
        const refused = (change: object, owner: PlanOwner = fork) =>
          assert.include(
            refusal(resumedJavaScript({ ...forked, ...change }, { available: true }, owner)) ?? "",
            "couldn't be read"
          )
        // Its parent's ending never becomes its own, nor does its record pass for its parent's.
        refused({ offer: { ...offer, native: ["run_js", "send_message"] } })
        refused({ offer: { ...offer, native: native ? null : ["run_js"] } })
        refused({ offer: { ...offer, tools: offer!.tools.slice(1) } })
        refused({ catalog: { ...forked.catalog, tools: [] } })
        refused({}, { _tag: "Fork", offered: own, own })
        refused({}, { _tag: "Fork", offered: OFFER, own: [...own, tool("lookup_lore")] })
        if (mode === "only") refused({}, runOn(wires.late))
      }
    })
  )

  it.effect("checks a subagent's offer against its own catalog", () =>
    Effect.gen(function* () {
      const child: PlanOwner = { _tag: "Child" }
      const own = [OFFER[0]!]
      for (const mode of ["mixed", "only"] as const) {
        const whole = yield* freeze(mode, undefined, { offered: own })
        checkPlan(whole, child)
        const { offer, catalog } = whole
        const damaged: Array<object> = [
          { offer: { ...offer, native: mode === "only" ? null : ["run_js"] } },
          { offer: { ...offer, tools: offer!.tools.filter((t) => t.name !== "run_js") } },
          { functions: undefined }
        ]
        // Only declares no work tool, so only Mixed can tell one that its scripts lost.
        if (mode === "mixed")
          damaged.push(
            { catalog: { ...catalog, tools: catalog!.tools.slice(1) } },
            { catalog: { ...catalog, tools: catalog!.tools.map((t) => ({ ...t, description: "Other." })) } }
          )
        for (const change of damaged)
          assert.include(
            refusal(resumedJavaScript({ ...whole, ...change }, { available: true }, child)) ?? "",
            "couldn't be read"
          )
      }
    })
  )

  it.effect("needs a stage's own offer and skills, and never takes a missing one for none", () =>
    Effect.gen(function* () {
      const bare = record("mixed", "stage")
      for (const mode of ["mixed", "only"] as const) {
        const whole = yield* freeze(mode, wires.late, { stage: {} })
        checkPlan(whole, STAGE)
        for (const change of [
          { offered: undefined },
          { offered: null },
          { offered: [{ name: "roll_dice" }] },
          { offered: [] },
          { cardSkills: undefined },
          { cardSkills: null },
          { cardSkills: [{ id: "card" }] },
          { cardSkills: {} },
          { functions: undefined }
        ]) {
          const damaged = { ...whole, ...change } as unknown as RunJavaScript
          for (const started of [true, false])
            assert.include(
              refusal(resumedJavaScript(damaged, { available: true }, { _tag: "Stage", started })) ?? "",
              "couldn't be read",
              JSON.stringify(change)
            )
          const planned = yield* frozenAs(mode, wires.late, { stage: {}, javaScript: damaged })
          assert.isTrue(planned._tag === "Refused" && planned.message.includes("couldn't be read"))
        }
      }
      // One that never started has no plan to lose. What's left of one is no such stage.
      const never: PlanOwner = { _tag: "Stage", started: false }
      assert.deepStrictEqual(resumedJavaScript(bare, { available: true }, never), { _tag: "Run", javaScript: bare })
      assert.include(refusal(resumedJavaScript(bare, { available: true }, STAGE)), "another version")
      for (const part of [{ offered: [] }, { cardSkills: [] }, { functions: null }, { loading: null }])
        assert.isDefined(refusal(resumedJavaScript({ ...bare, ...part }, { available: true }, never)))
    })
  )
})

describe("a turn's saved context", () => {
  it.live("without its request still gives the next one's cache estimate", () => {
    const dataDir = tempDir("javascript-planning")
    return Effect.gen(function* () {
      const { api, story } = yield* setup
      const { chat, version, events } = yield* story([
        stage({ id: "scout", ...DICE }),
        stage({ id: "reply", after: ["scout"], ...DICE })
      ])
      // The rerun saves how its stages call their tools, and the capture of each request is lost.
      const writer = (yield* Writer) as { RecordSentContext: Writer["Service"]["RecordSentContext"] }
      const original = writer.RecordSentContext
      writer.RecordSentContext = (() => Effect.void) as never
      const again = yield* ended(events, (yield* startAgain(api, version, "scout")).id)
      writer.RecordSentContext = original
      assert.strictEqual(again.status, "complete", JSON.stringify(again.error))
      const { id: userId } = yield* api.Whoami()
      const reader = yield* Reader
      const { sentContext } = yield* reader.SplitSwipeMaterial({ userId, versionId: again.id })
      assert.isNull(sentWire(JSON.parse(sentContext!) as object))
      assert.property(JSON.parse(sentContext!), "javaScript")
      const next = yield* reader.CacheWarmth({ userId, chatId: chat.id })
      assert.strictEqual(next.leafSlotId, version.slotId)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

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
