// The check of a stored function's body as the server wires it (functions/functionBodyCheck.ts): from
// a client's request and from an agent's tool, with the real runtime and with scripts turned off.
// Synthetic chats, a scripted model.
import { assert, describe, it } from "@effect/vitest"
import type { FunctionDefinition, FunctionRefused } from "@dreamspan/shared/functions.ts"
import { Effect } from "effect"
import type { ServerResponse } from "node:http"
import type { RolloutTool, ToolContext, ToolOutput } from "../src/agent/tools.ts"
import { functionTools } from "../src/agent/tools/functions.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { client, outcome, serverLayer, testConfig } from "./support/config.ts"
import { generateReply } from "./support/generation.ts"
import { completionChunks, type Recorded, sse, startMockProvider } from "./support/mockProvider.ts"

const define = (name: string, body: string, fields: Partial<FunctionDefinition> = {}): FunctionDefinition => ({
  name,
  description: "For the tests",
  parameters: { type: "object", properties: { target: { type: "integer" } } },
  body,
  ...fields
})
const BAD_BODY = "const a = 1\nreturn a +* 2"

const refusal = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) => {
    const { _tag, reason, message } = error as unknown as FunctionRefused
    return { _tag, reason, message }
  })

const toolCall = (name: string, args: unknown, id: string) => [
  {
    id: "cmpl-t",
    object: "chat.completion.chunk",
    model: "served-model",
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }]
        },
        finish_reason: null
      }
    ]
  },
  {
    id: "cmpl-t",
    object: "chat.completion.chunk",
    model: "served-model",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
  }
]

/** A reply whose agent saves each definition with the real `save_function`, and what each save answered. */
const savedByAgent = (definitions: ReadonlyArray<FunctionDefinition>) =>
  Effect.gen(function* () {
    const save = functionTools({ read: true, write: true, workshop: false }).find(({ id }) => id === "save_function")!
    const answers: Array<ToolOutput> = []
    const registry = yield* ExecutionRegistry
    yield* registry.rolloutTools.register({
      ...save,
      execute: (ctx: ToolContext, args: never) =>
        Effect.tap(save.execute(ctx, args), (output) => Effect.sync(() => answers.push(output)))
    } as RolloutTool<never>)
    const respond = (request: Recorded, res: ServerResponse) => {
      const messages = (request.body?.messages ?? []) as Array<{ role: string }>
      const answered = messages.filter(({ role }) => role === "tool").length
      const next = definitions[answered]
      if (!request.body?.tools || answered > definitions.length) return sse(res, completionChunks(["Done."], {}))
      if (!next) return sse(res, toolCall("send_message", { message: "Done." }, "call_done"))
      sse(res, toolCall("save_function", { ...next, expectedRevision: null }, `call_${next.name}`))
    }
    const mock = yield* Effect.acquireRelease(
      Effect.promise(() => startMockProvider(respond)),
      (m) => Effect.promise(() => m.close())
    )
    const api = yield* client()
    const { version } = yield* generateReply(api, {
      connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
      model: {},
      state: [
        { key: "agent.enabled", value: { on: true } },
        { key: "agent.tools", value: { tools: ["save_function"] } }
      ]
    })
    assert.strictEqual(version.status, "complete", version.error?.message)
    return answers.map((output) => ({
      refused: output.isError === true,
      reason: (output as { data?: { reason?: string } }).data?.reason,
      text: output.text
    }))
  })

describe("where scripts can run", () => {
  const served = () => serverLayer(testConfig({ javaScriptTools: true }))

  it.live("a client's change is stored once its body compiles, and refused with its place otherwise", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const create = (definition: FunctionDefinition) =>
        api.ChangeLibraryFunction({ change: { _tag: "Create", definition } })
      const made = (yield* create(define("double", "return args.target * 2")))!
      const names = Effect.map(api.ListLibraryFunctions({ status: "active" }), ({ items }) => items.map((i) => i.name))
      assert.deepStrictEqual(yield* names, ["double"])

      const bad = yield* refusal(create(define("broken", BAD_BODY)))
      assert.deepInclude(bad, { _tag: "FunctionRefused", reason: "invalid" })
      assert.match(bad.message, /SyntaxError/)
      assert.match(bad.message, /\b2\b/, "the line")
      const loose = define("loose", "return 1", { parameters: { type: "object", $ref: "#/default" } })
      assert.deepInclude(yield* refusal(create(loose)), { _tag: "FunctionRefused", reason: "invalid" })
      const revise = api.ChangeLibraryFunction({
        change: {
          _tag: "Revise",
          functionId: made.functionId,
          definition: define("double", BAD_BODY),
          expectedRevision: made.revisionId
        }
      })
      assert.strictEqual(yield* outcome(revise), "FunctionRefused:invalid")

      assert.deepStrictEqual(yield* names, ["double"])
      const { source } = yield* api.GetLibraryFunction({ functionId: made.functionId })
      assert.strictEqual(source.definition.body, "return args.target * 2")
    }).pipe(Effect.scoped, Effect.provide(served()))
  )

  it.live("an agent's own save is checked the same way", () =>
    Effect.gen(function* () {
      const [good, bad] = yield* savedByAgent([define("double", "return args.target * 2"), define("broken", BAD_BODY)])
      assert.isFalse(good!.refused, good!.text)
      assert.deepInclude(bad!, { refused: true, reason: "invalid" })
      assert.match(bad!.text, /SyntaxError/)
    }).pipe(Effect.scoped, Effect.provide(served()))
  )
})

describe("where scripts are turned off", () => {
  const nothingSaved = (config: Parameters<typeof testConfig>[0], message: RegExp) =>
    Effect.gen(function* () {
      const api = yield* client()
      const create = api.ChangeLibraryFunction({
        change: { _tag: "Create", definition: define("double", "return args.target * 2") }
      })
      const refused = yield* refusal(create)
      assert.deepInclude(refused, { _tag: "FunctionRefused", reason: "unavailable" })
      assert.match(refused.message, message)
      const [saved] = yield* savedByAgent([define("double", "return args.target * 2")])
      assert.deepInclude(saved!, { refused: true, reason: "unavailable" })
      assert.strictEqual((yield* api.ListLibraryFunctions({ status: "active" })).total, 0)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig(config))))

  it.live("no new body is saved, by a client or an agent", () => nothingSaved({}, /unavailable on this server/))

  it.live("the operator's switch holds over the settings being there", () =>
    nothingSaved({ javaScriptTools: true, javaScriptDisabled: true }, /unavailable on this server/)
  )

  it.live("nor where the runtime can't run, which is told as the reason", () =>
    nothingSaved(
      { javaScriptTools: true, javaScript: { memoryMb: 256, totalMemoryMb: 300, activeSeconds: 15 } },
      /couldn't be checked: .*memory limit has no room/
    )
  )
})
