// The JavaScript prompt in real turns (spec/JAVASCRIPT.md §§3–4, §7): every planner sends what the
// record it froze says, Off included, and saves it so; Resume and the next request's estimate follow
// it. The planners' own freezing, a loopback provider and synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import { DatabaseSync } from "node:sqlite"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { Chat, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { ChatState } from "@dreamspan/shared/state.ts"
import { Effect } from "effect"
import type { RunJavaScript } from "../src/agent/javaScript.ts"
import { javaScriptAssembly } from "../src/assembler/javaScriptPrompt.ts"
import type { ContextSnapshot } from "../src/assembler/types.ts"
import { databaseFile } from "../src/db/connection.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { decodePayloadFromDbSync } from "../src/db/rolloutPayloadCodec.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { posted } from "./support/config.ts"
import { eventually, finished } from "./support/generation.ts"
import {
  account,
  type Api,
  changeStage,
  chooseMode,
  DICE,
  ended,
  record,
  rowVersion,
  savedChildren,
  savedSnapshot,
  SEND,
  server,
  setup,
  sidecarEnded,
  stage
} from "./support/javaScriptPlanner.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import type { Recorded } from "./support/mockProvider.ts"
import { callIn, names } from "./support/javascriptSession.ts"
import {
  type Body,
  childRollouts,
  children,
  completions,
  parents,
  resume,
  scripted,
  task,
  text,
  toolResults,
  toolsDone,
  workshop
} from "./support/subagentFlow.ts"
import { tempDir } from "./support/tempDir.ts"

const START = "Do all work through run_js."
const sentText = (request: Recorded) => JSON.stringify(request.body!.messages)
const times = (text: string, part: string) => text.split(part).length - 1
/** What the model is sent, less its model and samplers. */
const prompt = (request: Recorded) => ({ messages: request.body!.messages, tools: request.body!.tools })
const saved = (api: Api, id: VersionId) => Effect.map(savedSnapshot(api, id), (s) => s as unknown as Saved)
type Saved = ContextSnapshot & {
  readonly agent: { readonly javaScript?: RunJavaScript; readonly tools: ReadonlyArray<{ readonly name: string }> }
}

const swipe = (
  api: Api,
  events: ReadonlyArray<ChatEvent>,
  version: { readonly id: VersionId; readonly slotId: SlotId }
) =>
  Effect.gen(function* () {
    const again = yield* api.Regenerate({
      slotId: version.slotId,
      expectedRowVersion: yield* rowVersion(api, version)
    })
    return yield* ended(events, again.version.id)
  })

/** A tool no catalog takes, since `tools.then` would make the namespace a promise: an inherited mode becomes Off. */
const unusableTool = Effect.gen(function* () {
  const { rolloutTools } = yield* ExecutionRegistry
  yield* rolloutTools.register({ ...rolloutTools.get("roll_dice")!, id: "then" })
})

/** The Workshop's planner with its tools changed, by the state where a turn stands. */
const workshopPlan = (change: (tools: ReadonlyArray<string>, state: ChatState) => ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { orchestrationModes } = yield* ExecutionRegistry
    const mode = orchestrationModes.get("workshop")!
    yield* orchestrationModes.register({
      ...mode,
      plan: (input) => {
        const plan = mode.plan(input)
        return { ...plan, tools: [...change(plan.tools, input.state)] }
      }
    })
  })
const SPAWN = {
  call: { name: "agent", args: { type: "general", task: "Look.", model: "same" }, id: "spawn" }
}
/** The Workshop's own requests and its subagent's, not the first story's. */
const TASK = /Workshop task:|Your task:/
/** A subagent's request, a fork's too: its task is a message of its own. */
const ofChild = ({ messages }: Body) => messages.some((m) => m.role === "user" && text(m).includes("Your task:"))

/** Every snapshot saved, oldest first. */
const snapshots = (dataDir: string) => {
  const db = new DatabaseSync(databaseFile(dataDir), { readOnly: true })
  try {
    return db
      .prepare(
        `SELECT p.context_snapshot_json AS json, p.context_snapshot_blob AS blob FROM rollouts r
         JOIN rollout_payloads p ON p.rollout_id = r.id ORDER BY r.created_at, r.id`
      )
      .all()
      .flatMap((row) => {
        const { json, blob } = row as { json: string | null; blob: Uint8Array | null }
        return json === null && blob === null ? [] : [decodePayloadFromDbSync(db, json, blob)!]
      })
  } finally {
    db.close()
  }
}

/** A turn of every kind of stage, all with these tools, under the account's `only`. */
const staged = (builtinTools: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { api, requests, story } = yield* setup
    yield* account(api, "only")
    const all = (over: Partial<WorkflowStage> & { readonly id: string }) =>
      stage({ builtinTools: [...builtinTools], ...over })
    const turn = yield* story([
      all({ id: "scout" }),
      all({ id: "keeper", after: ["scout"], continuity: "persistent" }),
      all({ id: "reply", after: ["keeper"] }),
      all({ id: "ledger", after: ["reply"], blocking: false })
    ])
    return { api, requests, ...turn }
  })

describe("the prompt of a JavaScript-only run", () => {
  it.live("a story reply: sent, saved and rebuilt alike", () => {
    const dataDir = tempDir("javascript-prompt")
    return Effect.gen(function* () {
      const { api, control, requests, story } = yield* setup
      yield* account(api, "only")
      control.answer = ({ messages }) =>
        toolsDone(messages as never) === 0 ? callIn("only", "roll_dice", { expression: "2d6" }, "roll") : SEND
      const { version } = yield* story([stage({ id: "reply", ...DICE })])
      assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
      const sent = completions(requests())
      assert.lengthOf(sent, 2)
      for (const body of sent) {
        assert.strictEqual(times(JSON.stringify(body.messages), START), 1)
        assert.deepStrictEqual(names(body), ["run_js", "send_message", "no_reply"])
      }
      assert.match(toolResults(sent[1]!.messages)[0]!, /2d6 = \d+/)
      const { id: userId } = yield* api.Whoami()
      const reader = yield* Reader
      const { snapshot } = yield* reader.RolloutMaterial({ userId, versionId: version.id })
      const first = JSON.parse(snapshot) as Saved
      assert.deepStrictEqual(
        first.agentAssembly!.javaScript,
        javaScriptAssembly(first.agent.javaScript).javaScript,
        "the record and the prompt agree"
      )
      const rebuilt = yield* reader.RebuildContext({ userId, snapshot })
      assert.ok(rebuilt._tag === "Rebuilt")
      const again = JSON.parse(rebuilt.snapshot) as ContextSnapshot
      assert.deepStrictEqual(again.request, first.request)
      assert.deepStrictEqual(again.pieces, first.pieces)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("each stage, the reply after it and a background stage", () => {
    const dataDir = tempDir("javascript-prompt")
    return Effect.gen(function* () {
      const { events, requests, version } = yield* staged(DICE.builtinTools)
      yield* sidecarEnded(events, version.id, "ledger")
      for (const id of ["scout", "keeper", "ledger"]) {
        const own = requests().filter((r) => sentText(r).includes(`STAGE_${id}`))
        assert.isAbove(own.length, 0, id)
        for (const request of own) assert.strictEqual(times(sentText(request), START), 1, id)
      }
      assert.isEmpty(requests().filter((r) => times(sentText(r), START) !== 1))
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  for (const context of ["task", "fork"] as const)
    it.live(`a Workshop turn, its ${context} subagent and a follow-up after their Resume`, () => {
      const dataDir = tempDir("javascript-prompt")
      return Effect.gen(function* () {
        const flow = scripted({
          parent: (messages) =>
            [
              callIn(
                "only",
                "agent",
                { type: "general", task: "Look.", model: "same", name: "cards", context },
                "spawn"
              ),
              callIn("only", "message_agent", { agent: "cards", message: "Which is newest?" }, "tell")
            ][toolsDone(messages)] ?? "Done.",
          child: (messages) =>
            toolsDone(messages) === 0 ? callIn("only", "list_library", { kind: "card" }, "child-list") : "Two cards.",
          isChild: ofChild
        })
        // Once it has something to carry on: its own script has run.
        flow.holdChild(1)
        const { api, chat, events, mock } = yield* workshop(flow.handler)
        yield* account(api, "only")
        const versionId = yield* task(api, chat, "look")
        yield* eventually(() => flow.isHeld())
        const sent = completions(mock.requests()).filter((b) => TASK.test(JSON.stringify(b.messages)))
        const [parent] = sent
        const [first, held, ...more] = sent.filter(ofChild)
        assert.isEmpty(more)
        // A fork repeats its parent's, a task subagent has its own: once either way.
        for (const body of sent) assert.strictEqual(times(JSON.stringify(body.messages), START), 1)
        assert.deepStrictEqual(names(parent!), ["run_js", "ask_user"])
        assert.deepStrictEqual(names(first!), context === "fork" ? names(parent!) : ["run_js"])
        assert.strictEqual(JSON.stringify(first!.messages).includes("called through run_js"), context === "fork")
        assert.include(toolResults(held!.messages)[0]!, "Assistant")
        yield* api.StopGeneration({ versionId })
        assert.strictEqual((yield* ended(events, versionId)).status, "stopped")

        flow.holdChild(null)
        const before = completions(mock.requests()).length
        const resumed = yield* resume(api, chat, versionId)
        assert.strictEqual((yield* ended(events, resumed)).status, "complete")
        const after = completions(mock.requests()).slice(before)
        for (const body of after) assert.strictEqual(times(JSON.stringify(body.messages), START), 1)
        // The stopped script had started its subagent, so it's closed and never run again. The
        // model hears that, and only its own message carries the subagent on.
        const [closed, answered] = toolResults(after.at(-1)!.messages)
        assert.include(closed!, "It won't run again by itself.")
        assert.match(closed!, /May have happened:\n- agent \(dsjs_/)
        assert.include(answered!, "Two cards.")
        const [again, ...others] = after.filter(ofChild)
        assert.isEmpty(others)
        assert.include(text(again!.messages.at(-1)!), "Which is newest?")
        assert.deepStrictEqual(again!.messages.slice(0, held!.messages.length), held!.messages, "it keeps its prompt")
        assert.deepStrictEqual(again!.tools, held!.tools)
        assert.deepStrictEqual(
          (yield* childRollouts(dataDir)).map((r) => [r["agent_handle"], r["status"]]),
          [
            ["general-1", "stopped"],
            ["general-1", "completed"]
          ]
        )
        const [was, now] = savedChildren(dataDir, "subagent").map((s) => javaScriptAssembly(s.agent!.javaScript))
        assert.include(was!.javaScript!.guidance!, START)
        assert.include(was!.javaScript!.guidance!, "list_library")
        assert.deepStrictEqual(now, was)
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })

  for (const [from, to] of [
    ["only", "off"],
    ["off", "only"]
  ] as const)
    it.live(`a follow-up from ${from} to ${to} is told how it calls its tools now`, () => {
      const dataDir = tempDir("javascript-prompt")
      return Effect.gen(function* () {
        const flow = scripted({
          parent: (messages) =>
            toolsDone(messages) > 0
              ? "Done."
              : text(messages[0]!).includes("again")
                ? callIn(to, "message_agent", { agent: "cards", message: "Which is newest?" }, "msg")
                : callIn(from, "agent", { type: "general", task: "Look.", model: "same", name: "cards" }, "spawn"),
          child: () => "Two cards."
        })
        const { api, chat, events, mock } = yield* workshop(flow.handler)
        for (const [mode, content] of [
          [from, "look"],
          [to, "again"]
        ] as const) {
          yield* account(api, mode)
          const versionId = yield* task(api, chat, content)
          assert.strictEqual((yield* ended(events, versionId)).status, "complete")
          const last = parents(mock.requests()).at(-1)!
          assert.include(toolResults(last.messages).at(-1)!, "Two cards.", `the ${mode} turn's call got its report`)
          if (mode === "only") assert.deepStrictEqual(names(last), ["run_js", "ask_user"])
          else assert.notInclude(names(last), "run_js")
        }
        const sent = children(mock.requests())
        assert.lengthOf(sent, 2)
        for (const [i, mode] of [from, to].entries())
          if (mode === "only") assert.deepStrictEqual(names(sent[i]!), ["run_js"])
          else assert.notInclude(names(sent[i]!), "run_js")
        assert.include(text(sent[1]!.messages.at(-1)!), "Which is newest?")
        const [first, second] = sent.map((body) => text(body.messages[0]!))
        const without = (system: string) => system.split(`\n\n${START}`)[0]
        assert.strictEqual(times(first!, START), from === "only" ? 1 : 0)
        assert.strictEqual(times(second!, START), to === "only" ? 1 : 0)
        assert.strictEqual(without(second!), without(first!), "its own instructions stay")
        const saved = snapshots(dataDir)
          .map((s) => JSON.parse(s) as Saved & { readonly subagent?: { readonly continued?: boolean } })
          .find((s) => s.subagent?.continued)
        assert.strictEqual(saved?.request.messages[0]!.content, second)
        assert.strictEqual(saved?.agent.javaScript?.mode, to)
        const guidance = javaScriptAssembly(saved?.agent.javaScript).javaScript?.guidance
        if (to === "only") assert.include(second!, guidance!)
        else assert.isUndefined(guidance)
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })
})

describe("an inherited mode the run's tools can't have", () => {
  for (const mode of ["mixed", "only"] as const)
    it.live(`a story reply under ${mode} is sent what Off sends`, () => {
      const dataDir = tempDir("javascript-prompt")
      return Effect.gen(function* () {
        const { api, requests, story } = yield* setup
        yield* unusableTool
        yield* account(api, mode)
        const turn = yield* story([stage({ id: "reply", builtinTools: ["then"] })])
        assert.strictEqual(turn.version.status, "complete", JSON.stringify(turn.version.error))
        const fell = yield* saved(api, turn.version.id)
        assert.deepStrictEqual(fell.agent.javaScript, record("off", "account", mode))
        assert.notProperty(fell.agentAssembly!, "javaScript")
        yield* account(api, "off")
        const off = yield* swipe(api, turn.events, turn.version)
        const [first, second] = requests()
        assert.deepStrictEqual(prompt(first!), prompt(second!))
        const { agentAssembly, pieces, request } = yield* saved(api, off.id)
        assert.deepStrictEqual(
          { agentAssembly: fell.agentAssembly, pieces: fell.pieces, request: fell.request },
          { agentAssembly, pieces, request }
        )
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })

  it.live("every stage of a turn is sent what Off sends", () => {
    const dataDir = tempDir("javascript-prompt")
    return Effect.gen(function* () {
      yield* unusableTool
      const { api, events, requests, version } = yield* staged(["then"])
      yield* sidecarEnded(events, version.id, "ledger")
      const fell = requests()
      yield* account(api, "off")
      const again = yield* swipe(api, events, version)
      yield* sidecarEnded(events, again.id, "ledger")
      const off = requests().slice(fell.length)
      const of = (sent: ReadonlyArray<Recorded>, id: string) =>
        sent.filter((r) => (id === "reply" ? !sentText(r).includes("STAGE_") : sentText(r).includes(`STAGE_${id}`)))
      for (const id of ["scout", "keeper", "reply", "ledger"]) {
        assert.isNotEmpty(of(fell, id), id)
        assert.deepStrictEqual(of(fell, id).map(prompt), of(off, id).map(prompt), id)
      }
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("a Workshop turn and its subagent are sent what Off sends", () => {
    const dataDir = tempDir("javascript-prompt")
    return Effect.gen(function* () {
      yield* unusableTool
      yield* workshopPlan((tools) => [...tools, "then"])
      const flow = scripted({
        parent: (messages) => (messages.some((m) => m.role === "tool") ? "Done." : SPAWN),
        child: () => "Two cards."
      })
      const { api, chat, events, mock } = yield* workshop(flow.handler)
      yield* account(api, "only")
      const versionId = yield* task(api, chat, "look")
      yield* ended(events, versionId)
      const fell = yield* saved(api, versionId)
      assert.deepStrictEqual(fell.agent.javaScript, record("off", "account", "only"))
      const sent = () => mock.requests().filter((r) => r.path === "/v1/chat/completions" && TASK.test(sentText(r)))
      const before = sent()
      assert.isAbove(before.length, 2)
      yield* account(api, "off")
      const slotId = (yield* api.GetChat({ chatId: chat.id })).activeLeafSlotId!
      yield* swipe(api, events, { id: versionId, slotId })
      // The second subagent of the chat is "general-2".
      const named = (requests: ReadonlyArray<Recorded>) =>
        JSON.parse(JSON.stringify(requests.map(prompt)).replaceAll("general-2", "general-1")) as unknown
      assert.deepStrictEqual(named(before), named(sent().slice(before.length)))
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("Resume", () => {
  it.live("tells the run what its tools are now, and keeps every byte where that's the same", () => {
    const dataDir = tempDir("javascript-prompt")
    return Effect.gen(function* () {
      // A setting made after the stopped reply takes a tool away. This one means nothing else here.
      yield* workshopPlan((tools, state) =>
        state.cardsRotation === true ? tools.filter((id) => id !== "list_library") : tools
      )
      let stop = true
      const flow = scripted({
        parent: (messages) =>
          messages.some((m) => m.role === "tool")
            ? stop
              ? new Promise(() => {})
              : "Done."
            : callIn("only", "list_library", { kind: "card" }, "list"),
        child: () => ""
      })
      const { api, chat, events, mock } = yield* workshop(flow.handler)
      yield* account(api, "only")
      const waiting = () => mock.requests().filter((r) => sentText(r).includes('"role":"tool"')).length
      const versionId = yield* task(api, chat, "look")
      yield* eventually(() => waiting() === 1)
      const listed = () => toolResults(parents(mock.requests()).at(-1)!.messages)
      const [found, ...others] = listed()
      assert.include(found!, "Assistant", "the script called the tool")
      assert.isEmpty(others)
      yield* api.StopGeneration({ versionId })
      yield* ended(events, versionId)
      const { id: userId } = yield* api.Whoami()
      const reader = yield* Reader
      const material = (id: VersionId) =>
        Effect.map(reader.RolloutMaterial({ userId, versionId: id }), (m) => m.snapshot)

      const same = yield* resume(api, chat, versionId)
      yield* eventually(() => waiting() === 2)
      yield* api.StopGeneration({ versionId: same })
      yield* ended(events, same)
      assert.deepStrictEqual(listed(), [found], "a finished script isn't run again")
      const frozen = yield* material(versionId)
      assert.strictEqual(yield* material(same), frozen)

      yield* (yield* Writer).AddStateEvents({
        userId,
        chatId: chat.id,
        forkId: chat.currentForkId,
        slotId: (yield* api.GetChat({ chatId: chat.id })).activeLeafSlotId!,
        displayEnd: true,
        data: [{ key: "cards.rotation", value: { on: true } }]
      })
      stop = false
      const changed = yield* resume(api, chat, same)
      assert.strictEqual((yield* ended(events, changed)).status, "complete")
      assert.deepStrictEqual(listed(), [found])
      const was = JSON.parse(frozen) as Saved
      const now = yield* saved(api, changed)
      const guidance = (s: Saved) => javaScriptAssembly(s.agent.javaScript).javaScript!.guidance!
      assert.strictEqual(now.agent.javaScript!.mode, "only")
      assert.include(guidance(was), "list_library")
      assert.notEqual(guidance(now), guidance(was))
      assert.deepStrictEqual(now.agentAssembly!.javaScript, { mode: "only", guidance: guidance(now) })
      // The request, its pieces, its wire and the inspector's texts say the same; nothing else moved.
      const old = JSON.stringify(guidance(was)).slice(1, -1)
      const said = JSON.stringify(guidance(now)).slice(1, -1)
      for (const part of ["request", "pieces", "wire"] as const) {
        assert.strictEqual(
          JSON.stringify(now[part]),
          JSON.stringify(was[part]).replaceAll(old, () => said),
          part
        )
        assert.include(JSON.stringify(now[part]), said, part)
      }
      assert.notInclude(JSON.stringify(now), old)
      assert.strictEqual(times(sentText(mock.requests().at(-1)!), said), 1)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})

describe("the next request's estimate", () => {
  /** What the chip counts and what its request shows, on a branch. */
  const next = (
    api: Api,
    chat: Chat,
    forkId: Chat["currentForkId"] = chat.currentForkId,
    leafSlotId: SlotId | null = null
  ) =>
    Effect.gen(function* () {
      const { id: userId } = yield* api.Whoami()
      const reader = yield* Reader
      const at = { userId, chatId: chat.id, forkId, leafSlotId, javaScriptAvailable: true }
      const { builtAt: _builtAt, ...shown } = (yield* reader.NextRequest(at))!
      const request = JSON.stringify(shown)
      const { size, warmth } = yield* reader.CacheWarmth(at)
      assert.strictEqual(
        size!.tokens,
        shown.messages.reduce((sum, m) => sum + m.tokens, 0),
        "the chip counts the request it opens"
      )
      return { request, tokens: size!.tokens, changed: warmth?.changed ?? null }
    })

  it.live("has the guidance under Only, in the chip and its request, and none once that's off", () => {
    const dataDir = tempDir("javascript-prompt")
    return Effect.gen(function* () {
      const { api, story } = yield* setup
      yield* account(api, "only")
      const { chat } = yield* story([stage({ id: "reply", ...DICE })])
      const only = yield* next(api, chat)
      assert.include(only.request, START)
      assert.include(only.request, "roll_dice")
      const preview = yield* api.GetNextRequest({ chatId: chat.id, leafSlotId: null })
      assert.include(JSON.stringify(preview), START)
      yield* account(api, "off")
      const off = yield* next(api, chat)
      assert.notInclude(off.request, START)
      assert.isBelow(off.tokens, only.tokens)
      assert.notInclude(JSON.stringify(yield* api.GetNextRequest({ chatId: chat.id, leafSlotId: null })), START)
      // The stage's own choice decides over the account's.
      yield* chooseMode(api, "reply", "only")
      assert.deepStrictEqual((yield* next(api, chat)).tokens, only.tokens)
      yield* account(api, "only")
      yield* chooseMode(api, "reply", "off")
      assert.strictEqual((yield* next(api, chat)).request.includes(START), false)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("is each branch's own, and Off's where the branch's tools can't have scripts", () => {
    const dataDir = tempDir("javascript-prompt")
    return Effect.gen(function* () {
      const { api, story } = yield* setup
      yield* unusableTool
      yield* account(api, "only")
      const { chat, events, version } = yield* story([stage({ id: "reply", ...DICE })])
      const main = yield* next(api, chat)
      assert.include(main.request, "roll_dice")
      // Another branch's newer reply has a tool no script can use, so it fell back to Off.
      const { fork } = yield* api.CreateFork({
        chatId: chat.id,
        fromForkId: chat.currentForkId,
        atSlotId: version.slotId
      })
      yield* changeStage(api, "reply", "builtinTools", ["then"])
      const { version: other } = (yield* posted(
        api.Generate({ chatId: chat.id, forkId: fork.id, parentSlotId: version.slotId, branch: false })
      )).entry
      yield* ended(events, other.id)
      const fell = yield* next(api, chat, fork.id, other.slotId)
      assert.notInclude(fell.request, START)
      yield* account(api, "off")
      assert.deepStrictEqual(yield* next(api, chat, fork.id, other.slotId), fell)
      yield* account(api, "only")
      const again = yield* next(api, chat, chat.currentForkId, version.slotId)
      assert.deepStrictEqual([again.request, again.tokens], [main.request, main.tokens])
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  it.live("repeats a live summary that came after the branch's reply", () => {
    const dataDir = tempDir("javascript-prompt")
    return Effect.gen(function* () {
      const { api, story } = yield* setup
      yield* account(api, "only")
      const { chat, version } = yield* story([stage({ id: "reply", ...DICE })])
      const guidance = "Synthetic guidance of the run the summary continues."
      const { agentAssembly: _none, ...rest } = yield* saved(api, version.id)
      const snapshot = JSON.stringify({ ...rest, javaScriptAssembly: { mode: "only", guidance } })
      yield* fixtureSql(dataDir, [
        {
          sql: `INSERT INTO rollouts(id,chat_id,kind,status,leaf_slot_id,role,request_class,created_at,started_at,updated_at,fork_id)
            SELECT 'summary',chat_id,'summarize','completed',?,'summarizer','background',created_at+1,started_at+100000,updated_at,fork_id
            FROM rollouts WHERE id = (SELECT rollout_id FROM versions WHERE id = ?)`,
          params: [version.slotId, version.id]
        },
        {
          sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json) VALUES('summary',?)",
          params: [snapshot]
        },
        {
          sql: `INSERT INTO llm_requests(id,owner_user_id,connection_id,model_id,chat_id,rollout_id,purpose,api,provider,model_key,status,started_at,ended_at)
            SELECT 'summary',owner_user_id,connection_id,model_id,chat_id,'summary','summary',api,provider,model_key,'complete',started_at+100000,ended_at+100000
            FROM llm_requests ORDER BY started_at LIMIT 1`
        }
      ])
      const at = yield* next(api, chat)
      assert.include(at.request, guidance)
      assert.notInclude(at.request, START)
      yield* account(api, "off")
      assert.notInclude((yield* next(api, chat)).request, guidance)
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })
})
