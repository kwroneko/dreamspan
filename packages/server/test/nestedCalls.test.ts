// A tool's own calls inside real agent loops (spec/JAVASCRIPT.md §6): approvals, receipts,
// Changes, subagents and the transcript stay as for the model's calls, with one call and one
// result in the transcript. The calling tool is synthetic, the provider scripted and local.
import { assert, describe, it } from "@effect/vitest"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Type } from "@earendil-works/pi-ai"
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { Deferred, Effect } from "effect"
import type { NestedResult } from "../src/agent/toolExecutor.ts"
import { nestedCaller, type RolloutTool } from "../src/agent/tools.ts"
import { newCardDoc } from "@dreamspan/shared/editing.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { linuxBwrap } from "../src/sandbox/linuxBwrap.ts"
import { completionChunks, sse } from "./support/mockProvider.ts"
import { filesWorkshop, scripted as filesScripted, startTask } from "./support/subagentFiles.ts"
import {
  children,
  cutAfterCall,
  mockProvider,
  parents,
  resume,
  scripted,
  stepsEvents,
  task,
  toolCall,
  toolResults,
  toolsDone,
  workshop
} from "./support/subagentFlow.ts"

interface Made {
  readonly id: string
  readonly tool: string
  readonly args?: unknown
  readonly callerEnded?: () => string | undefined
}

/**
 * Offers `batch`, which makes `calls` in turn until one ends it, and returns nothing of them.
 * `insists`: it makes the rest all the same, as a script that catches every error does.
 */
const offerBatch = (
  kind: "workshop" | "default",
  calls: ReadonlyArray<Made>,
  wait?: Effect.Effect<void>,
  insists = false
) =>
  Effect.gen(function* () {
    const registry = yield* ExecutionRegistry
    const runs: Array<boolean> = []
    const journal: Array<string> = []
    const results: Array<NestedResult> = []
    const batch: RolloutTool = {
      id: "batch",
      label: "Ran a batch",
      description: "Runs a synthetic batch.",
      effect: "read",
      parameters: Type.Object({}),
      [nestedCaller]: true,
      execute: (context) =>
        Effect.gen(function* () {
          runs.push(context.nested!.dangling)
          // As a script does: its earlier calls are settled from their records, never made again.
          if (context.nested!.dangling) return { text: "Interrupted before it returned." }
          for (const made of calls) {
            const result = yield* context.nested!.call({
              ...made,
              record: () => Effect.sync(() => (journal.push(`start ${made.id}`), true)),
              settled: (r) => Effect.sync(() => void journal.push(`${r.outcome} ${r.id}`))
            })
            results.push(result)
            if (result.fatal && !insists) break
          }
          if (wait) yield* wait
          return { text: "Batch over." }
        })
    }
    yield* registry.rolloutTools.register(batch)
    const planner = registry.orchestrationModes.get(kind)!
    yield* registry.orchestrationModes.register({
      ...planner,
      plan: (input) => {
        const plan = planner.plan(input)
        return { ...plan, tools: [...plan.tools, "batch"] }
      }
    })
    return { journal, results, runs }
  })

const once = scripted({
  parent: (messages) => (toolsDone(messages) === 0 ? { call: { name: "batch", args: {}, id: "outer" } } : "Done."),
  child: () => "Synthetic report."
})
const promptOn = (events: ReadonlyArray<ChatEvent>, versionId: string, callId: string): ApprovalPrompt | undefined => {
  const step = stepsEvents(events)
    .findLast((e) => e.versionId === versionId)
    ?.steps.find((s) => s.kind === "tool" && s.id === callId)
  return step?.kind === "tool" && step.status === "waiting" ? step.approval : undefined
}
const edit = (text: string, card = "Assistant") => ({ card, changes: [{ field: "description", text }] })
const commands = (await linuxBwrap.available()).ok

describe("nested calls in a run", () => {
  it.live("ask on the caller's step about the real action, and a refusal ends the caller", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { journal, results } = yield* offerBatch("workshop", [
        { id: "look", tool: "list_library", args: { kind: "card" } },
        { id: "first", tool: "edit_card", args: edit("First edit.") },
        { id: "second", tool: "edit_card", args: edit("Second edit.") },
        { id: "third", tool: "edit_card", args: edit("Third edit.") }
      ])
      const { api, chat, events, mock } = yield* workshop(once.handler)
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode: "ask" })
      const card = (yield* api.ListLibrary({ kind: "card" })).find((r) => r.label === "Assistant")!
      const versionId = yield* task(api, chat, "run it")
      const asked = (id: string) =>
        Effect.gen(function* () {
          yield* eventually(() => promptOn(events, versionId, "outer")?.toolCallId === id)
          return promptOn(events, versionId, "outer")!
        })
      const answer = (prompt: ApprovalPrompt, reply: "allow" | "deny") =>
        api.AnswerToolApproval({
          rolloutId: prompt.rolloutId,
          toolCallId: prompt.toolCallId,
          digest: prompt.digest,
          answer: reply
        })
      const first = yield* asked("first")
      assert.strictEqual(first.capability, "library.write")
      assert.include(JSON.stringify(first), "First edit.")
      // Recorded, but nothing done: one edit's consent isn't the next one's either.
      assert.deepStrictEqual(journal, ["start look", "completed look", "start first"])
      yield* answer(first, "allow")
      yield* answer(yield* asked("second"), "deny")
      yield* eventually(() => finished(events, versionId) !== undefined)
      assert.strictEqual(finished(events, versionId)!.status, "complete")
      assert.deepStrictEqual(
        results.map((r) => [r.id, r.outcome, r.reason]),
        [
          ["look", "completed", undefined],
          ["first", "completed", undefined],
          ["second", "refused", "declined"]
        ]
      )
      assert.include(results[0]!.output.text, "Assistant")
      assert.notInclude(results[0]!.output.text, "<tool_data>")
      assert.strictEqual((yield* api.OpenEditor({ refId: card.id })).doc["description"], "First edit.")

      // The change is listed, under its own call.
      const effects = yield* api.ListRolloutEffects({ chatId: chat.id })
      assert.deepStrictEqual(
        effects.map((e) => e.toolCallId),
        ["first"]
      )
      // Two requests, one call and one result: nothing of the nested calls reached the model.
      const bodies = parents(mock.requests()).filter((b) => JSON.stringify(b.messages).includes("run it"))
      assert.lengthOf(bodies, 2)
      assert.lengthOf(toolResults(bodies[1]!.messages), 1)
      assert.include(toolResults(bodies[1]!.messages)[0]!, "Batch over.")
      assert.notInclude(JSON.stringify(bodies[1]!.messages), "First edit.")
      const { entries } = yield* api.GetRunTranscript({ versionId })
      assert.deepStrictEqual(
        entries.flatMap((e) => (e.role === "toolResult" ? [e.tool] : [])),
        ["batch"]
      )
      // Reads keep no receipt, the caller included.
      const [rows] = yield* fixtureSql(
        config.dataDir,
        [{ sql: "SELECT count(*) AS n FROM rollout_receipts WHERE tool_call_id IN ('outer', 'look')" }],
        { readOnly: true }
      )
      assert.strictEqual(rows![0]!["n"], 0)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  // The question is the tool's own, asked inside its work (write allowed) or while its change is described (ask).
  for (const [write, reply] of [
    ["allow", "allow"],
    ["ask", "allow"],
    ["allow", "deny"],
    ["ask", "deny"]
  ] as const)
    it.live(`code over while the user is asked to open a card: ${reply}, with changes on ${write}`, () => {
      const config = testConfig()
      return Effect.gen(function* () {
        let over = false
        const { journal, results } = yield* offerBatch("workshop", [
          {
            id: "late",
            tool: "edit_card",
            args: edit("Too late.", "Mara Quill"),
            callerEnded: () => (over ? "Its code ended." : undefined)
          },
          { id: "next", tool: "edit_card", args: edit("In time.", "Mara Quill"), callerEnded: () => undefined }
        ])
        const { api, chat, events } = yield* workshop(once.handler)
        const { ref } = yield* (yield* Writer).CreateEntity({
          userId: (yield* api.Whoami()).id,
          kind: "card",
          label: "Mara Quill",
          subtitle: "",
          doc: { ...newCardDoc("Mara Quill"), description: "As it was." },
          schemaVersion: 1,
          origin: "user",
          sourcePath: null
        })
        yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.cards", mode: "ask" })
        yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode: write })
        const versionId = yield* task(api, chat, "run it")
        const asked = (capability: string) =>
          Effect.gen(function* () {
            yield* eventually(() => promptOn(events, versionId, "outer")?.capability === capability)
            return promptOn(events, versionId, "outer")!
          })
        const answer = (prompt: ApprovalPrompt, reply: "allow" | "deny") =>
          api.AnswerToolApproval({
            rolloutId: prompt.rolloutId,
            toolCallId: prompt.toolCallId,
            digest: prompt.digest,
            answer: reply
          })
        const look = yield* asked("library.cards")
        assert.isTrue(look.toolCallId.startsWith("late"))
        over = true
        yield* answer(look, reply)
        if (reply === "allow" && write === "ask") {
          // Leave to look holds for the reply, and the change it was for is never asked about.
          const change = yield* asked("library.write")
          assert.strictEqual(change.toolCallId, "next")
          yield* answer(change, "allow")
        }
        yield* eventually(() => finished(events, versionId) !== undefined)
        const allowed = reply === "allow"
        assert.deepStrictEqual(
          results.map((r) => [r.id, r.outcome, r.reason, r.fatal]),
          allowed
            ? [
                ["late", "refused", "caller_ended", false],
                ["next", "completed", undefined, false]
              ]
            : [["late", write === "ask" ? "refused" : "failed", "declined", true]]
        )
        if (allowed) assert.strictEqual(results[0]!.output.text, "Its code ended.")
        assert.strictEqual(journal[1], `${results[0]!.outcome} late`)
        const effects = yield* api.ListRolloutEffects({ chatId: chat.id })
        assert.deepStrictEqual(
          effects.map((e) => e.toolCallId),
          allowed ? ["next"] : []
        )
        const { doc } = yield* api.OpenEditor({ refId: ref.id })
        assert.strictEqual(doc["description"], allowed ? "In time." : "As it was.")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    })

  it.live.skipIf(!commands)("code over while the user is asked for a subagent's copy starts no subagent", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      let over = false
      const { results } = yield* offerBatch("workshop", [
        {
          id: "late",
          tool: "agent",
          args: { type: "code", task: "[[late]] Anything.", copy: true },
          callerEnded: () => (over ? "Its code ended." : undefined)
        },
        { id: "next", tool: "list_library", args: { kind: "card" } }
      ])
      const flow = filesScripted([{ name: "batch", args: {} }], {})
      const { api, chat, events } = yield* filesWorkshop(flow.handler)
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "files", mode: "ask" })
      const versionId = yield* startTask(api, chat, "copy it")
      const prompt = () => promptOn(events, versionId, "parent-0")
      yield* eventually(() => prompt()?.toolCallId === "late:copy", 20_000)
      const { rolloutId, toolCallId, digest } = prompt()!
      over = true
      yield* api.AnswerToolApproval({ rolloutId, toolCallId, digest, answer: "allow" })
      yield* eventually(() => finished(events, versionId) !== undefined, 60_000)
      assert.deepStrictEqual(
        results.map((r) => [r.id, r.outcome, r.reason, r.fatal]),
        [
          ["late", "refused", "caller_ended", false],
          ["next", "completed", undefined, false]
        ]
      )
      const found = yield* (yield* Reader).FindSubagent({
        userId: (yield* api.Whoami()).id,
        rolloutId,
        toolCallId: "late"
      })
      assert.isNull(found)
      assert.isEmpty(yield* api.ListRolloutEffects({ chatId: chat.id }))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  for (const [tool, how] of [
    ["agent", "declined"],
    ["agent", "files off"],
    ["agent", "commands off, then allowed"],
    ["message_agent", "declined"],
    ["message_agent", "files off"],
    ["message_agent", "commands off, then allowed"]
  ] as const)
    it.live.skipIf(!commands)(`a subagent's copy (${how}) ends the caller of ${tool}`, () => {
      const config = testConfig()
      return Effect.gen(function* () {
        const work = { type: "code", task: "[[work]] Anything.", copy: true }
        const again = tool === "message_agent"
        const { journal, results } = yield* offerBatch(
          "workshop",
          [
            { id: "copies", tool, args: again ? { agent: "code-1", message: "Go on." } : work },
            { id: "next", tool: "list_library", args: { kind: "card" } }
          ],
          undefined,
          true
        )
        // To be carried on, a subagent has to have ended: its unchanged copy went with it.
        const flow = filesScripted([...(again ? [{ name: "agent", args: work }] : []), { name: "batch", args: {} }], {})
        const { api, chat, events } = yield* filesWorkshop(flow.handler)
        yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "files", mode: "ask" })
        const versionId = yield* startTask(api, chat, "copy it")
        const asked = (step: string, id: string) =>
          Effect.gen(function* () {
            yield* eventually(() => promptOn(events, versionId, step)?.toolCallId === `${id}:copy`, 60_000)
            const { rolloutId, toolCallId, digest } = promptOn(events, versionId, step)!
            return { rolloutId, toolCallId, digest }
          })
        if (again) yield* api.AnswerToolApproval({ ...(yield* asked("parent-0", "parent-0")), answer: "allow" })
        const prompt = yield* asked(again ? "parent-1" : "parent-0", "copies")
        if (how === "declined") yield* api.AnswerToolApproval({ ...prompt, answer: "deny" })
        else if (how === "files off") yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "files", mode: "off" })
        else {
          // The question is about Change your files, so it still waits, and its Allow is taken.
          yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "commands", mode: "off" })
          yield* api.AnswerToolApproval({ ...prompt, answer: "allow" })
        }
        yield* eventually(() => finished(events, versionId) !== undefined, 60_000)
        assert.deepStrictEqual(
          results.map((r) => [r.id, r.outcome, r.reason, r.fatal]),
          [
            ["copies", "failed", how === "declined" ? "declined" : "revoked", true],
            ["next", "refused", "ended", true]
          ]
        )
        assert.include(
          results[0]!.output.text,
          how === "commands off, then allowed" ? "one of them is off here" : "The user didn't allow making the copy."
        )
        assert.deepStrictEqual(journal, ["start copies", "failed copies"])
        const found = yield* (yield* Reader).FindSubagent({
          userId: (yield* api.Whoami()).id,
          rolloutId: prompt.rolloutId,
          toolCallId: "copies"
        })
        assert.isNull(found)
        // The reply itself goes on.
        assert.strictEqual(finished(events, versionId)!.status, "complete")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    })

  it.live("Stop ends a nested approval and the caller with it", () =>
    Effect.gen(function* () {
      const { journal } = yield* offerBatch("workshop", [
        { id: "first", tool: "edit_card", args: edit("Never.") },
        { id: "second", tool: "edit_card", args: edit("Never either.") }
      ])
      const { api, chat, events } = yield* workshop(once.handler)
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode: "ask" })
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => promptOn(events, versionId, "outer") !== undefined)
      yield* api.StopGeneration({ versionId })
      yield* eventually(() => finished(events, versionId) !== undefined)
      assert.strictEqual(finished(events, versionId)!.status, "stopped")
      assert.deepStrictEqual(journal, ["start first", "stopped first"])
      assert.isEmpty(yield* api.ListRolloutEffects({ chatId: chat.id }))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a declined look at the library ends the caller", () =>
    Effect.gen(function* () {
      const { results } = yield* offerBatch("workshop", [
        { id: "look", tool: "list_library", args: { kind: "card" } },
        { id: "next", tool: "edit_card", args: edit("Never.") }
      ])
      const { api, chat, events, mock } = yield* workshop(once.handler)
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.cards", mode: "ask" })
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => promptOn(events, versionId, "outer") !== undefined)
      const prompt = promptOn(events, versionId, "outer")!
      yield* api.AnswerToolApproval({
        rolloutId: prompt.rolloutId,
        toolCallId: prompt.toolCallId,
        digest: prompt.digest,
        answer: "deny"
      })
      yield* eventually(() => finished(events, versionId) !== undefined)
      assert.deepStrictEqual(
        results.map((r) => [r.id, r.outcome, r.reason, r.fatal]),
        [["look", "refused", "declined", true]]
      )
      // The reply itself goes on.
      assert.strictEqual(finished(events, versionId)!.status, "complete")
      assert.include(toolResults(parents(mock.requests()).at(-1)!.messages).at(-1)!, "Batch over.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  for (const replay of ["reopened", "answered from its receipt"] as const)
    it.live(`after a stop and a Resume (${replay}), a refusal's redo keeps the caller`, () => {
      const config = testConfig()
      return Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const { results, runs } = yield* offerBatch(
          "workshop",
          [{ id: "first", tool: "edit_card", args: edit("First edit.") }],
          Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)
        )
        let answers = 0
        const { api, chat, events, mock } = yield* workshop(
          scripted({
            // An empty reply counts as a refusal, and is asked for again.
            parent: (messages) =>
              toolsDone(messages) === 0
                ? { call: { name: "batch", args: {}, id: "outer" } }
                : answers++ === 0
                  ? ""
                  : "Done.",
            child: () => ""
          }).handler
        )
        yield* api.SetRefusalRetrySettings({
          patch: {
            _tag: "Kind",
            kind: "workshop",
            config: {
              enabled: true,
              primaryRetries: 1,
              fallbacks: [],
              softRefusal: { enabled: false, detector: null, threshold: 0.75, maxTokens: null }
            }
          }
        })
        yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode: "allow" })
        const versionId = yield* task(api, chat, "run it")
        yield* Deferred.await(reached)
        yield* api.StopGeneration({ versionId })
        yield* eventually(() => finished(events, versionId) !== undefined)
        yield* cutAfterCall(config.dataDir, versionId, "outer")
        if (replay !== "reopened")
          yield* fixtureSql(config.dataDir, [
            {
              sql: `INSERT INTO rollout_receipts (rollout_id, tool_call_id, result_json, is_error, created_at)
                SELECT rollout_id, 'outer', '"Recorded result."', 0, 1 FROM versions WHERE id = ?`,
              params: [versionId]
            }
          ])
        const before = parents(mock.requests()).length
        const resumed = yield* resume(api, chat, versionId)
        yield* eventually(() => finished(events, resumed) !== undefined)
        assert.strictEqual(finished(events, resumed)!.status, "complete")
        assert.strictEqual(answers, 2)
        assert.deepStrictEqual(
          results.map((r) => [r.id, r.outcome]),
          [["first", "completed"]]
        )
        assert.deepStrictEqual(runs, replay === "reopened" ? [false, true] : [false])
        // The refused answer and its redo: both after the one call and its one result.
        const bodies = parents(mock.requests()).slice(before)
        assert.lengthOf(bodies, 2)
        for (const body of bodies) {
          const [result, ...more] = toolResults(body.messages)
          assert.isEmpty(more)
          assert.include(result!, replay === "reopened" ? "Interrupted before it returned." : "Recorded result.")
        }
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    })

  it.live("a nested fork reads the conversation before the caller's turn", () =>
    Effect.gen(function* () {
      const { results } = yield* offerBatch("workshop", [
        { id: "spawn", tool: "agent", args: { type: "research", task: "Check the synthetic list.", context: "fork" } }
      ])
      const { api, chat, events, mock } = yield* workshop((request, res) => {
        const text = JSON.stringify((request.body as { messages?: unknown }).messages ?? "")
        // A fork keeps the reply's instructions, so it is told apart by its task.
        if (text.includes("From here on you are a subagent")) return sse(res, completionChunks(["Fork report."], {}))
        once.handler(request, res)
      })
      const versionId = yield* task(api, chat, "run it")
      yield* eventually(() => finished(events, versionId) !== undefined, 30_000)
      assert.strictEqual(results[0]?.outcome, "completed", JSON.stringify(results))
      assert.include(results[0]!.output.text, "Fork report.")
      assert.strictEqual(results[0]!.output.subagent?.status, "done")
      const bodies = [...parents(mock.requests()), ...children(mock.requests())]
      const fork = bodies.find((b) => JSON.stringify(b.messages).includes("From here on you are a subagent"))!
      assert.include(JSON.stringify(fork.messages), "run it")
      assert.lengthOf(toolResults(fork.messages), 0)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a story's nested note is the reply's own, and its outer result is marked irreversible", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { results } = yield* offerBatch("default", [
        { id: "roll", tool: "roll_dice", args: { expression: "1d6" } },
        { id: "note", tool: "write_note", args: { title: "Lamp", content: "The lamp is lit." } },
        { id: "same", tool: "write_note", args: { title: "Lamp", content: "Again." } }
      ])
      let asked = 0
      const mock = yield* mockProvider((_request, res) =>
        sse(
          res,
          asked++ === 0
            ? toolCall({ name: "batch", args: {}, id: "outer" }, {})
            : toolCall({ name: "send_message", args: { message: "The lamp burns." }, id: "send" }, {})
        )
      )
      const api = yield* client()
      const { version } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
        model: {},
        state: [{ key: "agent.enabled", value: { on: true } }]
      })
      assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
      assert.strictEqual(version.content, "The lamp burns.")
      assert.deepStrictEqual(
        results.map((r) => [r.id, r.outcome, r.fatal]),
        [
          // This chat doesn't offer dice, so its tools can't reach them either.
          ["roll", "refused", false],
          ["note", "completed", false],
          ["same", "failed", false]
        ],
        JSON.stringify(results)
      )
      // What a refusal's redo reads, so it never runs the caller again (refusalFallback.ts).
      const material = yield* (yield* Reader).RolloutMaterial({
        userId: (yield* api.Whoami()).id,
        versionId: version.id
      })
      const outer = (JSON.parse(material.transcript ?? "[]") as ReadonlyArray<AgentMessage>).filter(
        (m) => m.role === "toolResult" && m.toolName === "batch"
      )
      assert.deepStrictEqual(
        outer.map((m) => (m as { details?: unknown }).details),
        [{ irreversible: true }]
      )
      const [receipts, state] = yield* fixtureSql(
        config.dataDir,
        [
          { sql: "SELECT tool_call_id FROM rollout_receipts" },
          { sql: "SELECT version_id, origin_ref FROM state_events WHERE origin_ref LIKE '%:note'" }
        ],
        { readOnly: true }
      )
      assert.deepStrictEqual(
        receipts!.map((r) => r["tool_call_id"]),
        ["note"]
      )
      assert.isTrue(state!.length > 0 && state!.every((r) => r["version_id"] === version.id))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})
