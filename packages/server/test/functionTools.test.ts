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
  type FunctionRevisionId
} from "@dreamspan/shared/functions.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect, Fiber } from "effect"
import { makePermit, offeredByGrants } from "../src/agent/approvals.ts"
import type { ToolContext, ToolOutput } from "../src/agent/tools.ts"
import {
  functionChangeOf,
  functionTableAfter,
  type FunctionToolAccess,
  functionTools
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

type Args = Readonly<Record<string, unknown>>
interface Row {
  readonly id: FunctionId
  readonly name: string
  readonly revision: FunctionRevisionId
  readonly source: string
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
/** As the executor calls one: the arguments checked against the tool's own schema first. */
const call = (ctx: ToolContext, access: FunctionToolAccess, id: string, args: Args, callId = uuidv7()) => {
  const tool = toolNamed(access, id)
  const checked = validateToolArguments(
    { name: id, description: tool.description, parameters: tool.parameters },
    { type: "toolCall", id: callId, name: id, arguments: args as ToolCall["arguments"] }
  )
  return tool.execute({ ...ctx, toolCallId: callId }, checked as never)
}

const setup = Effect.gen(function* () {
  const api = yield* client()
  const writer = yield* Writer
  const reader = yield* Reader
  const registries = yield* ExecutionRegistry
  const userId = (yield* api.Whoami()).id as UserId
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
            cache: new Map()
          } satisfies ToolContext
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
      const grant = (mode: "off" | "ask" | "allow") =>
        api.SetWorkshopGrant({ chatId, capability: "library.write", mode })
      return { chatId, forkId, ctx, runOn, reply, swipe, permit, grant }
    })
  return { api, reader, writer, registries, userId, chatOf }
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
    // A story's write asks nothing; everything of the library is under the Workshop's permission.
    for (const tool of functionTools(WORKSHOP))
      assert.strictEqual(tool.capability, tool.id.includes("library") ? "library.write" : undefined, tool.id)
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

layer(serverLayer(config), { excludeTestServices: true, timeout: "120 seconds" })("function tools", (it) => {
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

      // The same call again changes nothing and says, and tells the host, the same.
      const again = yield* call(ctx, STORY, "save_function", CHECK, "c1")
      assert.isTrue(again.replayed)
      assert.deepStrictEqual([again.text, dataOf(again)], [output.text, saved])
      assert.deepStrictEqual(functionChangeOf(again), functionChangeOf(output))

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
      const permitted = (id: string, args: Args, toolCallId = uuidv7()) =>
        permit({
          tool: toolNamed(WORKSHOP, id),
          context: { ...ctx, toolCallId },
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
        functionTools(STORY).map((tool) => tool.id)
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
          const context = { ...ctx, toolCallId }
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
})
