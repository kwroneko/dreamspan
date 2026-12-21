import { join } from "node:path"
import { readFile, writeFile } from "node:fs/promises"
import { Type } from "@earendil-works/pi-ai"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { builtinProviders } from "@dreamspan/shared/providerDefinitions.ts"
import { totalInputTokens, type LlmRequest } from "@dreamspan/shared/usage.ts"
import { Effect, Layer, Option, Redacted, Stream } from "effect"
import { Providers } from "../../src/providers/Providers.ts"
import * as ContextGenerator from "../../src/chat/ContextGenerator.ts"
import { Summarizer } from "../../src/lcm/Summarizer.ts"
import { activeRunSummaries } from "../../src/agent/compaction.ts"
import { Reader } from "../../src/db/Database.ts"
import { ExecutionRegistry } from "../../src/execution.ts"
import { WorkshopFiles } from "../../src/files/WorkshopFiles.ts"
import { client, login, outcome, testConfig, serverLayer } from "../support/config.ts"
import { tempDir } from "../support/tempDir.ts"
import { eventually, finished } from "../support/generation.ts"
import { task as send, resume, mockProvider, childRollouts } from "../support/subagentFlow.ts"
import type { Handler } from "../support/mockProvider.ts"
import { tasks, fileName, runTests, score, type Observation, type Call } from "./tasks.ts"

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
    if (key) available.push({ ...profile, key: Redacted.make(key) })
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

export const ledger = (
  rows: readonly { id: string; status: LlmRequest["status"] }[],
  recovered: ReadonlySet<string>,
  observed: ReadonlySet<string>
) => {
  const ids = new Set(rows.map((r) => r.id))
  const unsettled = !rows.length || rows.some((r) => r.status === "running") || [...observed].some((id) => !ids.has(id))
  const retries = rows.filter((r) => r.status === "failed" && recovered.has(r.id)).length
  const failed = rows.some(
    (r) => r.status === "interrupted" || r.status === "aborted" || (r.status === "failed" && !recovered.has(r.id))
  )
  return { recoveredRetries: retries, error: unsettled ? "unsettled" : failed ? "provider-error" : null }
}

export const visibleDispatch = (
  messages: readonly AgentMessage[],
  wire: readonly { role: string; content: string }[]
) =>
  activeRunSummaries(messages).some(
    (s) =>
      messages
        .slice(s.from, s.through)
        .some(
          (m) =>
            m.role === "toolResult" &&
            m.toolName === "read_file" &&
            !m.isError &&
            JSON.stringify(m.content).includes("Dispatch prefix: VIOLET")
        ) &&
      s.content.includes("VIOLET") &&
      /two plus signs|\+\+/i.test(s.content) &&
      wire.some(
        (m) => m.role === "user" && m.content.includes(`[Workshop summary ${s.id},`) && m.content.includes(s.content)
      ) &&
      wire.some((m) => m.role === "tool" && m.content.includes("Dispatch suffix: 392")) &&
      !wire.some((m) => m.content.includes("Archive entry, no action required."))
  )

const evaluate = (task: Task, target: Target) => {
  // Always bypass the template override, even in a developer environment.
  const handle = "eval" + crypto.randomUUID().replaceAll("-", "").slice(0, 16)
  const password = Redacted.make(crypto.randomUUID())
  const config = testConfig({
    dataDir: tempDir("workshop-eval"),
    plugins: false,
    adminUser: Option.some(handle),
    adminPassword: Option.some(password),
    loopbackRequiresLogin: true
  })
  // An attempt belongs to a retry chain only within its own provider stream. A
  // completed parent or another child cannot recover an unrelated failed request.
  const observed = new Set<string>()
  const recoveredAttempts = new Set<string>()
  const observe = Layer.updateService(Providers, (providers) => ({
    ...providers,
    stream: (request) => {
      const attempts: string[] = []
      return providers.stream(request).pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event.type === "attempt") {
              observed.add(event.requestId)
              attempts.push(event.requestId)
            }
            if (event.type === "done") {
              observed.add(event.requestId)
              for (const id of attempts) if (id !== event.requestId) recoveredAttempts.add(id)
            }
          })
        )
      )
    }
  }))
  return Effect.gen(function* () {
    if ((yield* outcome((yield* client()).Whoami())) !== "Unauthorized")
      throw new Error("Evaluation server did not reject anonymous RPC")
    const session = yield* login(handle, Redacted.value(password))
    if (session.status !== 204 || !session.cookie) throw new Error("Evaluation login failed")
    const api = yield* client({ cookie: session.cookie })
    const user = yield* api.Whoami()
    if (user.handle !== handle) throw new Error("Unexpected evaluation account")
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
      apiKey: offline ? "synthetic" : Redacted.value(target.key)
    })
    const model = yield* api.AddUserModel({
      connectionId: connection.id,
      key: offline ? "gpt-5.4-mini" : target.model,
      overrides: { context: 65536, maxOutput: 2048, tools: true, settings: { samplers: { openai_max_tokens: 2048 } } }
    })
    yield* api.SetGenerationDefaults({
      defaults: { model: { connection: connection.id, model: model.id }, preset: null }
    })
    if (task.id === "delegation")
      yield* api.ChangeSubagentSettings({ limits: { perRun: 1, requests: 4, tokens: 32000 } })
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
      const steps = yield* api.GetRolloutSteps({ versionId })
      const { entries } = yield* api.GetRunTranscript({ versionId })
      const requests = new Map<number, string>()
      for (const entry of entries)
        if (entry.role === "assistant" && entry.requestId)
          for (const part of entry.parts)
            if (part.type === "toolCall" && part.step !== undefined) requests.set(part.step, entry.requestId)
      const calls: Call[] = []
      const children = task.id === "delegation" ? yield* childRollouts(config.dataDir) : []
      for (const [index, step] of steps.entries()) {
        if (step.kind !== "tool") continue
        const requestId = requests.get(index)
        const call = { ...step, ...(requestId ? { requestId } : {}) }
        if (!step.subagent) {
          calls.push(call)
          continue
        }
        const { rolloutId } = step.subagent
        const run = yield* api.GetSubagentRun({ versionId, rolloutId })
        const row = children.find((r) => r["id"] === rolloutId)
        const parentId = row?.["parent_rollout_id"]
        if (!row || (typeof parentId !== "string" && parentId !== null) || run.startedBy.toolCallId !== step.id)
          throw new Error("Missing child lineage")
        calls.push({ ...call, child: { parentId, entries: run.entries } })
      }
      observation.turns.push({
        text: done()!.content.trim(),
        calls,
        leaked: task.id === "delegation" && JSON.stringify(entries).includes("FINCH-47")
      })
      if (status !== "complete") break
      if (task.id === "compaction") {
        const material = yield* (yield* Reader).RolloutMaterial({ userId: user.id, versionId })
        const messages = JSON.parse(material.transcript!) as AgentMessage[]
        const wire = yield* api.GetRunContext({ versionId })
        observation.compacted = wire.capture === "captured" && visibleDispatch(messages, wire.messages)
      }
    }
    for (const name of Object.keys(task.files)) observation.files[name] = yield* file(name)
    let rows = yield* api.ListLlmRequests({ limit: 1000, before: null })
    for (let i = 0; i < 50 && ledger(rows, recoveredAttempts, observed).error === "unsettled"; i++) {
      yield* Effect.sleep(20)
      rows = yield* api.ListLlmRequests({ limit: 1000, before: null })
    }
    const result = score(task, observation)
    const { error, recoveredRetries } = ledger(rows, recoveredAttempts, observed)
    return {
      ...result,
      completed: !error && status === "complete" && result.completed,
      status: error ?? status,
      recoveredRetries,
      ...usage(rows),
      ...(task.id === "compaction" ? { compacted: observation.compacted } : {}),
      ...(task.id === "interruption" ? { interrupted: observation.interrupted } : {})
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(serverLayer(config, observe(ContextGenerator.layer), observe(Summarizer.layer))),
    Effect.timeout("180 seconds")
  )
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
    recovered: recovered.filter((r) => r.status === "complete" && r.recovered).length,
    recoveryCases: tasks.filter((t) => ["interruption", "tool-failure"].includes(t.id)).length,
    excessCalls: scored.reduce((n, r) => n + r.excessCalls, 0),
    totals: Object.fromEntries(
      (["requests", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUSD"] as const).map(
        (key) => [
          key,
          scored.length === tasks.length && scored.every((r) => r.status !== "unsettled" && r[key] !== null)
            ? scored.reduce((sum, r) => sum + r[key]!, 0)
            : null
        ]
      )
    ),
    results
  }
}
