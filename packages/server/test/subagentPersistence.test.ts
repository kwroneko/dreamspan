// Workshop parity B1. Synthetic conversations, cards, legacy rows and loopback providers only.
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { Reader, Writer } from "../src/db/Database.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished } from "./support/generation.ts"
import { json } from "./support/mockProvider.ts"
import { completeFixture, fixtureSql } from "./support/lcmFixtures.ts"
import {
  childRollouts,
  children,
  mockProvider,
  parents,
  type Reply,
  scripted,
  secondConnection,
  task,
  text,
  toolResults,
  toolsDone,
  workshop
} from "./support/subagentFlow.ts"

// Provider numbering starts over even across a spawn and its continuation.
const spawn = (name = "scout", extra: Record<string, unknown> = {}, id = "1"): Reply => ({
  call: { id, name: "agent", args: { type: "research", task: "Find the marker.", name, ...extra } }
})
const message = (message: string, agent = "research-1", id = "1"): Reply => ({
  call: { id, name: "message_agent", args: { agent, message } }
})

const setup = (child: Parameters<typeof scripted>[0]["child"] = () => "Original report.") =>
  Effect.gen(function* () {
    let calls: ReadonlyArray<Reply> = []
    const script = scripted({
      parent: (messages) => calls[toolsDone(messages)] ?? "Done.",
      child,
      usage: { prompt_tokens: 3000, completion_tokens: 10, total_tokens: 3010 }
    })
    const { api, chat, events, mock } = yield* workshop(script.handler)
    const turn = (...next: ReadonlyArray<Reply>) =>
      Effect.gen(function* () {
        calls = next
        const versionId = yield* task(api, chat, "Next.")
        yield* eventually(() => finished(events, versionId)?.status === "complete")
        const body = parents(mock.requests()).at(-1)!
        return { versionId, results: toolResults(body.messages).slice(-next.length), body }
      })
    const interrupt = (reply: Reply, status: "failed" | "stopped") =>
      Effect.gen(function* () {
        calls = [reply]
        let waiting = false
        mock.setHandler((request, res) => {
          if (parents([request])[0]?.messages.at(-1)?.role !== "tool") return script.handler(request, res)
          waiting = true
          if (status === "failed") json(res, 400, { error: { message: "Synthetic failure" } })
        })
        const versionId = yield* task(api, chat, "Interrupted.")
        yield* eventually(() => waiting)
        if (status === "stopped") yield* api.StopGeneration({ versionId })
        yield* eventually(() => finished(events, versionId)?.status === status)
        mock.setHandler(script.handler)
        return versionId
      })
    return { api, chat, events, mock, turn, interrupt, userId: (yield* api.Whoami()).id }
  })

describe("persistent Workshop subagents", () => {
  it.live("continues after a summary and separates repeated provider ids, limits and charges", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { api, chat, mock, turn, userId } = yield* setup((messages) =>
        text(messages.at(-1)!).includes("second question") ? "Middle report." : "Original report."
      )
      const writer = yield* Writer
      const connectionId = (yield* api.GetGenerationDefaults()).model!.connection
      const model = yield* writer.AddUserModel({
        userId,
        connectionId,
        key: "priced-model",
        overrides: {},
        upstream: { price: { input: 100, output: 0 } }
      })
      const pick = `${connectionId} ${model.id}`
      yield* api.ChangeSubagentSettings({
        picks: ["same", pick],
        rows: { [pick]: { alias: "priced", note: "" } },
        limits: { perRun: 1, cost: 0.5, runCostTimes: 1 }
      })
      const first = yield* turn(spawn("scout", { model: "priced" }))
      assert.include(first.results[0], "Original report.")
      const middle = yield* turn(message("second question", "Scout"), spawn("extra", {}, "2"))
      assert.include(middle.results[0], "Middle report.")
      assert.include(middle.results[1], "started as many subagents")
      const reader = yield* Reader
      const path = yield* reader.GetPath({ userId, chatId: chat.id, leafSlotId: null, limit: 100 })
      yield* completeFixture(
        config.dataDir,
        writer,
        userId,
        chat.id,
        path.entries.map((e) => ({ slotId: e.slotId, versionId: e.version.id, amendCount: 0 })),
        [],
        " summarized marker"
      )
      const listed = yield* turn({ call: { name: "list_agents", id: "1", args: {} } })
      assert.include(listed.results[0], "research-1")
      assert.include(listed.results[0], "scout")
      const last = yield* turn(message("third question"))
      assert.include(JSON.stringify(last.body.messages), "summarized marker")
      assert.notInclude(JSON.stringify(last.body.messages), "Middle report.")
      const requests = children(mock.requests())
      assert.lengthOf(requests, 3)
      assert.deepStrictEqual(requests[2]!.messages.slice(0, requests[1]!.messages.length), requests[1]!.messages)
      assert.include(JSON.stringify(requests[2]!.messages), "Middle report.")
      assert.include(text(requests[2]!.messages.at(-1)!), "third question")
      const rows = yield* childRollouts(config.dataDir)
      assert.deepStrictEqual(
        rows.map((r) => r["parent_rollout_id"]),
        [null, rows[0]!["id"], rows[1]!["id"]]
      )
      assert.deepStrictEqual(
        rows.map((r) => r["agent_handle"]),
        Array(3).fill("research-1")
      )
      for (const [i, version] of [first, middle, last].entries()) {
        const rolloutId = String(rows[i]!["id"])
        const spend = yield* reader.SubagentSpend({ userId, rolloutId })
        assert.closeTo(spend.runCost, 0.3, 0.001)
        const step = (yield* api.GetRolloutSteps({ versionId: version.versionId }))[0]!
        assert.isTrue(step.kind === "tool" && step.subagent?.rolloutId === rolloutId && !step.subagent.resumed)
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("keeps the newest work when the parent stops or fails without any text", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { chat, api, mock, turn, interrupt, userId } = yield* setup()
      yield* turn(spawn())
      const original = (yield* api.GetChat({ chatId: chat.id })).activeLeafSlotId!
      yield* interrupt(message("work before stop"), "stopped")
      yield* interrupt(message("work before failure"), "failed")
      yield* turn(message("finish the work"))
      const requests = children(mock.requests())
      assert.lengthOf(requests, 4)
      assert.include(JSON.stringify(requests[2]!.messages), "work before stop")
      assert.include(JSON.stringify(requests[3]!.messages), "work before failure")
      const rows = yield* childRollouts(config.dataDir)
      assert.deepStrictEqual(
        rows.slice(1).map((r) => r["parent_rollout_id"]),
        rows.slice(0, -1).map((r) => r["id"])
      )
      yield* (yield* Writer).SetSlotHidden({ userId, slotId: original, hidden: true })
      assert.include((yield* turn(message("hidden"))).results[0], "No subagent research-1")
      assert.lengthOf(children(mock.requests()), 4)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("follows repeated edits for inspection, status and follow-up without cloning the child", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { chat, api, turn, userId } = yield* setup()
      yield* turn(spawn())
      const reader = yield* Reader
      const slotId = (yield* api.GetChat({ chatId: chat.id })).activeLeafSlotId!
      const rolloutId = String((yield* childRollouts(config.dataDir))[0]!["id"])
      for (const text of ["First edit.", "Another edit."]) {
        const { entry } = yield* reader.GetSlot({ userId, slotId })
        const block = entry.version.blocks?.find((b) => b.kind === "text")
        assert(block)
        const edited = yield* api.EditVersion({
          slotId,
          sourceVersionId: entry.version.id,
          expectedRowVersion: entry.rowVersion,
          blockEdits: [{ message: block.message, part: block.part, text }]
        })
        const versionId = edited.version.id
        const step = (yield* api.GetRolloutSteps({ versionId }))[0]!
        assert(step.kind === "tool" && step.subagent?.rolloutId === rolloutId && !step.subagent.resumed)
        assert.strictEqual((yield* api.GetSubagentRun({ versionId, rolloutId })).row.handle, "research-1")
        assert.strictEqual(yield* reader.SubagentStatus({ userId, versionId, rolloutId }), "completed")
      }
      assert.include((yield* turn(message("after edits", "scout"))).results[0], "Original report.")
      const rows = yield* childRollouts(config.dataDir)
      assert.lengthOf(rows, 2)
      assert.strictEqual(rows[1]!["parent_rollout_id"], rolloutId)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("a fork inherits only earlier work and keeps sibling continuations separate", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { api, chat, mock, turn } = yield* setup()
      yield* turn(spawn())
      const split = (yield* api.GetChat({ chatId: chat.id })).activeLeafSlotId
      yield* turn(message("private on main"))
      yield* turn(spawn("another"))
      const fork = yield* api.CreateFork({ chatId: chat.id, fromForkId: chat.currentForkId, atSlotId: split })
      const local = yield* turn(message("private on sibling"), message("missing", "research-2", "2"))
      assert.include(local.results[1], "No subagent research-2")
      yield* turn(message("sibling again"))
      yield* turn(spawn("third"))
      const requests = children(mock.requests())
      assert.lengthOf(requests, 6)
      const sibling = JSON.stringify(requests[4]!.messages)
      assert.include(sibling, "private on sibling")
      assert.notInclude(sibling, "private on main")
      const rows = yield* childRollouts(config.dataDir)
      assert.strictEqual(rows[3]!["parent_rollout_id"], rows[0]!["id"])
      assert.strictEqual(rows[4]!["parent_rollout_id"], rows[3]!["id"])
      assert.strictEqual(rows[5]!["agent_handle"], "research-3")
      const [positions] = yield* fixtureSql(
        config.dataDir,
        [
          {
            sql: `SELECT child.fork_id, child.leaf_slot_id = parent.leaf_slot_id AS current_leaf
          FROM rollouts child JOIN rollouts parent ON child.spawned_by_rollout_id = parent.id
          WHERE child.id = ?`,
            params: [String(rows[3]!["id"])]
          }
        ],
        { readOnly: true }
      )
      assert.deepStrictEqual(positions, [{ fork_id: fork.fork.id, current_leaf: 1 }])
      yield* api.CreateFork({ chatId: chat.id, fromForkId: chat.currentForkId, atSlotId: chat.activeLeafSlotId })
      assert.include((yield* turn(message("too early"))).results[0], "No subagent research-1")
      assert.lengthOf(children(mock.requests()), 6)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("a swipe changes which child is visible and the writer rejects an off-path source", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { api, chat, userId, events, mock, turn } = yield* setup()
      const first = yield* turn(spawn())
      const slotId = (yield* api.GetChat({ chatId: chat.id })).activeLeafSlotId!
      const slot = yield* (yield* Reader).GetSlot({ userId, slotId })
      const swipe = yield* api.Regenerate({ slotId, expectedRowVersion: slot.entry.rowVersion })
      yield* eventually(() => finished(events, swipe.version.id)?.status === "complete")
      const rows = yield* childRollouts(config.dataDir)
      assert.lengthOf(rows, 2)
      assert.include((yield* turn(message("old"))).results[0], "No subagent research-1")
      yield* api.SelectVersion({ slotId, versionId: first.versionId, expectedVersionId: swipe.version.id })
      assert.include((yield* turn(message("other", "research-2"))).results[0], "No subagent research-2")
      const writer = (yield* Writer) as { ContinueSubagent: Writer["Service"]["ContinueSubagent"] }
      const save = writer.ContinueSubagent
      let stale = true
      writer.ContinueSubagent = ((payload: Parameters<typeof save>[0]) =>
        save(
          stale ? { ...payload, sourceRolloutId: String(rows[1]!["id"]), target: "research-2" } : payload
        )) as typeof save
      yield* Effect.addFinalizer(() => Effect.sync(() => (writer.ContinueSubagent = save)))
      assert.include((yield* turn(message("stale"))).results[0], "changed before delivery")
      stale = false
      assert.include((yield* turn(message("selected"))).results[0], "Original report.")
      assert.lengthOf(children(mock.requests()), 3)
      yield* api.ChangeSubagentType({ id: "research", edit: { id: "research", off: true } })
      assert.include((yield* turn(message("disabled"))).results[0], "type is no longer available")
      assert.lengthOf(children(mock.requests()), 3)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("rejects ambiguous names and legacy handle collisions, and rechecks the model pick", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { api, mock, turn } = yield* setup()
      yield* turn(spawn())
      yield* turn(spawn())
      assert.include((yield* turn(message("ambiguous", "scout"))).results[0], "More than one")
      // Reproduce two independent old run chains which both assigned research-1.
      const [trigger] = yield* fixtureSql(config.dataDir, [
        { sql: "SELECT sql FROM sqlite_master WHERE name='rollouts_spawn_fixed'" }
      ])
      yield* fixtureSql(config.dataDir, [
        { sql: "DROP TRIGGER rollouts_spawn_fixed" },
        { sql: "UPDATE rollouts SET agent_handle = 'research-1' WHERE agent_handle = 'research-2'" },
        { sql: String(trigger![0]!["sql"]) }
      ])
      assert.include((yield* turn(message("ambiguous"))).results[0], "More than one")
      assert.lengthOf(children(mock.requests()), 2)
      const remote = yield* mockProvider(scripted({ parent: () => "", child: () => "Other report." }).handler)
      const other = yield* secondConnection(api, remote.url)
      yield* api.ChangeSubagentSettings({
        picks: ["same", other.pick],
        rows: { [other.pick]: { alias: "other", note: "" } }
      })
      yield* turn(spawn("remote", { model: "other" }))
      yield* api.ChangeSubagentSettings({ picks: ["same"] })
      assert.include((yield* turn(message("denied", "remote"))).results[0], "model is no longer allowed")
      assert.lengthOf(children(remote.requests()), 1)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("uses lowered account and model limits for a follow-up and saves them for Resume", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { api, mock, turn, userId } = yield* setup((messages) =>
        text(messages.at(-1)!).includes("look again")
          ? { call: { id: "list", name: "list_library", args: { kind: "card" } } }
          : "Original report."
      )
      yield* turn(spawn())
      yield* api.ChangeSubagentSettings({
        limits: { tokens: 1000, cost: 0.3 },
        rows: { same: { alias: "same", note: "", caps: { requests: 2, minutes: 1 } } }
      })
      const follow = yield* turn(message("look again"))
      assert.include(follow.results[0], "Stopped at its limit")
      assert.lengthOf(children(mock.requests()), 2)
      const [rows] = yield* fixtureSql(
        config.dataDir,
        [{ sql: "SELECT rollout_id FROM versions WHERE id = ?", params: [follow.versionId] }],
        { readOnly: true }
      )
      const saved = yield* (yield* Reader).FindSubagent({
        userId,
        rolloutId: String(rows![0]!["rollout_id"]),
        toolCallId: "1"
      })
      const snapshot = JSON.parse(saved!.snapshot!)
      assert.deepStrictEqual(snapshot.subagent.caps, { requests: 2, tokens: 1000, cost: 0.3, minutes: 1 })
      assert.strictEqual(snapshot.agent.turnCap, 2)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("explains a changed same model and recovers when the original is allowed explicitly", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { api, mock, turn } = yield* setup()
      const original = (yield* api.GetGenerationDefaults()).model!
      yield* turn(spawn())
      const other = yield* api.AddUserModel({
        connectionId: original.connection,
        key: "replacement-model",
        overrides: {}
      })
      yield* api.ChangeGenerationDefaults({ change: { model: { connection: original.connection, model: other.id } } })
      const denied = yield* turn(message("after switch"))
      assert.include(denied.results[0], "switched models")
      assert.include(denied.results[0], "allow the original model")
      assert.lengthOf(children(mock.requests()), 1)
      const pick = `${original.connection} ${original.model}`
      yield* api.ChangeSubagentSettings({ picks: ["same", pick], rows: { [pick]: { alias: "original", note: "" } } })
      assert.include((yield* turn(message("retry"))).results[0], "Original report.")
      assert.lengthOf(children(mock.requests()), 2)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("attributes a new effect to its own version when the child provider repeats an id", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      yield* (yield* ExecutionRegistry).subagentTypes.register({
        id: "maker",
        label: "Make cards",
        description: "Makes cards.",
        kinds: ["workshop"],
        tools: (tool) => tool.id === "create_card",
        defaultAlias: "same",
        instructions: "You are a subagent that makes cards."
      })
      const { api, turn } = yield* setup((messages) =>
        messages.at(-1)?.role === "tool"
          ? "Made it."
          : {
              call: {
                name: "create_card",
                args: { name: toolsDone(messages) ? "Second marker" : "First marker" },
                id: "child-1"
              }
            }
      )
      const first = yield* turn(spawn("maker", { type: "maker" }))
      const second = yield* turn(message("another", "maker-1"))
      const effects = yield* api.ListVersionEffects({ versionId: first.versionId })
      const more = yield* api.ListVersionEffects({ versionId: second.versionId })
      assert.lengthOf(effects, 1)
      assert.lengthOf(more, 1)
      assert.notStrictEqual(effects[0]!.rolloutId, more[0]!.rolloutId)
      assert.notStrictEqual(effects[0]!.targetId, more[0]!.targetId)
      assert.strictEqual(more[0]!.subagent?.handle, "maker-1")
      assert.strictEqual(more[0]!.subagent?.callId, "1")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})
