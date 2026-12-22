// How the planners carry an agent run's JavaScript mode (spec/JAVASCRIPT.md §3, §7): resolved once
// for the run, frozen with it, passed to its AgentRun, and read back on Resume. Real turns against
// a loopback provider; nothing here runs a script. Synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import { DatabaseSync } from "node:sqlite"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import type { SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { valueField } from "@dreamspan/shared/editing.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import type { StateEventData } from "@dreamspan/shared/state.ts"
import { Effect, Layer, Stream } from "effect"
import {
  changedStageJavaScript,
  childJavaScript,
  freezeJavaScript,
  planStageJavaScript,
  planWorkshopJavaScript,
  priorChildJavaScript,
  refusedStageChoice,
  resumedJavaScript,
  type RunJavaScript,
  savedStageJavaScript,
  unresolvedStageJavaScript
} from "../src/agent/javaScript.ts"
import { StorageError } from "../src/db/ops.ts"
import { DecisionEngine } from "../src/decision/engine.ts"
import { Summarizer } from "../src/lcm/Summarizer.ts"
import { databaseFile } from "../src/db/connection.ts"
import { Reader } from "../src/db/Database.ts"
import { decodePayloadFromDbSync } from "../src/db/rolloutPayloadCodec.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { completionChunks, json, type Recorded, sse, startMockProvider } from "./support/mockProvider.ts"
import {
  type Call,
  childRollouts,
  children,
  mockProvider,
  resume as resumeWorkshop,
  scripted,
  task,
  text,
  toolCall,
  workshop
} from "./support/subagentFlow.ts"
import { tempDir } from "./support/tempDir.ts"

/** The waits for summaries and the decision points asked before replies: what a turn may pay for early. */
interface Auxiliary {
  summaries: number
  decisions: number
}
const countedSummaries = (counts: Auxiliary) =>
  Layer.effect(Summarizer)(
    Effect.map(Summarizer, (summarizer) => ({
      ...summarizer,
      beforeReply: (position: Parameters<typeof summarizer.beforeReply>[0]) => {
        counts.summaries++
        return summarizer.beforeReply(position)
      }
    }))
  ).pipe(Layer.provide(Summarizer.layer))
const server = (dataDir: string, javaScriptTools = true, counts?: Auxiliary) =>
  serverLayer(testConfig({ dataDir, javaScriptTools }), undefined, counts ? countedSummaries(counts) : Summarizer.layer)
type Api = Effect.Success<ReturnType<typeof client>>

const stage = (overrides: Partial<WorkflowStage> & { readonly id: string }): WorkflowStage => ({
  name: overrides.id,
  enabled: true,
  kind: overrides.id === "reply" ? "reply" : "stage",
  after: [],
  blocking: true,
  modelSlot: "main",
  presetSlot: "main",
  builtinTools: [],
  toolSlots: [],
  instructions: overrides.id === "reply" ? "" : `STAGE_${overrides.id}`,
  handoffs: [],
  ...overrides
})

type Body = NonNullable<Recorded["body"]>
type Answer = string | { readonly call: Call } | { readonly fail: true }
const FINISH = { call: { name: "finish_stage", args: {}, id: "finish" } } as const
const SEND = { call: { name: "send_message", args: { message: "Mira nods." }, id: "send" } } as const
/** A stage ends at once; the reply is one line, sent with the tool where there is one. */
const plainAnswer = (body: Body): Answer =>
  JSON.stringify(body.messages).includes("STAGE_")
    ? FINISH
    : JSON.stringify(body.tools ?? []).includes('"name":"send_message"')
      ? SEND
      : "Mira nods."

const provider = (control: { answer: (body: Body) => Answer }) =>
  Effect.acquireRelease(
    Effect.promise(() =>
      startMockProvider((request, res) => {
        if (request.path !== "/v1/chat/completions") return json(res, 404, { error: { message: "No such endpoint" } })
        const answer = control.answer(request.body!)
        if (typeof answer === "string") return sse(res, completionChunks([answer], {}))
        if ("fail" in answer) return json(res, 400, { error: { message: "Synthetic failure" } })
        return sse(res, toolCall(answer.call, {}))
      })
    ),
    (m) => Effect.promise(() => m.close())
  )

/** Every agent run the planners start, with its stage (`-` in a turn of one). */
const captureRuns = Effect.gen(function* () {
  const registry = yield* ExecutionRegistry
  const strategy = registry.replyStrategies.get("agent")!
  const runs: Array<{ readonly stage: string; readonly javaScript: unknown; readonly tools: ReadonlyArray<string> }> =
    []
  yield* registry.replyStrategies.register({
    ...strategy,
    run: (input) => {
      if (input.agent)
        runs.push({
          stage: input.agent.stageRun?.stage.stageId ?? "-",
          javaScript: input.agent.javaScript,
          tools: input.agent.tools.map((t) => t.id)
        })
      return strategy.run(input)
    }
  })
  return runs
})

const followsAccount = (on: boolean): StateEventData => ({ key: "agent.javascript_default", value: { on } })

const setup = Effect.gen(function* () {
  const control = { answer: plainAnswer }
  const mock = yield* provider(control)
  const runs = yield* captureRuns
  const api = yield* client()
  const requests = () => mock.requests().filter((r) => r.path === "/v1/chat/completions")
  /** A story turn on a workflow of these stages; the chat follows the account default unless told not to. */
  const story = (stages: ReadonlyArray<WorkflowStage>, follows = true) =>
    Effect.gen(function* () {
      const workflow = yield* api.CreateWorkflow({
        label: "Synthetic",
        doc: {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
          stages: [...stages]
        }
      })
      return yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
        model: { tools: true },
        state: [followsAccount(follows)],
        before: (chat) =>
          api.ChangeCast({
            chatId: chat.id,
            forkId: chat.currentForkId,
            slotId: chat.activeLeafSlotId,
            change: { _tag: "Workflow", ref: workflow.id }
          })
      })
    })
  return { control, requests, runs, api, story }
})

/** What a message's run froze. */
interface Snapshot {
  readonly agent?: { readonly javaScript?: RunJavaScript }
  readonly workflow?: { readonly javaScript?: Record<string, RunJavaScript> }
}
const snapshotOf = (api: Api, versionId: VersionId) =>
  Effect.gen(function* () {
    const { id: userId } = yield* api.Whoami()
    const material = yield* (yield* Reader).RolloutMaterial({ userId, versionId })
    return JSON.parse(material.snapshot) as Snapshot
  })
/** Each stage's record as Resume and a rerun read them. */
const stagesOf = (api: Api, versionId: VersionId) =>
  Effect.gen(function* () {
    const { id: userId } = yield* api.Whoami()
    const { snapshot, sentContext } = yield* (yield* Reader).SplitSwipeMaterial({ userId, versionId })
    return savedStageJavaScript(
      (JSON.parse(snapshot) as Snapshot).workflow?.javaScript,
      JSON.parse(sentContext ?? "null") as { readonly javaScript?: unknown } | null
    )
  })
const rowVersion = (api: Api, version: { readonly slotId: SlotId }) =>
  Effect.gen(function* () {
    const { id: userId } = yield* api.Whoami()
    return (yield* (yield* Reader).GetSlot({ userId, slotId: version.slotId })).entry.rowVersion
  })
/** Snapshots of a chat's other runs (background stages, subagents), oldest first. */
const childSnapshots = (dataDir: string, role: "sidecar" | "subagent") => {
  const db = new DatabaseSync(databaseFile(dataDir), { readOnly: true })
  try {
    return db
      .prepare(
        `SELECT p.context_snapshot_json AS json, p.context_snapshot_blob AS blob FROM rollouts r
         JOIN rollout_payloads p ON p.rollout_id = r.id
         WHERE r.spawned_by_rollout_id IS NOT NULL AND (r.role = 'sidecar') = ${role === "sidecar" ? 1 : 0}
         ORDER BY r.created_at, r.id`
      )
      .all()
      .map((row) => {
        const stored = row as { json: string | null; blob: Uint8Array | null }
        return JSON.parse(decodePayloadFromDbSync(db, stored.json, stored.blob)!) as Snapshot
      })
  } finally {
    db.close()
  }
}

const record = (mode: JavaScriptMode, source: RunJavaScript["source"], withheld?: JavaScriptMode): RunJavaScript => ({
  mode,
  source,
  apiVersion: 1,
  ...(withheld ? { withheld } : {})
})
const account = (api: Api, javaScript: JavaScriptMode | null) =>
  api.ChangeGenerationDefaults({ change: { javaScript } })
const DICE = { builtinTools: ["roll_dice"] }
/** Why a server without the feature refuses (agent/javascript/availability.ts). */
const TURNED_OFF = "JavaScript tool calls are turned off on this server"

/** Account defaults that can't be read, as a failing database gives them, until `restore`. */
const failDefaults = Effect.gen(function* () {
  const reader = (yield* Reader) as { GetGenerationDefaults: Reader["Service"]["GetGenerationDefaults"] }
  const original = reader.GetGenerationDefaults
  reader.GetGenerationDefaults = (() =>
    Effect.fail(
      new StorageError({ reason: "other", operation: "GetGenerationDefaults", message: "Synthetic" })
    )) as never
  return { restore: () => void (reader.GetGenerationDefaults = original) }
})

/** Assembling fails, as a failing database makes it, or never ends (`hang`), until `restore`. */
const breakAssembly = (hang = false) =>
  Effect.gen(function* () {
    const reader = (yield* Reader) as { AssembleContext: Reader["Service"]["AssembleContext"] }
    const original = reader.AssembleContext
    let calls = 0
    reader.AssembleContext = (() => {
      calls++
      return hang
        ? Effect.never
        : Effect.fail(new StorageError({ reason: "other", operation: "AssembleContext", message: "Synthetic" }))
    }) as never
    return { calls: () => calls, restore: () => void (reader.AssembleContext = original) }
  })

const countDecisions = (counts: Auxiliary) =>
  Effect.map(DecisionEngine, (engine) => {
    const decisions = engine as { beforeReply: DecisionEngine["Service"]["beforeReply"] }
    const { beforeReply } = decisions
    decisions.beforeReply = (reply) => {
      counts.decisions++
      return beforeReply(reply)
    }
  })

/** The chat's own model, so a reply needs the account's defaults for nothing else. */
const ownModel = (api: Api, first: Effect.Success<ReturnType<typeof generateReply>>) =>
  api.ChangeCast({
    chatId: first.chat.id,
    slotId: first.version.slotId,
    change: { _tag: "Model", connection: first.connection.id, model: first.model.id }
  })

/** Sets a stage's own mode in the "Synthetic" workflow. */
const chooseMode = (api: Api, stageId: string, mode: JavaScriptMode) =>
  Effect.gen(function* () {
    const ref = (yield* api.ListLibrary({ kind: "workflow" })).find((r) => r.label === "Synthetic")!
    const { ref: head } = yield* api.OpenEditor({ refId: ref.id })
    const draft = yield* api.SaveEditorDraft({
      refId: ref.id,
      field: valueField(["stages", `id=${stageId}`, "javaScript"]),
      draftId: null,
      content: JSON.stringify(mode),
      expectedRowVersion: null,
      expectedSession: null,
      baseRevisionId: head.headRevisionId
    })
    yield* api.CommitEditorDrafts({
      refId: ref.id,
      expectedRowVersion: head.rowVersion,
      fields: [{ field: draft.key.field, draftId: draft.id, expectedRowVersion: draft.rowVersion }],
      message: null
    })
  })

type At = { readonly id: VersionId; readonly slotId: SlotId }
/** Starts a stage of a message again, in a new version. */
const startAgain = (api: Api, version: At, stageId: string) =>
  Effect.gen(function* () {
    return (yield* api.SplitSwipe({
      versionId: version.id,
      expectedRowVersion: yield* rowVersion(api, version),
      action: "rerun_stage",
      stageId
    })).version
  })
const ended = (events: ReadonlyArray<ChatEvent>, versionId: VersionId) =>
  eventually(() => finished(events, versionId) !== undefined).pipe(Effect.map(() => finished(events, versionId)!))
const resumeTurn = (api: Api, version: At) =>
  Effect.gen(function* () {
    return (yield* api.ResumeVersion({
      versionId: version.id,
      expectedRowVersion: yield* rowVersion(api, version)
    })).version
  })

const sidecar = (events: ReadonlyArray<ChatEvent>, versionId: VersionId, stageId: string) =>
  events.flatMap((e) => (e._tag === "Sidecar" && e.versionId === versionId && e.stageId === stageId ? [e] : [])).at(-1)
const sidecarEnded = (events: ReadonlyArray<ChatEvent>, versionId: VersionId, stageId: string) =>
  eventually(() => ["done", "failed"].includes(sidecar(events, versionId, stageId)?.status ?? ""))

describe("a story turn's JavaScript mode", () => {
  it.live("is resolved for the run, frozen in its snapshot and handed to the agent as frozen", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, runs, story } = yield* setup
      const check = (stages: ReadonlyArray<WorkflowStage>, expected: RunJavaScript, follows = true) =>
        Effect.gen(function* () {
          const { version } = yield* story(stages, follows)
          assert.strictEqual(version.status, "complete")
          assert.deepStrictEqual((yield* snapshotOf(api, version.id)).agent?.javaScript, expected)
          assert.deepStrictEqual(runs.at(-1)!.javaScript, expected)
        })
      const tools = [stage({ id: "reply", ...DICE })]
      yield* check(tools, record("mixed", "release"))
      yield* check(tools, record("off", "chat"), false)
      yield* account(api, "only")
      yield* check(tools, record("only", "account"))
      yield* check([stage({ id: "reply", ...DICE, javaScript: "off" })], record("off", "stage"))
      yield* check([stage({ id: "reply", ...DICE, javaScript: "mixed" })], record("mixed", "stage"), false)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("leaves a plain reply one plain request, unless its own stage asks for JavaScript", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, requests, runs, story } = yield* setup
      yield* account(api, "only")
      const plain = yield* story([stage({ id: "reply" })])
      assert.strictEqual(plain.version.content, "Mira nods.")
      assert.lengthOf(requests(), 1)
      assert.notProperty(requests()[0]!.body, "tools")
      assert.isEmpty(runs, "a default never makes prose a tool run")
      assert.notProperty(yield* snapshotOf(api, plain.version.id), "agent")

      const opted = yield* story([stage({ id: "reply", javaScript: "mixed" })])
      assert.strictEqual(opted.version.status, "complete")
      assert.strictEqual(opted.version.content, "Mira nods.")
      assert.deepStrictEqual(
        runs.map((r) => r.javaScript),
        [record("mixed", "stage")]
      )
      assert.deepStrictEqual((yield* snapshotOf(api, opted.version.id)).agent?.javaScript, record("mixed", "stage"))

      const off = yield* story([stage({ id: "reply", javaScript: "off" })])
      assert.strictEqual(off.version.status, "complete")
      assert.lengthOf(runs, 1, "Off adds no tool run either")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("counts only tools the run can really use, never the ones a stage lists", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, requests, runs, story } = yield* setup
      yield* account(api, "only")
      // No image model and no reference folder: both are bound, and neither can be offered.
      const unusable = { builtinTools: ["generate_image", "ref_read_file"] }
      const plain = yield* story([stage({ id: "reply", ...unusable })])
      assert.strictEqual(plain.version.content, "Mira nods.")
      assert.lengthOf(requests(), 1)
      assert.notProperty(requests()[0]!.body, "tools")
      assert.isEmpty(runs)
      assert.notProperty(yield* snapshotOf(api, plain.version.id), "agent")

      // A stage is always an agent; with no real tool it inherits nothing, in the background too.
      const several = yield* story([
        stage({ id: "scout", ...unusable }),
        stage({ id: "reply", after: ["scout"], ...unusable }),
        stage({ id: "ledger", after: ["reply"], blocking: false, trigger: "manual", ...unusable })
      ])
      assert.strictEqual(several.version.status, "complete")
      const none = record("off", "no_tools")
      assert.deepStrictEqual(yield* stagesOf(api, several.version.id), { scout: none, reply: none })
      yield* api.RunSidecar({ versionId: several.version.id, stageId: "ledger" })
      yield* sidecarEnded(several.events, several.version.id, "ledger")
      assert.deepStrictEqual(
        runs.map((r) => [r.stage, r.javaScript, r.tools]),
        [
          ["scout", none, []],
          ["ledger", none, []]
        ]
      )

      // Its own choice still makes it one.
      const opted = yield* story([stage({ id: "reply", ...unusable, javaScript: "only" })])
      assert.strictEqual(opted.version.status, "complete")
      assert.deepStrictEqual(runs.at(-1)!.javaScript, record("only", "stage"))
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("never counts a tool only an admin may use for someone who isn't one", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, requests, runs, story } = yield* setup
      const { rolloutTools } = yield* ExecutionRegistry
      yield* rolloutTools.register({ ...rolloutTools.get("roll_dice")!, adminOnly: true })
      yield* account(api, "only")
      const stages = [
        stage({ id: "reply", ...DICE }),
        stage({ id: "ledger", after: ["reply"], blocking: false, ...DICE })
      ]
      const run = (role: "admin" | "user") =>
        Effect.gen(function* () {
          const reader = (yield* Reader) as { WorkshopOperationInfo: Reader["Service"]["WorkshopOperationInfo"] }
          const original = reader.WorkshopOperationInfo
          reader.WorkshopOperationInfo = ((input: never) =>
            Effect.map(original(input), (info) => ({ ...info, user: { ...info.user, role } }))) as never
          runs.length = 0
          const { version, events } = yield* story(stages)
          assert.strictEqual(version.status, "complete")
          yield* sidecarEnded(events, version.id, "ledger")
          reader.WorkshopOperationInfo = original
          return runs.map((r) => [r.stage, r.javaScript, r.tools])
        })
      const only = record("only", "account")
      assert.deepStrictEqual(yield* run("admin"), [
        ["reply", only, ["roll_dice"]],
        ["ledger", only, ["roll_dice"]]
      ])
      const none = record("off", "no_tools")
      const sent = requests().length
      assert.deepStrictEqual(yield* run("user"), [
        ["reply", none, []],
        ["ledger", none, []]
      ])
      assert.notInclude(
        JSON.stringify(
          requests()
            .slice(sent)
            .map((r) => r.body?.tools)
        ),
        "roll_dice"
      )
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("refuses a blocking stage's own choice before it waits for summaries or decisions", () => {
    const dataDir = tempDir("javascript-planner")
    const counts: Auxiliary = { summaries: 0, decisions: 0 }
    return Effect.gen(function* () {
      const { story } = yield* setup
      yield* countDecisions(counts)
      const run = (stages: ReadonlyArray<WorkflowStage>) =>
        Effect.gen(function* () {
          Object.assign(counts, { summaries: 0, decisions: 0 })
          const { version, events } = yield* story(stages)
          return { version, events, paid: { ...counts } }
        })
      for (const stages of [
        [stage({ id: "reply", ...DICE, javaScript: "only" })],
        [stage({ id: "reply" }), stage({ id: "scribe", after: ["reply"], javaScript: "mixed" })]
      ]) {
        const { version, paid } = yield* run(stages)
        assert.strictEqual(version.status, "failed")
        assert.deepStrictEqual(paid, { summaries: 0, decisions: 0 })
      }
      // Off, an inherited mode and a background stage's own choice stop no turn.
      for (const stages of [
        [stage({ id: "reply", ...DICE, javaScript: "off" })],
        [stage({ id: "reply", ...DICE })],
        [stage({ id: "reply" }), stage({ id: "ledger", after: ["reply"], blocking: false, javaScript: "only" })]
      ]) {
        const { version, paid } = yield* run(stages)
        assert.strictEqual(version.status, "complete")
        assert.isAbove(paid.summaries, 0)
        assert.isAbove(paid.decisions, 0)
      }
    }).pipe(Effect.scoped, Effect.provide(server(dataDir, false, counts)))
  })

  it.live("refuses a stage's own choice this server can't run, and keeps direct calls for a default", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, requests, runs, story } = yield* setup
      for (const stages of [
        [stage({ id: "reply", javaScript: "mixed" })],
        [stage({ id: "reply", ...DICE, javaScript: "only" })],
        [stage({ id: "scout", ...DICE, javaScript: "only" }), stage({ id: "reply", after: ["scout"] })],
        // After the reply: refused before the reply is written, not once it's too late.
        [stage({ id: "reply" }), stage({ id: "scout", after: ["reply"], javaScript: "mixed" })]
      ]) {
        const { version } = yield* story(stages)
        assert.strictEqual(version.status, "failed")
        const named = stages.find((s) => s.javaScript)!.name
        assert.include(JSON.stringify(version.error), `Stage “${named}”: ${TURNED_OFF}. Set Tool calls`)
      }
      assert.isEmpty(requests())
      assert.isEmpty(runs)

      const { version } = yield* story([stage({ id: "reply", ...DICE })])
      assert.strictEqual(version.status, "complete")
      const withheld = record("off", "release", "mixed")
      assert.deepStrictEqual((yield* snapshotOf(api, version.id)).agent?.javaScript, withheld)
      assert.deepStrictEqual(runs.at(-1)!.javaScript, withheld)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir, false)))
  })

  it.live("never takes account defaults it couldn't read for the release default", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, requests, runs, story } = yield* setup
      yield* account(api, "off")
      const first = yield* story([
        stage({ id: "reply", ...DICE }),
        stage({ id: "ledger", after: ["reply"], blocking: false, trigger: "manual", ...DICE })
      ])
      assert.strictEqual(first.version.status, "complete")
      const before = { requests: requests().length, runs: runs.length }
      // Its own model, so the reply needs the account's defaults for nothing else.
      yield* api.ChangeCast({
        chatId: first.chat.id,
        slotId: first.version.slotId,
        change: { _tag: "Model", connection: first.connection.id, model: first.model.id }
      })
      const broken = yield* failDefaults
      const swipe = yield* api.Regenerate({
        slotId: first.version.slotId,
        expectedRowVersion: yield* rowVersion(api, first.version)
      })
      yield* eventually(() => finished(first.events, swipe.version.id) !== undefined)
      const failed = finished(first.events, swipe.version.id)!
      assert.strictEqual(failed.status, "failed")
      assert.include(JSON.stringify(failed.error), "couldn't be read")
      // A background stage run by hand fails alone, in the same words.
      yield* api.RunSidecar({ versionId: first.version.id, stageId: "ledger" })
      yield* sidecarEnded(first.events, first.version.id, "ledger")
      assert.strictEqual(sidecar(first.events, first.version.id, "ledger")!.status, "failed")
      assert.include(JSON.stringify(sidecar(first.events, first.version.id, "ledger")), "couldn't be read")
      broken.restore()
      assert.strictEqual(requests().length, before.requests)
      assert.strictEqual(runs.length, before.runs)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("a background stage whose default couldn't be read", () => {
  // Only the ledger needs the account's defaults.
  const stages = (reply: Partial<WorkflowStage> = {}) => [
    stage({ id: "scout", ...DICE, javaScript: "off" }),
    stage({ id: "reply", after: ["scout"], ...reply }),
    stage({ id: "ledger", after: ["reply"], blocking: false, ...DICE })
  ]
  const failedAlone = (events: ReadonlyArray<ChatEvent>, versionId: VersionId) =>
    Effect.gen(function* () {
      yield* sidecarEnded(events, versionId, "ledger")
      assert.strictEqual(sidecar(events, versionId, "ledger")!.status, "failed")
      assert.include(JSON.stringify(sidecar(events, versionId, "ledger")), "couldn't be read")
    })

  it.live("fails alone when it starts with the reply, and runs by hand once it can be", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, runs, story } = yield* setup
      yield* account(api, "only")
      const first = yield* story(stages())
      yield* sidecarEnded(first.events, first.version.id, "ledger")
      yield* ownModel(api, first)
      const broken = yield* failDefaults
      runs.length = 0
      const swipe = yield* api.Regenerate({
        slotId: first.version.slotId,
        expectedRowVersion: yield* rowVersion(api, first.version)
      })
      const reply = yield* ended(first.events, swipe.version.id)
      assert.strictEqual(reply.status, "complete", JSON.stringify(reply.error))
      yield* failedAlone(first.events, reply.id)
      assert.deepStrictEqual(
        runs.map((r) => r.stage),
        ["scout"]
      )
      assert.isNull((yield* stagesOf(api, reply.id))!["ledger"], "never taken for a run from before the feature")
      broken.restore()
      yield* api.RunSidecar({ versionId: reply.id, stageId: "ledger" })
      yield* eventually(() => runs.length === 2)
      assert.deepStrictEqual(runs[1]!.javaScript, record("only", "account"))
      yield* sidecarEnded(first.events, reply.id, "ledger")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("fails alone when its turn is resumed", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, runs, story } = yield* setup
      const first = yield* story(stages())
      yield* sidecarEnded(first.events, first.version.id, "ledger")
      yield* ownModel(api, first)
      const assembly = yield* breakAssembly()
      const again = yield* ended(first.events, (yield* startAgain(api, first.version, "scout")).id)
      assert.strictEqual(again.status, "failed")
      assembly.restore()
      const broken = yield* failDefaults
      runs.length = 0
      const resumed = yield* ended(first.events, (yield* resumeTurn(api, again)).id)
      assert.strictEqual(resumed.status, "complete", JSON.stringify(resumed.error))
      yield* failedAlone(first.events, resumed.id)
      broken.restore()
      assert.deepStrictEqual(
        runs.map((r) => r.stage),
        ["scout"]
      )
      assert.isNull((yield* stagesOf(api, resumed.id))!["ledger"])
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("fails alone when it's run again in a new version, which takes no record from its source", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, runs, story } = yield* setup
      const { version, events } = yield* story(stages())
      yield* sidecarEnded(events, version.id, "ledger")
      const source = yield* stagesOf(api, version.id)
      const broken = yield* failDefaults
      runs.length = 0
      const again = yield* startAgain(api, version, "ledger")
      yield* failedAlone(events, again.id)
      broken.restore()
      assert.isEmpty(runs)
      assert.deepStrictEqual(yield* stagesOf(api, again.id), { ...source, ledger: null })
      assert.deepStrictEqual(yield* stagesOf(api, version.id), source)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("a turn of several stages", () => {
  const STAGES = [
    stage({ id: "scout", ...DICE }),
    stage({ id: "reply", after: ["scout"] }),
    stage({ id: "scribe", after: ["reply"], ...DICE, javaScript: "off" }),
    stage({ id: "ledger", after: ["reply"], blocking: false, ...DICE, javaScript: "only" })
  ]
  const release = {
    scout: record("mixed", "release"),
    reply: record("off", "no_tools"),
    scribe: record("off", "stage"),
    ledger: record("only", "stage")
  }

  it.live("freezes each stage's own, background ones included, and saves what a rerun changed", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, runs, story } = yield* setup
      const first = yield* story(STAGES)
      assert.strictEqual(first.version.status, "complete")
      yield* sidecarEnded(first.events, first.version.id, "ledger")
      assert.deepStrictEqual(yield* stagesOf(api, first.version.id), release)
      const started = () => Object.fromEntries(runs.map((r) => [r.stage, r.javaScript]))
      const { reply: _prose, ...agents } = release
      assert.deepStrictEqual(started(), agents, "the reply stayed a plain request")
      assert.deepStrictEqual(
        childSnapshots(dataDir, "sidecar").map((s) => s.agent?.javaScript),
        [release.ledger]
      )

      // One run by hand takes the settings as they are now, like any new run.
      runs.length = 0
      yield* api.RunSidecar({ versionId: first.version.id, stageId: "ledger" })
      yield* eventually(() => childSnapshots(dataDir, "sidecar").length === 2)
      yield* sidecarEnded(first.events, first.version.id, "ledger")
      assert.deepStrictEqual(started(), { ledger: release.ledger })

      // A rerun is a new run of its stages, so it resolves them again; a kept one keeps its record.
      yield* account(api, "only")
      runs.length = 0
      const again = yield* api.SplitSwipe({
        versionId: first.version.id,
        expectedRowVersion: yield* rowVersion(api, first.version),
        action: "rerun_stage",
        stageId: "scout"
      })
      yield* eventually(() => finished(first.events, again.version.id)?.status === "complete")
      assert.deepStrictEqual(started()["scout"], record("only", "account"))
      const saved = yield* stagesOf(api, again.version.id)
      assert.deepStrictEqual(saved, { ...release, scout: record("only", "account") })
      assert.deepStrictEqual(
        yield* stagesOf(api, first.version.id),
        release,
        "the message it was made from keeps its own"
      )
      yield* account(api, "off")
      runs.length = 0
      const reply = yield* api.SplitSwipe({
        versionId: again.version.id,
        expectedRowVersion: yield* rowVersion(api, first.version),
        action: "rerun_stage",
        stageId: "reply"
      })
      yield* eventually(() => finished(first.events, reply.version.id)?.status === "complete")
      assert.notProperty(started(), "scout")
      assert.deepStrictEqual(yield* stagesOf(api, reply.version.id), saved)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("fails only the background stage whose own choice this server can't run", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, requests, runs, story } = yield* setup
      const { version, events } = yield* story([STAGES[0]!, STAGES[1]!, STAGES[3]!])
      assert.strictEqual(version.status, "complete")
      yield* sidecarEnded(events, version.id, "ledger")
      assert.strictEqual(sidecar(events, version.id, "ledger")!.status, "failed")
      assert.include(JSON.stringify(sidecar(events, version.id, "ledger")), TURNED_OFF)
      assert.isFalse(requests().some((r) => JSON.stringify(r.body).includes("STAGE_ledger")))
      assert.deepStrictEqual(
        runs.map((r) => [r.stage, r.javaScript]),
        [["scout", record("off", "release", "mixed")]]
      )
      assert.notProperty((yield* snapshotOf(api, version.id)).workflow!.javaScript!["reply"]!, "withheld")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir, false)))
  })
})

/** A roll, then a failure: a turn stopped with work to carry on, until `carryOn`. */
const failAfterRoll = (body: Body): Answer =>
  JSON.stringify(body.messages).includes('"role":"tool"')
    ? { fail: true }
    : { call: { name: "roll_dice", args: { expression: "1d20", reason: "Crossing" }, id: "roll" } }

describe("Resume and JavaScript", () => {
  for (const several of [false, true])
    it.live(`carries ${several ? "a stage" : "a reply"} on as it was frozen, or not at all`, () => {
      const dataDir = tempDir("javascript-planner")
      const stages = several
        ? [stage({ id: "scout", ...DICE }), stage({ id: "reply", after: ["scout"] })]
        : [stage({ id: "reply", ...DICE })]
      const frozenOf = (snapshot: Snapshot) =>
        several ? snapshot.workflow?.javaScript?.["scout"] : snapshot.agent?.javaScript
      const mixed = record("mixed", "release")
      return Effect.gen(function* () {
        const stopped = yield* Effect.gen(function* () {
          const { api, control, story } = yield* setup
          control.answer = failAfterRoll
          const { version, chat, connection } = yield* story(stages)
          assert.strictEqual(version.status, "failed")
          assert.deepStrictEqual(frozenOf(yield* snapshotOf(api, version.id)), mixed)
          // A later choice is for later runs.
          yield* account(api, "off")
          return { version, chat, connection }
        }).pipe(Effect.scoped, Effect.provide(server(dataDir)))

        /** The same turn on a server started again: its provider is a new one. */
        const resume = (answer: (body: Body) => Answer) =>
          Effect.gen(function* () {
            const { api, control, requests, runs } = yield* setup
            control.answer = answer
            const events: Array<ChatEvent> = []
            yield* api.SubscribeChat({ chatId: stopped.chat.id }).pipe(
              Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
              Effect.forkScoped
            )
            yield* eventually(() => events.length > 0)
            return { api, events, requests, runs }
          })
        const at = (api: Api) =>
          Effect.map(rowVersion(api, stopped.version), (expectedRowVersion) => ({
            versionId: stopped.version.id,
            expectedRowVersion
          }))

        // Turned off on the server since: refused, with no new version and nothing sent.
        yield* Effect.gen(function* () {
          const { api, requests, runs } = yield* resume(plainAnswer)
          const before = yield* at(api)
          const refused = yield* Effect.flip(api.ResumeVersion(before))
          assert.strictEqual(refused._tag, "NotResumable")
          assert.include(JSON.stringify(refused), `${TURNED_OFF}. This reply started with JavaScript`)
          assert.deepStrictEqual(yield* at(api), before)
          assert.isEmpty(requests())
          assert.isEmpty(runs)
        }).pipe(Effect.scoped, Effect.provide(server(dataDir, false)))

        yield* Effect.gen(function* () {
          const { api, events, runs } = yield* resume((body) =>
            JSON.stringify(body.messages).includes("STAGE_") ? FINISH : plainAnswer(body)
          )
          const resumed = yield* api.ResumeVersion(yield* at(api))
          yield* eventually(() => finished(events, resumed.version.id) !== undefined)
          assert.deepStrictEqual(runs[0]?.javaScript, mixed, "not the account's Off")
          assert.deepStrictEqual(frozenOf(yield* snapshotOf(api, resumed.version.id)), mixed)
        }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
      })
    })

  it.live("carries a stopped rerun on as the rerun was frozen, not the message it was made from", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, control, runs, story } = yield* setup
      const { version, events } = yield* story([
        stage({ id: "scout", ...DICE }),
        stage({ id: "reply", after: ["scout"] })
      ])
      assert.strictEqual(version.status, "complete")
      yield* account(api, "only")
      control.answer = failAfterRoll
      const again = yield* api.SplitSwipe({
        versionId: version.id,
        expectedRowVersion: yield* rowVersion(api, version),
        action: "rerun_stage",
        stageId: "scout"
      })
      yield* eventually(() => finished(events, again.version.id)?.status === "failed")
      const only = record("only", "account")
      assert.deepStrictEqual((yield* stagesOf(api, again.version.id))?.["scout"], only)

      yield* account(api, "off")
      control.answer = plainAnswer
      runs.length = 0
      const resumed = yield* api.ResumeVersion({
        versionId: again.version.id,
        expectedRowVersion: yield* rowVersion(api, version)
      })
      yield* eventually(() => finished(events, resumed.version.id)?.status === "complete")
      assert.deepStrictEqual(
        runs.map((r) => [r.stage, r.javaScript]),
        [["scout", only]]
      )
      assert.deepStrictEqual((yield* stagesOf(api, resumed.version.id))?.["scout"], only)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("carries a background stage on as its latest attempt, even once a Resume ended before it started", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, control, runs, story } = yield* setup
      control.answer = (body) =>
        JSON.stringify(body.messages).includes("STAGE_ledger") ? failAfterRoll(body) : plainAnswer(body)
      const { version, events } = yield* story([
        stage({ id: "reply" }),
        stage({ id: "ledger", after: ["reply"], blocking: false, ...DICE })
      ])
      yield* sidecarEnded(events, version.id, "ledger")
      assert.deepStrictEqual((yield* stagesOf(api, version.id))!["ledger"], record("mixed", "release"))
      // Run by hand under another default, it's stopped with work to carry on.
      yield* account(api, "only")
      yield* api.RunSidecar({ versionId: version.id, stageId: "ledger" })
      yield* eventually(() => childSnapshots(dataDir, "sidecar").length === 2)
      yield* sidecarEnded(events, version.id, "ledger")
      yield* account(api, "off")

      const only = record("only", "account")
      const broken = yield* breakAssembly()
      const early = yield* ended(events, (yield* resumeTurn(api, version)).id)
      assert.strictEqual(early.status, "failed")
      assert.deepStrictEqual((yield* stagesOf(api, early.id))!["ledger"], only)
      broken.restore()
      control.answer = plainAnswer
      runs.length = 0
      const resumed = yield* resumeTurn(api, early)
      yield* sidecarEnded(events, resumed.id, "ledger")
      assert.deepStrictEqual(
        runs.map((r) => [r.stage, r.javaScript]),
        [["ledger", only]]
      )
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("carries a run from before the feature on without it, whatever the settings say now", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, control, runs, story } = yield* setup
      yield* account(api, "only")
      control.answer = failAfterRoll
      const { version, events } = yield* story([stage({ id: "reply", ...DICE })])
      assert.strictEqual(version.status, "failed")
      const { agent, ...rest } = yield* snapshotOf(api, version.id)
      const { javaScript: _frozen, ...old } = agent!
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
          params: [JSON.stringify({ ...rest, agent: old }), version.id]
        },
        { sql: String(triggers![0]!.sql) }
      ])
      runs.length = 0
      control.answer = plainAnswer
      const resumed = yield* api.ResumeVersion({
        versionId: version.id,
        expectedRowVersion: yield* rowVersion(api, version)
      })
      yield* eventually(() => finished(events, resumed.version.id)?.status === "complete")
      assert.lengthOf(runs, 1)
      assert.isUndefined(runs[0]!.javaScript)
      assert.notProperty((yield* snapshotOf(api, resumed.version.id)).agent!, "javaScript")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("a choice of JavaScript made before the server turned it off", () => {
  it.live("is refused with the reason until it's reset, while what inherits it calls tools directly", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const on = yield* Effect.gen(function* () {
        const { api, story } = yield* setup
        const { version, chat } = yield* story([stage({ id: "reply", ...DICE, javaScript: "only" })])
        assert.strictEqual(version.status, "complete")
        assert.deepStrictEqual(yield* api.GetJavaScriptSettings({}), { enabled: true })
        const room = yield* api.CreateWorkshop({ title: "Synthetic" })
        yield* api.ChangeCast({ chatId: room.id, slotId: null, change: { _tag: "JavaScriptMode", mode: "only" } })
        return { version, chat, room }
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))

      yield* Effect.gen(function* () {
        const { api, requests } = yield* setup
        // The settings are gone, and the reason is there for the choices that still count.
        assert.deepStrictEqual(yield* api.GetJavaScriptSettings({}), { enabled: false, unavailable: TURNED_OFF })
        const { chat } = on
        const events: Array<ChatEvent> = []
        yield* api.SubscribeChat({ chatId: chat.id }).pipe(
          Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
          Effect.forkScoped
        )
        yield* eventually(() => events.length > 0)
        const again = () =>
          Effect.gen(function* () {
            const { version } = yield* api.Regenerate({
              slotId: on.version.slotId,
              expectedRowVersion: yield* rowVersion(api, on.version)
            })
            return yield* ended(events, version.id)
          })
        const refused = yield* again()
        assert.strictEqual(refused.status, "failed")
        assert.include(JSON.stringify(refused.error), `${TURNED_OFF}. Set Tool calls to Off or Inherit`)
        assert.isEmpty(requests())

        const cast = yield* api.GetCast({ chatId: on.room.id, forkId: null, slotId: null })
        assert.strictEqual(cast.javaScript, "only")
        const own = { available: false, unavailable: TURNED_OFF, defaults: {} }
        assert.strictEqual(planWorkshopJavaScript({ ...own, chat: cast })._tag, "Refused")
        const reset = yield* api.ChangeCast({
          chatId: on.room.id,
          slotId: null,
          change: { _tag: "JavaScriptMode", mode: null }
        })
        assert.notProperty(reset, "javaScript")
        assert.deepStrictEqual(planWorkshopJavaScript({ ...own, chat: reset }), {
          _tag: "Run",
          javaScript: record("off", "release", "mixed")
        })
      }).pipe(Effect.scoped, Effect.provide(server(dataDir, false)))
    })
  })
})

describe("a rerun that ends before its stages are planned", () => {
  const TWO = [stage({ id: "scout", ...DICE }), stage({ id: "reply", after: ["scout"] })]
  const unresolved = { scout: null, reply: null }

  it.live("still refuses a stage's own choice this server can't run when it's resumed", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, requests, runs, story } = yield* setup
      const { version, events } = yield* story(TWO)
      assert.strictEqual(version.status, "complete")
      yield* chooseMode(api, "scout", "only")
      const sent = requests().length
      runs.length = 0
      const again = yield* ended(events, (yield* startAgain(api, version, "scout")).id)
      assert.strictEqual(again.status, "failed")
      assert.include(JSON.stringify(again.error), TURNED_OFF)
      assert.deepStrictEqual(yield* stagesOf(api, again.id), unresolved)

      const refused = yield* Effect.flip(resumeTurn(api, again))
      assert.strictEqual(refused._tag, "NotResumable")
      assert.include(JSON.stringify(refused), `Stage “scout”: ${TURNED_OFF}`)
      assert.lengthOf(requests(), sent)
      assert.isEmpty(runs)

      // The choice it's told to make is the one it then goes on with.
      yield* chooseMode(api, "scout", "off")
      const resumed = yield* ended(events, (yield* resumeTurn(api, again)).id)
      assert.strictEqual(resumed.status, "complete")
      assert.deepStrictEqual(
        runs.map((r) => [r.stage, r.javaScript]),
        [["scout", record("off", "stage")]]
      )
    }).pipe(Effect.scoped, Effect.provide(server(dataDir, false)))
  })

  for (const { title, from, to, by } of [
    { title: "defaults that couldn't be read", from: "off", to: "only", by: "defaults" },
    { title: "a failed assembly", from: "off", to: "only", by: "assembly" },
    { title: "a failed assembly, to Off", from: "mixed", to: "off", by: "assembly" },
    { title: "an early stop", from: "off", to: "only", by: "stop" }
  ] as const)
    it.live(`resumes with the settings as they are, not the source turn's, after ${title}`, () => {
      const dataDir = tempDir("javascript-planner")
      return Effect.gen(function* () {
        const { api, runs, story } = yield* setup
        yield* account(api, from)
        const first = yield* story(TWO)
        const { version, events } = first
        const source = { scout: record(from, "account"), reply: record("off", "no_tools") }
        assert.deepStrictEqual(yield* stagesOf(api, version.id), source)
        yield* ownModel(api, first)
        yield* account(api, to)
        runs.length = 0

        const broken =
          by === "defaults" ? { ...(yield* failDefaults), calls: () => 1 } : yield* breakAssembly(by === "stop")
        const again = yield* startAgain(api, version, "scout")
        if (by === "stop") {
          yield* eventually(() => broken.calls() > 0)
          yield* api.StopGeneration({ versionId: again.id })
        }
        assert.notStrictEqual((yield* ended(events, again.id)).status, "complete")
        assert.deepStrictEqual(yield* stagesOf(api, again.id), unresolved)
        assert.deepStrictEqual(yield* stagesOf(api, version.id), source)

        // Resumed and ended early again: still nothing taken from the source turn.
        const twice = yield* resumeTurn(api, again)
        if (by === "stop") yield* api.StopGeneration({ versionId: twice.id })
        assert.notStrictEqual((yield* ended(events, twice.id)).status, "complete")
        assert.deepStrictEqual(yield* stagesOf(api, twice.id), unresolved)
        broken.restore()
        assert.isEmpty(runs)

        const resumed = yield* ended(events, (yield* resumeTurn(api, twice)).id)
        assert.strictEqual(resumed.status, "complete", JSON.stringify(resumed.error))
        const now = record(to, "account")
        assert.deepStrictEqual(
          runs.map((r) => [r.stage, r.javaScript]),
          [["scout", now]]
        )
        assert.deepStrictEqual(yield* stagesOf(api, resumed.id), { ...source, scout: now })
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })

  it.live("keeps the records of the stages it keeps", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const { api, runs, story } = yield* setup
      const { version, events } = yield* story([...TWO, stage({ id: "scribe", after: ["reply"], ...DICE })])
      const scout = record("mixed", "release")
      yield* account(api, "only")
      const broken = yield* breakAssembly()
      const reply = yield* ended(events, (yield* startAgain(api, version, "reply")).id)
      assert.deepStrictEqual(yield* stagesOf(api, reply.id), { scout, reply: null, scribe: null })
      const scribe = yield* ended(events, (yield* startAgain(api, version, "scribe")).id)
      const prose = record("off", "no_tools")
      assert.deepStrictEqual(yield* stagesOf(api, scribe.id), { scout, reply: prose, scribe: null })
      broken.restore()
      runs.length = 0
      const resumed = yield* ended(events, (yield* resumeTurn(api, reply)).id)
      assert.strictEqual(resumed.status, "complete", JSON.stringify(resumed.error))
      const only = record("only", "account")
      assert.deepStrictEqual(
        runs.map((r) => [r.stage, r.javaScript]),
        [["scribe", only]]
      )
      assert.deepStrictEqual(yield* stagesOf(api, resumed.id), { scout, reply: prose, scribe: only })
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("a Workshop's JavaScript mode", () => {
  const ask = (api: Api, chatId: Parameters<Api["GetChat"]>[0]["chatId"]) =>
    Effect.gen(function* () {
      const events: Array<ChatEvent> = []
      yield* api.SubscribeChat({ chatId }).pipe(
        Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
        Effect.forkScoped
      )
      yield* eventually(() => events.length > 0)
      const versionId = yield* task(api, yield* api.GetChat({ chatId }), "Say hello.")
      yield* eventually(() => finished(events, versionId) !== undefined)
      return finished(events, versionId)!
    })

  it.live("is the branch's own, else what the chat inherits, and is refused before anything is sent", () => {
    const dataDir = tempDir("javascript-planner")
    const counts: Auxiliary = { summaries: 0, decisions: 0 }
    return Effect.gen(function* () {
      const old = yield* Effect.gen(function* () {
        const { api, requests, runs, story } = yield* setup
        yield* story([stage({ id: "reply" })])
        const chat = yield* api.CreateWorkshop({})
        yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "JavaScriptMode", mode: "mixed" } })
        const sent = requests().length
        yield* countDecisions(counts)
        Object.assign(counts, { summaries: 0, decisions: 0 })
        const refused = yield* ask(api, chat.id)
        assert.deepStrictEqual(counts, { summaries: 0, decisions: 0 })
        assert.strictEqual(refused.status, "failed")
        assert.include(JSON.stringify(refused.error), "Set Tool calls to Off or Inherit for this workshop")
        assert.lengthOf(requests(), sent)
        assert.isEmpty(runs)
        yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "JavaScriptMode", mode: null } })
        const inherited = yield* ask(api, chat.id)
        assert.strictEqual(inherited.status, "complete", JSON.stringify(inherited.error))
        assert.deepStrictEqual(runs.at(-1)!.javaScript, record("off", "chat"))
        return chat.id
      }).pipe(Effect.scoped, Effect.provide(server(dataDir, false, counts)))
      assert.isString(old)

      yield* Effect.gen(function* () {
        const { api, runs, story } = yield* setup
        yield* story([stage({ id: "reply" })])
        const chat = yield* api.CreateWorkshop({})
        const check = (expected: RunJavaScript) =>
          Effect.gen(function* () {
            const version = yield* ask(api, chat.id)
            assert.strictEqual(version.status, "complete")
            assert.deepStrictEqual((yield* snapshotOf(api, version.id)).agent?.javaScript, expected)
            assert.deepStrictEqual(runs.at(-1)!.javaScript, expected)
          })
        yield* check(record("mixed", "release"))
        yield* account(api, "off")
        yield* check(record("off", "account"))
        yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "JavaScriptMode", mode: "only" } })
        yield* check(record("only", "workshop"))
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })
  })
})

describe("subagents and JavaScript", () => {
  const SPAWN = (fork: boolean) => ({
    call: {
      name: "agent",
      args: { type: "research", task: "List the cards.", name: "cards", ...(fork ? { context: "fork" } : {}) },
      id: "spawn"
    }
  })
  // The account is on JavaScript only by then, so the follow-up goes through a script.
  const FOLLOW = {
    call: {
      name: "run_js",
      args: { code: `return (await tools.message_agent({ agent: "cards", message: "Which is newest?" })).text` },
      id: "msg"
    }
  }

  for (const fork of [false, true])
    it.live(
      `${fork ? "a fork keeps its first run's mode" : "a subagent takes its parent's mode"} when followed up`,
      () => {
        const dataDir = tempDir("javascript-planner")
        return Effect.gen(function* () {
          const mock = yield* mockProvider((request, res) => {
            const messages = (request.body?.["messages"] ?? []) as ReadonlyArray<{ role: string; content?: unknown }>
            const all = JSON.stringify(messages)
            const last = text(messages.at(-1) ?? { role: "user" })
            if (last.includes("List the cards.") || last.includes("Which is newest?"))
              return sse(res, completionChunks(["Two cards."], {}))
            if (!all.includes("Workshop task:")) return sse(res, completionChunks(["Ready."], {}))
            if (messages.at(-1)?.role === "tool") return sse(res, completionChunks(["Done."], {}))
            return sse(res, toolCall(last.includes("follow up") ? FOLLOW.call : SPAWN(fork).call, {}))
          })
          const api = yield* client()
          yield* generateReply(api, {
            connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
            model: {}
          })
          const chat = yield* api.CreateWorkshop({})
          const ask = (content: string) =>
            Effect.gen(function* () {
              const events: Array<ChatEvent> = []
              yield* api.SubscribeChat({ chatId: chat.id }).pipe(
                Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
                Effect.forkScoped
              )
              yield* eventually(() => events.length > 0)
              const versionId = yield* task(api, chat, content)
              yield* eventually(() => finished(events, versionId) !== undefined)
              assert.strictEqual(finished(events, versionId)!.status, "complete")
            })
          const modes = () => childSnapshots(dataDir, "subagent").map((s) => s.agent?.javaScript)
          yield* ask("start one")
          assert.deepStrictEqual(modes(), [record("mixed", "release")])
          yield* account(api, "only")
          yield* ask("follow up")
          assert.deepStrictEqual(modes(), [
            record("mixed", "release"),
            fork ? record("mixed", "release") : record("only", "account")
          ])
        }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
      }
    )

  it.live("a subagent resumed with its reply keeps the mode it started with", () => {
    const dataDir = tempDir("javascript-planner")
    return Effect.gen(function* () {
      const flow = scripted({
        parent: (messages) => (messages.some((m) => m.role === "tool") ? "Done." : SPAWN(false)),
        child: (messages) =>
          messages.some((m) => m.role === "tool")
            ? "Two cards."
            : { call: { name: "list_library", args: { kind: "card" }, id: "child-list" } }
      })
      flow.holdChild(1)
      const { api, chat, events, mock } = yield* workshop(flow.handler)
      const versionId = yield* task(api, chat, "look")
      yield* eventually(() => flow.isHeld())
      yield* api.StopGeneration({ versionId })
      yield* eventually(() => finished(events, versionId) !== undefined)
      flow.holdChild(null)
      yield* account(api, "off")
      const sent = children(mock.requests()).length
      const resumed = yield* resumeWorkshop(api, chat, versionId)
      yield* eventually(() => finished(events, resumed)?.status === "complete")
      assert.isAbove(children(mock.requests()).length, sent)
      assert.isAtLeast((yield* childRollouts(dataDir)).length, 1)
      assert.deepStrictEqual((yield* snapshotOf(api, resumed)).agent?.javaScript, record("mixed", "release"))
      for (const snapshot of childSnapshots(dataDir, "subagent"))
        assert.deepStrictEqual(snapshot.agent?.javaScript, record("mixed", "release"))
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("a frozen JavaScript record", () => {
  const mixed = record("mixed", "account")
  const refusal = (plan: ReturnType<typeof resumedJavaScript>) => (plan?._tag === "Refused" ? plan.message : undefined)

  const inheritsNothing = { chat: {}, defaults: {}, hasTools: true }

  it("goes on only as it was, and says why it can't", () => {
    assert.isUndefined(resumedJavaScript(undefined, { available: true }))
    assert.isUndefined(resumedJavaScript(null, { available: false }))
    // What a later step adds comes back whole.
    const wired = { ...mixed, catalog: ["roll_dice"] }
    assert.deepStrictEqual(resumedJavaScript(wired, { available: true }), { _tag: "Run", javaScript: wired } as never)
    assert.strictEqual(resumedJavaScript(record("off", "chat"), { available: false })?._tag, "Run")
    assert.include(refusal(resumedJavaScript(mixed, { available: false })), "aren't available on this server now")
    const why = { available: false, unavailable: "Synthetic reason" }
    assert.match(refusal(resumedJavaScript(mixed, why))!, /^Synthetic reason\. This reply started with JavaScript/)
    assert.include(
      refusal(planStageJavaScript({ ...why, ...inheritsNothing, stage: { javaScript: "only" } })),
      why.unavailable
    )
    assert.include(
      refusal(planWorkshopJavaScript({ ...why, chat: { javaScript: "only" }, defaults: {} })),
      why.unavailable
    )
    assert.include(refusal(refusedStageChoice({ javaScript: "mixed" }, why)), why.unavailable)
    assert.include(refusal(resumedJavaScript({ ...mixed, apiVersion: 2 }, { available: true })), "another version")
    assert.include(
      refusal(resumedJavaScript({ ...mixed, apiVersion: undefined }, { available: true })),
      "another version"
    )
    for (const damaged of [{}, { mode: "sometimes" }, "mixed"])
      assert.include(refusal(resumedJavaScript(damaged, { available: true })), "couldn't be read")
  })

  it("passes a child its parent's mode, never the parent's own offer", () => {
    assert.deepStrictEqual(childJavaScript({ ...mixed, catalog: ["roll_dice"] } as RunJavaScript), mixed)
    assert.isUndefined(childJavaScript(undefined))
    assert.deepStrictEqual(freezeJavaScript({ javaScript: undefined, tools: [], offered: [] }), {})
    const only = record("only", "account")
    assert.deepStrictEqual(priorChildJavaScript({ parent: only, frozen: mixed, keep: false }), {
      _tag: "Run",
      javaScript: only
    })
    assert.deepStrictEqual(priorChildJavaScript({ parent: only, frozen: mixed, keep: true }), {
      _tag: "Run",
      javaScript: mixed
    })
    // One from before the feature stays without it under a parent that uses it.
    assert.isUndefined(priorChildJavaScript({ parent: only, frozen: undefined, keep: true }))
    for (const parent of [undefined, record("off", "chat")])
      assert.include(refusal(priorChildJavaScript({ parent, frozen: mixed, keep: true })), "this reply doesn't use")
  })

  it("never says the account chose what couldn't be read", () => {
    const unread = { chat: { javaScriptFollowsAccount: true }, defaults: null } as const
    const inherits = { ...unread, stage: {}, hasTools: true }
    for (const planned of [
      planStageJavaScript({ ...inherits, available: false }),
      planWorkshopJavaScript({ ...unread, available: false })
    ])
      assert.deepStrictEqual(planned, { _tag: "Run", javaScript: record("off", "unread") })
    const refused = planStageJavaScript({ ...inherits, available: true })
    assert.isTrue(refused._tag === "Refused" && refused.reason === "unread")
    // Where the default decides nothing, not reading it says nothing.
    for (const [input, source] of [
      [{ ...inherits, chat: {} }, "chat"],
      [{ ...inherits, hasTools: false }, "no_tools"],
      [{ ...inherits, stage: { javaScript: "off" } }, "stage"]
    ] as const)
      assert.deepStrictEqual(planStageJavaScript({ ...input, available: false }), {
        _tag: "Run",
        javaScript: record("off", source)
      })
  })

  it("is null for a stage still to be planned, which is not the same as having none", () => {
    const marks = unresolvedStageJavaScript([{ id: "kept" }, { id: "again" }, { id: "old" }], (id) => id === "kept")
    assert.deepStrictEqual(marks, { again: null, old: null })
    const saved = savedStageJavaScript({ kept: mixed, again: mixed }, { javaScript: marks })
    assert.deepStrictEqual(saved, { kept: mixed, again: null, old: null })
    const off = record("off", "chat")
    assert.deepStrictEqual(changedStageJavaScript(saved, new Map([["again", off]])), { again: off })
  })

  it("saves a rerun's stages only where they differ", () => {
    const off = record("off", "chat")
    const now = new Map([
      ["same", mixed],
      ["changed", mixed],
      ["old", off],
      ["oldUses", mixed]
    ])
    assert.deepStrictEqual(changedStageJavaScript({ same: { ...mixed }, changed: off }, now), {
      changed: mixed,
      oldUses: mixed
    })
    assert.isEmpty(changedStageJavaScript(undefined, new Map([["a", off]])))
  })
})
