import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { NewVersion, type VersionId } from "@dreamspan/shared/chat.ts"
import type { ContextSnapshot, Generation } from "../src/assembler/types.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"

lcmTest("checkpoints and native prefixes follow the selected persistent attempt, including the Writer", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 5 })
    const { userId, reader, writer } = h
    const chatId = h.chat.id
    const forkId = h.chat.currentForkId!
    const turn = h.rows[2]!
    const target = h.rows[4]!
    const alternate = yield* writer.AddVersion({
      userId,
      slotId: turn.slotId,
      version: new NewVersion({
        speakerEntityId: null,
        writer: "human",
        content: "Alternate",
        status: "complete",
        macroMode: "verbatim",
        origin: "user_written"
      }),
      select: false,
      commitDraft: null
    })
    const connection = yield* h.api.CreateConnection({
      kind: "anthropic",
      settings: {
        name: "Synthetic",
        baseUrl: h.mock.url,
        compat: {},
        cacheTtlS: null,
        maxConcurrent: null,
        presetOverrideRefId: null
      },
      apiKey: "sk-ant-made-up-for-tests-0000"
    })
    const model = yield* h.api.AddUserModel({ connectionId: connection.id, key: "claude-opus-5-5", overrides: {} })
    const assemble = (stageId: string, workflowKey = "wf") =>
      Effect.gen(function* () {
        const built = yield* reader.AssembleContext({
          userId,
          chatId,
          forkId,
          slotId: target.slotId,
          versionId: target.version.id,
          model: { connection: connection.id, model: model.id },
          now: 1,
          timeZone: "UTC",
          frozen: null,
          workflowKey,
          agent: {
            instructions: "Review.",
            speakerCardOnly: false,
            stageKind: stageId ? "stage" : "reply",
            stageId: stageId || "reply",
            stageContinuity: "persistent"
          }
        })
        const generation = JSON.parse(built.generation) as Generation
        assert.isDefined(generation.stageNativePrefix)
        return {
          start: (JSON.parse(built.snapshot) as ContextSnapshot).sources!.historyStart,
          stamp: generation.stageNativePrefix!.stamp,
          request: generation.request
        }
      })
    const record = (
      stageId: string,
      rolloutId: string,
      versionId: VersionId,
      depth: number,
      continuity: "persistent" | "per_turn" = "persistent",
      slotId = turn.slotId
    ) =>
      fixtureSql(h.dataDir, [
        {
          sql: `INSERT OR REPLACE INTO stage_rollouts(chat_id,slot_id,version_id,stage_id,rollout_id,workflow_key,
        continuity,history_start_slot_id,history_start_depth,history_depth,created_at)
        VALUES(?,?,?,?,?,'wf',?,?,?,3,1)`,
          params: [
            chatId,
            slotId,
            versionId,
            stageId,
            rolloutId,
            continuity,
            slotId === turn.slotId ? h.rows[depth]!.slotId : slotId,
            depth
          ]
        }
      ])
    const addRollout = (id: string, slotId = turn.slotId) =>
      fixtureSql(h.dataDir, [
        {
          sql: `INSERT INTO rollouts(id,chat_id,slot_id,kind,status,role,request_class,created_at,updated_at)
            VALUES(?,?,?,'generation','completed','assistant','interactive',1,1)`,
          params: [id, chatId, slotId]
        },
        {
          sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES(?,'{}','[]')",
          params: [id]
        }
      ])
    for (const id of ["a", "b", "c"]) yield* addRollout(id)
    for (const stageId of ["scout", ""]) {
      yield* record(stageId, "a", turn.version.id, 0)
      yield* record(stageId, "b", alternate.id, 1)
      const first = yield* assemble(stageId)
      assert.strictEqual(first.start?.slotId, h.rows[0]!.slotId)
      assert.isNull((yield* assemble(stageId, "other")).start)
      yield* record(stageId, "c", turn.version.id, 0)
      const replaced = yield* assemble(stageId)
      assert.notStrictEqual(replaced.stamp, first.stamp, "identical prose and transcript, different attempt")
      yield* record(stageId, "c", turn.version.id, 0, "per_turn")
      assert.isNull((yield* assemble(stageId)).start)
      yield* writer.SelectVersion({
        userId,
        forkId,
        slotId: turn.slotId,
        expectedVersionId: turn.version.id,
        versionId: alternate.id
      })
      assert.strictEqual((yield* assemble(stageId)).start?.slotId, h.rows[1]!.slotId)
      yield* writer.SelectVersion({
        userId,
        forkId,
        slotId: turn.slotId,
        expectedVersionId: alternate.id,
        versionId: turn.version.id
      })
    }
    const anchor = yield* reader.GetSlot({ userId, slotId: turn.slotId, forkId })
    const inserted = yield* writer.InsertMessage({
      userId,
      chatId,
      forkId,
      anchorSlotId: turn.slotId,
      expectedRowVersion: anchor.entry.rowVersion,
      body: { _tag: "Write", speaker: null, content: "Inserted checkpoint" }
    })
    yield* addRollout("insert", inserted.slotId)
    yield* record("scout", "insert", inserted.version.id, 3, "persistent", inserted.slotId)
    assert.strictEqual((yield* assemble("scout")).start?.slotId, inserted.slotId)
    yield* record("", "a", turn.version.id, 0)
    const before = yield* assemble("")
    yield* writer.RecordTurnReminders({
      userId,
      chatId,
      slotId: h.rows[0]!.slotId,
      versionId: h.rows[0]!.version.id,
      stageId: "",
      reminders: [{ kind: "ephemeral_tail", content: "Keep me" }]
    })
    assert.notStrictEqual((yield* assemble("")).stamp, before.stamp)
    const marker = {
      role: "rpCompaction",
      id: "private",
      from: 1,
      through: 2,
      timestamp: 0,
      story: true,
      content: "PRIVATE",
      nativeCompaction: {
        scopeKey: "other",
        providerKind: "anthropic",
        format: "anthropic_compaction",
        payloadJson: "{}",
        coveredPrefixHash: null,
        tokenCount: 1,
        coveredInputs: h.rows.slice(0, 2).map((row) => ({
          slotId: row.slotId,
          versionId: row.version.id,
          amendCount: 0
        }))
      }
    }
    yield* fixtureSql(h.dataDir, [
      { sql: "UPDATE versions SET rollout_id='a' WHERE id=?", params: [turn.version.id] },
      {
        sql: "UPDATE rollout_payloads SET transcript_json=? WHERE rollout_id='a'",
        params: [
          JSON.stringify([
            { role: "rpRequest", timestamp: 0 },
            { role: "assistant", content: [{ type: "text", text: "Original" }], stopReason: "stop", timestamp: 0 },
            marker
          ])
        ]
      }
    ])
    const replay = yield* assemble("")
    assert.isUndefined(replay.request.providerCompaction)
    assert.notInclude(JSON.stringify(replay.request), "PRIVATE")
    const remaining = yield* reader.ListTurnReminders({
      userId,
      chatId,
      forkId,
      leafSlotId: target.slotId,
      stageId: "",
      afterCompaction: true
    })
    assert.deepEqual(
      remaining.map((r) => r.content),
      ["Keep me"]
    )
  })
)
