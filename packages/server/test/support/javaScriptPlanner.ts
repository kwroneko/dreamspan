// Real turns whose planners freeze JavaScript, against a loopback provider, and what they saved.
// Synthetic data only.
import { DatabaseSync } from "node:sqlite"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import type { Chat, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { valueField } from "@dreamspan/shared/editing.ts"
import type { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import type { StateEventData } from "@dreamspan/shared/state.ts"
import { assert } from "@effect/vitest"
import { Effect, Layer, Stream } from "effect"
import { type RunJavaScript, savedStageJavaScript } from "../../src/agent/javaScript.ts"
import type { AgentRun } from "../../src/agent/session.ts"
import type { FrozenTool } from "../../src/agent/tools.ts"
import type { AppConfigShape } from "../../src/config.ts"
import { databaseFile } from "../../src/db/connection.ts"
import { Reader } from "../../src/db/Database.ts"
import { StorageError } from "../../src/db/ops.ts"
import { decodePayloadFromDbSync } from "../../src/db/rolloutPayloadCodec.ts"
import { DecisionEngine } from "../../src/decision/engine.ts"
import { ExecutionRegistry } from "../../src/execution.ts"
import { FunctionBodyCheck } from "../../src/functions/FunctionStore.ts"
import { Summarizer } from "../../src/lcm/Summarizer.ts"
import { client, serverLayer, testConfig } from "./config.ts"
import { eventually, finished, generateReply } from "./generation.ts"
import { completionChunks, json, type Recorded, sse, startMockProvider } from "./mockProvider.ts"
import { type Call, task, toolCall } from "./subagentFlow.ts"

/** The waits for summaries and the decision points asked before replies: what a turn may pay for early. */
export interface Auxiliary {
  summaries: number
  decisions: number
}
export const countedSummaries = (counts: Auxiliary) =>
  Layer.effect(Summarizer)(
    Effect.map(Summarizer, (summarizer) => ({
      ...summarizer,
      beforeReply: (position: Parameters<typeof summarizer.beforeReply>[0]) => {
        counts.summaries++
        return summarizer.beforeReply(position)
      }
    }))
  ).pipe(Layer.provide(Summarizer.layer))
/** Functions are only stored here, so nothing checks their bodies (`FunctionBodyCheck`). */
export const server = (
  dataDir: string,
  javaScriptTools = true,
  counts?: Auxiliary,
  more: Partial<AppConfigShape> = {}
) =>
  serverLayer(
    testConfig({ dataDir, javaScriptTools, ...more }),
    undefined,
    counts ? countedSummaries(counts) : Summarizer.layer
  ).pipe(Layer.provideMerge(Layer.succeed(FunctionBodyCheck)(() => Effect.void)))
export type Api = Effect.Success<ReturnType<typeof client>>

export const stage = (overrides: Partial<WorkflowStage> & { readonly id: string }): WorkflowStage => ({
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

export type Body = NonNullable<Recorded["body"]>
export type Answer = string | { readonly call: Call } | { readonly fail: true }
export const FINISH = { call: { name: "finish_stage", args: {}, id: "finish" } } as const
export const SEND = { call: { name: "send_message", args: { message: "Mira nods." }, id: "send" } } as const
/** A stage ends at once; the reply is one line, sent with the tool where there is one. */
export const plainAnswer = (body: Body): Answer =>
  JSON.stringify(body.messages).includes("STAGE_")
    ? FINISH
    : JSON.stringify(body.tools ?? []).includes('"name":"send_message"')
      ? SEND
      : "Mira nods."

export const provider = (control: { answer: (body: Body) => Answer }) =>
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

/** A record without its plan: how it was decided. */
export const javaScriptSettings = (javaScript: unknown) => {
  if (javaScript === null || typeof javaScript !== "object") return javaScript as undefined | null
  const { mode, source, apiVersion, withheld } = javaScript as RunJavaScript
  return { mode, source, apiVersion, ...(withheld ? { withheld } : {}) }
}

/** Every agent run the planners start, with its stage (`-` in a turn of one). */
export const captureRuns = Effect.gen(function* () {
  const registry = yield* ExecutionRegistry
  const strategy = registry.replyStrategies.get("agent")!
  const runs: Array<{
    readonly stage: string
    readonly javaScript: unknown
    readonly tools: ReadonlyArray<string>
    readonly run: AgentRun
  }> = []
  yield* registry.replyStrategies.register({
    ...strategy,
    run: (input) => {
      if (input.agent)
        runs.push({
          stage: input.agent.stageRun?.stage.stageId ?? "-",
          javaScript: javaScriptSettings(input.agent.javaScript),
          tools: input.agent.tools.map((t) => t.id),
          run: input.agent
        })
      return strategy.run(input)
    }
  })
  return runs
})

/** Another turn of a chat, at its latest message. */
export const ask = (api: Api, chatId: Parameters<Api["GetChat"]>[0]["chatId"]) =>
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

export const followsAccount = (on: boolean): StateEventData => ({ key: "agent.javascript_default", value: { on } })

export const setup = Effect.gen(function* () {
  const control = { answer: plainAnswer }
  const mock = yield* provider(control)
  const runs = yield* captureRuns
  const api = yield* client()
  const requests = () => mock.requests().filter((r) => r.path === "/v1/chat/completions")
  /** Saves a workflow of these stages. */
  const workflowOf = (stages: ReadonlyArray<WorkflowStage>) =>
    Effect.gen(function* () {
      const workflow = yield* api.CreateWorkflow({
        label: "Synthetic",
        doc: {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
          stages: [...stages]
        }
      })
      return workflow.id as string
    })
  /**
   * A story turn on a workflow of these stages, or a saved or built-in one by its ref. The chat follows
   * the account default unless told not to; null leaves it as it was made.
   */
  const story = (workflow: ReadonlyArray<WorkflowStage> | string, follows: boolean | null = true) =>
    Effect.gen(function* () {
      const ref = typeof workflow === "string" ? workflow : yield* workflowOf(workflow)
      return yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
        model: { tools: true },
        state: follows === null ? [] : [followsAccount(follows)],
        before: (chat) =>
          api.ChangeCast({
            chatId: chat.id,
            forkId: chat.currentForkId,
            slotId: chat.activeLeafSlotId,
            change: { _tag: "Workflow", ref }
          })
      })
    })
  return { control, requests, runs, api, story, workflowOf }
})

/** What a run froze, less its plan. */
const settingsOf = (snapshot: Snapshot): Snapshot => ({
  ...snapshot,
  ...(snapshot.agent?.javaScript
    ? { agent: { ...snapshot.agent, javaScript: javaScriptSettings(snapshot.agent.javaScript) as RunJavaScript } }
    : {}),
  ...(snapshot.workflow?.javaScript
    ? { workflow: { ...snapshot.workflow, javaScript: settingsById(snapshot.workflow.javaScript) } }
    : {})
})
const settingsById = <T extends object | undefined>(stages: T): T =>
  (stages && Object.fromEntries(Object.entries(stages).map(([id, own]) => [id, javaScriptSettings(own)]))) as T

/** What a message's run froze. */
export interface Snapshot {
  readonly agent?: { readonly javaScript?: RunJavaScript; readonly tools?: ReadonlyArray<FrozenTool> }
  readonly workflow?: { readonly javaScript?: Record<string, RunJavaScript> }
}
export const snapshotOf = (api: Api, versionId: VersionId) => Effect.map(savedSnapshot(api, versionId), settingsOf)
/** The same with each plan as it was saved. */
export const savedSnapshot = (api: Api, versionId: VersionId) =>
  Effect.gen(function* () {
    const { id: userId } = yield* api.Whoami()
    const material = yield* (yield* Reader).RolloutMaterial({ userId, versionId })
    return JSON.parse(material.snapshot) as Snapshot
  })
/** Each stage's record as Resume and a rerun read them. */
export const stagesOf = (api: Api, versionId: VersionId) => Effect.map(savedStages(api, versionId), settingsById)
export const savedStages = (api: Api, versionId: VersionId) =>
  Effect.gen(function* () {
    const { id: userId } = yield* api.Whoami()
    const { snapshot, sentContext } = yield* (yield* Reader).SplitSwipeMaterial({ userId, versionId })
    return savedStageJavaScript(
      (JSON.parse(snapshot) as Snapshot).workflow?.javaScript,
      JSON.parse(sentContext ?? "null") as { readonly javaScript?: unknown } | null
    )
  })
export const rowVersion = (api: Api, version: { readonly slotId: SlotId }) =>
  Effect.gen(function* () {
    const { id: userId } = yield* api.Whoami()
    return (yield* (yield* Reader).GetSlot({ userId, slotId: version.slotId })).entry.rowVersion
  })
/** Snapshots of a chat's other runs (background stages, subagents), oldest first. */
export const childSnapshots = (dataDir: string, role: "sidecar" | "subagent") =>
  savedChildren(dataDir, role).map(settingsOf)
export const savedChildren = (dataDir: string, role: "sidecar" | "subagent") => {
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

export const record = (
  mode: JavaScriptMode,
  source: RunJavaScript["source"],
  withheld?: JavaScriptMode
): RunJavaScript => ({
  mode,
  source,
  apiVersion: 1,
  ...(withheld ? { withheld } : {})
})
export const account = (api: Api, javaScript: JavaScriptMode | null) =>
  api.ChangeGenerationDefaults({ change: { javaScript } })
export const DICE = { builtinTools: ["roll_dice"] }
/** Why a server without the feature refuses (agent/javascript/availability.ts). */
export const TURNED_OFF = "JavaScript tool calls are turned off on this server"

/** Account defaults that can't be read, as a failing database gives them, until `restore`. */
export const failDefaults = Effect.gen(function* () {
  const reader = (yield* Reader) as { GetGenerationDefaults: Reader["Service"]["GetGenerationDefaults"] }
  const original = reader.GetGenerationDefaults
  reader.GetGenerationDefaults = (() =>
    Effect.fail(
      new StorageError({ reason: "other", operation: "GetGenerationDefaults", message: "Synthetic" })
    )) as never
  return { restore: () => void (reader.GetGenerationDefaults = original) }
})

/** Assembling fails, as a failing database makes it, or never ends (`hang`), until `restore`. */
export const breakAssembly = (hang = false) =>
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

export const countDecisions = (counts: Auxiliary) =>
  Effect.map(DecisionEngine, (engine) => {
    const decisions = engine as { beforeReply: DecisionEngine["Service"]["beforeReply"] }
    const { beforeReply } = decisions
    decisions.beforeReply = (reply) => {
      counts.decisions++
      return beforeReply(reply)
    }
  })

/** The chat's own model, so a reply needs the account's defaults for nothing else. */
export const ownModel = (api: Api, first: Effect.Success<ReturnType<typeof generateReply>>) =>
  api.ChangeCast({
    chatId: first.chat.id,
    slotId: first.version.slotId,
    change: { _tag: "Model", connection: first.connection.id, model: first.model.id }
  })

/** Sets a stage's own mode in the "Synthetic" workflow. */
export const chooseMode = (api: Api, stageId: string, mode: JavaScriptMode) =>
  changeStage(api, stageId, "javaScript", mode)
/** Saves one setting of a stage of the story's workflow, as its editor does. */
export const changeStage = (api: Api, stageId: string, setting: keyof WorkflowStage, value: unknown) =>
  Effect.gen(function* () {
    const ref = (yield* api.ListLibrary({ kind: "workflow" })).find((r) => r.label === "Synthetic")!
    const { ref: head } = yield* api.OpenEditor({ refId: ref.id })
    const draft = yield* api.SaveEditorDraft({
      refId: ref.id,
      field: valueField(["stages", `id=${stageId}`, setting]),
      draftId: null,
      content: JSON.stringify(value),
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

export type At = { readonly id: VersionId; readonly slotId: SlotId }
/** Starts a stage of a message again, in a new version. */
export const startAgain = (api: Api, version: At, stageId: string) =>
  Effect.gen(function* () {
    return (yield* api.SplitSwipe({
      versionId: version.id,
      expectedRowVersion: yield* rowVersion(api, version),
      action: "rerun_stage",
      stageId
    })).version
  })
export const ended = (events: ReadonlyArray<ChatEvent>, versionId: VersionId) =>
  eventually(() => finished(events, versionId) !== undefined).pipe(Effect.map(() => finished(events, versionId)!))
export const resumeTurn = (api: Api, version: At) =>
  Effect.gen(function* () {
    return (yield* api.ResumeVersion({
      versionId: version.id,
      expectedRowVersion: yield* rowVersion(api, version)
    })).version
  })

export const sidecar = (events: ReadonlyArray<ChatEvent>, versionId: VersionId, stageId: string) =>
  events.flatMap((e) => (e._tag === "Sidecar" && e.versionId === versionId && e.stageId === stageId ? [e] : [])).at(-1)
export const sidecarEnded = (events: ReadonlyArray<ChatEvent>, versionId: VersionId, stageId: string) =>
  eventually(() => ["done", "failed"].includes(sidecar(events, versionId, stageId)?.status ?? ""))

/** A tool no catalog takes, since `tools.then` would make the namespace a promise: an inherited mode becomes Off. */
export const unusableTool = Effect.gen(function* () {
  const { rolloutTools } = yield* ExecutionRegistry
  yield* rolloutTools.register({ ...rolloutTools.get("roll_dice")!, id: "then" })
})

/** What the context chip counts, and the request it opens, on a branch. */
export const nextEstimate = (
  api: Api,
  chat: Chat,
  forkId: Chat["currentForkId"] = chat.currentForkId,
  leafSlotId: SlotId | null = null
) =>
  Effect.gen(function* () {
    const { id: userId } = yield* api.Whoami()
    const reader = yield* Reader
    const at = { userId, chatId: chat.id, forkId, leafSlotId, javaScriptAvailable: true }
    const { builtAt: _builtAt, ...shown } = (yield* reader.NextRequest(at))!
    const request = JSON.stringify(shown)
    const { size, warmth } = yield* reader.CacheWarmth(at)
    assert.strictEqual(
      size!.tokens,
      shown.messages.reduce((sum, m) => sum + m.tokens, 0),
      "the chip counts the request it opens"
    )
    return { request, tokens: size!.tokens, changed: warmth?.changed ?? null }
  })
