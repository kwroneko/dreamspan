// A summary that finished while its batch still has a job live is listed at once: the Summaries
// panel and the chat's summarized marks read GetLcmState's layer and cursor, which must not wait
// for the batch's last job (owner, 2026-11-30: 1–48 showed only once 49–57 finished).
import { assert, it } from "@effect/vitest"
import { NewVersion } from "@dreamspan/shared/chat.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect } from "effect"
import * as Database from "../src/db/Database.ts"
import type { AppendResult } from "../src/db/ops.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { tempDir } from "./support/tempDir.ts"
import { testWorkers } from "./support/bundles.ts"

it.live("a finished summary shows while the rest of its batch is still being written", () => {
  const dataDir = tempDir("lcm-state-live-batch")
  return Effect.gen(function* () {
    const writer = yield* Database.Writer
    const reader = yield* Database.Reader
    const userId = (yield* writer.EnsureUser({ handle: "synthetic", displayName: "Synthetic" })).id
    const chat = yield* writer.CreateChat({
      userId,
      kind: "rp",
      status: "active",
      title: "Synthetic",
      participants: [],
      greeting: null
    })
    const forkId = chat.currentForkId!
    yield* writer.AddStateEvent({
      userId,
      chatId: chat.id,
      slotId: null,
      versionId: null,
      scope: null,
      data: { key: "lcm.settings", value: { enabled: true } }
    })
    const entries: Array<AppendResult> = []
    let parent = null
    for (let n = 0; n < 8; n++) {
      const made: AppendResult = yield* writer.AppendMessage({
        userId,
        chatId: chat.id,
        forkId,
        parentSlotId: parent,
        branch: false,
        commitDraft: null,
        version: new NewVersion({
          speakerEntityId: null,
          writer: "human",
          content: `Synthetic ${n}`,
          status: "complete",
          macroMode: "verbatim",
          origin: "user_written"
        })
      })
      entries.push(made)
      parent = made.slotId
    }
    // One batch of two chunks: messages 1–3 and 4–6. The first finishes, the second is pending.
    const batchId = uuidv7()
    const first = { jobId: uuidv7(), rolloutId: uuidv7() }
    const second = uuidv7()
    yield* fixtureSql(dataDir, [
      {
        sql: "INSERT INTO summarization_jobs(id,chat_id,level,first_slot_id,last_slot_id,status,target_token_count,batch_id,created_at,updated_at) VALUES(?,?,1,?,?,'processing',600,?,1,1)",
        params: [first.jobId, chat.id, entries[0]!.slotId, entries[2]!.slotId, batchId]
      },
      {
        sql: "INSERT INTO summarization_jobs(id,chat_id,level,first_slot_id,last_slot_id,status,target_token_count,batch_id,created_at,updated_at) VALUES(?,?,1,?,?,'pending',600,?,2,2)",
        params: [second, chat.id, entries[3]!.slotId, entries[5]!.slotId, batchId]
      },
      {
        sql: "INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at) VALUES(?,?,'summarize','running','summarizer','background',1,1)",
        params: [first.rolloutId, chat.id]
      }
    ])
    const inputs = entries.slice(0, 3).map((e) => ({ slotId: e.slotId, versionId: e.version.id, amendCount: 0 }))
    const done = yield* writer.CompleteSummary({
      userId,
      ...first,
      content: "Synthetic summary of the first three messages",
      status: "complete",
      inputs,
      children: []
    })
    const state = yield* reader.GetLcmState({ userId, chatId: chat.id, forkId, leafSlotId: parent! })
    assert.isTrue(state.enabled)
    assert.deepStrictEqual(
      state.layer.map((s) => [s.id, s.from, s.to]),
      [[done.id, 1, 3]],
      "the finished summary is listed though its batch has a job pending"
    )
    assert.strictEqual(state.cursorDepth, 2, "its messages count as summarized at the same moment")
    assert.deepStrictEqual(
      state.jobs.map((j) => [j.id, j.from, j.to, j.status]),
      [[second, 4, 6, "pending"]],
      "the rest of the batch is still being written"
    )
  }).pipe(Effect.provide(Database.layer({ dataDir, readers: 1, allowNetworkFs: false, ...testWorkers })), Effect.scoped)
})
