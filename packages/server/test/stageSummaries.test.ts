import { inlineRequests } from "./support/inlineStage.ts"
// One persistent agent's summaries through the summary panel's reads and writes
// (spec/PERSISTENT-AGENTS.md §3, §5, §7): it starts with the chat's, a change to one of those is
// made in its own copy in its own branch, and no other history sees or loses anything. Synthetic.
import { assert } from "@effect/vitest"
import { Effect } from "effect"
import type { ForkId } from "@dreamspan/shared/chat.ts"
import { builtinModelSlot, builtinPresetSlot } from "@dreamspan/shared/builtins/slots.ts"
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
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
const setup = (server: Parameters<typeof lcmHarness>[0]) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 8, summarizer: () => ({ text: "The road runs on." }) })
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
          stage("reply", { kind: "reply", modelSlot: "main", presetSlot: "main", continuity: "per_turn" })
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
    yield* h.enqueue(0, 1)
    yield* h.drain
    const main = h.chat.currentForkId! as ForkId
    const leafSlotId = h.rows.at(-1)!.slotId
    const state = (stageId?: string, forkId = main) =>
      h.api.GetLcmState({ chatId: h.chat.id, forkId, leafSlotId, ...(stageId === undefined ? {} : { stageId }) })
    const layer = (stageId?: string, forkId = main) => Effect.map(state(stageId, forkId), (s) => s.layer)
    const text = (stageId?: string, forkId = main) =>
      Effect.map(layer(stageId, forkId), (rows) => rows.map((s) => s.content))
    return { h, main, leafSlotId, state, layer, text, ref: workflow.id }
  })

lcmTest("an agent's edit of an inherited summary is its own copy, in its branch", (server) =>
  Effect.gen(function* () {
    const { h, main, layer, text, leafSlotId } = yield* setup(server)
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
    yield* convert("research")
    assert.include(yield* text("research"), "Research read the ledger.")
    assert.deepEqual(yield* text(), ["The road runs on."])
  })
)
