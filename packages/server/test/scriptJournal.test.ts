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
import { scriptJournal, scriptRecovery, usesReservedCallId, withScriptCalls } from "../src/agent/scriptJournal.ts"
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
      assert.include(text, `mcp_s_send (${lost.callId})`)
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
        const image = yield* dispatched(t, scriptId, "attach_image", "receipted", { media_id: media }, journal)
        yield* journal.settle(scriptId, image.callId, {
          status: "completed",
          output: { text: "Attached" },
          media: [media]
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
  it("checks new turns for reserved ids and maps effect classes to what can be proved", () => {
    assert.isTrue(usesReservedCallId(call(`${SCRIPT_CALL_PREFIX}x`)))
    assert.isFalse(usesReservedCallId(call("toolu_dsjs_1")))
    assert.deepStrictEqual(["read", "chat_state", "mcp", "library", "files", "new"].map(scriptRecovery), [
      "read",
      "receipted",
      "mcp",
      "external",
      "external",
      "external"
    ])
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
