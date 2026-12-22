// The outer `run_js` call as a saved run's step (spec/JAVASCRIPT.md §§3, 7, 10): its label, an edit
// of its code and carrying on from it, all by the definition the actor froze. Real saved runs, their
// journal included, against a loopback provider. Synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import type { SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { Tool } from "@earendil-works/pi-ai"
import { Effect, Layer, Option } from "effect"
import { javaScriptCatalog, NATIVE_TOOLS, RUN_JS } from "../src/agent/javascript/catalog.ts"
import { stageRecord, withRunJs } from "../src/agent/javascript/frozenTools.ts"
import { javaScriptTool } from "../src/agent/javascript/runTool.ts"
import { freezeJavaScript, wireOffer } from "../src/agent/javascript/wireOffer.ts"
import { planStepResume, type StepEdit, StepNotResumable } from "../src/agent/resume.ts"
import { scriptJournal } from "../src/agent/scriptJournal.ts"
import { joinStages, stagedStep } from "../src/agent/stageResume.ts"
import { type FrozenTool, frozenTool } from "../src/agent/tools.ts"
import { type CompletedStageResult, sliceTranscriptStages, stageBoundaryMessage } from "../src/agent/workflowEngine.ts"
import * as ContextGenerator from "../src/chat/ContextGenerator.ts"
import { SidecarRunner } from "../src/chat/SidecarRunner.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { ExecutionRegistry, toolForKind } from "../src/execution.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { completionChunks, json, sse } from "./support/mockProvider.ts"
import { type Api, mockProvider, scripted, task, toolCall, toolsDone, workshop } from "./support/subagentFlow.ts"
import { tempDir } from "./support/tempDir.ts"

const ROLL: FrozenTool = {
  name: "roll_dice",
  label: "Rolled dice",
  description: "Roll dice.",
  parameters: { type: "object", properties: { expression: { type: "string" } }, required: ["expression"] },
  effect: "read"
}
/** What a plugin's own tool of that name looked like before the app had one. */
const PLUGIN: FrozenTool = { ...ROLL, name: RUN_JS, label: "Plugin script", description: "Runs a plugin's script." }

/** A run's record with all a planner freezes in it, for these direct tools. */
const planned = (mode: "mixed" | "only", offered: ReadonlyArray<FrozenTool>) => {
  const work = offered.filter((tool) => !NATIVE_TOOLS.has(tool.name)).map(({ deferred: _deferred, ...tool }) => tool)
  const catalog = javaScriptCatalog({ tools: work })
  const direct = offered.map(({ name, description, parameters }) => ({ name, description, parameters }) as Tool)
  const wire = freezeJavaScript({ mode, catalog, direct })!
  const { native, ...offer } = wireOffer({ direct, deferred: [], dispatch: false, javaScript: wire })
  return JSON.parse(
    JSON.stringify({
      mode,
      source: "stage",
      apiVersion: 1,
      wire,
      offer: { ...offer, native: native && [...native] },
      loading: null,
      catalog: { tools: work, images: false, scratch: false },
      functions: null,
      libraryVersion: catalog.libraryVersion,
      offered,
      cardSkills: []
    })
  ) as { readonly wire: { readonly tool: FrozenTool } }
}

const call = (id: string, name: string, args: Record<string, unknown> = {}) =>
  ({
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: args }],
    stopReason: "toolUse",
    timestamp: 0
  }) as unknown as AgentMessage
const answered = (id: string, name: string, text = "ok") =>
  ({
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 0
  }) as unknown as AgentMessage
const script = (id: string, code: string) => [call(id, RUN_JS, { code }), answered(id, RUN_JS)]
const boundary = (stageId: string) => stageBoundaryMessage({ stageId, stageName: stageId, kind: "stage" })
const code = (text: string): StepEdit => ({ kind: "arguments", arguments: { code: text } })

const BAD = "The arguments don't fit this tool's parameters."
const MISSING = "That tool wasn't offered to this reply."
const REPEAT = "That cut could repeat a tool call. Choose a step after its result."
/** Each doesn't fit `{code: string}` as written. */
const MISFITS: ReadonlyArray<Record<string, unknown>> = [{}, { code: 1 }, { code: "return 1", timeout: 5 }]

const said = (plan: unknown) => (plan instanceof StepNotResumable ? plan.message : plan)

describe("the run_js an actor froze", () => {
  it("stands beside the actor's own tools only where its record holds one", () => {
    const tools = [ROLL]
    const record = planned("mixed", tools)
    assert.deepStrictEqual(
      withRunJs(tools, record).map((t) => t.label),
      ["Rolled dice", "Ran JavaScript"]
    )
    assert.lengthOf(tools, 1)
    for (const none of [
      undefined,
      null,
      "mixed",
      { mode: "mixed", source: "stage", apiVersion: 1 },
      { ...record, mode: "off" },
      { ...record, mode: "only" },
      { ...record, wire: { ...record.wire, tool: ROLL } },
      { ...record, wire: { ...record.wire, tool: { ...record.wire.tool, parameters: null } } }
    ])
      assert.strictEqual(withRunJs(tools, none), tools)
  })

  it("leaves a plugin's run_js to the actors that had it", () => {
    const union = [PLUGIN, ROLL]
    assert.strictEqual(withRunJs(union, { mode: "off", source: "chat", apiVersion: 1 }), union)
    assert.deepStrictEqual(
      withRunJs(union, planned("only", [ROLL])).map((t) => t.label),
      ["Rolled dice", "Ran JavaScript"]
    )
  })

  it("finds a stage's record by its exact id", () => {
    const records = { gm: 1, idle: null }
    assert.deepStrictEqual(
      ["gm", "idle", "GM", "constructor", "__proto__"].map((id) => stageRecord(records, id)),
      [1, null, undefined, undefined, undefined]
    )
    assert.isUndefined(stageRecord(undefined, "gm"))
  })
})

describe("a run_js step's plan", () => {
  const transcript = JSON.stringify([
    { role: "rpRequest", timestamp: 0 },
    ...script("one", "return 1"),
    {
      ...call("two", RUN_JS, { code: "return 2" }),
      content: [
        { type: "toolCall", id: "two", name: RUN_JS, arguments: { code: "return 2" } },
        { type: "toolCall", id: "roll", name: "roll_dice", arguments: { expression: "1d6" } }
      ]
    },
    answered("two", RUN_JS),
    answered("roll", "roll_dice")
  ])
  const plan = (step: number, edit: StepEdit | undefined, record: unknown = planned("mixed", [ROLL])) =>
    planStepResume(transcript, withRunJs([ROLL], record), step, edit, "edited")

  it("runs edited code under a new id, without what followed", () => {
    const cut = plan(1, code("return 3"))
    if (cut instanceof StepNotResumable) return assert.fail(cut.message)
    assert.deepStrictEqual(cut.keptCalls, ["one"])
    const last = cut.transcript.at(-1)!
    assert.deepStrictEqual(last.role === "assistant" && last.content, [
      { type: "toolCall", id: "edited", name: RUN_JS, arguments: { code: "return 3" } }
    ])
  })

  it("carries on after the outer script, and runs the turn's later calls again", () => {
    const cut = plan(1, undefined)
    if (cut instanceof StepNotResumable) return assert.fail(cut.message)
    assert.deepStrictEqual([cut.policy, cut.keptCalls], ["rerun", ["one", "two"]])
  })

  it("refuses code that doesn't fit the definition as written, and any without one", () => {
    for (const args of MISFITS) assert.strictEqual(said(plan(1, { kind: "arguments", arguments: args })), BAD)
    assert.strictEqual(said(plan(1, code("return 3"), { mode: "off", source: "chat", apiVersion: 1 })), MISSING)
  })

  it("goes by the record of the stage the step is in, though stages share call ids", () => {
    const records: Record<string, unknown> = { scout: null, gm: planned("mixed", [ROLL]) }
    const staged = (stages: ReadonlyArray<string>, step: number, edit?: StepEdit) =>
      stagedStep({
        transcript: JSON.stringify(stages.flatMap((id) => [boundary(id), ...script("outer", `return "${id}"`)])),
        tools: (id) => withRunJs([ROLL], stageRecord(records, id)),
        stageId: stages.at(-1),
        step,
        edit,
        versionId: "synthetic",
        newCallId: "edited",
        signed: true
      })
    const cut = staged(["scout", "gm"], 0)
    if (cut instanceof StepNotResumable) return assert.fail(cut.message)
    assert.deepStrictEqual([cut.stageId, cut.plan.keptCalls], ["gm", ["outer"]])
    // Valid code is held back by the rule for every tool of a stage, the rest by its definition.
    assert.strictEqual(said(staged(["scout", "gm"], 0, code("return 3"))), REPEAT)
    assert.strictEqual(said(staged(["scout", "gm"], 0, { kind: "arguments", arguments: { code: 1 } })), BAD)
    assert.strictEqual(said(staged(["gm", "scout"], 0, code("return 3"))), MISSING)
  })
})

/** The slot's, which each new version is checked against. */
const rowVersion = (userId: UserId, slotId: SlotId) =>
  Effect.gen(function* () {
    return (yield* (yield* Reader).GetSlot({ userId, slotId })).entry.rowVersion
  })
const swipes = (dataDir: string) =>
  Effect.map(
    fixtureSql(dataDir, [{ sql: "SELECT count(*) AS n FROM version_records" }], { readOnly: true }),
    ([rows]) => rows![0]!["n"] as number
  )
/** Its scripts by receipt, each with how its calls ended. */
const scriptsOf = (userId: UserId, versionId: VersionId) =>
  Effect.gen(function* () {
    const reader = yield* Reader
    const { rolloutId } = yield* reader.RolloutMaterial({ userId, versionId })
    const scripts = yield* reader.RolloutScripts({ userId, rolloutId })
    return Object.fromEntries(scripts.map((s) => [s.receiptId, s.calls.map((c) => `${c.tool} ${c.status}`)]))
  })
const labels = (api: Api, versionId: VersionId) =>
  Effect.map(api.GetRolloutSteps({ versionId }), (steps) =>
    steps.flatMap((s) => (s.kind === "tool" ? [[s.stage?.id ?? "-", s.id, s.label]] : []))
  )

/**
 * A finished workshop reply that ran two scripts, saved as a planner saves it: `run_js` is in its
 * JavaScript record and not among its tools. Sessions here take it from the registry.
 */
const finishedReply = (mode: "mixed" | "only") =>
  Effect.gen(function* () {
    const registry = yield* ExecutionRegistry
    const resolve = (name: string) => toolForKind(registry, "workshop", name)
    yield* registry.rolloutTools.register(
      javaScriptTool({
        config: { memoryMb: 256, totalMemoryMb: 4096, activeSeconds: 15 },
        catalog: javaScriptCatalog({ tools: [frozenTool(resolve("list_library")!)] }),
        reader: yield* Reader,
        writer: yield* Writer,
        scope: null,
        resolve
      })
    )
    const planner = registry.orchestrationModes.get("workshop")!
    yield* registry.orchestrationModes.register({
      ...planner,
      plan: (input) => {
        const plan = planner.plan(input)
        return { ...plan, tools: [...plan.tools, RUN_JS] }
      }
    })
    const writer = (yield* Writer) as { StartRollout: Writer["Service"]["StartRollout"] }
    const original = writer.StartRollout
    writer.StartRollout = ((input: Parameters<typeof original>[0]) => {
      const snapshot = JSON.parse(input.snapshot) as { agent?: { tools?: ReadonlyArray<FrozenTool> } }
      const tools = snapshot.agent?.tools?.filter((tool) => tool.name !== RUN_JS)
      if (!tools) return original(input)
      const agent = { ...snapshot.agent, tools, javaScript: planned(mode, tools) }
      return original({ ...input, snapshot: JSON.stringify({ ...snapshot, agent }) })
    }) as typeof original

    const LIST = `await tools.list_library({ kind: "card" }); return`
    const flow = yield* workshop(
      scripted({
        parent: (messages) => {
          const id = ["one", "two"][toolsDone(messages)]
          return id ? { call: { name: RUN_JS, args: { code: `${LIST} "${id}"` }, id } } : "Done."
        },
        child: () => ""
      }).handler
    )
    const { api, chat, events } = flow
    yield* api.ChangeCast({
      chatId: chat.id,
      forkId: chat.currentForkId,
      slotId: chat.activeLeafSlotId,
      change: { _tag: "JavaScriptMode", mode: "off" }
    })
    const versionId = yield* task(api, chat, "list the cards twice")
    yield* eventually(() => finished(events, versionId) !== undefined)
    assert.strictEqual(finished(events, versionId)!.status, "complete")
    const userId = (yield* api.Whoami()).id as UserId
    return { api, events, versionId, slotId: finished(events, versionId)!.slotId, userId }
  })

describe("a saved reply's run_js steps", () => {
  for (const mode of ["mixed", "only"] as const)
    it.live(`keep their label, and take edits and cuts whole (${mode})`, () => {
      const config = testConfig({ javaScriptTools: true })
      return Effect.gen(function* () {
        const { api, events, versionId, slotId, userId } = yield* finishedReply(mode)
        const reader = yield* Reader
        const listed = ["list_library completed"]
        assert.deepStrictEqual(yield* scriptsOf(userId, versionId), { one: listed, two: listed })
        assert.deepStrictEqual(yield* labels(api, versionId), [
          ["-", "one", "Ran JavaScript"],
          ["-", "two", "Ran JavaScript"]
        ])
        const inspected = yield* api.GetRunTranscript({ versionId })
        assert.lengthOf(
          inspected.tools.filter((t) => t.name === RUN_JS),
          1
        )

        const steps = yield* api.GetRolloutSteps({ versionId })
        const from = (id: string, edit?: StepEdit) =>
          Effect.gen(function* () {
            return yield* api.ResumeFromStep({
              versionId,
              step: steps.findIndex((s) => s.kind === "tool" && s.id === id),
              ...(edit ? { edit } : {}),
              expectedRowVersion: yield* rowVersion(userId, slotId)
            })
          })
        const carried = (id: string, edit?: StepEdit) =>
          Effect.gen(function* () {
            const { version } = yield* from(id, edit)
            yield* eventually(() => finished(events, version.id) !== undefined)
            const material = yield* reader.RolloutMaterial({ userId, versionId: version.id })
            const turns = (JSON.parse(material.transcript!) as Array<AgentMessage>).flatMap((m) =>
              m.role === "assistant" ? m.content.flatMap((p) => (p.type === "toolCall" ? [p] : [])) : []
            )
            // The run goes on with the record it had, and still has no such tool of its own.
            const { agent } = JSON.parse(material.snapshot) as {
              agent: { tools: ReadonlyArray<FrozenTool>; javaScript: { wire?: unknown } }
            }
            assert.notInclude(
              agent.tools.map((t) => t.name),
              RUN_JS
            )
            assert.property(agent.javaScript, "wire")
            return { version, turns, scripts: yield* scriptsOf(userId, version.id) }
          })

        const count = yield* swipes(config.dataDir)
        for (const args of MISFITS) {
          const refused = yield* Effect.flip(from("two", { kind: "arguments", arguments: args }))
          assert.deepInclude(refused, { _tag: "NotResumable", message: BAD })
        }
        const stale = yield* Effect.flip(
          api.ResumeFromStep({ versionId, step: 0, edit: code("return 3"), expectedRowVersion: -1 })
        )
        assert.notStrictEqual(stale._tag, "NotResumable")
        assert.strictEqual(yield* swipes(config.dataDir), count, "a refused edit makes no version")

        // The first script stays whole with its call. The edited one is new work under a new id.
        const edited = yield* carried("two", code("return 3"))
        assert.strictEqual(edited.turns[0]!.id, "one")
        assert.notInclude(["one", "two"], edited.turns[1]!.id)
        assert.deepStrictEqual(edited.turns[1]!.arguments, { code: "return 3" })
        assert.deepStrictEqual(edited.scripts["one"], listed)
        assert.notProperty(edited.scripts, "two")
        assert.deepStrictEqual(
          (yield* labels(api, edited.version.id)).map(([, , label]) => label),
          ["Ran JavaScript", "Ran JavaScript"]
        )

        // Carried on after the first: it isn't run again, and the second one's record stays behind.
        const cut = yield* carried("one")
        assert.deepStrictEqual(cut.scripts["one"], listed)
        const again = yield* carried("two", { kind: "result", text: "Edited result." })
        assert.deepStrictEqual(again.scripts, { one: listed, two: listed })
        assert.deepStrictEqual(yield* scriptsOf(userId, versionId), { one: listed, two: listed })
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    })

  it.live("can't be edited once the server no longer runs scripts, though they can still be read", () => {
    const dataDir = tempDir("javascript-step-edits")
    return Effect.gen(function* () {
      const { versionId, slotId } = yield* finishedReply("mixed").pipe(
        Effect.scoped,
        Effect.provide(serverLayer(testConfig({ dataDir, javaScriptTools: true })))
      )
      yield* Effect.gen(function* () {
        const api = yield* client()
        const userId = (yield* api.Whoami()).id as UserId
        const count = yield* swipes(dataDir)
        for (const edit of [undefined, code("return 3")]) {
          const refused = yield* Effect.flip(
            api.ResumeFromStep({
              versionId,
              step: 0,
              ...(edit ? { edit } : {}),
              expectedRowVersion: yield* rowVersion(userId, slotId)
            })
          )
          assert.strictEqual(refused._tag, "NotResumable")
          assert.include(refused.message, "This reply started with JavaScript")
        }
        assert.strictEqual(yield* swipes(dataDir), count)
        assert.deepStrictEqual((yield* labels(api, versionId))[0], ["-", "one", "Ran JavaScript"])
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig({ dataDir, javaScriptTools: false }))))
    })
  })
})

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

describe("a workflow's run_js steps", () => {
  it.live("belong to the stage that froze them, in saved turns, background attempts and Resume", () => {
    const config = testConfig({ javaScriptTools: true })
    return Effect.gen(function* () {
      const control = { failing: true }
      const mock = yield* mockProvider((request, res) => {
        if (request.path !== "/v1/chat/completions") return json(res, 404, { error: { message: "No such endpoint" } })
        const body = JSON.stringify(request.body)
        if (body.includes("STAGE_gm") && control.failing)
          return json(res, 400, { error: { message: "Synthetic failure" } })
        return body.includes("STAGE_")
          ? sse(res, toolCall({ name: "finish_stage", args: {}, id: "finish" }, {}))
          : sse(res, completionChunks(["Mira nods."], {}))
      })
      const api = yield* client()
      const workflow = yield* api.CreateWorkflow({
        label: "Synthetic",
        doc: {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
          stages: [
            stage({ id: "scout", builtinTools: ["roll_dice"], javaScript: "off" }),
            stage({ id: "gm", after: ["scout"], builtinTools: ["roll_dice"], javaScript: "mixed" }),
            stage({ id: "reply", after: ["gm"] })
          ]
        }
      })
      const turn = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
        model: { tools: true },
        before: (chat) =>
          api.ChangeCast({
            chatId: chat.id,
            forkId: chat.currentForkId,
            slotId: chat.activeLeafSlotId,
            change: { _tag: "Workflow", ref: workflow.id }
          })
      })
      assert.strictEqual(turn.version.status, "failed")
      const { id: versionId, slotId } = turn.version
      const userId = (yield* api.Whoami()).id as UserId
      const reader = yield* Reader
      const writer = yield* Writer
      const { rolloutId, snapshot, transcript } = yield* reader.SplitSwipeMaterial({ userId, versionId })
      const base = (JSON.parse(snapshot) as { agent: { tools: ReadonlyArray<FrozenTool> } }).agent.tools
      assert.notInclude(
        base.map((t) => t.name),
        RUN_JS
      )

      // The GM's offer is final only as it starts, so its record is saved beside the snapshot.
      const own = base.filter((t) => t.name !== "send_message")
      yield* writer.FreezeStageJavaScript({
        userId,
        rolloutId,
        stages: JSON.stringify({ gm: planned("mixed", own) })
      })
      const [scout] = sliceTranscriptStages(JSON.parse(transcript!) as Array<AgentMessage>)
      assert.strictEqual(scout!.stageId, "scout")
      const save = (gm: ReadonlyArray<ReadonlyArray<AgentMessage>>) =>
        writer.SaveRolloutTranscript({
          userId,
          rolloutId,
          transcript: JSON.stringify(
            joinStages([
              // It made the call up: nothing offered it one.
              { ...scout!, messages: [...script("outer", "return 0"), ...scout!.messages] },
              ...gm.map((messages) => ({ stageId: "gm", stageName: "gm", kind: "stage" as const, messages }))
            ])
          ),
          steps: 3
        })
      const outer = script("outer", "return 1")
      const later = script("later", "return 2")
      const setStatus = (status: string) =>
        fixtureSql(config.dataDir, [{ sql: "UPDATE rollouts SET status=? WHERE id=?", params: [status, rolloutId] }])
      yield* setStatus("running")
      const journal = scriptJournal({ reader, writer, userId, rolloutId, scope: "gm" })
      for (const id of ["outer", "later"]) {
        const { scriptId } = yield* journal.start(id, "return 1")
        const { callId } = yield* journal.issue(scriptId!, { tool: "roll_dice", recovery: "read", args: {} })
        yield* journal.dispatch(scriptId!, callId)
        yield* journal.settle(scriptId!, callId, { status: "completed", output: { text: "4" } })
        yield* journal.finish(scriptId!, { status: "completed", result: { text: "ok", isError: false } })
      }
      yield* setStatus("failed")

      const gmLabels = [
        ["gm", "outer", "Ran JavaScript"],
        ["gm", "later", "Ran JavaScript"]
      ]
      const from = (stageId: string, step: number, edit?: StepEdit) =>
        Effect.gen(function* () {
          return yield* api.ResumeFromStep({
            versionId,
            stageId,
            step,
            ...(edit ? { edit } : {}),
            expectedRowVersion: yield* rowVersion(userId, slotId)
          })
        })
      const refusal = (attempt: ReturnType<typeof from>) => Effect.map(Effect.flip(attempt), (error) => error.message)

      // A stage saved twice in one turn is still named by its record, and never guessed at on Resume.
      yield* save([outer, later])
      assert.deepStrictEqual((yield* labels(api, versionId)).slice(-2), gmLabels)
      assert.include(yield* refusal(from("gm", 0)), "ambiguous")

      yield* save([[...outer, ...later]])
      assert.deepStrictEqual(yield* labels(api, versionId), [
        ["scout", "outer", RUN_JS],
        ["scout", "finish", "Finished stage"],
        ...gmLabels
      ])
      const offered = (stageId: string) =>
        Effect.map(api.GetRunTranscript({ versionId, stageId }), ({ tools }) => tools.map((t) => t.name))
      assert.include(yield* offered("gm"), RUN_JS)
      assert.notInclude(yield* offered("scout"), RUN_JS)

      const count = yield* swipes(config.dataDir)
      assert.include(yield* refusal(from("scout", 0)), "A later stage has already run")
      assert.strictEqual(yield* refusal(from("gm", 1, code("return 3"))), REPEAT)
      assert.strictEqual(yield* refusal(from("gm", 1, { kind: "arguments", arguments: { code: 1 } })), BAD)
      assert.strictEqual(yield* refusal(from("gm", 0)), REPEAT, "the later script would run again")
      assert.strictEqual(yield* swipes(config.dataDir), count)

      control.failing = false
      const carried = yield* from("gm", 1)
      yield* eventually(() => finished(turn.events, carried.version.id) !== undefined)
      const after = yield* reader.SplitSwipeMaterial({ userId, versionId: carried.version.id })
      const kept = yield* reader.RolloutScripts({ userId, rolloutId: after.rolloutId })
      assert.deepStrictEqual(
        kept.map((s) => [s.scope, s.receiptId, s.calls.map((c) => c.status)]),
        [
          ["gm", "gm:outer", ["completed"]],
          ["gm", "gm:later", ["completed"]]
        ]
      )
      const saved = JSON.parse(after.sentContext!) as { javaScript: Record<string, unknown> }
      assert.deepNestedPropertyVal(saved, "javaScript.gm.wire.tool.name", RUN_JS)
      assert.deepStrictEqual(
        (yield* labels(api, carried.version.id)).filter(([, id]) => id === "outer" || id === "later"),
        [["scout", "outer", RUN_JS], ...gmLabels]
      )

      // Attempts of one background stage: the newest is shown, by its own record alone.
      const attempt = (javaScript: unknown) =>
        Effect.gen(function* () {
          const id = uuidv7()
          yield* writer.StartSidecarRollout({
            userId,
            parentRolloutId: rolloutId,
            rolloutId: id,
            connectionId: turn.connection.id,
            modelId: turn.model.id,
            snapshot: JSON.stringify({ sidecar: { versionId, stageId: "gm" }, agent: { tools: [ROLL], javaScript } }),
            mode: "default",
            versionId,
            stageId: "gm"
          })
          yield* writer.SaveRolloutTranscript({
            userId,
            rolloutId: id,
            transcript: JSON.stringify([{ role: "rpRequest", timestamp: 0 }, ...script("outer", "return 5")]),
            steps: 1
          })
          const last = (yield* labels(api, versionId)).at(-1)!
          const { tools } = yield* api.GetRunTranscript({ versionId, phase: "sidecar", stageId: "gm" })
          return [last[2], tools.map((t) => t.name)]
        })
      assert.deepStrictEqual(yield* attempt({ mode: "off", source: "stage", apiVersion: 1 }), [RUN_JS, ["roll_dice"]])
      assert.deepStrictEqual(yield* attempt(planned("mixed", [ROLL])), ["Ran JavaScript", ["roll_dice", RUN_JS]])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})

/** A run's saved request as a planner's compact columns keep it: the settings of its record, not the plan. */
const settingsOnly = (snapshot: Record<string, unknown>) => {
  const agent = snapshot["agent"] as Record<string, unknown> | undefined
  const { mode, source, apiVersion } = (agent?.["javaScript"] ?? {}) as Record<string, unknown>
  return { ...snapshot, agent: { ...agent, javaScript: { mode, source, apiVersion } } }
}
/** A snapshot is frozen once written, except to a fixture that stands for another saved run. */
const UNFROZEN = { sql: "DROP TRIGGER IF EXISTS rollout_snapshot_frozen" }
/** Writes a run's saved payload whole, with metadata that holds no definition of `run_js`. */
const savePayload = (
  dataDir: string,
  rolloutId: string,
  payload: {
    readonly snapshot: Record<string, unknown>
    readonly sent?: Record<string, unknown>
    readonly transcript: ReadonlyArray<AgentMessage>
  }
) => {
  const sent = payload.sent ? JSON.stringify(payload.sent) : null
  return fixtureSql(dataDir, [
    UNFROZEN,
    {
      sql: `UPDATE rollout_payloads SET context_snapshot_json=?, context_snapshot_blob=NULL, snapshot_meta_json=?,
        sent_context_json=?, sent_context_blob=NULL, sent_meta_json=?, transcript_json=? WHERE rollout_id=?`,
      params: [
        JSON.stringify(payload.snapshot),
        JSON.stringify(settingsOnly(payload.snapshot)),
        sent,
        sent,
        JSON.stringify(payload.transcript),
        rolloutId
      ]
    }
  ])
}
const kickoff = { role: "rpRequest", timestamp: 0 } as unknown as AgentMessage
const prose = {
  role: "assistant",
  content: [{ type: "text", text: "Mira nods." }],
  stopReason: "stop",
  timestamp: 0
} as unknown as AgentMessage

describe("where else a saved run_js step shows", () => {
  /** A plain reply, whose saved run each case then replaces. */
  const plainReply = Effect.gen(function* () {
    const mock = yield* mockProvider((_request, res) => sse(res, completionChunks(["Mira nods."], {})))
    const api = yield* client()
    const turn = yield* generateReply(api, {
      connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
      model: { tools: true }
    })
    const userId = (yield* api.Whoami()).id as UserId
    const { rolloutId } = yield* (yield* Reader).SplitSwipeMaterial({ userId, versionId: turn.version.id })
    /** The tool rows an agent's history shows for this turn. */
    const history = (stageId: string) =>
      Effect.map(api.ReadAgentHistory({ chatId: turn.chat.id, stageId, range: { _tag: "Bottom" } }), ({ turns }) =>
        turns.at(-1)!.events.flatMap((e) => (e.kind === "tool" ? [e.title] : []))
      )
    return { api, turn, userId, rolloutId, versionId: turn.version.id, history }
  })
  const record = planned("mixed", [ROLL])
  const stages = {
    scout: { stageId: "scout", stageName: "Scout", stageKind: "stage", phase: "prep" },
    gm: { stageId: "gm", stageName: "Gm", stageKind: "stage", phase: "prep" }
  }
  const part = (stageId: string, kind: "reply" | "stage", ...messages: ReadonlyArray<AgentMessage>) => ({
    stageId,
    stageName: stageId,
    kind,
    messages
  })

  it.live("names it in agent history by the record of the stage or background run it's in", () => {
    const config = testConfig({ javaScriptTools: true })
    return Effect.gen(function* () {
      const { api, turn, userId, rolloutId, versionId, history } = yield* plainReply
      // A combined turn: the scout made its call up, and Reply is stored under its own stage id.
      yield* savePayload(config.dataDir, rolloutId, {
        snapshot: {
          agent: { tools: [ROLL] },
          workflow: { javaScript: { scout: null, gm: null, mira_writer: record } }
        },
        sent: { javaScript: { gm: record } },
        transcript: joinStages([
          part("scout", "stage", ...script("outer", "return 0")),
          part("gm", "stage", ...script("outer", "return 1")),
          part("mira_writer", "reply", ...script("outer", "return 2"), prose)
        ])
      })
      assert.deepStrictEqual(yield* history("scout"), ["run_js “return 0”"])
      assert.deepStrictEqual(yield* history("gm"), ["Ran JavaScript “return 1”"])
      assert.deepStrictEqual(yield* history(""), ["Ran JavaScript “return 2”"])
      const event = yield* api.ReadAgentHistoryEvent({
        chatId: turn.chat.id,
        stageId: "gm",
        slotId: turn.version.slotId,
        versionId,
        eventId: "call:outer"
      })
      assert.deepStrictEqual(event, { text: "ok", args: JSON.stringify({ code: "return 1" }, null, 2) })

      // A background attempt's is its own, whatever the turn froze for that stage.
      const writer = yield* Writer
      const attempt = (javaScript: Record<string, unknown>) =>
        Effect.gen(function* () {
          const id = uuidv7()
          const snapshot = { sidecar: { versionId, stageId: "ledger" }, agent: { tools: [ROLL], javaScript } }
          yield* writer.StartSidecarRollout({
            userId,
            parentRolloutId: rolloutId,
            rolloutId: id,
            connectionId: turn.connection.id,
            modelId: turn.model.id,
            snapshot: JSON.stringify(snapshot),
            mode: "default",
            versionId,
            stageId: "ledger"
          })
          yield* savePayload(config.dataDir, id, { snapshot, transcript: [kickoff, ...script("outer", "return 5")] })
          return [yield* history("ledger"), (yield* labels(api, versionId)).at(-1)]
        })
      assert.deepStrictEqual(yield* attempt({ mode: "off", source: "stage", apiVersion: 1 }), [
        ["run_js “return 5”"],
        ["ledger", "outer", RUN_JS]
      ])
      assert.deepStrictEqual(yield* attempt(record), [
        ["Ran JavaScript “return 5”"],
        ["ledger", "outer", "Ran JavaScript"]
      ])

      // A reply that marks no stages has only its run's own.
      yield* savePayload(config.dataDir, rolloutId, {
        snapshot: { agent: { tools: [ROLL], javaScript: record } },
        transcript: [kickoff, ...script("outer", "return 3"), prose]
      })
      assert.deepStrictEqual(yield* history(""), ["Ran JavaScript “return 3”"])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("is offered in the inspector only where every turn shown shares one record", () => {
    const config = testConfig({ javaScriptTools: true })
    return Effect.gen(function* () {
      const { api, rolloutId, versionId } = yield* plainReply
      /** The tools the inspector lists, and whether each turn could still call one. */
      const inspect = (transcript: ReadonlyArray<AgentMessage>, sent?: Record<string, unknown>, phase?: "prep") =>
        Effect.gen(function* () {
          yield* savePayload(config.dataDir, rolloutId, {
            // The run's own record is its reply's, and it has no other tool.
            snapshot: {
              agent: { tools: [], javaScript: record },
              workflow: { javaScript: { scout: null, gm: record, reply: record } }
            },
            ...(sent ? { sent } : {}),
            transcript
          })
          const { tools, entries } = yield* api.GetRunTranscript({ versionId, ...(phase ? { phase } : {}) })
          return [tools.map((t) => t.name), entries.flatMap((e) => (e.role === "assistant" ? [e.toolsOffered] : []))]
        })
      const scout = part("scout", "stage", ...script("outer", "return 0"))
      const gm = part("gm", "stage", ...script("outer", "return 1"))
      const both = joinStages([scout, gm])
      const sent = { stages, stageOrder: ["scout", "gm"] }
      const none = [[], [false, false]]
      const own = [[RUN_JS], [true]]
      assert.deepStrictEqual(yield* inspect(both), none, "no stage was recorded as sent")
      assert.deepStrictEqual(yield* inspect(both, sent), none, "stages without a reply")
      assert.deepStrictEqual(yield* inspect(both, sent, "prep"), none, "a phase of two stages")
      for (const [capture, phase] of [
        [undefined, undefined],
        [sent, undefined],
        [sent, "prep"]
      ] as const) {
        assert.deepStrictEqual(yield* inspect(joinStages([gm]), capture, phase), own)
        assert.deepStrictEqual(yield* inspect(joinStages([scout]), capture, phase), [[], [false]])
      }
      assert.deepStrictEqual(yield* inspect([kickoff, ...script("outer", "return 2")]), own, "an ordinary run")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("shows a subagent's in its row, its tools and its turns", () => {
    const config = testConfig({ javaScriptTools: true })
    return Effect.gen(function* () {
      const { api, turn, userId, rolloutId, versionId } = yield* plainReply
      const writer = yield* Writer
      const callIds = ["alone", "forked", "off"]
      yield* savePayload(config.dataDir, rolloutId, {
        snapshot: { agent: { tools: [ROLL] } },
        transcript: [kickoff, ...callIds.flatMap((id) => [call(id, "agent"), answered(id, "agent")])]
      })
      const status = (value: string) =>
        fixtureSql(config.dataDir, [{ sql: "UPDATE rollouts SET status=? WHERE id=?", params: [value, rolloutId] }])
      yield* status("running")
      const child = (callId: string, snapshot: Record<string, unknown>) =>
        Effect.gen(function* () {
          const id = uuidv7()
          const started = yield* writer.StartSubagent({
            userId,
            parentRolloutId: rolloutId,
            callId,
            rolloutId: id,
            type: "research",
            connectionId: turn.connection.id,
            modelId: turn.model.id,
            snapshot: JSON.stringify(snapshot)
          })
          assert.notProperty(started, "refused")
          yield* savePayload(config.dataDir, id, { snapshot, transcript: [kickoff, ...script("outer", "return 7")] })
          return id
        })
      const only = planned("only", [])
      const ids = {
        alone: yield* child("alone", { subagent: { type: "research" }, agent: { tools: [], javaScript: only } }),
        forked: yield* child("forked", {
          subagent: { type: "research", fork: { wireTools: [], offered: [ROLL] } },
          agent: { tools: [ROLL], javaScript: record }
        }),
        off: yield* child("off", {
          subagent: { type: "research" },
          agent: { tools: [], javaScript: { mode: "off", source: "chat", apiVersion: 1 } }
        })
      }
      yield* status("completed")
      const steps = yield* api.GetRolloutSteps({ versionId })
      const shown = (callId: keyof typeof ids) =>
        Effect.gen(function* () {
          const run = yield* api.GetSubagentRun({ versionId, rolloutId: ids[callId] })
          const row = steps.find((s) => s.kind === "tool" && s.id === callId)
          const inRow = row?.kind === "tool" ? (row.subagent?.steps ?? []) : []
          const named = (list: typeof run.row.steps = []) => list.flatMap((s) => (s.kind === "tool" ? [s.label] : []))
          assert.deepStrictEqual(named(inRow), named(run.row.steps))
          return {
            labels: named(inRow),
            tools: run.tools.map((t) => t.name),
            offered: run.entries.flatMap((e) => (e.role === "assistant" ? [e.toolsOffered] : [])),
            callable: run.javaScript?.callable?.tools.map((t) => t.name),
            refused: run.javaScript?.refused
          }
        })
      const labelled = { labels: ["Ran JavaScript"], offered: [true], refused: undefined }
      assert.deepStrictEqual(yield* shown("alone"), { ...labelled, tools: [RUN_JS], callable: [] })
      assert.deepStrictEqual(yield* shown("forked"), {
        ...labelled,
        tools: ["roll_dice", RUN_JS],
        callable: ["roll_dice"]
      })
      assert.deepStrictEqual(yield* shown("off"), {
        labels: [RUN_JS],
        tools: [],
        offered: [false],
        callable: undefined,
        refused: undefined
      })
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("keeps its label in what a rerun or a Resume shows of the work it kept", () => {
    const config = testConfig({ javaScriptTools: true })
    // What each background stage ended with, as the turn takes it on.
    const outcomes: Array<CompletedStageResult> = []
    const observed = Layer.effectDiscard(
      Effect.map(Effect.serviceOption(SidecarRunner), (found) => {
        const runner = Option.getOrThrow(found) as { launch: SidecarRunner["Service"]["launch"] }
        const { launch } = runner
        runner.launch = (input) =>
          launch({
            ...input,
            onComplete: (outcome) => {
              outcomes.push(outcome)
              return input.onComplete?.(outcome) ?? Effect.void
            }
          })
      })
    ).pipe(Layer.provideMerge(ContextGenerator.layer))
    return Effect.gen(function* () {
      const control = { failing: true }
      const mock = yield* mockProvider((request, res) => {
        const body = JSON.stringify(request.body)
        if (body.includes("STAGE_ledger") && control.failing)
          return json(res, 400, { error: { message: "Synthetic failure" } })
        return body.includes("STAGE_")
          ? sse(res, toolCall({ name: "finish_stage", args: {}, id: "finish" }, {}))
          : sse(res, completionChunks(["Mira nods."], {}))
      })
      const api = yield* client()
      const workflow = yield* api.CreateWorkflow({
        label: "Synthetic",
        doc: {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
          stages: [
            stage({ id: "scout", builtinTools: ["roll_dice"], javaScript: "off" }),
            stage({ id: "gm", after: ["scout"], builtinTools: ["roll_dice"], javaScript: "off" }),
            stage({ id: "reply", after: ["gm"] }),
            stage({ id: "ledger", after: ["reply"], blocking: false, builtinTools: ["roll_dice"], javaScript: "off" })
          ]
        }
      })
      const turn = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
        model: { tools: true },
        before: (chat) =>
          api.ChangeCast({
            chatId: chat.id,
            forkId: chat.currentForkId,
            slotId: chat.activeLeafSlotId,
            change: { _tag: "Workflow", ref: workflow.id }
          })
      })
      assert.strictEqual(turn.version.status, "complete")
      const { id: versionId, slotId } = turn.version
      yield* eventually(() => turn.events.some((e) => e._tag === "Sidecar" && e.status === "failed"))
      control.failing = false
      const userId = (yield* api.Whoami()).id as UserId
      const reader = yield* Reader
      const source = yield* reader.SplitSwipeMaterial({ userId, versionId })

      // Scripts are put into the finished work: the scout's by no definition, the GM's by its record.
      const snapshot = JSON.parse(source.snapshot) as {
        workflow: { javaScript?: Record<string, unknown> }
      } & Record<string, unknown>
      const segments = sliceTranscriptStages(JSON.parse(source.transcript!) as Array<AgentMessage>)
      yield* savePayload(config.dataDir, source.rolloutId, {
        snapshot: {
          ...snapshot,
          workflow: { ...snapshot.workflow, javaScript: { ...snapshot.workflow.javaScript, gm: record } }
        },
        sent: JSON.parse(source.sentContext!) as Record<string, unknown>,
        transcript: joinStages(
          segments.map((s) =>
            s.kind === "reply" ? s : { ...s, messages: [...script(`${s.stageId}-js`, "return 1"), ...s.messages] }
          )
        )
      })
      const background = source.sidecars!.find((s) => s.stageId === "ledger")!
      const [[saved]] = (yield* fixtureSql(
        config.dataDir,
        [
          {
            sql: "SELECT snapshot_meta_json AS meta FROM rollout_payloads WHERE rollout_id=?",
            params: [background.rolloutId]
          }
        ],
        { readOnly: true }
      )) as [[{ meta: string }]]
      const meta = JSON.parse(saved.meta) as { agent: Record<string, unknown> }
      const seed = [
        kickoff,
        ...script("ledger-js", "return 9"),
        call("end", "finish_stage"),
        answered("end", "finish_stage")
      ]
      // It had finished, and only its end was lost: nothing is sent for it again. Its record is in
      // the metadata too, where this read of a stopped background stage takes it from.
      yield* fixtureSql(config.dataDir, [
        UNFROZEN,
        {
          sql: `UPDATE rollout_payloads SET context_snapshot_json=?, context_snapshot_blob=NULL, snapshot_meta_json=NULL,
            transcript_json=? WHERE rollout_id=?`,
          params: [
            JSON.stringify({ ...meta, agent: { ...meta.agent, javaScript: record } }),
            JSON.stringify(seed),
            background.rolloutId
          ]
        }
      ])

      /** The first steps a version's reply shows, before it's read back. */
      const live = (id: VersionId) => {
        const first = turn.events.find((e) => e._tag === "Steps" && e.versionId === id)
        return first?._tag === "Steps"
          ? first.steps.flatMap((s) => (s.kind === "tool" && s.tool === RUN_JS ? [[s.stage?.id, s.label]] : []))
          : undefined
      }
      const kept = [
        ["scout", RUN_JS],
        ["gm", "Ran JavaScript"]
      ]

      const resumed = yield* api.ResumeVersion({ versionId, expectedRowVersion: yield* rowVersion(userId, slotId) })
      yield* eventually(() => finished(turn.events, resumed.version.id) !== undefined && outcomes.length > 0)
      assert.deepStrictEqual(live(resumed.version.id), kept)
      assert.deepStrictEqual(
        outcomes[0]!.steps.flatMap((s) => (s.kind === "tool" && s.tool === RUN_JS ? [s.label] : [])),
        ["Ran JavaScript"]
      )

      const again = yield* api.SplitSwipe({
        versionId,
        expectedRowVersion: yield* rowVersion(userId, slotId),
        action: "rerun_stage",
        stageId: "reply"
      })
      yield* eventually(() => finished(turn.events, again.version.id) !== undefined)
      assert.deepStrictEqual(live(again.version.id), kept)
      assert.deepStrictEqual(
        (yield* labels(api, again.version.id)).filter(([, id]) => id!.endsWith("-js")),
        [
          ["scout", "scout-js", RUN_JS],
          ["gm", "gm-js", "Ran JavaScript"]
        ]
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config, observed)))
  })
})
