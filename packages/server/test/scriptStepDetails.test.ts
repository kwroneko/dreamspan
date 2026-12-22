// What an opened script shows beside its calls (spec/JAVASCRIPT.md §§7–9): console output, the exact
// functions it ran and what its agent keeps in `scratch` now, read only through the version the
// script belongs to. Real journal, functions and scratch stores; synthetic code and values.
import type { UserId } from "@dreamspan/shared/domain.ts"
import { NewVersion, type SlotId, type VersionId } from "@dreamspan/shared/chat.ts"
import type { FunctionDefinition, FunctionId, FunctionRevisionId } from "@dreamspan/shared/functions.ts"
import type { ScratchReport } from "@dreamspan/shared/scriptDetails.ts"
import { assert, describe } from "@effect/vitest"
import { Effect } from "effect"
import { capabilityDefaults, workshopCapabilities } from "../src/agent/capabilities.ts"
import { runJavaScript } from "../src/agent/javascript/runtime.ts"
import { ScratchActors } from "../src/agent/javascript/scratchActors.ts"
import { testConfig } from "./support/config.ts"
import { began, CODE, dispatched, type Setup, setup, tag, test } from "./support/scriptedReply.ts"

const { javaScript } = testConfig({ dataDir: "unused" })
const OK = { status: "completed", result: { text: "ok", isError: false } } as const
const pending: ScratchReport = {
  outcome: "pending",
  read: [{ key: "secret-key", bytes: 9 }],
  missing: ["old"],
  changes: [{ key: "rows", action: "added", bytes: 20 }]
}
const definition = (body: string): FunctionDefinition => ({
  name: "check",
  description: "Weighs one target.",
  parameters: { type: "object", properties: {} },
  body
})
const ref = (functionId: string, revisionId: string) => ({ name: "check", functionId, revisionId })

/** A live run's scratch, as its host acquires it, and a script that keeps `value` there. */
const liveScratch = (t: Setup, rolloutId: string, scope: string | null) =>
  Effect.gen(function* () {
    const actor = yield* (yield* ScratchActors).acquire({
      permit: {
        registries: { workshopCapabilities, capabilityDefaults },
        userId: t.userId,
        chatId: t.chat.id,
        rolloutId
      },
      scope,
      tools: [{ capability: "commands" }]
    })
    const keep = (value: string) =>
      Effect.gen(function* () {
        const { scratch } = yield* actor.script(({ store, signal }) =>
          Effect.promise(() =>
            runJavaScript({
              config: javaScript,
              code: `scratch.set("rows", ${JSON.stringify(value)})`,
              names: [],
              call: async () => ({}),
              signal,
              scratch: store
            })
          )
        )
        assert.strictEqual((yield* actor.publish(scratch!)).outcome, "committed")
      })
    return { ...actor, keep }
  })

describe("a script's details in Steps", () => {
  test("the list changes with each thing recorded beside the calls, and holds none of it", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      const scriptId = yield* began(t)
      const seen: Array<string> = []
      const changed = (what: string) =>
        Effect.gen(function* () {
          const listed = yield* t.api.ListStepScripts({ versionId })
          const { noted } = listed[0]!
          assert.notInclude(seen, noted, what)
          seen.push(noted)
          assert.notMatch(JSON.stringify(listed), /secret/, what)
          // Opened, it is described the same, so a page can tell which read is newer.
          const opened = yield* t.api.GetStepScript({ versionId, scriptId })
          assert.strictEqual(opened.noted, noted, what)
          return opened
        })
      yield* changed("nothing yet")
      const { frame } = yield* t.journal.functionStart(scriptId, ref("f", "r"), null)
      const inner = (yield* t.journal.functionStart(scriptId, { ...ref("f", "r"), name: "roll" }, frame)).frame
      const call = yield* t.journal.issue(scriptId, { tool: "roll_dice", recovery: "read", args: {}, frame: inner })
      const opened = yield* changed("functions started")
      assert.deepStrictEqual(
        opened.details!.functions.map((use) => [use.name, use.parent, use.status, use.callIds]),
        [
          ["check", null, "running", []],
          ["roll", frame, "running", [call.callId]]
        ]
      )
      yield* t.journal.settle(scriptId, call.callId, { status: "cancelled" })
      const error = { code: "script_error", message: "secret reason" }
      yield* t.journal.functionEnd(scriptId, inner, { status: "failed", error })
      yield* changed("a function failed")
      yield* t.journal.details(scriptId, { logs: ["secret line"] })
      yield* changed("output saved while it runs")
      yield* t.journal.details(scriptId, { logs: ["secret line"], logsTruncated: true, scratch: pending })
      yield* changed("scratch reported while it runs")
      yield* t.journal.functionEnd(scriptId, frame, { status: "completed" })
      yield* t.journal.finish(scriptId, OK)
      const done = yield* changed("it ended")
      assert.deepStrictEqual([done.details!.logs, done.details!.logsTruncated], [["secret line"], true])
      assert.deepStrictEqual([done.scratch, done.runLive, done.details!.scratch], [true, true, pending])
      yield* t.journal.scratchSettled(scriptId, { ...pending, outcome: "committed" })
      assert.strictEqual((yield* changed("its changes were kept")).details!.scratch!.outcome, "committed")
      yield* t.journal.scratchReset({ reason: "permissions", keys: 1 })
      const reset = yield* changed("the store was emptied")
      assert.deepStrictEqual(
        reset.details!.scratchResets.map(({ reason, keys }) => [reason, keys]),
        [["permissions", 1]]
      )
      const whole = yield* t.api.GetStepScript({ versionId, scriptId, callId: call.callId })
      assert.isFalse("details" in whole)
      assert.isFalse(whole.scratchLive)
      // Neither the run's own steps nor its transcript has any of it.
      const sent = [yield* t.api.GetRolloutSteps({ versionId }), yield* t.api.GetRunTranscript({ versionId })]
      assert.notMatch(JSON.stringify(sent), /secret/)
    }))

  test("a function shows the revision that ran, for this user's script and chat alone", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      const save = (chatId: typeof t.chat.id, body: string, expectedRevision: FunctionRevisionId | null) =>
        Effect.gen(function* () {
          const change = { _tag: "Save", definition: definition(body), expectedRevision } as const
          const { binding } = yield* t.writer.ChangeBranchFunction({ userId: t.userId, chatId, forkId: null, change })
          return binding!
        })
      const first = yield* save(t.chat.id, "return 1", null)
      const second = yield* save(t.chat.id, "return 2", first.revisionId)
      assert.strictEqual(second.functionId, first.functionId)
      const library = (yield* t.writer.ChangeLibraryFunction({
        userId: t.userId,
        change: { _tag: "Create", definition: definition("return 'library'") }
      }))!
      const otherChat = yield* t.api.CreateWorkshop({})
      const foreign = yield* save(otherChat.id, "return 'elsewhere'", null)

      const scriptId = yield* began(t)
      const frames: Array<number> = []
      for (const ran of [
        ref(first.functionId, first.revisionId),
        ref(library.functionId, library.revisionId),
        ref(foreign.functionId, foreign.revisionId),
        // A revision of another function than the record names.
        ref(first.functionId, library.revisionId)
      ])
        frames.push((yield* t.journal.functionStart(scriptId, ran, null)).frame)
      const read = (frame: number, version: VersionId = versionId) =>
        t.api.GetStepFunction({ versionId: version, scriptId, frame })
      const own = (yield* read(frames[0]!))!
      assert.deepStrictEqual([own.revisionId, own.definition.body], [first.revisionId, "return 1"])
      assert.strictEqual((yield* read(frames[1]!))!.definition.body, "return 'library'")
      assert.isNull(yield* read(frames[2]!))
      assert.isNull(yield* read(frames[3]!))

      assert.strictEqual(yield* tag(read(99)), "NotFound")
      const later = yield* t.reply(t.slotId as SlotId)
      assert.strictEqual(yield* tag(read(frames[0]!, later.versionId)), "NotFound")
      const stranger = { userId: "someone-else" as UserId, versionId, scriptId, frame: frames[0]! }
      assert.strictEqual(yield* tag(t.reader.StepScriptFunction(stranger)), "NotFound")

      // Erased for good, only its name and ids are left.
      const functionId = library.functionId as FunctionId
      yield* t.writer.ChangeLibraryFunction({
        userId: t.userId,
        change: { _tag: "Delete", functionId, expectedRevision: library.revisionId as FunctionRevisionId }
      })
      assert.isNotNull(yield* read(frames[1]!))
      yield* t.writer.ChangeLibraryFunction({ userId: t.userId, change: { _tag: "Purge", functionId } })
      assert.isNull(yield* read(frames[1]!))
    }))

  test("shows each stage's and run's own live scratch, found by what the journal says", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      // A background stage's step has a stage, but its run has no scope: `stageId` would find nothing.
      yield* t.spawn("notes-run", "sidecar", "notes", "stage-1")
      yield* t.spawn("helper-run", "subagent", "helper-1", "call-agent")
      const owners = [
        [t.rolloutId, "scribe"],
        [t.rolloutId, "keeper"],
        ["notes-run", null],
        ["helper-run", null]
      ] as const
      const scripts: Array<string> = []
      const actors: Array<Effect.Success<ReturnType<typeof liveScratch>>> = []
      for (const [rolloutId, scope] of owners) {
        scripts.push(yield* began(t, "1", t.journalOf(rolloutId, scope)))
        const actor = yield* liveScratch(t, rolloutId, scope)
        yield* actor.keep(`${rolloutId}/${scope}`)
        actors.push(actor)
      }
      const listed = yield* t.api.ListStepScripts({ versionId })
      assert.strictEqual(listed.find((script) => script.id === scripts[2])!.stageId, "notes")
      for (const [i, scriptId] of scripts.entries()) {
        assert.isTrue((yield* t.api.GetStepScript({ versionId, scriptId })).scratchLive)
        const now = yield* t.api.GetStepScratch({ versionId, scriptId, key: "rows" })
        assert.deepStrictEqual(now!.value, {
          key: "rows",
          text: JSON.stringify(`${owners[i]![0]}/${owners[i]![1]}`),
          truncated: false
        })
        // Keys and sizes alone, unless a value is asked for.
        const keys = yield* t.api.GetStepScratch({ versionId, scriptId })
        assert.deepStrictEqual([keys!.value, keys!.entries.map(({ key }) => key)], [null, ["rows"]])
        assert.isNull((yield* t.api.GetStepScratch({ versionId, scriptId, key: "gone" }))!.value)
      }
      // One stage ends while the run and its other stages go on: the list says so, and the script alike.
      const lives = Effect.map(t.api.ListStepScripts({ versionId }), (all) =>
        scripts
          .map((id) => all.find((script) => script.id === id)!)
          .map((script) => [script.runLive, script.scratchLive])
      )
      assert.deepStrictEqual(
        yield* lives,
        scripts.map(() => [true, true])
      )
      yield* actors[0]!.end("ended")
      assert.deepStrictEqual(yield* lives, [
        [true, false],
        [true, true],
        [true, true],
        [true, true]
      ])
      const over = yield* t.api.GetStepScript({ versionId, scriptId: scripts[0]! })
      assert.deepStrictEqual([over.runLive, over.scratchLive], [true, false])
      assert.isNull(yield* t.api.GetStepScratch({ versionId, scriptId: scripts[0]!, key: "rows" }))
      // The values themselves are nowhere in what is stored or listed.
      const stored = yield* t.sql({ sql: "SELECT json FROM script_payloads" }, { sql: "SELECT * FROM script_details" })
      assert.notInclude(JSON.stringify([stored, listed]), "notes-run/null")
    }))

  test("scratch is gone from Steps after a reset, less access, the run's end, and in every copy", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const { versionId } = t
      const scriptId = yield* began(t)
      yield* t.journal.finish(scriptId, OK)
      const read = (version: VersionId = versionId, script = scriptId) =>
        t.api.GetStepScratch({ versionId: version, scriptId: script, key: "rows" })
      // Nothing is live before the run has a store.
      assert.isNull(yield* read())
      const actor = yield* liveScratch(t, t.rolloutId, null)
      yield* actor.keep("first secret")
      assert.include((yield* read())!.value!.text, "first secret")

      // Another reply, and another user, can't find it.
      const later = yield* t.reply(t.slotId as SlotId)
      assert.strictEqual(yield* tag(read(later.versionId)), "NotFound")
      const stranger = { userId: "someone-else" as UserId, versionId, scriptId }
      assert.strictEqual(yield* tag(t.reader.StepScriptScratch(stranger)), "NotFound")

      yield* t.api.SetWorkshopGrant({ chatId: t.chat.id, capability: "commands", mode: "off" })
      const cleared = (yield* read())!
      assert.deepStrictEqual([cleared.value, cleared.entries, cleared.bytes], [null, [], 0])
      assert.deepStrictEqual(cleared.reset, { reason: "permissions", keys: 1 })
      yield* actor.keep("second secret")
      assert.include((yield* read())!.value!.text, "second secret")

      // The run is over in storage first, then its store goes.
      yield* t.sql(
        { sql: "UPDATE rollouts SET status='stopped' WHERE id=?", params: [t.rolloutId] },
        { sql: "UPDATE version_records SET status='stopped' WHERE id=?", params: [versionId] }
      )
      assert.isNull(yield* read())
      const over = yield* t.api.GetStepScript({ versionId, scriptId })
      assert.deepStrictEqual([over.runLive, over.scratchLive], [false, false])
      yield* actor.end("stopped")
      assert.isNull(yield* read())
    }))

  test("a script copied by Resume never shows the new run's scratch, and one restarted there does", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      yield* t.journal.finish(yield* began(t), OK)
      yield* began(t, "2")
      yield* t.sql(
        { sql: "UPDATE rollouts SET status='stopped' WHERE id=?", params: [t.rolloutId] },
        { sql: "UPDATE version_records SET status='stopped' WHERE id=?", params: [t.versionId] }
      )
      const forkId = t.chat.currentForkId
      const { entry } = yield* t.reader.GetSlot({ userId: t.userId, slotId: t.slotId, forkId })
      const resumed = yield* t.writer.StartResumedVersion({
        userId: t.userId,
        versionId: t.versionId,
        forkId,
        expectedRowVersion: entry.rowVersion,
        rolloutId: "resumed",
        version: new NewVersion({
          speakerEntityId: null,
          writer: "model",
          content: "",
          status: "generating",
          macroMode: "verbatim",
          origin: "resumed",
          sourceVersionId: t.versionId
        }),
        transcript: "[]",
        steps: 1,
        keptCalls: ["1", "2"],
        branch: null
      })
      const versionId = resumed.version.id
      const actor = yield* liveScratch(t, "resumed", null)
      yield* actor.keep("the new run's")
      const listed = yield* t.api.ListStepScripts({ versionId })
      const [copied, waiting] = ["1", "2"].map((call) => listed.find((script) => script.callId === call)!.id)
      const read = (scriptId: string) => t.api.GetStepScratch({ versionId, scriptId, key: "rows" })
      assert.isNull(yield* read(copied!))
      assert.isFalse((yield* t.api.GetStepScript({ versionId, scriptId: copied! })).scratchLive)
      // It hasn't started here yet.
      assert.isNull(yield* read(waiting!))
      const again = yield* t.journalOf("resumed").start("2", CODE)
      assert.strictEqual(again.state, "restarted")
      assert.include((yield* read(waiting!))!.value!.text, "the new run's")
      // Nor through the version it came from.
      assert.strictEqual(yield* tag(t.api.GetStepScratch({ versionId: t.versionId, scriptId: waiting! })), "NotFound")
    }))

  test("a call that asks names the function it came from while it waits", (dataDir) =>
    Effect.gen(function* () {
      const t = yield* setup(dataDir)
      const scriptId = yield* began(t)
      yield* dispatched(t, scriptId, "search_library", "read")
      const outer = (yield* t.journal.functionStart(scriptId, ref("f", "r"), null)).frame
      const frame = (yield* t.journal.functionStart(scriptId, { ...ref("g", "s"), name: "save" }, outer)).frame
      const call = yield* t.journal.issue(scriptId, { tool: "create_card", recovery: "external", args: {}, frame })
      yield* t.sql({
        sql: `INSERT INTO tool_approvals(rollout_id,tool_call_id,digest,capability,prompt_json,status,created_at)
          VALUES(?,?,'d','library.write',?,'pending',1)`,
        params: [
          t.rolloutId,
          call.callId,
          JSON.stringify({
            rolloutId: t.rolloutId,
            toolCallId: call.callId,
            digest: "d",
            capability: "library.write",
            capabilityLabel: "Create and edit library items",
            title: "Create a card",
            rows: [],
            uncertain: false
          })
        ]
      })
      const { calls, details } = yield* t.api.GetStepScript({ versionId: t.versionId, scriptId })
      assert.strictEqual(calls[1]!.step.status, "waiting")
      const asking = details!.functions.find((use) => use.callIds.includes(calls[1]!.step.id))!
      assert.deepStrictEqual([asking.name, asking.parent, asking.status], ["save", outer, "running"])
    }))
})
