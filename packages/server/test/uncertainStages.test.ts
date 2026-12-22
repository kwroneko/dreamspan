// An action one workflow stage may have done, seen from the turn's other stages (spec/JAVASCRIPT.md
// §§6, 7). The real server, runtime, journal and MCP ledger; provider, server and data are synthetic.
import { assert, describe, it } from "@effect/vitest"
import { builtinModelSlot, builtinPresetSlot, builtinToolSlot, slotScopeKey } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { Effect } from "effect"
import { openAction, REPEATED_ACTION, uncertainActions } from "../src/agent/javascript/liveRun.ts"
import { toolDataBody } from "../src/agent/toolData.ts"
import { Reader } from "../src/db/Database.ts"
import { client, serverLayer } from "./support/config.ts"
import { fakeTool, startFakeMcpServer } from "./support/fakeMcpServer.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { config, type Mode, names, run, transcriptOf } from "./support/javascriptSession.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { sse } from "./support/mockProvider.ts"
import { type Body, gate, mockProvider, type Reply, toolCall, toolResults, toolsDone } from "./support/subagentFlow.ts"

const stage = (
  id: string,
  after: ReadonlyArray<string> = [],
  javaScript: Mode | "off" | null = "mixed"
): WorkflowStage => ({
  id,
  name: id,
  enabled: true,
  kind: id === "reply" ? "reply" : "stage",
  after: [...after],
  blocking: true,
  modelSlot: "main",
  presetSlot: "main",
  builtinTools: [],
  toolSlots: ["research"],
  instructions: id === "reply" ? "" : `STAGE_${id}`,
  handoffs: [],
  ...(javaScript === null ? {} : { javaScript })
})

type StageMode = Mode | "off" | null

/**
 * A turn whose stage `a` makes an action no answer comes to, and whose Reply then tries the same one
 * and another. `null`: the stage takes the account's mode, off until a rewrite is given another.
 */
const twoStages = (dataDir: string, modes: { readonly a: StageMode; readonly reply: StageMode }) =>
  Effect.gen(function* () {
    const properties = { text: { type: "string" }, n: { type: "integer" } }
    const server = yield* Effect.acquireRelease(
      Effect.promise(() =>
        startFakeMcpServer({
          tools: [fakeTool("send", { inputSchema: { type: "object", properties, required: ["text", "n"] } })]
        })
      ),
      (s) => Effect.promise(() => s.close())
    )
    const sent: Array<string> = []
    server.state.call = (_name, args, signal) => {
      const { text } = args as { readonly text: string }
      sent.push(text)
      return text === "lost"
        ? new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("gone"))))
        : Promise.resolve({ content: [{ type: "text", text: `got ${text}` }] })
    }
    let replyMode: Mode | "off" = modes.reply ?? "off"
    /** The Reply's next request gets no answer. */
    let held = false
    const replies: Array<Body> = []
    const mock = yield* mockProvider((request, res) => {
      const sentBody = request.body as unknown as Body
      const done = toolsDone(sentBody.messages.slice(sentBody.messages.findLastIndex((m) => m.role === "user")))
      const inStage = names(sentBody).includes("finish_stage")
      if (!inStage) replies.push(sentBody)
      if (!inStage && held) return
      // Direct calls have the number as text, as a model may write it, and scripts as a number.
      const send = (text: string, id: string) =>
        (inStage ? (modes.a ?? "off") : replyMode) === "off"
          ? { call: { name: "mcp_slow_send", args: { text, n: "3" }, id } }
          : run(
              `return tools.mcp_slow_send(${JSON.stringify({ text, n: 3 })}).then((r) => r.text, (e) => e.message)`,
              id
            )
      const reply = inStage
        ? done === 0
          ? send("lost", "call_0")
          : { call: { name: "finish_stage", args: {}, id: "finish" } }
        : done === 0
          ? send("lost", "call_0")
          : done === 1
            ? send("fresh", "call_1")
            : { call: { name: "send_message", args: { message: "Mira nods." }, id: "send" } }
      sse(res, toolCall(reply.call, {}))
    })
    const api = yield* client()
    const { connection } = yield* api.CreateMcpConnection({
      settings: { name: "Slow", about: "", transport: "streamable-http", url: server.streamableUrl, timeoutS: 5 }
    })
    const workflow = yield* api.CreateWorkflow({
      label: "Synthetic",
      doc: {
        schema_version: WORKFLOW_SCHEMA_VERSION,
        slots: {
          models: [builtinModelSlot("main")],
          presets: [builtinPresetSlot("main")],
          tools: [builtinToolSlot("research")]
        },
        stages: [stage("a", [], modes.a), stage("reply", ["a"], modes.reply)]
      }
    })
    yield* api.ChangeGenerationDefaults({ change: { javaScript: "off" } })
    const { version, events } = yield* generateReply(api, {
      connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
      model: { tools: true, context: 200_000 },
      preset: { openai_max_context: 200_000, openai_max_tokens: 500 },
      before: (chat) =>
        Effect.gen(function* () {
          yield* api.SetSlotToolBinding({
            scopeKey: slotScopeKey(workflow.id, "builtin", "tool", "research"),
            items: [{ kind: "mcp_server", connectionId: connection.id }]
          })
          yield* api.ChangeCast({
            chatId: chat.id,
            forkId: chat.currentForkId,
            slotId: chat.activeLeafSlotId,
            change: { _tag: "Workflow", ref: workflow.id }
          })
        })
    })
    assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
    const told = () => toolResults(replies.at(-1)!.messages).map(toolDataBody)
    const marks = Effect.map(transcriptOf(dataDir, version.id), uncertainActions)
    const { id: userId } = yield* api.Whoami()
    const rowVersion = Effect.gen(function* () {
      return (yield* (yield* Reader).GetSlot({ userId, slotId: version.slotId })).entry.rowVersion
    })
    const ended = (versionId: typeof version.id) =>
      eventually(() => finished(events, versionId) !== undefined).pipe(
        Effect.map(() => finished(events, versionId)!.status)
      )
    /**
     * A new Reply after the kept stage, with the account's mode for what inherits it. `resumed`: it is
     * stopped before it does anything, and carried on.
     */
    const rewrite = (account: Mode | "off", resumed: boolean) =>
      Effect.gen(function* () {
        if (modes.reply === null) replyMode = account
        yield* api.ChangeGenerationDefaults({ change: { javaScript: account } })
        const before = replies.length
        held = resumed
        const again = yield* api.SplitSwipe({
          versionId: version.id,
          expectedRowVersion: yield* rowVersion,
          action: "rewrite_keep_upstream"
        })
        if (!resumed) return assert.strictEqual(yield* ended(again.version.id), "complete")
        yield* eventually(() => replies.length > before)
        yield* api.StopGeneration({ versionId: again.version.id })
        yield* ended(again.version.id)
        held = false
        const carried = yield* api.ResumeVersion({
          versionId: again.version.id,
          expectedRowVersion: yield* rowVersion
        })
        assert.strictEqual(yield* ended(carried.version.id), "complete")
      })
    return { sent, told, marks, rewrite }
  })

describe("an action that may have happened in a workflow stage", () => {
  it.live(
    "isn't settled by a parallel stage's same id, nor repeated by a later stage or a rewrite",
    () => {
      const settings = config()
      return Effect.gen(function* () {
        const [reached, answered] = [gate(), gate()]
        const server = yield* Effect.acquireRelease(
          Effect.promise(() => startFakeMcpServer({ tools: [fakeTool("send")] })),
          (s) => Effect.promise(() => s.close())
        )
        const sent: Array<string> = []
        server.state.call = (_name, args, signal) => {
          const { text } = args as { readonly text: string }
          sent.push(text)
          if (text === "lost") {
            reached.open()
            return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("gone"))))
          }
          answered.open()
          return Promise.resolve({ content: [{ type: "text", text: `got ${text}` }] })
        }
        const direct = (text: string) => ({ call: { name: "mcp_slow_send", args: { text }, id: "call_0" } })
        const finish = { call: { name: "finish_stage", args: {}, id: "finish" } }
        const replyRequests: Array<Body> = []
        const mock = yield* mockProvider((request, res) => {
          const body = request.body as unknown as Body
          const done = toolsDone(body.messages.slice(body.messages.findLastIndex((m) => m.role === "user")))
          const answer = (): Reply | Promise<Reply> => {
            if (names(body).includes("finish_stage")) {
              if (done > 0) return finish
              // The other stage's request leaves later and is answered while this one still waits.
              return JSON.stringify(body.messages).includes("STAGE_a")
                ? direct("lost")
                : reached.promise.then(() => direct("known"))
            }
            replyRequests.push(body)
            return done === 0
              ? run(`const said = []
                for (const text of ["known", "lost"])
                  said.push(await tools.mcp_slow_send({ text }).then((r) => r.text, (e) => e.message))
                return said.join(" | ")`)
              : { call: { name: "send_message", args: { message: "Mira nods." }, id: "send" } }
          }
          void Promise.resolve(answer()).then((reply) => {
            if (typeof reply !== "string") sse(res, toolCall(reply.call, {}))
          })
        })
        const api = yield* client()
        const { connection } = yield* api.CreateMcpConnection({
          settings: { name: "Slow", about: "", transport: "streamable-http", url: server.streamableUrl, timeoutS: 5 }
        })
        const workflow = yield* api.CreateWorkflow({
          label: "Synthetic",
          doc: {
            schema_version: WORKFLOW_SCHEMA_VERSION,
            slots: {
              models: [builtinModelSlot("main")],
              presets: [builtinPresetSlot("main")],
              tools: [builtinToolSlot("research")]
            },
            stages: [stage("a"), stage("b"), stage("reply", ["a", "b"])]
          }
        })
        const { version, events } = yield* generateReply(api, {
          connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1`, providerSettings: { toolLoading: "every" } },
          model: { tools: true, context: 200_000 },
          preset: { openai_max_context: 200_000, openai_max_tokens: 500 },
          before: (chat) =>
            Effect.gen(function* () {
              yield* api.SetSlotToolBinding({
                scopeKey: slotScopeKey(workflow.id, "builtin", "tool", "research"),
                items: [{ kind: "mcp_server", connectionId: connection.id }]
              })
              yield* api.ChangeCast({
                chatId: chat.id,
                forkId: chat.currentForkId,
                slotId: chat.activeLeafSlotId,
                change: { _tag: "Workflow", ref: workflow.id }
              })
            })
        })
        assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
        const told = () => toolDataBody(toolResults(replyRequests.at(-1)!.messages).at(-1)!)
        assert.include(told(), "got known")
        assert.include(told(), REPEATED_ACTION)
        assert.deepStrictEqual(sent, ["lost", "known", "known"])

        const [ledger] = yield* fixtureSql(
          settings.dataDir,
          [{ sql: "SELECT tool_call_id, status FROM mcp_calls WHERE method='tools/call' ORDER BY started_at LIMIT 2" }],
          { readOnly: true }
        )
        assert.deepStrictEqual(ledger, [
          { tool_call_id: "a:call_0", status: "timeout" },
          { tool_call_id: "b:call_0", status: "complete" }
        ])
        // Steps still find a call's requests by the provider's id, each stage its own.
        for (const [stageId, status] of [
          ["a", "timeout"],
          ["b", "complete"]
        ] as const)
          assert.deepStrictEqual(
            (yield* api.GetRunTranscript({ versionId: version.id, stageId })).mcpCalls?.map((c) => [
              c.toolCallId,
              c.status
            ]),
            [["call_0", status]]
          )

        // A new run whose Reply has no steps of its own: only the kept stage's say what may have happened.
        const { id: userId } = yield* api.Whoami()
        const slot = yield* (yield* Reader).GetSlot({ userId, slotId: version.slotId })
        const again = yield* api.SplitSwipe({
          versionId: version.id,
          expectedRowVersion: slot.entry.rowVersion,
          action: "rewrite_keep_upstream"
        })
        yield* eventually(() => finished(events, again.version.id) !== undefined)
        assert.strictEqual(finished(events, again.version.id)!.status, "complete")
        assert.include(told(), REPEATED_ACTION)
        assert.deepStrictEqual(sent, ["lost", "known", "known", "known"])
      }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
    },
    60_000
  )

  for (const modes of [
    { a: "off", reply: "mixed" },
    { a: "off", reply: "only" },
    { a: "mixed", reply: "off" },
    { a: "only", reply: "off" }
  ] as const)
    it.live(
      `isn't repeated by a Reply in ${modes.reply} after a stage in ${modes.a}, nor by a rewrite that is resumed`,
      () =>
        Effect.gen(function* () {
          const settings = config()
          yield* Effect.gen(function* () {
            const { sent, told, marks, rewrite } = yield* twoStages(settings.dataDir, modes)
            const [again, fresh] = told()
            assert.include(again!, REPEATED_ACTION)
            assert.include(fresh!, "got fresh")
            assert.deepStrictEqual(sent, ["lost", "fresh"])
            // A direct action's mark is a digest, also where the stage itself had no scripts.
            if (modes.a === "off") assert.match((yield* marks)[0]!.digest, /^[\w+/=-]{20,}$/)
            yield* rewrite("off", true)
            assert.include(told()[0]!, REPEATED_ACTION)
            assert.deepStrictEqual(sent, ["lost", "fresh", "fresh"])
          }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
        }),
      60_000
    )

  it.live(
    "stays each call's own business while no stage has scripts, and counts once a rewrite has them",
    () =>
      Effect.gen(function* () {
        const settings = config()
        yield* Effect.gen(function* () {
          const { sent, told, marks, rewrite } = yield* twoStages(settings.dataDir, { a: null, reply: null })
          assert.notInclude(told()[0]!, REPEATED_ACTION)
          assert.deepStrictEqual(sent, ["lost", "lost", "fresh"])
          assert.deepStrictEqual(
            (yield* marks).map((mark) => mark.digest),
            [openAction("mcp_slow_send"), openAction("mcp_slow_send")]
          )
          yield* rewrite("mixed", false)
          assert.include(told()[0]!, REPEATED_ACTION)
          assert.include(told()[1]!, "got fresh")
          assert.deepStrictEqual(sent, ["lost", "lost", "fresh", "fresh"])
        }).pipe(Effect.scoped, Effect.provide(serverLayer(settings)))
      }),
    60_000
  )
})
