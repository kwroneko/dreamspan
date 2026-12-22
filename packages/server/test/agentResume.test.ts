// Resuming agent rollouts (spec/AGENTIC.md §4.2, §4.4; DESIGN §7.5): the interruption policies
// on synthetic transcripts, then through real generation against a scripted OpenAI-compatible
// mock. A resumed run sends the requests the stopped one would have sent, so the model can't
// tell; it's a new version sourced from the stopped one; the effects of the tool calls it keeps
// come with it, and those of a cut tail don't.
import { assert, describe, it } from "@effect/vitest"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Type, type ToolCall } from "@earendil-works/pi-ai"
import type { VersionId } from "@dreamspan/shared/chat.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import { Deferred, Effect } from "effect"
import { DatabaseSync } from "node:sqlite"
import type { ServerResponse } from "node:http"
import type { RunTranscript } from "@dreamspan/shared/agent.ts"
import { liveSuffix } from "../src/agent/messages.ts"
import { newResultRef, resultRefOf } from "../src/agent/resultRecovery.ts"
import { placedSteps } from "../src/agent/steps.ts"
import { workshopBlocks } from "../src/agent/workshopBlocks.ts"
import { workshopHistory } from "../src/agent/workshopHistory.ts"
import { planResume, planStepResume, StepNotResumable } from "../src/agent/resume.ts"
import type { RolloutTool } from "../src/agent/tools.ts"
import { databaseFile } from "../src/db/connection.ts"
import { decodePayloadFromDbSync } from "../src/db/rolloutPayloadCodec.ts"
import { Reader } from "../src/db/Database.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { completionChunks, type Recorded, sse, startMockProvider } from "./support/mockProvider.ts"

// --- Synthetic transcripts

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}
const turn = (content: Array<unknown>, stopReason = "toolUse"): AgentMessage =>
  ({
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "mock",
    model: "m",
    usage,
    stopReason,
    timestamp: 0
  }) as AgentMessage
const call = (id: string, args: ToolCall["arguments"] = { topic: "lighthouse" }): ToolCall => ({
  type: "toolCall",
  id,
  name: "look_up",
  arguments: args
})
const result = (id: string, text = "Ansel.", details: unknown = null): AgentMessage =>
  ({
    role: "toolResult",
    toolCallId: id,
    toolName: "look_up",
    content: [{ type: "text", text }],
    details,
    isError: false,
    timestamp: 0
  }) as AgentMessage
const kickoff = { role: "rpRequest", timestamp: 0 } as AgentMessage
const json = (messages: ReadonlyArray<AgentMessage>) => JSON.stringify(messages)
const roles = (messages: ReadonlyArray<AgentMessage>) => messages.map((m) => m.role)

describe("resume policies", () => {
  it("a tool call without its result is run again", () => {
    const plan = planResume(json([kickoff, turn([call("c1")])]), { prefill: true })
    assert.strictEqual(plan.policy, "rerun")
    assert.deepStrictEqual(roles(plan.transcript), ["rpRequest", "assistant"])
    assert.deepStrictEqual(plan.keptCalls, ["c1"])
    assert.isEmpty(plan.cut)
  })

  it("a call a stop cut short loses its result and is run again", () => {
    const stopped = [kickoff, turn([call("c1")]), result("c1", "Stopped.", { interrupted: true })]
    const plan = planResume(json(stopped), { prefill: false })
    assert.strictEqual(plan.policy, "rerun")
    assert.deepStrictEqual(roles(plan.transcript), ["rpRequest", "assistant"])
  })

  it("a turn cut off inside a tool call is resampled", () => {
    const cut = turn([{ type: "text", text: "Let me" }, call("partial-1")], "aborted")
    const plan = planResume(json([kickoff, turn([call("c1")]), result("c1"), cut]), { prefill: true })
    assert.strictEqual(plan.policy, "resample")
    assert.deepStrictEqual(roles(plan.transcript), ["rpRequest", "assistant", "toolResult"])
    assert.deepStrictEqual(plan.cut, [cut])
    assert.isUndefined(plan.continuation)
  })

  it("text cut off is continued through a prefill where the model takes one, else resampled", () => {
    const cut = turn(
      [
        { type: "thinking", thinking: "Hm." },
        { type: "text", text: "Ansel wa" }
      ],
      "error"
    )
    const messages = json([kickoff, turn([call("c1")]), result("c1"), cut])
    const prefilled = planResume(messages, { prefill: true })
    assert.strictEqual(prefilled.policy, "continuation")
    assert.strictEqual(prefilled.continuation, "Ansel wa")
    assert.deepStrictEqual(roles(prefilled.transcript), ["rpRequest", "assistant", "toolResult"])
    const plain = planResume(messages, { prefill: false })
    assert.strictEqual(plain.policy, "resample")
    assert.isUndefined(plain.continuation)
  })

  it("an empty, corrupt or kickoff-only transcript starts over from the frozen request", () => {
    for (const stored of [null, "{", "[]", json([kickoff]), json([kickoff, turn([], "aborted")])])
      assert.strictEqual(planResume(stored, { prefill: true }).policy, "fresh", String(stored))
  })

  const tools = [{ name: "look_up", description: "", parameters: {}, effect: "read" as const, label: "Looked up" }]
  const run = [
    kickoff,
    turn([{ type: "text", text: "Checking." }, call("c1"), call("c2", { topic: "harbour" })]),
    result("c1"),
    result("c2", "Brann."),
    turn([{ type: "text", text: "Ansel waves." }], "stop")
  ]

  it("editing a text step keeps its turn's results and cuts what followed", () => {
    const plan = planStepResume(json(run), tools, 0, { kind: "text", text: "Looking." }, "new")
    assert.notInstanceOf(plan, StepNotResumable)
    if (plan instanceof StepNotResumable) return
    assert.deepStrictEqual(roles(plan.transcript), ["rpRequest", "assistant", "toolResult", "toolResult"])
    assert.deepInclude((plan.transcript[1] as { content: Array<unknown> }).content[0], { text: "Looking." })
    assert.strictEqual(plan.policy, "continue")
    assert.strictEqual(plan.cut.length, 4)
  })

  it("turns changed signed thinking into unsigned transcript text", () => {
    const thinking = { type: "thinking", thinking: "Original", thinkingSignature: "original-signature" }
    const signed = json([kickoff, turn([thinking, call("c1")]), result("c1")])
    const edited = planStepResume(signed, tools, 0, { kind: "text", text: "Revised" }, "new")
    if (edited instanceof StepNotResumable) return assert.fail(edited.message)
    const assistant = edited.transcript[1]
    assert.strictEqual(assistant?.role, "assistant")
    if (assistant?.role !== "assistant") return
    assert.deepEqual(assistant.content, [{ type: "text", text: "Edited thinking:\nRevised" }, call("c1")])
    assert.deepEqual(edited.keptCalls, ["c1"])
    const unchanged = planStepResume(signed, tools, 0, { kind: "text", text: "Original" }, "new")
    if (unchanged instanceof StepNotResumable) return assert.fail(unchanged.message)
    assert.deepEqual(unchanged.transcript[1], turn([thinking, call("c1")]))
    const refused = planStepResume(signed, tools, 0, { kind: "text", text: "Revised" }, "new", undefined, 0, true)
    assert.instanceOf(refused, StepNotResumable)
  })

  it("editing a call's arguments runs it again under a new id, without the calls after it", () => {
    const plan = planStepResume(json(run), tools, 1, { kind: "arguments", arguments: { topic: "pier" } }, "new")
    if (plan instanceof StepNotResumable) return assert.fail(plan.message)
    assert.strictEqual(plan.policy, "rerun")
    assert.deepStrictEqual(roles(plan.transcript), ["rpRequest", "assistant"])
    const content = (plan.transcript[1] as { content: Array<unknown> }).content
    assert.deepStrictEqual(content.at(-1), {
      type: "toolCall",
      id: "new",
      name: "look_up",
      arguments: { topic: "pier" }
    })
    assert.strictEqual(content.length, 2)
    assert.deepStrictEqual(plan.keptCalls, [])
    // No run made this call before, so nothing says that it may have happened.
    assert.strictEqual(plan.edited, "new")
  })

  it("refuses edited arguments outside the frozen schema before creating a resume", () => {
    const constrained = [
      {
        ...tools[0]!,
        parameters: Type.Object({ topic: Type.String({ minLength: 2 }) }, { additionalProperties: false })
      }
    ]
    for (const args of [{}, { topic: 3 }, { topic: "x" }, { topic: "pier", extra: true }]) {
      assert.instanceOf(
        planStepResume(json(run), constrained, 1, { kind: "arguments", arguments: args }, "new"),
        StepNotResumable
      )
    }
    assert.notInstanceOf(
      planStepResume(json(run), constrained, 1, { kind: "arguments", arguments: { topic: "pier" } }, "new"),
      StepNotResumable
    )
  })

  it("editing a result replaces it; the turn's later calls run again", () => {
    const plan = planStepResume(json(run), tools, 1, { kind: "result", text: "Mott." }, "new")
    if (plan instanceof StepNotResumable) return assert.fail(plan.message)
    assert.strictEqual(plan.policy, "rerun")
    assert.deepStrictEqual(roles(plan.transcript), ["rpRequest", "assistant", "toolResult"])
    assert.deepInclude(plan.transcript[2], { toolCallId: "c1", content: [{ type: "text", text: "Mott." }] })
    assert.deepStrictEqual(plan.keptCalls, ["c1"])
  })

  it("projects the edited result on Resume and later turns, retaining loader state", () => {
    const oldRef = newResultRef("00000000-0000-0000-0000-000000000001")
    const rollout = "00000000-0000-0000-0000-000000000002"
    const saved = json([
      kickoff,
      turn([call("c1")]),
      result("c1", "Full", { resultRef: oldRef, sentText: "OLD PAGE", loaded: ["edit_card"] })
    ])
    for (const text of ["USER EDIT", "USER EDIT".repeat(3000)]) {
      const plan = planStepResume(saved, tools, 0, { kind: "result", text }, "new", undefined, 0, false, rollout)
      if (plan instanceof StepNotResumable) return assert.fail(plan.message)
      const edited = plan.transcript[2]!
      if (edited.role !== "toolResult") return assert.fail("Expected the replacement result")
      assert.deepStrictEqual(edited.content, [{ type: "text", text }])
      assert.deepInclude(edited.details, { loaded: ["edit_card"] })
      const live = liveSuffix(plan.transcript).at(-1)?.content
      assert.deepStrictEqual(workshopHistory(plan.transcript, "version").at(-1)?.content, live)
      assert.include(JSON.stringify(live), "USER EDIT")
      assert.notInclude(JSON.stringify(live), "OLD PAGE")
      assert.notInclude(json(plan.transcript), oldRef)
      const ref = resultRefOf(edited.details)
      if (text.length > 16_000) {
        assert.isTrue(ref?.startsWith(`result:${rollout}:`))
        assert.include(JSON.stringify(live), ref!)
      } else assert.isUndefined(ref)
      assert.isBelow(JSON.stringify(live).length, 16100)
    }
  })

  it("assigns the read between two sends to the second post only", () => {
    const send = (id: string) => ({ ...call(id, { message: id }), name: "send_message" })
    const post = (id: string) => ({ ...result(id, "Posted.", { versionId: id }), toolName: "send_message" })
    const messages = [
      kickoff,
      turn([send("first"), call("read"), send("second")]),
      post("first"),
      result("read", "DETAIL"),
      post("second")
    ]
    const first = workshopHistory(messages, "first")
    assert.deepStrictEqual(
      first.map((m) => m.content),
      [[{ type: "text", text: "first" }]]
    )
    const second = workshopHistory(messages, "second")
    assert.deepStrictEqual(
      second.map((m) => m.content),
      [[call("read"), { type: "text", text: "second" }], [{ type: "text", text: "DETAIL" }]]
    )
    const blocks = workshopBlocks(messages, [], true, "second")
    assert.deepStrictEqual(
      blocks.map((b) => b.kind),
      ["trace", "text"]
    )
    assert.deepInclude(blocks[1], { text: "second" })
    assert.isEmpty(placedSteps(messages, [], true, "first"))
    assert.deepInclude(placedSteps(messages, [], true, "second")[0], { resultIndex: 3 })
  })

  it("rejects ambiguous legacy edits but scopes IDs to the resumed rollout", () => {
    const messages = [kickoff, turn([call("x")]), result("x"), turn([call("x")]), result("x")]
    assert.instanceOf(planStepResume(json(messages), tools, 1, undefined, "new"), StepNotResumable)
    assert.notInstanceOf(planStepResume(json(messages), tools, 1, undefined, "new", undefined, 3), StepNotResumable)
  })

  it("only copies receipts and effects through the chosen result in a multi-call turn", () => {
    for (const edit of [undefined, { kind: "result" as const, text: "Edited." }]) {
      const plan = planStepResume(json(run), tools, 1, edit, "new")
      if (plan instanceof StepNotResumable) return assert.fail(plan.message)
      assert.deepStrictEqual(plan.keptCalls, ["c1"])
      assert.deepStrictEqual(
        plan.transcript.filter((m) => m.role === "toolResult").map((m) => m.toolCallId),
        ["c1"]
      )
    }
  })

  it("resuming from an unedited call cuts after its result; a step that isn't there is refused", () => {
    const plan = planStepResume(json(run), tools, 2, undefined, "new")
    if (plan instanceof StepNotResumable) return assert.fail(plan.message)
    assert.deepStrictEqual(roles(plan.transcript), ["rpRequest", "assistant", "toolResult", "toolResult"])
    assert.strictEqual(plan.policy, "continue")
    assert.instanceOf(planStepResume(json(run), tools, 9, undefined, "new"), StepNotResumable)
    assert.instanceOf(planStepResume(null, tools, 0, undefined, "new"), StepNotResumable)
  })
})

// --- Through generation

const toolCall = (name: string, args: unknown, id: string) => [
  {
    id: "cmpl-t",
    object: "chat.completion.chunk",
    model: "served-model",
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }]
        },
        finish_reason: null
      }
    ]
  },
  {
    id: "cmpl-t",
    object: "chat.completion.chunk",
    model: "served-model",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
  },
  { id: "cmpl-t", object: "chat.completion.chunk", model: "served-model", choices: [], usage: { prompt_tokens: 9 } }
]

type Body = { readonly messages: Array<Record<string, unknown>>; readonly tools?: Array<unknown> }
const bodies = (requests: ReadonlyArray<Recorded>) =>
  requests.filter((r) => r.path === "/v1/chat/completions").map((r) => r.body as unknown as Body)
const tools = (body: Body) => body.messages.filter((m) => m.role === "tool").length

const rolloutOf = (dataDir: string, versionId: VersionId) => {
  const db = new DatabaseSync(databaseFile(dataDir), { readOnly: true })
  try {
    const row = db
      .prepare(
        `SELECT r.*, p.context_snapshot_json, p.context_snapshot_blob, p.transcript_json AS transcript, v.origin,
           v.source_version_id, v.status AS version_status
         FROM versions v JOIN rollouts r ON r.id = v.rollout_id JOIN rollout_payloads p ON p.rollout_id = r.id
         WHERE v.id = ?`
      )
      .get(versionId) as Record<string, unknown>
    const snapshot = decodePayloadFromDbSync(
      db,
      row.context_snapshot_json as string | null,
      row.context_snapshot_blob as Uint8Array | null
    )
    delete row.context_snapshot_json
    delete row.context_snapshot_blob
    return { ...row, snapshot } as Record<string, string | number | null>
  } finally {
    db.close()
  }
}

const lookup = (behave: () => Effect.Effect<string>): RolloutTool<{ readonly topic: string }> => ({
  id: "look_up",
  label: "Looked something up",
  effect: "read",
  description: "Looks up a detail of the story.",
  parameters: Type.Object({ topic: Type.String() }),
  execute: () => Effect.map(behave(), (text) => ({ text }))
})

const narrator = (toolIds: ReadonlyArray<string>, contract: "final_text" | "both" = "final_text") =>
  Effect.gen(function* () {
    const registry = yield* ExecutionRegistry
    yield* registry.orchestrationModes.register({
      ...registry.orchestrationModes.get("default")!,
      plan: () => ({ strategy: "agent", tools: toolIds, contract, turnCap: 6 })
    })
  })

const mode = [{ key: "agent.enabled" as const, value: { on: true } }]

describe("resuming agent replies", () => {
  for (const sameTurn of [true, false])
    it.live(
      `rejects duplicate IDs ${sameTurn ? "before dispatching either call" : "across turns and on legacy Resume"}`,
      () => {
        const config = testConfig()
        return Effect.gen(function* () {
          yield* narrator(["write_note"])
          const mock = yield* Effect.acquireRelease(
            Effect.promise(() =>
              startMockProvider((request, res) => {
                const done = tools(request.body as unknown as Body)
                const chunks = toolCall("write_note", { title: done ? "Second" : "First", content: "Fiction." }, "x")
                if (sameTurn) {
                  const delta = chunks[0]!.choices[0]!.delta!
                  if (!("tool_calls" in delta)) throw new Error("missing fixture calls")
                  delta.tool_calls.push({
                    index: 1,
                    id: "x",
                    type: "function",
                    function: { name: "write_note", arguments: '{"title":"Second","content":"Fiction."}' }
                  })
                }
                sse(res, chunks)
              })
            ),
            (m) => Effect.promise(() => m.close())
          )
          const api = yield* client()
          const { version, chat } = yield* generateReply(api, {
            connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
            model: {},
            state: mode
          })
          assert.strictEqual(version.status, "failed")
          assert.include(JSON.stringify(version.error), "reused a tool call ID")
          const notes = yield* api.ListChatNotes({ chatId: chat.id, slotId: version.slotId })
          assert.deepStrictEqual(
            notes.map((n) => n.doc.title),
            sameTurn ? [] : ["First"]
          )
          if (sameTurn) return
          // Model a legacy crash between a second call and its result, with the first receipt still present.
          const me = yield* api.Whoami()
          const reader = yield* Reader
          const material = yield* reader.RolloutMaterial({ userId: me.id, versionId: version.id })
          const messages = JSON.parse(material.transcript!) as AgentMessage[]
          const dangling = turn([{ ...call("x", { title: "Second", content: "Fiction." }), name: "write_note" }])
          const legacy = [...messages.slice(0, messages.findLastIndex((m) => m.role === "toolResult") + 1), dangling]
          yield* fixtureSql(config.dataDir, [
            {
              sql: "UPDATE rollout_payloads SET transcript_json = ? WHERE rollout_id = (SELECT rollout_id FROM versions WHERE id = ?)",
              params: [json(legacy), version.id]
            }
          ])
          const slot = yield* reader.GetSlot({ userId: me.id, slotId: version.slotId })
          const refused = yield* Effect.flip(
            api.ResumeVersion({ versionId: version.id, expectedRowVersion: slot.entry.rowVersion })
          )
          assert.strictEqual(refused._tag, "NotResumable")
          assert.include(refused.message, "reused a tool call ID")
          assert.strictEqual(bodies(mock.requests()).length, 2)
        }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
      }
    )

  it.live("a crash after send_message's result restores the sent text without another model turn", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      yield* narrator([], "both")
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((request, res) =>
            sse(
              res,
              tools(request.body as unknown as Body) === 0
                ? toolCall("send_message", { message: "Mira keeps the ledger." }, "sent")
                : completionChunks(["Unexpected next turn."], { prompt_tokens: 20, completion_tokens: 1 })
            )
          )
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const { version, events } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
        model: {},
        state: mode
      })
      assert.strictEqual(version.content, "Mira keeps the ledger.")
      const row = rolloutOf(config.dataDir, version.id)
      // The transcript's terminal tool result reached disk; FinishRollout has not yet run.
      const db = new DatabaseSync(databaseFile(config.dataDir))
      db.exec("PRAGMA busy_timeout = 5000")
      db.prepare("UPDATE rollouts SET status = 'interrupted' WHERE id = ?").run(row.id as string)
      db.close()
      const me = yield* api.Whoami()
      const reader = yield* Reader
      const slot = yield* reader.GetSlot({ userId: me.id, slotId: version.slotId })
      const entry = yield* api.ResumeVersion({ versionId: version.id, expectedRowVersion: slot.entry.rowVersion })
      yield* eventually(() => finished(events, entry.version.id) !== undefined)
      const [provenance] = yield* fixtureSql(
        config.dataDir,
        [
          {
            sql: "SELECT v.authoring_fork_id, r.fork_id FROM versions v JOIN rollouts r ON r.id=v.rollout_id WHERE v.id=?",
            params: [entry.version.id]
          }
        ],
        { readOnly: true }
      )
      assert.lengthOf(provenance!, 1)
      assert.strictEqual(provenance![0]!.authoring_fork_id, provenance![0]!.fork_id)
      assert.strictEqual(finished(events, entry.version.id)!.content, version.content)
      assert.strictEqual(bodies(mock.requests()).length, 1, "the terminal send is already durable")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  for (const interruptedCall of [0, 1, 2])
    it.live(`replays the committed note call ${interruptedCall + 1} before validating changed state`, () => {
      const config = testConfig()
      const script = [
        ["write_note", { title: "Injury", content: "A grey bandage." }],
        ["edit_note", { note: "Injury", find: "grey", replace: "red" }],
        ["edit_card", { character: "Mira", field: "description", find: "grey coat", replace: "red gown" }]
      ] as const
      return Effect.gen(function* () {
        yield* narrator(script.map(([name]) => name))
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((request, res) => {
              const done = tools(request.body as unknown as Body)
              const next = script[done]
              sse(
                res,
                next
                  ? toolCall(next[0], next[1], `call_${done}`)
                  : completionChunks(["Done."], { prompt_tokens: 20, completion_tokens: 1 })
              )
            })
          ),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const { chat, version, events } = yield* generateReply(api, {
          connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
          model: {},
          mira: { description: "She wears a grey coat.", agent_editable_fields: ["description"] },
          state: mode
        })
        const row = rolloutOf(config.dataDir, version.id)
        // Crash after committing the effect but before saving that call's result.
        const transcript = JSON.parse(row.transcript as string) as Array<{ role: string }>
        const callAt = transcript.findIndex((m) => m.role === "assistant") + interruptedCall * 2
        const db = new DatabaseSync(databaseFile(config.dataDir))
        db.exec("PRAGMA busy_timeout = 5000")
        db.prepare("UPDATE rollout_payloads SET transcript_json = ? WHERE rollout_id = ?").run(
          JSON.stringify(transcript.slice(0, callAt + 1)),
          row.id as string
        )
        db.prepare("UPDATE rollouts SET status = 'interrupted' WHERE id = ?").run(row.id as string)
        db.close()
        const before = bodies(mock.requests())
        const me = yield* api.Whoami()
        const reader = yield* Reader
        const slot = yield* reader.GetSlot({ userId: me.id, slotId: version.slotId })
        const entry = yield* api.ResumeVersion({ versionId: version.id, expectedRowVersion: slot.entry.rowVersion })
        yield* eventually(() => finished(events, entry.version.id) !== undefined)
        assert.strictEqual(finished(events, entry.version.id)!.content, "Done.")
        assert.include(
          (yield* api.ListChatNotes({ chatId: chat.id, slotId: version.slotId })).map((note) => note.doc.title),
          "Injury"
        )
        const after = bodies(mock.requests()).slice(before.length)
        assert.deepStrictEqual(after[0], before[interruptedCall + 1], "the receipt restores the original result")
        const inspect = new DatabaseSync(databaseFile(config.dataDir), { readOnly: true })
        const resumed = rolloutOf(config.dataDir, entry.version.id)
        const receipts = inspect
          .prepare("SELECT tool_call_id FROM rollout_receipts WHERE rollout_id = ?")
          .all(resumed.id as string)
        assert.strictEqual(receipts.length, 3)
        const revisions = inspect
          .prepare("SELECT count(*) AS n FROM entity_revisions WHERE origin_ref = ?")
          .get(`${resumed.id}:call_${interruptedCall}`)
        assert.strictEqual(revisions!.n, 0, "a receipted call makes no new note revisions")
        inspect.close()
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    })

  it.live("a stop mid-tool resumes as a new version that runs the call again, unseen by the model", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const started = yield* Deferred.make<VersionId>()
      let runs = 0
      const registry = yield* ExecutionRegistry
      const holding: RolloutTool<{ readonly topic: string }> = {
        ...lookup(() => Effect.succeed("The lighthouse keeper is called Ansel.")),
        execute: (context) =>
          runs++ === 0
            ? Deferred.succeed(started, context.versionId).pipe(Effect.andThen(Effect.never))
            : Effect.succeed({ text: "The lighthouse keeper is called Ansel." })
      }
      yield* registry.rolloutTools.register(holding as RolloutTool<never>)
      yield* narrator(["look_up"])
      let release: () => void = () => {}
      const held = new Promise<void>((resolve) => (release = resolve))
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider(async (request: Recorded, res: ServerResponse) => {
            const body = request.body as unknown as Body
            if (tools(body) === 0) return sse(res, toolCall("look_up", { topic: "lighthouse" }, "call_1"))
            await held
            sse(res, completionChunks(["Ansel waves."], { prompt_tokens: 20, completion_tokens: 3 }))
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const me = yield* api.Whoami()
      const reader = yield* Reader
      // The tool's first run holds; the test stops the reply there.
      yield* Deferred.await(started).pipe(
        Effect.andThen((versionId) => api.StopGeneration({ versionId })),
        Effect.ignore,
        Effect.forkScoped
      )
      const generated = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
        model: {},
        state: mode
      })
      const stopped = generated.version
      assert.strictEqual(stopped.status, "stopped")
      const before = rolloutOf(config.dataDir, stopped.id)
      assert.strictEqual(before.status, "stopped")

      const slot = yield* reader.GetSlot({ userId: me.id, slotId: stopped.slotId })
      const otherTab = yield* client()
      const raced = yield* Effect.all(
        [api, otherTab].map((tab) =>
          tab.ResumeVersion({ versionId: stopped.id, expectedRowVersion: slot.entry.rowVersion }).pipe(
            Effect.match({
              onSuccess: (entry) => ({ ok: true as const, entry }),
              onFailure: (error) => ({ ok: false as const, error })
            })
          )
        ),
        { concurrency: 2 }
      )
      const accepted = raced.find((result) => result.ok)
      const rejected = raced.find((result) => !result.ok)
      assert.isDefined(accepted)
      assert.isDefined(rejected)
      if (!accepted?.ok || rejected?.ok !== false) return assert.fail("expected one accepted resume")
      assert.strictEqual(rejected.error._tag, "NotResumable")
      const entry = accepted.entry
      const resumedId = entry.version.id
      assert.notStrictEqual(resumedId, stopped.id)
      assert.strictEqual(entry.version.origin, "resumed")
      assert.strictEqual(entry.version.sourceVersionId, stopped.id)
      // While it's being written, another resume of the same reply is refused.
      const again = yield* reader.GetSlot({ userId: me.id, slotId: stopped.slotId })
      const refused = yield* Effect.flip(
        api.ResumeVersion({ versionId: stopped.id, expectedRowVersion: again.entry.rowVersion })
      )
      assert.strictEqual(refused._tag, "NotResumable")
      const liveEdit = yield* Effect.flip(
        api.ResumeFromStep({
          versionId: resumedId,
          step: 0,
          edit: { kind: "arguments", arguments: { topic: "harbour" } },
          expectedRowVersion: again.entry.rowVersion
        })
      )
      assert.strictEqual(liveEdit._tag, "NotResumable")
      release()
      yield* eventually(() => finished(generated.events, resumedId) !== undefined)
      const resumed = finished(generated.events, resumedId)!
      assert.strictEqual(resumed.status, "complete", JSON.stringify(resumed.error))
      assert.strictEqual(resumed.content, "Ansel waves.")
      const inspected = yield* api.GetRunContext({ versionId: resumedId })
      assert.strictEqual(inspected.capture, "captured")
      assert.isNotNull(inspected.model)
      assert.isNotEmpty(inspected.messages)
      assert.strictEqual(runs, 2, "the call was run again")

      // The model was sent its own request again, then the call and its result: as if never stopped.
      const sent = bodies(mock.requests())
      assert.strictEqual(sent.length, 2)
      const [first, second] = sent as [Body, Body]
      assert.deepStrictEqual(second.messages.slice(0, first.messages.length), first.messages)
      assert.deepStrictEqual(second.tools, first.tools)
      assert.deepStrictEqual(second.messages.slice(first.messages.length), [
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "look_up", arguments: '{"topic":"lighthouse"}' } }
          ]
        },
        { role: "tool", tool_call_id: "call_1", content: "The lighthouse keeper is called Ansel." }
      ])
      assert.notInclude(JSON.stringify(second), "Stopped.")

      const after = rolloutOf(config.dataDir, resumedId)
      assert.deepInclude(after, {
        status: "completed",
        parent_rollout_id: before.id,
        mode: "default",
        origin: "resumed",
        source_version_id: stopped.id,
        step_count: 1
      })
      assert.strictEqual(after.snapshot, before.snapshot)
      assert.deepStrictEqual(
        (JSON.parse(after.transcript as string) as Array<{ role: string }>)
          .map((m) => m.role)
          .filter((r) => r !== "system"),
        ["rpRequest", "assistant", "toolResult", "assistant"]
      )
      // The stopped version is as it was.
      assert.strictEqual(rolloutOf(config.dataDir, stopped.id).version_status, "stopped")
      assert.deepInclude((yield* api.GetRolloutSteps({ versionId: resumedId }))[0], { status: "done", tool: "look_up" })
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("a reply interrupted by a restart mid-call resumes with the exact request it would have made", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const registry = yield* ExecutionRegistry
      yield* registry.rolloutTools.register(
        lookup(() => Effect.succeed("The lighthouse keeper is called Ansel.")) as RolloutTool<never>
      )
      yield* narrator(["look_up"])
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((request, res) =>
            tools(request.body as unknown as Body) === 0
              ? sse(res, toolCall("look_up", { topic: "lighthouse" }, "call_1"))
              : sse(res, completionChunks(["Ansel waves."], { prompt_tokens: 20, completion_tokens: 3 }))
          )
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const { version, events } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
        model: {},
        state: mode
      })
      assert.strictEqual(version.content, "Ansel waves.")
      // What a crash during the call leaves: the call saved without its result, and at the
      // next start the rollout and its version interrupted (InterruptRollouts, Generations).
      const row = rolloutOf(config.dataDir, version.id)
      const kept = (JSON.parse(row.transcript as string) as Array<{ role: string }>).slice(0, -2)
      assert.strictEqual(kept.at(-1)?.role, "assistant")
      const db = new DatabaseSync(databaseFile(config.dataDir))
      db.exec("PRAGMA busy_timeout = 5000")
      db.prepare("UPDATE rollout_payloads SET transcript_json = ? WHERE rollout_id = ?").run(
        JSON.stringify(kept),
        row.id as string
      )
      db.prepare("UPDATE rollouts SET status = 'interrupted' WHERE id = ?").run(row.id as string)
      db.close()

      const me = yield* api.Whoami()
      const reader = yield* Reader
      const slot = yield* reader.GetSlot({ userId: me.id, slotId: version.slotId })
      const entry = yield* api.ResumeVersion({ versionId: version.id, expectedRowVersion: slot.entry.rowVersion })
      yield* eventually(() => finished(events, entry.version.id) !== undefined)
      assert.strictEqual(finished(events, entry.version.id)!.content, "Ansel waves.")
      const sent = bodies(mock.requests())
      assert.strictEqual(sent.length, 3)
      assert.deepStrictEqual(sent[2], sent[1], "the resumed request is the one the run had sent")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("text cut off by an error goes on through a prefill, without tools", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const registry = yield* ExecutionRegistry
      yield* registry.rolloutTools.register(lookup(() => Effect.succeed("Ansel.")) as RolloutTool<never>)
      yield* narrator(["look_up"])
      let first = true
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((_request, res) => {
            if (!first) return sse(res, completionChunks(["ves."], { prompt_tokens: 20, completion_tokens: 2 }))
            first = false
            // The text starts, and the connection drops.
            res.writeHead(200, { "content-type": "text/event-stream" })
            res.write(`data: ${JSON.stringify(completionChunks(["Ansel wa"], {})[0])}\n\n`)
            setTimeout(() => res.destroy(), 50)
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const { version, events } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
        model: { prefill: "assistant" },
        state: mode
      })
      assert.strictEqual(version.status, "failed")
      assert.strictEqual(version.content, "Ansel wa")
      const me = yield* api.Whoami()
      const reader = yield* Reader
      const slot = yield* reader.GetSlot({ userId: me.id, slotId: version.slotId })
      const entry = yield* api.ResumeVersion({ versionId: version.id, expectedRowVersion: slot.entry.rowVersion })
      yield* eventually(() => finished(events, entry.version.id) !== undefined)
      const resumed = finished(events, entry.version.id)!
      assert.strictEqual(resumed.status, "complete", JSON.stringify(resumed.error))
      assert.strictEqual(resumed.content, "Ansel waves.")
      const [original, carried] = bodies(mock.requests()) as [Body, Body]
      assert.deepStrictEqual(carried.messages.slice(0, -1), original.messages)
      assert.deepInclude(carried.messages.at(-1), { role: "assistant", content: "Ansel wa" })
      assert.isEmpty(carried.tools ?? [])
      const transcript = JSON.parse(rolloutOf(config.dataDir, entry.version.id).transcript as string) as Array<{
        role: string
        content: Array<{ type: string; text?: string }>
      }>
      assert.deepInclude(transcript.at(-1)!.content, { type: "text", text: "Ansel waves." })
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("a later state call in the same turn runs again after editing an earlier result", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const registry = yield* ExecutionRegistry
      let executions = 0
      yield* registry.rolloutTools.register({
        ...lookup(() => Effect.succeed("A detail.")),
        effect: "chat_state",
        execute: (context) =>
          Effect.gen(function* () {
            executions++
            const { result } = yield* context.writer
              .ApplyRolloutEffect({
                userId: context.userId,
                rolloutId: context.rolloutId,
                toolCallId: context.toolCallId,
                events: [],
                result: `Execution ${executions}`
              })
              .pipe(Effect.orDie)
            return { text: result }
          })
      } as RolloutTool<never>)
      yield* narrator(["look_up"])
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((request, res) => {
            if (tools(request.body as unknown as Body) > 0)
              return sse(res, completionChunks(["Done."], { prompt_tokens: 20, completion_tokens: 1 }))
            const chunks = toolCall("look_up", { topic: "first" }, "c1")
            const delta = chunks[0]!.choices[0]!.delta!
            if (!("tool_calls" in delta)) throw new Error("missing fixture calls")
            delta.tool_calls.push({
              index: 1,
              id: "c2",
              type: "function",
              function: { name: "look_up", arguments: '{"topic":"second"}' }
            })
            sse(res, chunks)
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const { version, events } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
        model: {},
        state: mode
      })
      assert.strictEqual(executions, 2)
      const me = yield* api.Whoami()
      const reader = yield* Reader
      const slot = yield* reader.GetSlot({ userId: me.id, slotId: version.slotId })
      const resumed = yield* api.ResumeFromStep({
        versionId: version.id,
        step: 0,
        edit: { kind: "result", text: "New first result." },
        expectedRowVersion: slot.entry.rowVersion
      })
      yield* eventually(() => finished(events, resumed.version.id) !== undefined)
      assert.strictEqual(finished(events, resumed.version.id)!.status, "complete")
      assert.strictEqual(executions, 3, "the kept call isn't executed; the later call is")
      const sent = bodies(mock.requests())
        .at(-1)!
        .messages.filter((m) => m.role === "tool")
      assert.deepStrictEqual(
        sent.map((m) => m.content),
        ["New first result.", "Execution 3"]
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("editing a step resumes as a new version: kept calls' effects come along, cut ones' don't", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const registry = yield* ExecutionRegistry
      yield* registry.rolloutTools.register(
        lookup(() => Effect.succeed("The lighthouse keeper is called Ansel.")) as RolloutTool<never>
      )
      yield* narrator(["set_presence", "look_up"])
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((request, res) => {
            const done = tools(request.body as unknown as Body)
            if (done === 0) return sse(res, toolCall("set_presence", { character: "Mira", present: false }, "call_1"))
            if (done === 1) return sse(res, toolCall("look_up", { topic: "lighthouse" }, "call_2"))
            sse(res, completionChunks(["Done."], { prompt_tokens: 20, completion_tokens: 1 }))
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const { version, events, chat, mira } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
        model: {},
        state: mode
      })
      assert.strictEqual(version.content, "Done.")
      const me = yield* api.Whoami()
      const reader = yield* Reader
      const absent = Effect.map(
        reader.StateEventsAt({ userId: me.id, chatId: chat.id, slotId: version.slotId }),
        (e) => foldState(e).away
      )
      assert.deepStrictEqual(yield* absent, [mira.entityId])
      // The version says it's an agent reply; the inspector names each step as ResumeFromStep does.
      const shown = (yield* reader.GetSlot({ userId: me.id, slotId: version.slotId })).entry.version
      assert.strictEqual(shown.agent, true)
      assert.strictEqual(shown.steps?.count, 2)
      const callSteps = (run: RunTranscript) =>
        run.entries.flatMap((e) =>
          e.role === "assistant"
            ? e.parts.flatMap((p) => (p.type === "toolCall" ? [[p.id, p.step]] : []))
            : e.role === "toolResult"
              ? [[`${e.toolCallId} result`, e.step]]
              : []
        )
      const first = yield* api.GetRunTranscript({ versionId: version.id })
      assert.deepStrictEqual(callSteps(first), [
        ["call_1", 0],
        ["call_1 result", 0],
        ["call_2", 1],
        ["call_2 result", 1]
      ])
      assert.deepStrictEqual(first.cut, [])
      const resumeFrom = (step: number, edit?: Parameters<typeof api.ResumeFromStep>[0]["edit"]) =>
        Effect.gen(function* () {
          const slot = yield* reader.GetSlot({ userId: me.id, slotId: version.slotId })
          const entry = yield* api.ResumeFromStep({
            versionId: version.id,
            step,
            ...(edit ? { edit } : {}),
            expectedRowVersion: slot.entry.rowVersion
          })
          yield* eventually(() => finished(events, entry.version.id) !== undefined)
          return finished(events, entry.version.id)!
        })

      // Bypassing the browser cannot create a version or send a request with invalid arguments.
      const requestsBefore = mock.requests().length
      const slotBefore = yield* reader.GetSlot({ userId: me.id, slotId: version.slotId })
      const invalid = yield* Effect.flip(
        api.ResumeFromStep({
          versionId: version.id,
          step: 1,
          edit: { kind: "arguments", arguments: {} },
          expectedRowVersion: slotBefore.entry.rowVersion
        })
      )
      assert.strictEqual(invalid._tag, "NotResumable")
      assert.strictEqual(mock.requests().length, requestsBefore)
      const slotAfter = yield* reader.GetSlot({ userId: me.id, slotId: version.slotId })
      assert.strictEqual(slotAfter.entry.rowVersion, slotBefore.entry.rowVersion)
      assert.strictEqual(slotAfter.entry.version.id, version.id)

      // A new result for the lookup: Mira's going away was before it, so it holds.
      const edited = yield* resumeFrom(1, { kind: "result", text: "The keeper is called Brann." })
      assert.strictEqual(edited.status, "complete", JSON.stringify(edited.error))
      assert.strictEqual(edited.origin, "resumed")
      const lastSent = bodies(mock.requests()).at(-1)!
      assert.deepInclude(lastSent.messages.at(-1), { role: "tool", content: "The keeper is called Brann." })
      assert.deepStrictEqual(yield* absent, [mira.entityId])
      const branch = new DatabaseSync(databaseFile(config.dataDir), { readOnly: true })
      const cut = branch
        .prepare("SELECT reason FROM rollout_branches WHERE rollout_id = ?")
        .all(rolloutOf(config.dataDir, edited.id).id as string)
      branch.close()
      assert.deepStrictEqual(
        cut.map((r) => r.reason),
        ["edit"]
      )
      // The inspector shows what the edit cut, folded where the kept run ends: after the new result.
      const editedRun = yield* api.GetRunTranscript({ versionId: edited.id })
      assert.strictEqual(editedRun.cut.length, 1)
      const [span] = editedRun.cut
      assert.strictEqual(span!.reason, "edit")
      assert.deepInclude(editedRun.entries[span!.at - 1], { role: "toolResult", text: "The keeper is called Brann." })
      assert.deepStrictEqual(
        span!.entries.map((e) => e.role),
        ["assistant", "toolResult", "assistant"]
      )
      assert.deepInclude(span!.entries[1], { text: "The lighthouse keeper is called Ansel.", toolCallId: "call_2" })
      assert.isUndefined((span!.entries[1] as { step?: number }).step, "a cut span's steps aren't the version's")

      // A later presence choice from the user must still follow the copied tool effect.
      yield* api.ChangeCast({
        chatId: chat.id,
        slotId: version.slotId,
        change: { _tag: "Away", entityId: mira.entityId, away: false }
      })
      const keptAgain = yield* resumeFrom(1, { kind: "result", text: "The keeper is Brann." })
      assert.strictEqual(keptAgain.status, "complete", JSON.stringify(keptAgain.error))
      assert.deepStrictEqual(yield* absent, [], "the user's later choice wins on Resume")

      // New arguments for the first call: it runs again under a new id, and her going away goes.
      const rerun = yield* resumeFrom(0, { kind: "arguments", arguments: { character: "Mira", present: true } })
      assert.strictEqual(rerun.status, "complete", JSON.stringify(rerun.error))
      assert.deepStrictEqual(yield* absent, [])
      const sentAfter = bodies(mock.requests())
      const rerunFirst = sentAfter.at(-2)!
      const calledWith = (rerunFirst.messages.at(-2) as { tool_calls: Array<{ id: string; function: unknown }> })
        .tool_calls[0]!
      assert.notStrictEqual(calledWith.id, "call_1")
      assert.deepStrictEqual(calledWith.function, {
        name: "set_presence",
        arguments: '{"character":"Mira","present":true}'
      })
      const db = new DatabaseSync(databaseFile(config.dataDir), { readOnly: true })
      const presence = db
        .prepare("SELECT value_json FROM state_events WHERE version_id = ? AND key = 'away.set'")
        .all(rerun.id)
      db.close()
      assert.strictEqual(presence.length, 1, "only the re-run call's effect")
      // The edited and re-run versions are new; the first is unchanged and still selectable.
      assert.strictEqual(rolloutOf(config.dataDir, version.id).version_status, "complete")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})
