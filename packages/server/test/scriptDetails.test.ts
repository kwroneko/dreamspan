// What Steps shows of a script beside its journal (spec/JAVASCRIPT.md §§4, 7–9). Synthetic code,
// keys and function ids only: each test plays the host's part, and nothing runs JavaScript.
import { NewVersion, type SlotId } from "@dreamspan/shared/chat.ts"
import { type ScratchReport, SCRIPT_DETAIL_LIMITS } from "@dreamspan/shared/scriptDetails.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { assert, describe, it } from "@effect/vitest"
import { Effect, type Scope } from "effect"
import type { HttpServer } from "effect/http"
import { scriptJournal, withScriptCalls } from "../src/agent/scriptJournal.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { OPEN_LIBRARY } from "./support/libraryGrants.ts"

const CODE = "return await fn.check({ target: 14 })"
const RESULT = { status: "completed", result: { text: "3", isError: false } } as const
const fn = (name: string, revision = `${name}-r1`) => ({ name, functionId: `${name}-id`, revisionId: revision })
const report = (outcome: ScratchReport["outcome"], more: Partial<ScratchReport> = {}): ScratchReport => ({
  outcome,
  read: [{ key: "rows", bytes: 90 }],
  missing: ["old"],
  changes: outcome === "none" ? [] : [{ key: "rows", action: "replaced", bytes: 120 }],
  ...more
})

const setup = (dataDir: string) =>
  Effect.gen(function* () {
    const api = yield* client()
    const reader = yield* Reader
    const writer = yield* Writer
    const userId = (yield* api.Whoami()).id as UserId
    const chat = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
    const sql = (statement: string, ...params: ReadonlyArray<string | number | null>) =>
      Effect.map(fixtureSql(dataDir, [{ sql: statement, params }]), ([rows]) => rows!)
    const version = (more: Partial<ConstructorParameters<typeof NewVersion>[0]> = {}) =>
      new NewVersion({
        speakerEntityId: null,
        writer: "model",
        content: "",
        status: "generating",
        macroMode: "verbatim",
        origin: "generated",
        ...more
      })
    const said = yield* writer.AppendMessage({
      userId,
      chatId: chat.id,
      forkId: chat.currentForkId,
      parentSlotId: chat.activeLeafSlotId as SlotId | null,
      branch: false,
      commitDraft: null,
      version: version()
    })
    const rolloutId = `run-${said.version.id}`
    yield* sql(
      `INSERT INTO rollouts(id,chat_id,fork_id,kind,status,slot_id,role,request_class,mode,created_at,updated_at)
        VALUES(?,?,?,'generation','running',?,'assistant','interactive','default',1,1)`,
      rolloutId,
      chat.id,
      said.forkId,
      said.slotId
    )
    yield* sql(
      "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES(?,?,'[]')",
      rolloutId,
      JSON.stringify({ agent: { contract: "final_text" } })
    )
    yield* sql("UPDATE versions SET rollout_id=? WHERE id=?", rolloutId, said.version.id)
    const journalOf = (run: string, scope: string | null = null, user = userId) =>
      scriptJournal({ reader, writer, userId: user, rolloutId: run, scope })
    const end = (run: string, versionId: string, status: "stopped" | "completed" | "interrupted") =>
      Effect.andThen(
        sql("UPDATE rollouts SET status=? WHERE id=?", status, run),
        sql(
          "UPDATE version_records SET status=? WHERE id=?",
          status === "completed" ? "complete" : "stopped",
          versionId
        )
      )
    const rowVersion = Effect.map(
      reader.GetSlot({ userId, slotId: said.slotId, forkId: said.forkId }),
      ({ entry }) => entry.rowVersion
    )
    const resume = (versionId: string, keptCalls: ReadonlyArray<string>, to: string) =>
      Effect.gen(function* () {
        return yield* writer.StartResumedVersion({
          userId,
          versionId: versionId as never,
          forkId: said.forkId,
          expectedRowVersion: yield* rowVersion,
          rolloutId: to,
          version: version({ origin: "resumed", sourceVersionId: versionId as never }),
          transcript: "[]",
          steps: 1,
          keptCalls,
          branch: null
        })
      })
    return {
      writer,
      userId,
      chat,
      said,
      sql,
      version,
      versionId: said.version.id,
      rolloutId,
      journal: journalOf(rolloutId),
      journalOf,
      end,
      rowVersion,
      resume
    }
  })
type Setup = Effect.Success<ReturnType<typeof setup>>
type Journal = Setup["journal"]

const began = (journal: Journal, outer = "1") =>
  Effect.map(journal.start(outer, CODE), (started) => {
    assert.strictEqual(started.state, "started")
    return started.scriptId!
  })
const detailsOf = (journal: Journal) =>
  Effect.map(journal.scripts({ steps: true }), (scripts) => scripts.map((script) => script.details!))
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

describe("script details", () => {
  test("records functions in call order with exact revisions, and names one while its call waits for approval", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const id = yield* began(t.journal)
      const own = yield* t.journal.issue(id, { tool: "read_note", recovery: "read", args: {} })
      const outer = (yield* t.journal.functionStart(id, fn("turn"), null)).frame
      const inner = (yield* t.journal.functionStart(id, fn("check", "check-r7"), outer)).frame
      const asked = yield* t.journal.issue(id, { tool: "delete_card", recovery: "external", args: {}, frame: inner })
      yield* t.sql(
        `INSERT INTO tool_approvals(rollout_id,tool_call_id,digest,capability,prompt_json,status,created_at)
          VALUES(?,?,'d','library.write','{}','pending',1)`,
        t.rolloutId,
        asked.callId
      )
      const [waiting] = yield* t.journal.scripts({ scriptIds: [id], steps: true })
      assert.strictEqual(waiting!.calls[1]!.approval, "pending")
      assert.deepStrictEqual(
        waiting!.details!.functions.map((f) => [f.name, f.functionId, f.revisionId, f.parent, f.depth, f.status]),
        [
          ["turn", "turn-id", "turn-r1", null, 1, "running"],
          ["check", "check-id", "check-r7", outer, 2, "running"]
        ]
      )
      assert.deepStrictEqual(
        waiting!.details!.functions.map((f) => [f.callsBefore, f.callIds]),
        [
          [1, []],
          [1, [asked.callId]]
        ]
      )

      yield* t.journal.settle(id, asked.callId, { status: "refused" })
      const error = { code: "refused", message: "x".repeat(900) }
      assert.isTrue((yield* t.journal.functionEnd(id, inner, { status: "failed", error })).recorded)
      assert.isFalse((yield* t.journal.functionEnd(id, inner, { status: "completed" })).recorded)
      // Its code can ask for nothing more, and a refused link leaves no call behind.
      const late = { tool: "read_note", recovery: "read", args: {}, frame: inner } as const
      assert.strictEqual(yield* reason(t.journal.issue(id, late)), "not_running")
      assert.strictEqual(yield* reason(t.journal.functionStart(id, fn("late"), inner)), "not_running")
      const again = yield* t.journal.issue(id, { ...late, frame: outer })
      assert.strictEqual(again.ordinal, 2)
      for (const { callId } of [own, again]) yield* t.journal.settle(id, callId, { status: "cancelled" })
      yield* t.journal.functionEnd(id, outer, { status: "completed" })
      yield* t.journal.finish(id, RESULT)
      const [done] = yield* detailsOf(t.journal)
      assert.deepStrictEqual(
        done!.functions.map((f) => [f.status, f.error?.message.length ?? null, f.callIds]),
        [
          ["completed", null, [again.callId]],
          ["failed", 500, [asked.callId]]
        ]
      )
      assert.strictEqual(yield* reason(t.journal.functionStart(id, fn("after"), null)), "not_running")
      yield* Effect.flip(t.sql("UPDATE script_function_uses SET status='completed' WHERE script_id=?", id))
      yield* Effect.flip(t.sql("UPDATE script_call_functions SET use_ordinal=0 WHERE script_id=?", id))
    }))

  test("refuses a function past the depth or count limit before it runs", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const id = yield* began(t.journal)
      let parent: number | null = null
      for (let depth = 1; depth <= SCRIPT_DETAIL_LIMITS.functionDepth; depth++)
        parent = (yield* t.journal.functionStart(id, fn(`f${depth}`), parent)).frame
      assert.strictEqual(yield* reason(t.journal.functionStart(id, fn("deep"), parent)), "limit")
      yield* t.sql(
        `INSERT INTO script_function_uses(script_id,ordinal,depth,name,function_id,revision_id,status,calls_before,started_at,ended_at)
          WITH RECURSIVE n(i) AS (SELECT 8 UNION ALL SELECT i+1 FROM n WHERE i<?)
          SELECT ?,i,1,'loop','loop-id','loop-r1','completed',0,1,1 FROM n`,
        SCRIPT_DETAIL_LIMITS.functions - 1,
        id
      )
      const last = SCRIPT_DETAIL_LIMITS.functions - 1
      // The last one allowed is a whole record: revision, depth and the calls it makes.
      yield* t.sql("DELETE FROM script_function_uses WHERE script_id=? AND ordinal=?", id, last)
      assert.deepStrictEqual(yield* t.journal.functionStart(id, fn("loop"), 0), { frame: last })
      const { callId } = yield* t.journal.issue(id, { tool: "read_note", recovery: "read", args: {}, frame: last })
      yield* t.journal.settle(id, callId, { status: "cancelled" })
      for (const from of [null, 0, last])
        assert.strictEqual(yield* reason(t.journal.functionStart(id, fn("loop"), from)), "limit")
      yield* t.journal.finish(id, { ...RESULT, details: { logs: ["done"] } })
      const [details] = yield* detailsOf(t.journal)
      assert.lengthOf(details!.functions, SCRIPT_DETAIL_LIMITS.functions)
      assert.deepStrictEqual(
        details!.functions.slice(-1).map((f) => [f.revisionId, f.parent, f.depth, f.callIds]),
        [["loop-r1", 0, 2, [callId]]]
      )
      assert.deepStrictEqual(details!.logs, ["done"])
      // What its script left running ended with it.
      assert.strictEqual(details!.functions[0]!.status, "interrupted")
      assert.isNotNull(details!.functions[0]!.endedAt)
    }))

  test("a function that ends takes what it didn't wait for with it", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const id = yield* began(t.journal)
      const start = (name: string, parent: number | null) =>
        Effect.map(t.journal.functionStart(id, fn(name), parent), ({ frame }) => frame)
      const outer = yield* start("outer", null)
      const floating = yield* start("floating", outer)
      const deeper = yield* start("deeper", floating)
      const beside = yield* start("beside", null)
      const call = (frame: number) => ({ tool: "send", recovery: "external", args: { frame }, frame }) as const
      const sent = yield* t.journal.issue(id, call(deeper))
      yield* t.journal.dispatch(id, sent.callId)
      const waiting = yield* t.journal.issue(id, { ...call(deeper), args: { waiting: true } })
      const own = yield* t.journal.issue(id, { ...call(outer), args: { own: true } })

      yield* t.journal.functionEnd(id, outer, { status: "completed" })
      for (const frame of [outer, floating, deeper]) {
        assert.strictEqual(yield* reason(t.journal.issue(id, call(frame))), "not_running")
        assert.strictEqual(yield* reason(t.journal.functionStart(id, fn("late"), frame)), "not_running")
      }
      // Asked for earlier and not sent yet: too late as well. One already sent still gets its answer.
      for (const { callId } of [waiting, own]) {
        assert.strictEqual(yield* reason(t.journal.dispatch(id, callId)), "not_running")
        yield* t.journal.settle(id, callId, { status: "cancelled" })
      }
      assert.isTrue(
        (yield* t.journal.settle(id, sent.callId, { status: "completed", output: { text: "ok" } })).recorded
      )
      assert.isFalse((yield* t.journal.functionEnd(id, floating, { status: "completed" })).recorded)
      const alive = yield* t.journal.issue(id, call(beside))
      yield* t.journal.dispatch(id, alive.callId)
      const [details] = yield* detailsOf(t.journal)
      assert.deepStrictEqual(
        details!.functions.map((f) => f.status),
        ["completed", "interrupted", "interrupted", "running"]
      )
    }))

  test("keeps 8 KiB of console output, read only with steps", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const id = yield* began(t.journal)
      const first = "a".repeat(SCRIPT_DETAIL_LIMITS.logBytes - 2)
      const kept = yield* t.journal.finish(id, { ...RESULT, details: { logs: [first, "\u{1f319} secret-log", "x"] } })
      assert.deepStrictEqual(kept, { ...RESULT.result, replayed: false })
      const [detail] = yield* t.journal.scripts({ steps: true })
      // The cut would fall inside the emoji.
      assert.deepStrictEqual(detail!.details!.logs, [first])
      assert.isTrue(detail!.details!.logsTruncated)
      assert.isNull(detail!.details!.scratch)

      const second = yield* began(t.journal, "2")
      yield* t.journal.finish(second, { ...RESULT, details: { logs: ["secret-log"], scratch: report("none") } })
      const brief = yield* t.journal.scripts()
      assert.isFalse(brief.some((script) => "details" in script))
      const outer = { id: "2", name: "run_js", args: {}, result: "3", isError: false }
      const bodies = yield* t.journal.scripts({ detail: true })
      assert.strictEqual(bodies[1]!.source, CODE)
      assert.isFalse(bodies.some((script) => "details" in script))
      const steps = yield* t.journal.scripts({ steps: true })
      assert.isTrue(steps.every((script) => script.details !== undefined && !("source" in script)))
      const handed = withScriptCalls([outer], bodies, null)
      const replay = yield* t.journal.start("2", CODE)
      const receipts = yield* t.sql("SELECT result_json FROM rollout_receipts")
      const payloads = yield* t.sql("SELECT json FROM script_payloads")
      assert.notInclude(JSON.stringify([brief, bodies, handed, replay, receipts, payloads]), "secret-log")

      // Nothing about an ended script is rewritten.
      yield* t.journal.finish(second, { ...RESULT, details: { logs: ["other"] } })
      assert.isFalse((yield* t.journal.details(second, { logs: ["other"] })).recorded)
      yield* Effect.flip(t.sql("UPDATE script_details SET logs_json='[]' WHERE script_id=?", second))
      assert.deepStrictEqual((yield* detailsOf(t.journal))[1]!.logs, ["secret-log"])
    }))

  test("marks output the runtime already cut as well as its own cut", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const big = "a".repeat(SCRIPT_DETAIL_LIMITS.logBytes + 1)
      const cases = [
        [{ logs: ["short"], logsTruncated: true }, true],
        [{ logs: ["short"], logsTruncated: false }, false],
        [{ logs: [big], logsTruncated: false }, true],
        [{ logsTruncated: true }, true]
      ] as const
      for (const [index, [details]] of cases.entries())
        yield* t.journal.finish(yield* began(t.journal, `${index}`), { ...RESULT, details })
      assert.deepStrictEqual(
        (yield* detailsOf(t.journal)).map((details) => details.logsTruncated),
        cases.map(([, truncated]) => truncated)
      )
    }))

  test("scratch saved early waits for the script's end, whichever it is", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const pending = report("pending")
      const committed: ScratchReport = { ...pending, outcome: "committed" }
      const early = (outer: string) =>
        Effect.tap(began(t.journal, outer), (id) => t.journal.details(id, { scratch: pending }))
      const read = (outer: number) =>
        Effect.map(detailsOf(t.journal), (all): Array<string | null> => {
          const { scratch } = all[outer - 1]!
          return [scratch!.outcome, scratch!.discarded ?? null]
        })
      const DROPPED = ["discarded", "failed"]

      const succeeds = yield* early("1")
      assert.deepStrictEqual(yield* read(1), ["pending", null])
      yield* t.journal.finish(succeeds, { ...RESULT, details: { logs: ["no report this time"] } })
      assert.deepStrictEqual(yield* read(1), ["pending", null])
      assert.isTrue((yield* t.journal.scratchSettled(succeeds, committed)).recorded)
      assert.deepStrictEqual(yield* read(1), ["committed", null])

      const fails = yield* early("2")
      yield* t.journal.finish(fails, { status: "failed", result: { text: "no", isError: true } })
      const cut = yield* early("3")
      yield* t.journal.interrupt(cut)
      const reported = yield* began(t.journal, "4")
      yield* t.journal.interrupt(reported, true, { scratch: pending })
      // Left open by their run: one had used a tool and is closed, one may start once more.
      const used = yield* early("5")
      yield* t.journal.issue(used, { tool: "read_note", recovery: "read", args: {} })
      yield* early("6")
      assert.deepStrictEqual(yield* read(6), ["pending", null])
      yield* t.end(t.rolloutId, t.versionId, "stopped")
      for (const outer of [2, 3, 4, 5, 6]) assert.deepStrictEqual(yield* read(outer), DROPPED)
      yield* t.journal.reconcile()
      for (const outer of [2, 3, 4, 5, 6]) assert.deepStrictEqual(yield* read(outer), DROPPED)
      for (const id of [fails, cut, reported, used])
        assert.isFalse((yield* t.journal.scratchSettled(id, committed)).recorded)
    }))

  test("takes every answer the store gives, and the same reset from several scripts", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const reset = { reason: "stopped", keys: 2 } as const
      // Ended from outside: that it changed something may be all that is lost.
      const cut = report("discarded", { discarded: "failed", partial: true, changes: [], reset })
      const failed = yield* began(t.journal, "0")
      yield* t.journal.finish(failed, {
        status: "failed",
        result: { text: "no", isError: true },
        details: { scratch: cut }
      })
      const reasons = ["cleared", "superseded", "expired", "memory", "foreign"] as const
      for (const discarded of reasons) {
        const early = yield* began(t.journal, `${discarded} at the end`)
        const known = report("discarded", { discarded, reset })
        yield* t.journal.finish(early, { ...RESULT, details: { scratch: known } })
        const late = yield* began(t.journal, `${discarded} later`)
        yield* t.journal.finish(late, { ...RESULT, details: { scratch: report("pending", { reset }) } })
        assert.isTrue((yield* t.journal.scratchSettled(late, known)).recorded)
      }
      const [first, ...rest] = (yield* detailsOf(t.journal)).map((details) => details.scratch!)
      assert.deepStrictEqual(first, cut)
      assert.deepStrictEqual(
        rest,
        reasons.flatMap((discarded) => [
          report("discarded", { discarded, reset }),
          report("discarded", { discarded, reset })
        ])
      )
    }))

  test("counts function records in a binned chat's size", (dataDir) =>
    Effect.gen(function* () {
      const [bare, full] = [yield* setup(dataDir), yield* setup(dataDir)]
      const error = { code: "猫", message: "no" }
      for (const t of [bare, full]) {
        const id = yield* began(t.journal)
        if (t === full) {
          const { frame } = yield* t.journal.functionStart(id, fn("check"), null)
          yield* t.journal.functionEnd(id, frame, { status: "failed", error })
        }
        yield* t.journal.finish(id, RESULT)
        yield* t.end(t.rolloutId, t.versionId, "completed")
      }
      const size = (t: Setup) =>
        Effect.map(t.writer.DeleteChat({ userId: t.userId, chatId: t.chat.id }), ({ byteSize }) => byteSize)
      const record = "check" + "check-id" + "check-r1" + JSON.stringify(error)
      assert.strictEqual((yield* size(full)) - (yield* size(bare)), Buffer.byteLength(record))
    }))

  test("records scratch as kept only after the script's result, once, beside the first report", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const id = yield* began(t.journal)
      const pending = report("pending", { reset: { reason: "resumed", keys: null }, truncated: true })
      const committed: ScratchReport = { ...pending, outcome: "committed" }
      assert.strictEqual(yield* reason(t.journal.scratchSettled(id, committed)), "unsettled")
      const early = t.journal.finish(id, { ...RESULT, details: { scratch: committed } })
      assert.strictEqual(yield* reason(early), "unsettled")
      yield* t.journal.finish(id, { ...RESULT, details: { scratch: pending } })
      const [waiting] = yield* detailsOf(t.journal)
      assert.deepStrictEqual([waiting!.scratch, waiting!.scratchSettledAt], [pending, null])

      assert.isTrue((yield* t.journal.scratchSettled(id, committed)).recorded)
      const other = report("discarded", { discarded: "superseded" })
      assert.isFalse((yield* t.journal.scratchSettled(id, other)).recorded)
      const [settled] = yield* detailsOf(t.journal)
      assert.deepStrictEqual(settled!.scratch, committed)
      assert.isNotNull(settled!.scratchSettledAt)
      const [stored] = yield* t.sql("SELECT scratch_json ->> '$.outcome' AS o FROM script_details")
      assert.strictEqual(stored!["o"], "pending")

      const second = yield* began(t.journal, "2")
      yield* t.journal.finish(second, { ...RESULT, details: { scratch: pending } })
      assert.isTrue((yield* t.journal.scratchSettled(second, { ...pending, ...other })).recorded)
      assert.strictEqual((yield* detailsOf(t.journal))[1]!.scratch!.discarded, "superseded")

      // One that failed never had anything to publish.
      const third = yield* began(t.journal, "3")
      const failed = { status: "failed", result: { text: "no", isError: true } } as const
      yield* t.journal.finish(third, { ...failed, details: { scratch: pending } })
      assert.isFalse((yield* t.journal.scratchSettled(third, committed)).recorded)
      const [, , dropped] = yield* detailsOf(t.journal)
      assert.deepStrictEqual([dropped!.scratch!.outcome, dropped!.scratch!.discarded], ["discarded", "failed"])

      const fourth = yield* began(t.journal, "4")
      const many = report("none", { missing: Array.from({ length: 51 }, (_, i) => `k${i}`) })
      const refused = yield* Effect.exit(t.journal.finish(fourth, { ...RESULT, details: { scratch: many } }))
      assert.strictEqual(refused._tag, "Failure")
      assert.strictEqual((yield* t.journal.scripts())[3]!.status, "running")
    }))

  test("keeps a reset with the actor's last script here, also after the run ended", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const [scribe, keeper] = [t.journalOf(t.rolloutId, "scribe"), t.journalOf(t.rolloutId, "keeper")]
      assert.deepStrictEqual(yield* scribe.scratchReset({ reason: "stopped", keys: 0 }), { scriptId: null })
      for (const outer of ["1", "2"]) yield* scribe.finish(yield* began(scribe, outer), RESULT)
      yield* keeper.finish(yield* began(keeper), RESULT)
      yield* t.end(t.rolloutId, t.versionId, "stopped")
      yield* scribe.scratchReset({ reason: "stopped", keys: 2 })
      for (let i = 0; i < 10; i++) yield* scribe.scratchReset({ reason: "edited", keys: 2 })
      const [first, last, other] = yield* detailsOf(t.journal)
      assert.isEmpty([...first!.scratchResets, ...other!.scratchResets])
      assert.lengthOf(last!.scratchResets, SCRIPT_DETAIL_LIMITS.scratchResets)
      assert.include(last!.scratchResets[0]!, { reason: "stopped", keys: 2 })

      // A script copied into another run never used that run's store.
      yield* t.resume(t.versionId, ["scribe:1", "scribe:2"], "resumed")
      const after = t.journalOf("resumed", "scribe")
      assert.deepStrictEqual(yield* after.scratchReset({ reason: "ended", keys: null }), { scriptId: null })
      assert.lengthOf((yield* detailsOf(after))[1]!.scratchResets, SCRIPT_DETAIL_LIMITS.scratchResets)
    }))

  test("refuses other users and frames of other scripts", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const id = yield* began(t.journal)
      const { frame } = yield* t.journal.functionStart(id, fn("check"), null)
      const other = t.journalOf(t.rolloutId, null, "someone-else" as UserId)
      for (const attempt of [
        other.functionStart(id, fn("check"), null),
        other.functionEnd(id, frame, { status: "completed" }),
        other.details(id, { logs: ["x"] }),
        other.scratchSettled(id, report("committed")),
        other.scratchReset({ reason: "ended", keys: 0 }),
        other.interrupt(id, true, { logs: ["x"] }),
        other.scripts({ steps: true }),
        t.journal.functionEnd(id, 9, { status: "completed" })
      ])
        assert.strictEqual(yield* reason(attempt as Effect.Effect<unknown, unknown>), "NotFound")
      const second = yield* began(t.journal, "2")
      const crossed = { tool: "read_note", recovery: "read", args: {}, frame } as const
      assert.strictEqual(yield* reason(t.journal.issue(second, crossed)), "not_running")
      assert.strictEqual(yield* reason(t.journal.functionStart(second, fn("check"), frame)), "not_running")
      const [details] = yield* detailsOf(t.journal)
      assert.deepStrictEqual([details!.logs, details!.functions[0]!.status], [[], "running"])
    }))
})

describe("details of interrupted and copied scripts", () => {
  test("a restart of the server closes open functions with their script", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const id = yield* began(t.journal)
      const { frame } = yield* t.journal.functionStart(id, fn("check"), null)
      const sent = yield* t.journal.issue(id, { tool: "send", recovery: "external", args: {}, frame })
      yield* t.journal.dispatch(id, sent.callId)
      const partial = report("discarded", { discarded: "failed", partial: true })
      yield* t.journal.details(id, { logs: ["before the stop"] })
      yield* t.journal.details(id, { scratch: partial })
      yield* t.writer.InterruptRollouts()
      const [run] = yield* t.journal.scripts({ steps: true })
      assert.strictEqual(run!.status, "interrupted")
      assert.strictEqual(run!.calls[0]!.status, "unknown")
      const { functions, logs, scratch } = run!.details!
      assert.deepStrictEqual([functions[0]!.status, functions[0]!.callIds], ["interrupted", [sent.callId]])
      assert.isNotNull(functions[0]!.endedAt)
      assert.deepStrictEqual([logs, scratch], [["before the stop"], partial])
      assert.notInclude(run!.result!.text, "before the stop")
    }))

  test("copies made before scratch settled still learn the outcome and the resets", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const pending = report("pending")
      const ids: Array<string> = []
      for (const outer of ["1", "2", "3"]) {
        const id = yield* began(t.journal, outer)
        ids.push(id)
        if (outer !== "3") yield* t.journal.finish(id, { ...RESULT, details: { scratch: pending } })
      }
      // Stop, then Resume, then the stopped run's host settles and clears its store.
      yield* t.end(t.rolloutId, t.versionId, "stopped")
      const resumed = yield* t.resume(t.versionId, ["1", "2", "3"], "resumed")
      const after = t.journalOf("resumed")
      const again = yield* after.start("3", CODE)
      assert.strictEqual(again.state, "restarted")
      yield* after.finish(again.scriptId!, { ...RESULT, details: { scratch: pending } })
      yield* t.end("resumed", resumed.version.id, "stopped")
      yield* t.resume(resumed.version.id, ["1", "2", "3"], "third")
      const last = t.journalOf("third")

      assert.isTrue((yield* t.journal.scratchSettled(ids[0]!, { ...pending, outcome: "committed" })).recorded)
      const superseded = report("discarded", { discarded: "superseded" })
      assert.isTrue((yield* t.journal.scratchSettled(ids[1]!, superseded)).recorded)
      assert.isFalse((yield* t.journal.scratchSettled(ids[1]!, superseded)).recorded)
      const original = yield* detailsOf(t.journal)
      for (const journal of [after, last]) {
        const copies = yield* detailsOf(journal)
        assert.deepStrictEqual(copies.slice(0, 2), original.slice(0, 2))
        assert.deepStrictEqual(
          copies.map((copy) => copy.scratch!.outcome),
          ["committed", "discarded", "pending"]
        )
      }

      // The old run's last script is the third, which ran again: its reset isn't the new run's.
      assert.strictEqual((yield* t.journal.scratchReset({ reason: "stopped", keys: 1 })).scriptId, ids[2])
      for (const journal of [after, last])
        assert.isTrue((yield* detailsOf(journal)).every((copy) => copy.scratchResets.length === 0))
      // The second run's own reaches the copy made of its script, and not the first run.
      assert.strictEqual((yield* after.scratchReset({ reason: "resumed", keys: 2 })).scriptId, again.scriptId)
      yield* after.scratchReset({ reason: "ended", keys: 0 })
      assert.deepStrictEqual((yield* detailsOf(last))[2], (yield* detailsOf(after))[2])
      assert.deepStrictEqual(
        (yield* detailsOf(last))[2]!.scratchResets.map((reset) => [reset.reason, reset.keys]),
        [
          ["resumed", 2],
          ["ended", 0]
        ]
      )
      assert.deepStrictEqual(
        (yield* detailsOf(t.journal))[2]!.scratchResets.map((reset) => reset.reason),
        ["stopped"]
      )
    }))

  test("Resume and an edited copy keep a kept script's details whole; a dropped one's stay behind", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      for (const outer of ["1", "2"]) {
        const id = yield* began(t.journal, outer)
        const turn = (yield* t.journal.functionStart(id, fn("turn"), null)).frame
        const check = (yield* t.journal.functionStart(id, fn("check"), turn)).frame
        const roll = yield* t.journal.issue(id, { tool: "roll_dice", recovery: "read", args: {}, frame: check })
        yield* t.journal.dispatch(id, roll.callId)
        yield* t.journal.settle(id, roll.callId, { status: "completed", output: { text: outer } })
        for (const frame of [check, turn]) yield* t.journal.functionEnd(id, frame, { status: "completed" })
        const scratch = report("pending")
        yield* t.journal.finish(id, { ...RESULT, details: { logs: [`log ${outer}`], scratch } })
        yield* t.journal.scratchSettled(id, { ...scratch, outcome: "committed" })
      }
      // Lost while a function computed: it used no tool, so its code may start once more.
      const lost = yield* began(t.journal, "3")
      yield* t.journal.functionStart(lost, fn("check"), null)
      yield* t.journal.details(lost, { logs: ["first try"] })
      yield* t.end(t.rolloutId, t.versionId, "stopped")
      yield* t.journal.scratchReset({ reason: "stopped", keys: 1 })
      const before = yield* detailsOf(t.journal)
      assert.strictEqual(before[2]!.functions[0]!.status, "interrupted")

      const resumed = yield* t.resume(t.versionId, ["1", "3"], "resumed")
      const after = t.journalOf("resumed")
      const [kept, restarting] = yield* detailsOf(after)
      assert.deepStrictEqual(kept, before[0])
      assert.deepStrictEqual([restarting!.functions, restarting!.logs, restarting!.scratchResets], [[], [], []])
      const began3 = yield* after.start("3", CODE)
      assert.strictEqual(began3.state, "restarted")
      yield* after.functionStart(began3.scriptId!, fn("check"), null)
      yield* after.finish(began3.scriptId!, { ...RESULT, details: { logs: ["second try"] } })
      yield* t.end("resumed", resumed.version.id, "completed")
      assert.strictEqual((yield* after.scratchReset({ reason: "ended", keys: 0 })).scriptId, began3.scriptId)
      assert.deepStrictEqual(yield* detailsOf(t.journal), before)

      yield* t.writer.AddSelectedVersion({
        userId: t.userId,
        slotId: t.said.slotId,
        forkId: t.said.forkId,
        version: t.version({
          status: "complete",
          origin: "edited",
          content: "Edited.",
          sourceVersionId: resumed.version.id
        }),
        expectedRowVersion: yield* t.rowVersion
      })
      const [copy] = yield* t.sql("SELECT rollout_id AS id FROM script_runs WHERE source_script_id=?", began3.scriptId!)
      const edited = t.journalOf(copy!["id"] as string)
      assert.deepStrictEqual(yield* detailsOf(edited), yield* detailsOf(after))

      // Deleted for good, the chat takes all of it.
      yield* t.sql("DELETE FROM chats WHERE id=?", t.chat.id)
      const [left] = yield* t.sql(
        `SELECT (SELECT count(*) FROM script_details)+(SELECT count(*) FROM script_scratch_outcomes)
          +(SELECT count(*) FROM script_scratch_resets)+(SELECT count(*) FROM script_function_uses)
          +(SELECT count(*) FROM script_call_functions) AS n`
      )
      assert.strictEqual(left!["n"], 0)
    }))
})
