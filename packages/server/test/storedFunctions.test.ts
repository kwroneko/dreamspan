// Stored functions' storage (spec/JAVASCRIPT.md §9): a branch's own functions over swipes and forks,
// the library and what is attached from it, and who may change what. Synthetic chats, no model.
import { assert, it as standalone, layer } from "@effect/vitest"
import { type ChatId, type ForkId, NewVersion, type SlotId, type VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import {
  advanceFunctionTable,
  type AgentFunctionChange,
  type BranchFunctionChange,
  type FunctionDefinition,
  type FunctionId,
  FunctionRefused,
  type FunctionRevisionId,
  type LibraryFunctionChange
} from "@dreamspan/shared/functions.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import { Effect, Layer } from "effect"
import { Reader, Writer } from "../src/db/Database.ts"
import { agentFunctions, checkChange, FunctionBodyCheck } from "../src/functions/FunctionStore.ts"
import { client, outcome, serverLayer, testConfig } from "./support/config.ts"
import { OPEN_LIBRARY } from "./support/libraryGrants.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"

const config = testConfig()

const define = (name: string, body = "return args.target", fields: Partial<FunctionDefinition> = {}) => ({
  name,
  description: `${name} for the tests`,
  parameters: { type: "object", properties: { target: { type: "integer" } } },
  body,
  ...fields
})
const save = (name: string, expected: string | null = null, body?: string) =>
  ({
    _tag: "Save",
    definition: define(name, body),
    expectedRevision: expected as FunctionRevisionId | null
  }) satisfies AgentFunctionChange
const rev = (id: string | null) => id as FunctionRevisionId

const setup = Effect.gen(function* () {
  const api = yield* client()
  const writer = yield* Writer
  const reader = yield* Reader
  const userId = (yield* api.Whoami()).id as UserId

  const newChat = (owner = userId) =>
    Effect.gen(function* () {
      const chat = yield* writer.CreateChat({
        userId: owner,
        kind: "rp",
        status: "active",
        title: "Functions",
        participants: [],
        greeting: null
      })
      const chatId = chat.id
      const main = chat.currentForkId as ForkId
      const message = (writer: "human" | "model", content: string) =>
        new NewVersion({
          speakerEntityId: null,
          writer,
          content,
          status: "complete",
          macroMode: "verbatim",
          origin: writer === "model" ? "generated" : "user_written"
        })
      const append = (parentSlotId: SlotId | null, kind: "human" | "model" = "model", forkId = main) =>
        writer.AppendMessage({
          userId: owner,
          chatId,
          forkId,
          parentSlotId,
          branch: false,
          version: message(kind, "text"),
          commitDraft: null
        })
      const swipe = (slotId: SlotId, forkId = main) =>
        writer.AddVersion({
          userId: owner,
          slotId,
          forkId,
          version: message("model", "swipe"),
          select: true,
          commitDraft: null
        })
      return { chatId, main, append, swipe }
    })

  /** A running agent rollout writing `versionId`: what the agent loop records before its tools run. */
  const rollout = (
    chat: { chatId: ChatId; main: ForkId },
    at: { slotId: SlotId; versionId: VersionId },
    options: { role?: string; parent?: string; forkId?: ForkId; agent?: string } = {}
  ) =>
    Effect.gen(function* () {
      const rolloutId = uuidv7()
      const forkId = options.forkId ?? chat.main
      yield* fixtureSql(config.dataDir, [
        {
          sql: `INSERT INTO rollouts(id,chat_id,fork_id,kind,status,role,request_class,spawned_by_rollout_id,
              spawned_by_call_id,agent_handle,created_at,updated_at)
            VALUES (?,?,?,'generation','running',?,'interactive',?,?,?,1,1)`,
          params: [
            rolloutId,
            chat.chatId,
            forkId,
            options.role ?? "assistant",
            ...(options.parent === undefined
              ? [null, null, null]
              : [options.parent, `call-${rolloutId}`, options.role!])
          ]
        },
        ...(options.parent === undefined
          ? [
              {
                sql: "UPDATE version_records SET rollout_id = ? WHERE id = ?",
                params: [rolloutId, at.versionId]
              }
            ]
          : [])
      ])
      const as = (toolCallId: string) =>
        agentFunctions({
          userId,
          chatId: chat.chatId,
          forkId,
          slotId: at.slotId,
          versionId: at.versionId,
          rolloutId,
          toolCallId,
          reader,
          writer,
          ...(options.agent === undefined ? {} : { noteAgent: options.agent })
        })
      return { rolloutId, as, change: (change: AgentFunctionChange, id = uuidv7()) => as(id).change(change) }
    })

  const branch = (chatId: ChatId, forkId: ForkId | null = null, slotId?: SlotId) => {
    const at = { userId, chatId, forkId, ...(slotId === undefined ? {} : { slotId }) }
    return {
      names: (status: "active" | "archived" | "removed" = "active") =>
        Effect.map(reader.ListBranchFunctions({ ...at, status }), ({ items }) =>
          items.map((one): readonly [string, string | null] => [one.name, one.revisionId])
        ),
      list: reader.ListBranchFunctions({ ...at, status: "active" }),
      table: (agent = "main") => reader.ReadFunctionTable({ ...at, agent }),
      read: (name: string, revisionId?: string | null) =>
        reader.GetBranchFunction({ ...at, name, ...(revisionId == null ? {} : { revisionId: rev(revisionId) }) }),
      history: (name: string) =>
        Effect.map(reader.ListBranchFunctionHistory({ ...at, name }), ({ items }) =>
          items.map((one) => one.revisionId)
        ),
      load: (functions: Parameters<typeof reader.LoadFunctionSources>[0]["functions"], agent = "main") =>
        reader.LoadFunctionSources({ ...at, agent, functions }),
      change: (change: BranchFunctionChange) => writer.ChangeBranchFunction({ userId, chatId, forkId, change })
    }
  }
  const library = (change: LibraryFunctionChange) =>
    Effect.map(writer.ChangeLibraryFunction({ userId, change }), (one) => one!)
  return { api, writer, reader, userId, newChat, rollout, branch, library }
})

standalone.effect("refuses a new body when no validator is installed", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* outcome(checkChange(save("test"), uuidv7() as UserId)), "FunctionRefused:unavailable")
  })
)

const storageOnly = serverLayer(config).pipe(Layer.provideMerge(Layer.succeed(FunctionBodyCheck)(() => Effect.void)))
layer(storageOnly, { excludeTestServices: true, timeout: "120 seconds" })("stored functions", (it) => {
  it.effect("an agent creates, updates and removes one, each against the revision it read", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const user = yield* chat.append(null, "human")
      const reply = yield* chat.append(user.slotId)
      const run = yield* t.rollout(chat, { slotId: reply.slotId, versionId: reply.version.id })
      const here = t.branch(chat.chatId)

      const first = yield* run.change(save("check"), "c1")
      assert.strictEqual(first.changed.action, "created")
      assert.deepInclude(JSON.parse(first.text), { action: "created", name: "check", previousRevision: null })
      const r1 = first.changed.revisionId!
      assert.strictEqual(yield* outcome(run.change(save("check"))), "FunctionRefused:exists")
      assert.strictEqual(
        yield* outcome(run.change({ _tag: "Remove", name: "gone", expectedRevision: r1 })),
        "FunctionRefused:missing"
      )
      const second = yield* run.change(save("check", r1, "return args.target + 1"))
      const r2 = second.changed.revisionId!
      assert.deepStrictEqual([second.changed.action, second.changed.previousRevisionId], ["updated", r1])

      // The other of two writers that read r1 is refused, and told what is there now.
      const stale = yield* Effect.flip(run.change(save("check", r1, "return 0")))
      assert.instanceOf(stale, FunctionRefused)
      assert.deepInclude(stale, { reason: "stale", currentRevision: r2 })
      // The same definition again makes no revision.
      assert.strictEqual((yield* run.change(save("check", r2, "return args.target + 1"))).changed.action, "unchanged")
      assert.deepStrictEqual(yield* here.history("check"), [r2, r1])

      // A call that ran already answers as it did, and writes nothing.
      const again = yield* run.change(save("check"), "c1")
      assert.deepStrictEqual(again, { ...first, replayed: true })
      assert.deepStrictEqual(yield* here.names(), [["check", r2]])

      const removed = yield* run.change({ _tag: "Remove", name: "check", expectedRevision: r2 })
      assert.isNull(removed.changed.binding)
      assert.deepStrictEqual(yield* here.names(), [])
      assert.deepStrictEqual(yield* here.names("removed"), [["check", r2]])
      assert.strictEqual(yield* outcome(here.read("check")), "NotFound")
      assert.strictEqual((yield* here.read("check", r1)).definition.body, "return args.target")
      // Restoring reuses the revision; a new function of the name goes on with its history.
      const restored = yield* run.change({ _tag: "Restore", name: "check", revisionId: r1, expectedRevision: null })
      assert.deepStrictEqual([restored.changed.action, restored.changed.revisionId], ["restored", r1])
      yield* run.change({ _tag: "Remove", name: "check", expectedRevision: r1 })
      const recreated = yield* run.change(save("check", null, "return 3"))
      const source = yield* here.read("check")
      assert.strictEqual(source.revision.parentRevisionId, r1)
      assert.deepStrictEqual(yield* here.history("check"), [recreated.changed.revisionId, r1, r2])
    })
  )

  it.effect("a swipe takes a reply's changes back, and its own run still sees them", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const here = t.branch(chat.chatId)
      const user = yield* chat.append(null, "human")
      const kept = yield* here.change(save("base"))
      const reply = yield* chat.append(user.slotId)
      const run = yield* t.rollout(chat, { slotId: reply.slotId, versionId: reply.version.id })
      const made = yield* run.change(save("check"))
      const edited = yield* run.change(save("base", kept.revisionId, "return 'changed'"))
      const table = yield* run.as("t").table()
      assert.deepStrictEqual(
        table.map((one) => one.name),
        ["base", "check"]
      )

      const other = yield* chat.swipe(reply.slotId)
      assert.deepStrictEqual(yield* here.names(), [["base", kept.revisionId]])
      assert.deepStrictEqual(yield* here.history("base"), [kept.revisionId])
      assert.strictEqual(yield* outcome(here.read("base", edited.changed.revisionId)), "NotFound")
      // The first swipe's run goes on with its own; the second's never sees them.
      assert.deepStrictEqual(yield* run.as("t").table(), table)
      assert.lengthOf(yield* run.as("t").load(table), 2)
      const second = yield* t.rollout(chat, { slotId: reply.slotId, versionId: other.id })
      assert.deepStrictEqual(
        (yield* second.as("t").table()).map((one) => one.revisionId),
        [kept.revisionId]
      )
      assert.strictEqual(yield* outcome(second.as("t").load(table)), "FunctionRefused:unavailable")
      yield* second.change(save("check", null, "return 'second'"))

      yield* t.api.SelectVersion({
        slotId: reply.slotId,
        versionId: reply.version.id,
        expectedVersionId: other.id
      })
      assert.deepStrictEqual(yield* here.names(), [
        ["base", edited.changed.revisionId],
        ["check", made.changed.revisionId]
      ])
      // An earlier position reads as it stood then.
      assert.deepStrictEqual(yield* t.branch(chat.chatId, null, user.slotId).names(), [["base", kept.revisionId]])
    })
  )

  it.effect("a later user function is visible when swiping the last message only", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const here = t.branch(chat.chatId)
      yield* here.change(save("base"))
      const first = yield* chat.append(null)
      const last = yield* chat.append(first.slotId)
      yield* here.change(save("later"))
      const names = (slotId: SlotId) =>
        Effect.gen(function* () {
          const version = yield* chat.swipe(slotId)
          const run = yield* t.rollout(chat, { slotId, versionId: version.id })
          return (yield* run.as("read").table()).map((row) => row.name)
        })
      assert.deepStrictEqual(yield* names(first.slotId), ["base"])
      assert.deepStrictEqual(yield* names(last.slotId), ["base", "later"])
    })
  )

  it.effect("forks go their own ways from the functions they share", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const user = yield* chat.append(null, "human")
      const made = yield* t.branch(chat.chatId, chat.main).change(save("check"))
      const r1 = made.revisionId!
      const { fork } = yield* t.writer.CreateFork({
        userId: t.userId,
        chatId: chat.chatId,
        fromForkId: chat.main,
        atSlotId: user.slotId
      })
      const main = t.branch(chat.chatId, chat.main)
      const side = t.branch(chat.chatId, fork.id)
      const mainEdit = yield* main.change(save("check", r1, "return 'main'"))
      // The fork still has r1, so r1 is what its change must name.
      assert.strictEqual(yield* outcome(side.change(save("check", mainEdit.revisionId, "x"))), "FunctionRefused:stale")
      const sideEdit = yield* side.change(save("check", r1, "return 'side'"))
      yield* side.change(save("only_side"))
      assert.deepStrictEqual(yield* main.names(), [["check", mainEdit.revisionId]])
      assert.deepStrictEqual(yield* main.history("check"), [mainEdit.revisionId, r1])
      assert.deepStrictEqual(yield* side.history("check"), [sideEdit.revisionId, r1])
      // Neither can restore or load what only the other has had.
      const foreign = { name: "check", revisionId: mainEdit.revisionId!, expectedRevision: sideEdit.revisionId }
      assert.strictEqual(yield* outcome(side.change({ _tag: "Restore", ...foreign })), "NotFound")
      const [bound] = yield* main.table()
      assert.strictEqual(yield* outcome(side.load([bound!])), "FunctionRefused:unavailable")
    })
  )

  it.effect("a run keeps the revision it froze, until the name is taken away", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const user = yield* chat.append(null, "human")
      const here = t.branch(chat.chatId)
      const made = yield* here.change(save("check", null, "return 1"))
      const reply = yield* chat.append(user.slotId)
      const run = yield* t.rollout(chat, { slotId: reply.slotId, versionId: reply.version.id })
      let table = yield* run.as("t").table()

      // Another agent's or the user's revision waits for a fresh run; the run's own is in its next table.
      const newer = yield* here.change(save("check", made.revisionId, "return 2"))
      assert.strictEqual((yield* run.as("t").load(table))[0]!.body, "return 1")
      const own = yield* run.change(save("extra"))
      table = advanceFunctionTable(table, own.changed)
      assert.deepStrictEqual(
        (yield* run.as("t").load(table)).map(({ function: one, body }) => [one.name, body]),
        [
          ["check", "return 1"],
          ["extra", "return args.target"]
        ]
      )
      yield* here.change({ _tag: "Archive", name: "check", archived: true, expectedRevision: newer.revisionId! })
      const refused = yield* Effect.flip(run.as("t").load(table))
      assert.deepInclude(refused, { _tag: "FunctionRefused", reason: "unavailable" })
      assert.deepStrictEqual(yield* here.names("archived"), [["check", newer.revisionId]])
      // Archived, the name stays taken, and is changed only once it's back.
      assert.strictEqual(yield* outcome(here.change(save("check"))), "FunctionRefused:exists")
      assert.strictEqual(
        yield* outcome(here.change(save("check", newer.revisionId, "return 3"))),
        "FunctionRefused:archived"
      )
      yield* here.change({ _tag: "Archive", name: "check", archived: false, expectedRevision: newer.revisionId! })
      assert.lengthOf(yield* run.as("t").load(table), 2)
    })
  )

  it.effect("only a running reply's own agents write, and a story's helper never does", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const user = yield* chat.append(null, "human")
      const reply = yield* chat.append(user.slotId)
      const at = { slotId: reply.slotId, versionId: reply.version.id }
      const run = yield* t.rollout(chat, at)
      const made = yield* run.change(save("check"))
      const stage = yield* t.rollout(chat, at, { role: "sidecar", parent: run.rolloutId, agent: "wf/scout" })
      assert.strictEqual((yield* stage.change(save("from_stage"))).changed.action, "created")
      const helper = yield* t.rollout(chat, at, { role: "subagent", parent: run.rolloutId })
      assert.strictEqual(yield* outcome(helper.change(save("other"))), "FunctionRefused:read_only")
      assert.strictEqual(
        yield* outcome(helper.change({ _tag: "Remove", name: "check", expectedRevision: made.changed.revisionId! })),
        "FunctionRefused:read_only"
      )
      assert.lengthOf(yield* helper.as("t").table(), 2)

      // The library is a workshop's: a story's agent neither reads nor writes it.
      const library = run.as("lib").library
      assert.strictEqual(yield* outcome(library.list({ status: "active" })), "FunctionRefused:read_only")
      assert.strictEqual(yield* outcome(library.change({ _tag: "Create", definition: define("global") })), "NotFound")

      // The state writes anything else uses can't skip the check of the revision.
      const event = {
        key: "function.remove" as const,
        value: { name: "check" }
      }
      const generic = { userId: t.userId, chatId: chat.chatId, slotId: reply.slotId, forkId: chat.main }
      assert.strictEqual(
        yield* outcome(t.writer.AddStateEvent({ ...generic, versionId: null, scope: null, data: event })),
        "NotFound"
      )
      assert.strictEqual(yield* outcome(t.writer.AddStateEvents({ ...generic, data: [event] })), "NotFound")
      assert.strictEqual(
        yield* outcome(
          t.writer.ApplyRolloutEffect({
            userId: t.userId,
            rolloutId: run.rolloutId,
            toolCallId: "raw",
            events: [event],
            result: "ok"
          })
        ),
        "NotFound"
      )
      yield* fixtureSql(config.dataDir, [
        { sql: "UPDATE rollouts SET status = 'completed' WHERE id = ?", params: [run.rolloutId] }
      ])
      assert.strictEqual(yield* outcome(run.change(save("late"))), "NotFound")
    })
  )

  it.effect("the library keeps revisions, names and an archive of its own", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const made = yield* t.library({ _tag: "Create", definition: define("lib_a", "return 1") })
      const { functionId } = made
      assert.strictEqual(
        yield* outcome(t.library({ _tag: "Create", definition: define("lib_a") })),
        "FunctionRefused:exists"
      )
      const revised = yield* t.library({
        _tag: "Revise",
        functionId,
        definition: define("lib_b", "return 2"),
        expectedRevision: made.revisionId
      })
      assert.strictEqual(revised.name, "lib_b")
      const stale = {
        _tag: "Revise",
        functionId,
        definition: define("lib_b"),
        expectedRevision: made.revisionId
      } as const
      assert.strictEqual(yield* outcome(t.library(stale)), "FunctionRefused:stale")
      const copy = yield* t.library({ _tag: "Duplicate", functionId, revisionId: made.revisionId, name: "lib_copy" })
      const copied = yield* t.reader.GetLibraryFunction({ userId: t.userId, functionId: copy.functionId })
      assert.strictEqual(copied.source.definition.body, "return 1")
      assert.strictEqual(copied.source.revision.copiedFromRevisionId, made.revisionId)

      const back = yield* t.library({
        _tag: "RestoreRevision",
        functionId,
        revisionId: made.revisionId,
        expectedRevision: revised.revisionId
      })
      assert.deepStrictEqual([back.name, back.revisionId], ["lib_a", made.revisionId])
      const history = yield* t.reader.ListLibraryFunctionHistory({ userId: t.userId, functionId })
      assert.deepStrictEqual(
        history.items.map((one) => [one.revisionId, one.current]),
        [
          [revised.revisionId, false],
          [made.revisionId, true]
        ]
      )
      const names = (status: "active" | "archived" | "deleted") =>
        Effect.map(t.reader.ListLibraryFunctions({ userId: t.userId, status, query: "lib_a" }), ({ items }) =>
          items.map((one) => one.name).filter((name) => name === "lib_a")
        )
      const expectedRevision = back.revisionId
      yield* t.library({ _tag: "SetArchived", functionId, archived: true, expectedRevision })
      assert.deepStrictEqual([yield* names("active"), yield* names("archived")], [[], ["lib_a"]])
      assert.strictEqual(yield* outcome(t.library({ _tag: "Purge", functionId })), "FunctionRefused:invalid")
      yield* t.library({ _tag: "Delete", functionId, expectedRevision })
      assert.deepStrictEqual(yield* names("deleted"), ["lib_a"])
      // Its name is free meanwhile, and in the way when it comes back.
      const taker = yield* t.library({ _tag: "Create", definition: define("lib_a") })
      assert.strictEqual(yield* outcome(t.library({ _tag: "Undelete", functionId })), "FunctionRefused:exists")
      yield* t.library({ _tag: "Delete", functionId: taker.functionId, expectedRevision: taker.revisionId })
      yield* t.library({ _tag: "Undelete", functionId })
      assert.deepStrictEqual(yield* names("archived"), ["lib_a"])
    })
  )

  it.effect("two stories attach one library function, each at its own pinned revision", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chats = [yield* t.newChat(), yield* t.newChat()]
      for (const chat of chats) yield* chat.append(null, "human")
      const [one, two] = chats.map((chat) => t.branch(chat.chatId))
      const v1 = yield* t.library({ _tag: "Create", definition: define("shared", "return 1") })
      const pin = (revisionId: string, expected: string | null = null, agent: string | null = null, alias = "check") =>
        ({
          _tag: "Attach",
          alias,
          functionId: v1.functionId,
          revisionId: rev(revisionId),
          agent,
          expectedRevision: expected as FunctionRevisionId | null
        }) satisfies BranchFunctionChange
      yield* one!.change(pin(v1.revisionId))
      yield* two!.change(pin(v1.revisionId))
      const v2 = yield* t.library({
        _tag: "Revise",
        functionId: v1.functionId,
        definition: define("shared", "return 2"),
        expectedRevision: v1.revisionId
      })
      const [entry] = (yield* one!.list).items
      assert.deepInclude(entry, {
        name: "check",
        source: "attached",
        revisionId: v1.revisionId,
        updateAvailable: true
      })
      assert.strictEqual(yield* outcome(two!.change(pin(v2.revisionId))), "FunctionRefused:exists")
      yield* two!.change(pin(v2.revisionId, v1.revisionId))
      const bodyOf = (branch: typeof one) =>
        Effect.flatMap(branch!.table(), (table) => Effect.map(branch!.load(table), (all) => all.map((x) => x.body)))
      assert.deepStrictEqual([yield* bodyOf(one), yield* bodyOf(two)], [["return 1"], ["return 2"]])

      // A local function can't take an attachment's name, nor an attachment a local one's.
      assert.strictEqual(yield* outcome(one!.change(save("check"))), "FunctionRefused:name_conflict")
      yield* one!.change(save("mine"))
      const over = pin(v1.revisionId, null, null, "mine")
      assert.strictEqual(yield* outcome(one!.change(over)), "FunctionRefused:name_conflict")
      const scoped = pin(v1.revisionId, null, "wf/scout")
      assert.strictEqual(yield* outcome(one!.change(scoped)), "FunctionRefused:name_conflict")

      // Deleting the original takes it from both; bringing it back returns each story's own pin.
      yield* t.library({ _tag: "Delete", functionId: v1.functionId, expectedRevision: v2.revisionId })
      assert.strictEqual((yield* one!.list).items.find((x) => x.name === "check")?.blocked, "deleted")
      assert.deepStrictEqual(yield* bodyOf(two), [])
      yield* t.library({ _tag: "Undelete", functionId: v1.functionId })
      assert.deepStrictEqual(yield* bodyOf(two), ["return 2"])
      yield* two!.change({ _tag: "Detach", alias: "check", agent: null, expectedRevision: v2.revisionId })
      assert.deepStrictEqual(yield* two!.table(), [])
      // Erased for good, it leaves the story's list, and the name is free again.
      yield* t.library({ _tag: "Delete", functionId: v1.functionId, expectedRevision: v2.revisionId })
      assert.isNull(yield* t.library({ _tag: "Purge", functionId: v1.functionId }))
      assert.deepStrictEqual(
        (yield* one!.list).items.map((x) => x.name),
        ["mine"]
      )
      assert.strictEqual((yield* one!.change(save("check"))).action, "created")
    })
  )

  it.effect("an attachment for one agent is only that agent's, and says what it can't reach", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      yield* chat.append(null, "human")
      const here = t.branch(chat.chatId)
      const made = yield* t.library({
        _tag: "Create",
        definition: define("scoped", "return await fn.helper({}) + (await tools.roll_dice({})).data.total")
      })
      yield* here.change({
        _tag: "Attach",
        alias: "scoped",
        functionId: made.functionId,
        revisionId: made.revisionId,
        agent: "wf/scout",
        expectedRevision: null
      })
      assert.deepStrictEqual(yield* here.table("main"), [])
      const table = yield* here.table("wf/scout")
      assert.deepStrictEqual(table[0]?.uses, { tools: ["roll_dice"], functions: ["helper"] })
      assert.strictEqual(yield* outcome(here.load(table, "main")), "FunctionRefused:unavailable")
      assert.deepStrictEqual((yield* here.list).items[0]?.unresolved, ["fn.helper"])
      yield* here.change(save("helper"))
      assert.deepStrictEqual((yield* here.list).items.find((one) => one.name === "scoped")?.unresolved, [])
    })
  )

  it.effect("one alias attached for several stages reads each at its own revision", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      yield* chat.append(null, "human")
      const here = t.branch(chat.chatId)
      const v1 = yield* t.library({ _tag: "Create", definition: define("staged", "return 1") })
      const { functionId } = v1
      const revise = (body: string, expectedRevision: FunctionRevisionId) =>
        t.library({ _tag: "Revise", functionId, definition: define("staged", body), expectedRevision })
      const v2 = yield* revise("return 2", v1.revisionId)
      const v3 = yield* revise("return 3", v2.revisionId)
      const attach = (agent: string, revisionId: FunctionRevisionId, expectedRevision: string | null = null) =>
        here.change({
          _tag: "Attach",
          alias: "roll",
          functionId,
          revisionId,
          agent,
          expectedRevision: rev(expectedRevision)
        })
      yield* attach("wf/scout", v1.revisionId)
      yield* attach("wf/editor", v2.revisionId)
      const read = (revisionId?: string, agent?: string) =>
        Effect.map(
          t.reader.GetBranchFunction({
            userId: t.userId,
            chatId: chat.chatId,
            forkId: null,
            name: "roll",
            ...(agent === undefined ? {} : { agent }),
            ...(revisionId === undefined ? {} : { revisionId: rev(revisionId) })
          }),
          (one) => one.definition.body
        )
      assert.deepStrictEqual([yield* read(v1.revisionId), yield* read(v2.revisionId)], ["return 1", "return 2"])
      // An agent reads its own stage's, and nobody one that isn't attached.
      assert.strictEqual(yield* read(undefined, "wf/editor"), "return 2")
      assert.strictEqual(yield* outcome(read(v1.revisionId, "wf/editor")), "NotFound")
      assert.strictEqual(yield* outcome(read(v2.revisionId, "main")), "NotFound")
      assert.strictEqual(yield* outcome(read(v3.revisionId)), "NotFound")

      // A run loads what its stage was given: not another stage's pin, nor one never made.
      const [frozen] = yield* here.table("wf/scout")
      const load = (revisionId: string) => here.load([{ ...frozen!, revisionId: rev(revisionId) }], "wf/scout")
      const refused = "FunctionRefused:unavailable"
      assert.strictEqual(yield* outcome(load(v2.revisionId)), refused)
      assert.strictEqual(yield* outcome(load(v3.revisionId)), refused)
      // Its pin moved, the frozen one still runs; detached and attached again, only the new one does.
      yield* attach("wf/scout", v3.revisionId, v1.revisionId)
      assert.strictEqual((yield* load(v1.revisionId))[0]?.body, "return 1")
      assert.strictEqual((yield* load(v3.revisionId))[0]?.body, "return 3")
      yield* here.change({ _tag: "Detach", alias: "roll", agent: "wf/scout", expectedRevision: v3.revisionId })
      assert.strictEqual(yield* outcome(load(v1.revisionId)), refused)
      yield* attach("wf/scout", v2.revisionId)
      assert.strictEqual(yield* outcome(load(v1.revisionId)), refused)
      assert.strictEqual((yield* load(v2.revisionId))[0]?.body, "return 2")
    })
  )

  it.effect("a function taken away and made again doesn't bring back what a run froze", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      yield* chat.append(null, "human")
      const here = t.branch(chat.chatId)
      const refused = "FunctionRefused:unavailable"
      const r1 = (yield* here.change(save("check", null, "return 1"))).revisionId!
      const frozen = yield* here.table()
      const r2 = (yield* here.change(save("check", r1, "return 2"))).revisionId!
      assert.strictEqual((yield* here.load(frozen))[0]?.body, "return 1")
      yield* here.change({ _tag: "Remove", name: "check", expectedRevision: r2 })
      assert.strictEqual(yield* outcome(here.load(frozen)), refused)
      const r3 = (yield* here.change(save("check", null, "return 3"))).revisionId!
      assert.strictEqual(yield* outcome(here.load(frozen)), refused)
      assert.strictEqual((yield* here.load(yield* here.table()))[0]?.body, "return 3")
      // The branch's history has them all, and r1 runs again only once it is put back.
      assert.deepStrictEqual(yield* here.history("check"), [r3, r2, r1])
      yield* here.change({ _tag: "Remove", name: "check", expectedRevision: r3 })
      yield* here.change({ _tag: "Restore", name: "check", revisionId: r2, expectedRevision: null })
      assert.strictEqual(yield* outcome(here.load(frozen)), refused)
      yield* here.change({ _tag: "Restore", name: "check", revisionId: r1, expectedRevision: r2 })
      assert.lengthOf(yield* here.load(frozen), 1)
    })
  )

  it.effect("the user's change of what a swipe made stays with that swipe", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const here = t.branch(chat.chatId)
      const user = yield* chat.append(null, "human")
      const base = yield* here.change(save("base"))
      const gone = yield* here.change(save("gone"))
      const reply = yield* chat.append(user.slotId)
      const run = yield* t.rollout(chat, { slotId: reply.slotId, versionId: reply.version.id })
      const made = yield* run.change(save("check"))
      const agents = yield* run.change(save("base", base.revisionId, "return 'agent'"))
      yield* run.change({ _tag: "Remove", name: "gone", expectedRevision: gone.revisionId! })
      const edited = yield* here.change(save("check", made.changed.revisionId, "return 'user'"))
      const mine = yield* here.change(save("base", agents.changed.revisionId, "return 'user'"))
      const back = yield* here.change({
        _tag: "Restore",
        name: "gone",
        revisionId: gone.revisionId!,
        expectedRevision: null
      })
      const added = yield* here.change(save("added"))
      const first: Array<readonly [string, string | null]> = [
        ["added", added.revisionId],
        ["base", mine.revisionId],
        ["check", edited.revisionId],
        ["gone", back.revisionId]
      ]
      assert.deepStrictEqual(yield* here.names(), first)

      // The other swipe has the story's own functions, and what the user added at this message.
      const other = yield* chat.swipe(reply.slotId)
      const second: Array<readonly [string, string | null]> = [
        ["added", added.revisionId],
        ["base", base.revisionId],
        ["gone", gone.revisionId]
      ]
      assert.deepStrictEqual(yield* here.names(), second)
      assert.deepStrictEqual(yield* here.names("removed"), [])
      assert.strictEqual(yield* outcome(here.read("check", edited.revisionId)), "NotFound")
      // The first swipe keeps the changes made to it, and further ones stay with it too.
      const select = (versionId: VersionId, expectedVersionId: VersionId) =>
        t.api.SelectVersion({ slotId: reply.slotId, versionId, expectedVersionId })
      yield* select(reply.version.id, other.id)
      assert.deepStrictEqual(yield* here.names(), first)
      yield* here.change({ _tag: "Archive", name: "check", archived: true, expectedRevision: edited.revisionId! })
      yield* here.change({ _tag: "Remove", name: "base", expectedRevision: mine.revisionId! })
      yield* here.change({ _tag: "Remove", name: "added", expectedRevision: added.revisionId! })
      yield* select(other.id, reply.version.id)
      assert.deepStrictEqual(yield* here.names(), second.slice(1))
      assert.deepStrictEqual(yield* here.names("archived"), [])
    })
  )

  it.effect("deleting for good erases the revisions nothing left can reach, and no others", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const here = t.branch(chat.chatId)
      const { userId } = t
      const stored = Effect.map(
        fixtureSql(config.dataDir, [
          {
            sql: `SELECT r.id FROM js_function_revisions r JOIN js_functions f ON f.id = r.function_id
              WHERE f.chat_id = ?`,
            params: [chat.chatId]
          },
          { sql: "SELECT name FROM js_functions WHERE chat_id = ?", params: [chat.chatId] }
        ]),
        ([rows, names]) => ({
          revisions: rows!.map((row) => row["id"] as string),
          names: names!.map((row) => row["name"] as string).sort()
        })
      )
      const user = yield* chat.append(null, "human")
      const base = (yield* here.change(save("base"))).revisionId!
      const reply = yield* chat.append(user.slotId)
      const run = yield* t.rollout(chat, { slotId: reply.slotId, versionId: reply.version.id })
      const swiped = (yield* run.change(save("base", base, "return 'swipe'"))).changed.revisionId!
      const own = (yield* run.change(save("own"))).changed.revisionId!
      const mine = (yield* here.change(save("own", own, "return 'user'"))).revisionId!
      const published = yield* t.library({
        _tag: "Publish",
        chatId: chat.chatId,
        forkId: null,
        name: "own",
        revisionId: own,
        as: "kept_copy"
      })

      // Another swipe is written, and the first goes to the bin: all of it can still come back.
      const other = yield* chat.swipe(reply.slotId)
      const again = yield* t.rollout(chat, { slotId: reply.slotId, versionId: other.id })
      const kept = (yield* again.change(save("other"))).changed.revisionId!
      const swipe = yield* t.writer.DeleteVersion({ userId, versionId: reply.version.id, forkId: chat.main })
      assert.sameMembers((yield* stored).revisions, [base, swiped, own, mine, kept])
      yield* t.writer.PurgeBinItem({ userId, itemId: swipe.id })
      assert.deepStrictEqual(yield* stored, { revisions: [base, kept], names: ["base", "other"] })
      assert.deepStrictEqual(yield* here.names(), [
        ["base", base],
        ["other", kept]
      ])
      // The published copy is the library's own; only its link back is gone.
      const { source } = yield* t.reader.GetLibraryFunction({ userId, functionId: published.functionId })
      assert.strictEqual(source.definition.body, "return args.target")
      assert.isNull(source.revision.copiedFromRevisionId)

      // A fork goes on from a function that the branch it left then changes.
      const { fork } = yield* t.writer.CreateFork({
        userId,
        chatId: chat.chatId,
        fromForkId: chat.main,
        atSlotId: reply.slotId
      })
      const side = t.branch(chat.chatId, fork.id)
      const main = t.branch(chat.chatId, chat.main)
      const mainEdit = (yield* main.change(save("base", base, "return 'main'"))).revisionId!
      const last = yield* chat.append(reply.slotId, "human")
      const mainOnly = (yield* main.change(save("main_only"))).revisionId!
      const sideEdit = (yield* side.change(save("base", base, "return 'side'"))).revisionId!
      const message = yield* t.writer.DeleteMessage({ userId, slotId: last.slotId, forkId: chat.main })
      yield* t.writer.PurgeBinItem({ userId, itemId: message.id })
      assert.sameMembers((yield* stored).revisions, [base, kept, mainEdit, sideEdit])
      assert.notInclude((yield* stored).revisions, mainOnly)

      const branch = yield* t.writer.DeleteFork({ userId, forkId: chat.main })
      assert.include((yield* stored).revisions, mainEdit)
      yield* t.writer.PurgeBinItem({ userId, itemId: branch.id })
      assert.sameMembers((yield* stored).revisions, [base, kept, sideEdit])
      assert.deepStrictEqual(yield* side.history("base"), [sideEdit, base])
      assert.deepStrictEqual(yield* side.names(), [
        ["base", sideEdit],
        ["other", kept]
      ])
    })
  )

  it.effect("a purged function leaves its alias empty wherever the branch's state is read", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const user = yield* chat.append(null, "human")
      const here = t.branch(chat.chatId)
      const a = yield* t.library({ _tag: "Create", definition: define("pin_a") })
      const b = yield* t.library({ _tag: "Create", definition: define("pin_b") })
      const attach = (one: typeof a, expectedRevision: FunctionRevisionId | null) =>
        here.change({
          _tag: "Attach",
          alias: "check",
          functionId: one.functionId,
          revisionId: one.revisionId,
          agent: null,
          expectedRevision
        })
      const uses = (one: typeof a) =>
        t.reader.CountFunctionAttachments({ userId: t.userId, functionId: one.functionId })
      yield* attach(a, null)
      assert.deepStrictEqual(yield* uses(a), { chats: 1, branches: 1 })
      yield* attach(b, a.revisionId)
      const { fork } = yield* t.writer.CreateFork({
        userId: t.userId,
        chatId: chat.chatId,
        fromForkId: chat.main,
        atSlotId: user.slotId
      })
      // What is attached now counts, not what once was.
      assert.deepStrictEqual(
        [yield* uses(a), yield* uses(b)],
        [
          { chats: 0, branches: 0 },
          { chats: 1, branches: 2 }
        ]
      )
      yield* t
        .branch(chat.chatId, fork.id)
        .change({ _tag: "Detach", alias: "check", agent: null, expectedRevision: b.revisionId })
      assert.deepStrictEqual(yield* uses(b), { chats: 1, branches: 1 })

      yield* t.library({ _tag: "Delete", functionId: b.functionId, expectedRevision: b.revisionId })
      yield* t.library({ _tag: "Purge", functionId: b.functionId })
      const state = foldState(
        yield* t.reader.StateEventsAt({
          userId: t.userId,
          chatId: chat.chatId,
          forkId: chat.main,
          slotId: user.slotId
        })
      )
      assert.isUndefined(state.functionAttachments)
      const main = t.branch(chat.chatId, chat.main)
      assert.deepStrictEqual((yield* main.list).items, [])
      assert.strictEqual((yield* main.change(save("check"))).action, "created")
    })
  )

  it.effect("a story's function is published as a copy the story doesn't follow", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      yield* chat.append(null, "human")
      const here = t.branch(chat.chatId)
      const local = yield* here.change(save("tally", null, "return 'v1'"))
      const publish = (
        revisionId: string | null,
        into?: { functionId: FunctionId; expectedRevision: FunctionRevisionId }
      ) =>
        t.library({
          _tag: "Publish",
          chatId: chat.chatId,
          forkId: null,
          name: "tally",
          revisionId: rev(revisionId),
          as: "tally_shared",
          ...(into === undefined ? {} : { into })
        })
      const published = yield* publish(local.revisionId)
      const newer = yield* here.change(save("tally", local.revisionId, "return 'v2'"))
      const { source } = yield* t.reader.GetLibraryFunction({ userId: t.userId, functionId: published.functionId })
      assert.deepStrictEqual([source.definition.name, source.definition.body], ["tally_shared", "return 'v1'"])
      const updated = yield* publish(newer.revisionId, {
        functionId: published.functionId,
        expectedRevision: published.revisionId
      })
      assert.notStrictEqual(updated.revisionId, published.revisionId)
      assert.deepStrictEqual(yield* here.names(), [["tally", newer.revisionId]])
    })
  )

  it.effect("another account finds none of it", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const user = yield* chat.append(null, "human")
      const reply = yield* chat.append(user.slotId)
      const run = yield* t.rollout(chat, { slotId: reply.slotId, versionId: reply.version.id })
      const local = yield* run.change(save("check"))
      const shared = yield* t.library({ _tag: "Create", definition: define("private_one") })
      const other = `u-${uuidv7()}` as UserId
      yield* fixtureSql(config.dataDir, [
        {
          sql: "INSERT INTO users (id, handle, display_name, role, created_at) VALUES (?, ?, 'Other', 'user', 1)",
          params: [other, other]
        }
      ])
      const theirs = yield* t.newChat(other)
      yield* theirs.append(null, "human")
      const mine = { userId: other, chatId: chat.chatId, forkId: null }
      const own = { userId: other, chatId: theirs.chatId, forkId: null }
      const { functionId, revisionId } = shared
      const attach = {
        _tag: "Attach",
        alias: "x",
        functionId,
        revisionId,
        agent: null,
        expectedRevision: null
      } as const
      const refused = [
        t.reader.ListBranchFunctions({ ...mine, status: "active" }),
        t.reader.ListBranchFunctions({ ...mine, status: "any", names: ["check"] }),
        t.reader.GetBranchFunction({ ...mine, name: "check" }),
        t.reader.ListBranchFunctionHistory({ ...mine, name: "check" }),
        t.reader.ReadFunctionTable({ ...mine, agent: "main" }),
        t.reader.LoadFunctionSources({ ...mine, agent: "main", functions: [] }),
        t.reader.GetLibraryFunction({ userId: other, functionId }),
        t.reader.ListLibraryFunctionHistory({ userId: other, functionId }),
        t.writer.ChangeBranchFunction({ ...mine, change: save("x") }),
        t.writer.ChangeBranchFunction({ ...own, change: attach }),
        t.writer.ApplyFunctionEffect({ userId: other, rolloutId: run.rolloutId, toolCallId: "x", change: save("x") }),
        t.writer.ChangeLibraryFunction({
          userId: other,
          change: { _tag: "Delete", functionId, expectedRevision: revisionId }
        }),
        t.writer.ChangeLibraryFunction({
          userId: other,
          change: { _tag: "Duplicate", functionId, revisionId, name: "stolen" }
        }),
        t.writer.ChangeLibraryFunction({
          userId: other,
          change: {
            _tag: "Publish",
            chatId: chat.chatId,
            forkId: null,
            name: "check",
            revisionId: local.changed.revisionId!,
            as: "stolen"
          }
        })
      ]
      for (const attempt of refused)
        assert.strictEqual(yield* outcome(attempt as Effect.Effect<unknown, unknown>), "NotFound")
      // Nor can a story's own function be attached as if it were the library's.
      const disguised = {
        ...attach,
        functionId: local.changed.binding!.functionId,
        revisionId: local.changed.revisionId!
      }
      assert.strictEqual(yield* outcome(t.branch(chat.chatId).change(disguised)), "NotFound")
      assert.strictEqual((yield* t.reader.ListLibraryFunctions({ userId: other, status: "active" })).total, 0)
    })
  )

  it.effect("a workshop's agent writes the library under its permission, and Undo puts it back", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.api.CreateWorkshop({ grants: OPEN_LIBRARY })
      const rolloutId = uuidv7()
      yield* fixtureSql(config.dataDir, [
        {
          sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at)
            VALUES (?,?,'workshop','running','assistant','interactive',1,1)`,
          params: [rolloutId, chat.id]
        }
      ])
      const change = (
        toolCallId: string,
        change: Parameters<typeof t.writer.AgentChangeLibraryFunction>[0]["change"]
      ) => t.writer.AgentChangeLibraryFunction({ userId: t.userId, rolloutId, toolCallId, change })
      const grant = (mode: "off" | "ask" | "allow") =>
        t.api.SetWorkshopGrant({ chatId: chat.id, capability: "library.write", mode })
      const create = { _tag: "Create", definition: define("crafted", "return 1") } as const
      for (const mode of ["off", "ask"] as const) {
        yield* grant(mode)
        assert.strictEqual(yield* outcome(change("no", create)), "EffectUndoRefused")
      }
      yield* grant("allow")
      const made = JSON.parse(yield* change("c1", create)) as { id: FunctionId; revision: FunctionRevisionId }
      assert.deepStrictEqual(JSON.parse(yield* change("c1", create)), made)
      const { id: functionId } = made
      yield* change("c2", {
        _tag: "Revise",
        functionId,
        definition: define("crafted", "return 2"),
        expectedRevision: made.revision
      })
      const standing = Effect.map(
        t.reader.GetLibraryFunction({ userId: t.userId, functionId }),
        ({ function: one, source }) => [one.deletedAt !== null, source.definition.body]
      )
      assert.deepStrictEqual(yield* standing, [false, "return 2"])
      const effects = yield* t.api.ListRolloutEffects({ chatId: chat.id })
      assert.deepStrictEqual(
        effects.map((one) => one.kind),
        ["function.change", "function.change"]
      )
      const undone = yield* t.writer.UndoRolloutEffects({ userId: t.userId, chatId: chat.id, rolloutId })
      assert.deepStrictEqual([undone.undone.length, undone.refused], [2, []])
      assert.deepStrictEqual(yield* standing, [true, "return 1"])

      // One changed since is left as it is.
      const next = JSON.parse(yield* change("c3", { _tag: "Create", definition: define("crafted_2") })) as typeof made
      yield* t.library({
        _tag: "Revise",
        functionId: next.id,
        definition: define("crafted_2", "return 'user'"),
        expectedRevision: next.revision
      })
      const undo = t.writer.UndoRolloutEffect({ userId: t.userId, rolloutId, toolCallId: "c3", seq: 0 })
      assert.strictEqual(yield* outcome(undo), "EffectUndoRefused")
    })
  )

  it.effect("a run's own changes to one function carry into the next turn, and a user's change doesn't", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const turn = (name: string) =>
        Effect.gen(function* () {
          const chat = yield* t.api.CreateWorkshop({ grants: OPEN_LIBRARY })
          const rolloutId = uuidv7()
          const { version } = yield* t.writer.AppendMessage({
            userId: t.userId,
            chatId: chat.id,
            forkId: chat.currentForkId,
            parentSlotId: chat.activeLeafSlotId,
            branch: false,
            version: new NewVersion({
              speakerEntityId: null,
              writer: "model",
              content: "Done.",
              status: "complete",
              macroMode: "verbatim",
              origin: "generated"
            }),
            commitDraft: null
          })
          yield* fixtureSql(config.dataDir, [
            {
              sql: `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at)
                VALUES (?,?,'workshop','running','assistant','interactive',1,1)`,
              params: [rolloutId, chat.id]
            },
            {
              sql: `INSERT INTO rollout_payloads(rollout_id, context_snapshot_json, transcript_json)
                VALUES (?, '{"continuity":true}', '[]')`,
              params: [rolloutId]
            },
            { sql: "UPDATE version_records SET rollout_id = ? WHERE id = ?", params: [rolloutId, version.id] }
          ])
          let calls = 0
          const change = (change: Parameters<typeof t.writer.AgentChangeLibraryFunction>[0]["change"]) =>
            Effect.map(
              t.writer.AgentChangeLibraryFunction({
                userId: t.userId,
                rolloutId,
                // Falling names: only the time they ran at can put them in order.
                toolCallId: `c${9 - calls++}`,
                change
              }),
              (text) => JSON.parse(text) as { id: FunctionId; revision: FunctionRevisionId }
            )
          const { id: functionId, revision } = yield* change({ _tag: "Create", definition: define(name, "return 0") })
          const revise = (n: number, expectedRevision: FunctionRevisionId) =>
            Effect.map(
              change({
                _tag: "Revise",
                functionId,
                definition: define(name, `return ${n}`),
                expectedRevision
              }),
              (one) => one.revision
            )
          const user = (n: number, expectedRevision: FunctionRevisionId) =>
            Effect.map(
              t.library({ _tag: "Revise", functionId, definition: define(name, `return ${n}`), expectedRevision }),
              (one) => one.revisionId
            )
          const broken = Effect.map(
            t.reader.RolloutMaterial({ userId: t.userId, versionId: version.id }),
            (material) => material.effectsReason !== null
          )
          return { functionId, revision, change, revise, user, broken }
        })

      // Created, revised twice, archived and taken out again: the last standing is one it had before.
      const own = yield* turn("chained")
      assert.isFalse(yield* own.broken)
      const second = yield* own.revise(1, own.revision)
      assert.isFalse(yield* own.broken)
      const third = yield* own.revise(2, second)
      assert.isFalse(yield* own.broken)
      for (const archived of [true, false]) {
        yield* own.change({ _tag: "SetArchived", functionId: own.functionId, archived, expectedRevision: third })
        assert.isFalse(yield* own.broken)
      }
      const users = yield* own.user(3, third)
      assert.isTrue(yield* own.broken)
      // Putting an old revision back is a change too, though the run left it standing once.
      yield* t.library({
        _tag: "RestoreRevision",
        functionId: own.functionId,
        revisionId: second,
        expectedRevision: users
      })
      assert.isTrue(yield* own.broken)

      // A user's change between two of the run's own.
      const mixed = yield* turn("mixed")
      yield* mixed.revise(2, yield* mixed.user(1, mixed.revision))
      assert.isTrue(yield* mixed.broken)
    })
  )

  it.effect("a body the runtime's check refuses is never written", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const user = yield* chat.append(null, "human")
      const reply = yield* chat.append(user.slotId)
      const run = yield* t.rollout(chat, { slotId: reply.slotId, versionId: reply.version.id })
      const checked = run
        .change(save("broken", null, "return ("))
        .pipe(
          Effect.provideService(FunctionBodyCheck, ({ body }) =>
            body.endsWith("(")
              ? Effect.fail(new FunctionRefused({ reason: "invalid", message: "1:8 Unexpected end." }))
              : Effect.void
          )
        )
      assert.strictEqual(yield* outcome(checked), "FunctionRefused:invalid")
      assert.deepStrictEqual(yield* t.branch(chat.chatId).names(), [])
    })
  )

  it.effect("the schema keeps a revision as it was written, and a function where it was made", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      yield* chat.append(null, "human")
      const local = yield* t.branch(chat.chatId).change(save("check"))
      const one = yield* t.library({ _tag: "Create", definition: define("fixed_one") })
      const two = yield* t.library({ _tag: "Create", definition: define("fixed_two") })
      const refused = (sql: string, ...params: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(fixtureSql(config.dataDir, [{ sql, params: [...params] }]))
          assert.strictEqual(exit._tag, "Failure", sql)
        })
      yield* refused("UPDATE js_function_revisions SET body = 'x' WHERE id = ?", one.revisionId)
      yield* refused("UPDATE js_function_revisions SET function_id = ? WHERE id = ?", two.functionId, one.revisionId)
      yield* refused("UPDATE js_functions SET head_revision_id = ? WHERE id = ?", two.revisionId, one.functionId)
      yield* refused("UPDATE js_functions SET chat_id = ? WHERE id = ?", chat.chatId, one.functionId)
      yield* refused("UPDATE js_functions SET owner_user_id = 'x' WHERE id = ?", one.functionId)
      yield* refused("UPDATE js_functions SET deleted_at = 1 WHERE id = ?", local.binding!.functionId)
    })
  )

  it.effect("names are read together: each with every row it has, whatever its status, a page at a time", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      yield* chat.append(null, "human")
      const here = t.branch(chat.chatId)
      const saved = yield* here.change(save("gone"))
      yield* here.change(save("other"))
      yield* here.change({ _tag: "Remove", name: "gone", expectedRevision: saved.revisionId! })
      const { functionId, revisionId } = yield* t.library({ _tag: "Create", definition: define("shared") })
      const agents = ["main", "wf/scout", "wf/scribe"]
      for (const agent of agents)
        yield* here.change({ _tag: "Attach", alias: "check", functionId, revisionId, agent, expectedRevision: null })
      const ask = { userId: t.userId, chatId: chat.chatId, forkId: null, names: ["check", "gone", "missing"] }
      const read = (more: { readonly offset?: number; readonly limit?: number; readonly agent?: string } = {}) =>
        t.reader.ListBranchFunctions({ ...ask, status: "any", ...more })
      const all = yield* read()
      assert.sameDeepMembers(
        all.items.map((one) => [one.name, one.agent, one.status]),
        [...agents.map((agent) => ["check", agent, "active"]), ["gone", null, "removed"]]
      )
      assert.deepStrictEqual([all.total, all.nextOffset], [4, null])
      const first = yield* read({ limit: 3 })
      assert.deepStrictEqual(
        [...first.items, ...(yield* read({ limit: 3, offset: first.nextOffset! })).items],
        all.items
      )
      // An agent sees its own, as in every list.
      assert.deepStrictEqual(
        (yield* read({ agent: "wf/scout" })).items.map((one) => one.agent),
        ["wf/scout", null]
      )
      const active = yield* t.reader.ListBranchFunctions({ ...ask, status: "active" })
      assert.lengthOf(active.items, 3)
    })
  )

  it.effect("hundreds of functions are listed a page at a time, and deleting the chat takes them along", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      yield* chat.append(null, "human")
      const here = t.branch(chat.chatId)
      for (let i = 0; i < 220; i++)
        yield* here.change({
          _tag: "Save",
          definition: define(`f${i}`, "return 1", i % 2 === 0 ? { group: "combat" } : {}),
          expectedRevision: null
        })
      const page = yield* here.list
      assert.deepStrictEqual([page.items.length, page.total, page.nextOffset], [50, 220, 50])
      assert.deepStrictEqual(page.groups, [
        { group: "combat", count: 110 },
        { group: null, count: 110 }
      ])
      assert.notProperty(page.items[0], "body")
      const found = yield* t.reader.ListBranchFunctions({
        userId: t.userId,
        chatId: chat.chatId,
        forkId: null,
        status: "active",
        query: "f21"
      })
      assert.deepStrictEqual(
        found.items.map((one) => one.name),
        ["f21", "f210", "f211", "f212", "f213", "f214", "f215", "f216", "f217", "f218", "f219"]
      )
      assert.lengthOf(yield* here.table(), 220)
      const stored = Effect.map(
        fixtureSql(config.dataDir, [
          {
            sql: `SELECT count(*) AS n FROM js_function_revisions r JOIN js_functions f ON f.id = r.function_id
              WHERE f.chat_id = ?`,
            params: [chat.chatId]
          }
        ]),
        ([rows]) => rows![0]!["n"]
      )
      const item = yield* t.api.DeleteChat({ chatId: chat.chatId })
      assert.strictEqual(yield* outcome(here.names()), "NotFound")
      assert.strictEqual(yield* stored, 220)
      yield* t.api.PurgeBinItem({ itemId: item.id })
      assert.strictEqual(yield* stored, 0)
    })
  )
})
