import { assert } from "@effect/vitest"
import { Effect } from "effect"
import type { SlotId } from "@dreamspan/shared/chat.ts"
import type { ContextSnapshot } from "../../src/assembler/types.ts"
import type { lcmHarness } from "./lcmHarness.ts"

/** Assemble real inline request pins with a synthetic router model, without dispatching a request. */
export const inlineRequests = (h: Effect.Success<ReturnType<typeof lcmHarness>>) =>
  Effect.gen(function* () {
    const connection = yield* h.api.CreateConnection({
      kind: "openrouter",
      settings: {
        name: "Synthetic router",
        baseUrl: `${h.mock.url}/api/v1`,
        compat: {},
        cacheTtlS: null,
        maxConcurrent: null,
        presetOverrideRefId: null
      },
      apiKey: "sk-synthetic"
    })
    const model = yield* h.api.AddUserModel({
      connectionId: connection.id,
      key: "openai/gpt-6.2",
      overrides: { context: 16384, tools: true }
    })
    return (stageId: string, target = h.rows.at(-1)!) =>
      Effect.gen(function* () {
        const built = yield* h.reader.AssembleContext({
          userId: h.userId,
          chatId: h.chat.id,
          slotId: target.slotId,
          versionId: target.version.id,
          model: { connection: connection.id, model: model.id },
          now: Date.now(),
          timeZone: "UTC",
          frozen: null,
          agent: {
            instructions: "Review the story.",
            speakerCardOnly: false,
            stageKind: stageId ? "stage" : "reply",
            stageId: stageId || "reply",
            stageContinuity: "persistent",
            stageThinkingMode: "all"
          }
        })
        const inline = (JSON.parse(built.snapshot) as ContextSnapshot).request.inlineCompaction
        assert.isDefined(inline?.stagePrefix)
        return {
          stageId: inline!.stageId,
          beforeSlotId: inline!.beforeSlotId as SlotId,
          ...(inline!.noteSources ? { noteSources: inline!.noteSources } : {}),
          stagePrefix: inline!.stagePrefix!
        }
      })
  })
