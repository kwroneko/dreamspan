import { inlineRequests } from "./support/inlineStage.ts"
// One persistent agent's summaries through the summary panel's reads and writes
// (spec/PERSISTENT-AGENTS.md §3, §5, §7): it starts with the chat's, a change to one of those is
// made in its own copy in its own branch, and no other history sees or loses anything. Synthetic.
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import { type ForkId, NewVersion } from "@dreamspan/shared/chat.ts"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { newChatNote } from "@dreamspan/shared/editing.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { ContextSnapshot } from "../src/assembler/types.ts"
import { takeSummaryPrefix } from "../src/lcm/prefix.ts"
import { cardDoc } from "./support/docs.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"

const stage = (id: string, extra: Partial<WorkflowStage> = {}): WorkflowStage => ({
  id,
  name: id,
  enabled: true,
  kind: "stage",
  after: [],
  blocking: true,
  modelSlot: "agent",
  presetSlot: "agent",
  builtinTools: [],
  toolSlots: [],
  instructions: "",
  handoffs: [],
  continuity: "persistent",
  ...extra
})

/** Eight messages, the first two summarized for the chat; Research and Critic keep histories, Prep doesn't. */
const setup = (server: Parameters<typeof lcmHarness>[0], persistentWriter = false, withNotes = false) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, {
      messages: 8,
      settings: { withNotes },
      summarizer: () => ({ text: "The road runs on." })
    })
    const workflow = yield* h.api.CreateWorkflow({
      label: "Agents",
      doc: {
        schema_version: WORKFLOW_SCHEMA_VERSION,
        slots: {
          models: [builtinModelSlot("main"), builtinModelSlot("agent")],
          presets: [builtinPresetSlot("main"), builtinPresetSlot("agent")],
          tools: []
        },
        stages: [
          stage("research"),
          stage("critic"),
          stage("prep", { continuity: "per_turn" }),
          stage("reply", {
            kind: "reply",
            modelSlot: "main",
            presetSlot: "main",
            continuity: persistentWriter ? "persistent" : "per_turn"
          })
        ]
      }
    })
    yield* h.writer.AddStateEvent({
      userId: h.userId,
      chatId: h.chat.id,
      slotId: null,
      versionId: null,
      scope: null,
      data: { key: "workflow.binding", value: { ref: workflow.id } }
    })
    const job = yield* h.enqueue(0, 1)
    yield* h.drain
    const main = h.chat.currentForkId! as ForkId
    const leafSlotId = h.rows.at(-1)!.slotId
    const state = (stageId?: string, forkId = main) =>
      h.api.GetLcmState({ chatId: h.chat.id, forkId, leafSlotId, ...(stageId === undefined ? {} : { stageId }) })
    const layer = (stageId?: string, forkId = main) => Effect.map(state(stageId, forkId), (s) => s.layer)
    const text = (stageId?: string, forkId = main) =>
      Effect.map(layer(stageId, forkId), (rows) => rows.map((s) => s.content))
    return { h, main, leafSlotId, state, layer, text, ref: workflow.id, job }
  })

lcmTest("an agent's edit of an inherited summary is its own copy, in its branch", (server) =>
  Effect.gen(function* () {
    const { h, main, layer, text, leafSlotId, job } = yield* setup(server)
    const sibling = (yield* h.writer.CreateFork({
      userId: h.userId,
      chatId: h.chat.id,
      fromForkId: main,
      atSlotId: leafSlotId
    })).fork.id as ForkId
    const [shared] = yield* layer()
    const [inherited] = yield* layer("research")
    assert.strictEqual(inherited!.id, shared!.id)
    assert.isTrue(inherited!.inherited)
    assert.isUndefined(shared!.inherited)

    const edit = {
      summaryId: shared!.id,
      forkId: main,
      stageId: "research",
      content: "Research's text.",
      expectedRowVersion: inherited!.rowVersion,
      commitDraft: null
    }
    const { summary } = yield* h.api.EditSummary(edit)
    assert.notStrictEqual(summary.id, shared!.id)
    assert.deepEqual(yield* text("research"), ["Research's text."])
    for (const other of [undefined, "", "critic", "prep"]) assert.deepEqual(yield* text(other), ["The road runs on."])
    assert.deepEqual(yield* text("research", sibling), ["The road runs on."])
    const wrongFork = { summaryId: summary.id, stageId: "research", forkId: sibling }
    assert.strictEqual((yield* Effect.flip(h.api.GetSummary(wrongFork)))._tag, "NotFound")
    assert.strictEqual((yield* Effect.flip(h.api.ListSummarySwipes(wrongFork)))._tag, "NotFound")
    assert.strictEqual((yield* Effect.flip(h.api.ListSummaryRevisions(wrongFork)))._tag, "NotFound")
    assert.strictEqual(
      (yield* Effect.flip(h.api.EditSummary({ ...edit, ...wrongFork, expectedRowVersion: summary.rowVersion })))._tag,
      "NotFound"
    )
    const request = { userId: h.userId, chatId: h.chat.id, forkId: sibling }
    assert.strictEqual(
      (yield* Effect.flip(
        h.writer.AskSummaryNow({
          ...request,
          stageId: "research",
          target: { _tag: "Summary", summaryId: summary.id }
        })
      ))._tag,
      "NotFound"
    )
    assert.strictEqual(
      (yield* Effect.flip(h.writer.AskSummaryNow({ ...request, target: { _tag: "Job", jobId: job.id } })))._tag,
      "NotFound"
    )
    // The generated text stays a swipe of the copy, and the copy is used wherever its group is asked for.
    const swipes = yield* h.api.ListSummarySwipes({ summaryId: summary.id, forkId: main, stageId: "research" })
    assert.deepEqual(
      swipes.map((s) => [s.content, s.selected]),
      [
        ["The road runs on.", false],
        ["Research's text.", true]
      ]
    )
    yield* h.api.SelectSummaryRevision({
      summaryId: summary.id,
      forkId: main,
      stageId: "research",
      revisionId: swipes[0]!.swipeId,
      expectedRowVersion: summary.rowVersion
    })
    assert.deepEqual(yield* text("research"), ["The road runs on."])
    assert.isUndefined((yield* layer("research"))[0]!.inherited)
    // A second edit from a tab that still showed the chat's is refused, not a second copy.
    assert.strictEqual((yield* Effect.flip(h.api.EditSummary(edit)))._tag, "StaleWrite")

    // By id: only its own history opens it.
    for (const stageId of [undefined, "critic"]) {
      const id = { summaryId: summary.id, forkId: main, ...(stageId ? { stageId } : {}) }
      assert.strictEqual((yield* Effect.flip(h.api.GetSummary(id)))._tag, "NotFound")
      assert.strictEqual((yield* Effect.flip(h.api.ListSummarySwipes(id)))._tag, "NotFound")
      assert.strictEqual(
        (yield* Effect.flip(h.api.EditSummary({ ...id, content: "x", expectedRowVersion: 1, commitDraft: null })))._tag,
        "NotFound"
      )
    }
    // A stage that keeps no history can't change the chat's in its name; an unknown one isn't read.
    assert.strictEqual((yield* Effect.flip(h.api.EditSummary({ ...edit, stageId: "prep" })))._tag, "NotFound")
    assert.strictEqual((yield* Effect.flip(layer("gone")))._tag, "NotFound")
  })
)

lcmTest("an agent's request and reset touch its own history only", (server) =>
  Effect.gen(function* () {
    const { h, main, leafSlotId, layer, text } = yield* setup(server)
    const [shared] = yield* layer()
    const target = { _tag: "Summary" as const, summaryId: shared!.id }
    const at = { userId: h.userId, chatId: h.chat.id, forkId: main }
    const request = yield* h.writer.AskSummaryNow({ ...at, stageId: "research", target })
    assert.isString(request)
    const [copy] = yield* layer("research")
    assert.notStrictEqual(copy!.id, shared!.id)
    const rows = () =>
      Effect.map(fixtureSql(h.dataDir, [{ sql: "SELECT summary_id FROM summary_reruns" }]), (r) =>
        r[0]!.map((x) => x["summary_id"])
      )
    assert.deepEqual(yield* rows(), [copy!.id])
    // Withdrawn by the id the click named, and asked again without a second copy.
    yield* h.writer.SetSummaryRerun({ ...at, stageId: "research", target, requested: false })
    assert.deepEqual(yield* rows(), [])
    yield* h.writer.AskSummaryNow({ ...at, stageId: "research", target })
    assert.deepEqual(yield* rows(), [copy!.id])

    yield* h.api.EditSummary({
      summaryId: shared!.id,
      forkId: main,
      stageId: "critic",
      content: "Critic's text.",
      expectedRowVersion: shared!.rowVersion,
      commitDraft: null
    })
    const approved = { tokens: 0, cost: null, currency: null, jobs: 0 }
    yield* h.writer.ResetSummaries({ ...at, leafSlotId, stageId: "research", approved: approved as never })
    assert.deepEqual(yield* rows(), [])
    assert.strictEqual((yield* layer("research"))[0]!.id, shared!.id)
    assert.deepEqual(yield* text("critic"), ["Critic's text."])
    assert.deepEqual(yield* text(), ["The road runs on."])
    // The chat's reset leaves the agents' own.
    yield* h.writer.ResetSummaries({ ...at, leafSlotId, approved: approved as never })
    assert.deepEqual(yield* text(), [])
    assert.deepEqual(yield* text("critic"), ["Critic's text."])
  })
)

lcmTest("search and replace, coverage and converted compactions keep to one history", (server) =>
  Effect.gen(function* () {
    const { h, main, leafSlotId, layer, text, ref } = yield* setup(server)
    const [shared] = yield* layer()
    const search = {
      pairs: [{ find: "road", replace: "river" }],
      matchCase: true,
      wholeWord: false,
      regex: false,
      preserveCase: false,
      messages: false,
      swipes: false,
      summaries: true
    }
    const preview = (stageId?: string) =>
      Effect.map(
        h.api.PreviewHistory({ chatId: h.chat.id, forkId: main, search, ...(stageId ? { stageId } : {}) }),
        (p) => p.hits
      )
    const forged = { chatId: h.chat.id, forkId: main, viewer: stageToken(ref, "research") as never }
    assert.strictEqual((yield* Effect.flip(h.api.GetLcmState({ ...forged, leafSlotId })))._tag, "NotFound")
    assert.strictEqual(
      (yield* Effect.flip(h.api.GetLcmCoverage({ ...forged, leafSlotId, fromDepth: 0, toDepth: 7 })))._tag,
      "NotFound"
    )
    assert.strictEqual((yield* Effect.flip(h.api.PreviewHistory({ ...forged, search })))._tag, "NotFound")
    const hits = yield* preview("research")
    assert.deepEqual(
      hits.map((x) => x.targetId),
      [shared!.id]
    )
    const edits = hits.map(({ kind, targetId, beforeId, before, after }) => ({
      kind,
      targetId,
      beforeId,
      before,
      after
    }))
    const applied = yield* h.api.ApplyHistoryEdits({
      title: "Rename",
      applications: [{ chatId: h.chat.id, forkId: main, stageId: "research", edits }]
    })
    assert.deepEqual(yield* text("research"), ["The river runs on."])
    assert.deepEqual(yield* text(), ["The road runs on."])
    // The chat's text no longer shows in the agent's search, nor the agent's copy in another's.
    assert.deepEqual(yield* preview("research"), [])
    assert.deepEqual(
      (yield* preview("critic")).map((x) => x.targetId),
      [shared!.id]
    )
    const cover = (stageId?: string) =>
      Effect.map(
        h.api.GetLcmCoverage({
          chatId: h.chat.id,
          forkId: main,
          leafSlotId,
          fromDepth: 0,
          toDepth: 7,
          ...(stageId ? { stageId } : {})
        }),
        (c) => c.summaries.map((s) => s.id)
      )
    const [copy] = yield* layer("research")
    assert.deepEqual(yield* cover("research"), [copy!.id])
    assert.deepEqual(yield* cover(), [shared!.id])
    // Another agent's row can't be edited through a crafted application.
    const crafted = yield* Effect.flip(
      h.api.ApplyHistoryEdits({
        title: "Crafted",
        applications: [
          {
            chatId: h.chat.id,
            forkId: main,
            edits: [
              {
                kind: "summary_revision",
                targetId: copy!.id,
                beforeId: copy!.revisionId,
                before: copy!.content!,
                after: "x"
              }
            ]
          }
        ]
      })
    )
    assert.strictEqual(crafted._tag, "NotFound")
    yield* h.api.UndoHistoryEdit({ chatId: h.chat.id, forkId: main, changesetId: applied.changesetIds[0]! })
    assert.deepEqual(yield* text("research"), ["The road runs on."])

    // Compactions: the agent's under its identity, one from before identities under a bare stage id.
    const pins = yield* (yield* inlineRequests(h))("research")
    const record = (stageId: string) =>
      h.writer.RecordInlineProviderCompaction({
        userId: h.userId,
        chatId: h.chat.id,
        forkId: main,
        ...(stageId === pins.stageId ? pins : { beforeSlotId: leafSlotId }),
        scopeKey: "synthetic",
        providerKind: "anthropic",
        format: "anthropic_compaction",
        contentText: "Research read the ledger.",
        payloadJson: "{}",
        stageId
      })
    const own = yield* record(stageToken(ref, "research"))
    yield* record("research")
    const list = (stageId?: string) =>
      Effect.map(
        h.api.ListProviderCompactions({ chatId: h.chat.id, forkId: main, leafSlotId, ...(stageId ? { stageId } : {}) }),
        (r) => r.map((c) => c.id)
      )
    assert.deepEqual(yield* list("research"), [own!.id])
    assert.deepEqual(yield* list("critic"), [])
    assert.deepEqual(yield* list(), [])
    const convert = (stageId?: string) =>
      h.api.ConvertProviderCompaction({ chatId: h.chat.id, compactionId: own!.id, ...(stageId ? { stageId } : {}) })
    for (const stageId of [undefined, "critic", "prep"])
      assert.strictEqual((yield* Effect.flip(convert(stageId)))._tag, "NotFound")
    const sibling = (yield* h.writer.CreateFork({
      userId: h.userId,
      chatId: h.chat.id,
      fromForkId: main,
      atSlotId: leafSlotId
    })).fork.id as ForkId
    const at = { chatId: h.chat.id, forkId: main, stageId: "research", compactionId: own!.id }
    assert.strictEqual(
      (yield* Effect.flip(
        h.writer.ConvertProviderCompaction({
          ...at,
          userId: h.userId,
          leafSlotId: h.rows[1]!.slotId
        })
      ))._tag,
      "StorageError"
    )
    const converted = yield* h.api.ConvertProviderCompaction({ ...at, leafSlotId })
    assert.include(yield* text("research"), "Research read the ledger.")
    assert.deepEqual(yield* text("research", sibling), ["The road runs on."])
    const other = { chatId: h.chat.id, stageId: "research", forkId: sibling, leafSlotId }
    assert.strictEqual((yield* h.api.ListProviderCompactions(other))[0]!.status, "active")
    assert.strictEqual((yield* h.api.ListProviderCompactions({ ...other, forkId: main }))[0]!.status, "converted")
    assert.strictEqual(
      (yield* Effect.flip(
        h.api.GetSummary({
          forkId: sibling,
          stageId: "research",
          summaryId: converted.summaryId as never
        })
      ))._tag,
      "NotFound"
    )
    assert.deepEqual(yield* text(), ["The road runs on."])
  })
)

lcmTest("a late manual attempt exposes the originals under an edited story copy", (server) =>
  Effect.gen(function* () {
    const { h, main, layer } = yield* setup(server)
    const [shared] = yield* layer("research")
    const { summary } = yield* h.api.EditSummary({
      summaryId: shared!.id,
      forkId: main,
      stageId: "research",
      expectedRowVersion: shared!.rowVersion,
      content: "Research's edit.",
      commitDraft: null
    })
    assert.deepEqual(
      (yield* layer("research")).map((s) => s.id),
      [summary.id]
    )
    const rolloutId = uuidv7()
    yield* fixtureSql(h.dataDir, [
      {
        sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at)
          VALUES(?,?,'generation','completed','assistant','interactive',1,1)`,
        params: [rolloutId, h.chat.id]
      }
    ])
    yield* fixtureSql(h.dataDir, [
      {
        sql: "INSERT INTO stage_rollouts(chat_id,slot_id,version_id,stage_id,rollout_id,continuity,created_at) VALUES (?,?,?,'research',?,'persistent',1)",
        params: [h.chat.id, h.rows[1]!.slotId, h.rows[1]!.version.id, rolloutId]
      }
    ])
    const stale = yield* h.api.GetSummary({ summaryId: summary.id, forkId: main, stageId: "research" })
    assert.isFalse(stale.fresh)
    assert.isEmpty(yield* layer("research"))
    for (const stage of [undefined, "critic"]) assert.strictEqual((yield* layer(stage))[0]!.id, shared!.id)
  })
)

lcmTest("private exchanges exclude inherited summaries and story-only native conversions by id", (server) =>
  Effect.gen(function* () {
    const { h, main, leafSlotId, layer, ref } = yield* setup(server)
    const [shared] = yield* layer()
    const base = { userId: h.userId, chatId: h.chat.id, forkId: main }
    const turn = h.rows[1]!
    yield* h.writer.RecordTurnReminders({
      ...base,
      slotId: turn.slotId,
      versionId: turn.version.id,
      stageId: "research",
      reminders: [{ kind: "stage_handoff", content: "Private research." }]
    })
    const named = { forkId: main, summaryId: shared!.id, stageId: "research" }
    assert.strictEqual((yield* Effect.flip(h.api.GetSummary(named)))._tag, "NotFound")
    assert.strictEqual(
      (yield* Effect.flip(
        h.api.EditSummary({
          ...named,
          expectedRowVersion: shared!.rowVersion,
          content: "Unsafe copy",
          commitDraft: null
        })
      ))._tag,
      "NotFound"
    )
    assert.strictEqual(
      (yield* Effect.flip(
        h.writer.AskSummaryNow({
          ...base,
          stageId: "research",
          target: { _tag: "Summary", summaryId: shared!.id }
        })
      ))._tag,
      "NotFound"
    )
    const compaction = yield* h.writer.RecordInlineProviderCompaction({
      ...base,
      ...(yield* (yield* inlineRequests(h))("research")),
      scopeKey: "synthetic",
      providerKind: "anthropic",
      format: "anthropic_compaction",
      contentText: "Unpinned work.",
      payloadJson: "{}",
      stageId: stageToken(ref, "research")
    })
    assert.strictEqual(
      (yield* Effect.flip(
        h.writer.ConvertProviderCompaction({
          ...base,
          stageId: "research",
          leafSlotId,
          compactionId: compaction!.id
        })
      ))._tag,
      "StorageError"
    )
    assert.strictEqual((yield* layer("critic"))[0]!.id, shared!.id)
  })
)

lcmTest("the persistent Writer copies history replacements and cannot retry shared jobs", (server) =>
  Effect.gen(function* () {
    const { h, main, layer, text, job } = yield* setup(server, true)
    const at = { chatId: h.chat.id, forkId: main }
    const [shared] = yield* layer("prep")
    assert.strictEqual(
      (yield* Effect.flip(
        h.writer.AskSummaryNow({
          ...at,
          userId: h.userId,
          target: { _tag: "Job", jobId: job.id }
        })
      ))._tag,
      "NotFound"
    )
    yield* h.api.ApplyHistoryEdits({
      title: "Writer only",
      applications: [
        {
          ...at,
          stageId: "",
          edits: [
            {
              kind: "summary_revision",
              targetId: shared!.id,
              beforeId: shared!.revisionId,
              before: shared!.content!,
              after: "Writer's wording."
            }
          ]
        }
      ]
    })
    assert.deepEqual(yield* text(), ["Writer's wording."])
    assert.deepEqual(yield* text("prep"), ["The road runs on."])
    assert.deepEqual(yield* text("critic"), ["The road runs on."])
  })
)

lcmTest("copies follow the exact source group and character even over identical ranges", (server) =>
  Effect.gen(function* () {
    const { h, main, leafSlotId, layer } = yield* setup(server)
    const [shared] = yield* layer()
    const base = { chatId: h.chat.id, forkId: main, stageId: "research" }
    const card = (label: string) =>
      Effect.map(
        h.writer.CreateEntity({
          userId: h.userId,
          kind: "card",
          label,
          subtitle: "",
          doc: cardDoc(label),
          schemaVersion: 1,
          origin: "user",
          sourcePath: null
        }),
        (c) => c.entityId
      )
    const wren = yield* card("Wren")
    const mira = yield* card("Mira")
    yield* fixtureSql(h.dataDir, [
      {
        sql: "UPDATE version_records SET cast_json=? WHERE slot_id IN (SELECT id FROM slots WHERE chat_id=?)",
        params: [JSON.stringify([wren, mira]), h.chat.id]
      }
    ])
    for (const [id, character] of [
      ["one", wren],
      ["two", mira],
      ["three", mira]
    ] as const) {
      // Independent groups over the same visible inputs, including two for the same character.
      yield* fixtureSql(h.dataDir, [
        {
          sql: `INSERT INTO summary_revisions(id,summary_id,content,token_count,origin,created_at)
            VALUES(?,?,?,2,'generated',1)`,
          params: [id + "-revision", id, character]
        },
        {
          sql: `INSERT INTO summaries(id,chat_id,level,selected_revision_id,first_slot_id,last_slot_id,
              slot_count,status,created_at,audience_json)
            SELECT ?,chat_id,level,?,first_slot_id,last_slot_id,slot_count,status,created_at,?
              FROM summaries WHERE id=?`,
          params: [id, id + "-revision", JSON.stringify([character]), shared!.id]
        },
        {
          sql: `INSERT INTO summary_inputs(summary_id,ordinal,slot_id,version_id,amend_count)
            SELECT ?,ordinal,slot_id,version_id,amend_count FROM summary_inputs WHERE summary_id=?`,
          params: [id, shared!.id]
        },
        { sql: "UPDATE summaries SET sealed=1 WHERE id=?", params: [id] }
      ])
      const { summary } = yield* h.api.EditSummary({
        forkId: main,
        stageId: "research",
        summaryId: id as never,
        expectedRowVersion: 1,
        content: "Research for " + character,
        commitDraft: null
      })
      assert.include(summary.audience!, character)
    }
    const coverage = yield* h.api.GetLcmCoverage({ ...base, leafSlotId, fromDepth: 0, toDepth: 7 })
    assert.deepEqual(
      coverage.summaries.map((s) => s.id),
      [shared!.id]
    )
  })
)

const withSummaryNote = (server: Parameters<typeof lcmHarness>[0]) =>
  Effect.gen(function* () {
    const setupResult = yield* setup(server, false, true)
    const { h, main, leafSlotId } = setupResult
    const base = { userId: h.userId, chatId: h.chat.id, forkId: main }
    const { ref } = yield* h.writer.CreateEntity({
      userId: h.userId,
      kind: "note",
      label: "Ledger",
      subtitle: "",
      doc: { ...newChatNote(h.chat.id, "Ledger"), content: "THE HIDDEN LEDGER" } as never,
      schemaVersion: 1,
      origin: "user",
      sourcePath: null
    })
    const note = ref.entityId
    const route = (agents: readonly string[] | null) =>
      h.writer.SetNoteAudience({ ...base, slotId: leafSlotId, note, agents })
    const toggle = (index: number, active: boolean) =>
      h.writer.AddStateEvent({
        ...base,
        slotId: h.rows[index]!.slotId,
        versionId: null,
        scope: null,
        data: active ? { key: "note.activate", value: { note } } : { key: "note.deactivate", value: { note } }
      })
    yield* toggle(2, true)
    return { ...setupResult, base, note, route, toggle }
  })

lcmTest("retargeting a note removes only dependent coverage and rebuilds an earlier chunk without it", (server) =>
  Effect.gen(function* () {
    const { h, route, note, layer, ref, main, leafSlotId, base, toggle } = yield* withSummaryNote(server)
    const [clean] = yield* layer()
    yield* h.enqueue(2, 3)
    yield* h.runNext
    assert.include(JSON.stringify(h.mock.requests().at(-1)!.body), "THE HIDDEN LEDGER")
    const [, affected] = yield* layer("research")
    const { summary: copy } = yield* h.api.EditSummary({
      summaryId: affected!.id,
      forkId: main,
      stageId: "research",
      content: "Research's edited ledger.",
      expectedRowVersion: affected!.rowVersion,
      commitDraft: null
    })
    yield* toggle(4, false)
    yield* h.enqueue(4, 5)
    yield* h.runNext
    const children = (yield* layer()).slice(1).map((s) => s.id)
    assert.lengthOf(children, 2)
    yield* h.writer.EnqueueCondensations({
      ...base,
      leafSlotId,
      requestClass: "interactive",
      jobs: [{ level: 2, children, target: 100, eager: false }]
    })
    yield* h.runNext
    assert.strictEqual((yield* layer()).at(-1)!.level, 2)
    // The third leaf got the note only through continuity. The parent and copy retain it too.
    const [inputs] = yield* fixtureSql(h.dataDir, [
      {
        sql: `SELECT s.id, s.note_ids_json, json_extract(p.snapshot_meta_json, '$.summaryJob.noteInputs') AS notes
          FROM summaries s JOIN rollout_payloads p ON p.rollout_id=s.rollout_id WHERE s.chat_id=? AND s.sealed=1`,
        params: [h.chat.id]
      }
    ])
    assert.isTrue(inputs!.some((r) => r.id === copy.id))
    assert.lengthOf(inputs!, 5)
    for (const row of inputs!) {
      assert.strictEqual(row.note_ids_json, JSON.stringify(row.id === clean!.id ? [] : [note]))
      assert.strictEqual(row.notes, row.note_ids_json)
    }
    yield* route([`${ref}/critic`])
    for (const stage of [undefined, "research"])
      assert.deepEqual(
        (yield* layer(stage)).map((s) => s.id),
        [clean!.id]
      )
    assert.strictEqual((yield* layer("critic")).at(-1)!.level, 2)
    // The old leaf is still fresh by message lineage. It must not block a replacement job.
    const retry = yield* h.enqueue(2, 3)
    assert.isDefined(retry)
    yield* h.runNext
    assert.notInclude(JSON.stringify(h.mock.requests().at(-1)!.body), "THE HIDDEN LEDGER")
    assert.strictEqual((yield* layer()).at(-1)!.to, 4)
  })
)

lcmTest("native compactions and their converted text follow the same note audience", (server) =>
  Effect.gen(function* () {
    const { h, main, base, leafSlotId, layer, route, ref, note } = yield* withSummaryNote(server)
    const pins = yield* (yield* inlineRequests(h))("research")
    assert.include(pins.noteSources!.notes, note)
    const native = yield* h.writer.RecordInlineProviderCompaction({
      ...base,
      ...pins,
      scopeKey: "synthetic",
      providerKind: "anthropic",
      format: "anthropic_compaction",
      contentText: "The ledger was hidden.",
      payloadJson: "{}"
    })
    const at = { chatId: h.chat.id, forkId: main, leafSlotId, stageId: "research" }
    const converted = yield* h.api.ConvertProviderCompaction({ ...at, compactionId: native!.id })
    yield* route([`${ref}/research`])
    assert.strictEqual((yield* layer("research"))[0]!.id, converted.summaryId)
    assert.lengthOf(yield* h.api.ListProviderCompactions(at), 1)
    yield* route(["main"])
    assert.isEmpty(yield* h.api.ListProviderCompactions(at))
    assert.deepEqual(
      (yield* layer("research")).map((s) => s.id),
      (yield* layer()).map((s) => s.id)
    )
  })
)

lcmTest("a target-slot edit screens both the manual stage's summary pins and its native handoff", (server) =>
  Effect.gen(function* () {
    const { h, base, ref, route, layer, note } = yield* withSummaryNote(server)
    yield* h.enqueue(2, 3)
    yield* h.runNext
    const [clean, affected] = yield* layer("research")
    const pins = yield* (yield* inlineRequests(h))("research", h.rows[6]!)
    const native = yield* h.writer.RecordInlineProviderCompaction({
      ...base,
      ...pins,
      scopeKey: "synthetic",
      providerKind: "anthropic",
      format: "anthropic_compaction",
      contentText: "NATIVE LEDGER",
      payloadJson: "{}"
    })
    const target = h.rows[7]!
    const rerun = (versionId = target.version.id) =>
      h.reader
        .AssembleContext({
          ...base,
          slotId: target.slotId,
          versionId,
          includeVersionState: true,
          noteAgent: `${ref}/research`,
          now: Date.now(),
          timeZone: "UTC",
          frozen: null,
          agent: {
            stageId: "research",
            stageKind: "stage",
            stageContinuity: "persistent",
            instructions: "Review the story.",
            speakerCardOnly: false
          }
        })
        .pipe(Effect.map(({ snapshot }) => JSON.parse(snapshot) as ContextSnapshot))
    const before = yield* rerun()
    assert.deepEqual(
      before.sources!.lcm!.summaries.map((s) => s.id),
      [clean!.id, affected!.id]
    )
    assert.include(JSON.stringify(before.request), "NATIVE LEDGER")
    yield* route(["main"])
    const after = yield* rerun()
    assert.deepEqual(
      after.sources!.lcm!.summaries.map((s) => s.id),
      [clean!.id]
    )
    assert.isEmpty(after.sources!.providerCompactions!)
    assert.notInclude(JSON.stringify(after.request), "LEDGER")
    assert.notInclude(JSON.stringify(after.request), "Message 7.")
    assert.include(after.notesWithheld!, note)
    const swipe = yield* h.writer.AddVersion({
      userId: h.userId,
      slotId: target.slotId,
      forkId: base.forkId,
      select: true,
      commitDraft: null,
      version: new NewVersion({
        speakerEntityId: null,
        writer: "human",
        content: "Alternate turn.",
        status: "complete",
        macroMode: "verbatim",
        origin: "user_written"
      })
    })
    const alternate = yield* rerun(swipe.id)
    assert.deepEqual(
      alternate.lcm!.selected.map((s) => s.id),
      [clean!.id]
    )
    assert.notInclude(JSON.stringify(alternate.request), "LEDGER")
    // The predecessor lookup is separately dispatched with the old planning leaf.
    const predecessors = h.reader.FindActiveProviderCompactions({
      ...base,
      leafSlotId: h.rows[6]!.slotId,
      stageId: pins.stageId
    })
    assert.isEmpty(yield* predecessors)
    yield* route([`${ref}/research`])
    assert.deepEqual(
      (yield* predecessors).map((r) => r.id),
      [native!.id]
    )
    assert.include(JSON.stringify((yield* rerun(swipe.id)).request), "NATIVE LEDGER")
  })
)

lcmTest("a retry refreshes note access on its own fork while preserving the original chunk", (server) =>
  Effect.gen(function* () {
    const { h, base, main, leafSlotId, note, layer } = yield* withSummaryNote(server)
    yield* h.enqueue(2, 3)
    yield* h.runNext
    const [clean, affected] = yield* layer()
    const queued = yield* h.enqueue(4, 5)
    const claim = Effect.gen(function* () {
      const job = (yield* h.writer.ClaimSummaryJob({ userId: h.userId }))!
      assert.strictEqual(job.id, queued.id)
      assert.strictEqual(job.leafSlotId, leafSlotId)
      return { userId: h.userId, jobId: job.id, attempt: job.epoch }
    })
    const first = yield* claim
    const before = JSON.parse((yield* h.reader.AssembleSummary(first)).snapshot) as ContextSnapshot
    assert.include(JSON.stringify(before.request), "THE HIDDEN LEDGER")
    assert.deepEqual(before.summaryJob!.noteInputs, [note])
    assert.deepEqual(
      before.lcm!.selected.map((s) => s.id),
      [clean!.id, affected!.id]
    )
    // Pin a prefix with the old permissions, as a job triggered by a reply would.
    // Unknown inputs on an older prefix remain unknown on the new summary too.
    const pin = (prefix: ReturnType<typeof takeSummaryPrefix>) =>
      fixtureSql(h.dataDir, [
        {
          sql: "UPDATE summarization_jobs SET prefix_json=? WHERE id=?",
          params: [JSON.stringify(prefix), queued.id]
        }
      ])
    const prefix = takeSummaryPrefix(before)
    const { noteInputs: _notes, ...legacy } = prefix
    yield* pin(legacy)
    const older = JSON.parse((yield* h.reader.AssembleSummary(first)).snapshot) as ContextSnapshot
    assert.isNull(older.summaryJob!.noteInputs)
    yield* h.writer.ReleaseSummaryJob(first)
    yield* pin(prefix)
    const later = yield* h.append("LATER TURN")
    yield* h.writer.SetNoteAudience({ ...base, slotId: later.slotId, note, agents: ["main"] })
    yield* h.writer.CreateFork({ userId: h.userId, chatId: h.chat.id, fromForkId: main, atSlotId: leafSlotId })
    const retry = yield* h.reader.AssembleSummary(yield* claim)
    const after = JSON.parse(retry.snapshot) as ContextSnapshot
    assert.deepEqual([retry.from, retry.to], [5, 6])
    assert.deepEqual(after.summaryJob!.inputs, before.summaryJob!.inputs)
    assert.deepEqual(after.summaryJob!.excludedNotes, [note])
    assert.deepEqual(after.summaryJob!.noteInputs, [])
    assert.isUndefined(after.summaryJob!.prefix)
    assert.deepEqual(
      after.lcm!.selected.map((s) => s.id),
      [clean!.id]
    )
    assert.notInclude(JSON.stringify(after.request), "THE HIDDEN LEDGER")
    assert.notInclude(JSON.stringify(after.request), "LATER TURN")
  })
)

lcmTest("a later turn can withdraw a queued condensation part before dispatch", (server) =>
  Effect.gen(function* () {
    const { h, base, leafSlotId, note, layer } = yield* withSummaryNote(server)
    yield* h.enqueue(2, 3)
    yield* h.runNext
    const children = (yield* layer()).map((s) => s.id)
    const [queued] = yield* h.writer.EnqueueCondensations({
      ...base,
      leafSlotId,
      requestClass: "interactive",
      jobs: [{ level: 2, children, target: 100, eager: false }]
    })
    const later = yield* h.append("LATER TURN")
    yield* h.writer.SetNoteAudience({ ...base, slotId: later.slotId, note, agents: ["main"] })
    const job = (yield* h.writer.ClaimSummaryJob({ userId: h.userId }))!
    assert.strictEqual(job.id, queued!.id)
    const error = yield* Effect.flip(h.reader.AssembleSummary({ userId: h.userId, jobId: job.id, attempt: job.epoch }))
    assert.strictEqual(error._tag, "AssemblyFailed")
    assert.include(error.message, "audience for a condensation input changed")
  })
)

lcmTest("in-run boundaries follow only the recorded attempt and its note audience", (server) =>
  Effect.gen(function* () {
    const { h, state, note, route, ref } = yield* withSummaryNote(server)
    const source = h.rows[5]!
    const attempt = (content: string) =>
      Effect.gen(function* () {
        const rolloutId = uuidv7()
        yield* fixtureSql(h.dataDir, [
          {
            sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at)
              VALUES(?,?,'generation','completed','assistant','interactive',1,1)`,
            params: [rolloutId, h.chat.id]
          },
          {
            sql: "INSERT INTO rollout_payloads(rollout_id,transcript_json) VALUES(?,?)",
            params: [rolloutId, JSON.stringify([{ role: "rpCompaction", id: rolloutId, content, noteInputs: [note] }])]
          },
          {
            sql: `INSERT INTO stage_rollouts(chat_id,slot_id,version_id,stage_id,rollout_id,workflow_key,created_at)
              SELECT ?,?,?,'research',?,entity_id,1 FROM entity_refs WHERE id=?
              ON CONFLICT(version_id,stage_id) DO UPDATE SET rollout_id=excluded.rollout_id`,
            params: [h.chat.id, source.slotId, source.version.id, rolloutId, ref]
          }
        ])
      })
    yield* attempt("Superseded")
    yield* attempt("Recorded")
    const markers = (stage = "research") => Effect.map(state(stage), (s) => s.turnCompactions ?? [])
    assert.deepEqual(
      (yield* markers()).flatMap((t) => t.events.map((e) => e.preview)),
      ["Recorded"]
    )
    assert.isEmpty(yield* markers("critic"))
    yield* route(["main"])
    assert.isEmpty(yield* markers())
    yield* route([`${ref}/research`])
    assert.lengthOf(yield* markers(), 1)
  })
)
