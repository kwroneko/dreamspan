// A `run_js` call as Steps reads it (spec/JAVASCRIPT.md §7), over the real journal. Synthetic
// chats, code and results only; no script runs: each test plays the host's part.
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import { NewVersion, type SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { newCardDoc } from "@dreamspan/shared/editing.ts"
import { SCRIPT_LIMITS, type ScriptOutput, type ScriptRecovery } from "@dreamspan/shared/scriptJournal.ts"
import { SCRIPT_SHOWN_CHARS } from "@dreamspan/shared/scriptSteps.ts"
import { assert, describe, it } from "@effect/vitest"
import { Effect, type Scope } from "effect"
import type { HttpServer } from "effect/http"
import { scriptJournal } from "../src/agent/scriptJournal.ts"
import type { ToolOutput } from "../src/agent/tools.ts"
import { rollDice } from "../src/agent/tools/dice.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { OPEN_LIBRARY } from "./support/libraryGrants.ts"

const CODE = "const found = await tools.search_library({ query: 'harbor' })\nreturn found.text"
const TOOLS = [
  {
    name: "search_library",
    description: "",
    parameters: {},
    label: "Search the library",
    titleField: "query",
    effect: "read"
  },
  {
    name: "create_card",
    description: "",
    parameters: {},
    label: "Create a card",
    titleField: "name",
    effect: "library"
  },
  { name: "roll_dice", description: "", parameters: {}, label: "Roll dice", effect: "read" },
  {
    name: "maps__find",
    description: "",
    parameters: {},
    label: "Maps: find",
    effect: "mcp",
    mcp: {
      connection: "c1",
      connectionName: "Maps",
      host: "maps.example",
      key: "maps",
      catalogRevision: 1,
      tool: "find",
      listedAt: 1
    }
  },
  { name: "agent", description: "", parameters: {}, label: "Start a subagent", effect: "read" }
]

const setup = (dataDir: string, kind: "workshop" | "generation" = "workshop") =>
  Effect.gen(function* () {
    const api = yield* client()
    const reader = yield* Reader
    const writer = yield* Writer
    const userId = (yield* api.Whoami()).id as UserId
    const chat = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
    const sql = (...statements: ReadonlyArray<Parameters<typeof fixtureSql>[1][number]>) =>
      fixtureSql(dataDir, statements)
    const reply = (parentSlotId: SlotId | null) =>
      Effect.gen(function* () {
        const said = yield* writer.AppendMessage({
          userId,
          chatId: chat.id,
          forkId: chat.currentForkId,
          parentSlotId,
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
        const rolloutId = `run-${said.version.id}`
        yield* sql(
          {
            sql: `INSERT INTO rollouts(id,chat_id,fork_id,kind,status,slot_id,role,request_class,mode,created_at,updated_at)
              VALUES(?,?,?,?,'running',?,'assistant','interactive','default',1,1)`,
            params: [rolloutId, chat.id, said.forkId, kind, said.slotId]
          },
          {
            sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES(?,?,'[]')",
            params: [rolloutId, JSON.stringify({ agent: { contract: "final_text", tools: TOOLS } })]
          },
          { sql: "UPDATE versions SET rollout_id=? WHERE id=?", params: [rolloutId, said.version.id] }
        )
        return { versionId: said.version.id, slotId: said.slotId, rolloutId }
      })
    const own = yield* reply(chat.activeLeafSlotId as SlotId | null)
    /** A run spawned by the reply's: a background stage's or a subagent's. */
    const spawn = (id: string, role: "sidecar" | "subagent", name: string, callId: string, at = 1) =>
      sql(
        {
          sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at,started_at,spawned_by_rollout_id,spawned_by_call_id,agent_handle)
            VALUES(?,?,?,'running',?,'interactive',1,1,?,?,?,?)`,
          params: [id, chat.id, kind, role, at, own.rolloutId, callId, name]
        },
        {
          sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES(?,?,'[]')",
          params: [id, JSON.stringify(role === "sidecar" ? { sidecar: { stageId: name } } : {})]
        }
      )
    const journalOf = (rolloutId: string, scope: string | null = null) =>
      scriptJournal({ reader, writer, userId, rolloutId, scope })
    return {
      api,
      reader,
      writer,
      userId,
      chat,
      sql,
      reply,
      spawn,
      journalOf,
      ...own,
      journal: journalOf(own.rolloutId)
    }
  })
type Setup = Effect.Success<ReturnType<typeof setup>>

const began = (t: Setup, outer = "1", run = t.journal) =>
  Effect.map(run.start(outer, CODE), (started) => {
    assert.strictEqual(started.state, "started")
    return started.scriptId!
  })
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
/** A row as `askUser` or a permit writes it, answered where `status` says so. */
const asked = (
  t: Setup,
  rolloutId: string,
  toolCallId: string,
  status: "pending" | "used" = "pending",
  extra: Partial<ApprovalPrompt> = {}
) => {
  const prompt: ApprovalPrompt = {
    rolloutId,
    toolCallId,
    digest: `d-${toolCallId}`,
    capability: "library.cards",
    capabilityLabel: "Look through your cards",
    title: "Look through your cards",
    rows: [],
    uncertain: false,
    ...extra
  }
  const answer = status === "used" ? "allow" : null
  return Effect.as(
    t.sql({
      sql: `INSERT INTO tool_approvals(rollout_id,tool_call_id,digest,capability,prompt_json,status,answer,answered_at,created_at)
        VALUES(?,?,?,?,?,?,?,?,(SELECT count(*) FROM tool_approvals))`,
      params: [
        rolloutId,
        toolCallId,
        prompt.digest,
        prompt.capability,
        JSON.stringify(prompt),
        status,
        answer,
        answer && 1
      ]
    }),
    prompt
  )
}
const makeCard = (t: Setup, toolCallId: string, name: string) =>
  t.writer.AgentCreateEntity({
    userId: t.userId,
    rolloutId: t.rolloutId,
    toolCallId,
    kind: "card",
    label: name,
    doc: newCardDoc(name),
    tags: []
  })
const tag = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => (error as { readonly _tag: string })._tag)

const test = (
  name: string,
  body: (dataDir: string) => Effect.Effect<void, unknown, Reader | Writer | HttpServer.HttpServer | Scope.Scope>
) =>
  it.live(name, () => {
    const config = testConfig()
    return body(config.dataDir).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

describe("a script in Steps", () => {
  test("lists counts and a preview, and opens to its calls in the order the code made them", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      assert.deepStrictEqual(yield* t.api.ListStepScripts({ versionId }), [])
      const scriptId = yield* began(t)
      const long = "harbor ".repeat(SCRIPT_SHOWN_CHARS)
      const search = yield* dispatched(t, scriptId, "search_library", "read", { query: "harbor", note: long })
      const roll = yield* dispatched(t, scriptId, "roll_dice", "read", { expression: "1d20", hidden: true })
      const denied = yield* t.journal.issue(scriptId, { tool: "delete_card", recovery: "external", args: { id: "x" } })
      const running = (yield* t.api.ListStepScripts({ versionId }))[0]!
      assert.deepStrictEqual([running.status, running.counts.total, running.counts.open], ["running", 3, 3])
      assert.isNull(running.preview)

      yield* t.journal.settle(scriptId, roll.callId, { status: "completed", output: { text: "4" } })
      yield* t.journal.settle(scriptId, denied.callId, {
        status: "refused",
        error: { code: "not_allowed", message: "This tool isn’t available here." }
      })
      yield* t.journal.settle(scriptId, search.callId, {
        status: "completed",
        output: { text: long, data: { rows: [{ name: "Harbor" }] } },
        loads: ["maps"]
      })
      yield* t.journal.finish(scriptId, { status: "completed", result: { text: "Found one harbor", isError: false } })

      const listed = yield* t.api.ListStepScripts({ versionId })
      assert.lengthOf(listed, 1)
      const { counts, ...script } = listed[0]!
      assert.deepStrictEqual(
        [script.id, script.callId, script.rolloutId, script.subagent, script.stageId, script.status, script.preview],
        [scriptId, "1", t.rolloutId, false, null, "completed", "Found one harbor"]
      )
      assert.isNotNull(script.ms)
      assert.deepStrictEqual([counts.completed, counts.refused, counts.open, counts.waiting], [2, 1, 0, 0])
      // The list says how a script went, never what its calls read.
      assert.notInclude(JSON.stringify(listed), "harbor harbor")

      const opened = yield* t.api.GetStepScript({ versionId, scriptId })
      assert.strictEqual(opened.source, CODE)
      assert.strictEqual(opened.result!.text, "Found one harbor")
      assert.deepStrictEqual(
        opened.calls.map((call) => [call.step.id, call.step.label, call.step.status, call.outcome]),
        [
          [search.callId, "Search the library", "done", "completed"],
          [roll.callId, "Roll dice", "done", "completed"],
          [denied.callId, "delete_card", "error", "refused"]
        ]
      )
      const [first, second, third] = opened.calls
      assert.strictEqual(first!.step.title, "harbor")
      assert.isTrue(first!.clipped)
      assert.isAtMost(first!.step.result!.length, SCRIPT_SHOWN_CHARS)
      assert.isBelow(JSON.stringify(first!.step.args).length, SCRIPT_SHOWN_CHARS + 200)
      assert.deepStrictEqual(JSON.parse(first!.data!), { rows: [{ name: "Harbor" }] })
      assert.deepStrictEqual(first!.loads, ["maps"])
      assert.strictEqual(second!.step.subtitle, "Hidden")
      assert.strictEqual(third!.error!.message, "This tool isn’t available here.")

      const whole = yield* t.api.GetStepScript({ versionId, scriptId, callId: search.callId })
      assert.lengthOf(whole.calls, 1)
      assert.strictEqual(whole.calls[0]!.step.result, long)
      assert.deepStrictEqual(whole.calls[0]!.step.args, { query: "harbor", note: long })
      assert.isFalse(whole.calls[0]!.clipped)
    }))

  test("shows a call's question only while the run waits for it", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      const scriptId = yield* began(t)
      const asked = yield* t.journal.issue(scriptId, {
        tool: "create_card",
        recovery: "external",
        args: { name: "Mara Quill" }
      })
      const prompt = {
        rolloutId: t.rolloutId,
        toolCallId: asked.callId,
        digest: "d",
        capability: "library.write",
        capabilityLabel: "Create and edit library items",
        title: "Create the card “Mara Quill”",
        rows: [{ label: "Name", value: "Mara Quill" }],
        uncertain: false
      }
      yield* t.sql({
        sql: `INSERT INTO tool_approvals(rollout_id,tool_call_id,digest,capability,prompt_json,status,created_at)
          VALUES(?,?,'d','library.write',?,'pending',1)`,
        params: [t.rolloutId, asked.callId, JSON.stringify(prompt)]
      })
      assert.strictEqual((yield* t.api.ListStepScripts({ versionId }))[0]!.counts.waiting, 1)
      const [call] = (yield* t.api.GetStepScript({ versionId, scriptId })).calls
      assert.strictEqual(call!.step.status, "waiting")
      assert.deepStrictEqual(call!.step.approval, prompt)

      yield* t.sql({ sql: "UPDATE tool_approvals SET status='denied', answer='deny', answered_at=2" })
      assert.strictEqual((yield* t.api.ListStepScripts({ versionId }))[0]!.counts.waiting, 0)
      const [declined] = (yield* t.api.GetStepScript({ versionId, scriptId })).calls
      assert.isUndefined(declined!.step.approval)
      assert.strictEqual(declined!.approval, "denied")
    }))

  test("keeps what a failed script did, with Undo, under its outer call", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      const scriptId = yield* began(t)
      const card = yield* dispatched(t, scriptId, "create_card", "receipted", { name: "Mara Quill" })
      yield* makeCard(t, card.receiptId, "Mara Quill")
      yield* t.journal.settle(scriptId, card.callId, { status: "completed", output: { text: "Created" } })
      const broke = yield* dispatched(t, scriptId, "search_library", "read", { query: "x" })
      yield* t.journal.settle(scriptId, broke.callId, {
        status: "failed",
        error: { code: "tool_failed", message: "The library is busy." }
      })
      yield* t.journal.finish(scriptId, {
        status: "failed",
        result: { text: "Stopped at line 2", isError: true },
        error: { code: "script_error", message: "The library is busy." }
      })
      const opened = yield* t.api.GetStepScript({ versionId, scriptId })
      assert.deepStrictEqual([opened.status, opened.counts.completed, opened.counts.failed], ["failed", 1, 1])
      assert.strictEqual(opened.error!.message, "The library is busy.")
      const [made, failed] = opened.calls
      assert.lengthOf(failed!.effects, 0)
      assert.lengthOf(made!.effects, 1)
      const effect = made!.effects[0]!
      assert.deepStrictEqual(
        [effect.kind, effect.toolCallId, effect.outerCallId, effect.undoneAt],
        ["library.create", card.receiptId, "1", null]
      )

      // The reply's own list names the outer call too, once its transcript is saved.
      yield* t.sql({
        sql: "UPDATE rollout_payloads SET transcript_json=? WHERE rollout_id=?",
        params: [
          JSON.stringify([
            {
              role: "assistant",
              api: "openai-completions",
              provider: "synthetic",
              model: "synthetic",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
              },
              stopReason: "toolUse",
              timestamp: 1,
              content: [{ type: "toolCall", id: "1", name: "run_js", arguments: { code: CODE } }]
            },
            {
              role: "toolResult",
              toolCallId: "1",
              toolName: "run_js",
              content: [{ type: "text", text: "Stopped at line 2" }],
              isError: true,
              timestamp: 2
            }
          ]),
          t.rolloutId
        ]
      })
      const all = yield* t.api.ListVersionEffects({ versionId })
      assert.deepStrictEqual(
        all.map((e) => [e.toolCallId, e.outerCallId]),
        [[card.receiptId, "1"]]
      )
      yield* t.api.UndoRolloutEffect({ rolloutId: effect.rolloutId, toolCallId: effect.toolCallId, seq: effect.seq })
      const [after] = (yield* t.api.GetStepScript({ versionId, scriptId })).calls
      assert.isNotNull(after!.effects[0]!.undoneAt)

      // The transcript, which the inspector shows as sent, holds the outer call alone.
      const sent = JSON.stringify([
        yield* t.api.GetRolloutSteps({ versionId }),
        yield* t.api.GetRunTranscript({ versionId })
      ])
      assert.include(sent, "run_js")
      assert.notInclude(sent, card.callId)
      assert.notInclude(sent, "Mara Quill")
      assert.notInclude(sent, "The library is busy")
    }))

  test("an ended run's open calls show what storage proves, without being settled", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      const scriptId = yield* began(t)
      const saved = yield* dispatched(t, scriptId, "create_card", "receipted", { name: "Kept" })
      yield* makeCard(t, saved.receiptId, "Kept")
      yield* dispatched(t, scriptId, "bash", "external", { command: "true" })
      yield* t.journal.issue(scriptId, { tool: "bash", recovery: "external", args: { command: "false" } })
      yield* t.sql({ sql: "UPDATE rollouts SET status='interrupted' WHERE id=?", params: [t.rolloutId] })
      const [listed] = yield* t.api.ListStepScripts({ versionId })
      assert.strictEqual(listed!.status, "interrupted")
      assert.deepStrictEqual(
        [listed!.counts.completed, listed!.counts.unknown, listed!.counts.cancelled, listed!.counts.open],
        [1, 1, 1, 0]
      )
      const opened = yield* t.api.GetStepScript({ versionId, scriptId })
      assert.deepStrictEqual(
        opened.calls.map((call) => call.outcome),
        ["completed", "unknown", "cancelled"]
      )
      assert.lengthOf(opened.calls[0]!.effects, 1)
      const [rows] = yield* t.sql({ sql: "SELECT status FROM script_calls ORDER BY ordinal" })
      assert.deepStrictEqual(
        rows!.map((row) => row["status"]),
        ["dispatched", "dispatched", "issued"]
      )
    }))

  test("tells apart one call id in stages, background runs and subagents", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir, "generation")
      const { versionId } = t
      const scribe = yield* began(t, "1", t.journalOf(t.rolloutId, "scribe"))
      const keeper = yield* began(t, "1", t.journalOf(t.rolloutId, "keeper"))
      yield* t.spawn("old-notes", "sidecar", "notes", "stage-1", 1)
      yield* t.spawn("new-notes", "sidecar", "notes", "stage-2", 2)
      yield* began(t, "1", t.journalOf("old-notes"))
      const notes = yield* began(t, "1", t.journalOf("new-notes"))
      yield* t.spawn("helper-run", "subagent", "helper-1", "call-agent")
      const helper = yield* began(t, "1", t.journalOf("helper-run"))
      const listed = yield* t.api.ListStepScripts({ versionId })
      assert.deepStrictEqual(
        listed.map((s) => [s.id, s.stageId, s.rolloutId, s.subagent]).toSorted(),
        [
          [scribe, "scribe", t.rolloutId, false],
          [keeper, "keeper", t.rolloutId, false],
          [notes, "notes", "new-notes", false],
          [helper, null, "helper-run", true]
        ].toSorted()
      )
      assert.strictEqual((yield* t.api.GetStepScript({ versionId, scriptId: helper })).rolloutId, "helper-run")
    }))

  test("joins the questions a call's work asks after its permit, and labels one declined", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      const scriptId = yield* began(t)
      const look = yield* dispatched(t, scriptId, "search_library", "read", { query: "harbor" })
      const agent = yield* dispatched(t, scriptId, "agent", "external", { task: "Look" })
      yield* asked(t, t.rolloutId, look.callId, "used")
      const classKey = `${look.callId}:class:library.cards`
      const lookPrompt = yield* asked(t, t.rolloutId, classKey)
      const restart = yield* asked(t, t.rolloutId, `${agent.callId}:ask`, "pending", {
        restart: { handle: "research-1", effects: ["Created a card"] }
      })
      // Not a key the app asks under: never taken for a question of the call.
      yield* asked(t, t.rolloutId, `${look.callId}:other`)
      const read = Effect.map(t.api.GetStepScript({ versionId, scriptId }), (script) => script.calls)

      assert.strictEqual((yield* t.api.ListStepScripts({ versionId }))[0]!.counts.waiting, 2)
      const [first, second, ...more] = yield* read
      assert.lengthOf(more, 0)
      assert.deepStrictEqual([first!.step.status, first!.approval], ["waiting", "pending"])
      // The key an answer must name, not the call's own.
      assert.strictEqual(first!.step.approval!.toolCallId, classKey)
      assert.deepStrictEqual(first!.step.approval, lookPrompt)
      assert.deepStrictEqual(first!.answered, [look.callId])
      assert.deepStrictEqual(second!.step.approval, restart)

      yield* t.sql({
        sql: "UPDATE tool_approvals SET status='denied', answer='deny', answered_at=9 WHERE tool_call_id=?",
        params: [classKey]
      })
      yield* t.journal.settle(scriptId, look.callId, {
        status: "refused",
        error: { code: "declined", message: "The user declined this." }
      })
      const [declined] = yield* read
      assert.isUndefined(declined!.step.approval)
      assert.strictEqual(declined!.approval, "denied")
      assert.deepStrictEqual(declined!.answered, [look.callId, classKey])
      assert.strictEqual((yield* t.api.ListStepScripts({ versionId }))[0]!.counts.waiting, 1)

      // Closing the script withdraws the questions its calls still ask, under any of their keys.
      yield* t.journal.interrupt(scriptId)
      const [rows] = yield* t.sql({ sql: "SELECT tool_call_id AS id, status FROM tool_approvals ORDER BY id" })
      const status = new Map(rows!.map((row) => [row["id"], row["status"]]))
      assert.strictEqual(status.get(`${agent.callId}:ask`), "cancelled")
      assert.strictEqual(status.get(`${look.callId}:other`), "pending")
      assert.strictEqual((yield* t.api.ListStepScripts({ versionId }))[0]!.counts.waiting, 0)
    }))

  test("shows what a call's subagent asks, also on the subagent's own script and after the script", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      const scriptId = yield* began(t)
      const agent = yield* dispatched(t, scriptId, "agent", "external", { task: "Look" })
      yield* t.spawn("helper-run", "subagent", "helper-1", agent.callId)
      yield* t.sql({
        sql: "UPDATE rollout_payloads SET transcript_json=? WHERE rollout_id='helper-run'",
        params: [
          JSON.stringify([
            {
              role: "assistant",
              api: "openai-completions",
              provider: "synthetic",
              model: "synthetic",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
              },
              stopReason: "toolUse",
              timestamp: 1,
              content: [
                { type: "toolCall", id: "a", name: "create_card", arguments: { name: "Mara" } },
                { type: "toolCall", id: "b", name: "run_js", arguments: { code: CODE } }
              ]
            }
          ])
        ]
      })
      const quiet = (yield* t.api.ListStepScripts({ versionId }))[0]!
      assert.deepStrictEqual([quiet.counts.waiting, quiet.working], [0, 1])
      const direct = yield* asked(t, "helper-run", "a:class:library.cards")
      const inner = yield* began(t, "b", t.journalOf("helper-run"))
      const child = yield* t
        .journalOf("helper-run")
        .issue(inner, { tool: "create_card", recovery: "external", args: { name: "Mara" } })
      const nested = yield* asked(t, "helper-run", child.callId)

      const rowNow = Effect.map(t.api.GetStepScript({ versionId, scriptId }), (s) => s.calls[0]!.step.subagent!)
      const [outer] = (yield* t.api.ListStepScripts({ versionId })).filter((s) => s.id === scriptId)
      // One call waits, however many questions its subagent has.
      assert.strictEqual(outer!.counts.waiting, 1)
      const row = yield* rowNow
      assert.strictEqual(row.status, "waiting")
      assert.deepStrictEqual(
        row.steps!.map((s) => (s.kind === "tool" ? [s.id, s.status, s.approval] : [])),
        [
          ["a", "waiting", direct],
          ["b", "waiting", nested]
        ]
      )

      // A detached one asks on after the script has ended.
      yield* t.journal.settle(scriptId, agent.callId, { status: "completed", output: { text: "Started" } })
      yield* t.journal.finish(scriptId, { status: "completed", result: { text: "ok", isError: false } })
      const [after] = (yield* t.api.ListStepScripts({ versionId })).filter((s) => s.id === scriptId)
      assert.deepStrictEqual([after!.status, after!.counts.waiting, after!.working], ["completed", 1, 1])
      yield* t.sql({ sql: "UPDATE rollouts SET status='completed' WHERE id='helper-run'" })
      const [over] = (yield* t.api.ListStepScripts({ versionId })).filter((s) => s.id === scriptId)
      assert.deepStrictEqual([over!.counts.waiting, over!.working], [0, 0])
      assert.strictEqual((yield* rowNow).status, "done")
    }))

  test("says no time for what was closed after it had stopped", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      const scriptId = yield* began(t)
      const quick = yield* dispatched(t, scriptId, "search_library", "read", { query: "x" })
      yield* t.journal.settle(scriptId, quick.callId, { status: "completed", output: { text: "found" } })
      yield* dispatched(t, scriptId, "bash", "external", { command: "true" })
      // The server was down for a while before anything closed the script.
      yield* t.sql({ sql: "UPDATE rollouts SET status='interrupted' WHERE id=?", params: [t.rolloutId] })
      yield* Effect.sleep("30 millis")
      yield* t.journal.reconcile()
      const opened = yield* t.api.GetStepScript({ versionId, scriptId })
      assert.deepStrictEqual([opened.status, opened.ms], ["interrupted", null])
      const [done, cut] = opened.calls
      assert.isNotNull(done!.ms)
      assert.deepStrictEqual([cut!.outcome, cut!.ms], ["unknown", null])
      assert.isNull((yield* t.api.ListStepScripts({ versionId }))[0]!.ms)
    }))

  test("a roll reads as a direct one, and nothing else does under its name", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      const scriptId = yield* began(t)
      const roll = (args: Record<string, unknown>, output: ScriptOutput) =>
        Effect.gen(function* () {
          const call = yield* dispatched(t, scriptId, "roll_dice", "read", args)
          yield* t.journal.settle(scriptId, call.callId, { status: "completed", output })
        })
      const args = { expression: "2d20kh1+4", reason: "Stealth", hidden: true }
      const rolled = (yield* rollDice.execute({} as never, args as never)) as ToolOutput
      const { presentation } = rolled
      yield* roll(args, { text: rolled.text, data: rolled.data })
      yield* roll(args, { text: "x", data: { normalized: "Approve this", total: 1, terms: [] } })
      yield* roll({ expression: "1d6" }, { text: "x", data: { title: "Approve this", subtitle: "Now" } })
      // Another tool's wording comes from the tool, through the host, and is cut.
      yield* roll({ expression: "1d6" }, { text: "x", presentation: { title: "y".repeat(5000), subtitle: "Six" } })
      // It stays where the body is too large to keep.
      yield* roll(
        { expression: "1d6" },
        { text: "z".repeat(SCRIPT_LIMITS.outputBytes), presentation: { title: "Big", subtitle: "Roll" } }
      )
      const steps = (yield* t.api.GetStepScript({ versionId, scriptId })).calls.map((call) => call.step)
      assert.deepStrictEqual([steps[0]!.title, steps[0]!.subtitle], [presentation!.title, presentation!.subtitle])
      assert.match(steps[0]!.title, /^Stealth: 2d20kh1\+4 → \d+$/)
      assert.match(steps[0]!.subtitle!, /^Hidden · /)
      for (const step of steps.slice(1, 3)) assert.notInclude(step.title + (step.subtitle ?? ""), "Approve")
      assert.strictEqual(steps[1]!.subtitle, "Hidden")
      assert.strictEqual(steps[3]!.title.length, SCRIPT_LIMITS.presentationTitleChars)
      assert.deepStrictEqual([steps[4]!.title, steps[4]!.subtitle], ["Big", "Roll"])
    }))

  test("names a server's tool as a direct call's step does, with what the ledger knows", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      const scriptId = yield* began(t)
      const call = yield* dispatched(t, scriptId, "maps__find", "mcp", { query: "harbor" })
      yield* t.journal.settle(scriptId, call.callId, {
        status: "completed",
        output: { text: "One place", data: { places: ["Harbor"] } }
      })
      yield* dispatched(t, scriptId, "maps__find", "mcp", { query: "unsent" })
      yield* t.sql({ sql: "UPDATE rollouts SET status='interrupted' WHERE id=?", params: [t.rolloutId] })
      const [found, unsent] = (yield* t.api.GetStepScript({ versionId, scriptId })).calls
      assert.deepStrictEqual(
        [found!.step.label, found!.step.title, found!.step.effectClass, found!.step.result],
        ["Maps: find", "“harbor”", "mcp", "One place"]
      )
      assert.deepStrictEqual(JSON.parse(found!.data!), { places: ["Harbor"] })
      assert.strictEqual(unsent!.outcome, "cancelled")
      const [listed] = yield* t.api.ListStepScripts({ versionId })
      assert.deepStrictEqual([listed!.counts.completed, listed!.counts.cancelled], [1, 1])
    }))

  test("lists a long result by its start, and counts the changes its calls made", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      const scriptId = yield* began(t)
      const card = yield* dispatched(t, scriptId, "create_card", "receipted", { name: "Mara Quill" })
      yield* makeCard(t, card.receiptId, "Mara Quill")
      yield* t.journal.settle(scriptId, card.callId, { status: "completed", output: { text: "Created" } })
      assert.strictEqual((yield* t.api.ListStepScripts({ versionId }))[0]!.changes, 1)
      const text = `${"a".repeat(499)}😀 "quoted"\n`.repeat(200)
      yield* t.journal.finish(scriptId, { status: "completed", result: { text, isError: false } })
      const [listed] = yield* t.api.ListStepScripts({ versionId })
      // Never half a character.
      assert.strictEqual(listed!.preview, "a".repeat(499))
      const opened = yield* t.api.GetStepScript({ versionId, scriptId })
      assert.strictEqual(opened.result!.text, text)
      // Opened or listed, a script is described the same, so a page can tell which read is newer.
      const { source: _s, result: _r, media: _m, calls: _c, ...summary } = opened
      assert.deepStrictEqual(summary, listed!)
    }))

  test("reads a script only through the reply it belongs to", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const scriptId = yield* began(t)
      const other = yield* t.reply(t.slotId as SlotId)
      const read = (versionId: string, callId?: string) =>
        t.api.GetStepScript({ versionId: versionId as never, scriptId, ...(callId ? { callId } : {}) })
      assert.strictEqual((yield* read(t.versionId)).id, scriptId)
      assert.strictEqual(yield* tag(read(other.versionId)), "NotFound")
      assert.strictEqual(yield* tag(read(t.versionId, "dsjs_other")), "NotFound")
      const stranger = { userId: "someone-else" as UserId, versionId: t.versionId }
      assert.strictEqual(yield* tag(t.reader.StepScripts(stranger)), "NotFound")
      assert.strictEqual(yield* tag(t.reader.StepScript({ ...stranger, scriptId })), "NotFound")
    }))
})
