// The saved functions each script of a run has (agent/javascript/runFunctions.ts): real function tools,
// executor, script runtime, journal, receipts and storage, and the copies Resume, a swipe and an edit
// make. Synthetic chats and code. That a script can call them is the runtime's part, tested with `fn`.
import { NewVersion, type SlotId, type VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { FrozenFunction } from "@dreamspan/shared/functions.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Result, type Scope } from "effect"
import type { HttpServer } from "effect/http"
import { javaScriptCatalog } from "../src/agent/javascript/catalog.ts"
import { runFunctions } from "../src/agent/javascript/runFunctions.ts"
import { javaScriptTool } from "../src/agent/javascript/runTool.ts"
import { scriptJournal } from "../src/agent/scriptJournal.ts"
import { toolDataParts } from "../src/agent/toolData.ts"
import { functionTools } from "../src/agent/tools/functions.ts"
import { callState, makeToolExecutor } from "../src/agent/toolExecutor.ts"
import { frozenTool, type RolloutTool, type ToolContext } from "../src/agent/tools.ts"
import { stageBoundaryMessage } from "../src/agent/workflowEngine.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { agentFunctions, FunctionBodyCheck } from "../src/functions/FunctionStore.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { OPEN_LIBRARY } from "./support/libraryGrants.ts"
import { secondConnection } from "./support/subagentFlow.ts"

type AnyTool = RolloutTool<never>
type Table = ReadonlyArray<FrozenFunction>
const TOOLS = functionTools({ read: true, write: true, workshop: false }) as unknown as ReadonlyArray<AnyTool>

const call = (id: string): AgentMessage =>
  ({
    role: "assistant",
    content: [{ type: "toolCall", id, name: "run_js", arguments: { code: "" } }],
    timestamp: 1
  }) as unknown as AgentMessage
const answer = (id: string): AgentMessage =>
  ({
    role: "toolResult",
    toolCallId: id,
    toolName: "run_js",
    content: [{ type: "text", text: "done" }],
    isError: false,
    timestamp: 2
  }) as unknown as AgentMessage

/** One save or removal in a script. */
const save = (name: string, body: string, expected: string | null = null) =>
  `await tools.save_function(${JSON.stringify({ name, description: name, parameters: { type: "object" }, body, expectedRevision: expected })})\n`
const remove = (name: string, expected: string) =>
  `await tools.remove_function(${JSON.stringify({ name, expectedRevision: expected })})\n`
const revision = (table: Table, name: string) => table.find((one) => one.name === name)!.revisionId
const names = (table: Table) => table.map((one) => one.name)

const setup = (dataDir: string, kind: "workshop" | "generation" = "workshop") =>
  Effect.gen(function* () {
    const api = yield* client()
    const reader = yield* Reader
    const writer = yield* Writer
    const userId = (yield* api.Whoami()).id as UserId
    const chat = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
    const sql = (...statements: Parameters<typeof fixtureSql>[1]) => fixtureSql(dataDir, statements)
    const version = (origin: "generated" | "resumed" | "edited", source?: string) =>
      new NewVersion({
        speakerEntityId: null,
        writer: "model",
        content: "",
        status: origin === "edited" ? "complete" : "generating",
        macroMode: "verbatim",
        origin,
        ...(source === undefined ? {} : { sourceVersionId: source as VersionId })
      })
    /** A reply with its run, still going, and what a test does with it. */
    const reply = (parentSlotId: SlotId | null) =>
      Effect.gen(function* () {
        const said = yield* writer.AppendMessage({
          userId,
          chatId: chat.id,
          forkId: chat.currentForkId,
          parentSlotId,
          branch: false,
          commitDraft: null,
          version: version("generated")
        })
        const first = { rolloutId: `run-${said.version.id}`, versionId: said.version.id }
        yield* sql(
          {
            sql: `INSERT INTO rollouts(id,chat_id,fork_id,kind,status,slot_id,role,request_class,mode,created_at,updated_at)
          VALUES(?,?,?,?,'running',?,'assistant','interactive','default',1,1)`,
            params: [first.rolloutId, chat.id, said.forkId, kind, said.slotId]
          },
          {
            sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES(?,?,'[]')",
            params: [first.rolloutId, JSON.stringify({ agent: { contract: "final_text" } })]
          },
          { sql: "UPDATE versions SET rollout_id=? WHERE id=?", params: [first.rolloutId, first.versionId] }
        )
        const at = { userId, slotId: said.slotId, forkId: said.forkId }
        const rowVersion = Effect.map(reader.GetSlot(at), ({ entry }) => entry.rowVersion)
        /** The run ends with these messages. */
        const end = (run: Run, status: "completed" | "stopped", transcript: ReadonlyArray<AgentMessage>) =>
          sql(
            { sql: "UPDATE rollouts SET status=? WHERE id=?", params: [status, run.rolloutId] },
            {
              sql: "UPDATE rollout_payloads SET transcript_json=? WHERE rollout_id=?",
              params: [JSON.stringify(transcript), run.rolloutId]
            },
            {
              sql: "UPDATE version_records SET status=? WHERE id=?",
              params: [status === "completed" ? "complete" : "stopped", run.versionId]
            }
          )
        const resume = (run: Run, keptCalls: ReadonlyArray<string>, rolloutId: string) =>
          Effect.gen(function* () {
            const added = yield* writer.StartResumedVersion({
              userId,
              versionId: run.versionId as VersionId,
              forkId: said.forkId,
              expectedRowVersion: yield* rowVersion,
              rolloutId,
              version: version("resumed", run.versionId),
              transcript: JSON.stringify(keptCalls.flatMap((id) => [call(id), answer(id)])),
              steps: 1,
              keptCalls,
              branch: null
            })
            return { rolloutId, versionId: added.version.id }
          })
        /** An edited copy of a finished reply: its scripts come along, their receipts don't. */
        const edit = (run: Run) =>
          Effect.gen(function* () {
            const added = yield* writer.AddSelectedVersion({
              ...at,
              version: version("edited", run.versionId),
              expectedRowVersion: yield* rowVersion
            })
            const [rows] = yield* sql({
              sql: "SELECT rollout_id AS id FROM version_records WHERE id=?",
              params: [added.version.id]
            })
            return { rolloutId: rows![0]!["id"] as string, versionId: added.version.id }
          })
        return { api, reader, writer, userId, chatId: chat.id, at, first, sql, version, rowVersion, end, resume, edit }
      })
    return { ...(yield* reply(chat.activeLeafSlotId as SlotId | null)), reply }
  })
type Setup = Omit<Effect.Success<ReturnType<typeof setup>>, "reply">
interface Run {
  readonly rolloutId: string
  readonly versionId: string
}

/** One live actor of a run, as a session has it: a new one knows nothing but what is stored. */
const actor = (
  t: Setup,
  run: Run,
  options: {
    readonly initial?: Table
    readonly applied?: ReadonlyArray<string>
    readonly stage?: string
    readonly writer?: Partial<Writer["Service"]>
    readonly reader?: Partial<Reader["Service"]>
    readonly tools?: ReadonlyArray<AnyTool>
    /** Its reader leaves the stage out, as a session must not. */
    readonly unscoped?: boolean
  } = {}
) => {
  const { initial = [], stage, tools = TOOLS } = options
  const scope = stage ?? null
  const scoped = (id: string) => (stage === undefined ? id : `${stage}:${id}`)
  /** What was read: a whole journal, one script of it, or a receipt. */
  const reads: Array<string> = []
  const reader = {
    ...t.reader,
    RolloutScripts: (ask: Parameters<Reader["Service"]["RolloutScripts"]>[0]) =>
      Effect.suspend(() => (reads.push(ask.scriptIds ? "script" : "journal"), t.reader.RolloutScripts(ask))),
    RecoverFunctionChange: (ask: Parameters<Reader["Service"]["RecoverFunctionChange"]>[0]) =>
      Effect.suspend(
        () => (
          reads.push("receipt"),
          t.reader.RecoverFunctionChange({
            ...ask,
            toolCallId: options.unscoped ? ask.toolCallId : scoped(ask.toolCallId)
          })
        )
      ),
    RolloutToolReceipt: (ask: Parameters<Reader["Service"]["RolloutToolReceipt"]>[0]) =>
      t.reader.RolloutToolReceipt({ ...ask, toolCallId: scoped(ask.toolCallId) }),
    ...options.reader
  } as Reader["Service"]
  const writer = {
    ...t.writer,
    ApplyFunctionEffect: (ask: Parameters<Writer["Service"]["ApplyFunctionEffect"]>[0]) =>
      t.writer.ApplyFunctionEffect({ ...ask, toolCallId: scoped(ask.toolCallId) })
  } as Writer["Service"]
  const cache = new Map<string, unknown>()
  const context = {
    ...t.at,
    ...run,
    chatId: t.chatId,
    leafSlotId: null,
    viewers: null,
    reader,
    writer,
    cache,
    toolCallId: "unused"
  } as unknown as ToolContext
  const { userId } = t
  const journal = scriptJournal({ reader, writer, userId, rolloutId: run.rolloutId, scope })
  const functions = runFunctions({ initial, applied: options.applied, scope, journal, context })
  const offered = tools.map(frozenTool)
  /** One `run_js` call, and the table its script got; none where it wasn't prepared. */
  const script = (outer: string, code: string) =>
    Effect.gen(function* () {
      let table: Table | undefined
      let prepared: { readonly scriptId: string; readonly restarted: boolean } | undefined
      const claimed = new Set([outer])
      const runTool = javaScriptTool({
        config: { memoryMb: 128, totalMemoryMb: 4096, activeSeconds: 30 },
        catalog: javaScriptCatalog({ tools: offered }),
        reader: t.reader,
        writer: { ...t.writer, ...options.writer } as Writer["Service"],
        scope,
        resolve: (name) => tools.find((each) => each.id === name),
        prepare: (asked) =>
          functions.prepare(asked).pipe(
            Effect.map((given) => ((table = given), (prepared = asked), {})),
            Effect.orDie
          ),
        onCall: functions.onCall,
        onEnd: functions.onEnd
      }) as unknown as AnyTool
      const executor = makeToolExecutor({
        userId,
        rolloutId: run.rolloutId,
        reader: t.reader,
        writer: t.writer,
        tools: [runTool, ...tools],
        offered: [frozenTool(runTool), ...offered],
        admits: () => true,
        quotesAll: true,
        allowsOutside: true,
        scoped,
        context: (toolCallId, parentCallId) =>
          ({
            ...context,
            toolCallId,
            ...(parentCallId ? { parentCallId } : {}),
            offer: { kind: "workshop", tools: offered, loaded: new Set(), cardSkills: [] }
          }) as unknown as ToolContext,
        cache,
        onWaiting: () => {},
        claim: (id) => !claimed.has(id) && !!claimed.add(id),
        over: () => undefined,
        irreversible: () => {}
      })
      const own = yield* executor.attempt({
        tool: runTool,
        id: outer,
        args: { code },
        dangling: false,
        state: callState()
      })
      const { result } = yield* executor.settle({ tool: runTool, id: outer, own })
      return {
        table: table!,
        prepared: prepared!,
        isError: result.isError === true,
        text: toolDataParts(result.text).text
      }
    })
  /** The table the next script gets. */
  const next = (outer: string) => Effect.map(script(outer, "return 1"), ({ table }) => table)
  return { script, next, functions, journal, reads, branch: agentFunctions(context) }
}
/** Everything written so far that a second save could add to. */
const written = (t: Setup) =>
  Effect.map(
    t.sql({
      sql: `SELECT (SELECT count(*) FROM js_function_revisions) AS revisions, (SELECT count(*) FROM state_events) AS events,
        (SELECT count(*) FROM rollout_receipts) AS receipts`
    }),
    ([rows]) => rows![0]!
  )

const test = (
  name: string,
  body: (
    t: Effect.Success<ReturnType<typeof setup>>
  ) => Effect.Effect<void, unknown, Reader | Writer | HttpServer.HttpServer | Scope.Scope>,
  kind?: "generation"
) =>
  it.live(name, () => {
    const config = testConfig()
    return Effect.flatMap(setup(config.dataDir, kind), body).pipe(
      // The check itself is in functionBodyCheck.test.ts.
      Effect.provideService(FunctionBodyCheck, () => Effect.void),
      Effect.scoped,
      Effect.provide(serverLayer(config))
    )
  })

describe("the next script of a run", () => {
  test("has what the run itself saved and removed, also in scripts that failed, and nobody else's changes", (t) =>
    Effect.gen(function* () {
      const change = (one: Parameters<typeof t.writer.ChangeBranchFunction>[0]["change"]) =>
        t.writer.ChangeBranchFunction({ userId: t.userId, chatId: t.chatId, forkId: t.at.forkId, change: one })
      const definition = { description: "", parameters: { type: "object" }, body: "return 'user'" }
      const shared = yield* t.writer.ChangeLibraryFunction({
        userId: t.userId,
        change: { _tag: "Create", definition: { ...definition, name: "shared" } }
      })
      yield* change({
        _tag: "Attach",
        alias: "pinned",
        functionId: shared!.functionId,
        revisionId: shared!.revisionId,
        agent: null,
        expectedRevision: null
      })
      const initial = yield* actor(t, t.first).branch.table()
      assert.deepStrictEqual(names(initial), ["pinned"])

      const a = actor(t, t.first, { initial })
      const one = yield* a.script("1", save("keep", "return 1") + save("gone", "return 1"))
      assert.isFalse(one.isError, one.text)
      assert.strictEqual(one.table, initial, "it keeps the table it started with")
      // The user's, while the run goes on.
      yield* change({ _tag: "Save", definition: { ...definition, name: "theirs" }, expectedRevision: null })

      const two = yield* a.script(
        "2",
        `const code = (e) => e.message
         const seen = [await (async () => { ${save("keep", "return 'stale'")} })().catch(code),
           await (async () => { ${save("pinned", "return 'mine'")} })().catch(code)]
         const { data } = await tools.read_function({ name: "keep" })
         for (const n of [2, 3]) await tools.save_function({ name: "keep", description: "d", parameters: { type: "object" },
           body: "return " + n, expectedRevision: (await tools.read_function({ name: "keep" })).data.revision })
         return seen`
      )
      assert.isFalse(two.isError, two.text)
      assert.deepStrictEqual(names(two.table), ["gone", "keep", "pinned"])
      const three = yield* a.script("3", remove("gone", revision(two.table, "gone")) + "throw new Error('no')")
      assert.isTrue(three.isError)
      assert.deepStrictEqual(names(three.table), ["gone", "keep", "pinned"])
      assert.notStrictEqual(revision(three.table, "keep"), revision(two.table, "keep"))

      const before = yield* written(t)
      const last = yield* a.next("4")
      assert.deepStrictEqual(names(last), ["keep", "pinned"])
      assert.strictEqual(last.find((f) => f.name === "pinned")!.source, "attached")
      // As the branch has it, but for what the user added.
      const now = yield* a.branch.table()
      assert.deepStrictEqual(names(now), ["keep", "pinned", "theirs"])
      assert.deepStrictEqual(
        last,
        now.filter((f) => f.name !== "theirs")
      )
      // Read from the start once, and never again: a refused save leaves no doubt.
      assert.deepStrictEqual(a.reads, ["journal"])

      // A process that knows nothing comes to the same, by reading alone.
      const again = actor(t, t.first, { initial })
      assert.deepStrictEqual(yield* again.next("5"), last)
      assert.strictEqual(again.reads.filter((read) => read === "journal").length, 1)
      assert.deepStrictEqual(yield* again.next("6"), last)
      assert.strictEqual(again.reads.filter((read) => read === "journal").length, 1)
      const { revisions, events } = yield* written(t)
      assert.deepStrictEqual([revisions, events], [before["revisions"], before["events"]])
    }))

  test("has a save whose answer or record was lost, read back from that script alone", (t) =>
    Effect.gen(function* () {
      const saver = TOOLS.find((tool) => tool.id === "save_function")!
      let lose = false
      const lossy = {
        ...saver,
        execute: (ctx: ToolContext, args: never) =>
          Effect.map(saver.execute(ctx, args), (output) =>
            lose ? { text: "The functions could not be read or saved. Try again.", isError: true } : output
          )
      } as AnyTool
      let failing = 0
      const a = actor(t, t.first, {
        tools: [lossy, ...TOOLS.filter((tool) => tool !== saver)],
        writer: {
          SettleScriptCall: (ask: Parameters<typeof t.writer.SettleScriptCall>[0]) =>
            Effect.suspend(() => (failing-- > 0 ? Effect.die("synthetic fault") : t.writer.SettleScriptCall(ask)))
        } as unknown as Partial<Writer["Service"]>
      })
      yield* a.script("1", save("first", "return 1"))
      lose = true
      const lost = yield* a.script("2", save("second", "return 1"))
      assert.isTrue(lost.isError)
      lose = false
      a.reads.length = 0
      failing = 9
      const unrecorded = yield* a.script("3", save("third", "return 1"))
      assert.isTrue(unrecorded.isError)
      failing = 0
      assert.deepStrictEqual(names(unrecorded.table), ["first", "second"])
      assert.deepStrictEqual(a.reads, ["script", "receipt"])
      const table = yield* a.next("4")
      assert.deepStrictEqual(names(table), ["first", "second", "third"])
      assert.deepStrictEqual(a.reads, ["script", "receipt", "script", "receipt"])
      assert.deepStrictEqual(table, yield* a.branch.table())
    }))

  test("of one stage never has another's, though both use the same call ids and names", (t) =>
    Effect.gen(function* () {
      const [scout, keeper] = [actor(t, t.first, { stage: "scout" }), actor(t, t.first, { stage: "keeper" })]
      yield* scout.script("1", save("mine", "return 'scout'") + save("shared", "return 1"))
      const { table } = yield* keeper.script("1", save("own", "return 'keeper'"))
      assert.isEmpty(table)
      // The branch is shared: the keeper replaces what the scout saved, which the scout doesn't get.
      const shared = revision(yield* keeper.branch.table(), "shared")
      yield* keeper.script("2", save("shared", "return 2", shared))
      const [seen, theirs] = [yield* scout.next("2"), yield* keeper.next("3")]
      assert.deepStrictEqual(names(seen), ["mine", "shared"])
      assert.strictEqual(revision(seen, "shared"), shared)
      assert.deepStrictEqual(names(theirs), ["own", "shared"])
      assert.notStrictEqual(revision(theirs, "shared"), shared)
      for (const [stage, table] of [
        ["scout", seen],
        ["keeper", theirs]
      ] as const)
        assert.deepStrictEqual(yield* actor(t, t.first, { stage }).next("9"), table)
      // No stage of that name: nothing of theirs.
      assert.isEmpty(yield* actor(t, t.first).next("9"))
    }))
})

describe("a run carried on", () => {
  test("by Resume has what its kept scripts did, and nothing of the cut ones or of the run it left", (t) =>
    Effect.gen(function* () {
      const a = actor(t, t.first)
      yield* a.script("1", save("kept", "return 1") + save("other", "return 1"))
      const one = yield* a.next("2")
      yield* a.script("3", save("kept", "return 2", revision(one, "kept")) + save("cut", "return 1"))
      yield* t.end(
        t.first,
        "stopped",
        ["1", "2", "3"].flatMap((id) => [call(id), answer(id)])
      )

      const resumed = yield* t.resume(t.first, ["1", "2"], "resumed-run")
      const b = actor(t, resumed)
      const seen = yield* b.script("3", remove("other", revision(one, "other")) + save("added", "return 1"))
      assert.isFalse(seen.isError, seen.text)
      assert.deepStrictEqual(seen.table, one)
      const after = yield* b.next("4")
      assert.deepStrictEqual(names(after), ["added", "kept"])
      assert.strictEqual(revision(after, "kept"), revision(one, "kept"))
      assert.deepStrictEqual(after, yield* b.branch.table())

      // Resumed once more, the copies of copies say the same.
      yield* t.end(
        resumed,
        "stopped",
        ["1", "2", "3", "4"].flatMap((id) => [call(id), answer(id)])
      )
      const twice = yield* t.resume(resumed, ["1", "2", "3", "4"], "resumed-again")
      assert.deepStrictEqual(yield* actor(t, twice).next("5"), after)
    }))

  test("gives a script started once more the table it had, wherever it stands", (t) =>
    Effect.gen(function* () {
      const a = actor(t, t.first)
      yield* a.script("1", save("before", "return 1"))
      // Its process is lost before it makes a call.
      const code = save("late", "return 1")
      assert.strictEqual((yield* a.journal.start("2", code)).state, "started")
      yield* t.end(t.first, "stopped", [call("1"), answer("1"), call("2")])
      const resumed = yield* t.resume(t.first, ["1", "2"], "resumed-run")
      const b = actor(t, resumed)
      const restarted = yield* b.script("2", code)
      assert.isFalse(restarted.isError, restarted.text)
      assert.isTrue(restarted.prepared.restarted)
      assert.deepStrictEqual(names(restarted.table), ["before"])
      // Asked again for the same script, also after it saved something.
      assert.strictEqual(yield* b.functions.prepare(restarted.prepared), restarted.table)
      const { prepared, table } = yield* b.script("3", save("last", "return 1"))
      assert.deepStrictEqual(names(table), ["before", "late"])

      // With scripts after it in the journal, it still gets only what came before it.
      const c = actor(t, resumed)
      assert.deepStrictEqual(yield* c.functions.prepare(restarted.prepared), restarted.table)
      assert.deepStrictEqual(yield* c.functions.prepare(prepared), table)
      assert.deepStrictEqual(names(yield* c.next("4")), ["before", "last", "late"])
    }))

  test("from an edited copy reads the receipts of the run it was copied from", (t) =>
    Effect.gen(function* () {
      const a = actor(t, t.first)
      yield* a.script("1", save("one", "return 1"))
      const table = yield* a.next("2")
      yield* t.end(
        t.first,
        "completed",
        ["1", "2"].flatMap((id) => [call(id), answer(id)])
      )
      const edited = yield* t.edit(t.first)
      assert.notStrictEqual(edited.rolloutId, t.first.rolloutId)
      yield* t.end(
        edited,
        "stopped",
        ["1", "2"].flatMap((id) => [call(id), answer(id)])
      )
      const resumed = yield* t.resume(edited, ["1", "2"], "resumed-run")
      const b = actor(t, resumed)
      const seen = yield* b.script("3", save("one", "return 2", revision(table, "one")))
      assert.isFalse(seen.isError, seen.text)
      assert.deepStrictEqual(seen.table, table)
      assert.notStrictEqual(revision(yield* b.next("4"), "one"), revision(table, "one"))
      // Another user's never.
      const [made] = (yield* a.journal.scripts())[0]!.calls
      const theirs = t.reader.RecoverFunctionChange({
        userId: "someone-else" as UserId,
        rolloutId: resumed.rolloutId,
        toolCallId: made!.receiptId
      })
      assert.isTrue(Exit.isFailure(yield* Effect.exit(theirs)))
    }))

  test(
    "by a partial swipe has the kept stage's functions in that stage, and starts the written one anew",
    (t) =>
      Effect.gen(function* () {
        const scout = actor(t, t.first, { stage: "scout" })
        yield* scout.script("1", save("scouted", "return 1"))
        const kept = yield* scout.next("2")
        yield* actor(t, t.first, { stage: "reply" }).script("1", save("dropped", "return 1"))
        const part = (stageId: string, kind: "stage" | "reply", ids: ReadonlyArray<string>) => [
          stageBoundaryMessage({ stageId, stageName: stageId, kind }),
          ...ids.flatMap((id) => [call(id), answer(id)])
        ]
        const upstream = part("scout", "stage", ["1", "2"])
        yield* t.end(t.first, "completed", [...upstream, ...part("reply", "reply", ["1"])])
        const added = yield* t.writer.PrepareSplitSwipe({
          userId: t.userId,
          sourceVersionId: t.first.versionId as VersionId,
          forkId: t.at.forkId,
          expectedRowVersion: yield* t.rowVersion,
          rolloutId: "swipe",
          completed: false,
          version: t.version("resumed", t.first.versionId),
          prepTranscript: JSON.stringify(upstream),
          prepSteps: 1,
          keptSentContext: "{}",
          dropCallIds: ["reply:1"],
          dropStageIds: [""]
        })
        const swipe = { rolloutId: "swipe", versionId: added.version.id }
        // What the reply stage froze for this swipe: the scout's function is there already.
        const reply = actor(t, swipe, { stage: "reply", initial: kept })
        const seen = yield* reply.script("1", save("written", "return 1"))
        assert.isFalse(seen.isError, seen.text)
        assert.deepStrictEqual(seen.table, kept)
        assert.deepStrictEqual(names(yield* reply.next("2")), ["scouted", "written"])
        // The scout, carried on in it: its own, from the receipts of the version it was copied from.
        assert.deepStrictEqual(yield* actor(t, swipe, { stage: "scout" }).next("3"), kept)
      }),
    "generation"
  )
})

describe("a revision erased since", () => {
  /** A reply saved both; in the next one the same saves change nothing, and one is then replaced. */
  const erased = (t: Effect.Success<ReturnType<typeof setup>>) =>
    Effect.gen(function* () {
      const a = actor(t, t.first)
      yield* a.script("1", save("lost", "return 1") + save("replaced", "return 1"))
      const initial = yield* a.branch.table()
      yield* t.end(t.first, "completed", [call("1"), answer("1")])
      const later = yield* t.reply(t.at.slotId)
      const b = actor(later, later.first, { initial })
      const same = yield* b.script(
        "1",
        ["lost", "replaced"].map((name) => save(name, "return 1", revision(initial, name))).join("")
      )
      assert.isFalse(same.isError, same.text)
      yield* b.script("2", save("replaced", "return 2", revision(initial, "replaced")))
      const [first] = yield* b.journal.scripts()
      const gone = yield* t.writer.DeleteMessage({ userId: t.userId, slotId: t.at.slotId, forkId: t.at.forkId })
      const purge = t.writer.PurgeBinItem({ userId: t.userId, itemId: gone.id })
      return { later, initial, receipts: first!.calls.map((one) => one.receiptId), purge }
    })
  const revisions = (t: Setup) =>
    Effect.map(t.sql({ sql: "SELECT id FROM js_function_revisions" }), ([rows]) => rows!.map((row) => row["id"]))

  test("takes its name out of the table, unless the run replaced it, and Resume goes on", (t) =>
    Effect.gen(function* () {
      const { later, initial, receipts, purge } = yield* erased(t)
      yield* purge
      assert.lengthOf(yield* revisions(t), 1, "both first revisions are gone")
      yield* later.end(
        later.first,
        "stopped",
        ["1", "2"].flatMap((id) => [call(id), answer(id)])
      )
      const resumed = yield* later.resume(later.first, ["1", "2"], "resumed-run")
      const c = actor(later, resumed, { initial })
      const { table, ...ran } = yield* c.script("3", save("lost", "return 3"))
      assert.isFalse(ran.isError, ran.text)
      assert.deepStrictEqual(names(table), ["replaced"])
      assert.notStrictEqual(revision(table, "replaced"), revision(initial, "replaced"))
      assert.deepStrictEqual(yield* c.next("4"), yield* c.branch.table())
      // A repeated write is still refused, as before.
      const again = t.writer.ApplyFunctionEffect({
        userId: t.userId,
        rolloutId: resumed.rolloutId,
        toolCallId: receipts[0]!,
        change: { _tag: "Remove", name: "lost", expectedRevision: null }
      } as never)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(again)))
    }))

  test("is told from one the chat never had, another chat's and a receipt under another name", (t) =>
    Effect.gen(function* () {
      const { later, initial, receipts, purge } = yield* erased(t)
      const shared = yield* t.writer.ChangeLibraryFunction({
        userId: t.userId,
        change: {
          _tag: "Create",
          definition: { name: "lost", description: "", parameters: { type: "object" }, body: "return 0" }
        }
      })
      yield* purge
      const lost = revision(initial, "lost")
      const says = (name: string, id: string) =>
        Effect.gen(function* () {
          const text = JSON.stringify({ action: "unchanged", name, revision: id, previousRevision: id, callable: true })
          yield* t.sql({
            sql: "UPDATE rollout_receipts SET result_json=? WHERE rollout_id=? AND tool_call_id=?",
            params: [JSON.stringify(text), later.first.rolloutId, receipts[0]!]
          })
          return yield* Effect.result(actor(later, later.first, { initial }).functions.left())
        })
      for (const [name, id] of [
        ["lost", "00000000-0000-7000-8000-000000000000"],
        ["lost", shared!.revisionId],
        ["other", lost]
      ] as const)
        assert.isTrue(Result.isFailure(yield* says(name, id)), `${name} at ${id}`)
      const right = yield* says("lost", lost)
      assert.deepStrictEqual(Result.isSuccess(right) ? names(right.success) : right.failure, ["replaced"])
    }))
})

describe("a follow-up to a subagent", () => {
  /** A stopped child whose one script was cut off after it saved `shared`, and the user's newer `shared`. */
  const stopped = (t: Setup) =>
    Effect.gen(function* () {
      const { connection, model } = yield* secondConnection(t.api, "http://127.0.0.1:9")
      const child: Run = { rolloutId: "child", versionId: t.first.versionId }
      const began = yield* t.writer.StartSubagent({
        userId: t.userId,
        parentRolloutId: t.first.rolloutId,
        callId: "spawn",
        rolloutId: child.rolloutId,
        type: "general",
        connectionId: connection.id,
        modelId: model.id,
        snapshot: JSON.stringify({ agent: {}, subagent: { type: "general", versionId: child.versionId } })
      })
      assert.property(began, "handle")
      const a = actor(t, child)
      yield* a.script("1", save("own", "return 1"))
      // Its process is lost right after the save: no result, and another call never started.
      const { scriptId } = yield* a.journal.start("2", "synthetic")
      const args = { name: "shared", description: "", parameters: { type: "object" }, body: "return 'child'" }
      const made = yield* a.journal.issue(scriptId!, { tool: "save_function", recovery: "receipted", args })
      yield* a.journal.dispatch(scriptId!, made.callId)
      const { changed } = yield* t.writer.ApplyFunctionEffect({
        userId: t.userId,
        rolloutId: child.rolloutId,
        toolCallId: made.callId,
        change: { _tag: "Save", definition: args, expectedRevision: null }
      })
      // And one that made no call yet, which may start once more.
      yield* a.journal.start("3", save("late", "return 1"))
      yield* t.sql({ sql: "UPDATE rollouts SET status='stopped' WHERE id=?", params: [child.rolloutId] })
      const newer = yield* t.writer.ChangeBranchFunction({
        userId: t.userId,
        chatId: t.chatId,
        forkId: t.at.forkId,
        ...{ slotId: t.at.slotId, versionId: t.first.versionId as VersionId },
        change: {
          _tag: "Save",
          definition: { ...args, body: "return 'user'" },
          expectedRevision: changed.revisionId
        }
      })
      const follow = (rolloutId: string, functions: Table) =>
        Effect.gen(function* () {
          const continued = yield* t.writer.ContinueSubagent({
            userId: t.userId,
            parentRolloutId: t.first.rolloutId,
            callId: `call-${rolloutId}`,
            sourceRolloutId: child.rolloutId,
            rolloutId,
            transcript: JSON.stringify([call("1"), answer("1"), call("2"), call("3")]),
            steps: 2,
            keptCalls: ["2", "3"],
            background: false,
            caps: { requests: 9, tokens: 9_000, cost: 1, minutes: 1 },
            javaScript: JSON.stringify({ mode: "mixed", functions }),
            versionId: t.first.versionId
          })
          return { run: { rolloutId, versionId: child.versionId }, continued }
        })
      return { child, made, changed, newer, follow }
    })
  /** The plan as its snapshot keeps it. */
  const saved = (t: Setup, rolloutId: string, callId: string) =>
    Effect.gen(function* () {
      const prior = yield* t.reader.FindSubagent({ userId: t.userId, rolloutId: t.first.rolloutId, toolCallId: callId })
      assert.strictEqual(prior!.rolloutId, rolloutId)
      const { agent } = JSON.parse(prior!.snapshot!) as {
        agent: { javaScript: { functions: Table; appliedScripts?: ReadonlyArray<string> } }
      }
      return agent.javaScript
    })

  test("never takes a fresh table back to what an inherited script saved, on Resume either", (t) =>
    Effect.gen(function* () {
      const { child, made, changed, newer, follow } = yield* stopped(t)
      const fresh = yield* actor(t, child).branch.table()
      assert.strictEqual(revision(fresh, "shared"), newer.revisionId)
      const { run, continued } = yield* follow("follow-up", fresh)
      assert.deepStrictEqual("appliedScripts" in continued && continued.appliedScripts, [made.callId])
      const plan = yield* saved(t, run.rolloutId, "call-follow-up")
      assert.deepStrictEqual(plan.appliedScripts, [made.callId])
      const live = () => actor(t, run, { initial: plan.functions, applied: plan.appliedScripts! })
      // Without the boundary the older one would be back.
      const before = yield* actor(t, run, { initial: plan.functions }).functions.left()
      assert.strictEqual(revision(before, "shared"), changed.revisionId)

      // The inherited script that never made a call starts here: what it does is this run's own.
      const b = live()
      const late = yield* b.script("3", save("late", "return 1"))
      assert.isFalse(late.isError, late.text)
      assert.isTrue(late.prepared.restarted)
      assert.deepStrictEqual(late.table, fresh)
      const seen = yield* b.script("4", save("shared", "return 'again'", newer.revisionId))
      assert.isFalse(seen.isError, seen.text)
      assert.strictEqual(revision(seen.table, "shared"), newer.revisionId)
      const left = yield* b.next("5")
      assert.deepStrictEqual(left, yield* b.branch.table())
      assert.deepStrictEqual(names(left), ["late", "own", "shared"])
      assert.deepStrictEqual(yield* live().next("6"), left)

      // The reply stops with it and goes on: a copy of the copy, with the plan it has.
      const ids = ["2", "3", "4", "5", "6"]
      const transcript = ids.flatMap((id) => [call(id), answer(id)])
      yield* t.sql({ sql: "UPDATE rollouts SET status='stopped' WHERE id=?", params: [run.rolloutId] })
      yield* t.end(t.first, "stopped", [call("call-follow-up")])
      const parent = yield* t.resume(t.first, [], "resumed-parent")
      const resumed = yield* t.writer.ResumeSubagent({
        userId: t.userId,
        parentRolloutId: parent.rolloutId,
        callId: "call-follow-up",
        sourceRolloutId: run.rolloutId,
        rolloutId: "resumed-follow-up",
        transcript: JSON.stringify(transcript),
        steps: 5,
        keptCalls: ids,
        branch: null,
        versionId: parent.versionId
      })
      assert.property(resumed, "handle")
      const kept = yield* saved({ ...t, first: parent }, "resumed-follow-up", "call-follow-up")
      assert.deepStrictEqual(kept, plan)
      const c = actor(
        t,
        { rolloutId: "resumed-follow-up", versionId: parent.versionId },
        { initial: kept.functions, applied: kept.appliedScripts! }
      )
      const count = yield* written(t)
      assert.deepStrictEqual(yield* c.next("7"), left)
      const { revisions, events } = yield* written(t)
      assert.deepStrictEqual([revisions, events], [count["revisions"], count["events"]])
    }))

  test("that keeps its plan, a fork's, goes on from all its source left and applies none of it twice", (t) =>
    Effect.gen(function* () {
      const { child, made, changed, newer, follow } = yield* stopped(t)
      // What `continueChild` freezes: the finished script's save doesn't come along otherwise.
      const table = yield* actor(t, child).functions.left()
      assert.deepStrictEqual(names(table), ["own", "shared"])
      assert.strictEqual(revision(table, "shared"), changed.revisionId)
      const { run } = yield* follow("fork-follow-up", table)
      const plan = yield* saved(t, run.rolloutId, "call-fork-follow-up")
      assert.deepStrictEqual(plan, { mode: "mixed", functions: table, appliedScripts: [made.callId] } as never)
      const b = actor(t, run, { initial: plan.functions, applied: plan.appliedScripts! })
      yield* b.script("4", save("shared", "return 'fork'", newer.revisionId))
      const left = yield* b.next("5")
      assert.deepStrictEqual(names(left), ["own", "shared"])
      assert.strictEqual(revision(left, "shared"), revision(yield* b.branch.table(), "shared"))
      assert.deepStrictEqual(b.reads, ["journal"], "the inherited script's receipt isn't read")
    }))
})

describe("what can't be read", () => {
  test("keeps the script from running, and is read again for the next", (t) =>
    Effect.gen(function* () {
      const a = actor(t, t.first)
      yield* a.script("1", save("one", "return 1"))
      let down = true
      const { reader } = t
      const b = actor(t, t.first, {
        reader: {
          RolloutScripts: (ask: never) =>
            Effect.suspend(() => (down ? Effect.die("synthetic fault") : reader.RolloutScripts(ask)))
        } as unknown as Partial<Reader["Service"]>
      })
      const refused = yield* b.script("2", save("two", "return 1"))
      assert.isTrue(refused.isError)
      assert.strictEqual(refused.text, "The app couldn't prepare the script, so it wasn't run.")
      assert.isUndefined(refused.table)
      down = false
      assert.deepStrictEqual(names(yield* b.next("3")), ["one"])
    }))

  test("is also a receipt that is gone or asked for outside its stage, never a table without it", (t) =>
    Effect.gen(function* () {
      yield* actor(t, t.first, { stage: "scout" }).script("1", save("one", "return 1"))
      const [made] = (yield* actor(t, t.first).journal.scripts())[0]!.calls
      const prepare = (options: Parameters<typeof actor>[2]) =>
        Effect.gen(function* () {
          const one = actor(t, t.first, { stage: "scout", ...options })
          const started = yield* one.journal.start(`p${Math.random()}`, "return 1")
          const scriptId = started.scriptId!
          return yield* Effect.flip(one.functions.prepare({ scriptId, restarted: false }))
        })
      assert.strictEqual((yield* prepare({ unscoped: true }))._tag, "RunFunctionsUnreadable")
      yield* t.sql({ sql: "DELETE FROM rollout_receipts WHERE tool_call_id=?", params: [made!.receiptId] })
      const error = yield* prepare({})
      assert.include(error.message, made!.callId)
      // Nor for a script the journal doesn't have.
      const missing = actor(t, t.first).functions.prepare({ scriptId: "none", restarted: false })
      assert.strictEqual((yield* Effect.flip(missing))._tag, "RunFunctionsUnreadable")
    }))

  test("isn't expected of another tool under the name, or of a call that never ran or changed nothing", (t) =>
    Effect.gen(function* () {
      const { journal } = actor(t, t.first)
      const started = yield* journal.start("1", "return 1")
      const scriptId = started.scriptId!
      const issue = (recovery: "receipted" | "external", n: number) =>
        journal.issue(scriptId, { tool: "save_function", recovery, args: { n } })
      const plugins = yield* issue("external", 1)
      yield* journal.dispatch(scriptId, plugins.callId)
      yield* journal.settle(scriptId, plugins.callId, { status: "completed", output: { text: "saved" } })
      const refused = yield* issue("receipted", 2)
      yield* journal.settle(scriptId, refused.callId, { status: "refused" })
      const cut = yield* issue("receipted", 3)
      yield* journal.dispatch(scriptId, cut.callId)
      yield* journal.interrupt(scriptId)
      const b = actor(t, t.first)
      assert.isEmpty(yield* b.next("2"))
      assert.deepStrictEqual(b.reads, ["journal", "receipt"])
    }))
})
