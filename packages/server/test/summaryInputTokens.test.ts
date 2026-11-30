import { assert, it } from "@effect/vitest"
import { NewVersion } from "@dreamspan/shared/chat.ts"
import type { Summary } from "@dreamspan/shared/lcm.ts"
import { Effect } from "effect"
import { tokensOf } from "../src/assembler/st.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { completeFixture, fixtureSql, summaryJob } from "./support/lcmFixtures.ts"

// What a summary compacted (the Summaries tab's "from ~38k"), recorded when it's written.
it.live("a summary records the tokens it compacted: its messages, its frozen count, or its parts", () => {
  const config = testConfig()
  return Effect.gen(function* () {
    const api = yield* client(),
      user = yield* api.Whoami(),
      writer = yield* Writer,
      reader = yield* Reader
    const chat = yield* writer.CreateChat({
      userId: user.id,
      kind: "rp",
      status: "active",
      title: "Synthetic",
      participants: [],
      greeting: null
    })
    const texts = ["Message one", "A second, longer synthetic message", "Third", "Fourth message here"]
    const inputs: Array<Summary["inputs"][number]> = []
    for (const content of texts) {
      const entry = yield* writer.AppendMessage({
        userId: user.id,
        chatId: chat.id,
        parentSlotId: inputs.at(-1)?.slotId ?? null,
        branch: false,
        version: new NewVersion({
          speakerEntityId: null,
          writer: "human",
          content,
          status: "complete",
          macroMode: "verbatim",
          origin: "user_written"
        }),
        commitDraft: null
      })
      inputs.push({ slotId: entry.slotId, versionId: entry.version.id, amendCount: 0 })
    }
    // No frozen request: the messages' text, as the planner's estimate counts it.
    const a = yield* completeFixture(config.dataDir, writer, user.id, chat.id, inputs.slice(0, 2))
    assert.strictEqual(
      a.inputTokens,
      texts.slice(0, 2).reduce((n, content) => n + tokensOf({ content }), 0)
    )
    // A frozen request: the count the reader froze with its inputs (images and workshop material in it).
    const job = yield* summaryJob(config.dataDir, chat.id, inputs[2]!.slotId, inputs[3]!.slotId)
    yield* fixtureSql(config.dataDir, [
      { sql: "UPDATE summarization_jobs SET rollout_id=? WHERE id=?", params: [job.rolloutId, job.jobId] },
      {
        sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json) VALUES(?,?)",
        params: [
          job.rolloutId,
          JSON.stringify({ summaryJob: { id: job.jobId, inputs: inputs.slice(2, 4), children: [], inputTokens: 1234 } })
        ]
      }
    ])
    const b = yield* writer.CompleteSummary({
      userId: user.id,
      ...job,
      content: "Synthetic summary of three and four.",
      status: "complete",
      inputs: inputs.slice(2, 4),
      children: []
    })
    assert.strictEqual(b.inputTokens, 1234)
    // A condensation: its parts at the revisions it condensed.
    const top = yield* completeFixture(config.dataDir, writer, user.id, chat.id, [], [a, b], " TOP")
    assert.strictEqual(top.inputTokens, a.tokens + b.tokens)
    // The Summaries tab's rows carry it.
    const state = yield* reader.GetLcmState({ userId: user.id, chatId: chat.id, leafSlotId: inputs.at(-1)!.slotId })
    assert.strictEqual(state.layer.find((s) => s.id === top.id)?.inputTokens, a.tokens + b.tokens)
  }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
})
