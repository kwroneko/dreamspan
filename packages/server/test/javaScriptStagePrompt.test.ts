// A turn of several stages and what follows from its Reply's JavaScript (spec/JAVASCRIPT.md §§3–4, §7):
// the next request's estimate, its cache, and a story's native compaction. The plan the Reply was
// sent with is in the turn's sent context alone. Real planners, a loopback provider, synthetic data.
import { assert, describe, it } from "@effect/vitest"
import type { VersionId } from "@dreamspan/shared/chat.ts"
import { Effect } from "effect"
import type { RunJavaScript } from "../src/agent/javaScript.ts"
import { javaScriptAssembly } from "../src/assembler/javaScriptPrompt.ts"
import type { ContextSnapshot } from "../src/assembler/types.ts"
import { Reader } from "../src/db/Database.ts"
import { posted } from "./support/config.ts"
import { callIn, names } from "./support/javascriptSession.ts"
import {
  account,
  type Api,
  changeStage,
  DICE,
  ended,
  nextEstimate,
  record,
  rowVersion,
  savedChildren,
  savedSnapshot,
  savedStages,
  SEND,
  server,
  setup,
  sidecarEnded,
  stage,
  startAgain,
  unusableTool
} from "./support/javaScriptPlanner.ts"
import { fixtureSql, summaryJob } from "./support/lcmFixtures.ts"
import type { Recorded } from "./support/mockProvider.ts"
import { completions, toolsDone } from "./support/subagentFlow.ts"
import { tempDir } from "./support/tempDir.ts"

const START = "Do all work through run_js."
const times = (text: string, part: string) => text.split(part).length - 1
interface Definition {
  readonly name: string
  readonly description: string
  readonly parameters: unknown
}
/** What the Reply was sent, not the other stages. */
const ofReply = (requests: ReadonlyArray<Recorded>) =>
  completions(requests).filter((body) => !JSON.stringify(body.messages).includes("STAGE_"))

describe("the next request's estimate after a turn of several stages", () => {
  /** A stage and then the Reply, whose plan is only in the turn's sent context. */
  const scouted = (builtinTools: ReadonlyArray<string> = DICE.builtinTools) => [
    stage({ id: "scout" }),
    stage({ id: "reply", after: ["scout"], builtinTools: [...builtinTools] })
  ]
  const replyGuidance = (api: Api, id: VersionId) =>
    Effect.map(savedStages(api, id), (stages) => {
      const { guidance } = javaScriptAssembly(stages!.reply as RunJavaScript).javaScript!
      assert.include(guidance!, START)
      return JSON.stringify(guidance).slice(1, -1)
    })

  it.live("has the guidance a Reply after other stages was sent, on its own branch, and keeps its cache", () => {
    const dataDir = tempDir("javascript-prompt")
    return Effect.gen(function* () {
      const { api, control, requests, story } = yield* setup
      yield* account(api, "only")
      // The Reply runs a script, so its last request has more after the cached start.
      const { answer } = control
      control.answer = (body) =>
        JSON.stringify(body.messages).includes("STAGE_")
          ? answer(body)
          : toolsDone(body.messages as never) === 0
            ? callIn("only", "roll_dice", { expression: "2d6" }, "roll")
            : SEND
      const { chat, events, version } = yield* story(scouted())
      assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
      const guidance = yield* replyGuidance(api, version.id)
      const sent = ofReply(requests())
      assert.lengthOf(sent, 2)
      for (const body of sent) assert.strictEqual(times(JSON.stringify(body.messages), guidance), 1)
      const only = yield* nextEstimate(api, chat)
      assert.include(only.request, guidance)
      assert.isNull(only.changed, "the next request starts as the Reply's did")
      yield* account(api, "off")
      const off = yield* nextEstimate(api, chat)
      assert.notInclude(off.request, START)
      assert.isBelow(off.tokens, only.tokens)
      assert.isNotNull(off.changed)

      // A newer reply on another branch, with another tool: each branch still has its own Reply's.
      yield* account(api, "only")
      const { fork } = yield* api.CreateFork({
        chatId: chat.id,
        fromForkId: chat.currentForkId,
        atSlotId: version.slotId
      })
      yield* changeStage(api, "reply", "builtinTools", ["pin_context"])
      const { version: other } = (yield* posted(
        api.Generate({ chatId: chat.id, forkId: fork.id, parentSlotId: version.slotId, branch: false })
      )).entry
      yield* ended(events, other.id)
      const others = yield* replyGuidance(api, other.id)
      assert.notStrictEqual(others, guidance)
      assert.include((yield* nextEstimate(api, chat, fork.id, other.slotId)).request, others)
      const main = yield* nextEstimate(api, chat, chat.currentForkId, version.slotId)
      assert.deepStrictEqual([main.request, main.tokens], [only.request, only.tokens])

      // A sent context without readable records leaves the mode alone.
      for (const stored of ["[]", '{"javaScript":"only"}', '{"javaScript":{"reply":null}}']) {
        yield* fixtureSql(dataDir, [
          {
            sql: `UPDATE rollout_payloads SET sent_context_json = ?, sent_context_blob = NULL
              WHERE rollout_id = (SELECT rollout_id FROM versions WHERE id = ?)`,
            params: [stored, version.id]
          }
        ])
        const bare = yield* nextEstimate(api, chat, chat.currentForkId, version.slotId)
        assert.notInclude(bare.request, START, stored)
        assert.strictEqual(bare.tokens, off.tokens, stored)
      }
    }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
  })

  for (const mode of ["mixed", "only"] as const)
    it.live(`is Off's where a Reply after other stages fell back from ${mode}`, () => {
      const dataDir = tempDir("javascript-prompt")
      return Effect.gen(function* () {
        const { api, story } = yield* setup
        yield* unusableTool
        yield* account(api, mode)
        const { chat, version } = yield* story(scouted(["then"]))
        assert.deepStrictEqual((yield* savedStages(api, version.id))!.reply, record("off", "account", mode))
        const fell = yield* nextEstimate(api, chat)
        assert.isNull(fell.changed)
        yield* account(api, "off")
        assert.deepStrictEqual(yield* nextEstimate(api, chat), fell)
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })

  for (const from of ["off", "mixed"] as const)
    it.live(`follows a Reply run again under Only after ${from}, not its source`, () => {
      const dataDir = tempDir("javascript-prompt")
      return Effect.gen(function* () {
        const { api, story } = yield* setup
        yield* account(api, from)
        const { chat, events, sent, version } = yield* story(scouted())
        yield* account(api, "only")
        assert.notInclude((yield* nextEstimate(api, chat)).request, START, "no reply was told it yet")
        const again = yield* startAgain(api, version, "reply")
        assert.strictEqual((yield* ended(events, again.id)).status, "complete")
        const { workflow } = yield* savedSnapshot(api, again.id)
        assert.strictEqual(workflow!.javaScript!.reply!.mode, from, "its snapshot is its source's")
        const now = yield* nextEstimate(api, chat)
        assert.include(now.request, yield* replyGuidance(api, again.id))
        assert.isNull(now.changed)
        // An edit of the last message sent is still seen, though the guidance came before it.
        yield* api.EditVersion({
          slotId: sent.slotId,
          sourceVersionId: sent.version.id,
          content: "The road dried.",
          expectedRowVersion: yield* rowVersion(api, sent)
        })
        const { reason } = (yield* nextEstimate(api, chat)).changed!
        assert.include(reason, "was edited")
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })
})

describe("a story's native compaction", () => {
  for (const mode of ["only", "mixed", "off"] as const)
    it.live(`starts as a Reply between other stages did under ${mode}`, () => {
      const dataDir = tempDir("javascript-prompt")
      return Effect.gen(function* () {
        const { api, requests, story } = yield* setup
        yield* account(api, mode)
        const { chat, events, version } = yield* story([
          stage({ id: "scout", builtinTools: ["pin_context"] }),
          stage({ id: "reply", after: ["scout"], ...DICE }),
          stage({ id: "ledger", after: ["reply"], blocking: false, builtinTools: ["pin_context"] })
        ])
        yield* sidecarEnded(events, version.id, "ledger")
        // Only the summary's request is made, so nothing answers at this address.
        const connection = yield* api.CreateConnection({
          kind: "anthropic",
          provider: "anthropic",
          settings: {
            name: "Native",
            baseUrl: "http://127.0.0.1:9",
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          },
          apiKey: "sk-ant-made-up-for-tests-0000"
        })
        const model = yield* api.AddUserModel({
          connectionId: connection.id,
          key: "claude-opus-5-5",
          overrides: { context: 16_384, maxOutput: 2048 }
        })
        yield* api.ChangeCast({
          chatId: chat.id,
          slotId: version.slotId,
          change: { _tag: "Model", connection: connection.id, model: model.id }
        })
        yield* api.ChangeLcmSettings({
          chatId: chat.id,
          change: { enabled: true, providerCompaction: true, when: "next-reply" }
        })
        const { id: userId } = yield* api.Whoami()
        const { jobId } = yield* summaryJob(dataDir, chat.id, chat.activeLeafSlotId!, version.slotId)
        const built = JSON.parse(
          (yield* (yield* Reader).AssembleSummary({ userId, jobId, attempt: 0 })).snapshot
        ) as ContextSnapshot
        assert.isTrue(built.summaryJob!.providerCompaction)
        const tools = built.summaryJob!.workshopTools!
        const reply = (yield* savedStages(api, version.id))?.reply as RunJavaScript | undefined
        if (mode === "off") {
          // As before the feature: the newest run's own list, and nothing said about JavaScript.
          assert.deepStrictEqual(tools, savedChildren(dataDir, "sidecar")[0]!.agent!.tools!)
          assert.notProperty(built, "javaScriptAssembly")
          return
        }
        const [sent] = ofReply(requests())
        assert.deepStrictEqual(
          tools.map((tool) => tool.name),
          names(sent!),
          "the definitions the Reply was sent, not the turn's or the background stage's"
        )
        assert.include(names(sent!), "run_js")
        for (const [i, { function: own }] of (sent!.tools as ReadonlyArray<{ function: Definition }>).entries()) {
          assert.strictEqual(tools[i]!.description, own.description)
          assert.deepStrictEqual(tools[i]!.parameters, own.parameters)
        }
        const { javaScript } = javaScriptAssembly(reply)
        if (mode === "mixed") return assert.notProperty(built, "javaScriptAssembly")
        assert.deepStrictEqual(built.javaScriptAssembly, javaScript)
        const said = JSON.stringify(javaScript!.guidance).slice(1, -1)
        for (const { messages } of [built.request, sent!]) assert.strictEqual(times(JSON.stringify(messages), said), 1)
      }).pipe(Effect.scoped, Effect.provide(server(dataDir)))
    })
})
