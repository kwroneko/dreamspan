import { join } from "node:path"
import { readFile, writeFile } from "node:fs/promises"
import { Type } from "@earendil-works/pi-ai"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { builtinProviders } from "@dreamspan/shared/providerDefinitions.ts"
import { totalInputTokens, type LlmRequest } from "@dreamspan/shared/usage.ts"
import { Effect, Stream } from "effect"
import { activeRunSummaries } from "../../src/agent/compaction.ts"
import { Reader } from "../../src/db/Database.ts"
import { ExecutionRegistry } from "../../src/execution.ts"
import { WorkshopFiles } from "../../src/files/WorkshopFiles.ts"
import { client, testConfig, serverLayer } from "../support/config.ts"
import { tempDir } from "../support/tempDir.ts"
import { eventually, finished } from "../support/generation.ts"
import { task as send, resume, mockProvider } from "../support/subagentFlow.ts"
import type { Handler } from "../support/mockProvider.ts"
import { tasks, fileName, runTests, score, type Observation } from "./tasks.ts"

type Task = (typeof tasks)[number]
const providers = [
  { id: "GPT", provider: "openai", kind: "openai-responses", model: "gpt-5.4-mini" },
  { id: "Claude", provider: "anthropic", kind: "anthropic", model: "claude-haiku-4-5" },
  { id: "Gemini", provider: "google", kind: "google", model: "gemini-3.5-flash-lite" }
] as const

export const selectLive = (env: NodeJS.ProcessEnv) => {
  const available = [],
    missing = []
  for (const profile of providers) {
    const key =
      env.RP_WORKSHOP_EVAL_LIVE === "1" ? env[`RP_WORKSHOP_EVAL_${profile.id.toUpperCase()}_KEY`]?.trim() : undefined
    if (key) available.push({ ...profile, key })
    else missing.push(profile.id)
  }
  return { available, missing }
}

type Target = ReturnType<typeof selectLive>["available"][number] | { scripted: (id: string) => Handler }

// Sum ledger rows once across all versions, child calls, interrupted requests and compaction.
// Unknown prices/usage must never make an incomplete run look cheaper than a complete one.
export const usage = (rows: readonly Pick<LlmRequest, "counts" | "cost" | "usageSource" | "status">[]) => {
  const sum = (pick: (row: (typeof rows)[number]) => number | null) => {
    const values = rows.map(pick)
    return values.length && values.every((v) => v !== null) ? values.reduce((a, b) => a + b, 0) : null
  }
  return {
    requests: rows.length,
    failedRequests: rows.filter((r) => r.status === "failed").length,
    estimatedRequests: rows.filter((r) => r.usageSource === "estimated").length,
    inputTokens: sum((r) => totalInputTokens(r.counts)),
    outputTokens: sum((r) => r.counts.output),
    cacheReadTokens: sum((r) => r.counts.cacheRead),
    cacheWriteTokens: sum((r) => r.counts.cacheWrite),
    costUSD: sum((r) => (r.cost?.currency === "USD" ? r.cost.amount : null)),
    unpricedRequests: rows.filter((r) => r.cost?.currency !== "USD").length
  }
}

const evaluate = (task: Task, target: Target) => {
  // Always bypass the template override, even in a developer environment.
  const config = testConfig({ dataDir: tempDir("workshop-eval"), plugins: false })
  return Effect.gen(function* () {
    const api = yield* client()
    const user = yield* api.Whoami()
    const offline = "scripted" in target
    const baseUrl = offline
      ? (yield* mockProvider(target.scripted(task.id))).url + "/v1"
      : builtinProviders.find((p) => p.id === target.provider)!.baseUrl
    const connection = yield* api.CreateConnection({
      ...(offline ? {} : { provider: target.provider }),
      kind: offline ? "openai-chat" : target.kind,
      settings: {
        name: "Synthetic Workshop",
        baseUrl,
        compat: {},
        cacheTtlS: null,
        maxConcurrent: null,
        presetOverrideRefId: null,
        providerSettings: { toolLoading: "every" }
      },
      apiKey: offline ? "synthetic" : target.key
    })
    const model = yield* api.AddUserModel({
      connectionId: connection.id,
      key: offline ? "gpt-5.4-mini" : target.model,
      overrides: { context: 65536, maxOutput: 2048, tools: true, settings: { samplers: { openai_max_tokens: 2048 } } }
    })
    yield* api.SetGenerationDefaults({
      defaults: { model: { connection: connection.id, model: model.id }, preset: null }
    })
    const chat = yield* api.CreateWorkshop({ grants: [{ capability: "commands", mode: "off" }] })
    if (task.id === "compaction")
      yield* api.ChangeLcmSettings({
        chatId: chat.id,
        change: {
          recentTarget: 1000,
          recentMax: 2200,
          leafInput: 500,
          leafTarget: 180,
          when: "next-reply",
          providerCompaction: "lcm"
        }
      })
    yield* (yield* WorkshopFiles).folderAt(user.id, "/files")
    const root = join(config.dataDir, "files", user.id)
    const file = (name: string) => Effect.promise(() => readFile(join(root, name), "utf8"))
    for (const [name, content] of Object.entries(task.files))
      yield* Effect.promise(() => writeFile(join(root, name), content))
    const registry = yield* ExecutionRegistry
    const planner = registry.orchestrationModes.get("workshop")!
    const tools = [
      "read_file",
      "edit_file",
      ...(task.id === "code" ? ["run_tests"] : []),
      ...(task.id === "delegation" ? ["agent", "message_agent"] : [])
    ]
    yield* registry.orchestrationModes.register({
      ...planner,
      plan: (input) => ({ ...planner.plan(input), tools, turnCap: 9, contract: "final_text" })
    })
    if (task.id === "code")
      yield* registry.rolloutTools.register({
        id: "run_tests",
        label: "Run area tests",
        description: "Run the fixed rectangle area tests against the saved area.js.",
        effect: "read",
        capability: "files",
        parameters: Type.Object({}),
        execute: () => Effect.map(file("area.js"), (source) => ({ text: runTests(source) }))
      })
    const observation: Observation = { files: {}, turns: [], interrupted: false, compacted: false, writes: 0, reads: 0 }
    let held = false
    for (const name of ["read_file", "edit_file"]) {
      const original = registry.rolloutTools.get(name)!
      yield* registry.rolloutTools.register({
        ...original,
        execute: (ctx, args) => {
          const path = fileName(args)
          if (name === "edit_file") observation.writes++
          else observation.reads++
          // Deny source, attachments, traversal, even other synthetic files outside this task.
          if (
            !Object.hasOwn(task.files, path) &&
            !(task.id === "tool-failure" && path === "primary.txt" && name === "read_file")
          )
            return Effect.succeed({ isError: true, text: "Outside this exercise." })
          if (task.id === "interruption" && name === "read_file" && path === "receipt.txt" && !held) {
            held = true
            return Effect.never
          }
          return original.execute(ctx, args)
        }
      })
    }
    const events: ChatEvent[] = []
    yield* api.SubscribeChat({ chatId: chat.id }).pipe(
      Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
      Effect.forkScoped
    )
    yield* eventually(() => events.length > 0)
    let status = "complete"
    for (const prompt of task.prompts) {
      let versionId = yield* send(api, chat, prompt)
      const done = () => finished(events, versionId)
      yield* eventually(() => held || !!done(), 120_000)
      if (held && !done()) {
        const changedBeforeStop = (yield* file("queue.txt")) === "stage: closed\n"
        yield* api.StopGeneration({ versionId })
        yield* eventually(() => !!done())
        if (done()?.status === "stopped") {
          observation.interrupted = changedBeforeStop
          versionId = yield* resume(api, chat, versionId)
          yield* eventually(() => !!done(), 120_000)
        }
      }
      status = done()!.status
      const calls = (yield* api.GetRolloutSteps({ versionId })).filter((c) => c.kind === "tool")
      observation.turns.push({ text: done()!.content.trim(), calls })
      if (status !== "complete") break
      if (task.id === "compaction") {
        const material = yield* (yield* Reader).RolloutMaterial({ userId: user.id, versionId })
        const messages = JSON.parse(material.transcript!) as AgentMessage[]
        observation.compacted = activeRunSummaries(messages).some((s) =>
          messages
            .slice(s.from, s.through)
            .some((m) => m.role === "toolResult" && JSON.stringify(m.content).includes("VIOLET"))
        )
      }
    }
    for (const name of Object.keys(task.files)) observation.files[name] = yield* file(name)
    let rows = yield* api.ListLlmRequests({ limit: 1000, before: null })
    for (let i = 0; i < 50 && (!rows.length || rows.some((r) => r.status === "running")); i++) {
      yield* Effect.sleep(20)
      rows = yield* api.ListLlmRequests({ limit: 1000, before: null })
    }
    const result = score(task, observation)
    const followupMissing = observation.turns[1]?.calls.some(
      (c) => c.tool === "message_agent" && c.status === "error" && c.result?.includes("No subagent")
    )
    return {
      ...result,
      completed: status === "complete" && result.completed,
      status,
      ...usage(rows),
      ...(followupMissing ? { followupMissing: true } : {}),
      ...(task.id === "compaction" ? { compacted: observation.compacted } : {}),
      ...(task.id === "interruption" ? { interrupted: observation.interrupted } : {})
    }
  }).pipe(Effect.scoped, Effect.provide(serverLayer(config)), Effect.timeout("180 seconds"))
}

export const suite = async (target: Target) => {
  const results = []
  for (const task of tasks) {
    try {
      results.push(await Effect.runPromise(evaluate(task, target)))
    } catch (error) {
      if ("scripted" in target) throw error
      // Never print provider exceptions, request bodies, key material or generated content.
      results.push({ task: task.id, status: "harness-error", completed: false } as const)
    }
  }
  const scored = results.filter((r) => "goal" in r)
  const recovered = scored.filter((r) => r.recovered !== undefined)
  return {
    provider: "scripted" in target ? "offline" : target.id,
    model: "scripted" in target ? "scripted" : target.model,
    tasks: tasks.length,
    completed: scored.filter((r) => r.completed).length,
    errors: results.filter((r) => r.status !== "complete").length,
    retained: scored.filter((r) => r.status === "complete" && r.constraint).length,
    recovered: recovered.filter((r) => r.recovered).length,
    recoveryCases: tasks.filter((t) => ["interruption", "tool-failure"].includes(t.id)).length,
    excessCalls: scored.reduce((n, r) => n + r.excessCalls, 0),
    totals: Object.fromEntries(
      (["requests", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUSD"] as const).map(
        (key) => [
          key,
          scored.length === tasks.length && scored.every((r) => r[key] !== null)
            ? scored.reduce((sum, r) => sum + r[key]!, 0)
            : null
        ]
      )
    ),
    results
  }
}
