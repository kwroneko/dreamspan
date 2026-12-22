// The Request Inspector's JavaScript offer (spec/JAVASCRIPT.md §3), read from stored runs: a story's
// stages, a workshop, its subagents, and runs from before the feature. Real turns against a loopback
// provider; no script runs. Synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import type { SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import { Effect, Stream } from "effect"
import { RUN_JS } from "../src/agent/javascript/catalog.ts"
import { runJavaScriptDefinition } from "../src/agent/javascript/offer.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { completionChunks, type Recorded, sse, startMockProvider } from "./support/mockProvider.ts"
import { childRollouts, mockProvider, scripted, task, toolCall, workshop } from "./support/subagentFlow.ts"
import { tempDir } from "./support/tempDir.ts"

type Api = Effect.Success<ReturnType<typeof client>>
const server = (dataDir: string) => serverLayer(testConfig({ dataDir, javaScriptTools: true }))
const account = (api: Api, javaScript: JavaScriptMode) => api.ChangeGenerationDefaults({ change: { javaScript } })

const stage = (over: Partial<WorkflowStage> & { readonly id: string }): WorkflowStage => ({
  name: over.id,
  enabled: true,
  kind: over.id === "reply" ? "reply" : "stage",
  after: [],
  blocking: true,
  modelSlot: "main",
  presetSlot: "main",
  builtinTools: [],
  toolSlots: [],
  instructions: over.id === "reply" ? "" : `STAGE_${over.id}`,
  handoffs: [],
  ...over
})
const DICE = { builtinTools: ["roll_dice"] }

const SECRET = "synthetic-function-source"
const callable = {
  name: "roll_dice",
  label: "Rolled dice",
  description: "Synthetic.",
  parameters: { type: "object" },
  effect: "read"
}
/** A record as the planner is to freeze it, with what must never leave the server. */
const full = (mode: "mixed" | "only") => {
  const runJs = runJavaScriptDefinition({
    tools: [callable as never],
    functions: ["scout_room"],
    images: false,
    scratch: false
  })
  return {
    mode,
    source: "account",
    apiVersion: 1,
    wire: { mode, tool: runJs, controls: ["finish_stage"], guidance: null },
    offer: {
      tools: [runJs, { name: "finish_stage" }],
      deferred: [],
      dispatch: false,
      native: [RUN_JS, "finish_stage"]
    },
    offered: [callable, runJs],
    loading: null,
    catalog: { tools: [callable] },
    functions: [{ name: "scout_room", description: SECRET, body: SECRET }],
    libraryVersion: "1"
  }
}

/** Rewrites a version's frozen snapshot, which the app itself never does. */
const rewriteSnapshot = (
  dataDir: string,
  api: Api,
  versionId: VersionId,
  change: (agent: Record<string, unknown>) => unknown
) =>
  Effect.gen(function* () {
    const { id: userId } = yield* api.Whoami()
    const material = yield* (yield* Reader).RolloutMaterial({ userId, versionId })
    const snapshot = JSON.parse(material.snapshot) as { agent: Record<string, unknown> }
    const [trigger] = yield* fixtureSql(
      dataDir,
      [{ sql: "SELECT sql FROM sqlite_schema WHERE name = 'rollout_snapshot_frozen'" }],
      { readOnly: true }
    )
    yield* fixtureSql(dataDir, [
      { sql: "DROP TRIGGER rollout_snapshot_frozen" },
      {
        sql: `UPDATE rollout_payloads SET context_snapshot_json = ?, context_snapshot_blob = NULL, snapshot_meta_json = NULL
              WHERE rollout_id = (SELECT rollout_id FROM versions WHERE id = ?)`,
        params: [JSON.stringify({ ...snapshot, agent: change(snapshot.agent) }), versionId]
      },
      { sql: String(trigger![0]!.sql) }
    ])
  })

describe("the JavaScript offer in the Request Inspector", () => {
  it.live("is each stage's own as it ran, whatever the settings and a rerun say later", () => {
    const dataDir = tempDir("inspector-javascript")
    return Effect.gen(function* () {
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((request: Recorded, res) =>
            JSON.stringify(request.body?.["messages"]).includes("STAGE_")
              ? sse(res, toolCall({ name: "finish_stage", args: {}, id: "finish" }, {}))
              : sse(res, completionChunks(["Mira nods."], {}))
          )
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const workflow = yield* api.CreateWorkflow({
        label: "Synthetic",
        doc: {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
          stages: [
            stage({ id: "scout", ...DICE }),
            stage({ id: "reply", after: ["scout"] }),
            stage({ id: "ledger", after: ["reply"], blocking: false, ...DICE, javaScript: "only" })
          ]
        }
      })
      const { version, events } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
        model: { tools: true },
        state: [{ key: "agent.javascript_default", value: { on: true } }],
        before: (chat) =>
          api.ChangeCast({
            chatId: chat.id,
            forkId: chat.currentForkId,
            slotId: chat.activeLeafSlotId,
            change: { _tag: "Workflow", ref: workflow.id }
          })
      })
      assert.strictEqual(version.status, "complete")
      yield* eventually(() =>
        events.some((e) => e._tag === "Sidecar" && e.versionId === version.id && e.status === "done")
      )
      yield* account(api, "off")

      const read = (versionId: VersionId, stageId?: string) =>
        api.GetRunContext({ versionId, ...(stageId ? { stageId } : {}) })
      const scout = yield* read(version.id, "scout")
      assert.deepStrictEqual(scout.javaScript, {
        mode: "mixed",
        source: "release",
        callable: null,
        controls: ["finish_stage"]
      })
      assert.deepStrictEqual((yield* read(version.id)).javaScript, {
        mode: "off",
        source: "no_tools",
        callable: null,
        controls: null
      })
      const ledger = yield* read(version.id, "ledger")
      assert.strictEqual(ledger.javaScript?.mode, "only")
      assert.strictEqual(ledger.javaScript?.source, "stage")
      // The definitions stay those captured, each with its estimated tokens, by attempt.
      const [attempt] = scout.requests
      const sent = scout.toolDeclarations!.attempts[attempt!.id]!.map((id) => scout.toolDeclarations!.definitions[id]!)
      assert.sameMembers(
        sent.map((tool) => tool.name),
        ["roll_dice", "finish_stage"]
      )
      assert.isTrue(sent.every((tool) => tool.tokens > 0))

      // A rerun resolves the stage again and saves it beside the snapshot; the first message keeps its own.
      yield* account(api, "only")
      const { id: userId } = yield* api.Whoami()
      const slot = yield* (yield* Reader).GetSlot({ userId, slotId: version.slotId as SlotId })
      const again = yield* api.SplitSwipe({
        versionId: version.id,
        expectedRowVersion: slot.entry.rowVersion,
        action: "rerun_stage",
        stageId: "scout"
      })
      yield* eventually(() => finished(events, again.version.id)?.status === "complete")
      const rerun = (yield* read(again.version.id, "scout")).javaScript
      assert.strictEqual(rerun?.mode, "only")
      assert.strictEqual(rerun?.source, "account")
      assert.deepStrictEqual((yield* read(version.id, "scout")).javaScript, scout.javaScript)

      // What the planner adds to a stage's record shows for that stage alone, by name.
      const { rolloutId } = yield* (yield* Reader).SplitSwipeMaterial({ userId, versionId: again.version.id })
      yield* (yield* Writer).FreezeStageJavaScript({
        userId,
        rolloutId,
        stages: JSON.stringify({ scout: full("only") })
      })
      const recorded = yield* read(again.version.id, "scout")
      assert.deepStrictEqual(recorded.javaScript, {
        mode: "only",
        source: "account",
        callable: { tools: [{ name: "roll_dice" }], functions: ["scout_room"] },
        controls: ["finish_stage"]
      })
      assert.notInclude(JSON.stringify(recorded), SECRET)
      assert.strictEqual((yield* read(again.version.id)).javaScript?.mode, "off")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("is a workshop's and its fork's own, and absent from a run made before the feature", () => {
    const dataDir = tempDir("inspector-javascript")
    return Effect.gen(function* () {
      const flow = scripted({
        parent: (messages) =>
          messages.some((m) => m.role === "tool")
            ? "Done."
            : { call: { name: "agent", args: { type: "research", task: "List the cards." }, id: "spawn" } },
        child: () => "Two cards."
      })
      const { api, chat, events } = yield* workshop(flow.handler)
      yield* api.ChangeCast({ chatId: chat.id, slotId: null, change: { _tag: "JavaScriptMode", mode: "mixed" } })
      const versionId = yield* task(api, chat, "look")
      yield* eventually(() => finished(events, versionId)?.status === "complete")
      const run = yield* api.GetRunContext({ versionId })
      assert.strictEqual(run.javaScript?.mode, "mixed")
      assert.strictEqual(run.javaScript?.source, "workshop")
      assert.isNull(run.javaScript?.callable)
      const [child] = yield* childRollouts(dataDir)
      const subagent = yield* api.GetSubagentRun({ versionId, rolloutId: String(child!["id"]) })
      assert.strictEqual(subagent.javaScript?.actor, "subagent")
      assert.strictEqual(subagent.javaScript?.mode, "mixed")
      assert.notProperty(subagent.javaScript!, "refused")

      yield* rewriteSnapshot(dataDir, api, versionId, (agent) => ({ ...agent, javaScript: full("only") }))
      const recorded = yield* api.GetRunContext({ versionId })
      assert.deepStrictEqual(recorded.javaScript?.callable?.functions, ["scout_room"])
      assert.notInclude(JSON.stringify(recorded), SECRET)
      assert.strictEqual(
        (yield* api.GetSubagentRun({ versionId, rolloutId: String(child!["id"]) })).javaScript?.mode,
        "mixed",
        "a subagent never shows its parent's"
      )

      yield* rewriteSnapshot(dataDir, api, versionId, ({ javaScript: _none, ...agent }) => agent)
      const { javaScript: _mode, ...rest } = run
      const old = yield* api.GetRunContext({ versionId })
      assert.notProperty(old, "javaScript")
      assert.deepStrictEqual({ ...old }, { ...rest }, "nothing else about an earlier run changes")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("tells a fork's calls from the definitions its requests repeat", () => {
    const dataDir = tempDir("inspector-javascript")
    return Effect.gen(function* () {
      const mock = yield* mockProvider((request, res) => {
        const messages = (request.body?.["messages"] ?? []) as ReadonlyArray<{ role: string }>
        const all = JSON.stringify(messages)
        if (all.includes("From here on you are a subagent")) return sse(res, completionChunks(["Two cards."], {}))
        if (!all.includes("Workshop task:") || messages.at(-1)?.role === "tool")
          return sse(res, completionChunks(["Done."], {}))
        const args = { type: "research", task: "List the cards.", context: "fork" }
        return sse(res, toolCall({ name: "agent", args, id: "spawn" }, {}))
      })
      const api = yield* client()
      yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
        model: {}
      })
      const chat = yield* api.CreateWorkshop({})
      const events: Array<ChatEvent> = []
      yield* api.SubscribeChat({ chatId: chat.id }).pipe(
        Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
        Effect.forkScoped
      )
      yield* eventually(() => events.length > 0)
      const versionId = yield* task(api, chat, "fork one")
      yield* eventually(() => finished(events, versionId)?.status === "complete")
      const [child] = yield* childRollouts(dataDir)
      const fork = yield* api.GetSubagentRun({ versionId, rolloutId: String(child!["id"]) })
      assert.strictEqual(fork.javaScript?.actor, "fork")
      assert.include(fork.javaScript!.refused!, "agent")
      assert.notInclude(fork.javaScript!.refused!, "list_library")
      const sent = fork.toolDeclarations!.attempts[fork.requests[0]!.id]!.map(
        (id) => fork.toolDeclarations!.definitions[id]!.name
      )
      assert.include(sent, "agent", "it's declared all the same")
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})
