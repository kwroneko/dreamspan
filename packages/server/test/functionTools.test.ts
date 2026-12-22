// The tools scripts author stored functions with (spec/JAVASCRIPT.md §9; agent/tools/functions.ts):
// who gets which, the documented save, revision conflicts, and the Workshop library under its
// permission. Synthetic chats, no model and no JavaScript runtime.
import { assert, describe, it as test, layer } from "@effect/vitest"
import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai"
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import { type ChatId, type ForkId, NewVersion, type SlotId, type VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import {
  type FrozenFunction,
  type FunctionId,
  FunctionRefused,
  type FunctionRevisionId,
  type LibraryFunction
} from "@dreamspan/shared/functions.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { ApprovalAnswer } from "@dreamspan/shared/workshopApi.ts"
import { Effect, Fiber, Layer } from "effect"
import { makePermit, offeredByGrants } from "../src/agent/approvals.ts"
import { makeLibrarySight } from "../src/agent/librarySight.ts"
import type { RolloutTool, ToolContext, ToolOutput } from "../src/agent/tools.ts"
import {
  functionChangeOf,
  functionErrorCode,
  functionTableAfter,
  functionTableFrom,
  type FunctionToolAccess,
  functionTools,
  recoverFunctionChange
} from "../src/agent/tools/functions.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { ExecutionRegistry } from "../src/execution.ts"
import { agentFunctions, FunctionBodyCheck } from "../src/functions/FunctionStore.ts"
import { functionSignature, MAX_SIGNATURE_CHARS } from "../src/functions/signature.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { eventually } from "./support/generation.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"

const config = testConfig()
const STORY: FunctionToolAccess = { read: true, write: true, workshop: false }
const WORKSHOP: FunctionToolAccess = { read: true, write: true, workshop: true }

/** The save of spec/JAVASCRIPT.md §9, word for word. */
const CHECK = {
  name: "check",
  description: "Roll d20 against a target and report the margin.",
  expectedRevision: null,
  parameters: {
    type: "object",
    properties: { target: { type: "integer" } },
    required: ["target"],
    additionalProperties: false
  },
  body: 'const roll = await tools.roll_dice({expression:"1d20"})\nreturn {margin:roll.data.total-args.target}'
}

const OBJECT = { type: "object" } as const
type Args = Readonly<Record<string, unknown>>
interface Row {
  readonly id: FunctionId
  readonly name: string
  readonly revision: FunctionRevisionId
  readonly source: string
  readonly libraryId?: string
  readonly group?: string
  readonly tools: ReadonlyArray<string>
}
/** Every field these tools' `data` can have; each test reads those its call returns. */
interface Data extends Row {
  readonly action: string
  readonly reason: string
  readonly currentRevision: string
  readonly signature: string
  readonly callable: boolean
  readonly current: boolean
  readonly previousRevision: string | null
  readonly parentRevision: string | null
  readonly archived: boolean
  readonly deleted: boolean
  readonly body: string
  readonly parameters: unknown
  readonly functions: ReadonlyArray<Row>
  readonly revisions: ReadonlyArray<Row>
  readonly total: number
  readonly nextOffset: number | null
  readonly groups: ReadonlyArray<unknown>
  readonly moreGroups: number
}
const dataOf = (output: ToolOutput) => (output as { data?: Data }).data!
const ok = (output: ToolOutput) => {
  assert.isUndefined(output.isError, output.text)
  return dataOf(output)
}

const toolNamed = (access: FunctionToolAccess, id: string) => {
  const tool = functionTools(access).find((one) => one.id === id)
  assert.isDefined(tool, id)
  return tool!
}
/** A tool's context, and in a workshop what its library tools may look at, for one call. */
interface TestContext extends ToolContext {
  readonly sightFor?: ReturnType<typeof makeLibrarySight>
  /** The questions the calls asked about looking, in order. */
  readonly questions: Array<ApprovalPrompt>
}
const forCall = (ctx: TestContext, toolCallId: string): ToolContext => {
  const base = { ...ctx, toolCallId }
  return ctx.sightFor ? { ...base, sight: ctx.sightFor(base, (shown) => shown && ctx.questions.push(shown)) } : base
}
/** As the executor calls one: the arguments checked against the tool's own schema first. */
const call = (ctx: TestContext, access: FunctionToolAccess, id: string, args: Args, callId = uuidv7()) => {
  const tool = toolNamed(access, id)
  const checked = validateToolArguments(
    { name: id, description: tool.description, parameters: tool.parameters },
    { type: "toolCall", id: callId, name: id, arguments: args as ToolCall["arguments"] }
  )
  return tool.execute(forCall(ctx, callId), checked as never)
}

const setup = Effect.gen(function* () {
  const api = yield* client()
  const writer = yield* Writer
  const reader = yield* Reader
  const registries = yield* ExecutionRegistry
  const userId = (yield* api.Whoami()).id as UserId
  // As the JavaScript catalog will offer them: a workshop's permissions are those its tools name.
  const workshop = registries.orchestrationModes.get("workshop")!
  const tools = functionTools(WORKSHOP)
  yield* Effect.forEach(tools, (tool) => registries.rolloutTools.register(tool as RolloutTool<never>))
  yield* registries.orchestrationModes.register({
    ...workshop,
    plan: (input) => ({ ...workshop.plan(input), tools: tools.map((tool) => tool.id) })
  })
  const message = (kind: "human" | "model") =>
    new NewVersion({
      speakerEntityId: null,
      writer: kind,
      content: "text",
      status: "complete",
      macroMode: "verbatim",
      origin: kind === "model" ? "generated" : "user_written"
    })

  /** A chat with a reply being written, and the context its agent's tools get. */
  const chatOf = (kind: "rp" | "workshop") =>
    Effect.gen(function* () {
      const chat =
        kind === "workshop"
          ? yield* api.CreateWorkshop({})
          : yield* writer.CreateChat({
              userId,
              kind,
              status: "active",
              title: "Function tools",
              participants: [],
              greeting: null
            })
      const chatId = chat.id as ChatId
      const forkId = chat.currentForkId as ForkId
      const append = (parentSlotId: SlotId | null, by: "human" | "model") =>
        writer.AppendMessage({
          userId,
          chatId,
          forkId,
          parentSlotId,
          branch: false,
          version: message(by),
          commitDraft: null
        })
      const user = yield* append((chat.activeLeafSlotId ?? null) as SlotId | null, "human")
      const reply = yield* append(user.slotId, "model")
      const runOn = (slotId: SlotId, versionId: VersionId, options: { role?: string; parent?: string } = {}) =>
        Effect.gen(function* () {
          const rolloutId = uuidv7()
          yield* fixtureSql(config.dataDir, [
            {
              sql: `INSERT INTO rollouts(id,chat_id,fork_id,kind,status,role,request_class,spawned_by_rollout_id,
                  spawned_by_call_id,agent_handle,created_at,updated_at)
                VALUES (?,?,?,?,'running',?,'interactive',?,?,?,1,1)`,
              params: [
                rolloutId,
                chatId,
                forkId,
                kind === "workshop" ? "workshop" : "generation",
                options.role ?? "assistant",
                ...(options.parent === undefined ? [null, null, null] : [options.parent, rolloutId, "helper"])
              ]
            },
            ...(options.parent === undefined
              ? [{ sql: "UPDATE version_records SET rollout_id = ? WHERE id = ?", params: [rolloutId, versionId] }]
              : [])
          ])
          return {
            userId,
            chatId,
            forkId,
            slotId,
            versionId,
            rolloutId,
            toolCallId: "unused",
            leafSlotId: user.slotId,
            viewers: null,
            reader,
            writer,
            cache: new Map(),
            questions: [],
            ...(kind === "workshop"
              ? { sightFor: makeLibrarySight({ registries, reader, writer, userId, chatId, rolloutId }) }
              : {})
          } satisfies TestContext
        })
      const ctx = yield* runOn(reply.slotId, reply.version.id)
      const swipe = Effect.gen(function* () {
        const version = yield* writer.AddVersion({
          userId,
          slotId: reply.slotId,
          forkId,
          version: message("model"),
          select: true,
          commitDraft: null
        })
        return yield* runOn(reply.slotId, version.id)
      })
      const permit = makePermit({ registries, reader, writer, userId, chatId, rolloutId: ctx.rolloutId })
      const grant = (mode: "off" | "ask" | "allow", capability = "library.write") =>
        api.SetWorkshopGrant({ chatId, capability, mode })
      const attach = (
        one: Pick<LibraryFunction, "functionId" | "revisionId">,
        alias: string,
        over: string | null = null
      ) =>
        api.ChangeBranchFunction({
          chatId,
          forkId,
          change: {
            _tag: "Attach",
            alias,
            functionId: one.functionId,
            revisionId: one.revisionId,
            agent: null,
            expectedRevision: over as FunctionRevisionId | null
          }
        })
      /** The run ends as it would, with its calls and their results in its transcript, and the next reply starts. */
      const nextReply = (calls: ReadonlyArray<readonly [id: string, text: string]>) =>
        Effect.gen(function* () {
          const transcript = calls.flatMap(([id, text], at) => [
            {
              role: "assistant",
              content: [{ type: "toolCall", id, name: "save_library_function", arguments: {} }],
              timestamp: at
            },
            { role: "toolResult", toolCallId: id, toolName: "save_library_function", content: [{ type: "text", text }] }
          ])
          yield* fixtureSql(config.dataDir, [
            {
              sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES (?,'{}',?)",
              params: [ctx.rolloutId, JSON.stringify(transcript)]
            },
            { sql: "UPDATE rollouts SET status = 'completed' WHERE id = ?", params: [ctx.rolloutId] }
          ])
          const asked = yield* append(reply.slotId, "human")
          const answered = yield* append(asked.slotId, "model")
          return { ...(yield* runOn(answered.slotId, answered.version.id)), leafSlotId: asked.slotId }
        })
      return { chatId, forkId, ctx, runOn, reply, swipe, permit, grant, attach, nextReply }
    })
  /** The user's own library functions, made in the app: no workshop has seen them. */
  const library = (change: Parameters<typeof writer.ChangeLibraryFunction>[0]["change"]) =>
    Effect.map(writer.ChangeLibraryFunction({ userId, change }), (one) => one!)
  const users = (name: string, body = "return 'secret'") =>
    library({ _tag: "Create", definition: { name, description: `${name} of the user's`, parameters: OBJECT, body } })
  /** Runs a call that asks to look, answering its question. */
  const answered = (ctx: TestContext, answer: ApprovalAnswer, id: string, args: Args) =>
    Effect.gen(function* () {
      const before = ctx.questions.length
      const pending = yield* call(ctx, WORKSHOP, id, args).pipe(Effect.forkScoped)
      yield* eventually(() => ctx.questions.length > before || pending.pollUnsafe() !== undefined)
      assert.lengthOf(ctx.questions, before + 1, "it asks once")
      const prompt = ctx.questions[before]!
      assert.strictEqual(prompt.capability, "library.functions")
      const { rolloutId, toolCallId, digest } = prompt
      yield* api.AnswerToolApproval({ rolloutId, toolCallId, digest, answer })
      return { prompt, output: yield* Fiber.join(pending) }
    })
  return { api, reader, writer, registries, userId, chatOf, library, users, answered }
})

describe("which function tools an actor gets", () => {
  const ids = (access: FunctionToolAccess) => functionTools(access).map((tool) => tool.id)
  test("reading, writing and the library are separate", () => {
    const local = ["list_functions", "read_function"]
    const library = ["list_library_functions", "read_library_function"]
    assert.deepStrictEqual(ids({ read: false, write: true, workshop: true }), [])
    assert.deepStrictEqual(ids({ read: true, write: false, workshop: false }), local)
    assert.deepStrictEqual(ids(STORY), [...local, "save_function", "remove_function"])
    assert.deepStrictEqual(ids({ read: true, write: false, workshop: true }), [...local, ...library])
    assert.lengthOf(ids(WORKSHOP), 8)
    // What a read-only actor holds is read-only by its effect class too.
    for (const tool of functionTools({ read: true, write: false, workshop: true }))
      assert.strictEqual(tool.effect, "read", tool.id)
    // A story's write asks nothing. Looking at the library and changing it are separate permissions.
    for (const tool of functionTools(WORKSHOP)) {
      const inLibrary = tool.id.includes("library")
      assert.deepStrictEqual(tool.gatedBy, inLibrary ? ["library.functions"] : undefined, tool.id)
      assert.strictEqual(tool.capability, inLibrary && tool.effect !== "read" ? "library.write" : undefined, tool.id)
    }
  })

  test("a signature is one bounded line", () => {
    assert.strictEqual(functionSignature("fn.check", CHECK), "fn.check({target:integer})")
    assert.strictEqual(
      functionSignature("fn.path", {
        parameters: {
          type: "object",
          properties: {
            from: { type: "array", items: { type: ["integer", "null"] } },
            mode: { enum: ["walk", "fly"] },
            "a b": {}
          },
          required: ["from"]
        },
        result: { type: "object", properties: { cells: { type: "array" } }, required: ["cells"] }
      }),
      'fn.path({from:(integer|null)[], mode?:"walk"|"fly", "a b"?:any}) → {cells:any[]}'
    )
    const properties = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`field_${i}`, { type: "string" }]))
    assert.isAtMost(
      functionSignature("fn.big", { parameters: { type: "object", properties } }).length,
      MAX_SIGNATURE_CHARS
    )
  })
})

const storageOnly = serverLayer(config).pipe(Layer.provideMerge(Layer.succeed(FunctionBodyCheck)(() => Effect.void)))
layer(storageOnly, { excludeTestServices: true, timeout: "120 seconds" })("function tools", (it) => {
  it.effect("the documented save works as written, and the run's next invocation can call it", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx, swipe } = yield* t.chatOf("rp")
      const before = yield* agentFunctions(ctx).table()
      assert.isEmpty(before)
      const output = yield* call(ctx, STORY, "save_function", CHECK, "c1")
      const saved = ok(output)
      assert.deepInclude(saved, {
        action: "created",
        name: "check",
        previousRevision: null,
        callable: true,
        signature: "fn.check({target:integer})"
      })
      assert.notInclude(output.text, "roll_dice")
      const table = functionTableAfter(before, output)
      assert.deepStrictEqual(table, yield* agentFunctions(ctx).table())
      const [loaded] = yield* agentFunctions(ctx).load(table)
      assert.strictEqual(loaded!.body, CHECK.body)

      // The same call again changes nothing and says the same, but hands over no change to apply twice.
      const again = yield* call(ctx, STORY, "save_function", CHECK, "c1")
      assert.isTrue(again.replayed)
      assert.deepStrictEqual([again.text, dataOf(again)], [output.text, saved])
      assert.isUndefined(functionChangeOf(again))

      const read = ok(yield* call(ctx, { ...STORY, write: false }, "read_function", { name: "check" }))
      assert.deepInclude(read, { name: "check", body: CHECK.body, revision: saved.revision, current: true })
      assert.deepStrictEqual(read.parameters, CHECK.parameters)
      const listed = yield* call(ctx, STORY, "list_functions", { query: "margin" })
      assert.deepInclude(ok(listed).functions[0]!, { name: "check", source: "local", tools: ["roll_dice"] })
      assert.notInclude(listed.text + JSON.stringify(dataOf(listed)), "args.target")

      // Another swipe of the reply starts without it.
      const other = yield* swipe
      assert.isEmpty(ok(yield* call(other, STORY, "list_functions", {})).functions)
    })
  )

  it.effect("a conflict names the revision to go on from and leaves the table alone", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx } = yield* t.chatOf("rp")
      const first = yield* call(ctx, STORY, "save_function", CHECK)
      const r1 = ok(first).revision
      const table = functionTableAfter([], first)
      const failed = (id: string, args: Args) =>
        Effect.map(call(ctx, STORY, id, args), (output) => {
          assert.isTrue(output.isError, output.text)
          assert.strictEqual(functionTableAfter(table, output), table)
          return [dataOf(output).reason, dataOf(output).currentRevision, output.text] as const
        })
      const exists = yield* failed("save_function", { ...CHECK, body: "return 2" })
      assert.deepStrictEqual(exists.slice(0, 2), ["exists", r1])
      assert.include(exists[2], r1)

      const second = yield* call(ctx, STORY, "save_function", {
        ...CHECK,
        expectedRevision: r1,
        parameters: { type: "object", properties: { dc: { type: "integer" } } },
        body: "return args.dc"
      })
      const r2 = ok(second).revision
      assert.deepInclude(ok(second), {
        action: "updated",
        previousRevision: r1,
        signature: "fn.check({dc?:integer})"
      })
      // The running invocation's table is its own; the next one has the new revision.
      assert.deepStrictEqual([table[0]!.revisionId, functionTableAfter(table, second)[0]!.revisionId], [r1, r2])
      assert.deepStrictEqual((yield* failed("save_function", { ...CHECK, expectedRevision: r1 })).slice(0, 2), [
        "stale",
        r2
      ])
      assert.deepStrictEqual((yield* failed("remove_function", { name: "check", expectedRevision: r1 })).slice(0, 2), [
        "stale",
        r2
      ])
      assert.strictEqual((yield* failed("remove_function", { name: "gone", expectedRevision: r1 }))[0], "missing")
      assert.strictEqual((yield* failed("remove_function", { name: "check", expectedRevision: null }))[0], "invalid")

      // What a schema refuses is quoted at most in part.
      const wrong = yield* failed("save_function", { ...CHECK, name: "return", body: "x".repeat(300_000) })
      assert.strictEqual(wrong[0], "invalid")
      assert.isAtMost(wrong[2].length, 1_500)
      assert.throws(() => call(ctx, STORY, "save_function", { ...CHECK, scope: "global" }))
    })
  )

  it.effect("archive, remove and restore keep the name's history", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx } = yield* t.chatOf("rp")
      const saved = yield* call(ctx, STORY, "save_function", CHECK)
      const r1 = ok(saved).revision
      const edited = yield* call(ctx, STORY, "save_function", { ...CHECK, expectedRevision: r1, body: "return 2" })
      const r2 = ok(edited).revision
      let table: ReadonlyArray<FrozenFunction> = functionTableAfter(functionTableAfter([], saved), edited)
      const change = (args: Args) =>
        Effect.map(call(ctx, STORY, "remove_function", { name: "check", ...args }), (output) => {
          table = functionTableAfter(table, output)
          return [ok(output).action, ok(output).revision as string | null, table.map((one) => one.revisionId as string)]
        })
      const names = (status: string) =>
        Effect.map(call(ctx, STORY, "list_functions", { status }), (output) =>
          ok(output).functions.map((one) => one.name)
        )
      assert.deepStrictEqual(yield* change({ expectedRevision: r2, action: "archive" }), ["archived", r2, []])
      assert.deepStrictEqual([yield* names("active"), yield* names("archived")], [[], ["check"]])
      assert.deepStrictEqual(yield* change({ expectedRevision: r2, action: "restore" }), ["unarchived", r2, [r2]])
      assert.deepStrictEqual(yield* change({ expectedRevision: r2 }), ["removed", null, []])
      assert.deepStrictEqual(yield* names("removed"), ["check"])
      const lost = yield* call(ctx, STORY, "remove_function", {
        name: "check",
        action: "restore",
        expectedRevision: null
      })
      assert.isTrue(lost.isError)
      assert.include(lost.text, "Give the revision")
      const history = ok(yield* call(ctx, STORY, "list_functions", { history: "check" }))
      assert.deepStrictEqual(
        history.revisions.map((one) => one.revision),
        [r2, r1]
      )
      assert.deepStrictEqual(yield* change({ expectedRevision: null, action: "restore", revision: r1 }), [
        "restored",
        r1,
        [r1]
      ])
      const earlier = ok(yield* call(ctx, STORY, "read_function", { name: "check", revision: r2 }))
      assert.deepStrictEqual([earlier.body, earlier.current], ["return 2", false])
      assert.deepStrictEqual(table, yield* agentFunctions(ctx).table())
    })
  )

  it.effect("a story's helper reads and can't write, even given the tools; a story has no library", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx, runOn, reply } = yield* t.chatOf("rp")
      const r1 = ok(yield* call(ctx, STORY, "save_function", CHECK)).revision
      const helper = yield* runOn(reply.slotId, reply.version.id, { role: "subagent", parent: ctx.rolloutId })
      assert.strictEqual(ok(yield* call(helper, STORY, "read_function", { name: "check" })).revision, r1)
      for (const [id, args] of [
        ["save_function", { ...CHECK, name: "other" }],
        ["remove_function", { name: "check", expectedRevision: r1 }]
      ] as const) {
        const output = yield* call(helper, STORY, id, args)
        assert.strictEqual(dataOf(output).reason, "read_only", output.text)
        assert.isUndefined(functionChangeOf(output))
      }
      const { expectedRevision, ...definition } = CHECK
      for (const [id, args] of [
        ["list_library_functions", {}],
        ["save_library_function", { ...definition, expectedRevision }]
      ] as const)
        assert.isTrue((yield* call(ctx, WORKSHOP, id, args)).isError, id)
      assert.strictEqual((yield* t.reader.ListLibraryFunctions({ userId: t.userId, status: "active" })).total, 0)
    })
  )

  it.effect("lists are paged and bounded whatever the functions say", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx } = yield* t.chatOf("rp")
      const properties = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`field_${i}`, { type: "string" }]))
      for (let i = 0; i < 45; i++)
        ok(
          yield* call(ctx, STORY, "save_function", {
            ...CHECK,
            name: `f_${String(i).padStart(2, "0")}`,
            description: "Long. ".repeat(150),
            group: `Group ${i}`,
            parameters: { type: "object", properties }
          })
        )
      const seen: Array<string> = []
      let offset: number | null = 0
      let pages = 0
      while (offset !== null) {
        const output: ToolOutput = yield* call(ctx, STORY, "list_functions", { offset, limit: 50 })
        const page = ok(output)
        assert.isAtMost(JSON.stringify(page).length + output.text.length, 16_000)
        assert.strictEqual(page.total, 45)
        assert.strictEqual("groups" in page, offset === 0)
        if (offset === 0) assert.deepStrictEqual([page.groups.length, page.moreGroups], [20, 25])
        seen.push(...page.functions.map((one) => one.name))
        offset = page.nextOffset
        pages++
      }
      assert.isAbove(pages, 1)
      assert.lengthOf(new Set(seen), 45)
      assert.lengthOf(seen, 45)
    })
  )

  it.effect("a Workshop's own functions need no permission; its library follows library.write", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx, permit, grant, chatId } = yield* t.chatOf("workshop")
      yield* grant("allow", "library.functions")
      const permitted = (id: string, args: Args, toolCallId = uuidv7()) =>
        permit({
          tool: toolNamed(WORKSHOP, id),
          context: forCall(ctx, toolCallId),
          args,
          dangling: false,
          onWaiting: () => undefined
        })
      yield* grant("off")
      assert.deepStrictEqual(yield* permitted("save_function", CHECK), { run: true })
      assert.isTrue(ok(yield* call(ctx, WORKSHOP, "save_function", CHECK)).callable)
      const tools = functionTools(WORKSHOP)
      const offered = yield* offeredByGrants(
        { registries: t.registries, reader: t.reader, userId: t.userId, chatId },
        tools
      )
      assert.deepStrictEqual(
        offered.tools.map((tool) => tool.id),
        tools.filter((tool) => tool.capability === undefined).map((tool) => tool.id)
      )
      for (const tool of tools.filter((one) => one.capability !== undefined))
        assert.isFalse((yield* permitted(tool.id, {})).run, tool.id)
      // Turned off after a permit, the write itself still refuses.
      assert.isTrue((yield* call(ctx, WORKSHOP, "save_library_function", { ...CHECK, name: "late" })).isError)

      yield* grant("allow")
      const made = ok(yield* call(ctx, WORKSHOP, "save_library_function", CHECK, "l1"))
      assert.strictEqual(made.signature, "check({target:integer})")
      const again = yield* call(ctx, WORKSHOP, "save_library_function", CHECK, "l1")
      assert.deepStrictEqual([again.replayed, ok(again)], [true, made])
      const edited = yield* call(ctx, WORKSHOP, "save_library_function", {
        ...CHECK,
        id: made.id,
        expectedRevision: made.revision,
        body: "return 2",
        message: "Simpler"
      })
      const r2 = ok(edited).revision
      // A library change never reaches a run's own table.
      assert.isUndefined(functionChangeOf(edited))
      const stale = yield* call(ctx, WORKSHOP, "archive_library_function", {
        id: made.id,
        expectedRevision: made.revision,
        archived: true
      })
      assert.deepStrictEqual([dataOf(stale).reason, dataOf(stale).currentRevision], ["stale", r2])
      ok(yield* call(ctx, WORKSHOP, "archive_library_function", { id: made.id, expectedRevision: r2, archived: true }))
      const archived = ok(yield* call(ctx, WORKSHOP, "list_library_functions", { status: "archived" }))
      assert.deepStrictEqual(
        archived.functions.map((one) => [one.id, one.revision]),
        [[made.id, r2]]
      )
      const read = ok(yield* call(ctx, WORKSHOP, "read_library_function", { id: made.id }))
      assert.deepInclude(read, { body: "return 2", archived: true, parentRevision: made.revision })

      // Changes lists each, and Undo takes all of them back.
      const effects = yield* t.api.ListRolloutEffects({ chatId })
      assert.deepStrictEqual(effects.map((one) => one.title).sort(), [
        "Archived the function check",
        "Created the function check",
        "Edited the function check"
      ])
      const undone = yield* t.writer.UndoRolloutEffects({ userId: t.userId, chatId, rolloutId: ctx.rolloutId })
      assert.deepStrictEqual([undone.undone.length, undone.refused], [3, null])
      assert.isTrue(ok(yield* call(ctx, WORKSHOP, "read_library_function", { id: made.id })).deleted)
    })
  )

  it.effect("Ask first shows the real function and its change, and allows that revision only", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx, permit, grant } = yield* t.chatOf("workshop")
      const asked = (args: Args, toolCallId: string, meanwhile: Effect.Effect<unknown, unknown> = Effect.void) =>
        Effect.gen(function* () {
          const tool = toolNamed(WORKSHOP, "save_library_function")
          const context = forCall(ctx, toolCallId)
          let prompt = null as ApprovalPrompt | null
          const pending = yield* permit({
            tool,
            context,
            args,
            dangling: false,
            onWaiting: (shown) => {
              if (shown) prompt = shown
            }
          }).pipe(Effect.forkScoped)
          yield* eventually(() => prompt !== null || pending.pollUnsafe() !== undefined)
          if (prompt === null) return { prompt, permitted: yield* Fiber.join(pending), output: null }
          yield* meanwhile
          const { rolloutId, digest } = prompt
          yield* t.api.AnswerToolApproval({ rolloutId, toolCallId, digest, answer: "allow" })
          const permitted = yield* Fiber.join(pending)
          assert.isTrue(permitted.run)
          return { prompt, permitted, output: yield* tool.execute({ ...context, ...permitted }, args as never) }
        })
      yield* grant("ask")
      // Without the approval nothing is written.
      assert.isTrue((yield* call(ctx, WORKSHOP, "save_library_function", { ...CHECK, name: "asked" })).isError)
      const created = yield* asked({ ...CHECK, name: "asked" }, "a1")
      assert.strictEqual(created.prompt!.title, "Create the library function “asked”")
      assert.strictEqual(created.prompt!.capability, "library.write")
      assert.strictEqual(created.prompt!.rows.find((row) => row.label === "Source")!.value, CHECK.body)
      const { id, revision } = ok(created.output!)

      const edit = { ...CHECK, name: "renamed", id, expectedRevision: revision, body: "return 'agent'" }
      const userEdit = t.writer.ChangeLibraryFunction({
        userId: t.userId,
        change: {
          _tag: "Revise",
          functionId: id,
          definition: { name: "asked", description: "", parameters: { type: "object" }, body: "return 'user'" },
          expectedRevision: revision
        }
      })
      // The user's own edit while it waits: what they allowed was a change of the earlier revision.
      const raced = yield* asked(edit, "a2", userEdit)
      assert.strictEqual(raced.prompt!.title, "Edit the library function “asked”")
      assert.deepStrictEqual(
        raced.prompt!.changes!.map((one) => [one.field, one.before, one.after]).filter(([field]) => field !== "Uses"),
        [
          ["Name", "asked", "renamed"],
          ["Source", CHECK.body, "return 'agent'"]
        ]
      )
      assert.strictEqual(dataOf(raced.output!).reason, "stale")
      const kept = yield* t.reader.GetLibraryFunction({ userId: t.userId, functionId: id })
      assert.strictEqual(kept.source.definition.body, "return 'user'")

      // A change that can't be made is refused without asking.
      const late = yield* asked(edit, "a3")
      assert.isNull(late.prompt)
      assert.isFalse(late.permitted.run)
      const broken = yield* asked({ ...CHECK, name: "broken", body: "return (" }, "a4").pipe(
        Effect.provideService(FunctionBodyCheck, () =>
          Effect.fail(new FunctionRefused({ reason: "invalid", message: "1:8 Unexpected end." }))
        )
      )
      assert.isNull(broken.prompt)
      assert.deepStrictEqual(broken.permitted, { run: false, text: "1:8 Unexpected end." })
    }).pipe(Effect.scoped)
  )

  it.effect("a run rebuilds its table from its receipts, in order and once each, without running anything", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx } = yield* t.chatOf("rp")
      const kept = yield* call(ctx, STORY, "save_function", { ...CHECK, name: "kept" }, "c0")
      const snapshot = functionTableAfter([], kept)
      const save = (id: string, more: Args) => call(ctx, STORY, "save_function", { ...CHECK, ...more }, id)
      const first = yield* save("c1", {})
      const second = yield* save("c2", { expectedRevision: ok(first).revision, body: "return 2" })
      const refused = yield* save("c3", { body: "return 3" })
      assert.strictEqual(functionErrorCode(refused), "exists")
      const gone = yield* save("c4", { name: "gone" })
      const removal = { name: "gone", expectedRevision: ok(gone).revision }
      const removed = yield* call(ctx, STORY, "remove_function", removal, "c5")
      const now = [first, second, refused, gone, removed].reduce(functionTableAfter, snapshot)
      assert.deepStrictEqual(now, yield* agentFunctions(ctx).table())

      // The checker is broken by now: neither a repeated call nor the recovery asks it.
      const noCheck = Effect.provideService(FunctionBodyCheck, () =>
        Effect.fail(new FunctionRefused({ reason: "invalid", message: "No parser." }))
      )
      const again = yield* save("c1", {}).pipe(noCheck)
      assert.deepStrictEqual([again.replayed, again.text], [true, first.text])
      // Repeating the older save doesn't take the newer table back, nor bring the removed name again.
      assert.strictEqual(functionTableAfter(now, again), now)
      assert.strictEqual(functionTableAfter(now, yield* save("c4", { name: "gone" })), now)

      const history = Effect.map(t.reader.ListRolloutEffects({ userId: t.userId, chatId: ctx.chatId }), String)
      const before = yield* history
      const recover = (id: string, tool = "save_function") =>
        recoverFunctionChange(toolNamed(STORY, tool), { ...ctx, toolCallId: id }).pipe(noCheck)
      const recovered = yield* Effect.forEach(["c1", "c2", "c3", "c4", "c5"], (id, at) =>
        Effect.map(recover(id), (changed) => ({ order: at + 1, changed }))
      )
      assert.deepStrictEqual(
        recovered.map((one) => one.changed),
        [first, second, refused, gone, removed].map((output) => functionChangeOf(output) ?? null)
      )
      const [one, two, three, four, five] = recovered
      for (const listed of [recovered, [five!, two!, four!, one!, three!], [...recovered, one!, four!]])
        assert.deepStrictEqual(functionTableFrom(snapshot, listed), now)
      assert.strictEqual(yield* history, before)
      assert.deepStrictEqual(yield* agentFunctions(ctx).table(), now)

      assert.isNull(yield* recover("never"))
      assert.isNull(yield* recover("c1", "read_function"), "only a tool that changes functions has changes")
      // Another tool's receipt that reads like one, for a function this chat doesn't have.
      const forged = first.text.replace(ok(first).revision, uuidv7())
      yield* t.writer.RecordRolloutEffects({
        userId: t.userId,
        rolloutId: ctx.rolloutId,
        toolCallId: "forged",
        result: forged,
        isError: false
      })
      assert.isNull(yield* recover("forged"))
      assert.strictEqual(functionErrorCode(yield* save("forged", { name: "other" })), "invalid")
      assert.deepStrictEqual(yield* agentFunctions(ctx).table(), now)
    })
  )

  it.effect("a call a Workshop refused stays refused, though it would work by now", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx } = yield* t.chatOf("workshop")
      const made = ok(yield* call(ctx, WORKSHOP, "save_function", CHECK))
      const refused = yield* call(ctx, WORKSHOP, "save_function", CHECK, "again")
      assert.strictEqual(functionErrorCode(refused), "exists")
      const key = { userId: t.userId, rolloutId: ctx.rolloutId, toolCallId: "again" }
      // As the executor keeps every changing call's result there.
      yield* t.writer.RecordRolloutEffects({ ...key, result: refused.text, isError: true })
      ok(yield* call(ctx, WORKSHOP, "remove_function", { name: "check", expectedRevision: made.revision }))
      const replayed = yield* call(ctx, WORKSHOP, "save_function", CHECK, "again")
      assert.deepStrictEqual([replayed.isError, replayed.replayed, replayed.text], [true, true, refused.text])
      assert.isUndefined(functionChangeOf(replayed))
      const saver = toolNamed(WORKSHOP, "save_function")
      assert.isNull(yield* recoverFunctionChange(saver, { ...ctx, toolCallId: "again" }))
      assert.isEmpty(yield* agentFunctions(ctx).table())
    })
  )

  it.effect("an attached function says so when read, and every way to change it gives the same reason", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx, attach, chatId, forkId } = yield* t.chatOf("rp")
      const mine = ok(yield* call(ctx, STORY, "save_function", { ...CHECK, name: "mine" }))
      const shared = yield* t.users(`shared_${uuidv7().slice(-6)}`)
      yield* attach(shared, "check")
      const read = yield* call(ctx, STORY, "read_function", { name: "check" })
      assert.deepInclude(ok(read), {
        source: "attached",
        libraryId: shared.functionId,
        revision: shared.revisionId,
        body: "return 'secret'"
      })
      assert.include(read.text, "attached from the library")
      const own = ok(yield* call(ctx, STORY, "read_function", { name: "mine" }))
      assert.deepStrictEqual([own.source, "libraryId" in own], ["local", false])
      const listed = ok(yield* call(ctx, STORY, "list_functions", {})).functions
      assert.deepStrictEqual(
        listed.map((one) => [one.name, one.source, one.libraryId]),
        [
          ["check", "attached", shared.functionId],
          ["mine", "local", undefined]
        ]
      )

      // Following one refusal's advice never leads to a different one.
      const attempts: ReadonlyArray<readonly [string, Args]> = [
        ["save_function", { ...CHECK, expectedRevision: shared.revisionId }],
        ["save_function", CHECK],
        ["remove_function", { name: "check", expectedRevision: shared.revisionId }],
        ["remove_function", { name: "check", expectedRevision: mine.revision }],
        ["remove_function", { name: "check", expectedRevision: shared.revisionId, action: "archive" }],
        ["remove_function", { name: "check", expectedRevision: shared.revisionId, action: "restore" }],
        ["remove_function", { name: "check", expectedRevision: null, action: "restore", revision: mine.revision }]
      ]
      for (const [id, args] of attempts) {
        const output = yield* call(ctx, STORY, id, args)
        assert.strictEqual(functionErrorCode(output), "name_conflict", JSON.stringify(args))
        assert.include(output.text, "attached from the library")
      }

      // Another swipe can bring back a local function of the name: that one can still be put away.
      yield* t.api.ChangeBranchFunction({
        chatId,
        forkId,
        change: { _tag: "Detach", alias: "check", agent: null, expectedRevision: shared.revisionId }
      })
      const local = ok(yield* call(ctx, STORY, "save_function", CHECK))
      yield* fixtureSql(config.dataDir, [
        {
          sql: `INSERT INTO state_events(id,chat_id,slot_id,version_id,seq,key,scope,value_json,origin,origin_ref,
              created_at,slot_chain_id,slot_depth,fork_id,fork_seq,fork_label)
            SELECT ?, chat_id, slot_id, version_id, (SELECT max(seq) + 1 FROM state_events WHERE chat_id = e.chat_id),
              key, scope, value_json, origin, origin_ref, created_at, slot_chain_id, slot_depth, fork_id,
              CASE WHEN fork_seq IS NULL THEN NULL
                ELSE (SELECT max(fork_seq) + 1 FROM state_events WHERE fork_id = e.fork_id) END, fork_label
            FROM state_events e WHERE chat_id = ? AND key = 'function.attach'`,
          params: [uuidv7(), chatId]
        }
      ])
      assert.strictEqual(ok(yield* call(ctx, STORY, "read_function", { name: "check" })).source, "attached")
      const shadowed = ok(yield* call(ctx, STORY, "read_function", { name: "check", revision: local.revision }))
      assert.strictEqual(shadowed.source, "local")
      const stale = yield* call(ctx, STORY, "remove_function", { name: "check", expectedRevision: mine.revision })
      assert.deepStrictEqual([functionErrorCode(stale), dataOf(stale).currentRevision], ["stale", local.revision])
      const put = { name: "check", expectedRevision: local.revision }
      assert.strictEqual(ok(yield* call(ctx, STORY, "remove_function", put)).action, "removed")
    })
  )

  it.effect("looking at the user's library asks once a reply; what the Workshop made never does", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx, grant, nextReply } = yield* t.chatOf("workshop")
      const tag = uuidv7().slice(-6)
      const theirs = yield* t.users(`theirs_${tag}`)
      const id = theirs.functionId

      // With changing allowed, as it is by default, reading or changing the user's still asks to look.
      const read = yield* t.answered(ctx, "deny", "read_library_function", { id })
      assert.strictEqual(read.prompt.title, "Let the assistant look through your functions?")
      assert.strictEqual(read.prompt.scoped?.line, `It wants to open the function “theirs_${tag}”.`)
      assert.isDefined(read.prompt.scoped?.card)
      assert.strictEqual(functionErrorCode(read.output), "unavailable")
      assert.notInclude(read.output.text, tag)
      // Declined for this reply: nothing more is asked, and nothing of it is told or changed.
      const revise = { ...CHECK, name: "mine_now", id, expectedRevision: theirs.revisionId }
      for (const [tool, args] of [
        ["list_library_functions", {}],
        ["save_library_function", revise],
        ["save_library_function", { ...revise, expectedRevision: uuidv7() }],
        ["archive_library_function", { id, expectedRevision: theirs.revisionId, archived: true }],
        ["read_library_function", { id: uuidv7() }]
      ] as const) {
        const output = yield* call(ctx, WORKSHOP, tool, args)
        assert.strictEqual(functionErrorCode(output), "unavailable", tool)
        assert.notInclude(output.text + JSON.stringify(dataOf(output)), theirs.revisionId)
      }
      // The write says no on its own as well.
      const direct = agentFunctions({ ...ctx, toolCallId: "direct" }).library
      const change = {
        _tag: "SetArchived",
        functionId: id,
        archived: true,
        expectedRevision: theirs.revisionId
      } as const
      const position = yield* forCall(ctx, "direct").sight!.position!
      for (const at of [position, undefined])
        assert.strictEqual((yield* Effect.flip(direct.change(change, at)))._tag, "EffectUndoRefused")

      // Its own functions: made, revised, read and archived with no question.
      const made = ok(yield* call(ctx, WORKSHOP, "save_library_function", { ...CHECK, name: `own_${tag}` }, "own"))
      const own = { ...CHECK, name: `own_${tag}`, id: made.id, expectedRevision: made.revision, body: "return 2" }
      const edited = ok(yield* call(ctx, WORKSHOP, "save_library_function", own, "own-2"))
      assert.strictEqual(ok(yield* call(ctx, WORKSHOP, "read_library_function", { id: made.id })).body, "return 2")
      assert.lengthOf(ctx.questions, 1)

      // Still so in the next reply on this path, which may ask about the rest again.
      const next = yield* nextReply([["own", "{}"]])
      ok(yield* call(next, WORKSHOP, "read_library_function", { id: made.id }))
      assert.isEmpty(next.questions)
      const list = yield* t.answered(next, "allow", "list_library_functions", { query: tag })
      assert.strictEqual(
        list.prompt.scoped?.line,
        `It wants to search your functions for “${tag}”, and to read what it finds.`
      )
      assert.lengthOf(ok(list.output).functions, 2)
      // Allowed for the reply, but not for changing: that is the other permission's.
      yield* grant("off")
      const off = yield* call(next, WORKSHOP, "save_library_function", { ...revise, name: `theirs_${tag}` })
      assert.isTrue(off.isError)
      yield* grant("allow")
      ok(yield* call(next, WORKSHOP, "save_library_function", { ...revise, name: `theirs_${tag}` }))
      assert.lengthOf(next.questions, 1)

      // Off: what the Workshop made stays its own, the rest is refused without a question.
      yield* grant("off", "library.functions")
      const shut = yield* call(next, WORKSHOP, "read_library_function", { id })
      assert.include(shut.text, "“Look through your functions” is turned off")
      const archive = { id: made.id, expectedRevision: edited.revision, archived: true }
      ok(yield* call(next, WORKSHOP, "archive_library_function", archive))
      assert.lengthOf(next.questions, 1)
    }).pipe(Effect.scoped)
  )

  it.effect("an attachment shows the revision the user attached, not what the library has now", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx, attach } = yield* t.chatOf("workshop")
      const name = `pinned_${uuidv7().slice(-6)}`
      const v1 = yield* t.users(name, "return 1")
      yield* attach(v1, "helper")
      const id = v1.functionId
      const libraryId = ok(yield* call(ctx, WORKSHOP, "read_function", { name: "helper" })).libraryId
      assert.strictEqual(libraryId, id)
      assert.strictEqual(ok(yield* call(ctx, WORKSHOP, "read_library_function", { id })).body, "return 1")
      const save = (expectedRevision: string, body: string) => ({ ...CHECK, name, id, expectedRevision, body })
      const v2 = ok(yield* call(ctx, WORKSHOP, "save_library_function", save(v1.revisionId, "return 2")))
      assert.isEmpty(ctx.questions)

      // The library moved on; the attachment didn't. The pinned revision is still open, the newer asks.
      const pinned = ok(yield* call(ctx, WORKSHOP, "read_library_function", { id, revision: v1.revisionId }))
      assert.deepStrictEqual([pinned.body, pinned.current], ["return 1", false])
      assert.isEmpty(ctx.questions)
      const newest = yield* t.answered(ctx, "deny", "read_library_function", { id })
      assert.strictEqual(functionErrorCode(newest.output), "unavailable")
      const stale = yield* call(ctx, WORKSHOP, "save_library_function", save(v1.revisionId, "return 3"))
      assert.strictEqual(functionErrorCode(stale), "unavailable")
      assert.notInclude(stale.text, v2.revision)
      ok(yield* call(ctx, WORKSHOP, "read_library_function", { id, revision: v1.revisionId }))
      // Attached anew at the newest, it is in view again.
      yield* attach({ functionId: id, revisionId: v2.revision }, "helper", v1.revisionId)
      ok(yield* call(ctx, WORKSHOP, "save_library_function", save(v2.revision, "return 3")))
      assert.lengthOf(ctx.questions, 1)
    }).pipe(Effect.scoped)
  )

  it.effect("the permission to look has the library classes' choices, and each answer lasts as it says", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const theirs = yield* t.users(`scoped_${uuidv7().slice(-6)}`)
      const args = { id: theirs.functionId }
      const { api } = t
      const standing = (chatId: ChatId) =>
        Effect.map(api.ListWorkshopCapabilities({ chatId }), (all) => {
          assert.deepStrictEqual(
            all.map((one) => one.id).filter((id) => id.startsWith("library.")),
            ["library.functions", "library.write"]
          )
          return all[0]!
        })
      const first = yield* t.chatOf("workshop")
      const row = yield* standing(first.chatId)
      assert.deepInclude(row, { label: "Look through your functions", mode: "ask", defaultMode: "ask", chosen: false })
      assert.sameMembers([...row.modes], ["off", "ask", "allow"])

      ok((yield* t.answered(first.ctx, "allow_chat", "read_library_function", args)).output)
      assert.deepInclude(yield* standing(first.chatId), { mode: "allow", chosen: true })
      const second = yield* t.chatOf("workshop")
      ok((yield* t.answered(second.ctx, "allow_card", "read_library_function", args)).output)
      assert.strictEqual((yield* standing(second.chatId)).standing?.from, "card")
      const third = yield* t.chatOf("workshop")
      ok(yield* call(third.ctx, WORKSHOP, "read_library_function", args))
      assert.isEmpty(third.ctx.questions)
      const { cards } = yield* api.ListLibraryGrants({})
      assert.deepStrictEqual(cards[0]!.classes, ["library.functions"])
      yield* api.RemoveLibraryGrant({ capability: "library.functions", entityId: cards[0]!.entityId })
      ok((yield* t.answered(third.ctx, "allow_always", "read_library_function", args)).output)
      const grants = yield* api.ListLibraryGrants({})
      assert.deepStrictEqual(grants.always, ["library.functions"])
      assert.deepInclude(grants.classes, { id: "library.functions", label: "Look through your functions" })
      yield* api.RemoveLibraryGrant({ capability: "library.functions" })
      assert.strictEqual((yield* standing(third.chatId)).mode, "ask")
    }).pipe(Effect.scoped)
  )

  it.effect("a taken library name is refused before asking only where the Workshop may know of it", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx, permit, grant } = yield* t.chatOf("workshop")
      const name = `taken_${uuidv7().slice(-6)}`
      const theirs = yield* t.users(name)
      const args = { ...CHECK, name }
      // Unseen: refused without saying what has the name, or that anything does.
      const unseen = yield* call(ctx, WORKSHOP, "save_library_function", args)
      assert.deepStrictEqual([functionErrorCode(unseen), "currentRevision" in dataOf(unseen)], ["name_conflict", false])
      assert.notInclude(unseen.text, theirs.revisionId)
      const own = ok(yield* call(ctx, WORKSHOP, "save_library_function", { ...args, name: `${name}_2` }))
      const rename = { ...args, id: own.id, expectedRevision: own.revision }
      assert.strictEqual(
        functionErrorCode(yield* call(ctx, WORKSHOP, "save_library_function", rename)),
        "name_conflict"
      )
      assert.isEmpty(ctx.questions)

      yield* grant("ask")
      const describe = (more: Args) => {
        const tool = toolNamed(WORKSHOP, "save_library_function")
        return tool.describe!(forCall(ctx, uuidv7()), more as never)
      }
      assert.strictEqual((yield* describe(args)).title, `Create the library function “${name}”`)
      const mine = yield* Effect.flip(describe({ ...args, name: `${name}_2` }))
      assert.include((mine as Error).message, own.id)
      yield* grant("allow", "library.functions")
      const asked: Array<ApprovalPrompt | null> = []
      const refused = yield* permit({
        tool: toolNamed(WORKSHOP, "save_library_function"),
        context: forCall(ctx, "seen"),
        args,
        dangling: false,
        onWaiting: (prompt) => asked.push(prompt)
      })
      assert.isFalse(refused.run)
      if (!refused.run) assert.include(refused.text, theirs.functionId)
      assert.isEmpty(asked)

      // A change of only what it says it needs is shown as that.
      const edit = { ...CHECK, name: `${name}_2`, id: own.id, expectedRevision: own.revision }
      const needs = yield* describe({ ...edit, requires: { tools: ["roll_dice"], functions: ["odds"] } })
      assert.deepStrictEqual(needs.changes, [
        { field: "Requires", before: "", after: "roll_dice, fn.odds" },
        { field: "Uses", before: "roll_dice", after: "roll_dice, fn.odds" }
      ])
      const declared = yield* describe({ ...edit, requires: { tools: ["roll_dice"] } })
      assert.deepStrictEqual(declared.changes, [{ field: "Requires", before: "", after: "roll_dice" }])
      assert.isEmpty((yield* describe({ ...edit, requires: {} })).changes!)
    })
  )

  it.effect("a group is taken without the spaces around it, and a blank one is refused", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx } = yield* t.chatOf("rp")
      const saved = ok(yield* call(ctx, STORY, "save_function", { ...CHECK, group: "  Dice rolls " }))
      for (const group of ["Dice rolls", " Dice rolls  "]) {
        const [one] = ok(yield* call(ctx, STORY, "list_functions", { group })).functions
        assert.deepStrictEqual([one!.revision, one!.group], [saved.revision, "Dice rolls"])
      }
      for (const [id, args] of [
        ["save_function", { ...CHECK, name: "blank", group: "   " }],
        ["list_functions", { group: "   " }]
      ] as const) {
        const output = yield* call(ctx, STORY, id, args)
        assert.strictEqual(functionErrorCode(output), "invalid", id)
        assert.include(output.text, "A group needs a name")
      }
    })
  )

  it.effect("history keeps to the page asked for and to a page's size, and takes no filters", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { ctx } = yield* t.chatOf("rp")
      const saved: Array<string> = []
      for (let i = 0; i < 60; i++) {
        const args = {
          ...CHECK,
          description: "骰".repeat(200),
          body: `return ${i}`,
          expectedRevision: saved.at(-1) ?? null
        }
        saved.push(ok(yield* call(ctx, STORY, "save_function", args)).revision)
      }
      const newestFirst = saved.toReversed()
      const page = (args: Args) => Effect.map(call(ctx, STORY, "list_functions", { history: "check", ...args }), ok)
      const read = (limit: number) =>
        Effect.gen(function* () {
          const seen: Array<string> = []
          for (let offset: number | null = 0; offset !== null;) {
            const { revisions, nextOffset }: Data = yield* page({ limit, offset })
            assert.isAtMost(revisions.length, limit)
            assert.isAtMost(Buffer.byteLength(JSON.stringify(revisions)), 12_500)
            assert.isAbove(revisions.length, 0)
            seen.push(...revisions.map((one) => one.revision))
            offset = nextOffset
          }
          return seen
        })
      const three = yield* page({ limit: 3, offset: 2 })
      assert.deepStrictEqual(
        [three.revisions.map((one) => one.revision as string), three.nextOffset],
        [newestFirst.slice(2, 5), 5]
      )
      const full = yield* page({})
      assert.isBelow(full.revisions.length, 20, "a page's bytes end it before its limit")
      assert.strictEqual(full.nextOffset, full.revisions.length)
      for (const limit of [7, 50]) assert.deepStrictEqual(yield* read(limit), newestFirst)
      for (const filter of [{ query: "x" }, { group: "x" }, { status: "active" }]) {
        const output = yield* call(ctx, STORY, "list_functions", { history: "check", ...filter })
        assert.strictEqual(functionErrorCode(output), "invalid", JSON.stringify(filter))
      }
    })
  )
})
