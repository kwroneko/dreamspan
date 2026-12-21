// Phase 3: Multi-Stage Persistent Workflow Agents — per-stage continuity/context/thinking
// isolation, stage_rollouts chaining, persisted <stage_handoff> briefs for append-only targets,
// deterministic targetEpochBriefs for per_turn upstream stages, pin_context producer/consumer
// gating across mixed stages, and per-stage Thinking Health reporting in CacheWarmth.
import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { lcmServer } from "./support/lcmHarness.ts"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { DEFAULT_PRESET_REF, getBuiltinPreset } from "@dreamspan/shared/builtins/presets.ts"
import { builtinModelSlot, builtinPresetSlot, slotScopeKey } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { formatModelSlotPick } from "@dreamspan/shared/workflowResolution.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { enforcingAnthropic, type AnthropicBody } from "./support/enforcingAnthropic.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { startMockProvider } from "./support/mockProvider.ts"

const defaultPresetDoc = getBuiltinPreset(DEFAULT_PRESET_REF)!.doc

const makeStage = (
  overrides: Partial<WorkflowStage> & { readonly id: string; readonly name: string }
): WorkflowStage => ({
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
  ...overrides
})

const makeReplyStage = (overrides: Partial<WorkflowStage> = {}): WorkflowStage => ({
  id: "reply",
  name: "Reply",
  enabled: true,
  kind: "reply",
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

const allThinkingTexts = (body: AnthropicBody): Array<string> =>
  body.messages.flatMap((m) =>
    m.role === "assistant" && Array.isArray(m.content)
      ? (m.content as Array<{ type: string; thinking?: string }>).flatMap((b) =>
          b.type === "thinking" ? [b.thinking ?? ""] : []
        )
      : []
  )

const allToolNamesCalled = (body: AnthropicBody): Array<string> =>
  body.messages.flatMap((m) =>
    m.role === "assistant" && Array.isArray(m.content)
      ? (m.content as Array<{ type: string; name?: string }>).flatMap((b) =>
          b.type === "tool_use" && b.name ? [b.name] : []
        )
      : []
  )

describe("Phase 3: Multi-Stage Persistent Workflow Agents", () => {
  it.live(
    "isolates persistent stage tool traces & thinking across turns, persists stage handoffs, chains stage_rollouts, and reports per-stage Thinking Health",
    () =>
      Effect.gen(function* () {
        const researchBodies: Array<AnthropicBody> = []
        const writerBodies: Array<AnthropicBody> = []
        let researchTurn = 0
        let writerTurn = 0

        const fake = enforcingAnthropic({
          reply: (body) => {
            const text = JSON.stringify(body)
            const isResearch = text.includes("STAGE_PERSISTENT_RESEARCH_INSTR")
            if (isResearch) {
              researchBodies.push(body)
              // Look only at messages AFTER the last user turn (i.e. inside the active tool loop).
              const lastUserIdx = body.messages.findLastIndex(
                (m) =>
                  m.role === "user" &&
                  (typeof m.content === "string" ||
                    !(m.content as Array<{ type: string }>).some((b) => b.type === "tool_result"))
              )
              const activeLoopHasDice = body.messages
                .slice(Math.max(0, lastUserIdx))
                .some(
                  (m) =>
                    m.role === "assistant" &&
                    Array.isArray(m.content) &&
                    (m.content as Array<{ type: string; name?: string }>).some(
                      (b) => b.type === "tool_use" && b.name === "roll_dice"
                    )
                )
              if (!activeLoopHasDice) {
                researchTurn++
                return {
                  thinking: `Research roll thought ${researchTurn}.`,
                  call: { name: "roll_dice", input: { expression: "1d20", reason: `Check ${researchTurn}` } }
                }
              }
              return {
                thinking: `Research handoff thought ${researchTurn}.`,
                call: {
                  name: "finish_stage",
                  input: {
                    brief: `RESEARCH_BRIEF_TURN_${researchTurn}: vault latch is brass.`
                  }
                }
              }
            }
            writerBodies.push(body)
            writerTurn++
            return {
              thinking: `Writer thought ${writerTurn}.`,
              text: `Mira acts on turn ${writerTurn}.`
            }
          }
        })
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockProvider(fake.handler)),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const reader = yield* Reader
        const writer = yield* Writer
        const user = yield* api.Whoami()

        const wfDoc: WorkflowDoc = {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: {
            models: [builtinModelSlot("main"), builtinModelSlot("agent")],
            presets: [builtinPresetSlot("main"), builtinPresetSlot("agent")],
            tools: []
          },
          stages: [
            makeStage({
              id: "research",
              name: "Research",
              continuity: "persistent",
              thinkingPreservation: "all",
              builtinTools: ["roll_dice"],
              instructions: "STAGE_PERSISTENT_RESEARCH_INSTR gather clues and hand off.",
              handoffs: [{ to: "reply", mode: "required" }]
            }),
            makeReplyStage({
              after: ["research"],
              continuity: "persistent",
              thinkingPreservation: "all"
            })
          ]
        }
        const wfRef = yield* api.CreateWorkflow({ label: "Persistent Research + Writer", doc: wfDoc })
        const presetEntity = yield* writer.CreateEntity({
          userId: user.id,
          kind: "preset",
          label: "Append-Only Workflow Preset",
          subtitle: "",
          schemaVersion: 1,
          origin: "user",
          sourcePath: null,
          doc: defaultPresetDoc
        })

        // Turn 1
        const first = yield* generateReply(api, {
          connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
          modelKey: "claude-opus-5-5",
          model: { tools: true },
          content: "Inspect the vault door.",
          before: (c) =>
            Effect.gen(function* () {
              const conns = yield* api.ListConnections()
              const connId = conns[0]!.id
              const models = yield* api.ListModels({ connectionId: connId, includeHidden: false })
              const mainModelId = models[0]!.id
              yield* api.SetSlotModelBinding({
                scopeKey: slotScopeKey(wfRef.id, "builtin", "model", "agent"),
                picks: [formatModelSlotPick({ connection: connId, model: mainModelId })]
              })
              yield* api.SetSlotPresetBinding({
                scopeKey: slotScopeKey(wfRef.id, "builtin", "preset", "agent"),
                binding: { ref: presetEntity.ref.id }
              })
              yield* writer.AddStateEvent({
                userId: user.id,
                chatId: c.id,
                slotId: null,
                versionId: null,
                scope: null,
                data: { key: "preset.binding", value: { ref: presetEntity.ref.id } }
              })
              yield* api.ChangeThinkingSettings({
                chatId: c.id,
                change: { mode: "all" }
              })
              yield* api.ChangeCast({
                chatId: c.id,
                forkId: c.currentForkId,
                slotId: c.activeLeafSlotId,
                change: { _tag: "Workflow", ref: wfRef.id }
              })
            })
        })
        const chatId = first.chat.id
        const branch1 = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        const leaf1 = branch1.entries.at(-1)!

        // Turn 2
        const m2 = yield* posted(
          api.SendMessage({
            chatId,
            parentSlotId: leaf1.slotId,
            branch: false,
            content: "Turn the latch slowly."
          })
        )
        const r2 = yield* posted(api.Generate({ chatId, parentSlotId: m2.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r2.entry.version.id) !== undefined)

        // 1. stage_rollouts chain recorded two linked rows for "research"
        const chain = yield* reader.FindStageRolloutChain({
          userId: user.id,
          chatId,
          leafSlotId: r2.entry.slotId,
          stageId: "research"
        })
        assert.strictEqual(chain.length, 2, "research stage recorded 2 chained rollouts across 2 turns")
        assert.isNull(chain[0]!.parentStageRolloutId)
        assert.strictEqual(chain[1]!.parentStageRolloutId, chain[0]!.rolloutId)

        // 2. Research Turn 2 initial request sees its own Turn 1 tool call & thinking, NEVER Writer's thinking!
        assert.isAtLeast(researchBodies.length, 3)
        const researchTurn2FirstReq = researchBodies[2]!
        const resT2Thinking = allThinkingTexts(researchTurn2FirstReq)
        const resT2Tools = allToolNamesCalled(researchTurn2FirstReq)
        assert.include(resT2Tools, "roll_dice", "Persistent Research replays its own Turn 1 roll_dice call")
        assert.include(resT2Thinking, "Research roll thought 1.", "Persistent Research keeps its own Turn 1 thinking")
        assert.notInclude(resT2Thinking, "Writer thought 1.", "Research NEVER sees Writer's thinking")
        assert.include(
          JSON.stringify(researchTurn2FirstReq),
          "Mira acts on turn 1.",
          "Persistent Research still sees the Writer's Turn 1 story prose inside <story_reply>"
        )

        // 3. Writer Turn 2 sees persisted Turn 1 & Turn 2 briefs + its OWN Turn 1 thinking, NEVER Research's tools/thinking!
        assert.strictEqual(writerBodies.length, 2)
        const writerTurn2 = writerBodies[1]!
        const writerT2Json = JSON.stringify(writerTurn2)
        const writerT2Thinking = allThinkingTexts(writerTurn2)
        const writerT2Tools = allToolNamesCalled(writerTurn2)
        assert.include(writerT2Json, "RESEARCH_BRIEF_TURN_1", "Writer replays Turn 1 persisted handoff brief")
        assert.include(writerT2Json, "RESEARCH_BRIEF_TURN_2", "Writer receives Turn 2 persisted handoff brief")
        assert.include(writerT2Thinking, "Writer thought 1.", "Writer preserves its own Turn 1 signed thinking")
        assert.notInclude(writerT2Thinking, "Research roll thought 1.", "Writer NEVER sees Research's thinking")
        assert.notInclude(writerT2Tools, "roll_dice", "Writer NEVER sees Research's tool calls")

        // 4. All enforcingAnthropic verdicts passed with zero invalidations or drops!
        assert.isTrue(
          fake.verdicts.every((v) => v.verdict.ok && !(v.verdict.dropped?.length ?? 0)),
          JSON.stringify(fake.verdicts.map((v) => v.verdict))
        )

        // 5. CacheWarmth surfaces per-stage Thinking Health rows for both stages
        const warmth = yield* api.GetNextContext({ chatId, leafSlotId: r2.entry.slotId })
        const stagesHealth = warmth.thinking?.health?.stages
        assert.isDefined(stagesHealth, "multi-stage workflow populates thinking.health.stages")
        assert.strictEqual(stagesHealth!.length, 2)
        const resHealth = stagesHealth!.find((s) => s.stageId === "research")!
        const repHealth = stagesHealth!.find((s) => s.stageId === "reply")!
        assert.strictEqual(resHealth.continuity, "persistent")
        assert.strictEqual(resHealth.mode, "all")
        assert.isTrue(resHealth.healthy)
        assert.strictEqual(repHealth.continuity, "persistent")
        assert.isTrue(repHealth.healthy)

        // The two stages share a model. Each text compactor must see only its own replay.
        const position = { userId: user.id, chatId, leafSlotId: r2.entry.slotId }
        yield* writer.AddStateEvent({
          userId: user.id,
          chatId,
          slotId: null,
          versionId: null,
          scope: null,
          data: { key: "lcm.settings", value: { enabled: true, withPreset: "raw" } }
        })
        for (const stage of ["research", ""]) {
          const audience = JSON.stringify([stageToken(wfRef.id, stage)])
          yield* writer.EnqueueSummaries({
            ...position,
            requestClass: "interactive",
            audience,
            chunks: [
              {
                target: 200,
                inputs: branch1.entries.map((row) => ({ slotId: row.slotId, versionId: row.version.id, amendCount: 0 }))
              }
            ]
          })
          const job = yield* writer.ClaimSummaryJob({ userId: user.id })
          assert.isNotNull(job)
          const assembled = yield* reader.AssembleSummary({ userId: user.id, jobId: job!.id, attempt: job!.epoch })
          const sent = JSON.stringify(JSON.parse(assembled.snapshot).request.messages)
          assert.include(sent, "Mira acts on turn 1.")
          assert.notInclude(sent, "Mira acts on turn 2.")
          if (stage) {
            assert.include(sent, "roll_dice")
            assert.include(sent, "1d20")
            assert.include(sent, "toolResult")
            assert.notInclude(sent, "Writer thought")
          } else {
            assert.notInclude(sent, "roll_dice")
            assert.include(sent, "RESEARCH_BRIEF_TURN_1")
          }
        }
      }).pipe(Effect.scoped, Effect.provide(lcmServer().layer))
  )

  it.live(
    "keeps pin_context available across per_turn and persistent stages while delivering handoff briefs cleanly",
    () =>
      Effect.gen(function* () {
        const researchBodies: Array<AnthropicBody> = []
        let researchTurn = 0
        let writerTurn = 0

        const fake = enforcingAnthropic({
          reply: (body) => {
            const text = JSON.stringify(body)
            if (text.includes("STAGE_STATELESS_SCOUT")) {
              researchBodies.push(body)
              researchTurn++
              return {
                thinking: `Scout thought ${researchTurn}.`,
                call: {
                  name: "finish_stage",
                  input: { brief: `SCOUT_EPOCH_BRIEF_${researchTurn}: hidden pier.` }
                }
              }
            }
            writerTurn++
            return {
              thinking: `Writer thought ${writerTurn}.`,
              text: `Mira walks the pier on turn ${writerTurn}.`
            }
          }
        })
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockProvider(fake.handler)),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const writer = yield* Writer
        const user = yield* api.Whoami()

        // Workflow A: per_turn Scout (with pin_context) -> persistent Writer
        const mixedDoc: WorkflowDoc = {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: {
            models: [builtinModelSlot("main"), builtinModelSlot("agent")],
            presets: [builtinPresetSlot("main"), builtinPresetSlot("agent")],
            tools: []
          },
          stages: [
            makeStage({
              id: "scout",
              name: "Scout",
              continuity: "per_turn",
              builtinTools: ["pin_context", "unpin_context"],
              instructions: "STAGE_STATELESS_SCOUT scout the scene.",
              handoffs: [{ to: "reply", mode: "required" }]
            }),
            makeReplyStage({
              after: ["scout"],
              continuity: "persistent",
              thinkingPreservation: "all"
            })
          ]
        }
        const mixedWf = yield* api.CreateWorkflow({ label: "Stateless Scout + Persistent Writer", doc: mixedDoc })
        const presetEntity = yield* writer.CreateEntity({
          userId: user.id,
          kind: "preset",
          label: "Workflow Preset",
          subtitle: "",
          schemaVersion: 1,
          origin: "user",
          sourcePath: null,
          doc: defaultPresetDoc
        })

        // Turn 1
        const first = yield* generateReply(api, {
          connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
          modelKey: "claude-opus-5-5",
          model: { tools: true },
          content: "Scan the harbor.",
          before: (c) =>
            Effect.gen(function* () {
              const conns = yield* api.ListConnections()
              const connId = conns[0]!.id
              const models = yield* api.ListModels({ connectionId: connId, includeHidden: false })
              yield* api.SetSlotModelBinding({
                scopeKey: slotScopeKey(mixedWf.id, "builtin", "model", "agent"),
                picks: [formatModelSlotPick({ connection: connId, model: models[0]!.id })]
              })
              yield* writer.AddStateEvent({
                userId: user.id,
                chatId: c.id,
                slotId: null,
                versionId: null,
                scope: null,
                data: { key: "preset.binding", value: { ref: presetEntity.ref.id } }
              })
              yield* api.ChangeThinkingSettings({
                chatId: c.id,
                change: { mode: "all" }
              })
              yield* api.ChangeCast({
                chatId: c.id,
                forkId: c.currentForkId,
                slotId: c.activeLeafSlotId,
                change: { _tag: "Workflow", ref: mixedWf.id }
              })
            })
        })
        const chatId = first.chat.id
        const branch1 = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        const leaf1 = branch1.entries.at(-1)!

        // Turn 2
        const m2 = yield* posted(
          api.SendMessage({
            chatId,
            parentSlotId: leaf1.slotId,
            branch: false,
            content: "Check under the pier."
          })
        )
        const r2 = yield* posted(api.Generate({ chatId, parentSlotId: m2.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r2.entry.version.id) !== undefined)

        assert.strictEqual(researchBodies.length, 2)
        // pin_context stays available on both per_turn and persistent stages (riding in ephemeral tail when needed)
        const mixedToolNames = (researchBodies[0]!.tools ?? []).map((t) => t.name)
        assert.include(mixedToolNames, "pin_context")

        // Switch Scout to persistent too -> pin_context remains available!
        const allPersistentDoc: WorkflowDoc = {
          ...mixedDoc,
          stages: mixedDoc.stages.map((s) => (s.id === "scout" ? { ...s, continuity: "persistent" as const } : s))
        }
        const allPersistentWf = yield* api.CreateWorkflow({ label: "All Persistent", doc: allPersistentDoc })
        const conns = yield* api.ListConnections()
        const connId = conns[0]!.id
        const models = yield* api.ListModels({ connectionId: connId, includeHidden: false })
        yield* api.SetSlotModelBinding({
          scopeKey: slotScopeKey(allPersistentWf.id, "builtin", "model", "agent"),
          picks: [formatModelSlotPick({ connection: connId, model: models[0]!.id })]
        })
        yield* api.ChangeCast({
          chatId,
          forkId: first.chat.currentForkId,
          slotId: r2.entry.slotId,
          change: { _tag: "Workflow", ref: allPersistentWf.id }
        })
        const m3 = yield* posted(
          api.SendMessage({
            chatId,
            parentSlotId: r2.entry.slotId,
            branch: false,
            content: "Proceed inside."
          })
        )
        const r3 = yield* posted(api.Generate({ chatId, parentSlotId: m3.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r3.entry.version.id) !== undefined)

        assert.strictEqual(researchBodies.length, 3)
        const allPersistentToolNames = (researchBodies[2]!.tools ?? []).map((t) => t.name)
        assert.include(allPersistentToolNames, "pin_context")
        assert.include(allPersistentToolNames, "unpin_context")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live(
    "preserves reply-bound reminder ordering (direction + handoff) across turns and keeps persistent Research trace intact when Writer prose is edited",
    () =>
      Effect.gen(function* () {
        const researchBodies: Array<AnthropicBody> = []
        const writerBodies: Array<AnthropicBody> = []
        let calls = 0
        const fake = enforcingAnthropic({
          reply: (body) => {
            calls++
            const isResearch = JSON.stringify(body).includes("RESEARCH_GUARD_PROMPT")
            if (isResearch) {
              researchBodies.push(structuredClone(body))
              const hasFinish = body.messages.some(
                (m) => Array.isArray(m.content) && JSON.stringify(m.content).includes("tool_result")
              )
              return hasFinish
                ? { thinking: `Research finish ${calls}.`, text: "Research complete." }
                : {
                    thinking: `Research plan ${calls}.`,
                    call: { name: "finish_stage", input: { brief: `BRIEF_ROUND_${researchBodies.length}` } }
                  }
            }
            writerBodies.push(structuredClone(body))
            return { thinking: `Writer plan ${calls}.`, text: `Writer prose ${writerBodies.length}.` }
          }
        })
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockProvider(fake.handler)),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const writer = yield* Writer
        const user = yield* api.Whoami()
        const wfDoc: WorkflowDoc = {
          schema_version: WORKFLOW_SCHEMA_VERSION,
          slots: {
            models: [builtinModelSlot("main"), builtinModelSlot("agent")],
            presets: [builtinPresetSlot("main"), builtinPresetSlot("agent")],
            tools: []
          },
          stages: [
            makeStage({
              id: "research",
              name: "Research",
              continuity: "persistent",
              thinkingPreservation: "all",
              instructions: "RESEARCH_GUARD_PROMPT",
              handoffs: [{ to: "reply", mode: "required" }]
            }),
            makeReplyStage({
              after: ["research"],
              continuity: "persistent",
              thinkingPreservation: "all"
            })
          ]
        }
        const wf = yield* api.CreateWorkflow({ label: "Persist Guard WF", doc: wfDoc })
        const presetEntity = yield* writer.CreateEntity({
          userId: user.id,
          kind: "preset",
          label: "Guard Preset",
          subtitle: "",
          schemaVersion: 1,
          origin: "user",
          sourcePath: null,
          doc: defaultPresetDoc
        })

        // Turn 1 with an OOC direction AND upstream handoff brief!
        const first = yield* generateReply(api, {
          connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
          modelKey: "claude-opus-5-5",
          model: { tools: true },
          content: "Explore the lighthouse.",
          before: (c) =>
            Effect.gen(function* () {
              const conns = yield* api.ListConnections()
              const connId = conns[0]!.id
              const models = yield* api.ListModels({ connectionId: connId, includeHidden: false })
              yield* api.SetSlotModelBinding({
                scopeKey: slotScopeKey(wf.id, "builtin", "model", "agent"),
                picks: [formatModelSlotPick({ connection: connId, model: models[0]!.id })]
              })
              yield* writer.AddStateEvent({
                userId: user.id,
                chatId: c.id,
                slotId: null,
                versionId: null,
                scope: null,
                data: { key: "preset.binding", value: { ref: presetEntity.ref.id } }
              })
              yield* api.ChangeThinkingSettings({
                chatId: c.id,
                change: { mode: "all" }
              })
              yield* api.ChangeCast({
                chatId: c.id,
                forkId: c.currentForkId,
                slotId: c.activeLeafSlotId,
                change: { _tag: "Workflow", ref: wf.id }
              })
            })
        })
        const chatId = first.chat.id
        const path1 = yield* api.ReadPath({ chatId, leafSlotId: null, range: { _tag: "Bottom" }, limit: 10 })
        const reply1 = path1.entries.at(-1)!

        // Turn 2 with a persisted direction + upstream handoff on Turn 2, then Turn 3 to verify
        // Turn 2's [handoff + direction] pre-assistant reminder replays in identical order!
        const u2 = yield* posted(
          api.SendMessage({ chatId, parentSlotId: reply1.slotId, branch: false, content: "Climb the stairs." })
        )
        const r2 = yield* posted(
          api.Generate({
            chatId,
            parentSlotId: u2.entry.slotId,
            branch: false,
            direction: "Keep tension high."
          })
        )
        yield* eventually(() => finished(first.events, r2.entry.version.id) !== undefined)

        const u3 = yield* posted(
          api.SendMessage({ chatId, parentSlotId: r2.entry.slotId, branch: false, content: "Open the lantern door." })
        )
        const r3 = yield* posted(api.Generate({ chatId, parentSlotId: u3.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r3.entry.version.id) !== undefined)

        // All Writer turns passed enforcingAnthropic with zero dropped thinking (proves Turn 2's
        // combined [stage_handoff + direction] reminder replayed in identical byte order on Turn 3!).
        assert.isTrue(
          fake.verdicts.every((v) => v.verdict.ok && !(v.verdict.dropped?.length ?? 0)),
          JSON.stringify(fake.verdicts.map((v) => v.verdict))
        )
        const writerT3Thinking = writerBodies
          .at(-1)!
          .messages.flatMap((m) =>
            m.role === "assistant" && Array.isArray(m.content)
              ? (m.content as Array<{ type: string; thinking?: string }>).flatMap((b) =>
                  b.type === "thinking" ? [b.thinking ?? ""] : []
                )
              : []
          )
        assert.isAtLeast(writerT3Thinking.length, 2, "Writer kept Turn 1 + Turn 2 thinking across direction + handoff")

        // Now edit Writer's prose on Turn 1 -> Research on Turn 4 MUST still keep its own Turn 1 tool
        // trace (`BRIEF_ROUND_1`), NOT have its own assistant turn overwritten with edited Writer prose!
        yield* api.EditVersion({
          slotId: reply1.slotId,
          sourceVersionId: reply1.version.id,
          content: "EDITED_WRITER_PROSE_1",
          expectedRowVersion: reply1.rowVersion
        })
        const u4 = yield* posted(
          api.SendMessage({ chatId, parentSlotId: r3.entry.slotId, branch: false, content: "Inspect the lens." })
        )
        const r4 = yield* posted(api.Generate({ chatId, parentSlotId: u4.entry.slotId, branch: false }))
        yield* eventually(() => finished(first.events, r4.entry.version.id) !== undefined)

        const researchT4Json = JSON.stringify(researchBodies.at(-1)!)
        assert.include(
          researchT4Json,
          "BRIEF_ROUND_1",
          "editing Writer prose must NOT erase persistent Research stage's own Turn 1 trace"
        )
        assert.include(
          researchT4Json,
          "<story_reply>\\nEDITED_WRITER_PROSE_1\\n</story_reply>",
          "Research still sees the updated Writer prose in <story_reply>"
        )
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
