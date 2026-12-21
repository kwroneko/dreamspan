import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION } from "@dreamspan/shared/docs/workflow.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { ContextSnapshot } from "../src/assembler/types.ts"
import { inlineRequests } from "./support/inlineStage.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"

const setup = (server: Parameters<typeof lcmHarness>[0]) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { settings: { providerCompaction: "native" } })
    const workflow = yield* h.api.CreateWorkflow({
      label: "Native history",
      doc: {
        schema_version: WORKFLOW_SCHEMA_VERSION,
        slots: { models: [builtinModelSlot("main")], presets: [builtinPresetSlot("main")], tools: [] },
        stages: ["research", "reply"].map((id) => ({
          id,
          name: id,
          enabled: true,
          kind: id === "reply" ? ("reply" as const) : ("stage" as const),
          after: id === "reply" ? ["research"] : [],
          blocking: true,
          modelSlot: "main",
          presetSlot: "main",
          builtinTools: [],
          toolSlots: [],
          instructions: "",
          handoffs: [],
          continuity: "persistent" as const
        }))
      }
    })
    const chat = { userId: h.userId, chatId: h.chat.id }
    yield* h.writer.AddStateEvent({
      ...chat,
      slotId: null,
      versionId: null,
      scope: null,
      data: { key: "workflow.binding", value: { ref: workflow.id } }
    })
    const position = { ...chat, leafSlotId: h.rows.at(-1)!.slotId }
    const source = { ...chat, slotId: h.rows[1]!.slotId, versionId: h.rows[1]!.version.id }
    const reminder = (stageId: string, content: string) =>
      h.writer.RecordTurnReminders({
        ...source,
        stageId,
        reminders: [{ kind: "stage_handoff", dedupeKey: "brief", content }]
      })
    const active = (stageId: string) => h.reader.FindActiveProviderCompactions({ ...position, stageId })
    const artifact = {
      scopeKey: "synthetic",
      providerKind: "openrouter",
      format: "openai_encrypted" as const,
      payloadJson: "{}",
      coveredPrefixHash: "provider-hash"
    }
    const research = stageToken(workflow.id, "research")
    return { h, chat, source, position, reminder, active, artifact, research, writer: stageToken(workflow.id, "") }
  })

lcmTest("inline compaction pins the requested stage, including Writer, before waiting for a provider", (server) =>
  Effect.gen(function* () {
    const { h, chat, source, reminder, active, artifact, research, writer } = yield* setup(server)
    const assemble = yield* inlineRequests(h)
    const attempt = Effect.gen(function* () {
      const rolloutId = uuidv7()
      yield* fixtureSql(h.dataDir, [
        {
          sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at)
            VALUES(?,?,'generation','completed','assistant','interactive',1,1)`,
          params: [rolloutId, chat.chatId]
        },
        {
          sql: `INSERT INTO stage_rollouts(chat_id,slot_id,version_id,stage_id,rollout_id,created_at)
            VALUES(?,?,?,'research',?,1) ON CONFLICT(version_id,stage_id) DO UPDATE SET rollout_id=excluded.rollout_id`,
          params: [chat.chatId, source.slotId, source.versionId, rolloutId]
        }
      ])
    })
    yield* attempt
    yield* reminder("", "first")
    const first = yield* assemble("research", h.rows[4]!)
    const reply = yield* assemble("")
    assert.strictEqual(first.stageId, research)
    assert.strictEqual(reply.stageId, writer)
    const save = (pin: typeof first, parentCompactionId?: string) =>
      h.writer.RecordInlineProviderCompaction({
        ...chat,
        ...artifact,
        ...pin,
        ...(parentCompactionId ? { parentCompactionId } : {})
      })
    assert.isNull(yield* save({ ...first, stageId: writer }))
    const parent = yield* save(first)
    assert.isNotNull(parent)
    const chained = yield* assemble("research")
    assert.isNotNull(yield* save(chained, parent!.id))
    assert.isNotNull(yield* save(reply))
    assert.deepEqual(
      (yield* active(research)).map((r) => r.coveredPrefixHash),
      ["provider-hash", "provider-hash"]
    )
    yield* attempt
    assert.isEmpty(yield* active(research))
    assert.isNull(yield* save(first))
    assert.isNull(yield* save(yield* assemble("research"), parent!.id))
    assert.lengthOf(yield* active(writer), 1)
    yield* reminder("", "replacement")
    assert.isEmpty(yield* active(writer))
    assert.isNull(yield* save(reply))
  })
)

lcmTest("a scheduled native result cannot commit over a replaced reminder on the same version", (server) =>
  Effect.gen(function* () {
    const { h, position, research, reminder, active, artifact } = yield* setup(server)
    const { userId } = h
    yield* reminder("research", "initial")
    yield* h.writer.EnqueueSummaries({
      ...position,
      audience: JSON.stringify([research]),
      requestClass: "interactive",
      chunks: [
        {
          target: 100,
          inputs: h.rows.slice(0, 4).map((row) => ({ slotId: row.slotId, versionId: row.version.id, amendCount: 0 }))
        }
      ]
    })
    const job = yield* h.writer.ClaimSummaryJob({ userId })
    const claim = { userId, jobId: job!.id, attempt: job!.epoch }
    const { snapshot } = yield* h.reader.AssembleSummary(claim)
    const frozen = (JSON.parse(snapshot) as ContextSnapshot).summaryJob!
    const rolloutId = uuidv7()
    yield* h.writer.StartSummaryRollout({ ...claim, rolloutId, snapshot })
    const complete = h.writer.CompleteProviderCompactionJob({
      ...artifact,
      userId,
      jobId: job!.id,
      rolloutId,
      inputs: frozen.inputs,
      stageId: research
    })
    yield* reminder("research", "changed")
    assert.strictEqual((yield* Effect.flip(complete))._tag, "StorageError")
    assert.isEmpty(yield* active(research))
    yield* reminder("research", "initial")
    yield* complete
    assert.lengthOf(yield* active(research), 1)
    yield* reminder("research", "later")
    assert.isEmpty(yield* active(research))
  })
)
