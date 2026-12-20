// Provider-native compaction (Anthropic compact-2026-09-04 & OpenAI /responses/compact),
// cross-provider handoff, switch-back, scope isolation, branch inheritance, graceful fallback,
// and ConvertProviderCompaction.
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import {
  compactionScopeKey,
  injectNativeCompaction,
  nativeCompactionFormat,
  parseAnthropicCompactionResponse,
  parseOpenAICompactionResponse,
  selectActiveCompaction,
  type CompactionCandidate
} from "../src/providers/compaction.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { generateReply } from "./support/generation.ts"
import { lcmServer } from "./support/lcmHarness.ts"
import { startMockProvider } from "./support/mockProvider.ts"
import { enforcingAnthropic } from "./support/enforcingAnthropic.ts"
import { OPEN_LIBRARY } from "./support/libraryGrants.ts"

describe("provider-native compaction unit helpers", () => {
  it("identifies supported native compaction formats and isolates scope keys across providers", () => {
    expectFormat("anthropic", "anthropic-messages", "anthropic_compaction")
    expectFormat("anthropic-bedrock", "anthropic-messages", "anthropic_compaction")
    expectFormat("anthropic-vertex", "anthropic-messages", "anthropic_compaction")
    expectFormat("openai-responses", "openai-responses", "openai_encrypted")
    expectFormat("openai-responses-bedrock", "openai-responses", "openai_encrypted")
    // OpenRouter does not expose /responses/compact (live-verified 404).
    expectFormat("openrouter-responses", "openai-responses", null)
    expectFormat("openrouter", "openai-completions", null)
    expectFormat("google", "google-generative-ai", null)
    expectFormat("deepseek", "openai-completions", null)

    const directAnt = compactionScopeKey({
      kind: "anthropic",
      provider: "anthropic",
      api: "anthropic-messages",
      connectionId: "conn-1",
      key: "claude-opus-5-5"
    })
    const bedrockAnt = compactionScopeKey({
      kind: "anthropic-bedrock",
      provider: "anthropic-bedrock",
      api: "anthropic-messages",
      connectionId: "conn-1",
      key: "claude-opus-5-5"
    })
    const vertexAnt = compactionScopeKey({
      kind: "anthropic-vertex",
      provider: "anthropic-vertex",
      api: "anthropic-messages",
      connectionId: "conn-1",
      key: "claude-opus-5-5"
    })
    assert.notStrictEqual(directAnt, bedrockAnt)
    assert.notStrictEqual(directAnt, vertexAnt)
    assert.notStrictEqual(bedrockAnt, vertexAnt)
  })

  it("parses Anthropic compact-2026-09-04 and OpenAI /responses/compact payloads", () => {
    const ant = parseAnthropicCompactionResponse({
      content: [
        {
          type: "compaction",
          content: "Summary of turns 1-4.",
          encrypted_content: "enc-ant-1",
          signature: "sig-comp-1"
        }
      ],
      usage: { input_tokens: 1200, cache_read_input_tokens: 800, output_tokens: 150 }
    })
    assert.isNotNull(ant)
    assert.strictEqual(ant!.format, "anthropic_compaction")
    assert.strictEqual(ant!.contentText, "Summary of turns 1-4.")
    assert.strictEqual(ant!.signature, "sig-comp-1")
    assert.strictEqual(ant!.inputTokens, 2000)
    assert.strictEqual(ant!.tokenCount, 150)

    const oai = parseOpenAICompactionResponse({
      output: [{ type: "compaction", id: "cmp_1", encrypted_content: "enc-oai-1" }],
      usage: { input_tokens: 3000, output_tokens: 200 }
    })
    assert.isNotNull(oai)
    assert.strictEqual(oai!.format, "openai_encrypted")
    assert.isNull(oai!.contentText)
    assert.strictEqual(oai!.inputTokens, 3000)
    assert.strictEqual(oai!.tokenCount, 200)
  })

  it("handles same-scope resume, Anthropic cross-provider handoff, OpenAI raw fallback, and switch-back", () => {
    const depths = new Map<string, number>([
      ["slot-1", 0],
      ["slot-4", 3],
      ["slot-6", 5],
      ["slot-50", 49]
    ])
    const antComp: CompactionCandidate = {
      id: "c-ant",
      scopeKey: "scope-ant-direct",
      providerKind: "anthropic",
      format: "anthropic_compaction",
      firstSlotId: "slot-1",
      lastSlotId: "slot-4",
      slotCount: 4,
      contentText: "Readable Anthropic summary.",
      payloadJson: JSON.stringify({
        type: "compaction",
        content: "Readable Anthropic summary.",
        encrypted_content: "enc",
        signature: "sig-c"
      }),
      coveredPrefixHash: "hash-4",
      tokenCount: 80,
      createdAt: 100
    }
    const oaiComp: CompactionCandidate = {
      id: "c-oai",
      scopeKey: "scope-oai",
      providerKind: "openai-responses",
      format: "openai_encrypted",
      firstSlotId: "slot-1",
      lastSlotId: "slot-6",
      slotCount: 6,
      contentText: null,
      payloadJson: JSON.stringify([{ type: "compaction", encrypted_content: "opaque" }]),
      coveredPrefixHash: null,
      tokenCount: 120,
      createdAt: 200
    }

    // 1. Same-scope Anthropic resume -> native (not degraded)
    const sameAnt = selectActiveCompaction([antComp], "scope-ant-direct", depths, -1)
    assert.strictEqual(sameAnt?.id, "c-ant")
    assert.strictEqual(sameAnt?.degraded, false)

    // 2. Cross-provider handoff Anthropic -> Bedrock / GPT -> degraded readable summary
    const handoff = selectActiveCompaction([antComp], "scope-ant-bedrock", depths, -1)
    assert.strictEqual(handoff?.id, "c-ant")
    assert.strictEqual(handoff?.degraded, true)
    assert.strictEqual(handoff?.contentText, "Readable Anthropic summary.")

    // 3. Cross-provider handoff OpenAI opaque -> Claude -> null (replays raw / falls back to LCM)
    const oaiToOther = selectActiveCompaction([oaiComp], "scope-ant-direct", depths, -1)
    assert.isNull(oaiToOther)

    // 4. Switch-back: Claude -> GPT (wrote no multi-window LCM) -> Claude resumes c-ant natively!
    const switchBack = selectActiveCompaction([antComp, oaiComp], "scope-ant-direct", depths, 5)
    assert.strictEqual(switchBack?.id, "c-ant")
    assert.strictEqual(switchBack?.degraded, false)

    // 5. Switch-back after multi-window LCM progress (> 40 slots ahead) -> adopts newer LCM instead
    const staleSwitchBack = selectActiveCompaction([antComp], "scope-ant-direct", depths, 49)
    assert.isNull(staleSwitchBack)

    // 6. Wire injection prepends user bridge + compaction block + beta + compactionPrefixes
    const injected = injectNativeCompaction(
      "anthropic-messages",
      { model: "claude-fable-5-2", messages: [{ role: "user", content: "Next" }] },
      sameAnt!
    )
    assert.include(injected.payload.betas as Array<string>, "compact-2026-09-04")
    const injectedMsgs = injected.payload.messages as Array<{ role: string }>
    assert.lengthOf(injectedMsgs, 3)
    assert.strictEqual(injectedMsgs[0]!.role, "user", "Anthropic compaction starts with a user role")
    assert.strictEqual(injectedMsgs[1]!.role, "assistant", "Compaction block is in the assistant message")
    assert.strictEqual(injectedMsgs[2]!.role, "user", "Existing turns follow cleanly")
    assert.isDefined(injected.compactionPrefixes)
    assert.strictEqual(injected.compactionPrefixes!.size, 1)
  })
})

function expectFormat(kind: string, api: string, expected: ReturnType<typeof nativeCompactionFormat>) {
  assert.strictEqual(nativeCompactionFormat({ kind, api }), expected)
}

describe("provider-native compaction end-to-end DB & Summarizer", () => {
  it.live(
    "inherits compactions on child branches, invalidates on edit, and converts signed compaction to editable LCM summary",
    () =>
      Effect.gen(function* () {
        const fake = enforcingAnthropic({
          reply: () => ({ thinking: "Think 1.", text: "Reply 1." })
        })
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() => startMockProvider(fake.handler)),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const reader = yield* Reader
        const writer = yield* Writer
        const user = yield* api.Whoami()
        const first = yield* generateReply(api, {
          connection: { kind: "anthropic", baseUrl: mock.url, apiKey: "sk-ant-made-up-for-tests-0000" },
          modelKey: "claude-fable-5-2",
          model: {}
        })
        const chatId = first.chat.id
        const branch = yield* api.ReadPath({
          chatId,
          leafSlotId: null,
          range: { _tag: "Bottom" },
          limit: 20
        })
        const entry1 = branch.entries[0]!
        const entry2 = branch.entries.at(-1)!
        const slot1 = entry1.slotId
        const ver1 = entry1.version.id
        const slot2 = entry2.slotId
        const allInputs = branch.entries.map((e) => ({
          slotId: e.slotId as SlotId,
          versionId: e.version.id as VersionId,
          amendCount: 0
        }))

        // Save an Anthropic signed compaction covering all turns.
        const saved = yield* writer.SaveProviderCompaction({
          userId: user.id,
          chatId,
          scopeKey: "scope-test-ant",
          providerKind: "anthropic",
          modelId: null,
          firstSlotId: slot1,
          lastSlotId: slot2,
          slotCount: allInputs.length,
          format: "anthropic_compaction",
          contentText: "Mira met the keeper.",
          payloadJson: JSON.stringify({
            type: "compaction",
            content: "Mira met the keeper.",
            encrypted_content: "enc-1",
            signature: "sig-1"
          }),
          coveredPrefixHash: "chain-hash-1",
          tokenCount: 12,
          inputTokens: 120,
          stageId: "",
          inputs: allInputs
        })
        assert.strictEqual(saved.status, "active")

        // Visible on main branch
        const listed = yield* api.ListProviderCompactions({ chatId, leafSlotId: slot2 })
        assert.lengthOf(listed, 1)
        assert.strictEqual(listed[0]!.id, saved.id)

        // Child branch inherits the compaction (no fork_id column)!
        const forked = yield* posted(
          api.SendMessage({ chatId, parentSlotId: slot2, branch: true, content: "Branch message." })
        )
        const onBranch = yield* api.ListProviderCompactions({
          chatId,
          leafSlotId: forked.entry.slotId
        })
        assert.lengthOf(onBranch, 1)
        assert.strictEqual(onBranch[0]!.id, saved.id)

        // Convert signed Anthropic compaction into a normal editable LCM summary
        const converted = yield* api.ConvertProviderCompaction({ chatId, compactionId: saved.id })
        assert.isString(converted.summaryId)
        const afterConvert = yield* api.ListProviderCompactions({ chatId, leafSlotId: slot2 })
        assert.strictEqual(afterConvert[0]!.status, "converted")
        const activeOnly = yield* reader.FindActiveProviderCompactions({
          userId: user.id,
          chatId,
          leafSlotId: slot2
        })
        assert.lengthOf(activeOnly, 0)

        // Editing an input slot invalidates lineage on that branch!
        const saved2 = yield* writer.SaveProviderCompaction({
          userId: user.id,
          chatId,
          scopeKey: "scope-test-ant",
          providerKind: "anthropic",
          modelId: null,
          firstSlotId: slot1,
          lastSlotId: slot2,
          slotCount: allInputs.length,
          format: "anthropic_compaction",
          contentText: "Second compaction.",
          payloadJson: JSON.stringify({ type: "compaction", content: "Second compaction.", signature: "sig-2" }),
          coveredPrefixHash: "chain-hash-2",
          tokenCount: 10,
          inputTokens: 100,
          stageId: "",
          inputs: allInputs
        })
        assert.strictEqual(saved2.status, "active")
        yield* api.EditVersion({
          slotId: slot1,
          sourceVersionId: ver1,
          content: "Edited message 1.",
          expectedRowVersion: entry1.rowVersion
        })
        const afterEdit = yield* reader.FindActiveProviderCompactions({
          userId: user.id,
          chatId,
          leafSlotId: slot2
        })
        assert.lengthOf(afterEdit, 0, "editing a compacted slot invalidates lineage")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live(
    "runs Anthropic compact-2026-09-04 through Summarizer, injects signed compaction on next turn, degrades cross-provider, and falls back to LCM on refusal",
    () => {
      const server = lcmServer()
      return Effect.gen(function* () {
        let seenCompactBeta: string | undefined
        let seenCompactField: unknown
        let seenCompactMessages: ReadonlyArray<unknown> | undefined
        let seenCompactionBlockInReply = false
        let rejectCompaction = false
        let replyNum = 0
        const fake = enforcingAnthropic({
          reply: () => {
            replyNum++
            return {
              thinking: `Workshop thought ${replyNum}.`,
              text: `Workshop answer ${replyNum}.`
            }
          }
        })
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((req, res) => {
              // Compaction request (has `compaction` object in body)
              if (req.body?.compaction) {
                seenCompactBeta = String(req.headers["anthropic-beta"] ?? "")
                seenCompactField = req.body.compaction
                seenCompactMessages = Array.isArray(req.body.messages) ? (req.body.messages as Array<unknown>) : []
                if (rejectCompaction) {
                  res.writeHead(400, { "content-type": "application/json" })
                  res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "unsupported beta" } }))
                  return
                }
                res.writeHead(200, { "content-type": "application/json" })
                res.end(
                  JSON.stringify({
                    id: "msg_comp_live",
                    type: "message",
                    role: "assistant",
                    content: [
                      {
                        type: "compaction",
                        content: "Anthropic signed workshop summary of turn 1.",
                        encrypted_content: "enc-ant-live-1",
                        signature: "sig-ant-comp-1"
                      }
                    ],
                    usage: { input_tokens: 500, output_tokens: 35 }
                  })
                )
                return
              }
              const msgs = (req.body?.messages ?? []) as Array<{ content?: unknown }>
              if (
                msgs.some(
                  (m) =>
                    Array.isArray(m.content) &&
                    m.content.some((b) => typeof b === "object" && b !== null && (b as { type?: string }).type === "compaction")
                )
              ) {
                seenCompactionBlockInReply = true
              }
              fake.handler(req, res)
            })
          ),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const reader = yield* Reader
        const writer = yield* Writer
        const user = yield* api.Whoami()
        const antConn = yield* api.CreateConnection({
          kind: "anthropic",
          provider: "anthropic",
          settings: {
            name: "AntComp",
            baseUrl: mock.url,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          },
          apiKey: "sk-ant-made-up-for-tests-0000"
        })
        const antModel = yield* api.AddUserModel({
          connectionId: antConn.id,
          key: "claude-fable-5-2",
          overrides: { context: 16_384, maxOutput: 2048 }
        })
        const otherConn = yield* api.CreateConnection({
          kind: "openai-chat",
          provider: "openai",
          settings: {
            name: "OtherModel",
            baseUrl: `${mock.url}/v1`,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          }
        })
        const otherModel = yield* api.AddUserModel({
          connectionId: otherConn.id,
          key: "other-model",
          overrides: { context: 16_384, maxOutput: 2048 }
        })
        yield* api.ChangeGenerationDefaults({
          change: { model: { connection: antConn.id, model: antModel.id } }
        })
        const workshop = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
        // Send two substantial turns so compaction plans a chunk over turn 1 while keeping turn 2 verbatim.
        const m1 = yield* posted(
          api.SendMessage({
            chatId: workshop.id,
            parentSlotId: workshop.activeLeafSlotId,
            branch: false,
            content: "Turn 1 workshop request. " + "alpha ".repeat(220)
          })
        )
        const m2 = yield* posted(
          api.SendMessage({
            chatId: workshop.id,
            parentSlotId: m1.entry.slotId,
            branch: false,
            content: "Turn 2 workshop request. " + "beta ".repeat(220)
          })
        )
        yield* api.ChangeLcmSettings({
          chatId: workshop.id,
          change: {
            enabled: true,
            providerCompaction: true,
            recentTarget: 100,
            recentMax: 350,
            leafInput: 200,
            leafTarget: 80,
            when: "next-reply"
          }
        })
        const planned = yield* reader.PlanSummaries({
          userId: user.id,
          chatId: workshop.id,
          leafSlotId: m2.entry.slotId,
          reason: "reply"
        })
        assert.isAbove(planned.chunks.length, 0)
        const jobs = yield* writer.EnqueueSummaries({
          userId: user.id,
          chatId: workshop.id,
          leafSlotId: m2.entry.slotId,
          chunks: planned.chunks,
          requestClass: "interactive"
        })
        assert.isAbove(jobs.length, 0)
        const job = yield* writer.ClaimSummaryJob({ userId: user.id })
        assert.isNotNull(job)
        yield* server.summarizer().runJob(job!)

        // Verify Anthropic compact-2026-09-04 was called and stored in provider_compactions!
        assert.include(seenCompactBeta!, "compact-2026-09-04")
        assert.isObject(seenCompactField)
        assert.isDefined(seenCompactMessages)
        assert.isAtLeast(seenCompactMessages!.length, 1, "Anthropic compaction request sends real serialized messages")
        assert.include(
          JSON.stringify(seenCompactMessages),
          "Turn 1 workshop request.",
          "Anthropic compaction request contains the real turn 1 conversation content"
        )
        const compactions = yield* api.ListProviderCompactions({
          chatId: workshop.id,
          leafSlotId: m2.entry.slotId
        })
        assert.lengthOf(compactions, 1)
        assert.strictEqual(compactions[0]!.format, "anthropic_compaction")
        assert.strictEqual(compactions[0]!.contentText, "Anthropic signed workshop summary of turn 1.")

        // Assembling on the SAME Anthropic model attaches native providerCompaction (not degraded)
        const sameAssembled = yield* reader.AssembleContext({
          userId: user.id,
          chatId: workshop.id,
          slotId: m2.entry.slotId,
          versionId: m2.entry.version.id,
          now: Date.now(),
          timeZone: "UTC",
          frozen: {}
        })
        const sameGen = JSON.parse(sameAssembled.generation) as {
          request: { providerCompaction?: { id: string; degraded: boolean } }
        }
        assert.strictEqual(sameGen.request.providerCompaction?.id, compactions[0]!.id)
        assert.strictEqual(sameGen.request.providerCompaction?.degraded, false)

        // Switching to a different provider degrades Anthropic's compaction into a readable unsigned summary
        // with zero extra compaction call!
        yield* writer.AddStateEvent({
          userId: user.id,
          chatId: workshop.id,
          slotId: null,
          versionId: null,
          scope: null,
          data: { key: "model.binding", value: { connection: otherConn.id, model: otherModel.id } }
        })
        const handoffAssembled = yield* reader.AssembleContext({
          userId: user.id,
          chatId: workshop.id,
          slotId: m2.entry.slotId,
          versionId: m2.entry.version.id,
          now: Date.now(),
          timeZone: "UTC",
          frozen: {}
        })
        const handoffGen = JSON.parse(handoffAssembled.generation) as {
          request: {
            providerCompaction?: { id: string; degraded: boolean }
            messages: ReadonlyArray<{ content: string }>
          }
        }
        assert.strictEqual(handoffGen.request.providerCompaction?.degraded, true)
        assert.isTrue(
          handoffGen.request.messages.some((m) => m.content.includes("Anthropic signed workshop summary of turn 1.")),
          "cross-provider handoff injects readable Anthropic compaction text"
        )

        // Switching BACK to Anthropic resumes the signed compaction natively!
        yield* writer.AddStateEvent({
          userId: user.id,
          chatId: workshop.id,
          slotId: null,
          versionId: null,
          scope: null,
          data: { key: "model.binding", value: { connection: antConn.id, model: antModel.id } }
        })
        const switchBackAssembled = yield* reader.AssembleContext({
          userId: user.id,
          chatId: workshop.id,
          slotId: m2.entry.slotId,
          versionId: m2.entry.version.id,
          now: Date.now(),
          timeZone: "UTC",
          frozen: {}
        })
        const switchBackGen = JSON.parse(switchBackAssembled.generation) as {
          request: { providerCompaction?: { id: string; degraded: boolean } }
        }
        assert.strictEqual(switchBackGen.request.providerCompaction?.id, compactions[0]!.id)
        assert.strictEqual(switchBackGen.request.providerCompaction?.degraded, false)

        // If provider compaction returns 400/404, Summarizer falls back seamlessly to standard LCM!
        rejectCompaction = true
        const m3 = yield* posted(
          api.SendMessage({
            chatId: workshop.id,
            parentSlotId: m2.entry.slotId,
            branch: false,
            content: "Turn 3 workshop request. " + "gamma ".repeat(220)
          })
        )
        const m4 = yield* posted(
          api.SendMessage({
            chatId: workshop.id,
            parentSlotId: m3.entry.slotId,
            branch: false,
            content: "Turn 4 workshop request. " + "delta ".repeat(220)
          })
        )
        const planned2 = yield* reader.PlanSummaries({
          userId: user.id,
          chatId: workshop.id,
          leafSlotId: m4.entry.slotId,
          reason: "reply"
        })
        assert.isAbove(planned2.chunks.length, 0)
        yield* writer.EnqueueSummaries({
          userId: user.id,
          chatId: workshop.id,
          leafSlotId: m4.entry.slotId,
          chunks: planned2.chunks,
          requestClass: "interactive"
        })
        const job2 = yield* writer.ClaimSummaryJob({ userId: user.id })
        assert.isNotNull(job2)
        yield* server.summarizer().runJob(job2!)
        const lcmState = yield* api.GetLcmState({ chatId: workshop.id, leafSlotId: m4.entry.slotId })
        assert.isAbove(lcmState.layer.length, 0, "falls back to standard LCM summary when native compaction refuses")
        assert.isFalse(seenCompactionBlockInReply)
      }).pipe(Effect.scoped, Effect.provide(server.layer))
    }
  )
})
