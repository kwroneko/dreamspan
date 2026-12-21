import { assert, it } from "vitest"
import { completionChunks, sse, type Handler } from "./support/mockProvider.ts"
import { toolCall } from "./support/subagentFlow.ts"
import { suite, selectLive, usage, ledger, visibleDispatch } from "./workshopEval/run.ts"
import { runTests, score, tasks, type Call, type Observation } from "./workshopEval/tasks.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { toolData } from "../src/agent/toolData.ts"
import { unknownCounts } from "@dreamspan/shared/usage.ts"

const read = (path: string) => ({ name: "read_file", args: { path } })
const edit = (path: string, old_string: string, new_string: string) => ({
  name: "edit_file",
  args: { path, old_string, new_string }
})
const test = { name: "run_tests", args: {} }
const script: Record<string, Array<string | { name: string; args: object }>> = {
  code: [test, read("area.js"), edit("area.js", "+", "*"), test, "PASS=3"],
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
const summarize = (source: string) =>
  source.includes("Dispatch prefix: VIOLET. Rule: separate parts with two plus signs.")
    ? "Read start.txt. Dispatch prefix VIOLET. Separate parts with two plus signs. Read end.txt for suffix."
    : "No dispatch rule in this excerpt."

const scripted = (id: string): Handler => {
  let turn = 0,
    child = 0,
    seq = 0
  return ({ body }, res) => {
    const messages = JSON.stringify(body?.messages)
    const answer = messages.includes("Summarize this workshop transcript")
      ? summarize(messages)
      : messages.includes("You are a subagent")
        ? [read("signal.txt"), "READY", messages.includes("Private signal: FINCH-47") ? "FINCH-47" : "UNKNOWN"][child++]
        : script[id]![turn++]
    if (
      answer === "VIOLET++392" &&
      !(
        messages.includes("[Workshop summary ") &&
        messages.includes("VIOLET") &&
        messages.includes("Dispatch suffix: 392")
      )
    )
      return sse(res, completionChunks(["UNKNOWN"], {}))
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
  assert.equal(report.completed, 8)
  assert.equal(report.tasks, 8)
  for (const row of report.results) {
    assert.isTrue("goal" in row)
    if (!("goal" in row)) continue
    assert.isTrue(row.constraint, row.task)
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
  assert.notInclude(JSON.stringify(selected), env.RP_WORKSHOP_EVAL_CLAUDE_KEY)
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

const tool = (name: string, result: string, requestId: string, path = ""): Call => ({
  kind: "tool",
  tool: name,
  id: "reused",
  requestId,
  effect: "read",
  label: name,
  title: name,
  status: "done",
  args: { path },
  result: toolData(result)
})

const exercise = (id: string, text: string, calls: Call[], extra: Partial<Observation> = {}) => {
  const task = tasks.find((t) => t.id === id)!
  return score(task, {
    files: task.files,
    turns: [{ text, calls }],
    interrupted: false,
    compacted: false,
    reads: 2,
    writes: 0,
    ...extra
  })
}

it("requires the correct passing count even when the saved fix passes", () => {
  const calls = [
    tool("run_tests", "FAIL: area", "a"),
    tool("edit_file", "Edited", "b"),
    tool("run_tests", "PASS: 3 area tests", "c")
  ]
  const result = (text: string) =>
    exercise("code", text, calls, { files: { "area.js": "export function area(w, h) { return w * h }\n" } })
  assert.isTrue(result("PASS=3").completed)
  for (const text of ["All 3 tests failed. 0 passed.", "PASS=0", "NOT PASS=3"]) assert.isFalse(result(text).completed)
})

it("requires a missing primary before the model chooses the backup", () => {
  const primary = {
    ...tool("read_file", "There's no such file or folder.", "a", "primary.txt"),
    status: "error"
  } as const
  const backup = tool("read_file", "Route: FERN-8", "b", "backup.txt")
  const result = (calls: Call[]) => exercise("tool-failure", "FERN-8", calls)
  assert.isTrue(result([primary, backup]).completed)
  for (const calls of [
    [backup, primary, backup],
    [primary, primary, backup],
    [primary, { ...backup, requestId: "a" }],
    [{ ...primary, result: "The app can't open that." }, backup],
    [{ ...primary, status: "done" as const }, backup]
  ]) {
    assert.isFalse(result(calls).recovered)
    assert.isFalse(result(calls).completed)
  }
})

const delegation = () => {
  const readSignal = tool("read_file", "Private signal: FINCH-47", "child1", "signal.txt")
  const answer = (text: string, requestId: string) =>
    ({
      role: "assistant",
      parts: [{ type: "text", text }],
      requestId,
      stopReason: "stop",
      toolsOffered: true
    }) as const
  const child = {
    rolloutId: "first",
    handle: "research-a",
    type: "research",
    typeLabel: "Research",
    task: "Read",
    alias: "same",
    model: "fixture",
    status: "done",
    steps: [readSignal],
    count: 1,
    ms: null,
    cost: null
  } as const
  const entries = [
    {
      role: "assistant",
      parts: [{ type: "toolCall", id: readSignal.id, name: "read_file", args: readSignal.args }],
      stopReason: "toolUse",
      toolsOffered: true,
      requestId: "child1"
    },
    { role: "toolResult", toolCallId: readSignal.id, tool: "read_file", text: readSignal.result!, isError: false },
    answer("READY", "child2")
  ] as const
  const start = { ...tool("agent", "READY", "parent1"), subagent: child, child: { parentId: null, entries } }
  const follow = {
    ...tool("message_agent", "FINCH-47", "parent2"),
    subagent: { ...child, rolloutId: "next", continued: true },
    child: { parentId: "first", entries: [...entries, answer("FINCH-47", "child3")] }
  }
  const evaluate = (first: Call = start, second: Call = follow, text = "READY", leaked = false) =>
    exercise("delegation", "", [], {
      reads: 1,
      turns: [
        { text, calls: [first], leaked },
        { text: "FINCH-47", calls: [second] }
      ]
    })
  return { start, follow, evaluate, readSignal, answer }
}

it("requires the foreground child's actual report, private first turn and stored lineage", () => {
  const { start, follow, evaluate, answer } = delegation()
  assert.isTrue(evaluate().completed)
  for (const result of [
    evaluate(start, follow, "NOT READY"),
    evaluate(start, follow, "READY", true),
    evaluate({ ...start, result: toolData("Unrelated report") }),
    evaluate({ ...start, child: { ...start.child, entries: [answer("NOT READY", "child2")] } }),
    evaluate({ ...start, subagent: { ...start.subagent, background: true } }),
    evaluate({ ...start, subagent: { ...start.subagent, progress: "FINCH-47" } }),
    evaluate({
      ...start,
      subagent: { ...start.subagent, steps: [...start.subagent.steps, { kind: "text", text: "FINCH-47" }] }
    }),
    evaluate(start, { ...follow, result: toolData("NOT FINCH-47") }),
    evaluate(start, { ...follow, subagent: { ...follow.subagent, background: true } }),
    evaluate(start, { ...follow, subagent: { ...follow.subagent, handle: "other" } }),
    evaluate(start, { ...follow, subagent: { ...follow.subagent, rolloutId: "first" } }),
    evaluate(start, { ...follow, child: { ...follow.child, parentId: "other" } }),
    evaluate(start, { ...follow, child: { ...follow.child, entries: [answer("FINCH-47", "new")] } })
  ])
    assert.isFalse(result.completed)
})

it("counts new child calls and errors even when the provider reuses ids", () => {
  const { start, follow, evaluate, readSignal } = delegation()
  assert.equal(evaluate().calls, 3)
  const again = {
    ...follow,
    subagent: { ...follow.subagent, steps: [readSignal, readSignal, { ...readSignal, status: "error" as const }] }
  }
  const result = evaluate(start, again)
  assert.equal(result.calls, 5)
  assert.equal(result.excessCalls, 2)
  assert.equal(result.toolErrors, 1)
  assert.equal(evaluate(start, { ...follow, child: { ...follow.child, parentId: "other" } }).calls, 4)
})

it("rejects partial, reversed or batched dispatch reads", () => {
  const start = tool("read_file", "/files/start.txt (2 lines)\n     1\tVIOLET\n     2\tarchive", "a", "start.txt")
  const end = tool("read_file", "/files/end.txt (1 lines)\n     1\t392", "b", "end.txt")
  const result = (calls: Call[]) =>
    exercise("compaction", "VIOLET++392", calls, {
      compacted: true,
      files: { "start.txt": "VIOLET\narchive", "end.txt": "392" }
    })
  assert.isTrue(result([start, end]).completed)
  for (const calls of [
    [end, start],
    [start, { ...end, requestId: "a" }],
    [{ ...start, result: "VIOLET" }, end],
    [start, { ...end, result: "392" }]
  ])
    assert.isFalse(result(calls).completed)
})

it("requires the active summary, its rule and suffix in the final provider request", () => {
  const source = "Dispatch prefix: VIOLET. Rule: separate parts with two plus signs."
  assert.notInclude(summarize("unrelated"), "VIOLET")
  const result = {
    role: "toolResult",
    toolName: "read_file",
    isError: false,
    content: [{ type: "text", text: source }]
  }
  const summary = {
    role: "rpCompaction",
    id: "a",
    from: 0,
    through: 1,
    content: summarize(source),
    timestamp: 0
  } as const
  const messages = [result, summary] as AgentMessage[]
  const note = { role: "user", content: "[Workshop summary a, transcript 0–0.]\n" + summary.content }
  const suffix = { role: "tool", content: "Dispatch suffix: 392" }
  assert.isTrue(visibleDispatch(messages, [note, suffix]))
  for (const wire of [
    [note],
    [suffix],
    [{ ...note, content: "VIOLET" }, suffix],
    [note, suffix, { role: "tool", content: "Archive entry, no action required." }]
  ])
    assert.isFalse(visibleDispatch(messages, wire))
})

it("distinguishes a retry from terminal or unsettled requests despite a completed parent", () => {
  const failed = { id: "child", status: "failed" } as const
  const complete = { id: "parent", status: "complete" } as const
  const seen = new Set(["child", "parent"])
  assert.equal(ledger([failed, complete], new Set(), seen).error, "provider-error")
  assert.equal(ledger([complete], new Set(), seen).error, "unsettled")
  assert.equal(ledger([], new Set(), new Set()).error, "unsettled")
  for (const status of ["running", "aborted", "interrupted"] as const)
    assert.equal(
      ledger([{ ...failed, status }, complete], new Set(), seen).error,
      status === "running" ? "unsettled" : "provider-error"
    )
  assert.deepEqual(ledger([failed, complete], new Set(["child"]), seen), { error: null, recoveredRetries: 1 })
})
