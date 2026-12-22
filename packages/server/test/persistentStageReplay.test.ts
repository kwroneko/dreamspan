// What a persistent stage is sent back, and what a stopped turn of several stages carries on
// from (spec/PERSISTENT-AGENTS.md). Synthetic workflows against a fake provider.
import { assert, describe, it } from "@effect/vitest"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { type ChatId, type EntityId, NewVersion, type SlotId, type VersionId } from "@dreamspan/shared/chat.ts"
import { newChatNote } from "@dreamspan/shared/editing.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { Effect } from "effect"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { builtinModelSlot, builtinPresetSlot, slotScopeKey } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { formatModelSlotPick } from "@dreamspan/shared/workflowResolution.ts"
import {
  activeRunSummaries,
  validatedStageTranscript,
  withoutRunRequests,
  withRunRequest
} from "../src/agent/compaction.ts"
import { StepNotResumable } from "../src/agent/resume.ts"
import { scriptJournal } from "../src/agent/scriptJournal.ts"
import { backgroundCheckpoint, joinStages, planStagedResume, stagedStep } from "../src/agent/stageResume.ts"
import { sliceTranscriptStages, stageBoundaryMessage } from "../src/agent/workflowEngine.ts"
import type { ContextSnapshot } from "../src/assembler/types.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, outcome, posted, serverLayer, testConfig } from "./support/config.ts"
import { enforcingAnthropic, type AnthropicBody } from "./support/enforcingAnthropic.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { json, startMockProvider } from "./support/mockProvider.ts"

const call = (id: string, name: string, args: Record<string, unknown> = {}) =>
  ({
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: args }],
    stopReason: "toolUse",
    timestamp: 0
  }) as unknown as AgentMessage
const result = (id: string, name: string) =>
  ({
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text: "ok" }],
    isError: false,
    timestamp: 0
  }) as unknown as AgentMessage
const said = (text: string, stopReason = "stop") =>
  ({ role: "assistant", content: [{ type: "text", text }], stopReason, timestamp: 0 }) as unknown as AgentMessage
const boundary = (stageId: string, kind: "reply" | "stage" = "stage") =>
  stageBoundaryMessage({ stageId, stageName: stageId, kind })

describe("a stage's part of a turn's transcript", () => {
  it("replays original work when text compaction used private notes or the live prefix", () => {
    const summary = {
      role: "rpCompaction",
      story: true,
      from: 1,
      through: 2,
      content: "summary",
      timestamp: 0
    } as const
    for (const dependencies of [{ noteInputs: ["note"] }, { prefixBound: true as const, noteInputs: [] }, {}]) {
      const raw: AgentMessage[] = [
        { role: "rpRequest", timestamp: 0 },
        said("original"),
        { ...summary, id: "s", ...dependencies }
      ]
      const checked = validatedStageTranscript(raw, undefined)
      assert.isEmpty(activeRunSummaries(checked))
      assert.strictEqual(checked[1], raw[1])
    }
    assert.lengthOf(
      activeRunSummaries(validatedStageTranscript([{ ...summary, id: "safe", noteInputs: [] }], undefined)),
      1
    )
  })
  it("moves a summary's span with the request it's kept without", () => {
    const request = { role: "rpRequest", timestamp: 0 } as const
    const summary = { role: "rpCompaction", id: "s", from: 1, through: 3, content: "x", timestamp: 0 }
    const run = [request, call("a", "roll_dice"), result("a", "roll_dice"), summary] as unknown as Array<AgentMessage>
    const part = withoutRunRequests(run)
    assert.deepInclude(part[2] as object, { from: 0, through: 2 })
    assert.deepInclude(withRunRequest(request, part)[3] as object, { from: 1, through: 3 })
    // Already with its request: nothing moves.
    assert.deepEqual(withRunRequest(request, run), run)
  })

  it("keeps both compaction spans and the last exchange in a standalone background checkpoint", () => {
    const run: AgentMessage[] = [
      { role: "rpRequest", timestamp: 0, contract: "sidecar" },
      call("a", "edit_note"),
      result("a", "edit_note"),
      { role: "rpCompaction", id: "one", from: 1, through: 3, content: "first", timestamp: 0 },
      call("b", "edit_note"),
      result("b", "edit_note"),
      { role: "rpCompaction", id: "two", from: 4, through: 6, content: "second", timestamp: 0 },
      call("c", "read_messages"),
      result("c", "read_messages")
    ]
    assert.deepEqual(backgroundCheckpoint(JSON.stringify([...run, said("partial", "aborted")])), run)
    const withSystem = [{ role: "system", content: "Setup", timestamp: 0 }, ...run] as AgentMessage[]
    assert.deepEqual(backgroundCheckpoint(JSON.stringify(withSystem)), withSystem)
    assert.instanceOf(backgroundCheckpoint(JSON.stringify(run.slice(1))), StepNotResumable)
    assert.instanceOf(backgroundCheckpoint(JSON.stringify([...run, call("a", "edit_note")])), StepNotResumable)
  })

  it("resolves inspector and version step numbers without crossing stage boundaries or discarding a later tool", () => {
    const input = {
      transcript: JSON.stringify([
        boundary("scout"),
        call("same", "finish_stage"),
        result("same", "finish_stage"),
        boundary("plan"),
        call("same", "edit_note"),
        result("same", "edit_note"),
        call("b", "roll_dice"),
        result("b", "roll_dice"),
        said("partial", "aborted")
      ]),
      tools: () => [],
      versionId: "synthetic",
      newCallId: "edited",
      signed: false,
      edit: undefined
    }
    const local = stagedStep({ ...input, stageId: "plan", step: 1 })
    if (local instanceof StepNotResumable) return assert.fail(local.message)
    assert.strictEqual(local.stageId, "plan")
    assert.deepEqual(local.plan.keptCalls, ["same", "b"])
    assert.deepEqual(stagedStep({ ...input, step: 2 }), local)
    assert.instanceOf(stagedStep({ ...input, stageId: "scout", step: 0 }), StepNotResumable)
    assert.instanceOf(stagedStep({ ...input, stageId: "plan", step: 0 }), StepNotResumable)
  })

  const stages = [
    { id: "scout", kind: "stage" as const },
    { id: "plan", kind: "stage" as const, after: ["scout"] },
    { id: "reply", kind: "reply" as const, after: ["plan"] },
    { id: "sync", kind: "stage" as const, after: ["reply"] }
  ]

  it("keeps finished stages and carries the unfinished one on from its own steps", () => {
    const plan = planStagedResume({
      transcript: JSON.stringify([
        boundary("scout"),
        call("f", "finish_stage"),
        result("f", "finish_stage"),
        boundary("plan"),
        call("r", "roll_dice"),
        result("r", "roll_dice"),
        said("half a thou", "aborted")
      ]),
      stages,
      content: "",
      sent: ["scout", "plan"]
    })
    assert.deepEqual(
      plan.kept.map((s) => s.stageId),
      ["scout"]
    )
    assert.deepEqual(
      plan.unfinished.plan?.map((m) => m.role),
      ["assistant", "toolResult"]
    )
    assert.isFalse(plan.replied)
    assert.lengthOf(plan.cut, 1)
    assert.include(plan.keptCalls, "plan:r")
    assert.isEmpty(plan.cutCalls)
  })

  it("keeps a written reply when only a stage after it was stopped", () => {
    const plan = planStagedResume({
      transcript: JSON.stringify([boundary("sync"), call("n", "edit_note")]),
      stages,
      content: "Mira nods.",
      sent: ["reply", "sync"]
    })
    assert.isTrue(plan.replied, "a plain reply has no part of its own")
    assert.deepEqual(Object.keys(plan.unfinished), ["sync"])
    // Cut off in its text, it's written again.
    assert.isFalse(
      planStagedResume({
        transcript: JSON.stringify([boundary("reply", "reply"), said("Mira no", "aborted")]),
        stages,
        content: "Mira no",
        sent: ["reply"]
      }).replied
    )
  })
})

const stage = (overrides: Partial<WorkflowStage> & { readonly id: string; readonly name: string }): WorkflowStage => ({
  enabled: true,
  kind: "stage",
  after: [],
  blocking: true,
  modelSlot: "main",
  presetSlot: "main",
  builtinTools: [],
  toolSlots: [],
  instructions: "",
  handoffs: [],
  ...overrides
})
const workflow = (stages: ReadonlyArray<WorkflowStage>): WorkflowDoc => ({
  schema_version: WORKFLOW_SCHEMA_VERSION,
  slots: {
    models: [builtinModelSlot("main"), builtinModelSlot("agent")],
    presets: [builtinPresetSlot("main"), builtinPresetSlot("agent")],
    tools: []
  },
  stages: [...stages]
})

const DICE = "SYNTHETIC_DICE_STAGE"
const SCRIBE = "SYNTHETIC_NOTE_STAGE"
const FINISH = "SYNTHETIC_FINISH_STAGE"
const RECEIVER = "SYNTHETIC_BRIEF_RECEIVER"
/** The dice stage rolls once and sends a brief. Its recipient can be held while the inputs change. */
const setup = (doc: WorkflowDoc, receive?: (body: AnthropicBody) => Promise<void>) =>
  Effect.gen(function* () {
    const requests: Array<AnthropicBody> = []
    const control = { failAfterTool: false, text: "Mira looks up." }
    const postRequests: Array<AnthropicBody> = []
    let rolls = 0
    // Text can follow a tool's result, so this run's roll is the last call made, not the last message.
    const justCalled = (body: AnthropicBody, name: string) => {
      const last = body.messages.findLast((m) => m.role === "assistant")
      return Array.isArray(last?.content) && last.content.some((b) => b.type === "tool_use" && b.name === name)
    }
    const fake = enforcingAnthropic({
      reply: (body) => {
        if (receive && JSON.stringify(body).includes(RECEIVER))
          return { thinking: "Read the brief.", call: { name: "finish_stage", input: {} } }
        const prompt = JSON.stringify(body)
        if (prompt.includes(SCRIBE) || prompt.includes(FINISH)) {
          postRequests.push(body)
          if (prompt.includes(SCRIBE) && !justCalled(body, "write_note"))
            return {
              thinking: "Record the crossing.",
              call: {
                name: "write_note",
                input: { title: "Bridge", content: "Mira crossed.", hud: true, summary: "Crossed" }
              }
            }
          return { thinking: "Done.", call: { name: "finish_stage", input: {} } }
        }
        if (!prompt.includes(DICE)) return { thinking: "Reply thought.", text: control.text }
        requests.push(body)
        if (justCalled(body, "roll_dice"))
          return { thinking: "Done.", call: { name: "finish_stage", input: { brief: "BRIEF." } } }
        rolls++
        return {
          thinking: "Roll.",
          call: { name: "roll_dice", input: { expression: "1d20", reason: `ROLL_${rolls}` } }
        }
      }
    })
    const mock = yield* Effect.acquireRelease(
      Effect.promise(() =>
        startMockProvider(async (request, res) => {
          const body = request.body as unknown as AnthropicBody
          if (receive && JSON.stringify(body).includes(RECEIVER)) await receive(body)
          if (
            control.failAfterTool &&
            ((JSON.stringify(body).includes(DICE) && justCalled(body, "roll_dice")) ||
              (JSON.stringify(body).includes(SCRIBE) && justCalled(body, "write_note")))
          )
            return json(res, 400, {
              type: "error",
              error: { type: "invalid_request_error", message: "Synthetic failure" }
            })
          return fake.handler(request, res)
        })
      ),
      (m) => Effect.promise(() => m.close())
    )
    const api = yield* client()
    const wf = yield* api.CreateWorkflow({ label: "Synthetic", doc })
    const start = (failing = false, separate = false) => {
      control.failAfterTool = failing
      return generateReply(api, {
        connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
        modelKey: "claude-opus-5-5",
        model: { tools: true },
        content: "Look around.",
        ...(separate
          ? {
              characters: ["Wren"],
              auto: { speaker: "Mira" },
              state: [{ key: "context.per_speaker" as const, value: "separate" }]
            }
          : {}),
        before: (c) =>
          Effect.gen(function* () {
            const connection = (yield* api.ListConnections())[0]!.id
            const model = (yield* api.ListModels({ connectionId: connection, includeHidden: false }))[0]!.id
            yield* api.SetSlotModelBinding({
              scopeKey: slotScopeKey(wf.id, "builtin", "model", "agent"),
              picks: [formatModelSlotPick({ connection, model })]
            })
            yield* api.ChangeCast({
              chatId: c.id,
              forkId: c.currentForkId,
              slotId: c.activeLeafSlotId,
              change: { _tag: "Workflow", ref: wf.id }
            })
          })
      })
    }
    const userId = (yield* api.Whoami()).id as UserId
    const reader = yield* Reader
    const chainAt = (chatId: ChatId, leafSlotId: SlotId, stageId: string) =>
      reader.FindStageRolloutChain({ userId, chatId, leafSlotId, stageId })
    /** Its record at `leafSlotId`, once there are `count` on the path: a background run ends after the reply. */
    const recorded = (chatId: ChatId, leafSlotId: SlotId, count: number) =>
      Effect.gen(function* () {
        for (let i = 0; i < 1000; i++) {
          const chain = yield* chainAt(chatId, leafSlotId, "dice")
          if (chain.length >= count) return chain
          yield* Effect.sleep(20)
        }
        return yield* Effect.die(new Error("the stage's run was never recorded"))
      })
    const writer = yield* Writer
    const target = (chatId: ChatId, parentSlotId: SlotId, speakerEntityId: EntityId) =>
      Effect.gen(function* () {
        const { slotId, version } = yield* writer.AppendMessage({
          userId,
          chatId,
          parentSlotId,
          branch: false,
          commitDraft: null,
          version: new NewVersion({
            speakerEntityId,
            writer: "model",
            content: "",
            status: "generating",
            macroMode: "verbatim",
            origin: "generated"
          })
        })
        const at = { userId, chatId, slotId, versionId: version.id }
        const assemble = (
          workflowKey: string,
          stageId = "reply",
          stageContinuity: "persistent" | "per_turn" = "persistent"
        ) =>
          reader
            .AssembleContext({
              ...at,
              workflowKey,
              now: Date.now(),
              timeZone: "UTC",
              frozen: null,
              agent: {
                instructions: "Synthetic.",
                speakerCardOnly: false,
                stageId,
                stageContinuity,
                stageKind: stageId === "reply" ? "reply" : "stage",
                stagePosition: stageId === "reply" ? "reply" : "upstream"
              }
            })
            .pipe(Effect.map(({ snapshot }) => JSON.parse(snapshot) as ContextSnapshot))
        return { at, assemble }
      })
    return { api, control, requests, postRequests, start, userId, recorded, chainAt, target, writer }
  })

/** The rolls a request shows as calls the stage made. */
const rollsIn = (body: AnthropicBody) => [...new Set(JSON.stringify(body.messages).match(/ROLL_\d+/g) ?? [])]

describe("persistent stage replay", () => {
  for (const blocking of [true, false]) {
    const config = testConfig()
    it.live(
      `sends a ${blocking ? "blocking" : "background"} stage only the runs it made while persistent, in this workflow`,
      () =>
        Effect.gen(function* () {
          const dice = stage({
            id: "dice",
            name: "Dice",
            blocking,
            continuity: "persistent",
            builtinTools: ["roll_dice"],
            instructions: DICE,
            after: blocking ? [] : ["reply"],
            handoffs: blocking ? [{ to: "reply", mode: "required" }] : []
          })
          const reply = stage({ id: "reply", name: "Reply", kind: "reply", after: blocking ? ["dice"] : [] })
          const { api, requests, start, recorded } = yield* setup(workflow([dice, reply]))
          const first = yield* start()
          const chatId = first.chat.id
          const path = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
          let leaf = path.entries.at(-1)!.slotId
          const next = (count: number) =>
            Effect.gen(function* () {
              const message = yield* posted(
                api.SendMessage({ chatId, parentSlotId: leaf, branch: false, content: "And then?" })
              )
              const from = requests.length
              const answer = yield* posted(api.Generate({ chatId, parentSlotId: message.entry.slotId, branch: false }))
              yield* eventually(() => finished(first.events, answer.entry.version.id)?.status === "complete")
              leaf = answer.entry.slotId
              const chain = yield* recorded(chatId, leaf, count)
              return { body: requests[from]!, chain }
            })
          const [one] = yield* recorded(chatId, leaf, 1)
          assert.strictEqual(one!.continuity, "persistent")
          const record = (
            run: { readonly slotId: SlotId; readonly versionId: VersionId; readonly rolloutId: string },
            workflowKey: string | null,
            continuity: "per_turn" | "persistent"
          ) =>
            fixtureSql(config.dataDir, [
              {
                sql: `UPDATE stage_rollouts SET workflow_key = ?, continuity = ?
                  WHERE version_id = ? AND stage_id = 'dice' AND rollout_id = ?`,
                params: [workflowKey, continuity, run.versionId, run.rolloutId]
              }
            ])

          // Turn 1 ran per turn: making the stage persistent since doesn't bring its calls back.
          yield* record(one!, one!.workflowKey!, "per_turn")
          const two = yield* next(2)
          assert.deepEqual(rollsIn(two.body), [])

          // Persistent runs come back; the per-turn one still doesn't.
          const three = yield* next(3)
          assert.deepEqual(rollsIn(three.body), ["ROLL_2"])
          assert.strictEqual(three.chain[2]!.parentStageRolloutId, two.chain[1]!.rolloutId)

          // Another workflow's stage of the same id is another agent.
          yield* record(two.chain[1]!, "synthetic-other-workflow", "persistent")
          const four = yield* next(4)
          assert.deepEqual(rollsIn(four.body), ["ROLL_3"])

          // The browser keeps original calls inspectable, without attributing another
          // workflow's work (or an unknown legacy record) to today's persistent agent.
          yield* record(four.chain[3]!, null, "persistent")
          const agents = yield* api.ListHistoryAgents({ chatId })
          const listed = agents.find((a) => a.stageId === "dice")!
          assert.strictEqual(listed.persistentFrom?.slotId, three.chain[2]!.slotId)
          assert.strictEqual(listed.last?.slotId, three.chain[2]!.slotId)
          const page = yield* api.ReadAgentHistory({ chatId, stageId: "dice", range: { _tag: "Bottom" } })
          const runs = page.turns.filter((t) => t.run !== null)
          assert.deepEqual(
            runs.map((t) => !!t.run?.historicalOnly),
            [false, true, false, true]
          )
          const past = runs[1]!
          const tool = past.events.find((e) => e.kind === "tool")!
          const detail = yield* api.ReadAgentHistoryEvent({
            chatId,
            stageId: "dice",
            slotId: past.slotId,
            versionId: past.versionId,
            rolloutId: past.run!.rolloutId,
            eventId: tool.id
          })
          assert.include(detail.args, "ROLL_2")
        }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    )
  }

  it.live("only the pinned background attempt can replace the selected run and its entire set of briefs", () =>
    Effect.gen(function* () {
      const { api, start, userId } = yield* setup(workflow([stage({ id: "reply", name: "Reply", kind: "reply" })]))
      const first = yield* start()
      const reader = yield* Reader
      const writer = yield* Writer
      const versionId = first.version.id
      const material = reader.SplitSwipeMaterial({ userId, versionId })
      const root = yield* material
      const { chatId, slotId } = root
      const stageId = "ledger"
      const scope = { userId, chatId, stageId, leafSlotId: slotId }
      const launch = Effect.gen(function* () {
        const rolloutId = uuidv7()
        const pinned = yield* writer.PinStageRun({
          userId,
          chatId,
          forkId: null,
          slotId,
          versionId,
          leafSlotId: first.sent.slotId,
          stageId,
          rolloutId,
          workflowKey: "synthetic",
          continuity: "persistent"
        })
        assert.isTrue(pinned)
        yield* writer.StartSidecarRollout({
          userId,
          parentRolloutId: root.rolloutId,
          rolloutId,
          connectionId: first.connection.id,
          modelId: first.model.id,
          snapshot: JSON.stringify({ sidecar: { versionId, stageId } }),
          mode: "default",
          versionId,
          stageId
        })
        return rolloutId
      })
      const finish = (rolloutId: string, ...briefs: string[]) =>
        writer.FinishRollout({
          userId,
          rolloutId,
          versionId,
          status: "completed",
          error: null,
          stage: {
            stageId,
            historyStart: null,
            reminders: briefs.map((content, i) => ({
              kind: "stage_handoff" as const,
              dedupeKey: `handoff:source${i}->ledger`,
              content
            }))
          }
        })
      const check = (expected: string, ...briefs: string[]) =>
        Effect.gen(function* () {
          const selected = (yield* material).sidecars?.filter((s) => s.selected)
          assert.deepEqual(
            selected?.map((s) => s.rolloutId),
            [expected]
          )
          assert.deepEqual(
            (yield* reader.FindStageRolloutChain(scope)).map((r) => r.rolloutId),
            [expected]
          )
          const reminders = yield* reader.ListTurnReminders(scope)
          assert.deepEqual(
            reminders.filter((r) => r.versionId === versionId).map((r) => r.content),
            briefs
          )
          const page = yield* api.ReadAgentHistory({ chatId, stageId, range: { _tag: "Bottom" } })
          const turn = page.turns.at(-1)!
          const latest = turn.attempts.at(-1)!
          assert.strictEqual(turn.run?.rolloutId, latest.status === "running" ? latest.rolloutId : expected)
          assert.deepEqual(
            turn.attempts.filter((a) => a.selected).map((a) => a.rolloutId),
            [expected]
          )
        })

      const original = yield* launch
      assert.isTrue(yield* finish(original, "old", "obsolete"))
      const late = yield* launch
      const replacement = yield* launch
      yield* check(original, "old", "obsolete")
      assert.isTrue(yield* finish(replacement, "new"))
      assert.isFalse(yield* finish(late, "must never return"))
      yield* check(replacement, "new")

      const cancelled = yield* launch
      yield* writer.ReleaseStageRun({ userId, rolloutId: cancelled })
      assert.isFalse(yield* finish(cancelled, "cancelled"))
      yield* check(replacement, "new")

      // Even the newest attempt is stale if an input changed after launch.
      const stale = yield* launch
      yield* writer.RecordTurnReminders({
        userId,
        chatId,
        slotId: first.sent.slotId,
        versionId: first.sent.version.id,
        stageId,
        reminders: [{ kind: "lore", content: "changed input" }]
      })
      assert.isFalse(yield* finish(stale, "stale"))
      yield* check(replacement, "new")
      const empty = yield* launch
      assert.isTrue(yield* finish(empty))
      yield* check(empty)
      assert.deepEqual(
        (yield* reader.ListTurnReminders(scope)).map((r) => r.content),
        ["changed input"]
      )

      // Continue inherits exactly one child. A new manual run starts on the new parent
      // while the carried attempt is still selected, and can stop without replacing it.
      const path = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 1 })
      const continued = yield* api.ContinueVersion({ versionId, expectedRowVersion: path.entries[0]!.rowVersion })
      const local = continued.version.id
      yield* eventually(() => finished(first.events, local)?.status === "complete")
      const parent = yield* reader.SplitSwipeMaterial({ userId, versionId: local })
      const live = uuidv7()
      yield* writer.StartSidecarRollout({
        userId,
        parentRolloutId: parent.rolloutId,
        rolloutId: live,
        connectionId: first.connection.id,
        modelId: first.model.id,
        snapshot: JSON.stringify({ sidecar: { versionId: local, stageId } }),
        mode: "default",
        versionId: local,
        stageId
      })
      const at = { chatId, slotId, stageId, versionId: local }
      const page = yield* api.ReadAgentHistory({ chatId, stageId, range: { _tag: "Bottom" } })
      const turn = page.turns.at(-1)!
      assert.strictEqual(turn.run?.rolloutId, live)
      assert.deepEqual(
        turn.attempts.filter((a) => a.versionId === local).map((a) => [a.rolloutId, a.selected]),
        [
          [empty, true],
          [live, false]
        ]
      )
      const selected = yield* api.ReadAgentHistoryTurn({ ...at, rolloutId: empty })
      assert.strictEqual(selected.run?.rolloutId, empty)
      assert.isFalse(selected.run?.hasRequest)
      assert.strictEqual(yield* outcome(api.ReadAgentHistoryTurn({ ...at, rolloutId: original })), "NotFound")
      yield* writer.FinishRollout({ userId, versionId: local, rolloutId: live, status: "stopped", error: null })
      assert.strictEqual((yield* api.ReadAgentHistoryTurn(at)).run?.rolloutId, empty)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("keeps the original stages across Continue and pins their private work only for their viewer", () =>
    Effect.gen(function* () {
      const doc = workflow([
        stage({
          id: "dice",
          name: "Dice",
          continuity: "persistent",
          builtinTools: ["roll_dice"],
          instructions: DICE,
          handoffs: [{ to: "reply", mode: "required" }]
        }),
        stage({ id: "reply", name: "Reply", kind: "reply", after: ["dice"], continuity: "persistent" })
      ])
      const { api, control, start, chainAt, target, writer, userId } = yield* setup(doc)
      const first = yield* start(false, true)
      const chatId = first.chat.id
      const path = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
      const original = path.entries.at(-1)!
      const slotId = original.slotId
      const [dice] = yield* chainAt(chatId, slotId, "dice")
      const [reply] = yield* chainAt(chatId, slotId, "")
      const key = reply!.workflowKey!
      yield* writer.RecordTurnReminders({
        userId,
        chatId,
        slotId,
        versionId: original.version.id,
        stageId: "dice",
        reminders: [{ kind: "custom", content: "PRIVATE_CUE" }]
      })
      control.text = " Then she waves."
      const continued = yield* api.ContinueVersion({
        versionId: original.version.id,
        expectedRowVersion: original.rowVersion
      })
      yield* eventually(() => finished(first.events, continued.version.id)?.status === "complete")
      const prose = finished(first.events, continued.version.id)!.content
      assert.include(prose, "Then she waves.")
      const serialized = JSON.stringify(prose).slice(1, -1)
      for (const [stageId, run] of [
        ["dice", dice],
        ["", reply]
      ] as const) {
        const chain = yield* chainAt(chatId, slotId, stageId)
        assert.lengthOf(chain, 1)
        assert.strictEqual(chain[0]!.versionId, continued.version.id)
        assert.strictEqual(chain[0]!.rolloutId, run!.rolloutId)
      }
      const history = (snap: ContextSnapshot) =>
        JSON.stringify(
          snap.sources!.history.flatMap((w) => w.entries).find((e) => e.versionId === continued.version.id)
        )
      const other = yield* target(chatId, slotId, first.characters[0]!.entityId)
      const otherDice = yield* other.assemble(key, "dice")
      const otherReply = yield* other.assemble(key)
      assert.include(JSON.stringify(otherReply.request), serialized)
      assert.notInclude(history(otherDice), "ROLL_1")
      assert.notInclude(history(otherDice), "PRIVATE_CUE")
      assert.notInclude(history(otherReply), "BRIEF.")
      assert.notInclude(history(otherReply), "workshopHistory")
      yield* writer.SaveGeneration({
        userId,
        versionId: other.at.versionId,
        content: "Wren waits.",
        status: "complete",
        error: null
      })
      const own = yield* target(chatId, other.at.slotId, first.mira.entityId)
      const ownDice = yield* own.assemble(key, "dice")
      const ownReply = yield* own.assemble(key)
      assert.include(history(ownDice), "ROLL_1")
      assert.include(history(ownDice), "PRIVATE_CUE")
      assert.include(history(ownReply), "BRIEF.")
      assert.include(JSON.stringify(ownReply.request), serialized)
      assert.notInclude(history(yield* own.assemble(key, "reply", "per_turn")), "BRIEF.")
      assert.notInclude(history(yield* own.assemble("unrelated", "dice")), "PRIVATE_CUE")

      // The continued version points back to Dice's combined run. Two boundaries in
      // that part leave the story cursor alone and link to that exact attempt.
      yield* writer.AddStateEvent({
        userId,
        chatId,
        slotId: null,
        versionId: null,
        scope: null,
        data: { key: "lcm.settings", value: { enabled: true } }
      })
      const { ref } = yield* writer.CreateEntity({
        userId,
        kind: "note",
        label: "Ledger",
        subtitle: "",
        doc: { ...newChatNote(chatId, "Ledger"), content: "A private fact" } as never,
        schemaVersion: 1,
        origin: "user",
        sourcePath: null
      })
      const marker = (id: string, content: string, from: number) => ({
        role: "rpCompaction",
        id,
        content,
        from,
        through: from + 1,
        story: true,
        timestamp: 0
      })
      yield* writer.SaveRolloutTranscript({
        userId,
        rolloutId: dice!.rolloutId,
        steps: 0,
        transcript: JSON.stringify([
          boundary("dice"),
          said("Original"),
          { ...marker("one", "First", 0), noteInputs: [ref.entityId] },
          said("More"),
          { ...marker("two", "", 2), noteInputs: [], nativeCompaction: { payloadJson: "OPAQUE" } },
          boundary("reply", "reply"),
          said("Writer"),
          marker("writer", "Writer only", 0)
        ])
      })
      const at = { chatId, leafSlotId: slotId, stageId: "dice", viewer: first.mira.entityId }
      const state = yield* api.GetLcmState(at)
      assert.strictEqual(state.cursorDepth, -1)
      assert.isEmpty(state.layer)
      assert.lengthOf(state.turnCompactions!, 1)
      const turn = state.turnCompactions![0]!
      assert.strictEqual(turn.versionId, continued.version.id)
      assert.strictEqual(turn.rolloutId, dice!.rolloutId)
      assert.deepEqual(turn.events, [
        { id: "run:one", preview: "First" },
        { id: "run:two", preview: "" }
      ])
      assert.isEmpty((yield* api.GetLcmState({ ...at, viewer: first.characters[0]!.entityId })).turnCompactions!)
      const attempt = { chatId, slotId, stageId: "dice", versionId: turn.versionId, rolloutId: turn.rolloutId }
      const event = { ...attempt, eventId: turn.events[0]!.id }
      const viewer = first.mira.entityId
      const otherViewer = first.characters[0]!.entityId
      assert.strictEqual((yield* api.ReadAgentHistoryEvent({ ...event, viewer })).text, "First")
      assert.strictEqual((yield* api.ReadAgentHistoryEvent(event)).text, "")
      assert.strictEqual((yield* api.ReadAgentHistoryEvent({ ...event, viewer: otherViewer })).text, "")
      const past = yield* api.ReadAgentHistoryTurn({ ...attempt, viewer: otherViewer })
      assert.isTrue(past.run?.historicalOnly)
      assert.isTrue(past.events.find((e) => e.id === event.eventId)?.compaction?.opaque)
      assert.isFalse(past.events.some((e) => e.compacted))
      const otherAgents = yield* api.ListHistoryAgents({ chatId, viewer: otherViewer })
      assert.isNull(otherAgents.find((a) => a.stageId === "dice")!.persistentFrom)

      const later = { userId, chatId, slotId: other.at.slotId, versionId: null, scope: null }
      yield* writer.AddStateEvent({
        ...later,
        data: { key: "note.audience", value: { note: ref.entityId, agents: ["main"] } }
      })
      const page = yield* api.ReadAgentHistory({ chatId, viewer, stageId: "dice", range: { _tag: "Bottom" } })
      const restricted = page.turns.find((t) => t.slotId === slotId)!
      assert.isTrue(restricted.events.find((e) => e.id === event.eventId)?.compaction?.opaque)
      assert.isFalse(restricted.events.some((e) => e.compacted))
      assert.strictEqual((yield* api.ReadAgentHistoryEvent({ ...event, viewer })).text, "")

      // Restore note access and switch to a different workflow with identical stage ids.
      yield* writer.AddStateEvent({
        ...later,
        data: { key: "note.audience", value: { note: ref.entityId, agents: null } }
      })
      assert.strictEqual((yield* api.ReadAgentHistoryEvent({ ...event, viewer })).text, "First")
      const otherWorkflow = yield* api.CreateWorkflow({ label: "Other dice", doc })
      yield* writer.AddStateEvent({ ...later, data: { key: "workflow.binding", value: { ref: otherWorkflow.id } } })
      const historical = yield* api.ReadAgentHistoryTurn({ ...attempt, viewer })
      assert.isTrue(historical.run?.historicalOnly)
      assert.isTrue(historical.events.find((e) => e.id === event.eventId)?.compaction?.opaque)
      assert.strictEqual((yield* api.ReadAgentHistoryEvent({ ...event, viewer })).text, "")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("proves an old Writer from its frozen continuity and pinned binding, never from today's workflow", () =>
    Effect.gen(function* () {
      const { start, chainAt, target, writer } = yield* setup(
        workflow([stage({ id: "reply", name: "Reply", kind: "reply", continuity: "persistent" })])
      )
      const first = yield* start()
      const chatId = first.chat.id
      const [reply] = yield* chainAt(chatId, first.version.slotId, "")
      const key = reply!.workflowKey!
      let parent = first.version.slotId
      for (const marker of ["PROVEN_WRITER", "PER_TURN", "UNKNOWN_WORKFLOW"]) {
        const { at, assemble } = yield* target(chatId, parent, first.mira.entityId)
        const snap = yield* assemble(key, "reply", marker === "PER_TURN" ? "per_turn" : "persistent")
        const rolloutId = uuidv7()
        yield* writer.StartRollout({
          ...at,
          rolloutId,
          leafSlotId: parent,
          connectionId: first.connection.id,
          modelId: first.model.id,
          snapshot: JSON.stringify(marker === "UNKNOWN_WORKFLOW" ? { ...snap, sources: undefined } : snap),
          transcript: JSON.stringify([call(marker, "roll_dice"), result(marker, "roll_dice"), said("A nod.")]),
          issues: [],
          variables: [],
          frozenMessages: []
        })
        const identity = { userId: at.userId, versionId: at.versionId, error: null }
        yield* writer.SaveGeneration({ ...identity, content: "A nod.", status: "complete" })
        yield* writer.FinishRollout({ ...identity, rolloutId, status: "completed" })
        parent = at.slotId
      }
      const next = yield* target(chatId, parent, first.mira.entityId)
      const history = JSON.stringify((yield* next.assemble(key)).sources!.history)
      assert.include(history, "PROVEN_WRITER")
      assert.notInclude(history, "PER_TURN")
      assert.notInclude(history, "UNKNOWN_WORKFLOW")
      assert.notInclude(JSON.stringify((yield* next.assemble("unrelated")).sources!.history), "PROVEN_WRITER")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  for (const change of ["preceding input", "same-turn source"] as const)
    it.live(`rejects a first background completion and its Resume after replacing its ${change}`, () =>
      Effect.gen(function* () {
        const held = Promise.withResolvers<void>()
        const received: AnthropicBody[] = []
        const { api, start, userId, writer, chainAt } = yield* setup(
          workflow([
            stage({ id: "reply", name: "Reply", kind: "reply" }),
            stage({
              id: "dice",
              name: "Dice",
              after: ["reply"],
              blocking: false,
              builtinTools: ["roll_dice"],
              instructions: DICE,
              handoffs: [{ to: "ledger", mode: "required" }]
            }),
            stage({
              id: "ledger",
              name: "Ledger",
              after: ["dice"],
              blocking: false,
              trigger: "manual",
              continuity: "persistent",
              instructions: RECEIVER
            })
          ]),
          (body) => {
            received.push(body)
            return held.promise
          }
        )
        const first = yield* start()
        const reader = yield* Reader
        const { id: versionId, slotId } = first.version
        const chatId = first.chat.id
        const done = (stageId: string, count: number) =>
          eventually(
            () =>
              first.events.filter(
                (e) => e._tag === "Sidecar" && e.versionId === versionId && e.stageId === stageId && e.status === "done"
              ).length === count
          )
        yield* done("dice", 1)
        yield* api.RunSidecar({ versionId, stageId: "ledger" })
        yield* eventually(() => received.length === 1)
        assert.include(JSON.stringify(received[0]), "BRIEF.")
        if (change === "preceding input") {
          yield* writer.RecordTurnReminders({
            userId,
            chatId,
            slotId: first.sent.slotId,
            versionId: first.sent.version.id,
            stageId: "ledger",
            reminders: [{ kind: "lore", content: "Changed while reading the brief." }]
          })
        } else {
          // Even identical brief text comes from a different selected attempt.
          const [original] = yield* chainAt(chatId, slotId, "dice")
          yield* api.RunSidecar({ versionId, stageId: "dice" })
          yield* done("dice", 2)
          // A launch still holding the old brief cannot supersede the in-flight claim either.
          const pinned = yield* writer.PinStageRun({
            userId,
            chatId,
            forkId: null,
            slotId,
            versionId,
            leafSlotId: first.sent.slotId,
            stageId: "ledger",
            rolloutId: uuidv7(),
            workflowKey: original!.workflowKey!,
            continuity: "persistent",
            sources: [{ stageId: "dice", rolloutId: original!.rolloutId }]
          })
          assert.isFalse(pinned)
        }
        held.resolve()
        yield* eventually(() =>
          first.events.some(
            (e) => e._tag === "Sidecar" && e.versionId === versionId && e.stageId === "ledger" && e.status === "stopped"
          )
        )
        const material = yield* reader.SplitSwipeMaterial({ userId, versionId })
        const rejected = material.sidecars!.find((s) => s.stageId === "ledger")!
        assert.include(rejected.transcript!, "finish_stage")
        assert.strictEqual(rejected.status, "discarded")
        assert.isFalse(rejected.selected)
        assert.deepEqual(yield* chainAt(chatId, slotId, "ledger"), [])
        const { entry } = yield* reader.GetSlot({ userId, slotId })
        const refused = yield* Effect.flip(api.ResumeVersion({ versionId, expectedRowVersion: entry.rowVersion }))
        assert.strictEqual(refused._tag, "NotResumable")
        assert.lengthOf(received, 1)
        // A fresh run still claims the recipient and publishes the new selection.
        yield* api.RunSidecar({ versionId, stageId: "ledger" })
        yield* done("ledger", 1)
        assert.lengthOf(received, 2)
        const [fresh] = yield* chainAt(chatId, slotId, "ledger")
        assert.notStrictEqual(fresh!.rolloutId, rejected.rolloutId)
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
    )

  for (const answered of [false, true])
    it.live(`keeps a recovered Writer send (result saved: ${answered}) through the next stage's flush`, () =>
      Effect.gen(function* () {
        const { api, requests, postRequests, start, userId, writer } = yield* setup(
          workflow([
            stage({ id: "reply", name: "Writer", kind: "reply", builtinTools: ["roll_dice"], instructions: DICE }),
            stage({ id: "post", name: "Post", after: ["reply"], instructions: FINISH })
          ])
        )
        const reader = yield* Reader
        const first = yield* start(true)
        assert.strictEqual(first.version.status, "failed")
        const versionId = first.version.id
        const source = yield* reader.SplitSwipeMaterial({ userId, versionId })
        const messages = JSON.parse(source.transcript!) as Array<AgentMessage>
        const rolled = messages.findIndex((m) => m.role === "toolResult" && m.toolName === "roll_dice")
        assert.isAtLeast(rolled, 0)
        // Process death just before or just after the terminal result, before saving the version body.
        yield* writer.SaveRolloutTranscript({
          userId,
          rolloutId: source.rolloutId,
          transcript: JSON.stringify([
            ...messages.slice(0, rolled + 1),
            call("send", "send_message", { message: "Mira crossed." }),
            ...(answered ? [result("send", "send_message")] : [])
          ]),
          steps: 1
        })
        const { entry } = yield* reader.GetSlot({ userId, slotId: first.version.slotId })
        const resumed = yield* api.ResumeVersion({ versionId, expectedRowVersion: entry.rowVersion })
        yield* eventually(() => finished(first.events, resumed.version.id)?.status === "complete")
        assert.strictEqual(finished(first.events, resumed.version.id)!.content, "Mira crossed.")
        assert.lengthOf(requests, 1)
        assert.lengthOf(postRequests, 1)
        const after = yield* reader.SplitSwipeMaterial({ userId, versionId: resumed.version.id })
        const parts = sliceTranscriptStages(JSON.parse(after.transcript!))
        assert.deepEqual(
          parts.map((s) => s.stageId),
          ["reply", "post"]
        )
        assert.deepEqual(JSON.parse(after.sentContext!).stages.reply, JSON.parse(source.sentContext!).stages.reply)
        assert.deepEqual(
          parts[0]!.messages.flatMap((m) => (m.role === "toolResult" ? [m.toolName] : [])),
          ["roll_dice", "send_message"]
        )
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
    )

  it.live("recovers a failed parallel stage's note without repeating its write, sibling or later wave", () =>
    Effect.gen(function* () {
      const { api, control, postRequests, start, userId, writer } = yield* setup(
        workflow([
          stage({ id: "reply", name: "Writer", kind: "reply" }),
          stage({
            id: "scribe",
            name: "Scribe",
            after: ["reply"],
            builtinTools: ["write_note"],
            instructions: SCRIBE
          }),
          stage({ id: "peer", name: "Peer", after: ["reply"], instructions: FINISH }),
          stage({ id: "later", name: "Later", after: ["peer"], instructions: FINISH })
        ])
      )
      const reader = yield* Reader
      const first = yield* start(true)
      assert.strictEqual(first.version.status, "complete")
      const versionId = first.version.id
      const { entry } = yield* reader.GetSlot({ userId, slotId: first.version.slotId })
      assert.strictEqual(entry.version.stages?.find((s) => s.id === "scribe")?.status, "failed")
      assert.lengthOf(postRequests, 3)
      const source = yield* reader.SplitSwipeMaterial({ userId, versionId })
      const parts = sliceTranscriptStages(JSON.parse(source.transcript!))
      assert.deepEqual(
        parts.map((s) => s.stageId),
        ["scribe", "peer", "later"]
      )
      const scribe = parts[0]!
      const index = scribe.messages.findIndex((m) => m.role === "toolResult" && m.toolName === "write_note")
      const note = scribe.messages[index]
      if (note?.role !== "toolResult") return assert.fail("Missing synthetic note")
      assert.isFalse(note.isError)
      const resume = { versionId, expectedRowVersion: entry.rowVersion }
      const replace = (saved: typeof parts) =>
        writer.SaveRolloutTranscript({
          userId,
          rolloutId: source.rolloutId,
          transcript: JSON.stringify(joinStages(saved)),
          steps: 3
        })
      // Older turns could lose the entire failed segment. Never guess what actions it took.
      yield* replace(parts.slice(1))
      assert.strictEqual((yield* Effect.flip(api.ResumeVersion(resume)))._tag, "NotResumable")
      yield* replace([{ ...scribe, messages: [call("unknown", "write_note")] }, ...parts.slice(1)])
      assert.strictEqual((yield* Effect.flip(api.ResumeVersion(resume)))._tag, "NotResumable")
      // Losing only the result is recoverable from the stage-scoped receipt.
      yield* replace([{ ...scribe, messages: scribe.messages.slice(0, index) }, ...parts.slice(1)])
      control.failAfterTool = false
      const resumed = yield* api.ResumeVersion(resume)
      yield* eventually(() => finished(first.events, resumed.version.id)?.status === "complete")
      assert.strictEqual(finished(first.events, resumed.version.id)!.content, first.version.content)
      assert.lengthOf(postRequests, 4)
      assert.include(JSON.stringify(postRequests[3]!.messages), "Wrote HUD note")
      const after = yield* reader.SplitSwipeMaterial({ userId, versionId: resumed.version.id })
      const recovered = sliceTranscriptStages(JSON.parse(after.transcript!))
      assert.deepEqual(
        recovered.map((s) => s.stageId),
        ["scribe", "peer", "later"]
      )
      assert.deepEqual(recovered.slice(1), parts.slice(1))
      assert.deepEqual(
        recovered[0]!.messages.flatMap((m) => (m.role === "toolResult" ? [m.toolName] : [])),
        ["write_note", "finish_stage"]
      )
      const cast = yield* api.GetCast({
        chatId: first.chat.id,
        forkId: first.chat.currentForkId,
        slotId: first.version.slotId
      })
      assert.deepEqual(
        cast.hudNotes?.map((n) => n.summary),
        ["Crossed"]
      )
      const done = yield* reader.GetSlot({ userId, slotId: first.version.slotId })
      assert.strictEqual(done.entry.version.stages?.find((s) => s.id === "scribe")?.status, "done")
      const again = yield* Effect.flip(
        api.ResumeVersion({ versionId: resumed.version.id, expectedRowVersion: done.entry.rowVersion })
      )
      assert.strictEqual(again._tag, "NotResumable")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("carries on a stage stopped inside a script: closed with what it did, or started once more", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const { api, control, postRequests, start, userId, writer } = yield* setup(
        workflow([
          stage({ id: "reply", name: "Writer", kind: "reply" }),
          stage({
            id: "scribe",
            name: "Scribe",
            after: ["reply"],
            builtinTools: ["write_note"],
            instructions: SCRIBE
          })
        ])
      )
      const reader = yield* Reader
      for (const used of [true, false]) {
        const first = yield* start(true)
        const versionId = first.version.id
        const source = yield* reader.SplitSwipeMaterial({ userId, versionId })
        const [scribe] = sliceTranscriptStages(JSON.parse(source.transcript!))
        assert.strictEqual(scribe!.stageId, "scribe")
        const turn = scribe!.messages.find((m) => m.role === "assistant")!
        const setStatus = (status: string) =>
          fixtureSql(config.dataDir, [
            { sql: "UPDATE rollouts SET status=? WHERE id=?", params: [status, source.rolloutId] }
          ])
        const [was] = yield* fixtureSql(config.dataDir, [
          { sql: "SELECT status FROM rollouts WHERE id=?", params: [source.rolloutId] }
        ])
        // The server went away while the stage's script ran, in one case after it had called a tool.
        yield* setStatus("running")
        const journal = scriptJournal({ reader, writer, userId, rolloutId: source.rolloutId, scope: "scribe" })
        const began = yield* journal.start("script", "return 1")
        if (used) {
          const { callId } = yield* journal.issue(began.scriptId!, { tool: "send", recovery: "external", args: {} })
          yield* journal.dispatch(began.scriptId!, callId)
        }
        yield* setStatus(was![0]!["status"] as string)
        yield* writer.SaveRolloutTranscript({
          userId,
          rolloutId: source.rolloutId,
          transcript: JSON.stringify(
            joinStages([{ ...scribe!, messages: [{ ...turn, ...call("script", "run_js") } as AgentMessage] }])
          ),
          steps: 1
        })
        const { entry } = yield* reader.GetSlot({ userId, slotId: first.version.slotId })
        control.failAfterTool = false
        const before = postRequests.length
        const resumed = yield* api.ResumeVersion({ versionId, expectedRowVersion: entry.rowVersion })
        yield* eventually(() => finished(first.events, resumed.version.id)?.status === "complete")
        assert.isAbove(postRequests.length, before)
        const after = yield* reader.SplitSwipeMaterial({ userId, versionId: resumed.version.id })
        const kept = yield* reader.RolloutScripts({ userId, rolloutId: after.rolloutId })
        const sent = JSON.stringify(postRequests[before]!.messages)
        const receipt = yield* reader.RolloutToolReceipt({
          userId,
          rolloutId: after.rolloutId,
          toolCallId: "scribe:script"
        })
        if (used) {
          assert.deepEqual(
            kept.map((s) => [s.scope, s.status, s.calls.map((c) => c.status)]),
            [["scribe", "interrupted", ["unknown"]]]
          )
          assert.isTrue(receipt!.isError)
          assert.include(sent, JSON.stringify(receipt!.text).slice(1, -1))
        } else {
          assert.deepEqual(
            kept.map((s) => [s.scope, s.restartable, s.calls.length]),
            [["scribe", true, 0]]
          )
          // No session runs scripts yet, so the call was answered as a tool the stage doesn't have.
          assert.include(sent, "run_js")
          assert.isNull(receipt)
        }
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("carries on a failed background after the Writer finished, resolving a committed call from its receipt", () =>
    Effect.gen(function* () {
      const { api, control, requests, start, userId, recorded } = yield* setup(
        workflow([
          stage({ id: "reply", name: "Reply", kind: "reply" }),
          stage({
            id: "dice",
            name: "Dice",
            after: ["reply"],
            blocking: false,
            continuity: "persistent",
            builtinTools: ["roll_dice"],
            instructions: DICE
          })
        ])
      )
      const reader = yield* Reader
      const writer = yield* Writer
      const first = yield* start(true)
      const versionId = first.version.id
      assert.strictEqual(first.version.status, "complete")
      yield* eventually(() =>
        first.events.some((e) => e._tag === "Sidecar" && e.versionId === versionId && e.status === "failed")
      )
      const source = yield* reader.SplitSwipeMaterial({ userId, versionId })
      const bg = source.sidecars![0]!
      const messages = JSON.parse(bg.transcript!) as Array<AgentMessage>
      const index = messages.findIndex((m) => m.role === "toolResult" && m.toolName === "roll_dice")
      const roll = messages[index]
      if (roll?.role !== "toolResult") return assert.fail("Missing synthetic roll")
      // A crash between committing a tool's effect and saving the result leaves only its call.
      yield* writer.SaveRolloutTranscript({
        userId,
        rolloutId: bg.rolloutId,
        transcript: JSON.stringify(messages.slice(0, index)),
        steps: 1
      })
      const { entry } = yield* reader.GetSlot({ userId, slotId: first.version.slotId })
      const resume = { versionId, expectedRowVersion: entry.rowVersion }
      const unsafe = yield* Effect.flip(api.ResumeVersion(resume))
      assert.strictEqual(unsafe._tag, "NotResumable")
      const saved = yield* Effect.flip(api.ResumeVersion({ ...resume, saved: true }))
      assert.strictEqual(saved._tag, "NotResumable")
      yield* writer.RecordRolloutEffects({
        userId,
        rolloutId: bg.rolloutId,
        toolCallId: roll.toolCallId,
        result: "COMMITTED_ROLL"
      })
      control.failAfterTool = false
      const resumed = yield* api.ResumeVersion(resume)
      yield* eventually(() => finished(first.events, resumed.version.id)?.status === "complete")
      const [recovered] = yield* recorded(first.chat.id, first.version.slotId, 1)
      assert.strictEqual(recovered!.versionId, resumed.version.id)
      assert.notStrictEqual(recovered!.rolloutId, bg.rolloutId)
      assert.strictEqual(finished(first.events, resumed.version.id)!.content, first.version.content)
      assert.lengthOf(requests, 2)
      assert.deepEqual(rollsIn(requests[1]!), ["ROLL_1"])
      assert.include(JSON.stringify(requests[1]!.messages), "COMMITTED_ROLL")
      const after = yield* reader.SplitSwipeMaterial({ userId, versionId: resumed.version.id })
      assert.lengthOf(after.sidecars!, 1)
      assert.isTrue(after.sidecars![0]!.selected)
      assert.strictEqual(
        yield* reader.RolloutReceipt({ userId, rolloutId: recovered!.rolloutId, toolCallId: roll.toolCallId }),
        "COMMITTED_ROLL"
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  for (const fromStep of [false, true])
    it.live(`resumes a stopped turn from the stage's own ${fromStep ? "chosen step" : "checkpoint"}`, () =>
      Effect.gen(function* () {
        const { api, control, requests, start } = yield* setup(
          workflow([
            stage({
              id: "dice",
              name: "Dice",
              continuity: "persistent",
              builtinTools: ["roll_dice"],
              instructions: DICE,
              handoffs: [{ to: "reply", mode: "required" }]
            }),
            stage({ id: "reply", name: "Reply", kind: "reply", after: ["dice"] })
          ])
        )
        const failed = yield* start(true)
        const chatId = failed.chat.id
        const path = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        const stopped = path.entries.at(-1)!
        assert.strictEqual(stopped.version.status, "failed")
        assert.lengthOf(requests, 1)

        control.failAfterTool = false
        const at = { versionId: stopped.version.id, expectedRowVersion: stopped.rowVersion }
        const roll = (yield* api.GetRolloutSteps({ versionId: at.versionId })).findIndex(
          (s) => s.kind === "tool" && s.tool === "roll_dice"
        )
        assert.isAtLeast(roll, 0)
        const resumed = yield* fromStep
          ? api.ResumeFromStep({ ...at, stageId: "dice", step: roll })
          : api.ResumeVersion(at)
        yield* eventually(() => finished(failed.events, resumed.version.id)?.status === "complete")
        assert.lengthOf(requests, 2, "the roll isn't made again")
        assert.deepEqual(rollsIn(requests[1]!), ["ROLL_1"])
        assert.include(finished(failed.events, resumed.version.id)!.content, "Mira looks up.")
        const steps = yield* api.GetRolloutSteps({ versionId: resumed.version.id })
        assert.lengthOf(
          steps.filter((s) => s.kind === "tool" && s.tool === "roll_dice"),
          1
        )
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
    )
})
