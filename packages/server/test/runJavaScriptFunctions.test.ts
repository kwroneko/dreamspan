// Saved functions inside `run_js` (spec/JAVASCRIPT.md §9): the real runtime, executor, journal, storage
// and function tools. The other tools are synthetic, except dice, and so are the chats. The runtime's
// own part, with an in-memory table, is in javascriptFunctions.test.ts.
import { NewVersion, type SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { type FrozenFunction, FunctionRefused } from "@dreamspan/shared/functions.ts"
import { Type } from "@earendil-works/pi-ai"
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Logger, type Scope } from "effect"
import type { HttpServer } from "effect/http"
import type { PermitInput, PermitResult } from "../src/agent/approvals.ts"
import { javaScriptCatalog } from "../src/agent/javascript/catalog.ts"
import type { ScriptFunctions } from "../src/agent/javascript/journaledFunctions.ts"
import { type JavaScriptHost, javaScriptTool } from "../src/agent/javascript/runTool.ts"
import { checkJavaScriptFunction } from "../src/agent/javascript/runtime.ts"
import { scriptJournal } from "../src/agent/scriptJournal.ts"
import { toolDataParts } from "../src/agent/toolData.ts"
import { rollDice } from "../src/agent/tools/dice.ts"
import { functionTableAfter, functionTools } from "../src/agent/tools/functions.ts"
import { callState, makeToolExecutor } from "../src/agent/toolExecutor.ts"
import { frozenTool, parallelRead, type RolloutTool, type ToolContext, type ToolOutput } from "../src/agent/tools.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { agentFunctions, FunctionBodyCheck } from "../src/functions/FunctionStore.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { OPEN_LIBRARY } from "./support/libraryGrants.ts"

type AnyTool = RolloutTool<never>
type Table = ReadonlyArray<FrozenFunction>

const tool = (id: string, execute: AnyTool["execute"], extra: Partial<AnyTool> = {}): AnyTool =>
  ({
    id,
    label: id,
    description: id,
    effect: "read",
    // As one of ours, so that what an interruption proves of it is known.
    source: rollDice.source,
    parameters: Type.Object({ n: Type.Optional(Type.Integer()) }, { additionalProperties: false }),
    execute,
    ...extra
  }) as unknown as AnyTool
const read = tool(
  "read_note",
  (_context, { n }: { n?: number }) => Effect.succeed({ text: `note ${n}`, data: { n } }) as Effect.Effect<ToolOutput>,
  { [parallelRead]: true }
)
/** A chat-state write, made with its receipt as the shipped ones are. */
const remember = (after: Effect.Effect<void> = Effect.void) =>
  tool(
    "set_note",
    (context, { n = 0 }: { n?: number }) =>
      context.writer
        .ApplyRolloutEffect({
          userId: context.userId,
          rolloutId: context.rolloutId,
          toolCallId: context.toolCallId,
          events: [{ key: "var.set", value: { name: "note", value: n } } as never],
          result: "saved"
        })
        .pipe(Effect.andThen(after), Effect.as({ text: "saved" }), Effect.orDie),
    { effect: "chat_state" }
  )

const setup = (dataDir: string) =>
  Effect.gen(function* () {
    const api = yield* client()
    const reader = yield* Reader
    const writer = yield* Writer
    const userId = (yield* api.Whoami()).id as UserId
    const chat = yield* api.CreateWorkshop({ grants: OPEN_LIBRARY })
    const said = yield* writer.AppendMessage({
      userId,
      chatId: chat.id,
      forkId: chat.currentForkId,
      parentSlotId: chat.activeLeafSlotId as SlotId | null,
      branch: false,
      commitDraft: null,
      version: new NewVersion({
        speakerEntityId: null,
        writer: "model",
        content: "",
        status: "generating",
        macroMode: "verbatim",
        origin: "generated"
      })
    })
    const rolloutId = `run-${said.version.id}`
    const sql = (...statements: Parameters<typeof fixtureSql>[1]) => fixtureSql(dataDir, statements)
    yield* sql(
      {
        sql: `INSERT INTO rollouts(id,chat_id,fork_id,kind,status,slot_id,role,request_class,mode,created_at,updated_at)
          VALUES(?,?,?,'workshop','running',?,'assistant','interactive','default',1,1)`,
        params: [rolloutId, chat.id, said.forkId, said.slotId]
      },
      {
        sql: "INSERT INTO rollout_payloads(rollout_id,context_snapshot_json,transcript_json) VALUES(?,?,'[]')",
        params: [rolloutId, JSON.stringify({ agent: { contract: "final_text" } })]
      },
      { sql: "UPDATE versions SET rollout_id=? WHERE id=?", params: [rolloutId, said.version.id] }
    )
    const context = {
      userId,
      chatId: chat.id,
      forkId: said.forkId,
      slotId: said.slotId,
      versionId: said.version.id,
      rolloutId,
      leafSlotId: null,
      viewers: null,
      reader,
      writer
    }
    const functions = agentFunctions({ ...context, toolCallId: "unused" })
    const journal = scriptJournal({ reader, writer, userId, rolloutId, scope: null })
    /** What the calls left in the reply's state. */
    const notes = Effect.map(
      sql({
        sql: "SELECT value_json AS v FROM state_events WHERE key='var.set' AND version_id=? ORDER BY seq",
        params: [said.version.id]
      }),
      ([rows]) => rows!.map((row) => (JSON.parse(String(row["v"])) as { value: number }).value)
    )
    return { context, functions, reader, writer, scripts: journal.scripts({ steps: true, detail: true }), notes }
  })
type Setup = Effect.Success<ReturnType<typeof setup>>

interface Options {
  readonly table?: Table
  readonly tools?: ReadonlyArray<AnyTool>
  readonly load?: ScriptFunctions["load"]
  readonly host?: Partial<JavaScriptHost>
  readonly writer?: Partial<Writer["Service"]>
  readonly permit?: (input: PermitInput) => Effect.Effect<PermitResult>
  readonly outer?: string
  readonly dangling?: boolean
}
let calls = 0

/** One `run_js` call as a session makes it, and the table its run has for the next one. */
const runJs = (t: Setup, code: string, options: Options = {}) =>
  Effect.gen(function* () {
    const { table = [], outer = `outer-${++calls}` } = options
    const tools: ReadonlyArray<AnyTool> = [
      ...(functionTools({ read: true, write: true, workshop: false }) as ReadonlyArray<AnyTool>),
      rollDice as unknown as AnyTool,
      ...(options.tools ?? [read, remember()])
    ]
    const { reader } = t
    const cache = new Map<string, unknown>()
    const claimed = new Set([outer])
    const offered = tools.map(frozenTool)
    let next = table
    const runTool = javaScriptTool({
      config: { memoryMb: 128, totalMemoryMb: 4096, activeSeconds: 30 },
      catalog: javaScriptCatalog({
        tools: offered,
        functions: table.map(({ name, description, parameters, revisionId, uses }) => ({
          name,
          description,
          parameters,
          revision: revisionId,
          tools: uses.tools
        }))
      }),
      reader,
      writer: { ...t.writer, ...options.writer } as Writer["Service"],
      scope: null,
      resolve: (name) => tools.find((each) => each.id === name),
      prepare: () => Effect.succeed({ functions: { table, load: options.load ?? t.functions.load } }),
      onCall: ({ output }) => Effect.sync(() => void (next = functionTableAfter(next, output))),
      ...options.host
    }) as unknown as AnyTool
    const executor = makeToolExecutor({
      userId: t.context.userId,
      rolloutId: t.context.rolloutId,
      reader,
      writer: t.writer,
      tools: [runTool, ...tools],
      offered: [frozenTool(runTool), ...offered],
      admits: () => true,
      quotesAll: true,
      allowsOutside: true,
      scoped: (id) => id,
      context: (toolCallId, parentCallId) =>
        ({
          ...t.context,
          toolCallId,
          ...(parentCallId ? { parentCallId } : {}),
          cache,
          offer: { kind: "workshop", tools: offered, loaded: new Set(), cardSkills: [] }
        }) as unknown as ToolContext,
      cache,
      onWaiting: () => {},
      claim: (id) => !claimed.has(id) && !!claimed.add(id),
      over: () => undefined,
      irreversible: () => {},
      ...(options.permit ? { permit: options.permit } : {})
    })
    const own = yield* executor.attempt({
      tool: runTool,
      id: outer,
      args: { code },
      dangling: options.dangling === true,
      state: callState()
    })
    const { result } = yield* executor.settle({ tool: runTool, id: outer, own })
    const { text } = toolDataParts(result.text)
    const script = (yield* t.scripts).find((each) => each.outerCallId === outer)!
    return { result, text, script, uses: script.details!.functions, table: next }
  })

/** Saves functions as an earlier script of the run did, and answers the table it leaves. */
const saved = (t: Setup, bodies: Readonly<Record<string, string>>, table: Table = []) =>
  Effect.gen(function* () {
    const code = `for (const [name, body] of Object.entries(${JSON.stringify(bodies)}))
      await tools.save_function({ name, description: name, expectedRevision: null, parameters: { type: "object" }, body })`
    const { result, ...rest } = yield* runJs(t, code, { table })
    assert.isUndefined(result.isError, result.text)
    return rest.table
  })
const entry = (table: Table, name: string) => table.find((one) => one.name === name)!

const test = (
  name: string,
  body: (t: Setup) => Effect.Effect<void, unknown, Reader | Writer | HttpServer.HttpServer | Scope.Scope>
) =>
  it.live(name, () => {
    const config = testConfig()
    return Effect.flatMap(setup(config.dataDir), body).pipe(
      // The check itself is in functionBodyCheck.test.ts.
      Effect.provideService(FunctionBodyCheck, () => Effect.void),
      Effect.scoped,
      Effect.provide(serverLayer(config))
    )
  })
/** Everything the app logs while `effect` runs, causes included. */
const logged = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const lines: Array<string> = []
  const collector = Logger.make((line) => lines.push(Logger.formatJson.log(line)))
  return Effect.map(effect.pipe(Effect.provide(Logger.layer([collector]))), (value) => ({
    value,
    log: lines.join("\n")
  }))
}
/** Fails the first `times` attempts of one journal write. */
const failing = <Op extends "StartScriptFunction" | "SettleScriptFunction">(t: Setup, op: Op, times: number) => {
  let left = times
  const write = t.writer[op] as (row: never) => Effect.Effect<unknown, unknown>
  return {
    [op]: (row: never) => Effect.suspend(() => (left-- > 0 ? Effect.die("synthetic storage fault") : write(row)))
  } as unknown as Partial<Writer["Service"]>
}

/** The save of spec/JAVASCRIPT.md §9. */
const CHECK = `await tools.save_function({
  name: "check",
  description: "Roll d20 against a target and report the margin.",
  expectedRevision: null,
  parameters: { type: "object", properties: { target: { type: "integer" } }, required: ["target"], additionalProperties: false },
  body: 'const roll = await tools.roll_dice({expression:"1d20"})\\nreturn {margin:roll.data.total-args.target}'
})`

describe("a saved function", () => {
  test("is used by the run's next script, with each use's revision, caller and calls recorded", (t) =>
    Effect.gen(function* () {
      const first = yield* runJs(
        t,
        `${CHECK}
         await tools.save_function({ name: "turn", description: "Two checks", expectedRevision: null,
           parameters: { type: "object" },
           body: 'await tools.read_note({ n: 1 })\\nconst a = await fn.check({ target: 0 })\\nawait tools.set_note({ n: a.margin })\\nreturn a.margin' })
         return [typeof fn, typeof fn.check]`
      ).pipe(
        Effect.provideService(FunctionBodyCheck, ({ body, parameters }) =>
          Effect.gen(function* () {
            const config = { memoryMb: 128, totalMemoryMb: 4096, activeSeconds: 15 }
            const checked = yield* Effect.promise((signal) =>
              checkJavaScriptFunction({ config, body, parameters, signal })
            )
            if (!checked.ok) return yield* new FunctionRefused({ reason: checked.reason, message: checked.message })
          })
        )
      )
      // Its own table stays as it was.
      assert.strictEqual(first.text, '["object","undefined"]', first.result.text)
      assert.isEmpty(first.uses)
      const { table } = first
      assert.deepStrictEqual(table, yield* t.functions.table())
      assert.deepStrictEqual(
        table.map((one) => one.name),
        ["check", "turn"]
      )

      const second = yield* runJs(
        t,
        `await tools.read_note({ n: 0 })
         const margin = await fn.turn({})
         await tools.read_note({ n: 2 })
         const refused = await fn.check({ target: "x" }).catch((e) => e.code)
         return { margin, refused }`,
        { table }
      )
      const { calls: made } = second.script
      const total = (made[2]!.output!.data as { total: number }).total
      assert.deepStrictEqual(JSON.parse(second.text), { margin: total, refused: "invalid_arguments" })
      assert.deepStrictEqual(yield* t.notes, [total])
      assert.deepStrictEqual(
        made.map((c) => [c.tool, c.status]),
        ["read_note", "read_note", "roll_dice", "set_note", "read_note"].map((name) => [name, "completed"])
      )
      const ids = made.map((c) => c.callId)
      const pinned = (name: string) => {
        const { functionId, revisionId } = entry(table, name)
        return { name, functionId, revisionId }
      }
      assert.deepStrictEqual(
        second.uses.map(({ error, startedAt: _s, endedAt, ...use }) => ({
          ...use,
          error: error?.code ?? null,
          ended: endedAt !== null
        })),
        [
          {
            ...pinned("turn"),
            frame: 0,
            parent: null,
            depth: 1,
            status: "completed",
            callsBefore: 1,
            callIds: [ids[1], ids[3]],
            error: null,
            ended: true
          },
          {
            ...pinned("check"),
            frame: 1,
            parent: 0,
            depth: 2,
            status: "completed",
            callsBefore: 2,
            callIds: [ids[2]],
            error: null,
            ended: true
          },
          {
            ...pinned("check"),
            frame: 2,
            parent: null,
            depth: 1,
            status: "failed",
            callsBefore: 5,
            callIds: [],
            error: "invalid_arguments",
            ended: true
          }
        ] as never
      )
    }))

  test("runs as frozen after a newer save, and not at all once it was removed, also when saved again", (t) =>
    Effect.gen(function* () {
      const table = yield* saved(t, { greet: "return 'old'", other: "return 'other'" })
      const { revisionId } = entry(table, "greet")
      const save = (body: string, expected: string | null) =>
        `await tools.save_function({ name: "greet", description: "d", parameters: { type: "object" }, body: ${JSON.stringify(body)}, expectedRevision: ${JSON.stringify(expected)} })`
      const attempt = "await fn.greet().catch((e) => [e.name, e.code, e.message])"
      const revised = yield* runJs(t, `const { data } = ${save("return 'new'", revisionId)}\nreturn ${attempt}`, {
        table
      })
      assert.strictEqual(revised.text, "old", revised.result.text)
      assert.strictEqual(revised.uses[0]!.revisionId, revisionId)
      const now = revised.table
      assert.notStrictEqual(entry(now, "greet").revisionId, revisionId)
      const after = yield* runJs(t, `return ${attempt}`, { table: now })
      assert.strictEqual(after.text, "new")
      assert.strictEqual(after.uses[0]!.revisionId, entry(now, "greet").revisionId)

      const gone = ["FunctionError", "function_unavailable", "fn.greet is no longer available here."]
      const removed = yield* runJs(
        t,
        `const seen = [${attempt}]
         await tools.remove_function({ name: "greet", expectedRevision: ${JSON.stringify(entry(now, "greet").revisionId)} })
         seen.push(${attempt})
         ${save("return 'another'", null)}
         seen.push(${attempt}, await fn.other())
         return seen`,
        { table: now }
      )
      assert.deepStrictEqual(JSON.parse(removed.text), ["new", gone, gone, "other"], removed.result.text)
      // Only what ran is a use.
      assert.deepStrictEqual(
        removed.uses.map((use) => use.name),
        ["greet", "other"]
      )
      assert.strictEqual((yield* runJs(t, `return ${attempt}`, { table: removed.table })).text, "another")
    }))

  test("used side by side keeps its own calls, in the order the script made them", (t) =>
    Effect.gen(function* () {
      const table = yield* saved(t, {
        one: "const a = await tools.read_note({ n: args.n }); return (await tools.read_note({ n: a.data.n + 10 })).text"
      })
      const { text, result, script, uses } = yield* runJs(
        t,
        `const before = tools.read_note({ n: 0 })
         const all = await Promise.all([1, 2, 3].map((n) => fn.one({ n })))
         await before
         return all.join()`,
        { table }
      )
      assert.strictEqual(text, "note 11,note 12,note 13", result.text)
      assert.strictEqual((script.calls[0]!.args as { n: number }).n, 0)
      const numbers = new Map(script.calls.map((c) => [c.callId, (c.args as { n: number }).n]))
      assert.deepStrictEqual(
        uses.map((use) => [use.frame, use.parent, use.callIds.map((id) => numbers.get(id))]),
        [
          [0, null, [1, 11]],
          [1, null, [2, 12]],
          [2, null, [3, 13]]
        ]
      )
      // A call made before a use is recorded before it.
      assert.strictEqual(uses[0]!.callsBefore, 1)
    }))
})

describe("the limits", () => {
  test("of depth and cycles are errors the caller can handle", (t) =>
    Effect.gen(function* () {
      const deeper = (n: number) => `return await fn.f${n + 1}()`
      const chain = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i + 1}`, i < 8 ? deeper(i + 1) : ""]))
      const table = yield* saved(t, { ...chain, f9: "return 'deepest'", self: "return await fn.self()" })
      const { text, result, uses } = yield* runJs(
        t,
        `const code = (e) => e.code
         return [await fn.f2(), await fn.f1().catch(code), await fn.self().catch(code)]`,
        { table }
      )
      assert.deepStrictEqual(JSON.parse(text), ["deepest", "function_depth", "function_cycle"], result.text)
      assert.deepStrictEqual(
        uses.map((use) => use.depth),
        [1, 2, 3, 4, 5, 6, 7, 8, 1, 2, 3, 4, 5, 6, 7, 8, 1]
      )
    }))

  test("of the journal end a script that the runtime would let go on", (t) =>
    Effect.gen(function* () {
      const table = yield* saved(t, { one: "return 1" })
      const { text, result, script, uses } = yield* runJs(
        t,
        `await tools.set_note({ n: 1 })
         for (;;) try { await fn.one() } catch {}`,
        { table, host: { limits: { functionCalls: 600 } } }
      )
      assert.isTrue(result.isError)
      assert.strictEqual(text, "A script can call stored functions at most 512 times.")
      assert.strictEqual(script.error!.code, "limit")
      assert.lengthOf(uses, 512)
      assert.isTrue(uses.every((use) => use.status === "completed"))
      assert.deepStrictEqual(yield* t.notes, [1])
    }))
})

describe("a use that can't be saved", () => {
  test("ends the script before the function's code runs", (t) =>
    Effect.gen(function* () {
      const table = yield* saved(t, { act: "await tools.set_note({ n: 1 })" })
      const { text, result, script, uses } = yield* runJs(
        t,
        "try { await fn.act() } catch {}\nawait tools.set_note({ n: 2 })",
        { table, writer: failing(t, "StartScriptFunction", 1) }
      )
      assert.isTrue(result.isError)
      assert.strictEqual(text, "The use of a saved function couldn't be recorded, so the script was ended.")
      assert.strictEqual(script.error!.code, "unsaved")
      assert.isEmpty(uses)
      assert.isEmpty(script.calls)
      assert.isEmpty(yield* t.notes)
    }))

  test("at its end is saved again once, and else ends the script with what it did told", (t) =>
    Effect.gen(function* () {
      const table = yield* saved(t, { act: "await tools.set_note({ n: 1 }); return 'acted'" })
      const once = yield* runJs(t, "return await fn.act()", { table, writer: failing(t, "SettleScriptFunction", 1) })
      assert.strictEqual(once.text, "acted", once.result.text)
      assert.strictEqual(once.uses[0]!.status, "completed")
      const twice = yield* runJs(t, "try { await fn.act() } catch {}\nreturn 'went on'", {
        table,
        writer: failing(t, "SettleScriptFunction", 2)
      })
      assert.isTrue(twice.result.isError)
      assert.strictEqual(twice.script.error!.code, "unsaved")
      assert.strictEqual(twice.uses[0]!.status, "interrupted")
      assert.include(twice.result.text, `Done, and still in effect: set_note (${twice.script.calls[0]!.callId}).`)
      assert.deepStrictEqual(yield* t.notes, [1, 1])
    }))
})

describe("access", () => {
  test("taken away by the host ends the script at the next use", (t) =>
    Effect.gen(function* () {
      const table = yield* saved(t, { one: "return 1" })
      let on = true
      const { text, result, script, uses } = yield* runJs(
        t,
        "await fn.one()\nawait tools.read_note({})\ntry { await fn.one() } catch {}\nreturn 'went on'",
        {
          table,
          host: {
            gate: (name) => Effect.sync(() => (name === null && !on ? "JavaScript was turned off." : undefined)),
            onCall: () => Effect.sync(() => void (on = false))
          }
        }
      )
      assert.isTrue(result.isError)
      assert.strictEqual(text, "JavaScript was turned off.")
      assert.strictEqual(script.error!.code, "not_allowed")
      assert.lengthOf(uses, 1)
    }))

  test("a function has none of its own: a declined call in one ends the script and its uses", (t) =>
    Effect.gen(function* () {
      const table = yield* saved(t, {
        inner: "await tools.set_note({ n: 1 })",
        outer: "try { await fn.inner() } catch {}\nreturn 'hidden'"
      })
      const { text, result, script, uses } = yield* runJs(t, "return await fn.outer()", {
        table,
        permit: ({ tool: { id } }) =>
          Effect.succeed<PermitResult>(
            id === "set_note" ? { run: false, text: "The user declined this.", reason: "declined" } : { run: true }
          )
      })
      assert.isTrue(result.isError)
      assert.strictEqual(text, "The user declined set_note, so the script was ended. The user declined this.")
      assert.strictEqual(script.calls[0]!.status, "refused")
      assert.deepStrictEqual(
        uses.map((use) => [use.name, use.status, use.callIds.length]),
        [
          ["outer", "interrupted", 0],
          ["inner", "interrupted", 1]
        ]
      )
      assert.isEmpty(yield* t.notes)
    }))
})

describe("an error", () => {
  test("of the app's never says more than which function, and a secret is kept from the record", (t) =>
    Effect.gen(function* () {
      const secret = "sk-synthetic-secret"
      const table = yield* saved(t, { bad: `throw Object.assign(new Error("no ${secret}"), { code: "${secret}" })` })
      const code = "return await fn.bad().catch((e) => [e.code, e.message])"
      const { value, log } = yield* logged(
        Effect.gen(function* () {
          const unread = yield* runJs(t, code, { table, load: () => Effect.die(new Error(secret)) })
          const refused = yield* runJs(t, code, { table, load: () => Effect.succeed([]) })
          const scrubbed = yield* runJs(t, "await fn.bad().catch(() => 0)", {
            table,
            host: { scrub: (text) => text.replaceAll(secret, "[secret]") }
          })
          const unscrubbed = yield* runJs(t, "await fn.bad().catch(() => 0)", {
            table,
            host: {
              scrub: (text) => {
                throw new Error(text)
              }
            }
          })
          return { unread, refused, scrubbed, unscrubbed }
        })
      )
      const { unread, refused, scrubbed, unscrubbed } = value
      assert.deepStrictEqual(JSON.parse(unread.text), ["function_unavailable", "fn.bad couldn't be read. Try again."])
      assert.deepStrictEqual(JSON.parse(refused.text), ["function_unavailable", "fn.bad is no longer available here."])
      assert.isEmpty([...unread.uses, ...refused.uses])
      assert.strictEqual(scrubbed.uses[0]!.error!.code, "[secret]")
      assert.include(scrubbed.uses[0]!.error!.message, "no [secret]")
      assert.strictEqual(unscrubbed.uses[0]!.status, "failed")
      assert.notInclude(JSON.stringify([scrubbed.uses, unscrubbed.uses]), secret)
      assert.include(log, "couldn't be read (defect)")
      assert.include(log, "scrub failed (defect)")
      assert.notInclude(log, secret)
    }))
})

describe("a script that comes again", () => {
  test("after Stop inside a function, or its end, answers from its record and runs nothing twice", (t) =>
    Effect.gen(function* () {
      const table = yield* saved(t, {
        inner: "await tools.set_note({ n: 1 }); await tools.set_note({ n: 2 })",
        outer: "return await fn.inner()",
        quick: "return (await tools.read_note({ n: 5 })).text"
      })
      let loads = 0
      const load: ScriptFunctions["load"] = (asked) =>
        Effect.andThen(
          Effect.sync(() => loads++),
          t.functions.load(asked)
        )
      const committed = yield* Deferred.make<void>()
      const slow = remember(Effect.andThen(Deferred.succeed(committed, undefined), Effect.never))
      const options = { table, load, outer: "stopped", tools: [read, slow] }
      const running = yield* Effect.forkChild(runJs(t, "return await fn.outer()", options))
      yield* Deferred.await(committed)
      yield* Fiber.interrupt(running)
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(running)))
      const resumed = yield* runJs(t, "return await fn.outer()", { ...options, dangling: true })
      assert.strictEqual(resumed.script.status, "stopped")
      assert.strictEqual(resumed.result.text, resumed.script.result!.text)
      assert.deepStrictEqual(
        resumed.uses.map((use) => [use.name, use.status, use.endedAt !== null]),
        [
          ["outer", "interrupted", true],
          ["inner", "interrupted", true]
        ]
      )
      assert.deepStrictEqual(yield* t.notes, [1])
      assert.strictEqual(loads, 2)

      const done = yield* runJs(t, "return await fn.quick()", { table, load, outer: "done" })
      assert.strictEqual(done.text, "note 5", done.result.text)
      const again = yield* runJs(t, "return await fn.quick()", { table, load, outer: "done" })
      assert.strictEqual(again.result.text, done.result.text)
      assert.deepStrictEqual(again.uses, done.uses)
      assert.strictEqual(loads, 3)
    }))
})
