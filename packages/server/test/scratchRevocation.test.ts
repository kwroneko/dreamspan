// Taking access away through the app clears the scratch of the live runs that had it
// (agent/javascript/scratchActors.ts): a workshop's choices, an MCP server switched off, narrowed,
// unshared or removed, a story stage's servers unbound or narrowed, a shared folder, an account
// turned off, and what was only given while a script ran. What
// doesn't concern a run leaves it alone. Real storage and API, a local fake MCP server, synthetic data.
import { assert, describe, it } from "@effect/vitest"
import type { ChatId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { builtinModelSlot, builtinPresetSlot, builtinToolSlot, slotScopeKey } from "@dreamspan/shared/builtins/slots.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import { DatabaseSync } from "node:sqlite"
import { Effect, Fiber } from "effect"
import { capabilityDefaults, workshopCapabilities } from "../src/agent/capabilities.ts"
import { runJavaScript } from "../src/agent/javascript/runtime.ts"
import { type ScratchActorOptions, ScratchActors } from "../src/agent/javascript/scratchActors.ts"
import { makeLiveStageMcpPolicy } from "../src/agent/workflowEngine.ts"
import { databaseFile } from "../src/db/connection.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { fakeTool, startFakeMcpServer } from "./support/fakeMcpServer.ts"

const config = testConfig({ dataDir: "unused" })
const registries = { workshopCapabilities, capabilityDefaults }

/** A live run that keeps one key again whenever asked, and what is left of it. */
const actorOf = (
  options: Omit<ScratchActorOptions, "permit" | "scope"> &
    Pick<ScratchActorOptions["permit"], "story"> & {
      readonly userId: string
      readonly chatId: string
    }
) =>
  Effect.gen(function* () {
    const actors = yield* ScratchActors
    const { userId, chatId, story, ...rest } = options
    const rolloutId = crypto.randomUUID()
    const actor = yield* actors.acquire({
      ...rest,
      permit: { registries, userId, chatId, rolloutId, ...(story && { story }) },
      scope: null
    })
    /** The same, with `during` done while the script that keeps it is live. */
    const keepAfter = <A, E, R>(during: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const { scratch } = yield* actor.script(({ store, signal }) =>
          Effect.andThen(
            during,
            Effect.promise(() =>
              runJavaScript({
                config: config.javaScript,
                code: "scratch.set('rows', [1])",
                names: [],
                call: async () => ({}),
                signal,
                scratch: store
              })
            )
          )
        )
        assert.strictEqual((yield* actor.publish(scratch!)).outcome, "committed")
      })
    return {
      actor,
      keepAfter,
      keep: keepAfter(Effect.void),
      left: Effect.map(actors.inspect(actor.owner), (found) => ({
        keys: found!.entries.length,
        reset: found!.reset?.reason
      }))
    }
  })
const KEPT = { keys: 1, reset: undefined }
const CLEARED = { keys: 0, reset: "permissions" } as const

const mcpServer = (names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.promise(() => startFakeMcpServer({ tools: names.map((name) => fakeTool(name)) })),
      (s) => Effect.promise(() => s.close())
    )
    const api = yield* client()
    const { connection, check } = yield* api.CreateMcpConnection({
      settings: { name: "Archive", about: "", transport: "streamable-http", url: server.streamableUrl, timeoutS: 5 }
    })
    assert.isTrue(check.ok, check.detail)
    return connection
  })
const mcpTool = (connection: { readonly id: string; readonly name: string }, tool: string) => ({
  capability: "mcp",
  mcp: { connection: connection.id, connectionName: connection.name, host: "local", key: "a", catalogRevision: 1, tool }
})

/** Shares a folder of the owner's, accepted by the other account; gives the share's id. */
const sharing = (ownerId: UserId, guestId: UserId, handle: string) =>
  Effect.map(Writer, (writer) => ({
    give: (path: string) =>
      Effect.gen(function* () {
        const made = yield* writer.InviteToFolder({
          userId: ownerId,
          path,
          inode: 1,
          device: 1,
          birthMs: 1,
          handle,
          mode: "edit"
        })
        assert.isTrue("invitation" in made)
        const invitationId = "invitation" in made ? made.invitation.id : ""
        return (yield* writer.AnswerShareInvitation({ userId: guestId, invitationId, accept: true }))!.id
      })
  }))

describe("taking access away", () => {
  it.live("a workshop's own choices, and the library's", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const userId = (yield* api.Whoami()).id
      const chat = yield* api.CreateWorkshop({})
      const other = yield* api.CreateWorkshop({})
      const live = yield* actorOf({ userId, chatId: chat.id, tools: [{ capability: "commands" }] })
      const reader = yield* actorOf({ userId, chatId: chat.id, tools: [{ gatedBy: ["library.cards"] }] })
      const elsewhere = yield* actorOf({ userId, chatId: other.id, tools: [{ capability: "commands" }] })
      const all = [live, reader, elsewhere]
      for (const { keep } of all) yield* keep

      // Ordinary work, and choices about tools these don't have.
      yield* api.RenameChat({ chatId: chat.id, name: "Synthetic" })
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "settings", mode: "off" })
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.cards", mode: "allow" })
      for (const { left } of all) assert.deepStrictEqual(yield* left, KEPT)

      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "commands.network", mode: "off" })
      assert.deepStrictEqual(yield* live.left, CLEARED)
      assert.deepStrictEqual(yield* reader.left, KEPT)
      yield* live.keep
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "commands", mode: "ask" })
      assert.strictEqual((yield* live.left).keys, 0)

      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "library.cards", mode: "off" })
      assert.deepStrictEqual(yield* reader.left, CLEARED)
      assert.deepStrictEqual(yield* elsewhere.left, KEPT)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a workshop's MCP server: a tool taken off its list, off here, off everywhere, removed", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const userId = (yield* api.Whoami()).id
      const chat = yield* api.CreateWorkshop({})
      const connection = yield* mcpServer(["find", "fetch"])
      const connectionId = connection.id
      yield* api.SetMcpUse({ connectionId, workshops: true })
      const both = yield* actorOf({
        userId,
        chatId: chat.id,
        tools: [mcpTool(connection, "find"), mcpTool(connection, "fetch")]
      })
      const find = yield* actorOf({ userId, chatId: chat.id, tools: [mcpTool(connection, "find")] })
      const reset = (cleared: boolean) =>
        Effect.gen(function* () {
          assert.strictEqual((yield* both.left).keys, 0)
          assert.strictEqual((yield* find.left).keys, cleared ? 0 : 1)
          yield* both.keep
          yield* find.keep
        })
      yield* both.keep
      yield* find.keep
      // Stories don't concern a workshop.
      yield* api.SetMcpUse({ connectionId, stories: true })
      yield* api.SetMcpUse({ connectionId, stories: false })
      assert.deepStrictEqual([yield* both.left, yield* find.left], [KEPT, KEPT])

      yield* api.SetMcpUse({
        connectionId,
        tools: { choices: { fetch: { on: false } }, reviewedRevision: connection.catalogRevision }
      })
      yield* reset(false)
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "mcp", target: connectionId, mode: "off" })
      assert.deepStrictEqual([(yield* both.left).keys, (yield* find.left).keys], [0, 0])
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "mcp", target: connectionId, mode: null })
      yield* find.keep
      yield* api.SetMcpUse({ connectionId, workshops: false })
      assert.strictEqual((yield* find.left).keys, 0)
      yield* api.SetMcpUse({ connectionId, workshops: true })
      yield* find.keep
      yield* api.DeleteMcpConnection({ connectionId })
      assert.strictEqual((yield* find.left).keys, 0)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a story stage's servers: its slot narrowed or emptied, and the workflow's stage without it", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const reader = yield* Reader
      const userId = (yield* api.Whoami()).id as UserId
      const connection = yield* mcpServer(["find", "fetch"])
      const doc: WorkflowDoc = {
        schema_version: WORKFLOW_SCHEMA_VERSION,
        spoiler_safe: false,
        working_budget: 10_000,
        slots: {
          models: [builtinModelSlot("main")],
          presets: [builtinPresetSlot("main")],
          tools: [builtinToolSlot("research")]
        },
        stages: [
          {
            id: "reply",
            name: "Reply",
            enabled: true,
            kind: "reply",
            after: [],
            blocking: true,
            modelSlot: "main",
            presetSlot: "main",
            builtinTools: [],
            toolSlots: ["research"],
            outputContract: "final_text",
            requestCap: 16,
            instructions: "",
            handoffs: []
          }
        ]
      }
      const workflow = yield* api.CreateWorkflow({ label: "Synthetic", doc })
      const chat = yield* api.CreateChat({ title: "Synthetic" })
      const scopeKey = slotScopeKey(workflow.id, "builtin", "tool", "research")
      const change = (value: Parameters<typeof api.ChangeCast>[0]["change"]) =>
        api.ChangeCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: null, change: value })
      const server = { kind: "mcp_server", connectionId: connection.id } as const
      yield* api.SetSlotToolBinding({ scopeKey, items: [server] })
      yield* change({ _tag: "Workflow", ref: workflow.id })
      const live = yield* actorOf({
        userId,
        chatId: chat.id,
        tools: [mcpTool(connection, "find"), mcpTool(connection, "fetch")],
        story: makeLiveStageMcpPolicy({
          reader,
          userId,
          chatId: chat.id as ChatId,
          slotId: null,
          forkId: chat.currentForkId,
          stageId: "reply",
          initialMcpChoices: { [connection.id]: true }
        })
      })
      yield* live.keep
      // A workshop's switch, and the same tools named one by one, take nothing away.
      yield* api.SetMcpUse({ connectionId: connection.id, workshops: true })
      yield* api.SetMcpUse({ connectionId: connection.id, workshops: false })
      yield* api.SetSlotToolBinding({ scopeKey, items: [{ ...server, tools: ["fetch", "find"] }] })
      assert.deepStrictEqual(yield* live.left, KEPT)

      const cleared = (what: string) =>
        Effect.gen(function* () {
          assert.strictEqual((yield* live.left).keys, 0, what)
          assert.strictEqual((yield* live.left).reset, "permissions", what)
        })
      yield* api.SetSlotToolBinding({ scopeKey, items: [{ ...server, tools: ["find"] }] })
      yield* cleared("the account's slot narrowed")
      yield* api.SetSlotToolBinding({ scopeKey, items: [server] })
      yield* live.keep
      yield* change({ _tag: "SlotTool", scopeKey, items: [] })
      yield* cleared("the branch's own slot emptied")
      yield* change({ _tag: "SlotTool", scopeKey, items: null })
      yield* live.keep
      yield* change({ _tag: "Workflow", ref: null })
      yield* cleared("the branch without the workflow")
      yield* change({ _tag: "Workflow", ref: workflow.id })
      yield* live.keep
      yield* api.DeleteWorkflow({ refId: workflow.id })
      yield* cleared("the workflow deleted")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("an account turned off, and no other", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const writer = yield* Writer
      const admin = (yield* api.Whoami()).id
      const other = yield* writer.CreateUser({
        handle: "synthetic",
        displayName: "Synthetic",
        role: "user",
        passwordHash: "synthetic"
      })
      const chat = yield* api.CreateWorkshop({})
      // Whoever has a folder of the account's loses that too.
      const shares = yield* sharing(other.id, admin, (yield* api.Whoami()).handle)
      yield* shares.give("/data")
      const guest = yield* actorOf({ userId: admin, chatId: chat.id, tools: [{ capability: "files" }] })
      yield* guest.keep
      const mine = yield* actorOf({ userId: admin, chatId: chat.id, tools: [] })
      const theirs = yield* actorOf({ userId: other.id, chatId: "none", tools: [] })
      yield* mine.keep
      yield* theirs.keep
      yield* api.SetUserDisabled({ userId: other.id, disabled: true })
      assert.deepStrictEqual(yield* theirs.left, CLEARED)
      assert.deepStrictEqual(yield* guest.left, CLEARED)
      assert.deepStrictEqual(yield* mine.left, KEPT)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("a shared folder deleted by its owner, or accepted during a script and then unshared", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const writer = yield* Writer
      const me = yield* api.Whoami()
      const owner = yield* writer.CreateUser({
        handle: "synthetic",
        displayName: "Synthetic",
        role: "user",
        passwordHash: "synthetic"
      })
      const chat = yield* api.CreateWorkshop({})
      const guest = yield* actorOf({ userId: me.id, chatId: chat.id, tools: [{ capability: "files" }] })
      const { give } = yield* sharing(owner.id, me.id, me.handle)
      yield* guest.keepAfter(give("/data"))
      assert.deepStrictEqual(yield* guest.left, KEPT)
      yield* writer.BinFile({
        userId: owner.id,
        itemId: crypto.randomUUID(),
        path: "/data",
        name: "data",
        entryKind: "folder",
        byteSize: 0
      })
      assert.deepStrictEqual(yield* guest.left, CLEARED)

      let shareId = ""
      yield* guest.keepAfter(Effect.map(give("/more"), (id) => (shareId = id)))
      yield* writer.StopSharingFolder({ userId: owner.id, shareId })
      assert.strictEqual((yield* guest.left).keys, 0)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("what an answer during a script allowed always, or in this workshop", () => {
    const own = testConfig()
    return Effect.gen(function* () {
      const api = yield* client()
      const writer = yield* Writer
      const userId = (yield* api.Whoami()).id
      const chat = yield* api.CreateWorkshop({})
      const live = yield* actorOf({
        userId,
        chatId: chat.id,
        tools: [{ gatedBy: ["library.cards"] }, { capability: "commands" }]
      })
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "commands", mode: "ask" })
      const rolloutId = live.actor.owner.rolloutId
      yield* Effect.sync(() => {
        const db = new DatabaseSync(databaseFile(own.dataDir))
        // As a session that is running; approvals are only for one.
        db.prepare(
          `INSERT INTO rollouts(id,chat_id,kind,status,role,request_class,created_at,updated_at)
           VALUES (?,?,'workshop','running','assistant','interactive',1,1)`
        ).run(rolloutId, chat.id)
        db.close()
      })
      const allow = (capability: string, answer: "allow_always" | "allow_chat") =>
        Effect.gen(function* () {
          const call = { userId, rolloutId, toolCallId: crypto.randomUUID(), digest: "synthetic" }
          yield* writer.RequestToolApproval({
            ...call,
            capability,
            prompt: {
              rolloutId,
              toolCallId: call.toolCallId,
              digest: call.digest,
              capability,
              capabilityLabel: "Synthetic",
              title: "Synthetic",
              rows: [],
              uncertain: false,
              ...(answer === "allow_always" && { scoped: { line: "Synthetic" } })
            }
          })
          yield* writer.AnswerToolApproval({ ...call, answer, note: null })
        })
      yield* live.keepAfter(allow("commands", "allow_chat"))
      assert.strictEqual((yield* live.left).keys, 1)
      yield* api.SetWorkshopGrant({ chatId: chat.id, capability: "commands", mode: "ask" })
      assert.deepStrictEqual(yield* live.left, CLEARED)

      yield* live.keepAfter(allow("library.cards", "allow_always"))
      assert.strictEqual((yield* live.left).keys, 1)
      yield* api.RemoveLibraryGrant({ capability: "library.cards" })
      assert.strictEqual((yield* live.left).keys, 0)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(own)))
  })

  it.live("a write whose caller was cut off while it waited for the database", () => {
    const own = testConfig()
    return Effect.gen(function* () {
      const api = yield* client()
      const reader = yield* Reader
      const writer = yield* Writer
      const userId = (yield* api.Whoami()).id
      const chat = yield* api.CreateWorkshop({})
      const live = yield* actorOf({ userId, chatId: chat.id, tools: [{ capability: "commands" }] })
      const outcomes: Array<string> = []
      for (const wait of [0, 5, 20, 60]) {
        yield* writer.SetWorkshopGrant({ userId, chatId: chat.id, capability: "commands", mode: "allow" })
        yield* live.keep
        const lock = new DatabaseSync(databaseFile(own.dataDir))
        lock.exec("BEGIN IMMEDIATE")
        const write = yield* Effect.forkChild(
          writer.SetWorkshopGrant({ userId, chatId: chat.id, capability: "commands", mode: "off" }),
          { startImmediately: true }
        )
        yield* Effect.sleep(wait)
        // Returns although the write can't end yet.
        yield* Fiber.interrupt(write).pipe(Effect.timeout("2 seconds"))
        assert.strictEqual((yield* live.left).keys, 1)
        lock.exec("ROLLBACK")
        lock.close()
        yield* writer.Ready()
        const [grant] = yield* reader.WorkshopGrants({ userId, chatId: chat.id, now: Date.now() })
        outcomes.push(grant!.mode)
        // Stored after all or not: the scratch goes exactly when the grant did.
        if (grant!.mode === "off") while ((yield* live.left).keys > 0) yield* Effect.sleep(5)
        yield* Effect.sleep(100)
        assert.strictEqual((yield* live.left).keys, grant!.mode === "off" ? 0 : 1)
      }
      assert.include(outcomes, "off", "no write was stored after its caller had gone")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(own)))
  })
})
