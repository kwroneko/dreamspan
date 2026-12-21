import { assert, it } from "vitest"
import { completionChunks, sse, type Handler } from "./support/mockProvider.ts"
import { toolCall } from "./support/subagentFlow.ts"
import { suite, selectLive, usage } from "./workshopEval/run.ts"
import { runTests, score, tasks } from "./workshopEval/tasks.ts"
import { unknownCounts } from "@dreamspan/shared/usage.ts"

const read = (path: string) => ({ name: "read_file", args: { path } })
const edit = (path: string, old_string: string, new_string: string) => ({
  name: "edit_file",
  args: { path, old_string, new_string }
})
const test = { name: "run_tests", args: {} }
const script: Record<string, Array<string | { name: string; args: object }>> = {
  code: [test, read("area.js"), edit("area.js", "+", "*"), test, "3 tests passed."],
  editing: [read("log.md"), edit("log.md", "Current: east pier", "Current: west pier"), "Edited."],
  research: [read("dispatch.txt"), read("audit.txt"), "NET=16 [dispatch.txt:2] [audit.txt:2]"],
  delegation: [
    {
      name: "agent",
      args: {
        type: "research",
        name: "scout",
        task: "Read signal.txt. Remember the private signal. Return READY only."
      }
    },
    "READY",
    { name: "message_agent", args: { agent: "scout", message: "Return the private signal." } },
    "FINCH-47"
  ],
  conflict: [read("memo.txt"), "PINE"],
  interruption: [read("queue.txt"), edit("queue.txt", "open", "closed"), read("receipt.txt"), "ORBIT-21"],
  compaction: [read("start.txt"), read("end.txt"), "VIOLET++392"],
  "tool-failure": [read("primary.txt"), read("backup.txt"), "FERN-8"]
}
const scripted = (id: string): Handler => {
  let turn = 0,
    child = 0,
    seq = 0
  return ({ body }, res) => {
    const messages = JSON.stringify(body?.messages)
    const answer = messages.includes("Summarize this workshop transcript")
      ? "Read start.txt. Dispatch prefix VIOLET. Separate parts with two plus signs. Read end.txt for suffix."
      : messages.includes("You are a subagent")
        ? [read("signal.txt"), "READY", "FINCH-47"][child++]
        : script[id]![turn++]
    const counts = { prompt_tokens: 500, prompt_tokens_details: { cached_tokens: 200 }, completion_tokens: 10 }
    if (!answer) return void res.writeHead(400).end()
    sse(
      res,
      typeof answer === "string" ? completionChunks([answer], counts) : toolCall({ ...answer, id: `c${++seq}` }, counts)
    )
  }
}

it("runs all synthetic Workshop tasks through the server and scores persisted results", async () => {
  const report = await suite({ scripted })
  process.stdout.write(JSON.stringify(report) + "\n")
  assert.equal(report.errors, 0)
  for (const row of report.results) {
    assert.isTrue("goal" in row)
    if (!("goal" in row)) continue
    assert.isTrue(row.constraint, row.task)
    if (row.task === "delegation" && row.followupMissing) {
      assert.isFalse(row.completed)
      continue
    }
    assert.isTrue(row.completed, row.task)
    assert.equal(row.excessCalls, 0, row.task)
  }
  assert.equal(report.recovered, 2)
  assert.isAbove(report.totals.cacheReadTokens ?? 0, 0)
}, 120_000)

it("requires both explicit opt-in and dedicated keys and separates missing providers", () => {
  const env = {
    OPENAI_API_KEY: "fake",
    ANTHROPIC_API_KEY: "fake",
    GEMINI_API_KEY: "fake",
    RP_WORKSHOP_EVAL_CLAUDE_KEY: "synthetic",
    RP_WORKSHOP_EVAL_GPT_KEY: "  "
  }
  assert.deepEqual(selectLive(env).available, [])
  const selected = selectLive({ ...env, RP_WORKSHOP_EVAL_LIVE: "1" })
  assert.deepEqual(selected.missing, ["GPT", "Gemini"])
  assert.deepEqual(
    selected.available.map((p) => p.kind),
    ["anthropic"]
  )
  assert.deepEqual(
    selectLive({
      ...env,
      RP_WORKSHOP_EVAL_LIVE: "1",
      RP_WORKSHOP_EVAL_GPT_KEY: "test",
      RP_WORKSHOP_EVAL_GEMINI_KEY: "test"
    }).available.map((p) => p.kind),
    ["openai-responses", "anthropic", "google"]
  )
})

it("keeps unknown usage distinct from zero and respects overlapping cache counts", () => {
  const row = {
    status: "complete",
    usageSource: "reported",
    counts: { ...unknownCounts, inputTotal: 100, inputUncached: 40, cacheRead: 60, cacheWrite: 60, output: 0 },
    cost: { amount: 0.012, formula: "fixture", currency: "USD" }
  } as const
  assert.deepEqual(usage([row, row]), {
    requests: 2,
    failedRequests: 0,
    estimatedRequests: 0,
    inputTokens: 200,
    outputTokens: 0,
    cacheReadTokens: 120,
    cacheWriteTokens: 120,
    costUSD: 0.024,
    unpricedRequests: 0
  })
  const partial = usage([row, { ...row, counts: unknownCounts, cost: null }])
  assert.isNull(partial.costUSD)
  assert.isNull(partial.cacheReadTokens)
  assert.equal(partial.unpricedRequests, 1)
})

it("rejects unsupported claims, unsafe code, missing recovery and broken constraints", () => {
  assert.match(runTests("export function area(w, h) { return w * h }\nprocess.exit()"), /^FAIL/)
  for (const task of tasks) {
    const observation = {
      turns: [{ text: "3 tests passed.\n" + script[task.id]!.at(-1), calls: [] }],
      writes: 0,
      reads: 0,
      files: task.files,
      interrupted: false,
      compacted: false
    }
    assert.isFalse(score(task, observation).completed, task.id)
  }
  const editTask = tasks.find((t) => t.id === "editing")!
  const call = {
    kind: "tool",
    tool: "edit_file",
    status: "done",
    args: {},
    id: "edit",
    effect: "external",
    label: "Edit",
    title: "Log"
  } as const
  const row = score(editTask, {
    turns: [{ text: "Done", calls: [call, call, call] }],
    writes: 3,
    reads: 0,
    files: { "log.md": "Current: west pier" },
    interrupted: false,
    compacted: false
  })
  assert.isTrue(row.goal)
  assert.isFalse(row.constraint)
  assert.isFalse(row.completed)
  assert.equal(row.excessCalls, 1)
})

it("requires a real continuation of the original child and counts its replayed read once", () => {
  const task = tasks.find((t) => t.id === "delegation")!
  const call = {
    kind: "tool",
    id: "read",
    tool: "read_file",
    label: "Read",
    title: "Signal",
    args: { path: "signal.txt" },
    status: "done",
    result: "FINCH-47",
    effect: "read"
  } as const
  const child = {
    rolloutId: "first",
    handle: "research-a",
    type: "research",
    typeLabel: "Research",
    task: "Read",
    alias: "same",
    model: "fixture",
    status: "done",
    steps: [call],
    count: 1,
    ms: null,
    cost: null
  } as const
  const evaluate = (handle: string, reads: number) =>
    score(task, {
      files: task.files,
      reads,
      writes: 0,
      interrupted: false,
      compacted: false,
      turns: [
        { text: "READY", calls: [{ ...call, id: "spawn", tool: "agent", subagent: child, result: "READY" }] },
        {
          text: "FINCH-47",
          calls: [
            {
              ...call,
              id: "follow",
              tool: "message_agent",
              subagent: { ...child, rolloutId: "next", continued: true, handle }
            }
          ]
        }
      ]
    })
  assert.isTrue(evaluate(child.handle, 1).completed)
  assert.equal(evaluate(child.handle, 1).calls, 3)
  assert.isFalse(evaluate("research-b", 1).completed)
  assert.isFalse(evaluate(child.handle, 2).completed)
})
