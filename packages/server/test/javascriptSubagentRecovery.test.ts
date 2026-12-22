// What scripts' subagents wait for across replies, and what is still known of them when a script's
// record is incomplete (spec/JAVASCRIPT.md §§5–7): a launch whose answer was lost, a message too
// or arguments too long to keep, a journal that can't be read, a lost receipt, a follow-up that never
// started. The real server, runtime and journal; the provider is scripted and local, the data synthetic.
import { assert, describe, it } from "@effect/vitest"
import type { ApprovalPrompt, SubagentRow } from "@dreamspan/shared/agent.ts"
import type { VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { databaseFile } from "../src/db/connection.ts"
import { Reader } from "../src/db/Database.ts"
import { withSubagents } from "../src/db/subagents.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished } from "./support/generation.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { OPEN_LIBRARY } from "./support/libraryGrants.ts"
import {
  type Api,
  childRollouts,
  children,
  gate,
  liveRow,
  type Message,
  mockProvider,
  parents,
  type Reply,
  resume,
  resumeFromStep,
  scripted,
  secondConnection,
  stepsEvents,
  task,
  text,
  toolResults,
  toolsDone,
  workshop
} from "./support/subagentFlow.ts"

const WAIT = 25_000
/** `scripts`: how many fit in memory at once. */
const config = (scripts = 4) =>
  testConfig({
    javaScriptTools: true,
    javaScript: { memoryMb: 256, totalMemoryMb: 450 * scripts, activeSeconds: 15 }
  })
const run = (code: string, id = "outer"): Reply => ({ call: { name: "run_js", args: { code }, id } })
const args = (extra: Record<string, unknown> = {}) => ({
  type: "research",
  task: "List the cards.",
  name: "cards",
  ...extra
})
const agent = (extra: Record<string, unknown> = {}) => `tools.agent(${JSON.stringify(args(extra))})`
const complete = (events: ReadonlyArray<ChatEvent>, versionId: VersionId) =>
  eventually(() => finished(events, versionId)?.status === "complete", WAIT)
const occurrences = (value: unknown, words: string) => JSON.stringify(value).split(words).length - 1
const until = (check: () => boolean) =>
  new Promise<void>((resolve) => {
    const poll = () => (check() ? resolve() : setTimeout(poll, 10))
    poll()
  })
const reports = (messages: ReadonlyArray<Message>) =>
  messages.filter((m) => m.role === "user" && text(m).includes("Subagent research-1 (cards)"))
/** Stops the reply once it waits for its subagent, which holds a request. */
const stopWaiting = (api: Api, events: ReadonlyArray<ChatEvent>, isHeld: () => boolean) =>
  Effect.gen(function* () {
    const waiting = () => stepsEvents(events).find((e) => e.waitingFor === 1)
    yield* eventually(() => waiting() !== undefined && isHeld(), WAIT)
    const versionId = waiting()!.versionId as VersionId
    yield* api.StopGeneration({ versionId })
    yield* eventually(() => finished(events, versionId)?.status === "stopped", WAIT)
    return versionId
  })

describe("one script's room and subagents of two replies", () => {
  const NESTED = "while the script that started this work waits for it"
  /** Each subagent, by its task, waits for its gate and then runs one script. */
  const setup = Effect.gen(function* () {
    const gates = { "first of A": gate(), "second of A": gate(), "only of B": gate() }
    const isTask = (messages: ReadonlyArray<Message>, words: string) => messages.some((m) => text(m).includes(words))
    const flow = yield* workshop(
      scripted({
        parent: (messages) => {
          if (toolsDone(messages) > 0) return "Done."
          return isTask(messages, "reply A")
            ? run(`await ${agent({ task: "first of A", background: true })}
                return (await ${agent({ task: "second of A" })}).text`)
            : { call: { name: "agent", args: args({ task: "only of B" }), id: "spawn" } }
        },
        child: async (messages) => {
          if (toolsDone(messages) > 0) return "Report."
          await Object.entries(gates).find(([words]) => isTask(messages, words))![1].promise
          return run(`return "Ran inside."`, "inside")
        }
      }).handler
    )
    const { api, mock } = flow
    yield* api.ChangeGenerationDefaults({ change: { javaScript: "mixed" } })
    const other = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
    const events: Array<ChatEvent> = []
    yield* api.SubscribeChat({ chatId: other.id }).pipe(
      Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
      Effect.forkScoped
    )
    yield* eventually(() => events.length > 0)
    return {
      ...flow,
      other: { chat: other, events },
      gates,
      /** What the subagent's script gave it. */
      inside: (words: string) =>
        children(mock.requests())
          .filter((b) => isTask(b.messages, words))
          .flatMap((b) => toolResults(b.messages))
    }
  })
  const started = (dataDir: string, count: number) =>
    Effect.gen(function* () {
      for (let i = 0; i < 300 && (yield* childRollouts(dataDir)).length < count; i++) yield* Effect.sleep(20)
      assert.lengthOf(yield* childRollouts(dataDir), count)
      yield* Effect.sleep(300)
    })

  it.live("a run that started later but got the account's place first isn't left waiting for memory", () => {
    const settings = config(1)
    return Effect.gen(function* () {
      const { api, chat, events, other, gates, inside } = yield* setup
      yield* api.ChangeSubagentSettings({ limits: { runConcurrent: 1, accountConcurrent: 1 } })
      const a = yield* task(api, chat, "reply A")
      yield* started(settings.dataDir, 2)
      const b = yield* task(api, other.chat, "reply B")
      yield* eventually(() => liveRow(other.events, "spawn")?.status === "queued", WAIT)
      // B's takes the account's place while A's second, which the script waits for, is only now in line.
      gates["first of A"].open()
      gates["second of A"].open()
      yield* eventually(() => liveRow(other.events, "spawn")?.status === "running", WAIT)
      yield* Effect.sleep(300)
      gates["only of B"].open()
      yield* complete(other.events, b)
      yield* complete(events, a)
      assert.lengthOf(inside("only of B"), 1)
      assert.include(inside("only of B")[0]!, NESTED)
      assert.include(inside("second of A")[0]!, NESTED)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("a run of another reply that nothing waits for takes its turn, though it started first", () => {
    const settings = config(1)
    return Effect.gen(function* () {
      const { api, chat, events, other, gates, inside } = yield* setup
      yield* api.ChangeSubagentSettings({ limits: { runConcurrent: 1, accountConcurrent: 4 } })
      const b = yield* task(api, other.chat, "reply B")
      yield* started(settings.dataDir, 1)
      const a = yield* task(api, chat, "reply A")
      yield* started(settings.dataDir, 3)
      gates["only of B"].open()
      yield* Effect.sleep(700)
      // In line for the script's room, not refused it.
      assert.lengthOf(inside("only of B"), 0)
      gates["first of A"].open()
      gates["second of A"].open()
      yield* complete(events, a)
      yield* complete(other.events, b)
      assert.include(inside("only of B")[0]!, "Ran inside.")
      assert.include(inside("second of A")[0]!, NESTED)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })
})

describe("a detached task whose launch answer was lost", () => {
  it.live("goes on after the reply, and reports to the next one once", () => {
    const settings = config()
    return Effect.gen(function* () {
      const lost = gate()
      const script = scripted({
        parent: (messages) => {
          if (!text(messages[0]!).includes("launch")) return "Ready."
          return toolsDone(messages) === 0
            ? run(`return (await ${agent({ detached: true })}).text`)
            : lost.promise.then(() => "Ready.")
        },
        child: () => "A synthetic stanza."
      })
      script.holdChild(0)
      const { api, chat, events, mock } = yield* workshop(script.handler)
      yield* api.ChangeGenerationDefaults({ change: { javaScript: "mixed" } })
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "subagents.detached", mode: "allow" })
      const versionId = yield* task(api, chat, "launch")
      yield* eventually(() => script.isHeld() && parents(mock.requests()).some((b) => toolsDone(b.messages) > 0), WAIT)
      // As `callEvidence` closes a call whose run is there and whose answer isn't.
      const [, changed] = yield* fixtureSql(settings.dataDir, [
        { sql: "DROP TRIGGER script_calls_final" },
        { sql: "UPDATE script_calls SET status = 'unknown', output_hash = NULL WHERE tool = 'agent' RETURNING call_id" }
      ])
      assert.lengthOf(changed!, 1)
      lost.open()
      yield* complete(events, versionId)
      // Its right to go on is checked every second.
      yield* Effect.sleep("2500 millis")
      const status = () => Effect.map(childRollouts(settings.dataDir), ([row]) => row?.["status"])
      assert.strictEqual(yield* status(), "running")
      script.holdChild(null)
      for (let i = 0; i < 200 && (yield* status()) === "running"; i++) yield* Effect.sleep(30)
      assert.strictEqual(yield* status(), "completed")
      for (const words of ["read it", "one more"]) {
        yield* complete(events, yield* task(api, chat, words))
        assert.strictEqual(occurrences(parents(mock.requests()).at(-1)!.messages, "A synthetic stanza."), 1)
      }
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })
})

describe("a script's message its subagent hadn't read when the reply stopped", () => {
  const flow = (launch: Reply, message: string) => {
    const script = scripted({
      parent: (messages) => {
        if (reports(messages).length > 0) return "Summed up."
        const done = toolsDone(messages)
        if (done === 0) return launch
        return done === 1
          ? until(script.isHeld).then(() =>
              run(`return (await tools.message_agent({ agent: "research-1", message: ${message} })).text`, "tell")
            )
          : "Waiting."
      },
      child: () => "Two cards."
    })
    script.holdChild(0)
    return script
  }

  it.live("is reported missing when it was too long to keep, and never as delivered", () => {
    const settings = config()
    return Effect.gen(function* () {
      // Within what a call may take, and in bytes over what the journal keeps of one.
      const script = flow(run(`return (await ${agent({ background: true })}).text`), `"港".repeat(100_000)`)
      const { api, chat, events, mock } = yield* workshop(script.handler)
      yield* api.ChangeGenerationDefaults({ change: { javaScript: "mixed" } })
      yield* task(api, chat, "in the background")
      const stopped = yield* stopWaiting(api, events, script.isHeld)
      assert.include(toolResults(parents(mock.requests()).at(-1)!.messages)[1]!, "Delivered to research-1.")
      script.holdChild(null)
      yield* complete(events, yield* resume(api, chat, stopped))
      assert.strictEqual(occurrences(children(mock.requests()).at(-1)!.messages, "港"), 0)
      const [report, ...more] = reports(parents(mock.requests()).at(-1)!.messages)
      assert.isEmpty(more)
      assert.include(text(report!), "Two cards.")
      assert.include(text(report!), "It never read a message your script sent it")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("is said to be in doubt when the scripts' record can't be read", () => {
    const settings = config()
    return Effect.gen(function* () {
      const script = flow(
        { call: { name: "agent", args: args({ background: true }), id: "spawn" } },
        `"Count harbors."`
      )
      const { api, chat, events, mock } = yield* workshop(script.handler)
      yield* api.ChangeGenerationDefaults({ change: { javaScript: "mixed" } })
      yield* task(api, chat, "in the background")
      const stopped = yield* stopWaiting(api, events, script.isHeld)
      const [, broken] = yield* fixtureSql(settings.dataDir, [
        // Storage refuses to write such a record itself.
        { sql: "PRAGMA ignore_check_constraints = ON" },
        {
          sql: `UPDATE script_payloads SET json = '{' WHERE hash IN
            (SELECT args_hash FROM script_calls WHERE tool = 'message_agent') RETURNING hash`
        }
      ])
      assert.lengthOf(broken!, 1)
      script.holdChild(null)
      yield* complete(events, yield* resume(api, chat, stopped))
      assert.strictEqual(occurrences(children(mock.requests()).at(-1)!.messages, "Count harbors."), 0)
      const [report, ...more] = reports(parents(mock.requests()).at(-1)!.messages)
      assert.isEmpty(more)
      assert.include(text(report!), "Two cards.")
      assert.include(text(report!), "couldn't read what your scripts sent it")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })
})

describe("a background subagent whose call was too long to keep, where the workshop asks first", () => {
  /** In bytes over what the journal keeps of one call. */
  const LONG = `"港".repeat(100_000)`
  const long = "港".repeat(100_000)
  const startLong = (extra: Record<string, unknown> = {}) =>
    run(
      `return (await tools.agent({ ...${JSON.stringify(args({ background: true, ...extra }))}, task: ${LONG} })).text`
    )
  const questions = (events: ReadonlyArray<ChatEvent>) =>
    stepsEvents(events)
      .flatMap((e) => e.steps)
      .flatMap((s): ReadonlyArray<ApprovalPrompt> => (s.kind === "tool" && s.approval ? [s.approval] : []))
  const asked = (events: ReadonlyArray<ChatEvent>) =>
    Effect.map(
      eventually(() => questions(events).length > 0, WAIT),
      () => questions(events).at(-1)!
    )
  const allow = (api: Api, { rolloutId, toolCallId, digest }: ApprovalPrompt) =>
    api.AnswerToolApproval({ rolloutId, toolCallId, digest, answer: "allow" })
  /** The arguments weren't kept, so what follows is about a call without them. */
  const assertDropped = (dataDir: string, tool: string) =>
    Effect.gen(function* () {
      const [rows] = yield* fixtureSql(
        dataDir,
        [{ sql: "SELECT args_hash FROM script_calls WHERE tool = ?", params: [tool] }],
        { readOnly: true }
      )
      assert.deepStrictEqual(rows, [{ args_hash: null }])
    })
  const rowsOf = (prompt: ApprovalPrompt) => Object.fromEntries(prompt.rows.map((r) => [r.label, r.value]))

  it.live("is asked about by the task and the model it was started with", () => {
    const settings = config()
    return Effect.gen(function* () {
      const script = scripted({
        parent: (messages) =>
          reports(messages).length > 0
            ? "Summed up."
            : toolsDone(messages) === 0
              ? startLong({ model: "cheap", references: ["harbor.md"] })
              : "Waiting.",
        child: () => "Two cards."
      })
      script.holdChild(0)
      const { api, chat, events, mock } = yield* workshop(script.handler)
      const second = yield* mockProvider(script.handler)
      const { pick } = yield* secondConnection(api, second.url)
      const named = (alias: string) =>
        api.ChangeSubagentSettings({ picks: ["same", pick], rows: { [pick]: { alias, note: "" } } })
      yield* named("cheap")
      yield* api.ChangeGenerationDefaults({ change: { javaScript: "mixed" } })
      yield* task(api, chat, "in the background")
      const stopped = yield* stopWaiting(api, events, script.isHeld)
      yield* assertDropped(settings.dataDir, "agent")
      // Its alias is another's name by now. It still goes on with the model it had.
      yield* named("renamed")
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "subagents", mode: "ask" })
      const sent = second.requests().length
      script.holdChild(null)
      const resumed = yield* resume(api, chat, stopped)
      const prompt = yield* asked(events)
      assert.strictEqual(prompt.title, "Start a subagent: Look things up")
      assert.deepStrictEqual(rowsOf(prompt), {
        Task: long,
        References: "harbor.md",
        Name: "cards",
        Model: "cheap: cheap-model"
      })
      assert.lengthOf(second.requests(), sent)
      yield* allow(api, prompt)
      yield* complete(events, resumed)
      assert.lengthOf(second.requests(), sent + 1)
      assert.lengthOf(children(mock.requests()), 0)
      const [report, ...more] = reports(parents(mock.requests()).at(-1)!.messages)
      assert.isEmpty(more)
      assert.include(text(report!), "Two cards.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  it.live("reports without a question once it had finished", () => {
    const settings = config()
    return Effect.gen(function* () {
      const script = scripted({
        parent: (messages) =>
          reports(messages).length > 0 ? "Summed up." : toolsDone(messages) === 0 ? startLong() : "Waiting.",
        child: () => "Two cards."
      })
      const { api, chat, events, mock } = yield* workshop(script.handler)
      yield* api.ChangeGenerationDefaults({ change: { javaScript: "mixed" } })
      yield* task(api, chat, "edit a step")
      const last = () => events.findLast((e) => e._tag === "Version" && e.version.content.endsWith("Summed up."))
      yield* eventually(() => {
        const event = last()
        return event?._tag === "Version" && event.version.status === "complete"
      }, WAIT)
      const event = last()!
      yield* assertDropped(settings.dataDir, "agent")
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "subagents", mode: "ask" })
      const sent = children(mock.requests()).length
      // The script is kept, the report that came after it isn't.
      const kept = yield* resumeFromStep(api, chat, (event._tag === "Version" ? event.version.id : "") as VersionId, 0)
      yield* complete(events, kept)
      assert.isEmpty(questions(events))
      assert.lengthOf(children(mock.requests()), sent)
      const [report, ...more] = reports(parents(mock.requests()).at(-1)!.messages)
      assert.isEmpty(more)
      assert.include(text(report!), "Two cards.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  for (const kept of [true, false])
    it.live(
      kept
        ? "is asked about by the message its follow-up read"
        : "stays stopped, without a question, where nothing tells what it was asked, until it's messaged again",
      () => {
        const settings = config()
        return Effect.gen(function* () {
          const script = scripted({
            parent: (messages) => {
              const done = toolsDone(messages)
              if (done === 0) return run(`return (await ${agent()}).text`)
              if (done === 1)
                return run(
                  `return (await tools.message_agent({ agent: "research-1", message: ${LONG}, background: true })).text`,
                  "tell"
                )
              if (reports(messages).length === 0) return "Waiting."
              if (kept || done > 2) return "Summed up."
              return run(
                `return (await tools.message_agent({ agent: "research-1", message: "Count harbors." })).text`,
                "again"
              )
            },
            child: (messages) => (JSON.stringify(messages).includes("Count harbors.") ? "Three harbors." : "Two cards.")
          })
          const { api, chat, events, mock } = yield* workshop((request, res) => {
            // Its follow-up is held, not its first run.
            if (JSON.stringify(request.body).includes("Two cards.") && !released) script.holdChild(0)
            script.handler(request, res)
          })
          let released = false
          yield* api.ChangeGenerationDefaults({ change: { javaScript: "mixed" } })
          yield* task(api, chat, "in the background")
          const stopped = yield* stopWaiting(api, events, script.isHeld)
          yield* assertDropped(settings.dataDir, "message_agent")
          if (!kept) {
            // As a stop before its first request leaves it: the message had not reached its run.
            const [rows] = yield* fixtureSql(
              settings.dataDir,
              [
                {
                  sql: `SELECT p.rollout_id AS id, p.transcript_json AS json FROM rollout_payloads p
                    JOIN rollouts r ON r.id = p.rollout_id
                    WHERE r.spawned_by_rollout_id IS NOT NULL ORDER BY r.created_at DESC, r.id DESC LIMIT 1`
                }
              ],
              { readOnly: true }
            )
            const messages = JSON.parse(String(rows![0]!["json"])) as ReadonlyArray<{ readonly fromParent?: boolean }>
            const unread = messages.filter((m) => !m.fromParent)
            assert.lengthOf(unread, messages.length - 1)
            yield* fixtureSql(settings.dataDir, [
              {
                sql: "UPDATE rollout_payloads SET transcript_json = ? WHERE rollout_id = ?",
                params: [JSON.stringify(unread), String(rows![0]!["id"])]
              }
            ])
          }
          yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "subagents", mode: "ask" })
          const sent = children(mock.requests()).length
          released = true
          script.holdChild(null)
          const resumed = yield* resume(api, chat, stopped)
          const prompt = yield* asked(events)
          assert.strictEqual(prompt.title, "Message a subagent: research-1")
          // Left stopped, the first question is the model's own later call, never one about the lost message.
          assert.deepStrictEqual(rowsOf(prompt), { Message: kept ? long : "Count harbors." })
          assert.lengthOf(children(mock.requests()), sent)
          yield* allow(api, prompt)
          yield* complete(events, resumed)
          const last = parents(mock.requests()).at(-1)!.messages
          const [report, ...more] = reports(last)
          assert.isEmpty(more)
          assert.include(text(report!), kept ? "Two cards." : "research-1 was stopped with the reply")
          if (!kept) assert.include(toolResults(last).at(-1)!, "Three harbors.")
          assert.lengthOf(children(mock.requests()), sent + 1)
          assert.strictEqual(new Set(questions(events).map((q) => q.toolCallId)).size, 1)
        }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
      }
    )
})

describe("a finished background subagent whose receipt was lost, where the workshop asks first", () => {
  for (const scripts of [true, false])
    it.live(`reports without a question, started by ${scripts ? "a script" : "a call"}`, () => {
      const settings = config()
      return Effect.gen(function* () {
        const script = scripted({
          parent: (messages) =>
            reports(messages).length > 0
              ? "Summed up."
              : toolsDone(messages) > 0
                ? "Waiting."
                : scripts
                  ? run(`return (await ${agent({ background: true })}).text`)
                  : { call: { name: "agent", args: args({ background: true }), id: "spawn" } },
          child: () => "Two cards."
        })
        const { api, chat, events, mock } = yield* workshop(script.handler)
        yield* api.ChangeGenerationDefaults({ change: { javaScript: "mixed" } })
        yield* task(api, chat, "lose the receipt")
        const last = () => events.findLast((e) => e._tag === "Version" && e.version.content.endsWith("Summed up."))
        yield* eventually(() => {
          const event = last()
          return event?._tag === "Version" && event.version.status === "complete"
        }, WAIT)
        const event = last()!
        const [child, ...others] = yield* childRollouts(settings.dataDir)
        assert.isEmpty(others)
        assert.strictEqual(child!["status"], "completed")
        // As a crash between the subagent's end and its receipt leaves it.
        const [lost] = yield* fixtureSql(settings.dataDir, [
          {
            sql: "DELETE FROM rollout_receipts WHERE tool_call_id = ? RETURNING tool_call_id",
            params: [String(child!["spawned_by_call_id"])]
          }
        ])
        assert.lengthOf(lost!, 1)
        yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "subagents", mode: "ask" })
        const sent = children(mock.requests()).length
        const kept = yield* resumeFromStep(
          api,
          chat,
          (event._tag === "Version" ? event.version.id : "") as VersionId,
          0
        )
        yield* complete(events, kept)
        const approvals = stepsEvents(events)
          .flatMap((e) => e.steps)
          .filter((s) => s.kind === "tool" && s.approval)
        assert.isEmpty(approvals)
        assert.lengthOf(children(mock.requests()), sent)
        assert.lengthOf(yield* childRollouts(settings.dataDir), 1)
        const [report, ...more] = reports(parents(mock.requests()).at(-1)!.messages)
        assert.isEmpty(more)
        assert.include(text(report!), "research-1 (cards) finished")
        assert.include(text(report!), "Two cards.")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    })
})

describe("a follow-up stopped while it waited for a place", () => {
  const FOLLOW_UP = "Count harbors."
  const follow = { agent: "research-1", message: FOLLOW_UP }
  const ways: ReadonlyArray<readonly [string, Reply, boolean]> = [
    [
      "a script's",
      run(`return (await tools.message_agent(${JSON.stringify({ ...follow, background: true })})).text`, "tell"),
      true
    ],
    ["a direct one", { call: { name: "message_agent", args: { ...follow, background: true }, id: "tell" } }, true],
    ["one the reply waits for", { call: { name: "message_agent", args: follow, id: "tell" } }, false]
  ]
  for (const [way, message, background] of ways)
    it.live(`reads its message once, after its earlier answer, when the reply is resumed: ${way}`, () => {
      const settings = config()
      return Effect.gen(function* () {
        const holding = (messages: ReadonlyArray<Message>) => messages.some((m) => text(m).includes("Hold the place."))
        const place = gate()
        let held = 0
        const { api, chat, events, mock } = yield* workshop(
          scripted({
            parent: (messages) => {
              const done = toolsDone(messages)
              if (done === 0) return { call: { name: "agent", args: args(), id: "first" } }
              if (done === 1)
                return {
                  call: {
                    name: "agent",
                    args: { type: "research", task: "Hold the place.", background: true },
                    id: "hold"
                  }
                }
              // Only once the other has the reply's one place.
              if (done === 2) return until(() => held > 0).then(() => message)
              return background && reports(messages).length === 0 ? "Waiting." : "Summed up."
            },
            child: (messages) => {
              if (!holding(messages))
                return messages.some((m) => text(m).includes(FOLLOW_UP)) ? "Three harbors." : "Two cards."
              held++
              return place.promise.then(() => "Held.")
            }
          }).handler
        )
        const own = () => children(mock.requests()).filter((b) => !holding(b.messages))
        const followUps = () =>
          Effect.map(childRollouts(settings.dataDir), (rows) =>
            rows.filter((r) => r["agent_handle"] === "research-1").slice(1)
          )
        /** Stops the reply once the follow-up is saved, behind the other subagent. */
        const stopQueued = (versionId: VersionId, runs: number) =>
          Effect.gen(function* () {
            yield* eventually(() => held === runs, WAIT)
            for (let i = 0; i < 300 && (yield* followUps()).length < runs; i++) yield* Effect.sleep(20)
            assert.lengthOf(yield* followUps(), runs)
            yield* Effect.sleep(100)
            yield* api.StopGeneration({ versionId })
            yield* eventually(() => finished(events, versionId)?.status === "stopped", WAIT)
            assert.strictEqual((yield* followUps()).at(-1)!["status"], "stopped")
            assert.lengthOf(own(), 1)
          })
        yield* api.ChangeGenerationDefaults({ change: { javaScript: "mixed" } })
        yield* api.ChangeSubagentSettings({ limits: { runConcurrent: 1, accountConcurrent: 1 } })
        const first = yield* task(api, chat, "follow up")
        yield* stopQueued(first, 1)
        const second = yield* resume(api, chat, first)
        // The run that carries it on is stopped before it starts too.
        if (background) yield* stopQueued(second, 2)
        place.open()
        const last = background ? yield* resume(api, chat, second) : second
        yield* complete(events, last)
        // One request more: its earlier task and answer, then the message.
        assert.lengthOf(own(), 2)
        const read = own().at(-1)!.messages
        assert.strictEqual(occurrences(read, FOLLOW_UP), 1)
        assert.strictEqual(occurrences(read, "Two cards."), 1)
        assert.deepStrictEqual(
          read.slice(-2).map((m) => m.role),
          ["assistant", "user"]
        )
        assert.include(text(read.at(-1)!), FOLLOW_UP)
        const seen = parents(mock.requests()).at(-1)!.messages
        assert.strictEqual(occurrences(seen, "Three harbors."), 1)
        assert.lengthOf(reports(seen), background ? 1 : 0)
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    })
})

describe("the card of a subagent a script started", () => {
  /** The cards the version's stored script calls get, read as Steps reads a run's calls. */
  const cards = (dataDir: string, api: Api, versionId: VersionId) =>
    Effect.gen(function* () {
      const [rows] = yield* fixtureSql(
        dataDir,
        [{ sql: "SELECT rollout_id FROM versions WHERE id = ?", params: [versionId] }],
        { readOnly: true }
      )
      const rolloutId = String(rows![0]!["rollout_id"])
      const { id: userId } = yield* api.Whoami()
      const calls = (yield* (yield* Reader).RolloutScripts({ userId, rolloutId })).flatMap((s) => s.calls)
      const steps = calls.map(({ callId }): { kind: "tool"; id: string; subagent?: SubagentRow } => ({
        kind: "tool",
        id: callId
      }))
      const turn = [
        {
          role: "assistant",
          timestamp: 0,
          content: calls.map((call) => ({ type: "toolCall", id: call.callId, name: call.tool, arguments: {} }))
        }
      ] as unknown as ReadonlyArray<AgentMessage>
      const read = yield* Effect.flatMap(SqlClient.SqlClient, (sql) => withSubagents(sql, rolloutId, steps, turn)).pipe(
        Effect.provide(SqliteClient.layer({ filename: databaseFile(dataDir), readonly: true }))
      )
      return read.map(({ subagent }) => subagent)
    })

  it.live("is read from storage after a reload, also on the reply that kept the script", () => {
    const settings = config()
    return Effect.gen(function* () {
      const script = scripted({
        parent: (messages) =>
          reports(messages).length > 0
            ? "Summed up."
            : toolsDone(messages) === 0
              ? run(`await tools.list_library({ kind: "card" }); return (await ${agent({ background: true })}).text`)
              : "Waiting.",
        child: () => "Two cards."
      })
      script.holdChild(0)
      const { api, chat, events } = yield* workshop(script.handler)
      yield* api.ChangeGenerationDefaults({ change: { javaScript: "mixed" } })
      yield* task(api, chat, "in the background")
      const stopped = yield* stopWaiting(api, events, script.isHeld)
      script.holdChild(null)
      const resumed = yield* resume(api, chat, stopped)
      yield* complete(events, resumed)
      const [before, after] = yield* childRollouts(settings.dataDir)
      const shown = (rows: ReadonlyArray<SubagentRow | undefined>) =>
        rows.map((row) => row && [row.rolloutId, row.handle, row.status, row.resumed ?? false])
      assert.deepStrictEqual(shown(yield* cards(settings.dataDir, api, stopped)), [
        undefined,
        [before!["id"], "research-1", "stopped", false]
      ])
      // The script ran in the reply before; its copy shows the run that carried its subagent on.
      assert.deepStrictEqual(shown(yield* cards(settings.dataDir, api, resumed)), [
        undefined,
        [after!["id"], "research-1", "done", true]
      ])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })
})
