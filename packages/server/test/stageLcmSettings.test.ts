// Summary settings of a workflow's persistent agents (spec/PERSISTENT-AGENTS.md §4): what an agent
// sets is its own, the rest follows Main live, and neither changes the other's context.
import { assert } from "@effect/vitest"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { builtinModelSlot, builtinPresetSlot, slotScopeKey } from "@dreamspan/shared/builtins/slots.ts"
import { DEFAULT_PRESET_REF } from "@dreamspan/shared/builtins/presets.ts"
import type { ForkId } from "@dreamspan/shared/chat.ts"
import { formatModelSlotPick } from "@dreamspan/shared/workflowResolution.ts"
import { Effect } from "effect"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"

const stage = (overrides: Partial<WorkflowStage> & { readonly id: string; readonly name: string }): WorkflowStage => ({
  enabled: true,
  kind: "stage",
  after: [],
  blocking: true,
  modelSlot: "agent",
  presetSlot: "agent",
  builtinTools: [],
  toolSlots: [],
  instructions: "",
  handoffs: [],
  continuity: "persistent",
  ...overrides
})
const doc: WorkflowDoc = {
  schema_version: WORKFLOW_SCHEMA_VERSION,
  slots: {
    models: [builtinModelSlot("main"), builtinModelSlot("agent")],
    presets: [builtinPresetSlot("main"), builtinPresetSlot("agent")],
    tools: []
  },
  stages: [
    stage({ id: "research", name: "Researcher" }),
    stage({ id: "checker", name: "Checker", continuity: "per_turn" }),
    stage({ id: "critic", name: "Critic" }),
    stage({ id: "reply", name: "Writer", kind: "reply", modelSlot: "main", presetSlot: "main" })
  ]
}

type Harness = Effect.Success<ReturnType<typeof lcmHarness>>
const withAgents = (h: Harness) =>
  Effect.gen(function* () {
    const workflow = yield* h.writer.CreateEntity({
      userId: h.userId,
      kind: "workflow",
      label: "Agents",
      subtitle: "",
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      origin: "user",
      sourcePath: null,
      doc
    })
    const add = (data: unknown) =>
      h.writer.AddStateEvent({
        userId: h.userId,
        chatId: h.chat.id,
        slotId: h.rows.at(-1)?.slotId ?? null,
        versionId: null,
        scope: null,
        data: data as never
      })
    yield* add({ key: "workflow.binding", value: { ref: workflow.ref.id } })
    return { workflow, add }
  })
/** Settings as the API reads them, an agent's with its id. */
const reads = (h: Harness) => (stageId?: string, forkId?: ForkId) =>
  h.api.GetLcmSettings({
    chatId: h.chat.id,
    leafSlotId: null,
    ...(stageId === undefined ? {} : { stageId }),
    ...(forkId ? { forkId } : {})
  })

lcmTest("an agent follows Main live, keeps what it sets, and never changes Main", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 3 })
    const before = yield* reads(h)()
    assert.isUndefined(before.agents)
    const { add } = yield* withAgents(h)
    const read = reads(h)
    const chatId = h.chat.id
    const main = yield* read()
    assert.deepStrictEqual(main.agents, [
      { id: "research", name: "Researcher", customized: [] },
      { id: "critic", name: "Critic", customized: [] }
    ])
    assert.isUndefined(main.stage)
    const follows = yield* read("research")
    assert.deepStrictEqual(follows.resolved, main.resolved)
    assert.deepStrictEqual(follows.stage!.customized, [])
    assert.isNotNull(follows.fitted)

    yield* h.api.ChangeLcmSettings({
      chatId,
      stageId: "research",
      change: { tail: "Keep the findings.", when: "next-reply" }
    })
    // A change of Main reaches what the agent didn't set, and only that.
    yield* h.api.ChangeLcmSettings({ chatId, change: { leafTarget: 250, tail: "Main's words." } })
    const own = yield* read("research")
    assert.strictEqual(own.resolved.tail, "Keep the findings.")
    assert.strictEqual(own.resolved.leafTarget, 250)
    assert.sameMembers([...own.stage!.customized], ["tail", "when"])
    assert.strictEqual(own.stage!.main["tail"], "Main's words.")
    const after = yield* read()
    assert.strictEqual(after.resolved.tail, "Main's words.")
    assert.strictEqual(after.resolved.when, main.resolved.when)
    assert.deepStrictEqual((yield* read("critic")).resolved, after.resolved)

    // Null follows Main again; the last one removed leaves nothing stored.
    yield* h.api.ChangeLcmSettings({ chatId, stageId: "research", change: { tail: null, when: null } })
    assert.deepStrictEqual((yield* read("research")).resolved, after.resolved)

    // Stage ids repeat between workflows: another workflow's agent of the same id starts afresh.
    yield* h.api.ChangeLcmSettings({ chatId, stageId: "research", change: { enabled: false } })
    assert.isFalse((yield* read("research")).resolved.enabled)
    assert.strictEqual((yield* read("research")).compaction!.method, "off")
    const second = yield* h.writer.CreateEntity({
      userId: h.userId,
      kind: "workflow",
      label: "Other",
      subtitle: "",
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      origin: "user",
      sourcePath: null,
      doc
    })
    yield* add({ key: "workflow.binding", value: { ref: second.ref.id } })
    const replacement = yield* read("research")
    assert.isTrue(replacement.resolved.enabled)
    assert.strictEqual(replacement.stage!.workflow, second.ref.id)
    const stale = yield* Effect.flip(
      h.api.ChangeLcmSettings({
        chatId,
        stageId: "research",
        workflow: own.stage!.workflow,
        change: { tail: "Draft from the first workflow" }
      })
    )
    assert.strictEqual(stale._tag, "NotFound")
    assert.deepStrictEqual((yield* read("research")).stage!.customized, [])
  })
)

lcmTest("approval preserves explicit On, Follow, and Follow the Writer for all fields", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 3 })
    const { workflow } = yield* withAgents(h)
    const chatId = h.chat.id
    const stageId = "research"
    const at = { chatId, stageId, leafSlotId: h.rows.at(-1)!.slotId }
    const read = reads(h)
    for (const agentEnable of ["on", "follow", "followAll"] as const) {
      yield* h.api.ChangeLcmSettings({ chatId, stageId, change: { enabled: false, tail: "Own words" } })
      const offer = yield* h.api.GetLcmEnableOffer({ ...at, agentEnable })
      yield* h.api.EnableLcm({
        ...at,
        workflow: workflow.ref.id,
        choice: "scratch",
        approved: offer.fromScratch,
        agentEnable
      })
      const own = yield* read(stageId)
      assert.isTrue(own.resolved.enabled)
      assert.sameMembers(
        [...own.stage!.customized],
        agentEnable === "on" ? ["enabled", "tail"] : agentEnable === "follow" ? ["tail"] : []
      )
      yield* h.api.ChangeLcmSettings({ chatId, change: { enabled: false } })
      assert.strictEqual((yield* read(stageId)).resolved.enabled, agentEnable === "on")
      yield* h.api.ChangeLcmSettings({ chatId, change: { enabled: true } })
    }
  })
)

lcmTest("an agent's settings are refused for a stage without a history, and out of order", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 2 })
    const chatId = h.chat.id
    const change = (stageId: string | undefined, change: Record<string, unknown>) =>
      Effect.flip(h.api.ChangeLcmSettings({ chatId, ...(stageId ? { stageId } : {}), change: change as never }))
    assert.strictEqual((yield* change("research", { tail: "x" }))._tag, "NotFound")
    yield* withAgents(h)
    for (const id of ["checker", "reply", "gone"]) {
      assert.strictEqual((yield* change(id, { tail: "x" }))._tag, "NotFound", id)
      assert.strictEqual((yield* Effect.flip(reads(h)(id)))._tag, "NotFound", id)
    }
    // Checked with the half that is Main's: its target is 3,200.
    assert.strictEqual((yield* change("research", { recentMax: 3_000 }))._tag, "LcmSettingsInvalid")
    yield* h.api.ChangeLcmSettings({ chatId, stageId: "research", change: { recentMax: 4_000 } })
    // Main's target passes the agent's maximum: the agent's is lowered as it's read.
    yield* h.api.ChangeLcmSettings({ chatId, change: { recentTarget: 4_500 } })
    const read = yield* reads(h)("research")
    assert.strictEqual(read.resolved.recentMax, 4_000)
    assert.isBelow(read.resolved.recentTarget, 4_000)
    // Main can't follow itself, and its summary model is the chat's binding.
    assert.strictEqual((yield* change(undefined, { enabled: null }))._tag, "LcmSettingsInvalid")
    assert.strictEqual((yield* change(undefined, { summarizer: "agent" }))._tag, "LcmSettingsInvalid")
  })
)

lcmTest("same as current is the agent's model; a chosen summary model is the agent's own", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 2 })
    const { add } = yield* withAgents(h)
    const chatId = h.chat.id
    yield* add({
      key: "slot.model.binding",
      value: { scopeKey: slotScopeKey("", "builtin", "model", "agent"), picks: [formatModelSlotPick(h.fallback)] }
    })
    yield* add({
      key: "slot.preset.binding",
      value: { scopeKey: slotScopeKey("", "builtin", "preset", "agent"), ref: DEFAULT_PRESET_REF }
    })
    const read = reads(h)
    const plain = yield* read("research")
    assert.deepStrictEqual(plain.stage!.model, h.fallback)
    assert.deepStrictEqual(plain.stage!.summaryModel, h.fallback)
    yield* h.api.ChangeLcmSettings({ chatId, stageId: "research", change: { summarizer: h.judge } })
    const chosen = yield* read("research")
    assert.deepStrictEqual(chosen.stage!.summaryModel, h.judge)
    assert.deepStrictEqual(chosen.stage!.summarizer, h.judge)
    assert.deepStrictEqual((yield* read("critic")).stage!.summaryModel, h.fallback)
    // Its connection gone, the choice stays and the agent's other settings can still be changed.
    yield* h.api.ChangeLcmSettings({ chatId, stageId: "research", change: { summarizer: "agent" } })
    assert.strictEqual((yield* read("research")).stage!.summarizer, "agent")
    assert.deepStrictEqual((yield* read("research")).stage!.summaryModel, h.fallback)
  })
)

lcmTest("the method shown is the agent's own: this model has no compaction of its own", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 2 })
    yield* withAgents(h)
    const chatId = h.chat.id
    const method = (stageId?: string) => Effect.map(reads(h)(stageId), (view) => view.compaction)
    assert.deepStrictEqual(yield* method("research"), { method: "lcm", reason: "thinking_off" })
    yield* h.api.ChangeLcmSettings({ chatId, stageId: "research", change: { providerCompaction: "native" } })
    assert.deepStrictEqual(yield* method("research"), { method: "lcm", reason: "unsupported" })
    yield* h.api.ChangeLcmSettings({ chatId, stageId: "research", change: { providerCompaction: "lcm" } })
    assert.deepStrictEqual(yield* method("research"), { method: "lcm", reason: "chosen" })
    assert.deepStrictEqual(yield* method(), { method: "lcm", reason: "thinking_off" })
  })
)

lcmTest("an agent's settings are its branch's: a branch made before keeps following Main", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 3 })
    yield* withAgents(h)
    const chatId = h.chat.id
    const forks = yield* h.api.ListForks({ chatId })
    const main = forks[0]!.id
    const other = yield* h.api.CreateFork({ chatId, atSlotId: h.rows.at(-1)!.slotId, fromForkId: main })
    yield* h.api.ChangeLcmSettings({ chatId, forkId: main, stageId: "research", change: { enabled: false } })
    assert.isFalse((yield* reads(h)("research", main)).resolved.enabled)
    assert.isTrue((yield* reads(h)("research", other.fork.id)).resolved.enabled)
  })
)
