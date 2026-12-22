// The JavaScript prompt in real turns (spec/JAVASCRIPT.md §§3–4, §7): every planner fills the
// guidance of the record it froze, before anything is saved or sent. The record's wire offer is
// frozen here from the run's own offer, as `freezeJavaScript` does once it carries one. A loopback
// provider and synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import { DatabaseSync } from "node:sqlite"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import { Effect } from "effect"
import { vi } from "vitest"
import { databaseFile } from "../src/db/connection.ts"
import { Reader } from "../src/db/Database.ts"
import { decodePayloadFromDbSync } from "../src/db/rolloutPayloadCodec.ts"
import { PENDING_GUIDANCE } from "../src/assembler/javaScriptPrompt.ts"
import type { ContextSnapshot } from "../src/assembler/types.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { completionChunks, type Recorded, sse, startMockProvider } from "./support/mockProvider.ts"
import { resume, scripted, task, toolCall, workshop } from "./support/subagentFlow.ts"
import { tempDir } from "./support/tempDir.ts"

vi.mock("../src/agent/javaScript.ts", async (original) => {
  const real = await original<typeof import("../src/agent/javaScript.ts")>()
  const { javaScriptCatalog } = await import("../src/agent/javascript/catalog.ts")
  const wire = await import("../src/agent/javascript/wireOffer.ts")
  const freeze: typeof real.freezeJavaScript = (input) => {
    const { javaScript } = real.freezeJavaScript(input)
    if (!javaScript || javaScript.mode === "off") return real.freezeJavaScript(input)
    const catalog = { tools: input.offered }
    return {
      javaScript: {
        ...javaScript,
        catalog,
        wire: wire.freezeJavaScript({
          mode: javaScript.mode,
          catalog: javaScriptCatalog(catalog),
          direct: input.offered
        })
      } as typeof javaScript
    }
  }
  return { ...real, freezeJavaScript: freeze }
})

const START = "Do all work through run_js."
const server = (dataDir: string) => serverLayer(testConfig({ dataDir, javaScriptTools: true }))
type Api = Effect.Success<ReturnType<typeof client>>
const sentText = (request: Recorded) => JSON.stringify(request.body!.messages)
const times = (text: string, part: string) => text.split(part).length - 1
const account = (api: Api, javaScript: JavaScriptMode) => api.ChangeGenerationDefaults({ change: { javaScript } })

const stage = (over: Partial<WorkflowStage> & { readonly id: string }): WorkflowStage => ({
  name: over.id,
  enabled: true,
  kind: over.id === "reply" ? "reply" : "stage",
  after: [],
  blocking: true,
  modelSlot: "main",
  presetSlot: "main",
  builtinTools: ["roll_dice"],
  toolSlots: [],
  instructions: over.id === "reply" ? "" : `STAGE_${over.id}`,
  handoffs: [],
  ...over
})

const story = (stages: ReadonlyArray<WorkflowStage>) =>
  Effect.gen(function* () {
    const mock = yield* Effect.acquireRelease(
      Effect.promise(() =>
        startMockProvider((request, res) => {
          const body = JSON.stringify(request.body!.messages)
          if (body.includes("STAGE_"))
            return sse(res, toolCall({ name: "finish_stage", args: { brief: "Rain." }, id: "finish" }, {}))
          if (JSON.stringify(request.body!.tools ?? []).includes('"name":"send_message"'))
            return sse(res, toolCall({ name: "send_message", args: { message: "Mira nods." }, id: "send" }, {}))
          return sse(res, completionChunks(["Mira nods."], {}))
        })
      ),
      (m) => Effect.promise(() => m.close())
    )
    const api = yield* client()
    yield* account(api, "only")
    const workflow = yield* api.CreateWorkflow({
      label: "Synthetic",
      doc: {
        schema_version: WORKFLOW_SCHEMA_VERSION,
        slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
        stages: [...stages]
      }
    })
    const reply = yield* generateReply(api, {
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
    return { api, reply, requests: () => mock.requests().filter((r) => r.path === "/v1/chat/completions") }
  })

/** Every snapshot saved, oldest first. */
const snapshots = (dataDir: string) => {
  const db = new DatabaseSync(databaseFile(dataDir), { readOnly: true })
  try {
    return db
      .prepare(
        `SELECT p.context_snapshot_json AS json, p.context_snapshot_blob AS blob FROM rollouts r
         JOIN rollout_payloads p ON p.rollout_id = r.id ORDER BY r.created_at, r.id`
      )
      .all()
      .flatMap((row) => {
        const { json, blob } = row as { json: string | null; blob: Uint8Array | null }
        return json === null && blob === null ? [] : [decodePayloadFromDbSync(db, json, blob)!]
      })
  } finally {
    db.close()
  }
}
const nothingPending = (dataDir: string) => {
  for (const snapshot of snapshots(dataDir)) assert.notInclude(snapshot, PENDING_GUIDANCE)
}

describe("the prompt of a JavaScript-only run", () => {
  it.live("a story reply: sent, saved and rebuilt alike", () => {
    const dataDir = tempDir("javascript-prompt")
    return Effect.gen(function* () {
      const { api, reply, requests } = yield* story([stage({ id: "reply" })])
      assert.isAbove(requests().length, 0)
      for (const request of requests()) assert.strictEqual(times(sentText(request), START), 1)
      nothingPending(dataDir)
      const { id: userId } = yield* api.Whoami()
      const reader = yield* Reader
      const { snapshot } = yield* reader.RolloutMaterial({ userId, versionId: reply.version.id })
      const saved = JSON.parse(snapshot) as ContextSnapshot
      const rebuilt = yield* reader.RebuildContext({ userId, snapshot })
      assert.ok(rebuilt._tag === "Rebuilt")
      const again = JSON.parse(rebuilt.snapshot) as ContextSnapshot
      assert.deepStrictEqual(again.request, saved.request)
      assert.deepStrictEqual(again.pieces, saved.pieces)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("each stage, the reply after it and a background stage", () => {
    const dataDir = tempDir("javascript-prompt")
    return Effect.gen(function* () {
      const { requests } = yield* story([
        stage({ id: "scout" }),
        stage({ id: "keeper", after: ["scout"], continuity: "persistent" }),
        stage({ id: "reply", after: ["keeper"] }),
        stage({ id: "ledger", after: ["reply"], blocking: false })
      ])
      yield* eventually(() => requests().some((r) => sentText(r).includes("STAGE_ledger")))
      for (const id of ["scout", "keeper", "ledger"]) {
        const own = requests().filter((r) => sentText(r).includes(`STAGE_${id}`))
        assert.isAbove(own.length, 0, id)
        for (const request of own) assert.strictEqual(times(sentText(request), START), 1, id)
      }
      assert.strictEqual(requests().filter((r) => times(sentText(r), START) !== 1).length, 0)
      yield* eventually(() => snapshots(dataDir).length > 1)
      nothingPending(dataDir)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  for (const context of ["task", "fork"] as const)
    it.live(`a Workshop turn, its ${context} subagent and their Resume`, () => {
      const dataDir = tempDir("javascript-prompt")
      return Effect.gen(function* () {
        const flow = scripted({
          parent: (messages) =>
            messages.some((m) => m.role === "tool")
              ? "Done."
              : {
                  call: {
                    name: "agent",
                    args: { type: "general", task: "Look.", model: "same", context },
                    id: "spawn"
                  }
                },
          child: () => "Two cards."
        })
        flow.holdChild(0)
        const { api, chat, events, mock } = yield* workshop(flow.handler)
        yield* account(api, "only")
        const versionId = yield* task(api, chat, "look")
        const childRequests = () =>
          mock.requests().filter((r) => r.path === "/v1/chat/completions" && sentText(r).includes("Your task:"))
        yield* eventually(() => childRequests().length > 0)
        const [child] = childRequests()
        // A fork repeats its parent's, a task subagent has its own: once either way.
        assert.strictEqual(times(sentText(child!), START), 1)
        assert.strictEqual(sentText(child!).includes("called through run_js"), context === "fork")
        yield* api.StopGeneration({ versionId })
        yield* eventually(() => finished(events, versionId) !== undefined)
        nothingPending(dataDir)
        flow.holdChild(null)
        const sent = mock.requests().length
        const resumed = yield* resume(api, chat, versionId)
        yield* eventually(() => finished(events, resumed)?.status === "complete")
        const after = mock.requests().slice(sent)
        assert.isAbove(after.length, 0)
        for (const request of after) assert.strictEqual(times(sentText(request), START), 1)
        const [again] = after.filter((r) => sentText(r).includes("Your task:"))
        const system = (r: Recorded) => JSON.stringify((r.body!.messages as ReadonlyArray<unknown>)[0])
        assert.strictEqual(system(again!), system(child!), "a resumed child keeps its prompt")
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })

  for (const [from, to] of [
    ["only", "off"],
    ["off", "only"]
  ] as const)
    it.live(`a follow-up from ${from} to ${to} is told how it calls its tools now`, () => {
      const dataDir = tempDir("javascript-prompt")
      return Effect.gen(function* () {
        const flow = scripted({
          parent: (messages) =>
            messages.some((m) => m.role === "tool")
              ? "Done."
              : JSON.stringify(messages[0]).includes("again")
                ? { call: { name: "message_agent", args: { agent: "cards", message: "Which is newest?" }, id: "msg" } }
                : {
                    call: {
                      name: "agent",
                      args: { type: "general", task: "Look.", model: "same", name: "cards" },
                      id: "spawn"
                    }
                  },
          child: () => "Two cards."
        })
        const { api, chat, events, mock } = yield* workshop(flow.handler)
        const childSystems = () =>
          mock
            .requests()
            .filter((r) => r.path === "/v1/chat/completions" && sentText(r).includes("Your task:"))
            .map((r) => (r.body!.messages as unknown as ReadonlyArray<{ readonly content: string }>)[0]!.content)
        for (const [mode, content] of [
          [from, "look"],
          [to, "again"]
        ] as const) {
          yield* account(api, mode)
          const versionId = yield* task(api, chat, content)
          yield* eventually(() => finished(events, versionId)?.status === "complete")
        }
        const [first, second] = childSystems()
        const without = (text: string) => text.split(`\n\n${START}`)[0]
        assert.strictEqual(times(first!, START), from === "only" ? 1 : 0)
        assert.strictEqual(times(second!, START), to === "only" ? 1 : 0)
        assert.strictEqual(without(second!), without(first!), "its own instructions stay")
        const saved = snapshots(dataDir)
          .map((s) => JSON.parse(s) as ContextSnapshot & { readonly subagent?: { readonly continued?: boolean } })
          .find((s) => s.subagent?.continued)
        assert.strictEqual(saved?.request.messages[0]!.content, second)
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })
})
