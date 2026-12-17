import { Worker } from "node:worker_threads"
import { Effect } from "effect"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { Summary } from "@dreamspan/shared/lcm.ts"
import { databaseFile } from "../../src/db/connection.ts"
import type { Writer } from "../../src/db/Database.ts"
import { effectiveOverrideSql } from "../../src/db/forkState.ts"

interface PendingFixture {
  readonly resolve: (results: Array<Array<Record<string, unknown>>>) => void
  readonly reject: (error: Error) => void
}

let sharedWorker: Worker | undefined
let nextRequestId = 1
const pending = new Map<number, PendingFixture>()

const getFixtureWorker = () => {
  if (sharedWorker) return sharedWorker
  const worker = new Worker(process.env.RP_TEST_LCM_FIXTURE_WORKER ?? new URL("./lcmFixtureWorker.ts", import.meta.url))
  worker.unref()
  worker.on("message", (message: { id: number; error?: string; results: Array<Array<Record<string, unknown>>> }) => {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(message.error))
    else entry.resolve(message.results)
  })
  const failAll = (error: Error) => {
    if (sharedWorker === worker) sharedWorker = undefined
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  }
  worker.on("error", (error) => failAll(error instanceof Error ? error : new Error(String(error))))
  worker.on("exit", (code) => {
    if (pending.size > 0) failAll(new Error(`fixture worker exited ${code} with ${pending.size} pending request(s)`))
    else if (sharedWorker === worker) sharedWorker = undefined
  })
  sharedWorker = worker
  return worker
}

export const fixtureSql = (
  dataDir: string,
  statements: ReadonlyArray<{ sql: string; params?: ReadonlyArray<string | number | null> }>,
  options: { readonly readOnly?: boolean } = {}
) =>
  Effect.tryPromise(
    () =>
      new Promise<Array<Array<Record<string, unknown>>>>((resolve, reject) => {
        const id = nextRequestId++
        pending.set(id, { resolve, reject })
        const worker = getFixtureWorker()
        worker.postMessage({ id, dbPath: databaseFile(dataDir), statements, readOnly: options.readOnly ?? false })
      })
  )

/** A synthetic id as an SQL literal. */
const quoted = (id: string) => `'${id.replaceAll("'", "''")}'`

/**
 * Whether a request to do a summary or a job again stands in the fork, by the lineage rule the
 * planner reads it with (`effectiveOverrideSql`). Only the server writes one now: a click answers
 * its own at once; stored ones wait for the next reply.
 */
export const rerunStanding = (dataDir: string, forkId: string, targetId: string) =>
  Effect.map(
    fixtureSql(
      dataDir,
      [
        {
          sql: `SELECT flag FROM fork_overrides WHERE id = ${effectiveOverrideSql("summary_rerun", quoted(forkId), quoted(targetId))}`
        }
      ],
      { readOnly: true }
    ),
    ([rows]) => rows![0]?.["flag"] === 1
  )

export const summaryJob = (
  dataDir: string,
  chatId: string,
  firstSlotId: string,
  lastSlotId: string,
  children: ReadonlyArray<Summary> = []
) =>
  Effect.gen(function* () {
    const jobId = uuidv7(),
      rolloutId = uuidv7()
    const level = children.length ? Math.max(...children.map((s) => s.level)) + 1 : 1
    yield* fixtureSql(dataDir, [
      {
        sql: "INSERT INTO summarization_jobs(id,chat_id,level,first_slot_id,last_slot_id,status,target_token_count,input_child_ids,created_at,updated_at) VALUES(?,?,?,?,?,'processing',600,?,1,1)",
        params: [
          jobId,
          chatId,
          level,
          firstSlotId,
          lastSlotId,
          children.length ? JSON.stringify(children.map((s) => s.id)) : null
        ]
      },
      {
        sql: "INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at) VALUES(?,?,?,'running','summarizer','background',1,1)",
        params: [rolloutId, chatId, level === 1 ? "summarize" : "condense"]
      }
    ])
    return { jobId, rolloutId }
  })

export const completeFixture = (
  dataDir: string,
  writer: Writer["Service"],
  userId: Parameters<Writer["Service"]["CompleteSummary"]>[0]["userId"],
  chatId: string,
  inputs: Summary["inputs"],
  children: ReadonlyArray<Summary> = [],
  /** Text after the encoded lineage, to give a summary some weight. */
  pad = ""
) =>
  Effect.gen(function* () {
    const first = children[0]?.firstSlotId ?? inputs[0]!.slotId
    const last = children.at(-1)?.lastSlotId ?? inputs.at(-1)!.slotId
    const job = yield* summaryJob(dataDir, chatId, first, last, children)
    return yield* writer.CompleteSummary({
      userId,
      ...job,
      content: JSON.stringify(children.length ? children.map((s) => [s.id, s.revisionId]) : inputs) + pad,
      status: "complete",
      inputs,
      children: children.map((s) => ({ summaryId: s.id, revisionId: s.revisionId }))
    })
  })
