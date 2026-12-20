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
  selectPredecessorCompaction,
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

    // Scope key also isolates distinct models, credential revisions, and routing pins.
    const sonnetAnt = compactionScopeKey({
      kind: "anthropic",
      provider: "anthropic",
      api: "anthropic-messages",
      connectionId: "conn-1",
      connectionRevision: 0,
      key: "claude-sonnet-5-5"
    })
    const opusRev1 = compactionScopeKey({
      kind: "anthropic",
      provider: "anthropic",
      api: "anthropic-messages",
      connectionId: "conn-1",
      connectionRevision: 1,
      key: "claude-opus-5-5"
    })
    const opusPinned = compactionScopeKey({
      kind: "anthropic",
      provider: "anthropic",
      api: "anthropic-messages",
      connectionId: "conn-1",
      connectionRevision: 0,
      key: "claude-opus-5-5",
      route: JSON.stringify({ routing: { only: ["anthropic"], allow_fallbacks: false } })
    })
    assert.notStrictEqual(directAnt, sonnetAnt)
    assert.notStrictEqual(directAnt, opusRev1)
    assert.notStrictEqual(directAnt, opusPinned)
  })

  it("parses Anthropic compact-2026-09-04 (including usage.iterations) and OpenAI full output windows", () => {
    const ant = parseAnthropicCompactionResponse({
      stop_reason: "compaction",
      content: [
        {
          type: "compaction",
          content: "Summary of turns 1-4.",
          encrypted_content: "enc-ant-1",
          signature: "sig-comp-1"
        }
      ],
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        iterations: [
          { type: "compaction", input_tokens: 1200, cache_read_input_tokens: 800, output_tokens: 150 }
        ]
      }
    })
    assert.isNotNull(ant)
    assert.strictEqual(ant!.format, "anthropic_compaction")
    assert.strictEqual(ant!.contentText, "Summary of turns 1-4.")
    assert.strictEqual(ant!.signature, "sig-comp-1")
    assert.strictEqual(ant!.inputTokens, 2000)
    assert.strictEqual(ant!.tokenCount, 150)
    assert.strictEqual(ant!.counts.inputUncached, 1200)
    assert.strictEqual(ant!.counts.cacheRead, 800)
    assert.strictEqual(ant!.counts.output, 150)
    assert.isNotNull(ant!.rawUsage)

    // Rejects unsigned blocks and incomplete stop reasons (e.g. max_tokens).
    assert.isNull(
      parseAnthropicCompactionResponse({
        stop_reason: "compaction",
        content: [{ type: "compaction", content: "Unsigned." }]
      })
    )
    assert.isNull(
      parseAnthropicCompactionResponse({
        stop_reason: "max_tokens",
        content: [{ type: "compaction", content: "Truncated.", signature: "sig-1" }]
      })
    )

    // OpenAI /responses/compact preserves the ENTIRE ordered output array including retained user/tool items.
    const oaiOutput = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Retained user note" }] },
      { type: "compaction", id: "cmp_1", encrypted_content: "enc-oai-1" }
    ]
    const oai = parseOpenAICompactionResponse({
      output: oaiOutput,
      usage: { input_tokens: 3000, output_tokens: 200 }
    })
    assert.isNotNull(oai)
    assert.strictEqual(oai!.format, "openai_encrypted")
    assert.isNull(oai!.contentText)
    assert.strictEqual(oai!.inputTokens, 3000)
    assert.strictEqual(oai!.tokenCount, 200)
    assert.deepStrictEqual(JSON.parse(oai!.payloadJson), oaiOutput)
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

    // 5b. Predecessor selection for cross-provider readable handoff (1..4) followed by LCM (5..6)
    const pred = selectPredecessorCompaction([antComp], "scope-deepseek", depths, 3)
    assert.strictEqual(pred?.id, "c-ant")
    assert.strictEqual(pred?.degraded, true)

    // 6. Wire injection places Anthropic compaction block directly at messages[0] (assistant role, no synthetic user bridge)
    const injected = injectNativeCompaction(
      "anthropic-messages",
      { model: "claude-fable-5-2", messages: [{ role: "user", content: "Next" }] },
      sameAnt!,
      "scope-ant-direct"
    )
    assert.include(injected.payload.betas as Array<string>, "compact-2026-09-04")
    const injectedMsgs = injected.payload.messages as Array<{ role: string; content: unknown }>
    assert.lengthOf(injectedMsgs, 2)
    assert.strictEqual(injectedMsgs[0]!.role, "assistant", "Compaction block MUST be messages[0] with role assistant")
    assert.strictEqual((injectedMsgs[0]!.content as Array<{ type: string }>)[0]!.type, "compaction")
    assert.strictEqual(injectedMsgs[1]!.role, "user", "Uncovered turns follow directly without synthetic bridges")
    assert.isDefined(injected.compactionPrefixes)
    assert.strictEqual(injected.compactionPrefixes!.size, 1)

    // 7. Scope-mismatch guard refuses to inject a compaction into a different scope
    const mismatch = injectNativeCompaction(
      "anthropic-messages",
      { model: "claude-fable-5-2", messages: [{ role: "user", content: "Next" }] },
      sameAnt!,
      "scope-different-org"
    )
    assert.lengthOf(mismatch.payload.messages as Array<unknown>, 1)
    assert.isUndefined(mismatch.compactionPrefixes)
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

  it.live(
    "preserves parent compaction on sibling branches after chaining, invalidates on context_excluded, skips native compaction when summary model differs from reply model, and keeps readable handoff before follow-up LCM",
    () => {
      const server = lcmServer()
      return Effect.gen(function* () {
        let nativeCompactionCalls = 0
        const fake = enforcingAnthropic({
          reply: () => ({ thinking: "Think.", text: "Summary text from LCM." }),
          compactReply: () => {
            nativeCompactionCalls++
            return `Compaction #${nativeCompactionCalls} summary.`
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
        const antConn = yield* api.CreateConnection({
          kind: "anthropic",
          provider: "anthropic",
          settings: {
            name: "AntChain",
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
          key: "claude-opus-5-5",
          overrides: { context: 16_384, maxOutput: 2048 }
        })
        const oaiConn = yield* api.CreateConnection({
          kind: "openai-responses",
          provider: "openai",
          settings: {
            name: "OaiSummary",
            baseUrl: `${mock.url}/v1`,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          },
          apiKey: "sk-oai-test"
        })
        const oaiModel = yield* api.AddUserModel({
          connectionId: oaiConn.id,
          key: "gpt-6.2",
          overrides: { context: 16_384, maxOutput: 2048 }
        })
        yield* api.ChangeGenerationDefaults({
          change: { model: { connection: antConn.id, model: antModel.id } }
        })
        const workshop = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
        const m1 = yield* posted(
          api.SendMessage({
            chatId: workshop.id,
            parentSlotId: workshop.activeLeafSlotId,
            branch: false,
            content: "Stem 1. " + "alpha ".repeat(220)
          })
        )
        const m2 = yield* posted(
          api.SendMessage({
            chatId: workshop.id,
            parentSlotId: m1.entry.slotId,
            branch: false,
            content: "Stem 2. " + "beta ".repeat(220)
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
        // 1. Compact stem (m1) -> C1 active
        const p1 = yield* reader.PlanSummaries({
          userId: user.id,
          chatId: workshop.id,
          leafSlotId: m2.entry.slotId,
          reason: "reply"
        })
        assert.isAbove(p1.chunks.length, 0)
        yield* writer.EnqueueSummaries({
          userId: user.id,
          chatId: workshop.id,
          leafSlotId: m2.entry.slotId,
          chunks: p1.chunks,
          requestClass: "interactive"
        })
        const j1 = yield* writer.ClaimSummaryJob({ userId: user.id })
        assert.isNotNull(j1)
        yield* server.summarizer().runJob(j1!)
        const compsAfterC1 = yield* api.ListProviderCompactions({
          chatId: workshop.id,
          leafSlotId: m2.entry.slotId
        })
        assert.lengthOf(compsAfterC1, 1)
        const c1Id = compsAfterC1[0]!.id

        // 2. Fork Branch A off m2 BEFORE chaining C2 on Branch B!
        const branchA = yield* posted(
          api.SendMessage({
            chatId: workshop.id,
            parentSlotId: m2.entry.slotId,
            branch: true,
            content: "Branch A continuation."
          })
        )
        const m3 = yield* posted(
          api.SendMessage({
            chatId: workshop.id,
            parentSlotId: m2.entry.slotId,
            branch: true,
            content: "Branch B turn 3. " + "gamma ".repeat(220)
          })
        )
        const m4 = yield* posted(
          api.SendMessage({
            chatId: workshop.id,
            parentSlotId: m3.entry.slotId,
            branch: false,
            content: "Branch B turn 4. " + "delta ".repeat(220)
          })
        )
        // Chain C2 on Branch B
        const p2 = yield* reader.PlanSummaries({
          userId: user.id,
          chatId: workshop.id,
          leafSlotId: m4.entry.slotId,
          reason: "reply"
        })
        assert.isAbove(p2.chunks.length, 0)
        yield* writer.EnqueueSummaries({
          userId: user.id,
          chatId: workshop.id,
          leafSlotId: m4.entry.slotId,
          chunks: p2.chunks,
          requestClass: "interactive"
        })
        const j2 = yield* writer.ClaimSummaryJob({ userId: user.id })
        assert.isNotNull(j2)
        yield* server.summarizer().runJob(j2!)

        // Sibling Branch A STILL sees C1 as active (never superseded!)
        const onBranchA = yield* reader.FindActiveProviderCompactions({
          userId: user.id,
          chatId: workshop.id,
          forkId: branchA.chat.currentForkId,
          leafSlotId: branchA.entry.slotId
        })
        assert.isTrue(
          onBranchA.some((c) => c.id === c1Id && c.status === "active"),
          "chaining on Branch B must NOT supersede parent C1 on sibling Branch A"
        )

        // 3. Excluding a compacted slot (`context_excluded`) immediately invalidates C1 on Branch A!
        yield* writer.SetSlotHidden({
          userId: user.id,
          slotId: m1.entry.slotId,
          forkId: branchA.chat.currentForkId,
          hidden: true
        })
        const onBranchAAfterExclude = yield* reader.FindActiveProviderCompactions({
          userId: user.id,
          chatId: workshop.id,
          forkId: branchA.chat.currentForkId,
          leafSlotId: branchA.entry.slotId
        })
        assert.lengthOf(onBranchAAfterExclude, 0, "excluding a compacted message invalidates the compaction")

        // 4. Cross-provider handoff (C1 on Branch B) followed by LCM when summary model !== reply model:
        //    switch reply model to other (OpenAI) while keeping Anthropic readable C1/C2 ->
        //    plan & summarize a new chunk with different summary model -> ZERO native calls,
        //    and assembled context contains BOTH the readable Anthropic handoff AND the follow-up LCM!
        const callsBeforeDiffModel = nativeCompactionCalls
        yield* writer.AddStateEvent({
          userId: user.id,
          chatId: workshop.id,
          slotId: null,
          versionId: null,
          scope: null,
          data: { key: "model.binding", value: { connection: oaiConn.id, model: oaiModel.id } }
        })
        // Bind summary model back to Anthropic while reply model is OpenAI (mismatched models!).
        yield* writer.AddStateEvent({
          userId: user.id,
          chatId: workshop.id,
          slotId: null,
          versionId: null,
          scope: "summarizer",
          data: { key: "model.binding", value: { connection: antConn.id, model: antModel.id } }
        })
        const m5 = yield* posted(
          api.SendMessage({
            chatId: workshop.id,
            parentSlotId: m4.entry.slotId,
            branch: false,
            content: "Branch B turn 5. " + "epsilon ".repeat(220)
          })
        )
        const m6 = yield* posted(
          api.SendMessage({
            chatId: workshop.id,
            parentSlotId: m5.entry.slotId,
            branch: false,
            content: "Branch B turn 6. " + "zeta ".repeat(220)
          })
        )
        const p3 = yield* reader.PlanSummaries({
          userId: user.id,
          chatId: workshop.id,
          leafSlotId: m6.entry.slotId,
          reason: "reply"
        })
        assert.isAbove(p3.chunks.length, 0)
        yield* writer.EnqueueSummaries({
          userId: user.id,
          chatId: workshop.id,
          leafSlotId: m6.entry.slotId,
          chunks: p3.chunks,
          requestClass: "interactive"
        })
        const j3 = yield* writer.ClaimSummaryJob({ userId: user.id })
        assert.isNotNull(j3)
        yield* server.summarizer().runJob(j3!)
        assert.strictEqual(
          nativeCompactionCalls,
          callsBeforeDiffModel,
          "mismatched summary model vs reply model skips native compaction (preventing infinite loop)"
        )
        // Assembling on OpenAI (reply model) includes BOTH Anthropic's readable handoff (early turns)
        // AND the follow-up LCM summary (later turns) — earlier turns are NEVER dropped!
        const assembledCross = yield* reader.AssembleContext({
          userId: user.id,
          chatId: workshop.id,
          slotId: m6.entry.slotId,
          versionId: m6.entry.version.id,
          now: Date.now(),
          timeZone: "UTC",
          frozen: {}
        })
        const crossGen = JSON.parse(assembledCross.generation) as {
          request: { messages: ReadonlyArray<{ content: string }> }
        }
        const joinedCross = crossGen.request.messages.map((m) => m.content).join("\n")
        assert.include(joinedCross, "Compaction #2 summary.", "readable predecessor compaction is retained before LCM")
        assert.include(joinedCross, "Summary text from LCM.", "follow-up LCM summary is included after predecessor")
      }).pipe(Effect.scoped, Effect.provide(server.layer))
    }
  )
})
