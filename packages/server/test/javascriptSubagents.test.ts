// Subagents that a script starts, messages and waits for (spec/JAVASCRIPT.md §§3, 5–7, 10): whose
// memory their scripts wait behind, what a fork is sent, and what a Resume, a step edit and a later
// reply find of them through the script's journal. The real server, runtime and journal; the
// provider is scripted and local, the data synthetic.
import { assert, describe, it } from "@effect/vitest"
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import type { VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import { Effect } from "effect"
import { admit, type Holding, waitLink } from "../src/agent/javascript/admission.ts"
import { serverLayer, testConfig } from "./support/config.ts"
import { eventually, finished } from "./support/generation.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { completionChunks, sse } from "./support/mockProvider.ts"
import {
  type Api,
  childRollouts,
  children,
  type Message,
  parents,
  type Reply,
  resume,
  resumeFromStep,
  scripted,
  stepsEvents,
  task,
  text,
  toolResults,
  toolsDone,
  workshop
} from "./support/subagentFlow.ts"

type Mode = "mixed" | "only"
const MODES: ReadonlyArray<Mode> = ["mixed", "only"]
const WAIT = 25_000
/** Each mode, and the wire that shows less of a call's id than the transcript and the journal keep. */
const WIRES = [...MODES.map((mode) => ({ mode, wire: "chat" as const })), { mode: "mixed", wire: "responses" }] as const
/** `scripts`: how many fit in memory at once. */
const config = (scripts = 4) =>
  testConfig({
    javaScriptTools: true,
    javaScript: { memoryMb: 256, totalMemoryMb: 450 * scripts, activeSeconds: 15 }
  })
const run = (code: string, id = "outer"): Reply => ({ call: { name: "run_js", args: { code }, id } })
const args = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "research", task: "List the cards.", name: "cards", ...extra })
const start = (extra: Record<string, unknown> = {}) => `return (await tools.agent(${args(extra)})).text`
const send = (words: string) =>
  `return (await tools.message_agent(${JSON.stringify({ agent: "research-1", message: words })})).text`
const LOOK = run(`return (await tools.list_library({ kind: "card" })).text`, "child-look")
/** A subagent that looks once, in a script, then reports. */
const looksOnce =
  (report: string) =>
  (messages: ReadonlyArray<Message>): Reply =>
    toolsDone(messages) === 0 ? LOOK : report
const reports = (messages: ReadonlyArray<Message>) =>
  messages.filter((m) => m.role === "user" && text(m).includes("Subagent research-1 (cards)"))
const until = (check: () => boolean) =>
  new Promise<void>((resolve) => {
    const poll = () => (check() ? resolve() : setTimeout(poll, 10))
    poll()
  })
const choose = (api: Api, javaScript: Mode) => api.ChangeGenerationDefaults({ change: { javaScript } })
const complete = (events: ReadonlyArray<ChatEvent>, versionId: VersionId) =>
  eventually(() => finished(events, versionId)?.status === "complete", WAIT)
/** The message that waits for its subagents, once it does. */
const waitingOn = (events: ReadonlyArray<ChatEvent>, after = 0) =>
  Effect.gen(function* () {
    const find = () => stepsEvents(events.slice(after)).find((e) => e.waitingFor === 1)
    yield* eventually(() => find() !== undefined, WAIT)
    return find()!.versionId as VersionId
  })
const stop = (api: Api, events: ReadonlyArray<ChatEvent>, versionId: VersionId) =>
  Effect.andThen(
    api.StopGeneration({ versionId }),
    eventually(() => finished(events, versionId)?.status === "stopped", WAIT)
  )
/** The model's calls that the scripts were, as the journal has them. */
const outerCalls = (dataDir: string) =>
  Effect.map(
    fixtureSql(dataDir, [{ sql: "SELECT DISTINCT outer_call_id AS id FROM script_runs ORDER BY id" }], {
      readOnly: true
    }),
    ([rows]) => rows!.map((row) => row["id"])
  )
const occurrences = (value: unknown, words: string) => JSON.stringify(value).split(words).length - 1

describe("memory for the scripts of a run that a script waits for", () => {
  const admission = (parent?: Holding, total = 1, signal = new AbortController().signal) =>
    admit({ bytes: 1, total, queueMs: 60_000, parent, signal })
  const granted = async (request: ReturnType<typeof admission>) => {
    const result = await request
    if (typeof result === "string") return assert.fail(result)
    return result
  }

  it("a script in line goes first once a script waits for its run, and in turn again after", async () => {
    const [waiter, other] = [await granted(admission(undefined, 2)), await granted(admission(undefined, 2))]
    const link = waitLink()
    const order: Array<string> = []
    const earlier = granted(admission(undefined, 2)).then((g) => (order.push("earlier"), g))
    const inside = granted(admission(link.holding, 2)).then((g) => (order.push("inside"), g))
    const over = link.waitedBy(waiter.holding)
    other.release()
    ;(await inside).release()
    await earlier
    assert.deepStrictEqual(order, ["inside", "earlier"])
    // Not waited for any more: it's a script like any other.
    over()
    assert.strictEqual(link.holding.waiting!.size, 0)
    const later = granted(admission(link.holding, 2))
    waiter.release()
    ;(await earlier).release()
    ;(await later).release()
  })

  it("one that could only wait for itself is refused, through runs in line too, and a circle ends", async () => {
    const script = await granted(admission())
    const [waited, ahead] = [waitLink(), waitLink()]
    const inside = admission(ahead.holding)
    ahead.waitedBy(waited.holding)
    waited.waitedBy(ahead.holding)
    waited.waitedBy(script.holding)
    assert.strictEqual(await inside, "nested")
    script.release()
    ;(await granted(admission(ahead.holding))).release()
  })
})

describe("with room for one script", () => {
  const cases: ReadonlyArray<{ readonly name: string; readonly code: string; readonly told: number }> = [
    { name: "agent", code: start(), told: 1 },
    {
      name: "wait_agent",
      code: `await tools.agent(${args({ background: true })})
        return (await tools.wait_agent({ agent: "research-1" })).text`,
      told: 1
    },
    { name: "message_agent", code: `await tools.agent(${args()}); ${send("Again.")}`, told: 3 },
    {
      name: "agent, queued behind another subagent",
      code: `await tools.agent(${args({ background: true })}); ${start({ name: "second" })}`,
      told: 2
    }
  ]
  for (const { name, code, told } of cases)
    it.live(`${name}: the subagent's script is refused at once, and both go on`, () =>
      Effect.gen(function* () {
        const { api, chat, events, mock } = yield* workshop(
          scripted({
            parent: (messages) => (toolsDone(messages) === 0 ? run(code) : "Done."),
            child: (messages) => {
              const again = messages.some((m) => text(m).includes("Again."))
              return toolsDone(messages) < (again ? 2 : 1)
                ? run("return 1", `inside-${toolsDone(messages)}`)
                : "Report."
            }
          }).handler
        )
        yield* choose(api, "mixed")
        yield* api.ChangeSubagentSettings({ limits: { runConcurrent: 1 } })
        // Well within the minute a script waits for its turn.
        yield* complete(events, yield* task(api, chat, "one slot"))
        const answered = children(mock.requests()).filter((b) => toolsDone(b.messages) > 0)
        assert.lengthOf(answered, told)
        for (const result of answered.flatMap((b) => toolResults(b.messages)))
          assert.include(result, "while the script that started this work waits for it")
        assert.include(
          toolResults(parents(mock.requests()).at(-1)!.messages)[0]!,
          name === "wait_agent" ? "done" : "Report."
        )
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config(1))))
    )

  it.live("with room for two, a subagent's script runs beside the one that waits for it", () =>
    Effect.gen(function* () {
      const { api, chat, events, mock } = yield* workshop(
        scripted({
          parent: (messages) => (toolsDone(messages) === 0 ? run(start()) : "Done."),
          child: (messages) => (toolsDone(messages) === 0 ? run(`return "Ran inside."`) : "Report.")
        }).handler
      )
      yield* choose(api, "only")
      yield* complete(events, yield* task(api, chat, "two slots"))
      assert.include(toolResults(children(mock.requests()).at(-1)!.messages)[0]!, "Ran inside.")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config(2))))
  )
})

describe("a fork started by a script", () => {
  for (const mode of MODES)
    it.live(`is sent the reply's own request in ${mode}, up to the turn that ran the script`, () => {
      const settings = config()
      return Effect.gen(function* () {
        const FORK = "From here on you are a subagent"
        const reply = scripted({
          parent: (messages) => [LOOK, run(start({ context: "fork" }))][toolsDone(messages)] ?? "Done.",
          child: () => ""
        })
        const { api, chat, events, mock } = yield* workshop((request, res) =>
          JSON.stringify(request.body ?? "").includes(FORK)
            ? sse(res, completionChunks(["Fork report."], {}))
            : reply.handler(request, res)
        )
        yield* choose(api, mode)
        yield* complete(events, yield* task(api, chat, "fork it"))
        const sent = parents(mock.requests())
        const fork = sent.find((b) => occurrences(b.messages, FORK) > 0)!
        // The request whose answer was the script: the fork's starts with all of it.
        const before = sent.find((b) => toolsDone(b.messages) === 1)!
        assert.deepStrictEqual(fork.tools, before.tools)
        assert.deepStrictEqual(fork.messages.slice(0, before.messages.length), before.messages)
        assert.notInclude(JSON.stringify(fork.messages), "outer")
        assert.include(toolResults(sent.at(-1)!.messages).at(-1)!, "Fork report.")
        // Its own identity is the script's call, not the model's.
        const [child, ...more] = yield* childRollouts(settings.dataDir)
        assert.isEmpty(more)
        assert.match(String(child!["spawned_by_call_id"]), /^dsjs_/)
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    })
})

describe("background subagents of a kept script", () => {
  for (const { mode, wire } of WIRES)
    it.live(
      `carry on with each Resume in ${mode} on a ${wire} wire, read a script's message once and report once`,
      () => {
        const settings = config()
        return Effect.gen(function* () {
          const script = scripted({
            parent: (messages) => {
              if (reports(messages).length > 0) return "Summed up."
              const done = toolsDone(messages)
              if (done === 1) return until(script.isHeld).then(() => run(send("Also count the notes."), "tell"))
              return done === 0 ? run(start({ background: true })) : "Waiting."
            },
            child: looksOnce("Two cards."),
            responses: wire === "responses"
          })
          script.holdChild(1)
          const { api, chat, events, mock } = yield* workshop(script.handler, wire)
          yield* choose(api, mode)
          yield* task(api, chat, "in the background")
          const first = yield* waitingOn(events)
          yield* stop(api, events, first)
          assert.include(toolResults(parents(mock.requests()).at(-1)!.messages)[1]!, "Delivered to research-1.")
          if (wire === "responses")
            assert.includeMembers(yield* outerCalls(settings.dataDir), ["outer|fc_outer", "tell|fc_tell"])
          // Stopped once more, after the subagent was sent the message.
          script.holdChild(1)
          const seen = events.length
          const second = yield* resume(api, chat, first)
          yield* waitingOn(events, seen)
          yield* eventually(script.isHeld, WAIT)
          yield* stop(api, events, second)
          script.holdChild(null)
          yield* complete(events, yield* resume(api, chat, second))
          const child = children(mock.requests()).at(-1)!
          assert.strictEqual(occurrences(child.messages, "Also count the notes."), 1)
          assert.lengthOf(toolResults(child.messages), 1)
          const last = parents(mock.requests()).at(-1)!.messages
          assert.lengthOf(reports(last), 1)
          assert.include(text(reports(last)[0]!), "Two cards.")
          // One subagent, carried on twice under the script's one call.
          const runs = yield* childRollouts(settings.dataDir)
          assert.deepStrictEqual(
            runs.map((r) => [r["agent_handle"], r["status"]]),
            [
              ["research-1", "stopped"],
              ["research-1", "stopped"],
              ["research-1", "completed"]
            ]
          )
          assert.strictEqual(new Set(runs.map((r) => r["spawned_by_call_id"])).size, 1)
        }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
      }
    )

  for (const choice of ["allow", "deny"] as const)
    it.live(`ask again on Resume where the workshop says so, on the script's step: ${choice}`, () =>
      Effect.gen(function* () {
        const script = scripted({
          parent: (messages) =>
            reports(messages).length > 0
              ? "Summed up."
              : toolsDone(messages) === 0
                ? run(start({ background: true }))
                : "Waiting.",
          child: looksOnce("Two cards.")
        })
        script.holdChild(1)
        const { api, chat, events, mock } = yield* workshop(script.handler)
        yield* choose(api, "mixed")
        yield* task(api, chat, "in the background")
        const waiting = yield* waitingOn(events)
        yield* eventually(script.isHeld, WAIT)
        yield* stop(api, events, waiting)
        yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "subagents", mode: "ask" })
        const sent = children(mock.requests()).length
        script.holdChild(null)
        const resumed = yield* resume(api, chat, waiting)
        const asked = () =>
          stepsEvents(events)
            .flatMap((e) => e.steps)
            .flatMap((s): ReadonlyArray<ApprovalPrompt> =>
              s.kind === "tool" && s.id === "outer" && s.status === "waiting" && s.approval ? [s.approval] : []
            )
            .at(-1)
        yield* eventually(() => asked() !== undefined, WAIT)
        const { rolloutId, toolCallId, digest, capability } = asked()!
        assert.strictEqual(capability, "subagents")
        assert.match(toolCallId, /^dsjs_/)
        assert.lengthOf(children(mock.requests()), sent)
        yield* api.AnswerToolApproval({ rolloutId, toolCallId, digest, answer: choice })
        yield* complete(events, resumed)
        assert.lengthOf(children(mock.requests()), choice === "allow" ? sent + 1 : sent)
        const [report, ...more] = reports(parents(mock.requests()).at(-1)!.messages)
        assert.isEmpty(more)
        assert.include(text(report!), choice === "allow" ? "Two cards." : "declined")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config())))
    )

  it.live("answer from their record after a step edit that keeps the script, and are gone with it", () =>
    Effect.gen(function* () {
      const script = scripted({
        parent: (messages) => {
          if (reports(messages).length > 0) return "Summed up."
          const all = JSON.stringify(messages)
          if (all.includes("Started")) return "Waiting."
          if (cut) return all.includes("No subagent") ? "None here." : run(`${send("More?")}`, "ask")
          return toolsDone(messages) === 0 ? LOOK : run(start({ background: true }))
        },
        child: () => "Two cards."
      })
      let cut = false
      const { api, chat, events, mock } = yield* workshop(script.handler)
      yield* choose(api, "mixed")
      yield* task(api, chat, "edit a step")
      const last = () => events.findLast((e) => e._tag === "Version" && e.version.content.endsWith("Summed up."))
      yield* eventually(() => {
        const event = last()
        return event?._tag === "Version" && event.version.status === "complete"
      }, WAIT)
      const event = last()!
      const done = (event._tag === "Version" ? event.version.id : "") as VersionId
      const sent = children(mock.requests()).length
      // Both looks and the script are kept, the report that came after them isn't.
      const kept = yield* resumeFromStep(api, chat, done, 1)
      yield* complete(events, kept)
      assert.lengthOf(children(mock.requests()), sent)
      assert.lengthOf(reports(parents(mock.requests()).at(-1)!.messages), 1)
      cut = true
      const before = yield* resumeFromStep(api, chat, kept, 0)
      yield* complete(events, before)
      const after = parents(mock.requests()).at(-1)!.messages
      assert.include(toolResults(after).at(-1)!, "No subagent research-1 in this conversation.")
      assert.isEmpty(reports(after))
      assert.lengthOf(children(mock.requests()), sent)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config())))
  )
})

describe("a stopped or finished reply", () => {
  it.live("leaves the subagent a cut-off script waited for to the model: never run again unasked", () => {
    const settings = config()
    return Effect.gen(function* () {
      const script = scripted({
        parent: (messages) => [run(start()), run(send("Go on."), "again")][toolsDone(messages)] ?? "Done.",
        child: looksOnce("Two cards.")
      })
      script.holdChild(1)
      const { api, chat, events, mock } = yield* workshop(script.handler)
      yield* choose(api, "mixed")
      const versionId = yield* task(api, chat, "stop while it waits")
      yield* eventually(script.isHeld, WAIT)
      yield* stop(api, events, versionId)
      const sent = children(mock.requests()).length
      script.holdChild(null)
      yield* complete(events, yield* resume(api, chat, versionId))
      const results = toolResults(parents(mock.requests()).at(-1)!.messages)
      assert.lengthOf(results, 2)
      // By the name a follow-up takes, so the model needn't look for it or start another.
      assert.include(results[0]!, "Subagent “research-1” was started")
      assert.notInclude(results[0]!, "Two cards.")
      assert.include(results[1]!, "Two cards.")
      // The one request more is the follow-up the model asked for.
      assert.lengthOf(children(mock.requests()), sent + 1)
      assert.strictEqual(occurrences(children(mock.requests()).at(-1)!.messages, "Go on."), 1)
      assert.lengthOf(yield* childRollouts(settings.dataDir), 2)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
  })

  for (const launch of ["directly", "by a script"] as const)
    it.live(`a detached task started ${launch} runs scripts, whose every call is still checked`, () => {
      const settings = config()
      return Effect.gen(function* () {
        const extra = { type: "general", detached: true }
        const list = `try { return (await tools.list_files({ path: "/files" })).text } catch (e) { return e.message }`
        const script = scripted({
          parent: (messages) =>
            toolsDone(messages) > 0
              ? "Ready."
              : launch === "directly"
                ? { call: { name: "agent", args: JSON.parse(args(extra)), id: "spawn" } }
                : run(start(extra)),
          child: (messages) =>
            [run(`await tools.report_progress({ text: "Drafting" }); ${list}`, "one"), run(list, "two")][
              toolsDone(messages)
            ] ?? "A synthetic stanza."
        })
        script.holdChild(1)
        const { api, chat, events, mock } = yield* workshop(script.handler)
        yield* choose(api, launch === "directly" ? "mixed" : "only")
        yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "subagents.detached", mode: "allow" })
        yield* complete(events, yield* task(api, chat, "launch"))
        yield* eventually(script.isHeld, WAIT)
        yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "files", mode: "ask" })
        script.holdChild(null)
        const status = () => Effect.map(childRollouts(settings.dataDir), ([row]) => row?.["status"])
        for (let i = 0; i < 300 && (yield* status()) === "running"; i++) yield* Effect.sleep(30)
        assert.strictEqual(yield* status(), "completed")
        const [before, after] = toolResults(children(mock.requests()).at(-1)!.messages)
        assert.notInclude(before!, "not allowed")
        assert.include(after!, "not allowed for this detached task")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    })

  for (const wire of ["chat", "responses"] as const)
    it.live(
      `a detached task its script started on a ${wire} wire goes on after it, and reports to the next reply once`,
      () => {
        const settings = config()
        return Effect.gen(function* () {
          const script = scripted({
            parent: (messages) =>
              text(messages[0]!).includes("launch") && toolsDone(messages) === 0
                ? run(start({ detached: true }))
                : "Ready.",
            child: () => "A synthetic stanza.",
            responses: wire === "responses"
          })
          script.holdChild(0)
          const { api, chat, events, mock } = yield* workshop(script.handler, wire)
          yield* choose(api, "mixed")
          yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "subagents.detached", mode: "allow" })
          yield* complete(events, yield* task(api, chat, "launch"))
          yield* eventually(script.isHeld, WAIT)
          if (wire === "responses") assert.deepStrictEqual(yield* outerCalls(settings.dataDir), ["outer|fc_outer"])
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
      }
    )

  it.live("a detached task that a later reply's script waits for has its own scripts refused at once", () =>
    Effect.gen(function* () {
      const script = scripted({
        parent: (messages) => {
          if (toolsDone(messages) > 0) return "Ready."
          return text(messages[0]!).includes("launch")
            ? run(start({ type: "general", detached: true }))
            : run(`return (await tools.wait_agent({ agent: "general-1" })).text`, "later")
        },
        child: (messages) => (toolsDone(messages) === 0 ? run("return 1", "inside") : "A synthetic stanza.")
      })
      script.holdChild(0)
      const { api, chat, events, mock } = yield* workshop(script.handler)
      yield* choose(api, "mixed")
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "subagents.detached", mode: "allow" })
      yield* complete(events, yield* task(api, chat, "launch"))
      yield* eventually(script.isHeld, WAIT)
      const later = yield* task(api, chat, "wait for it")
      yield* eventually(
        () =>
          stepsEvents(events).some((e) =>
            e.steps.some((s) => s.kind === "tool" && s.id === "later" && s.status === "running")
          ),
        WAIT
      )
      // Its script has the only room, and waits.
      yield* Effect.sleep("1 second")
      assert.isUndefined(finished(events, later))
      script.holdChild(null)
      yield* complete(events, later)
      assert.include(
        toolResults(children(mock.requests()).at(-1)!.messages)[0]!,
        "while the script that started this work waits for it"
      )
      assert.include(toolResults(parents(mock.requests()).at(-1)!.messages).at(-1)!, "done")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config(1))))
  )
})
