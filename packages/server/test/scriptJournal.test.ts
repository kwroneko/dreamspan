// The durable record of `run_js` (spec/JAVASCRIPT.md §7). Synthetic chats, code and results only;
// no script runs here: each test plays the host's part, step by step.
import { newCardDoc } from "@dreamspan/shared/editing.ts"
import { NewVersion, type SlotId } from "@dreamspan/shared/chat.ts"
import { SCRIPT_CALL_PREFIX, SCRIPT_LIMITS, type ScriptRecovery } from "@dreamspan/shared/scriptJournal.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { assert, describe, it } from "@effect/vitest"
import { Effect, type Scope } from "effect"
import type { HttpServer } from "effect/http"
import { planStepResume } from "../src/agent/resume.ts"
import { scriptJournal, scriptRecovery, usesReservedCallId, withScriptCalls } from "../src/agent/scriptJournal.ts"
import { agentTool, messageAgentTool } from "../src/agent/subagents.ts"
import { visualMediaTools } from "../src/agent/tools/visualMedia.ts"
import type { RolloutTool } from "../src/agent/tools.ts"
import { stageBoundaryMessage } from "../src/agent/workflowEngine.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { OPEN_LIBRARY } from "./support/libraryGrants.ts"
import { secondConnection } from "./support/subagentFlow.ts"

type Statement = Parameters<typeof fixtureSql>[1][number]
const CODE = "const roll = await tools.roll_dice({ expression: '1d20' })\nreturn roll.text"

const call = (id: string, name = "run_js", at = 1): AgentMessage =>
  ({
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: { code: CODE } }],
    timestamp: at
  }) as unknown as AgentMessage
const answer = (id: string, text: string, name = "run_js"): AgentMessage =>
  ({
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 2
  }) as unknown as AgentMessage

const setup = (dataDir: string, kind: "workshop" | "generation" = "workshop") =>
  Effect.gen(function* () {
    const api = yield* client()
    const reader = yield* Reader
    const writer = yield* Writer
    const userId = (yield* api.Whoami()).id as UserId
    const chat = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
    const sql = (...statements: ReadonlyArray<Statement>) => fixtureSql(dataDir, statements)
    const said = yield* writer.AppendMessage({
      userId,
      chatId: chat.id,
      forkId: chat.currentForkId,
      parentSlotId: chat.activeLeafSlotId as SlotId | null,
      branch: false,
      commitDraft: null,
      version: new NewVersion({
        speakerEntityId: null,
        writer: "model",
        content: "",
        status: "generating",
        macroMode: "verbatim",
        origin: "generated"
      })
    })
    const versionId = said.version.id
    const rolloutId = `run-${versionId}`
    yield* sql(
      {
        sql: `INSERT INTO rollouts(id,chat_id,fork_id,kind,status,slot_id,role,request_class,mode,created_at,updated_at)
          VALUES(?,?,?,?,'running',?,'assistant','interactive','default',1,1)`,
        params: [rolloutId, chat.id, said.forkId, kind, said.slotId]
      },
      {
        sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES(?,?,'[]')",
        params: [rolloutId, JSON.stringify({ agent: { contract: "final_text" } })]
      },
      { sql: "UPDATE versions SET rollout_id=? WHERE id=?", params: [rolloutId, versionId] }
    )
    const journalOf = (run: string, scope: string | null = null) =>
      scriptJournal({ reader, writer, userId, rolloutId: run, scope })
    /** The run ends, with this transcript saved. */
    const end = (run: string, version: string, status: string, transcript: ReadonlyArray<AgentMessage>) =>
      sql(
        { sql: "UPDATE rollouts SET status=? WHERE id=?", params: [status, run] },
        {
          sql: "UPDATE rollout_payloads SET transcript_json=? WHERE rollout_id=?",
          params: [JSON.stringify(transcript), run]
        },
        {
          sql: "UPDATE version_records SET status=? WHERE id=?",
          params: [status === "completed" ? "complete" : "stopped", version]
        }
      )
    /** The slot's, which every new version of it is checked against. */
    const rowVersion = Effect.map(
      reader.GetSlot({ userId, slotId: said.slotId, forkId: said.forkId }),
      ({ entry }) => entry.rowVersion
    )
    const next = (
      version: string,
      status: "generating" | "complete" = "generating",
      origin: "resumed" | "edited" = "resumed"
    ) =>
      new NewVersion({
        speakerEntityId: null,
        writer: "model",
        content: "",
        status,
        macroMode: "verbatim",
        origin,
        sourceVersionId: version as never
      })
    const resume = (
      version: string,
      keptCalls: ReadonlyArray<string>,
      transcript: ReadonlyArray<AgentMessage>,
      to: string
    ) =>
      Effect.gen(function* () {
        return yield* writer.StartResumedVersion({
          userId,
          versionId: version as never,
          forkId: said.forkId,
          expectedRowVersion: yield* rowVersion,
          rolloutId: to,
          version: next(version),
          transcript: JSON.stringify(transcript),
          steps: 1,
          keptCalls,
          branch: null
        })
      })
    const refs = (version: string) =>
      Effect.map(
        sql({ sql: "SELECT origin_ref AS ref FROM state_events WHERE version_id=? ORDER BY seq", params: [version] }),
        ([rows]) => rows!.map((row) => row["ref"] as string)
      )
    return {
      api,
      reader,
      writer,
      userId,
      chat,
      sql,
      versionId,
      slotId: said.slotId,
      forkId: said.forkId,
      rolloutId,
      journal: journalOf(rolloutId),
      journalOf,
      end,
      rowVersion,
      next,
      resume,
      refs
    }
  })
type Setup = Effect.Success<ReturnType<typeof setup>>

/** One call taken as far as `dispatched`. */
const dispatched = (
  t: Setup,
  scriptId: string,
  tool: string,
  recovery: ScriptRecovery,
  args: unknown = {},
  run = t.journal
) =>
  Effect.gen(function* () {
    const issued = yield* run.issue(scriptId, { tool, recovery, args })
    yield* run.dispatch(scriptId, issued.callId)
    return issued
  })
const began = (t: Setup, outer = "1", run = t.journal) =>
  Effect.gen(function* () {
    const started = yield* run.start(outer, CODE)
    assert.strictEqual(started.state, "started")
    return started.scriptId!
  })
/** A state event written with its receipt, as a chat-state tool does. */
const applied = (t: Setup, rolloutId: string, receiptId: string, name: string) =>
  t.writer.ApplyRolloutEffect({
    userId: t.userId,
    rolloutId,
    toolCallId: receiptId,
    events: [{ key: "var.set", value: { name, value: 1 } } as never],
    result: `${name} saved`
  })
const reason = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => {
    const refused = error as { readonly _tag: string; readonly reason?: string }
    return refused.reason ?? refused._tag
  })

const test = (
  name: string,
  body: (dataDir: string) => Effect.Effect<void, unknown, Reader | Writer | HttpServer.HttpServer | Scope.Scope>
) =>
  it.live(name, () => {
    const config = testConfig()
    return body(config.dataDir).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

describe("script journal", () => {
  test("records each step, stores bodies once and replays the exact result", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const scriptId = yield* began(t)
      assert.strictEqual(yield* reason(t.journal.start("1", CODE)), "busy")
      assert.strictEqual(yield* reason(t.journal.start("1", "return 2")), "changed")

      const roll = yield* dispatched(t, scriptId, "roll_dice", "read", { expression: "1d20" })
      const again = yield* dispatched(t, scriptId, "roll_dice", "read", { expression: "1d20" })
      assert.isTrue(roll.callId.startsWith(SCRIPT_CALL_PREFIX))
      assert.notStrictEqual(roll.callId, again.callId)
      assert.deepStrictEqual([roll.ordinal, again.ordinal], [0, 1])
      const output = { text: "1d20 = 17", data: { total: 17 } }
      // They finish out of order and keep the order they were asked in.
      yield* t.journal.settle(scriptId, again.callId, { status: "completed", output })
      assert.strictEqual(
        yield* reason(t.journal.finish(scriptId, { status: "completed", result: { text: "17", isError: false } })),
        "unsettled"
      )
      yield* t.journal.settle(scriptId, roll.callId, { status: "completed", output, media: ["gone"], loads: ["maps"] })
      const late = yield* t.journal.settle(scriptId, roll.callId, { status: "failed" })
      assert.deepStrictEqual(late, { status: "completed", recorded: false })

      const result = { text: "17 \u2014 <done>", isError: false }
      const finished = yield* t.journal.finish(scriptId, { status: "completed", result, counters: { activeMs: 4 } })
      assert.deepStrictEqual(finished, { ...result, replayed: false })
      const other = yield* t.journal.finish(scriptId, { status: "failed", result: { text: "other", isError: true } })
      assert.deepStrictEqual(other, { ...result, replayed: true })
      assert.deepStrictEqual(yield* t.journal.start("1", CODE), { state: "replay", scriptId, result })
      assert.deepStrictEqual(
        yield* t.reader.RolloutToolReceipt({ userId: t.userId, rolloutId: t.rolloutId, toolCallId: "1" }),
        result
      )
      assert.strictEqual(
        yield* reason(t.journal.issue(scriptId, { tool: "x", recovery: "read", args: {} })),
        "not_running"
      )

      const [run] = yield* t.journal.scripts({ detail: true })
      assert.strictEqual(run!.source, CODE)
      assert.strictEqual(run!.status, "completed")
      assert.deepStrictEqual(run!.result, result)
      assert.deepStrictEqual(run!.counters, { activeMs: 4 })
      assert.deepStrictEqual(
        run!.calls.map((c) => c.callId),
        [roll.callId, again.callId]
      )
      assert.deepStrictEqual(run!.calls[0]!.args, { expression: "1d20" })
      assert.deepStrictEqual(run!.calls[0]!.output, output)
      assert.deepStrictEqual(run!.calls[0]!.media, [{ id: "gone", available: false }])
      assert.deepStrictEqual(run!.calls[0]!.loads, ["maps"])
      const [brief] = yield* t.journal.scripts()
      assert.isUndefined(brief!.source)
      assert.isUndefined(brief!.calls[0]!.output)
      // Code, one set of arguments, one output, one result.
      const [bodies] = yield* t.sql({ sql: "SELECT count(*) AS n FROM script_payloads" })
      assert.strictEqual(bodies![0]!["n"], 4)
    }))

  test("refuses reserved ids, other users, oversized code, unanswered approvals and too many calls", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      assert.strictEqual(yield* reason(t.journal.start(`${SCRIPT_CALL_PREFIX}1`, CODE)), "reserved_id")
      assert.strictEqual(yield* reason(t.journal.start("big", "x".repeat(SCRIPT_LIMITS.sourceBytes + 1))), "limit")
      const scriptId = yield* began(t)
      const other = scriptJournal({
        reader: t.reader,
        writer: t.writer,
        userId: "someone-else" as UserId,
        rolloutId: t.rolloutId,
        scope: null
      })
      const asked = yield* t.journal.issue(scriptId, { tool: "delete_card", recovery: "external", args: {} })
      for (const attempt of [
        other.start("2", CODE),
        other.issue(scriptId, { tool: "x", recovery: "read", args: {} }),
        other.dispatch(scriptId, asked.callId),
        other.settle(scriptId, asked.callId, { status: "failed" }),
        other.interrupt(scriptId),
        other.scripts(),
        other.uncertain("x", {})
      ])
        assert.strictEqual(yield* reason(attempt as Effect.Effect<unknown, unknown>), "NotFound")

      const approval = (status: string, answered: string | null) => ({
        sql: `INSERT OR REPLACE INTO tool_approvals(rollout_id,tool_call_id,digest,capability,prompt_json,status,answer,created_at,answered_at)
          VALUES(?,?,'d','library.write','{}',?,?,1,?)`,
        params: [t.rolloutId, asked.callId, status, answered, answered === null ? null : 2]
      })
      yield* t.sql(approval("pending", null))
      assert.strictEqual(yield* reason(t.journal.dispatch(scriptId, asked.callId)), "approval")
      yield* t.sql({ sql: "DELETE FROM tool_approvals" }, approval("used", "allow"))
      yield* t.journal.dispatch(scriptId, asked.callId)

      yield* t.sql({
        sql: `INSERT INTO script_calls(script_id,ordinal,call_id,receipt_id,tool,recovery,status,digest,args_bytes,issued_at,ended_at)
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
          SELECT ?,i,'dsjs_'||i,'dsjs_'||i,'read_note','read','cancelled','d',2,1,1 FROM n`,
        params: [SCRIPT_LIMITS.calls - 1, scriptId]
      })
      assert.strictEqual(yield* reason(t.journal.issue(scriptId, { tool: "x", recovery: "read", args: {} })), "limit")
    }))

  test("keeps the start of an oversized output and marks it", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const scriptId = yield* began(t)
      const large = yield* dispatched(t, scriptId, "search", "read")
      // The cut would fall inside the emoji.
      const text = `${"a".repeat(SCRIPT_LIMITS.excerptChars - 1)}\u{1f319}${"b".repeat(SCRIPT_LIMITS.outputBytes)}`
      yield* t.journal.settle(scriptId, large.callId, { status: "completed", output: { text, data: { rows: [1] } } })
      const [run] = yield* t.journal.scripts({ detail: true })
      assert.isTrue(run!.calls[0]!.truncated)
      assert.deepStrictEqual(run!.calls[0]!.output, { text: "a".repeat(SCRIPT_LIMITS.excerptChars - 1) })
    }))

  test("two stages may reuse a provider id; each child is scoped once", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir, "generation")
      const [scribe, keeper] = [t.journalOf(t.rolloutId, "scribe"), t.journalOf(t.rolloutId, "keeper")]
      const first = yield* began(t, "1", scribe)
      const second = yield* began(t, "1", keeper)
      const child = yield* dispatched(t, first, "set_note", "receipted", {}, scribe)
      assert.strictEqual(child.receiptId, `scribe:${child.callId}`)
      yield* applied(t, t.rolloutId, child.receiptId, "a")
      yield* scribe.settle(first, child.callId, { status: "completed", output: { text: "a saved" } })
      yield* scribe.finish(first, { status: "completed", result: { text: "one", isError: false } })
      yield* keeper.finish(second, { status: "completed", result: { text: "two", isError: false } })
      const runs = yield* t.journal.scripts()
      assert.deepStrictEqual(
        runs.map((run) => [run.scope, run.receiptId, run.result!.text]),
        [
          ["scribe", "scribe:1", "one"],
          ["keeper", "keeper:1", "two"]
        ]
      )
      assert.deepStrictEqual(runs[0]!.calls[0]!.state, ["var.set"])
    }))
})

const mcpCall = (t: Setup, callId: string, status: string) => ({
  sql: `INSERT INTO mcp_calls(id,owner_user_id,connection_id,connection_revision,method,tool,purpose,chat_id,rollout_id,tool_call_id,status,started_at,ended_at)
    VALUES(?,?,'server',0,'tools/call','send','workshop',?,?,?,?,1,2)`,
  params: [`sent-${callId}`, t.userId, t.chat.id, t.rolloutId, callId, status]
})

describe("interrupted scripts", () => {
  test("settles open calls from receipts and the MCP ledger, never by running them", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      yield* t.sql({
        sql: "INSERT INTO mcp_connections(id,owner_user_id,name,key,transport,url,created_at,updated_at) VALUES('server',?,'S','s','streamable-http','https://mcp.example.test/',1,1)",
        params: [t.userId]
      })
      const scriptId = yield* began(t)
      const roll = yield* dispatched(t, scriptId, "roll_dice", "read")
      yield* t.journal.settle(scriptId, roll.callId, {
        status: "completed",
        output: { text: "1d20 = 3\nVisibility: hidden DM roll" }
      })
      const saved = yield* dispatched(t, scriptId, "set_note", "receipted", { a: 1 })
      yield* applied(t, t.rolloutId, saved.receiptId, "kept")
      const unsaved = yield* dispatched(t, scriptId, "set_note", "receipted", { a: 2 })
      const reading = yield* dispatched(t, scriptId, "read_note", "read")
      const unsent = yield* dispatched(t, scriptId, "mcp_s_send", "mcp", { n: 1 })
      const answered = yield* dispatched(t, scriptId, "mcp_s_send", "mcp", { n: 2 })
      const lost = yield* dispatched(t, scriptId, "mcp_s_send", "mcp", { n: 3, to: "x" })
      const shell = yield* dispatched(t, scriptId, "bash", "external", { command: "true" })
      const waiting = yield* t.journal.issue(scriptId, { tool: "delete_card", recovery: "external", args: {} })
      yield* t.sql(mcpCall(t, answered.callId, "complete"), mcpCall(t, lost.callId, "interrupted"), {
        sql: `INSERT INTO tool_approvals(rollout_id,tool_call_id,digest,capability,prompt_json,status,created_at)
          VALUES(?,?,'d','library.write','{}','pending',1)`,
        params: [t.rolloutId, waiting.callId]
      })
      // A live run is never reconciled under its own feet.
      assert.deepStrictEqual(yield* t.writer.ReconcileRolloutScripts({ userId: t.userId, rolloutId: t.rolloutId }), {
        closed: 0,
        restartable: []
      })
      yield* t.writer.InterruptRollouts()

      const [run] = yield* t.journal.scripts({ detail: true })
      assert.strictEqual(run!.status, "interrupted")
      const status = new Map(run!.calls.map((c) => [c.callId, c.status]))
      assert.deepStrictEqual(
        [roll, saved, unsaved, reading, unsent, answered, lost, shell, waiting].map((c) => status.get(c.callId)),
        [
          "completed",
          "completed",
          "cancelled",
          "cancelled",
          "cancelled",
          "completed",
          "unknown",
          "unknown",
          "cancelled"
        ]
      )
      assert.strictEqual(run!.calls[1]!.output!.text, "kept saved")
      assert.strictEqual(run!.calls[8]!.approval, "cancelled")
      const text = run!.result!.text
      assert.isTrue(run!.result!.isError)
      assert.include(text, "1d20 = 3 · Visibility: hidden DM roll")
      assert.include(text, `set_note (${saved.callId}): kept saved`)
      // What the server answered isn't called done, and what may have happened is still to be checked.
      assert.include(text, `May have happened:\n- mcp_s_send (${lost.callId})`)
      assert.include(
        text,
        `Done, and still in effect:\n- set_note (${saved.callId}): kept saved\nAnswered by a server:`
      )
      assert.include(text, `Answered by a server:\n- mcp_s_send (${answered.callId}): The server answered`)
      assert.include(
        text,
        "Don't repeat changes or rolls, but a lookup can be repeated if needed. Check what may have happened before doing it again."
      )
      assert.include(text, "Not done: 4")

      // Resumed: the model goes on from that text, and the uncertain action isn't repeated by itself.
      yield* t.end(t.rolloutId, t.versionId, "interrupted", [call("1")])
      const resumed = yield* t.resume(t.versionId, ["1"], [call("1")], "resumed-run")
      const after = t.journalOf("resumed-run")
      const replayed = yield* after.start("1", CODE)
      assert.strictEqual(replayed.state === "replay" ? replayed.result.text : "", text)
      assert.strictEqual(yield* after.uncertain("mcp_s_send", { to: "x", n: 3 }), lost.callId)
      assert.isNull(yield* after.uncertain("mcp_s_send", { to: "x", n: 1 }))
      const second = yield* began(t, "2", after)
      const repeat = { tool: "mcp_s_send", recovery: "mcp" as const, args: { to: "x", n: 3 } }
      assert.strictEqual(yield* reason(after.issue(second, repeat)), "uncertain")
      yield* after.issue(second, { ...repeat, repeatUncertain: true })
      assert.deepStrictEqual(yield* t.refs(resumed.version.id), [`resumed-run:${saved.receiptId}`])
    }))

  test("a cancelled call is what storage proves it is", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const scriptId = yield* began(t)
      const saved = yield* dispatched(t, scriptId, "set_note", "receipted")
      yield* applied(t, t.rolloutId, saved.receiptId, "kept")
      const shell = yield* dispatched(t, scriptId, "bash", "external")
      const idle = yield* t.journal.issue(scriptId, { tool: "bash", recovery: "external", args: { n: 1 } })
      const settle = (callId: string) => t.journal.settle(scriptId, callId, { status: "cancelled" })
      assert.strictEqual((yield* settle(saved.callId)).status, "completed")
      assert.strictEqual((yield* settle(shell.callId)).status, "unknown")
      assert.strictEqual((yield* settle(idle.callId)).status, "cancelled")
      const ended = yield* t.journal.interrupt(scriptId, true)
      assert.include(ended.text, "was stopped")
      assert.deepStrictEqual(yield* t.journal.interrupt(scriptId), { ...ended, replayed: true })
      assert.strictEqual((yield* t.journal.scripts())[0]!.status, "stopped")
    }))

  test("code whose helper was lost before any call starts once more, and only once", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const scriptId = yield* began(t)
      yield* t.end(t.rolloutId, t.versionId, "stopped", [call("1")])
      assert.isTrue((yield* t.journal.scripts())[0]!.restartable)
      const second = yield* t.resume(t.versionId, ["1"], [call("1")], "second")
      const after = t.journalOf("second")
      assert.strictEqual((yield* after.scripts())[0]!.sourceScriptId, scriptId)
      assert.strictEqual(yield* reason(after.start("1", "return 2")), "changed")
      assert.strictEqual((yield* after.start("1", CODE)).state, "restarted")
      assert.strictEqual(yield* reason(after.start("1", CODE)), "busy")
      yield* t.end("second", second.version.id, "stopped", [call("1")])
      yield* t.resume(second.version.id, ["1"], [call("1")], "third")
      const third = yield* t.journalOf("third").start("1", CODE)
      assert.strictEqual(third.state, "replay")
      assert.include(third.state === "replay" ? third.result.text : "", "had not used any tool")
    }))
})

const connection = (t: Setup) => ({
  sql: "INSERT INTO mcp_connections(id,owner_user_id,name,key,transport,url,created_at,updated_at) VALUES('server',?,'S','s','streamable-http','https://mcp.example.test/',1,1)",
  params: [t.userId]
})
const receipt = (rolloutId: string, receiptId: string, text: string, isError: boolean) => ({
  sql: "INSERT INTO rollout_receipts(rollout_id,tool_call_id,result_json,is_error,created_at) VALUES(?,?,?,?,1)",
  params: [rolloutId, receiptId, JSON.stringify(text), isError ? 1 : 0]
})
const spawn = (t: Setup, id: string, callId: string, status: string, run = t.rolloutId, kind = "workshop") => [
  {
    sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at,spawned_by_rollout_id,spawned_by_call_id,agent_handle)
      VALUES(?,?,?,?,'subagent','interactive',1,1,?,?,?)`,
    params: [id, t.chat.id, kind, status, run, callId, id]
  },
  { sql: "INSERT INTO rollout_payloads(rollout_id,transcript_json) VALUES(?,'[]')", params: [id] }
]

describe("actions that may have happened", () => {
  test("paid and subagent tools cut off are never taken for reads, and a started subagent is named", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const scriptId = yield* began(t)
      const use = (tool: unknown, args: unknown) => {
        const real = tool as RolloutTool<never>
        return dispatched(t, scriptId, real.id, scriptRecovery(real), args)
      }
      const image = visualMediaTools.find((tool) => tool.id === "generate_image")
      const paid = yield* use(image, { prompt: "a harbor" })
      const cut = yield* use(agentTool, { task: "count the gulls" })
      const done = yield* use(agentTool, { task: "count the boats" })
      const sent = yield* use(messageAgentTool, { agent: "scout-1", message: "go on" })
      yield* t.sql(...spawn(t, "scout-1", cut.callId, "running"), ...spawn(t, "scout-2", done.callId, "completed"))
      yield* t.writer.InterruptRollouts()

      const [run] = yield* t.journal.scripts({ detail: true })
      assert.deepStrictEqual(
        run!.calls.map((c) => [c.callId, c.status]),
        [
          [paid.callId, "unknown"],
          [cut.callId, "unknown"],
          [done.callId, "completed"],
          [sent.callId, "unknown"]
        ]
      )
      const text = run!.result!.text
      assert.include(text, `generate_image (${paid.callId}): It may already have happened.`)
      assert.include(text, `agent (${cut.callId}): Subagent “scout-1” was started and stopped before it finished.`)
      assert.include(text, `agent (${done.callId}): Subagent “scout-2” finished`)
      // The run that carries on isn't given the same image or subagent twice.
      yield* t.end(t.rolloutId, t.versionId, "interrupted", [call("1")])
      yield* t.resume(t.versionId, ["1"], [call("1")], "resumed-run")
      const after = t.journalOf("resumed-run")
      const second = yield* began(t, "2", after)
      for (const [tool, args] of [
        ["generate_image", { prompt: "a harbor" }],
        ["agent", { task: "count the gulls" }]
      ] as const) {
        assert.isNotNull(yield* after.uncertain(tool, args))
        assert.strictEqual(yield* reason(after.issue(second, { tool, recovery: "external", args })), "uncertain")
      }
    }))

  test("an MCP request without an answer may have happened, whatever the tool reported", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      yield* t.sql(connection(t))
      const scriptId = yield* began(t)
      const send = (n: number) => dispatched(t, scriptId, "mcp_s_send", "mcp", { n })
      const said = "S gave no answer within 30 s. It may still have happened."
      const settled = yield* Effect.forEach(
        [
          ["timeout", "unknown"],
          ["failed", "unknown"],
          ["cancelled", "unknown"],
          ["interrupted", "unknown"],
          ["running", "unknown"],
          ["error", "failed"],
          // It answered, and its answer was an error.
          ["complete", "failed"],
          [null, "failed"]
        ] as const,
        ([ledger, expected], n) =>
          Effect.gen(function* () {
            const made = yield* send(n)
            if (ledger !== null) {
              const row = mcpCall(t, made.callId, ledger)
              yield* t.sql(ledger === "running" ? { ...row, sql: row.sql.replace("1,2)", "1,NULL)") } : row)
            }
            const error = { code: "tool_error", message: said }
            const result = yield* t.journal.settle(scriptId, made.callId, {
              status: "failed",
              output: { text: said },
              error
            })
            assert.deepStrictEqual([ledger, result.status], [ledger, expected])
            return made
          })
      )
      const [run] = yield* t.journal.scripts({ detail: true })
      assert.deepStrictEqual(run!.calls[0]!.output, { text: said })
      assert.strictEqual(run!.calls[0]!.error!.message, said)
      // An answer that did come stands, though the ledger wasn't closed.
      const answered = yield* send(20)
      yield* t.sql(mcpCall(t, answered.callId, "interrupted"))
      assert.strictEqual(
        (yield* t.journal.settle(scriptId, answered.callId, { status: "completed", output: { text: "sent" } })).status,
        "completed"
      )

      // Never settled: the error receipt the session saved for a timeout doesn't prove a failure either.
      const [timedOut, refused] = [yield* send(30), yield* send(31)]
      yield* t.sql(
        mcpCall(t, timedOut.callId, "timeout"),
        receipt(t.rolloutId, timedOut.receiptId, said, true),
        mcpCall(t, refused.callId, "error"),
        receipt(t.rolloutId, refused.receiptId, "No such address.", true)
      )
      yield* t.writer.InterruptRollouts()
      const [ended] = yield* t.journal.scripts({ detail: true })
      const last = ended!.calls.slice(-2)
      assert.deepStrictEqual(
        last.map((c) => [c.status, c.output!.text]),
        [
          ["unknown", said],
          ["failed", "No such address."]
        ]
      )
      assert.include(ended!.result!.text, `mcp_s_send (${timedOut.callId}): ${said}`)
      assert.strictEqual(yield* t.journal.uncertain("mcp_s_send", { n: 30 }), timedOut.callId)
      assert.strictEqual(yield* t.journal.uncertain("mcp_s_send", { n: 0 }), settled[0]!.callId)
      assert.isNull(yield* t.journal.uncertain("mcp_s_send", { n: 31 }))
    }))

  test("Resume from an earlier step finds what a later script of the turn may have done", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const first = yield* began(t, "1")
      yield* t.journal.finish(first, { status: "completed", result: { text: "one", isError: false } })
      const second = yield* began(t, "2")
      const action = { tool: "bash", recovery: "external" as const, args: { command: "send" } }
      const sent = yield* dispatched(t, second, action.tool, action.recovery, action.args)
      const turn = {
        ...call("1"),
        content: ["1", "2"].map((id) => ({ type: "toolCall", id, name: "run_js", arguments: { code: CODE } }))
      } as unknown as AgentMessage
      const request = { role: "rpRequest", timestamp: 0 } as AgentMessage
      const transcript = [request, turn, answer("1", "one")]
      yield* t.end(t.rolloutId, t.versionId, "interrupted", transcript)
      // Its journal is still open: the run it left counts all the same.
      assert.strictEqual(yield* t.journal.uncertain(action.tool, action.args), sent.callId)
      yield* t.journal.reconcile()

      const plan = planStepResume(JSON.stringify(transcript), [], 0, undefined, "new")
      assert.isTrue("keptCalls" in plan)
      if (!("keptCalls" in plan)) return
      assert.deepStrictEqual(plan.keptCalls, ["1"])
      const resumed = yield* t.resume(t.versionId, plan.keptCalls, plan.transcript, "resumed-run")
      const after = t.journalOf("resumed-run")
      assert.lengthOf(yield* after.scripts(), 1)
      const again = yield* after.start("2", CODE)
      assert.strictEqual(again.state, "started")
      assert.strictEqual(yield* reason(after.issue(again.scriptId!, action)), "uncertain")
      assert.strictEqual(yield* after.uncertain(action.tool, action.args), sent.callId)
      yield* after.issue(again.scriptId!, { ...action, repeatUncertain: true })

      // And through a second Resume.
      yield* t.end("resumed-run", resumed.version.id, "stopped", plan.transcript)
      yield* t.resume(resumed.version.id, ["1"], plan.transcript, "third-run")
      const third = t.journalOf("third-run")
      const outer = yield* third.start("2", CODE)
      assert.strictEqual(yield* reason(third.issue(outer.scriptId!, action)), "uncertain")
    }))

  test("parallel stages' direct calls with one provider id keep their own evidence, also when cut", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir, "generation")
      yield* t.sql({
        sql: "INSERT INTO mcp_connections(id,owner_user_id,name,key,transport,url,created_at,updated_at) VALUES('server',?,'S','s','streamable-http','https://mcp.example.test/',1,1)",
        params: [t.userId]
      })
      const stage = (stageId: string, ...messages: ReadonlyArray<AgentMessage>) => [
        stageBoundaryMessage({ stageId, stageName: stageId, kind: "stage" }),
        ...messages
      ]
      const send = (id: string) => call(id, "mcp_s_send")
      const kept = stage("b", send("call_0"), answer("call_0", "sent", "mcp_s_send"))
      const transcript = [
        ...stage("a", send("call_0")),
        ...kept,
        // Older runs kept the bare id: unanswered, it may be either stage's.
        ...stage("c", send("old")),
        ...stage("d", send("old")),
        // Only one stage has this one, so its answer counts.
        ...stage("e", send("alone")),
        // One question that only waited says nothing of the other stage's action.
        ...stage("f", call("asked", "bash")),
        ...stage("g", call("asked", "bash"))
      ]
      yield* t.sql(
        mcpCall(t, "a:call_0", "timeout"),
        mcpCall(t, "b:call_0", "complete"),
        mcpCall(t, "old", "interrupted"),
        mcpCall(t, "alone", "complete"),
        {
          sql: `INSERT INTO tool_approvals(rollout_id,tool_call_id,digest,capability,prompt_json,status,created_at)
            VALUES(?,'g:asked','d','c','{}','pending',1)`,
          params: [t.rolloutId]
        }
      )
      yield* t.end(t.rolloutId, t.versionId, "interrupted", transcript)
      yield* t.resume(t.versionId, ["b:call_0", "call_0"], kept, "resumed-run")
      const open = yield* t.reader.UncertainDirectCalls({ userId: t.userId, rolloutId: "resumed-run" })
      assert.deepStrictEqual(
        open.map((c) => [c.stage, c.toolCallId, c.server]),
        [
          ["a", "call_0", "open"],
          ["c", "old", "open"],
          ["d", "old", "open"],
          ["f", "asked", null]
        ]
      )
      const ledger = (toolCallId: string, bareCallId: string) =>
        Effect.map(
          t.reader.McpCallsFor({ userId: t.userId, rolloutId: "resumed-run", toolCallId, bareCallId }),
          (rows) => rows.map((row) => row.status)
        )
      assert.deepStrictEqual(yield* ledger("a:call_0", "call_0"), ["timeout"])
      assert.deepStrictEqual(yield* ledger("b:call_0", "call_0"), ["complete"])
      assert.deepStrictEqual(yield* ledger("c:old", "old"), ["interrupted"])
    }))

  test("an action recorded before its secret changed is still found, by what it doesn't hide", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const scriptId = yield* began(t)
      const lost = (tool: string, args: unknown) =>
        Effect.gen(function* () {
          const sent = yield* dispatched(t, scriptId, tool, "external", args)
          yield* t.journal.settle(scriptId, sent.callId, { status: "unknown" })
          return sent.callId
        })
      const hidden = yield* lost("send", { to: "Mira", key: "[redacted]" })
      const plain = yield* lost("post", { to: "Mira", key: "synthetic-new" })
      const { uncertain, issue } = t.journal
      // Its secret isn't one any more.
      assert.strictEqual(yield* uncertain("send", { to: "Mira", key: "synthetic-old" }), hidden)
      assert.isNull(yield* uncertain("send", { to: "Tobin", key: "synthetic-old" }))
      assert.isNull(yield* uncertain("other", { to: "Mira", key: "synthetic-old" }))
      const again = { tool: "send", recovery: "external" as const, args: { to: "Mira", key: "synthetic-old" } }
      assert.strictEqual(yield* reason(issue(scriptId, again)), "uncertain")
      // What it has became one since.
      assert.strictEqual(yield* uncertain("post", { to: "Mira", key: "[redacted]" }), plain)
      assert.isNull(yield* uncertain("post", { to: "Mira", key: "synthetic-old" }))

      // Too large to be kept, so only its size can tell another call apart.
      const body = "b".repeat(SCRIPT_LIMITS.argsBytes)
      const large = yield* lost("write", { body, key: "[redacted]" })
      assert.strictEqual(yield* uncertain("write", { body, key: "synthetic-old" }), large)
      assert.isNull(yield* uncertain("write", { body: "short", key: "synthetic-old" }))
    }))

  test("arguments too large to be kept are told apart by their digest where neither call hides anything", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const scriptId = yield* began(t)
      const { uncertain, uncertainTool, issue } = t.journal
      const body = (letter: string) => letter.repeat(SCRIPT_LIMITS.argsBytes)
      const sent = yield* dispatched(t, scriptId, "write", "external", { body: body("a"), n: 1 })
      assert.isNull(yield* uncertainTool("write"))
      yield* t.journal.settle(scriptId, sent.callId, { status: "unknown" })
      assert.strictEqual(yield* uncertain("write", { n: 1, body: body("a") }), sent.callId)
      assert.strictEqual(
        yield* reason(issue(scriptId, { tool: "write", recovery: "external", args: { n: 1, body: body("a") } })),
        "uncertain"
      )
      assert.isNull(yield* uncertain("write", { body: body("b"), n: 1 }))
      const other = yield* issue(scriptId, { tool: "write", recovery: "external", args: { body: body("b"), n: 1 } })
      assert.isString(other.callId)
      // What this one hides may be what the other has.
      assert.strictEqual(yield* uncertain("write", { body: `${body("b")}[redacted]`, n: 1 }), sent.callId)
      // Whatever its arguments, for a call that can't be compared.
      assert.strictEqual(yield* uncertainTool("write"), sent.callId)
      assert.isNull(yield* uncertainTool("post"))

      // Recorded before the digest said whether something was hidden: only its size can tell.
      const [rows] = yield* t.sql({ sql: "SELECT digest FROM script_calls WHERE call_id=?", params: [sent.callId] })
      yield* t.sql(
        { sql: "DROP TRIGGER script_calls_final" },
        { sql: "DROP TRIGGER script_calls_identity" },
        {
          sql: "UPDATE script_calls SET digest=? WHERE call_id=?",
          params: [String(rows![0]!["digest"]).replace("clean:", ""), sent.callId]
        }
      )
      assert.strictEqual(yield* uncertain("write", { body: body("a"), n: 1 }), sent.callId)
      assert.strictEqual(yield* uncertain("write", { body: body("b"), n: 1 }), sent.callId)
      assert.isNull(yield* uncertain("write", { body: "short", n: 1 }))
    }))

  test("a subagent carried on finds them too", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      yield* t.sql(...spawn(t, "first", "spawn", "running"), ...spawn(t, "other", "spawn-2", "running"))
      const journal = t.journalOf("first")
      const scriptId = yield* began(t, "1", journal)
      const sent = yield* dispatched(t, scriptId, "bash", "external", {}, journal)
      yield* t.sql(
        { sql: "UPDATE rollouts SET status='interrupted' WHERE id='first'" },
        {
          sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at,parent_rollout_id,spawned_by_rollout_id,spawned_by_call_id,agent_handle)
            VALUES('second',?,'workshop','running','subagent','interactive',2,2,'first',?,'spawn-3','first')`,
          params: [t.chat.id, t.rolloutId]
        }
      )
      assert.strictEqual(yield* t.journalOf("second").uncertain("bash", {}), sent.callId)
      assert.isNull(yield* t.journalOf("other").uncertain("bash", {}))
    }))
})

describe("records that don't agree", () => {
  test("an outer receipt already there stands, and its script is closed without running again", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const used = yield* began(t, "used")
      const sent = yield* dispatched(t, used, "bash", "external", { n: 1 })
      yield* began(t, "idle")
      const ending = yield* began(t, "ending")
      const same = yield* began(t, "same")
      yield* t.sql(
        ...["used", "idle", "ending"].map((id) => receipt(t.rolloutId, id, `told ${id}`, false)),
        receipt(t.rolloutId, "same", "17", false)
      )
      const told = (id: string) => ({ text: `told ${id}`, isError: false })
      // Answered already: starting it again replays, though its record is open and it called nothing.
      const idle = yield* t.journal.start("idle", CODE)
      assert.deepStrictEqual(idle.state === "replay" ? idle.result : null, told("idle"))
      assert.deepStrictEqual(
        yield* t.journal.finish(ending, { status: "failed", result: { text: "other", isError: true } }),
        { ...told("ending"), replayed: true }
      )
      const sameResult = yield* t.journal.finish(same, {
        status: "completed",
        result: { text: "17", isError: false },
        details: {
          scratch: { outcome: "pending", read: [], missing: [], changes: [{ key: "roll", action: "added", bytes: 6 }] }
        }
      })
      assert.isTrue(sameResult.replayed)
      const replay = (yield* t.journal.scripts({ steps: true })).find((script) => script.outerCallId === "same")
      assert.strictEqual(replay?.details?.scratch?.outcome, "discarded")
      assert.deepStrictEqual(yield* t.writer.InterruptRollouts(), { interrupted: 1, unsettledScripts: [] })
      const scripts = new Map((yield* t.journal.scripts()).map((script) => [script.outerCallId, script]))
      for (const [id, status, code] of [
        ["used", "interrupted", "already_recorded"],
        ["idle", "interrupted", "already_recorded"],
        ["ending", "completed", "already_recorded"],
        ["same", "completed", undefined]
      ] as const) {
        const script = scripts.get(id)!
        assert.deepStrictEqual([id, script.status, script.error?.code, script.restartable], [id, status, code, false])
        if (id !== "same") assert.deepStrictEqual(script.result, told(id))
      }
      // The recorded text doesn't mention it, so the record and the guard must.
      assert.strictEqual(scripts.get("used")!.calls[0]!.status, "unknown")
      assert.strictEqual(yield* t.journal.uncertain("bash", { n: 1 }), sent.callId)
      assert.deepStrictEqual(yield* t.writer.InterruptRollouts(), { interrupted: 0, unsettledScripts: [] })
    }))

  test("one script that can't be settled at startup leaves the others settled, and never repeats", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      yield* t.sql(...spawn(t, "elsewhere", "spawn", "running"))
      const other = t.journalOf("elsewhere")
      const [refused, unreadable, fine] = [yield* began(t, "1"), yield* began(t, "2"), yield* began(t, "1", other)]
      const sent = yield* dispatched(t, refused, "bash", "external", { n: 1 })
      const read = yield* dispatched(t, unreadable, "set_note", "receipted", { n: 2 })
      yield* dispatched(t, fine, "bash", "external", { n: 3 }, other)
      yield* t.sql(
        { sql: "PRAGMA ignore_check_constraints=ON" },
        receipt(t.rolloutId, read.receiptId, "x", false),
        { sql: "UPDATE rollout_receipts SET result_json='{' WHERE tool_call_id=?", params: [read.receiptId] },
        { sql: "PRAGMA ignore_check_constraints=OFF" },
        {
          sql: `CREATE TRIGGER broken BEFORE UPDATE ON script_runs WHEN OLD.id='${refused}'
            BEGIN SELECT RAISE(ABORT, 'synthetic'); END`
        }
      )
      const startup = yield* t.writer.InterruptRollouts()
      assert.deepStrictEqual(startup, { interrupted: 2, unsettledScripts: [refused, unreadable] })
      assert.strictEqual((yield* other.scripts())[0]!.calls[0]!.status, "unknown")
      // Nothing of a failed one was written, it reads as interrupted, and its calls still count.
      const left = yield* t.journal.scripts()
      assert.deepStrictEqual(
        left.map((s) => [s.status, s.restartable, s.calls[0]!.status]),
        [
          ["interrupted", false, "dispatched"],
          ["interrupted", false, "dispatched"]
        ]
      )
      assert.strictEqual(yield* t.journal.uncertain("bash", { n: 1 }), sent.callId)
      assert.strictEqual(yield* t.journal.uncertain("set_note", { n: 2 }), read.callId)
      // Its own run says what is wrong instead of carrying on.
      yield* t.end(t.rolloutId, t.versionId, "interrupted", [call("1")])
      assert.strictEqual(yield* reason(t.journal.reconcile()), "constraint")
      yield* t.sql({ sql: "DROP TRIGGER broken" })
      assert.strictEqual(yield* reason(t.journal.reconcile()), "corrupt")
      assert.strictEqual(yield* reason(t.resume(t.versionId, ["1"], [call("1")], "resumed-run")), "corrupt")
      assert.deepStrictEqual((yield* t.writer.InterruptRollouts()).unsettledScripts, [unreadable])
      assert.strictEqual((yield* t.journal.scripts())[0]!.calls[0]!.status, "unknown")
    }))
})

describe("what a script may keep", () => {
  test("a full script still keeps rolls, short arguments and attached images, and stays within its limit", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const scriptId = yield* began(t)
      const retained = Effect.map(
        t.sql({ sql: "SELECT retained_bytes AS n FROM script_runs WHERE id=?", params: [scriptId] }),
        ([rows]) => rows![0]!["n"] as number
      )
      const body = "b".repeat(SCRIPT_LIMITS.argsBytes - 100)
      let n = 0
      for (; n < 40; n++) {
        const large = yield* dispatched(t, scriptId, "write_file", "external", { n, body })
        yield* t.journal.settle(scriptId, large.callId, { status: "completed", output: { text: `${n}${body}` } })
      }
      const calls = (yield* t.journal.scripts({ detail: true }))[0]!.calls
      assert.isDefined(calls[0]!.args)
      assert.isFalse(calls[0]!.truncated)
      const late = calls.at(-1)!
      assert.isUndefined(late.args)
      assert.isAbove(late.argsBytes, SCRIPT_LIMITS.argsBytes - 200)
      assert.isTrue(late.truncated)
      assert.isAtMost(Buffer.byteLength(JSON.stringify(late.output)), SCRIPT_LIMITS.callOutputBytes)
      // The digest is of the real arguments, kept or not.
      const cut = yield* dispatched(t, scriptId, "write_file", "external", { n, body })
      yield* t.journal.settle(scriptId, cut.callId, { status: "unknown" })
      assert.strictEqual(yield* t.journal.uncertain("write_file", { body, n }), cut.callId)

      const roll = yield* dispatched(t, scriptId, "roll_dice", "read", { expression: "1d20", hidden: true })
      const rolled = { text: "1d20 = 3\nBreakdown: 1d20 [3]\nVisibility: hidden DM roll", data: { total: 3 } }
      yield* t.journal.settle(scriptId, roll.callId, { status: "completed", output: rolled })
      const image = yield* dispatched(t, scriptId, "attach_image", "receipted", {
        media_id: " harbor.png ",
        alt_text: "x".repeat(5000)
      })
      yield* t.journal.settle(scriptId, image.callId, { status: "completed", output: { text: "Attached" } })

      // The most one call can add once the shared room is gone.
      const before = yield* retained
      const many = Array.from({ length: 400 }, (_, i) => `00000000-0000-7000-8000-${String(i).padStart(12, "0")}`)
      const worst = yield* dispatched(t, scriptId, "write_file", "external", {
        body: "a".repeat(SCRIPT_LIMITS.callArgsBytes - 11)
      })
      yield* t.journal.settle(scriptId, worst.callId, {
        status: "failed",
        output: { text: "\u0001".repeat(9000) },
        error: { code: "c".repeat(9000), message: "\u{1f319}".repeat(9000) },
        media: many,
        loads: many
      })
      const added = (yield* retained) - before
      const each =
        SCRIPT_LIMITS.callArgsBytes +
        SCRIPT_LIMITS.callOutputBytes +
        SCRIPT_LIMITS.errorBytes +
        2 * SCRIPT_LIMITS.callListBytes
      assert.isAtMost(added, each)
      assert.isAtMost(before, SCRIPT_LIMITS.retainedBytes - (SCRIPT_LIMITS.calls - n - 3) * each)

      yield* t.journal.finish(scriptId, {
        status: "completed",
        result: { text: "ok", isError: false },
        error: { code: "x", message: "m".repeat(9000) },
        media: many.concat(many),
        counters: {
          activeMs: 4,
          broken: Number.NaN,
          ["k".repeat(65)]: 1,
          ...Object.fromEntries(many.map((id) => [id, 1]))
        }
      })
      const [run] = yield* t.journal.scripts({ detail: true })
      const [keptRoll, keptImage, keptWorst] = run!.calls.slice(-3)
      assert.deepStrictEqual(keptRoll!.output, rolled)
      assert.deepStrictEqual(keptRoll!.args, { expression: "1d20", hidden: true })
      assert.isUndefined(keptImage!.args)
      assert.deepStrictEqual(
        keptImage!.media.map((m) => m.id),
        ["harbor.png"]
      )
      assert.isTrue(keptWorst!.truncated)
      assert.isNotEmpty(keptWorst!.media)
      assert.isAtMost(Buffer.byteLength(JSON.stringify(keptWorst!.error)), SCRIPT_LIMITS.errorBytes)
      assert.isTrue(keptWorst!.error!.message.isWellFormed())
      assert.isAtMost(Buffer.byteLength(JSON.stringify(run!.error)), SCRIPT_LIMITS.errorBytes)
      assert.deepStrictEqual(
        run!.media.map((m) => m.id),
        many.slice(0, run!.media.length)
      )
      assert.lengthOf(Object.keys(run!.counters), SCRIPT_LIMITS.counters)
      assert.strictEqual(run!.counters["activeMs"], 4)
      assert.notProperty(run!.counters, "broken")
      const [stored] = yield* t.sql({
        sql: `SELECT sum(length(CAST(json AS BLOB))) AS n FROM script_payloads WHERE chat_id=?`,
        params: [t.chat.id]
      })
      assert.isAtMost(stored![0]!["n"] as number, SCRIPT_LIMITS.retainedBytes)
    }))

  test("an interruption result keeps a long roll's hidden label", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const scriptId = yield* began(t)
      const roll = yield* dispatched(t, scriptId, "roll_dice", "read")
      const text = `100d6 = 350\nBreakdown: 100d6 [${"3, ".repeat(200)}]\nVisibility: hidden DM roll`
      yield* t.journal.settle(scriptId, roll.callId, { status: "completed", output: { text } })
      const ended = yield* t.journal.interrupt(scriptId)
      assert.include(ended.text, "100d6 = 350")
      assert.include(ended.text, "Visibility: hidden DM roll")
      assert.isBelow(ended.text.length, 900)
    }))
})

describe("versions that keep or drop a script", () => {
  test("Resume carries a kept script's changes, subagents and Undo, and leaves a cut one's behind", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const done = (outer: string, name: string) =>
        Effect.gen(function* () {
          const scriptId = yield* began(t, outer)
          const note = yield* dispatched(t, scriptId, "set_note", "receipted", { name })
          yield* applied(t, t.rolloutId, note.receiptId, name)
          yield* t.journal.settle(scriptId, note.callId, { status: "completed", output: { text: name } })
          const card = yield* dispatched(t, scriptId, "create_card", "receipted", { name })
          yield* t.writer.AgentCreateEntity({
            userId: t.userId,
            rolloutId: t.rolloutId,
            toolCallId: card.receiptId,
            kind: "card",
            label: name,
            doc: newCardDoc(name),
            tags: []
          })
          yield* t.journal.settle(scriptId, card.callId, { status: "completed", output: { text: name } })
          const agent = yield* dispatched(t, scriptId, "agent", "external", { name })
          yield* t.sql(
            {
              sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at,spawned_by_rollout_id,spawned_by_call_id,agent_handle)
                VALUES(?,?,'workshop','running','subagent','interactive',1,1,?,?,?)`,
              params: [`sub-${name}`, t.chat.id, t.rolloutId, agent.callId, `sub-${name}`]
            },
            { sql: "INSERT INTO rollout_payloads(rollout_id,transcript_json) VALUES(?,'[]')", params: [`sub-${name}`] }
          )
          yield* applied(t, `sub-${name}`, "own", `${name}-sub`)
          yield* t.writer.AgentCreateEntity({
            userId: t.userId,
            rolloutId: `sub-${name}`,
            toolCallId: "made",
            kind: "card",
            label: `${name} sub`,
            doc: newCardDoc(name),
            tags: []
          })
          yield* t.sql({ sql: "UPDATE rollouts SET status='completed' WHERE id=?", params: [`sub-${name}`] })
          yield* t.journal.settle(scriptId, agent.callId, { status: "completed", output: { text: name } })
          yield* t.journal.finish(scriptId, { status: "completed", result: { text: name, isError: false } })
          return { note, card, agent }
        })
      const kept = yield* done("1", "kept")
      yield* done("2", "cut")
      const transcript = [call("1"), answer("1", "kept"), call("2", "run_js", 3), answer("2", "cut")]
      yield* t.end(t.rolloutId, t.versionId, "stopped", transcript)
      const titles = (version: string) =>
        Effect.map(t.reader.VersionEffects({ userId: t.userId, versionId: version as never }), (all) =>
          all.map((e) => e.toolCallId + (e.subagent ? ` by ${e.subagent.handle}` : "")).toSorted()
        )
      assert.lengthOf(yield* titles(t.versionId), 4)

      const resumed = yield* t.resume(t.versionId, ["1"], transcript.slice(0, 2), "resumed-run")
      assert.deepStrictEqual(yield* t.refs(resumed.version.id), [`resumed-run:${kept.note.receiptId}`, "sub-kept:own"])
      assert.deepStrictEqual(yield* titles(resumed.version.id), [kept.card.receiptId, "made by sub-kept"].toSorted())
      const after = t.journalOf("resumed-run")
      const [copy, ...rest] = yield* after.scripts({ detail: true })
      assert.isEmpty(rest)
      assert.deepStrictEqual(
        copy!.calls.map((c) => c.callId),
        [kept.note, kept.card, kept.agent].map((c) => c.callId)
      )
      assert.strictEqual(copy!.calls[2]!.subagent, "sub-kept")

      const effect = copy!.calls[1]!.effects[0]!
      assert.isFalse(effect.undone)
      yield* t.writer.UndoRolloutEffect({
        userId: t.userId,
        rolloutId: effect.rolloutId,
        toolCallId: copy!.calls[1]!.receiptId,
        seq: effect.seq
      })
      assert.isTrue((yield* after.scripts())[0]!.calls[1]!.effects[0]!.undone)
      const undone = yield* t.reader.VersionEffects({ userId: t.userId, versionId: resumed.version.id })
      assert.isNotNull(undone.find((e) => e.toolCallId === kept.card.receiptId)!.undoneAt)
    }))

  test("a partial swipe keeps an upstream stage's script whole and drops the other's rolls, state and images", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir, "generation")
      const made: Record<string, string> = {}
      yield* t.sql(
        ...["keep.png", "drop.png"].flatMap((id, i) => [
          {
            sql: "INSERT INTO media_assets(id,sha256,path,mime,width,height,byte_size,created_at) VALUES(?,?,?,'image/png',1,1,1,1)",
            params: [id, String(i).repeat(64), id]
          },
          { sql: "INSERT INTO media_refs(media_id,owner_user_id) VALUES(?,?)", params: [id, t.userId] }
        ])
      )
      for (const [stage, media] of [
        ["scout", "keep.png"],
        ["reply", "drop.png"]
      ] as const) {
        const journal = t.journalOf(t.rolloutId, stage)
        const scriptId = yield* began(t, "1", journal)
        const note = yield* dispatched(t, scriptId, "set_note", "receipted", { stage }, journal)
        yield* applied(t, t.rolloutId, note.receiptId, stage)
        yield* journal.settle(scriptId, note.callId, { status: "completed", output: { text: stage } })
        // The script is full, so these arguments aren't kept. The image must go with it all the same.
        yield* t.sql({
          sql: "UPDATE script_runs SET retained_bytes=? WHERE id=?",
          params: [SCRIPT_LIMITS.retainedBytes, scriptId]
        })
        const attach = { media_id: media, alt_text: "x".repeat(5000) }
        const image = yield* dispatched(t, scriptId, "attach_image", "receipted", attach, journal)
        yield* journal.settle(scriptId, image.callId, {
          status: "completed",
          output: { text: "Attached" }
        })
        yield* journal.finish(scriptId, { status: "completed", result: { text: stage, isError: false } })
        made[stage] = note.receiptId
      }
      const part = (stageId: string, kind: "stage" | "reply") => [
        stageBoundaryMessage({ stageId, stageName: stageId, kind }),
        call("1"),
        answer("1", stageId)
      ]
      yield* t.end(t.rolloutId, t.versionId, "completed", [...part("scout", "stage"), ...part("reply", "reply")])
      const swipe = yield* t.writer.PrepareSplitSwipe({
        userId: t.userId,
        sourceVersionId: t.versionId,
        forkId: t.forkId,
        expectedRowVersion: yield* t.rowVersion,
        rolloutId: "swipe",
        completed: false,
        version: { ...t.next(t.versionId), images: [{ mediaId: "keep.png" }, { mediaId: "drop.png" }] },
        prepTranscript: JSON.stringify(part("scout", "stage")),
        prepSteps: 1,
        keptSentContext: "{}",
        dropCallIds: ["reply:1"],
        dropStageIds: [""]
      })
      assert.deepStrictEqual(
        swipe.version.images?.map((image) => image.mediaId),
        ["keep.png"]
      )
      assert.deepStrictEqual(yield* t.refs(swipe.version.id), [`swipe:${made.scout!}`])
      const runs = yield* t.journalOf("swipe").scripts()
      assert.deepStrictEqual(
        runs.map((run) => run.receiptId),
        ["scout:1"]
      )
      assert.deepStrictEqual(runs[0]!.calls[0]!.state, ["var.set"])
      assert.deepStrictEqual(runs[0]!.calls[1]!.media, [{ id: "keep.png", available: true }])
      // The version left keeps its own.
      assert.lengthOf(yield* t.journal.scripts(), 2)
      // The dropped stage may use the same provider id for new work.
      assert.strictEqual((yield* t.journalOf("swipe", "reply").start("1", "return 1")).state, "started")
    }))

  test("a partial swipe after a Resume drops what the dropped script's subagent did", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir, "generation")
      for (const stage of ["scout", "reply"]) {
        const journal = t.journalOf(t.rolloutId, stage)
        const scriptId = yield* began(t, "1", journal)
        const agent = yield* dispatched(t, scriptId, "ask_helper", "external", { stage }, journal)
        yield* t.sql(...spawn(t, `sub-${stage}`, agent.callId, "running", t.rolloutId, "generation"))
        yield* applied(t, `sub-${stage}`, "own", stage)
        yield* t.sql({ sql: "UPDATE rollouts SET status='completed' WHERE id=?", params: [`sub-${stage}`] })
        yield* journal.settle(scriptId, agent.callId, { status: "completed", output: { text: stage } })
        yield* journal.finish(scriptId, { status: "completed", result: { text: stage, isError: false } })
      }
      const part = (stageId: string, kind: "stage" | "reply") => [
        stageBoundaryMessage({ stageId, stageName: stageId, kind }),
        call("1"),
        answer("1", stageId)
      ]
      const transcript = [...part("scout", "stage"), ...part("reply", "reply")]
      yield* t.end(t.rolloutId, t.versionId, "stopped", transcript)
      const resumed = yield* t.resume(t.versionId, ["scout:1", "reply:1"], transcript, "resumed-run")
      assert.deepStrictEqual(yield* t.refs(resumed.version.id), ["sub-scout:own", "sub-reply:own"])
      yield* t.end("resumed-run", resumed.version.id, "completed", transcript)
      const swipe = yield* t.writer.PrepareSplitSwipe({
        userId: t.userId,
        sourceVersionId: resumed.version.id,
        forkId: t.forkId,
        expectedRowVersion: yield* t.rowVersion,
        rolloutId: "swipe",
        completed: false,
        version: t.next(resumed.version.id),
        prepTranscript: JSON.stringify(part("scout", "stage")),
        prepSteps: 1,
        keptSentContext: "{}",
        dropCallIds: ["reply:1"],
        dropStageIds: [""]
      })
      assert.deepStrictEqual(yield* t.refs(swipe.version.id), ["sub-scout:own"])
      // The version left keeps both.
      assert.lengthOf(yield* t.refs(resumed.version.id), 2)
    }))

  test("an edited copy keeps the trace; deleting the chat for good deletes it", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir, "generation")
      const scriptId = yield* began(t)
      const roll = yield* dispatched(t, scriptId, "roll_dice", "read")
      yield* t.journal.settle(scriptId, roll.callId, { status: "completed", output: { text: "9" } })
      yield* t.journal.finish(scriptId, { status: "completed", result: { text: "9", isError: false } })
      yield* t.end(t.rolloutId, t.versionId, "completed", [call("1"), answer("1", "9")])
      yield* t.writer.AddSelectedVersion({
        userId: t.userId,
        slotId: t.slotId,
        forkId: t.forkId,
        version: { ...t.next(t.versionId, "complete", "edited"), content: "Edited." },
        expectedRowVersion: yield* t.rowVersion
      })
      const [copies] = yield* t.sql({
        sql: "SELECT rollout_id AS id FROM script_runs WHERE source_script_id=?",
        params: [scriptId]
      })
      assert.lengthOf(copies!, 1)
      const [copy] = yield* t.journalOf(copies![0]!["id"] as string).scripts({ detail: true })
      assert.strictEqual(copy!.result!.text, "9")
      assert.strictEqual(copy!.calls[0]!.callId, roll.callId)
      const left = yield* t.sql(
        { sql: "DELETE FROM chats WHERE id=?", params: [t.chat.id] },
        {
          sql: `SELECT (SELECT count(*) FROM script_runs)+(SELECT count(*) FROM script_calls)+(SELECT count(*) FROM script_payloads) AS n`
        }
      )
      assert.strictEqual(left[1]![0]!["n"], 0)
    }))

  test("a resumed subagent keeps the scripts of its kept calls", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { connection, model } = yield* secondConnection(t.api, "http://127.0.0.1:9")
      const child = "synthetic-child"
      yield* t.sql(
        {
          sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at,spawned_by_rollout_id,
              spawned_by_call_id,agent_handle,connection_id,model_id)
            VALUES(?,?,'workshop','running','assistant','interactive',1,1,?,'spawn','helper',?,?)`,
          params: [child, t.chat.id, t.rolloutId, connection.id, model.id]
        },
        {
          sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES(?,'{}','[]')",
          params: [child]
        }
      )
      const journal = t.journalOf(child)
      const done = yield* began(t, "1", journal)
      const roll = yield* dispatched(t, done, "roll_dice", "read", {}, journal)
      yield* journal.settle(done, roll.callId, { status: "completed", output: { text: "17" } })
      yield* journal.finish(done, { status: "completed", result: { text: "17", isError: false } })
      const cut = yield* began(t, "2", journal)
      const sent = yield* dispatched(t, cut, "send", "external", {}, journal)
      const left = yield* began(t, "3", journal)
      // Not while the run may still have a helper.
      assert.deepStrictEqual(yield* journal.reconcile(), { closed: 0, restartable: [] })
      yield* t.sql({ sql: "UPDATE rollouts SET status='interrupted' WHERE id=?", params: [child] })
      assert.deepStrictEqual(yield* journal.reconcile(), {
        closed: 1,
        restartable: [{ outerCallId: "3", receiptId: "3" }]
      })
      yield* t.end(t.rolloutId, t.versionId, "interrupted", [call("spawn", "agent")])
      yield* t.resume(t.versionId, [], [call("spawn", "agent")], "resumed-parent")
      const carried = yield* t.writer.ResumeSubagent({
        userId: t.userId,
        parentRolloutId: "resumed-parent",
        callId: "spawn",
        sourceRolloutId: child,
        rolloutId: "synthetic-child-2",
        transcript: JSON.stringify([call("1"), answer("1", "17"), call("2")]),
        steps: 2,
        keptCalls: ["1", "2"],
        branch: null
      })
      assert.deepStrictEqual(carried, { rolloutId: "synthetic-child-2", handle: "helper", existing: false })
      const resumed = t.journalOf("synthetic-child-2")
      const runs = yield* resumed.scripts()
      assert.deepStrictEqual(
        runs.map((r) => [r.outerCallId, r.status, r.calls.map((c) => [c.callId, c.status])]),
        [
          ["1", "completed", [[roll.callId, "completed"]]],
          ["2", "interrupted", [[sent.callId, "unknown"]]]
        ]
      )
      assert.notInclude(
        runs.map((r) => r.id),
        left
      )
      const replay = yield* resumed.start("2", CODE)
      assert.strictEqual(replay.state, "replay")
      assert.isTrue(replay.state === "replay" && replay.result!.isError)
    }))
})

describe("scriptJournal helpers", () => {
  it("checks new turns for reserved ids", () => {
    assert.isTrue(usesReservedCallId(call(`${SCRIPT_CALL_PREFIX}x`)))
    assert.isFalse(usesReservedCallId(call("toolu_dsjs_1")))
  })

  it("lists a script's finished calls once, after its outer call, in issue order", () => {
    const child = (callId: string, status: string, text: string) => ({
      callId,
      tool: "roll_dice",
      status,
      args: { n: callId },
      output: { text }
    })
    const scripts = [
      {
        scope: "scout",
        outerCallId: "1",
        calls: [child("a", "completed", "17"), child("b", "cancelled", ""), child("c", "failed", "no")]
      },
      { scope: "other", outerCallId: "1", calls: [child("z", "completed", "1")] }
    ] as never
    const outer = { id: "1", name: "run_js", args: {}, result: "17", isError: false }
    const listed = withScriptCalls([outer, { ...outer, id: "2" }, outer], scripts, "scout")
    assert.deepStrictEqual(
      listed.map((c) => [c.id, c.result, c.isError]),
      [
        ["1", "17", false],
        ["a", "17", false],
        ["c", "no", true],
        ["2", "17", false],
        ["1", "17", false]
      ]
    )
  })
})
