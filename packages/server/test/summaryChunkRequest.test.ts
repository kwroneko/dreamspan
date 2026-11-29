// A long chat with a card and a greeting, summarized from scratch: each level-1 request says
// which messages it covers (the cards and earlier summaries are reference only), and a reasoning
// summary model gets room for its thinking on top of the summary's own allowance.
import { assert } from "@effect/vitest"
import { newCardDoc } from "@dreamspan/shared/editing.ts"
import { Effect } from "effect"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { lcmHarness, lcmTest, type Reply, requestsTo } from "./support/lcmHarness.ts"
import type { Recorded } from "./support/mockProvider.ts"

/** A stand-in for a model that thinks for 600 tokens before a 120-token summary, in one output limit. */
const thinker = (request: Recorded): Reply => ({
  text: "A summary.",
  finish: Number(request.body?.max_tokens) < 600 + 120 ? "length" : "stop"
})

const text = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((p: { text?: string }) => p.text ?? "").join("")
      : ""

const longChat = (server: Parameters<typeof lcmHarness>[0], reasoning: boolean) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, {
      messages: 64,
      message: (n) =>
        n === 0
          ? "GREETING: the tavern door creaks open. " + "Rain on the roof. ".repeat(8)
          : `Turn ${n}. ` + "They walk on through the hills. ".repeat(12),
      settings: { leafInput: 600, leafTarget: 150 },
      ...(reasoning ? { summarizer: thinker } : {})
    })
    // The summary model: one that reasons (with an effort set), or one known not to.
    const model = yield* h.api.AddUserModel({
      connectionId: h.connection.id,
      key: reasoning ? "reasoning-model" : "plain-model",
      overrides: {
        context: 8192,
        tools: true,
        reasoning,
        settings: {
          samplers: {
            openai_max_context: 8192,
            openai_max_tokens: 512,
            ...(reasoning ? { reasoning_effort: "low" as const } : {})
          }
        }
      }
    })
    yield* h.api.ChangeGenerationDefaults({ change: { summarizer: { connection: h.connection.id, model: model.id } } })
    const card = yield* h.writer.CreateEntity({
      userId: h.userId,
      kind: "card",
      label: "Mira",
      subtitle: "",
      schemaVersion: 1,
      origin: "user",
      sourcePath: null,
      doc: { ...newCardDoc("Mira"), description: "CARD-DEFINITION: Mira is a wandering cartographer." }
    })
    yield* h.writer.AddStateEvent({
      userId: h.userId,
      chatId: h.chat.id,
      slotId: null,
      versionId: null,
      scope: null,
      data: { key: "participant.join", value: { entity: card.entityId } }
    })
    yield* h.settle
    const sent = requestsTo(h.mock, reasoning ? "reasoning-model" : "plain-model").filter((r) =>
      text(((r.body?.messages ?? []) as Array<{ content: unknown }>).at(-1)?.content).startsWith("Pause the roleplay")
    )
    return { h, sent }
  })

lcmTest(
  "each summary request names its chunk, and the cards and earlier summaries are reference",
  (server) =>
    Effect.gen(function* () {
      const { h, sent } = yield* longChat(server, false)
      assert.isAbove(sent.length, 3)
      for (const [n, r] of sent.entries()) {
        const messages = (r.body?.messages ?? []) as Array<{ role: string; content: unknown }>
        const all = messages.map((m) => text(m.content))
        const instruction = all.at(-1)!
        // The cards are still there, before the chunk, for reference.
        assert.isTrue(all.some((m) => m.includes("CARD-DEFINITION")))
        const chunk = all.filter((m) => /^(GREETING|Turn \d+)/.test(m))
        assert.isAbove(chunk.length, 1)
        const opens = (m: string) => m.split(" ").slice(0, 3).join(" ")
        assert.include(instruction, `only the ${chunk.length} chat messages`)
        assert.include(instruction, `from the one beginning "${opens(chunk[0]!)}`)
        assert.include(instruction, `to the one beginning "${opens(chunk.at(-1)!)}`)
        assert.include(instruction, "character descriptions")
        assert.include(instruction, "don't summarize or restate it")
        if (n === 0) {
          assert.match(chunk[0]!, /^GREETING/)
          assert.notInclude(instruction, "after the last summary")
        } else {
          assert.include(instruction, "after the last summary")
          assert.include(instruction, "earlier summaries)")
          assert.notInclude(chunk.join("\n"), "GREETING")
          assert.isTrue(all.some((m) => m.includes(`<summary level="1"`)))
        }
        // A plain model: the summary's own allowance, 2.5 times the 150-token target.
        assert.strictEqual(r.body?.max_tokens, 375)
      }
      // The replies ended normally: none is cut short.
      const [rows] = yield* fixtureSql(h.dataDir, [
        { sql: "SELECT status FROM summaries WHERE chat_id=? AND level=1", params: [h.chat.id] }
      ])
      assert.isAbove(rows!.length, 3)
      for (const row of rows!) assert.strictEqual(row.status, "complete")
    }),
  { timeout: 120_000 }
)

lcmTest(
  "a reasoning summary model gets room for its effort's thinking on top of the summary's allowance",
  (server) =>
    Effect.gen(function* () {
      const { h, sent } = yield* longChat(server, true)
      assert.isAbove(sent.length, 3)
      // With room for its thinking, its summaries end normally and none is cut short.
      const [rows] = yield* fixtureSql(h.dataDir, [
        { sql: "SELECT status FROM summaries WHERE chat_id=? AND level=1", params: [h.chat.id] }
      ])
      assert.isAbove(rows!.length, 3)
      for (const row of rows!) assert.strictEqual(row.status, "complete")
      // 375 for the summary, and 2,048 for thinking at low effort (lcm/request.ts THINKING_TOKENS).
      for (const r of sent) assert.strictEqual(r.body?.max_tokens, 375 + 2048)
    }),
  { timeout: 120_000 }
)
