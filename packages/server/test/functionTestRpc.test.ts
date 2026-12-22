// The RPC that tests stored functions against fixtures (api/functionTest.ts), over a real
// connection with the real runtime and storage: whose functions it reaches, under which names, and
// that it leaves everything as it was. Synthetic chats and functions, no model.
import { assert, describe, it } from "@effect/vitest"
import type { ChatId, ForkId } from "@dreamspan/shared/chat.ts"
import type { FunctionDefinition, FunctionId, FunctionRevisionId } from "@dreamspan/shared/functions.ts"
import type { FunctionTestRequest, TestTool } from "@dreamspan/shared/functionTestApi.ts"
import { type NoteAgentId, WRITER_AGENT } from "@dreamspan/shared/noteAudience.ts"
import { Effect, Fiber } from "effect"
import { client, outcome, serverLayer, testConfig } from "./support/config.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"

const define = (name: string, body: string, fields: Partial<FunctionDefinition> = {}): FunctionDefinition => ({
  name,
  description: "For the tests",
  parameters: { type: "object" },
  body,
  ...fields
})
const tool = (name: string, text: string): TestTool => ({
  tool: name,
  results: [{ _tag: "Returns", text }],
  repeatLast: false
})
type Api = Effect.Success<ReturnType<typeof client>>

/** What the tests ask of one user's connection. */
const as = (api: Api) => {
  const test = (request: Partial<FunctionTestRequest> & Pick<FunctionTestRequest, "definition" | "target">) =>
    api.RunFunctionTest({ revisionId: null, agent: null, input: {}, tools: [], ...request })
  return {
    api,
    test,
    /** The value it returned, or how it ended. */
    value: (request: Parameters<typeof test>[0]) =>
      Effect.map(test(request), ({ outcome: ended }) =>
        ended._tag === "Returned" ? (JSON.parse(ended.value?.text ?? "null") as unknown) : ended
      ),
    library: (definition: FunctionDefinition) =>
      Effect.map(api.ChangeLibraryFunction({ change: { _tag: "Create", definition } }), (made) => made!),
    chat: Effect.gen(function* () {
      const chat = yield* api.CreateChat({ title: "Functions" })
      const at = { chatId: chat.id as ChatId, forkId: chat.currentForkId as ForkId }
      return {
        at,
        target: { kind: "branch" as const, ...at },
        save: (definition: FunctionDefinition, expectedRevision: FunctionRevisionId | null = null) =>
          Effect.map(
            api.ChangeBranchFunction({ ...at, change: { _tag: "Save", definition, expectedRevision } }),
            (changed) => changed.revisionId!
          ),
        attach: (
          alias: string,
          made: { readonly functionId: FunctionId; readonly revisionId: FunctionRevisionId },
          agent: NoteAgentId | null = null
        ) =>
          api.ChangeBranchFunction({
            ...at,
            change: {
              _tag: "Attach",
              alias,
              functionId: made.functionId,
              revisionId: made.revisionId,
              agent,
              expectedRevision: null
            }
          })
      }
    })
  }
}
const drafts = { kind: "library" as const, functionId: null }

const configured = () => testConfig({ javaScriptTools: true, authMode: "proxy" })
const alice = { "remote-user": "alice" }
const bob = { "remote-user": "bob" }

describe("where scripts can run", () => {
  it.live("runs unsaved text in a branch, with its own functions and those attached for the agent", () =>
    Effect.gen(function* () {
      const me = as(yield* client(alice))
      const chat = yield* me.chat
      const { target } = chat
      const saved = yield* chat.save(define("main", "return 'saved'"))
      yield* chat.save(define("helper", "return 'local ' + (await tools.look()).text"))
      const shared = yield* me.library(define("original", "return 'for everyone'"))
      const own = yield* me.library(define("mine", "return 'for the writer'"))
      yield* chat.attach("shared", shared)
      yield* chat.attach("own", own, WRITER_AGENT as NoteAgentId)
      // The attachment stays at its revision.
      yield* me.api.ChangeLibraryFunction({
        change: {
          _tag: "Revise",
          functionId: shared.functionId,
          definition: define("original", "return 'newer'"),
          expectedRevision: shared.revisionId
        }
      })

      const all = define("main", "return [await fn.helper(), await fn.shared(), await fn.own()]")
      const asked = { definition: all, revisionId: saved, target, tools: [tool("look", "note")] }
      const writer = yield* me.test({ ...asked, agent: WRITER_AGENT as NoteAgentId })
      assert.deepInclude(writer.outcome, { _tag: "Returned" })
      assert.deepStrictEqual(JSON.parse((writer.outcome as { value: { text: string } }).value.text), [
        "local note",
        "for everyone",
        "for the writer"
      ])
      assert.deepStrictEqual(
        writer.calls.map((call) => [call.name, call._tag === "Function" ? call.revisionId !== null : call.parent]),
        [
          ["helper", true],
          ["look", 0],
          ["shared", true],
          ["own", true]
        ]
      )
      assert.include(
        writer.calls.map((call) => (call._tag === "Function" ? call.revisionId : null)),
        shared.revisionId
      )
      // For every agent, the writer's own attachment isn't there.
      assert.deepInclude(yield* me.value(asked), { _tag: "Failed", kind: "error" })
      const source = yield* me.api.GetBranchFunction({ ...chat.at, name: "main" })
      assert.strictEqual(source.definition.body, "return 'saved'")
      // A chat has no way to a library function that isn't attached, nor by its own name there.
      assert.deepStrictEqual(
        yield* me.value({ definition: define("probe", "return [typeof fn.original, typeof fn.mine]"), target }),
        ["undefined", "undefined"]
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(configured())))
  )

  it.live("puts an attachment in its alias's place, and a library function under its own name", () =>
    Effect.gen(function* () {
      const me = as(yield* client(alice))
      const chat = yield* me.chat
      const made = yield* me.library(define("original", "return await fn.back()"))
      yield* chat.attach("verify", made)
      yield* chat.save(define("back", "return await fn.verify()"))
      yield* chat.save(define("original", "return 'the chat has one of this name'"))
      const attached = yield* me.test({
        definition: define("original", "return await fn.back()"),
        revisionId: made.revisionId,
        target: chat.target,
        attachment: { alias: "verify", functionId: made.functionId }
      })
      assert.deepInclude(attached.outcome, { _tag: "Failed", kind: "error" })
      assert.include((attached.outcome as { message: string }).message, "fn.verify → fn.back → fn.verify")

      // In the library `fn` has the active functions at their newest revisions.
      const helper = yield* me.library(define("helper", "return 1"))
      yield* me.api.ChangeLibraryFunction({
        change: {
          _tag: "Revise",
          functionId: helper.functionId,
          definition: define("helper", "return 2"),
          expectedRevision: helper.revisionId
        }
      })
      const old = yield* me.library(define("old", "return 1"))
      yield* me.api.ChangeLibraryFunction({
        change: {
          _tag: "SetArchived",
          functionId: old.functionId,
          archived: true,
          expectedRevision: old.revisionId
        }
      })
      const target = { kind: "library" as const, functionId: made.functionId }
      const definition = define("renamed", "return [await fn.helper(), typeof fn.old, typeof fn.back]")
      assert.deepStrictEqual(yield* me.value({ definition, revisionId: made.revisionId, target }), [
        2,
        "undefined",
        "undefined"
      ])
      assert.deepStrictEqual(yield* me.value({ definition, target: drafts }), [2, "undefined", "undefined"])
      // Renamed, it's still the function that its old name calls.
      const cycle = yield* me.value({
        definition: define("renamed", "return await fn.original()"),
        revisionId: made.revisionId,
        target
      })
      assert.include((cycle as { message: string }).message, "can't call themselves")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(configured())))
  )

  it.live("finds nothing of another user's, and no revision where it isn't", () =>
    Effect.gen(function* () {
      const me = as(yield* client(alice))
      const other = as(yield* client(bob))
      const chat = yield* me.chat
      const definition = define("main", "return 1")
      const local = yield* chat.save(definition)
      const made = yield* me.library(define("mine", "return 'private'"))
      const { target } = chat
      const library = { kind: "library" as const, functionId: made.functionId }
      const attachment = { alias: "main", functionId: made.functionId }
      const refused = [
        other.test({ definition, target }),
        other.test({ definition, revisionId: local, target }),
        other.test({ definition, target: library }),
        other.test({ definition, revisionId: made.revisionId, target: drafts }),
        other.test({ definition, target: { ...(yield* other.chat).target }, attachment }),
        me.test({ definition, revisionId: made.revisionId, target }),
        me.test({ definition, revisionId: local, target: library }),
        me.test({ definition, revisionId: local, target: drafts }),
        me.test({ definition, revisionId: local, target, attachment }),
        me.test({ definition, target: { ...target, forkId: "no-such-fork" as ForkId } })
      ]
      for (const [index, one] of refused.entries()) assert.strictEqual(yield* outcome(one), "NotFound", `${index}`)
      assert.deepStrictEqual(
        yield* other.value({ definition: define("probe", "return typeof fn.mine"), target: drafts }),
        "undefined"
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(configured())))
  )

  const served = configured()
  it.live("never runs a real tool and writes nothing", () =>
    Effect.gen(function* () {
      const me = as(yield* client(alice))
      const chat = yield* me.chat
      yield* chat.save(define("helper", "return (await tools.save_function(args)).text"))
      const counts = Effect.map(
        fixtureSql(
          served.dataDir,
          ["state_events", "js_functions", "js_function_revisions", "versions", "rollouts", "drafts"].map((table) => ({
            sql: `SELECT count(*) AS n FROM ${table}`
          })),
          { readOnly: true }
        ),
        (rows) => rows.map(([row]) => row!["n"])
      )
      const before = yield* counts
      const wanted = { name: "planted", description: "", parameters: { type: "object" }, body: "return 1" }
      const definition = define(
        "main",
        `const saved = await fn.helper({ ...args, expectedRevision: null })
        return [saved, (await tools.remove_function({ name: "helper", expectedRevision: null })).text]`
      )
      const tools = [tool("save_function", "as given"), tool("remove_function", "as given")]
      const asked = { definition, target: chat.target, input: wanted }
      assert.deepStrictEqual(yield* me.value({ ...asked, tools }), ["as given", "as given"])
      // A real tool's name without a result is a missing result, caught or not.
      const missing = yield* me.test({
        ...asked,
        definition: define("main", "try { return await fn.helper(args) } catch { return 'hidden' }")
      })
      assert.deepStrictEqual(missing.outcome, { _tag: "MissingResult", tool: "save_function", call: 1 })
      assert.deepStrictEqual(yield* counts, before)
      const { items } = yield* me.api.ListBranchFunctions({ ...chat.at, status: "any" })
      assert.deepStrictEqual(
        items.map((one) => one.name),
        ["helper"]
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(served)))
  )

  // Room for one script: a second test can only run once the first one's process is gone.
  const narrow = testConfig({
    javaScriptTools: true,
    javaScript: { memoryMb: 64, totalMemoryMb: 300, activeSeconds: 60 }
  })
  it.live("ends with its request", () =>
    Effect.gen(function* () {
      const me = as(yield* client())
      const running = yield* Effect.forkChild(me.test({ definition: define("main", "for (;;);"), target: drafts }))
      yield* Effect.sleep(3000)
      assert.isUndefined(running.pollUnsafe())
      yield* Fiber.interrupt(running)
      assert.strictEqual(yield* me.value({ definition: define("main", "return 1"), target: drafts }), 1)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(narrow)))
  )
})

describe("where scripts are turned off", () => {
  it.live("says so, and tests nothing", () =>
    Effect.gen(function* () {
      const me = as(yield* client())
      const refused = yield* Effect.flip(me.test({ definition: define("main", "return 1"), target: drafts }))
      assert.deepInclude(refused, { _tag: "FunctionTestRefused", reason: "unavailable" })
      assert.include((refused as { message: string }).message, "turned off")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )
})
