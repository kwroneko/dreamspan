// A story's maps in storage and over RPC (ARCHITECTURE.md "Story maps"): what a swipe, a branch, a
// Resume and a deletion do to them, who may change what, and what their images are held by.
// Synthetic chats, no model.
import { assert, layer } from "@effect/vitest"
import type { Board, BoardChange } from "@dreamspan/shared/board.ts"
import { boardSetProblem } from "@dreamspan/shared/boardEngine.ts"
import { BoardRefused } from "@dreamspan/shared/boardsApi.ts"
import { type ChatId, type ForkId, NewVersion, type SlotId, type VersionId } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { Effect, Exit, Stream } from "effect"
import { changeBoard, readBoards } from "../src/agent/boardStore.ts"
import type { ToolContext } from "../src/agent/tools.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, outcome, serverLayer, testConfig } from "./support/config.ts"
import { eventually } from "./support/generation.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"

const config = testConfig()

const map = (id: string, name = `Map ${id}`, fields: Partial<Board> = {}): Board => ({
  id,
  name,
  width: 10,
  height: 8,
  grid: true,
  scale: 5,
  unit: "ft",
  theme: "stone",
  items: [{ id: "trap", kind: "token", x: 2, y: 3, radius: 0.5, label: "Secret trap", hidden: true }],
  ...fields
})

const setup = Effect.gen(function* () {
  const api = yield* client()
  const writer = yield* Writer
  const reader = yield* Reader
  const userId = (yield* api.Whoami()).id as UserId
  const sql = (sql: string, ...params: ReadonlyArray<string | number | null>) =>
    Effect.map(fixtureSql(config.dataDir, [{ sql, params }]), ([rows]) => rows!)

  const newChat = (owner = userId) =>
    Effect.gen(function* () {
      const chat = yield* writer.CreateChat({
        userId: owner,
        kind: "rp",
        status: "active",
        title: "Maps",
        participants: [],
        greeting: null
      })
      const chatId = chat.id
      const main = chat.currentForkId as ForkId
      const message = (writer: "human" | "model") =>
        new NewVersion({
          speakerEntityId: null,
          writer,
          content: "text",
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
          version: message(kind),
          commitDraft: null
        })
      const swipe = (slotId: SlotId, forkId = main) =>
        writer.AddVersion({ userId: owner, slotId, forkId, version: message("model"), select: true, commitDraft: null })
      return { chatId, main, append, swipe }
    })

  /** The tools' context of a running reply that writes `versionId`; one per call. */
  const run = (
    chat: { readonly chatId: ChatId; readonly main: ForkId },
    slotId: SlotId,
    versionId: VersionId,
    options: { readonly forkId?: ForkId; readonly role?: string; readonly parent?: string } = {}
  ) =>
    Effect.gen(function* () {
      const rolloutId = uuidv7()
      const forkId = options.forkId ?? chat.main
      yield* sql(
        `INSERT INTO rollouts(id,chat_id,fork_id,slot_id,kind,status,role,request_class,mode,spawned_by_rollout_id,
          spawned_by_call_id,agent_handle,created_at,updated_at)
          VALUES (?,?,?,?,'generation','running',?,'interactive','agent',?,?,?,1,1)`,
        rolloutId,
        chat.chatId,
        forkId,
        slotId,
        options.role ?? "assistant",
        ...(options.parent === undefined ? [null, null, null] : [options.parent, `call-${rolloutId}`, "helper"])
      )
      if (options.parent === undefined)
        yield* sql("UPDATE version_records SET rollout_id = ? WHERE id = ?", rolloutId, versionId)
      const as = (toolCallId: string = uuidv7()) =>
        ({
          userId,
          chatId: chat.chatId,
          forkId,
          slotId,
          versionId,
          rolloutId,
          toolCallId,
          reader,
          writer
        }) as unknown as ToolContext
      /** Changes the maps as they stand for the run. */
      const change = (change: Omit<BoardChange, "revision">, toolCallId?: string, result?: string) =>
        Effect.flatMap(readBoards(as()), ({ revision }) => changeBoard(as(toolCallId), { ...change, revision }, result))
      return { rolloutId, as, change, read: readBoards(as()) }
    })

  /** The user at the last message of a branch, or an earlier one. */
  const user = (chatId: ChatId, leafSlotId: SlotId | null, forkId: ForkId | null = null) => {
    const at = { chatId, forkId, leafSlotId }
    const read = api.GetBoards(at)
    return {
      read,
      /** The ids there, the active one marked, with their names. */
      names: Effect.map(read, ({ active, boards }) =>
        boards.map((one) => `${one.id === active ? "*" : ""}${one.id}: ${one.name}`)
      ),
      from: (revision: string, change: Omit<BoardChange, "revision">) =>
        api.ChangeBoard({ ...at, change: { ...change, revision } }),
      change: (change: Omit<BoardChange, "revision">) =>
        Effect.flatMap(read, ({ revision }) => api.ChangeBoard({ ...at, change: { ...change, revision } }))
    }
  }

  const documents = (chatId: ChatId) =>
    Effect.map(sql("SELECT doc_json ->> '$.name' AS name FROM story_boards WHERE chat_id = ?", chatId), (rows) =>
      rows.map((row) => row["name"] as string).sort()
    )
  /** Another account. */
  const stranger = Effect.gen(function* () {
    const id = `u-${uuidv7()}` as UserId
    yield* sql(
      "INSERT INTO users (id, handle, display_name, role, created_at) VALUES (?, ?, 'Other', 'user', 1)",
      id,
      id
    )
    return id
  })
  /** Synthetic image bytes on record, held by `owner` when there is one. */
  const image = (owner: UserId | null, mime = "image/png") =>
    Effect.gen(function* () {
      const id = uuidv7()
      yield* sql(
        `INSERT INTO media_assets(id,sha256,mime,width,height,byte_size,path,created_at) VALUES(?,?,?,4,4,1,?,1)`,
        id,
        id,
        mime,
        `synthetic/${id}`
      )
      if (owner !== null) yield* sql("INSERT INTO media_refs(media_id,owner_user_id) VALUES(?,?)", id, owner)
      return id
    })
  const holders = (mediaId: string) =>
    Effect.map(sql("SELECT owner_user_id AS id FROM media_refs WHERE media_id = ?", mediaId), (rows) =>
      rows.map((row) => row["id"] as string)
    )
  return { api, writer, reader, userId, sql, newChat, run, user, documents, stranger, image, holders }
})

const refusal = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) => {
    assert.instanceOf(error, BoardRefused)
    return error as unknown as BoardRefused
  })

layer(serverLayer(config), { excludeTestServices: true, timeout: "120 seconds" })("story maps", (it) => {
  it.effect("the user makes, shows, changes and removes maps, each against the revision it read", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const { slotId } = yield* chat.append(null, "human")
      const here = t.user(chat.chatId, slotId)
      const cast = Effect.map(t.api.GetCast({ chatId: chat.chatId, forkId: null, slotId }), (one) => one.boards)
      assert.deepStrictEqual(yield* here.read, { revision: "", active: null, boards: [] })
      assert.isUndefined(yield* cast)

      const first = yield* here.from("", { board: map("inn"), active: "inn" })
      assert.deepStrictEqual(first.boards, [map("inn")])
      assert.deepStrictEqual(yield* here.read, first)
      // The chat is told which map is shown, and nothing that is on it.
      assert.deepStrictEqual(yield* cast, { revision: first.revision, active: "inn", name: "Map inn" })

      // Of two who read the same maps, the second to save is refused, and told what stands.
      const second = yield* here.from(first.revision, { board: map("cave") })
      const stale = yield* refusal(here.from(first.revision, { board: map("inn", "Lost") }))
      assert.deepInclude(stale, { reason: "stale", currentRevision: second.revision })
      assert.deepStrictEqual(yield* here.names, ["*inn: Map inn", "cave: Map cave"])

      // Undo: the earlier maps again are the earlier revision, and store no second document.
      yield* here.change({ board: map("inn", "Burnt") })
      assert.deepStrictEqual(yield* here.names, ["*inn: Burnt", "cave: Map cave"])
      assert.strictEqual((yield* here.change({ board: map("inn") })).revision, second.revision)
      assert.deepStrictEqual(yield* t.documents(chat.chatId), ["Burnt", "Map cave", "Map inn"])

      assert.strictEqual((yield* refusal(here.change({ remove: "gone" }))).reason, "missing")
      assert.strictEqual((yield* refusal(here.change({ active: "gone" }))).reason, "missing")
      assert.strictEqual((yield* refusal(here.change({}))).reason, "invalid")
      assert.strictEqual((yield* refusal(here.change({ board: map("inn", "") }))).reason, "invalid")
      // A refused change leaves nothing of itself behind.
      assert.strictEqual((yield* refusal(here.change({ remove: "cave", active: "gone" }))).reason, "missing")
      assert.strictEqual((yield* here.read).revision, second.revision)

      const removed = yield* here.change({ remove: "inn" })
      assert.deepStrictEqual([removed.active, removed.boards.map((one) => one.id)], [null, ["cave"]])
      yield* here.change({ remove: "cave" })
      assert.deepStrictEqual(yield* here.read, { revision: "", active: null, boards: [] })
      assert.isUndefined(yield* cast)
    })
  )

  it.effect("a change goes on the last message shown, and an earlier one reads as it stood", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      // Before any message.
      const start = yield* t.user(chat.chatId, null).change({ board: map("inn") })
      const one = yield* chat.append(null, "human")
      const then = yield* t.user(chat.chatId, one.slotId).change({ active: "inn" })
      const two = yield* chat.append(one.slotId)
      const now = yield* t.user(chat.chatId, two.slotId).change({ board: map("inn", "Later") })
      assert.deepStrictEqual(yield* t.user(chat.chatId, null).read, start)
      assert.deepStrictEqual(yield* t.user(chat.chatId, one.slotId).read, then)
      const late = yield* refusal(t.user(chat.chatId, one.slotId).from(then.revision, { active: null }))
      assert.deepInclude(late, { reason: "stale", currentRevision: now.revision })
      assert.strictEqual(yield* outcome(t.user(chat.chatId, uuidv7() as SlotId).read), "NotFound")
      const old = yield* chat.swipe(one.slotId)
      const earlier = yield* t.run(chat, one.slotId, old.id)
      assert.deepStrictEqual(yield* earlier.read, start)
      const fresh = yield* chat.swipe(two.slotId)
      const latest = yield* t.run(chat, two.slotId, fresh.id)
      assert.deepStrictEqual(yield* latest.read, now)
    })
  )

  it.effect("a message inserted at the end is where a change goes, by its own id or the branch's tip", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { userId } = t
      const chat = yield* t.newChat()
      const one = yield* chat.append(null, "human")
      const two = yield* chat.append(one.slotId, "human")
      const { entry } = yield* t.reader.GetSlot({ userId, slotId: one.slotId, forkId: chat.main })
      yield* t.writer.InsertMessage({
        userId,
        chatId: chat.chatId,
        forkId: chat.main,
        anchorSlotId: one.slotId,
        expectedRowVersion: entry.rowVersion,
        body: { _tag: "Write", speaker: null, content: "inserted" }
      })
      yield* t.writer.DeleteMessage({ userId, slotId: two.slotId, forkId: chat.main })
      const [row] = yield* t.sql("SELECT id FROM slots WHERE chat_id = ? AND inserted = 1", chat.chatId)
      const tip = t.user(chat.chatId, one.slotId)
      const inserted = t.user(chat.chatId, row!["id"] as SlotId)
      yield* tip.change({ board: map("inn") })
      yield* inserted.change({ active: "inn" })
      assert.deepStrictEqual(yield* tip.names, ["*inn: Map inn"])
      assert.deepStrictEqual(yield* inserted.read, yield* tip.read)
      const places = yield* t.sql(
        "SELECT DISTINCT slot_id AS id FROM state_events WHERE chat_id = ? AND key LIKE 'board.%'",
        chat.chatId
      )
      assert.deepStrictEqual(places, [row!])
      // Only the inserted message is last, even though the fork points at one.
      const boardEvents = (slotId: SlotId) =>
        Effect.map(
          t.reader.StateBeforeSlot({ userId, chatId: chat.chatId, forkId: chat.main, slotId, swipe: true }),
          ({ events }) => events.map((e) => e.data.key).filter((key) => key.startsWith("board."))
        )
      assert.deepStrictEqual(yield* boardEvents(one.slotId), [])
      assert.deepStrictEqual(yield* boardEvents(row!["id"] as SlotId), ["board.put", "board.active"])
    })
  )

  it.effect("a new-chat page takes no map until its first message, since a sweep would take it along", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { userId } = t
      const chat = yield* t.writer.CreateChat({
        userId,
        kind: "rp",
        status: "pending",
        title: "Maps",
        participants: [],
        greeting: null
      })
      const page = t.user(chat.id, null)
      assert.deepStrictEqual(yield* page.read, { revision: "", active: null, boards: [] })
      const refused = yield* refusal(page.change({ board: map("inn"), active: "inn" }))
      assert.deepStrictEqual([refused.reason, refused.message.includes("first message")], ["read_only", true])
      const status = yield* t.sql("SELECT status FROM chats WHERE id = ?", chat.id)
      assert.deepStrictEqual([status[0]!["status"], yield* t.documents(chat.id)], ["pending", []])

      const first = yield* t.writer.AppendMessage({
        userId,
        chatId: chat.id,
        parentSlotId: null,
        branch: false,
        version: new NewVersion({
          speakerEntityId: null,
          writer: "human",
          content: "text",
          status: "complete",
          macroMode: "verbatim",
          origin: "user_written"
        }),
        commitDraft: null
      })
      yield* t.user(chat.id, first.slotId).change({ board: map("inn") })
      assert.deepStrictEqual(yield* t.documents(chat.id), ["Map inn"])
    })
  )

  it.effect("an empty last message leaves its maps to the one before, as its own branch shows that", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const { userId } = t
      const chat = yield* t.newChat()
      const { slotId: before } = yield* chat.append(null, "human")
      const posted = yield* chat.append(before)
      const { fork } = yield* t.writer.CreateFork({
        userId,
        chatId: chat.chatId,
        fromForkId: chat.main,
        atSlotId: posted.slotId
      })
      // Only this branch shows the second swipe of the message the empty one follows.
      const swiped = yield* chat.swipe(posted.slotId, fork.id)
      const empty = yield* t.writer.AppendMessage({
        userId,
        chatId: chat.chatId,
        forkId: fork.id,
        parentSlotId: posted.slotId,
        branch: false,
        version: new NewVersion({
          speakerEntityId: null,
          writer: "model",
          content: "",
          status: "generating",
          macroMode: "verbatim",
          origin: "generated"
        }),
        commitDraft: null
      })
      const run = yield* t.run(chat, empty.slotId, empty.version.id, { forkId: fork.id })
      const made = yield* run.change({ board: map("inn"), active: "inn" })
      const finished = yield* t.writer.FinishGeneration({
        userId,
        versionId: empty.version.id,
        content: "",
        status: "complete",
        error: null,
        discardEmpty: true
      })
      assert.strictEqual(finished.removedSlotId, empty.slotId)
      assert.strictEqual(finished.version.id, swiped.id)
      const side = t.user(chat.chatId, posted.slotId, fork.id)
      assert.deepStrictEqual(yield* side.read, made)
      assert.deepStrictEqual(yield* t.user(chat.chatId, posted.slotId, chat.main).names, [])
      // They are that swipe's from then on.
      yield* t.api.SelectVersion({
        slotId: posted.slotId,
        forkId: fork.id,
        versionId: posted.version.id,
        expectedVersionId: swiped.id
      })
      assert.deepStrictEqual(yield* side.names, [])
    })
  )

  it.effect("a swipe takes its reply's maps along, and its own run still sees them", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const { slotId: before } = yield* chat.append(null, "human")
      const base = yield* t.user(chat.chatId, before).change({ board: map("inn"), active: "inn" })
      const reply = yield* chat.append(before)
      const here = t.user(chat.chatId, reply.slotId)
      const first = yield* t.run(chat, reply.slotId, reply.version.id)
      yield* first.change({ board: map("inn", "First swipe") })
      const made = yield* first.change({ board: map("cave"), active: "cave" })
      assert.deepStrictEqual(yield* here.read, made)

      const other = yield* chat.swipe(reply.slotId)
      assert.deepStrictEqual(yield* here.read, base)
      const second = yield* t.run(chat, reply.slotId, other.id)
      assert.deepStrictEqual(yield* second.read, base)
      assert.deepStrictEqual(yield* first.read, made)
      yield* second.change({ remove: "inn" })
      assert.deepStrictEqual(yield* here.names, [])

      yield* t.api.SelectVersion({
        slotId: reply.slotId,
        versionId: reply.version.id,
        expectedVersionId: other.id
      })
      assert.deepStrictEqual(yield* here.read, made)
    })
  )

  it.effect("the user's change of what a swipe made stays with it, and any other stays with the message", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const { slotId: before } = yield* chat.append(null, "human")
      yield* t.user(chat.chatId, before).change({ board: map("inn"), active: "inn" })
      const reply = yield* chat.append(before)
      const here = t.user(chat.chatId, reply.slotId)
      const first = yield* t.run(chat, reply.slotId, reply.version.id)
      yield* first.change({ board: map("cave"), active: "cave" })

      const other = yield* chat.swipe(reply.slotId)
      // Drawn while the second swipe shows, but neither swipe had a part in it.
      yield* here.change({ board: map("mine") })
      // The first swipe chose the map to show, so this choice is the second's alone.
      yield* here.change({ active: "mine" })
      assert.deepStrictEqual(yield* here.names, ["inn: Map inn", "*mine: Map mine"])

      const select = (versionId: VersionId, expectedVersionId: VersionId) =>
        t.api.SelectVersion({ slotId: reply.slotId, versionId, expectedVersionId })
      yield* select(reply.version.id, other.id)
      assert.sameMembers([...(yield* here.names)], ["inn: Map inn", "*cave: Map cave", "mine: Map mine"])
      yield* here.change({ board: map("cave", "Mapped") })
      yield* here.change({ remove: "inn" })
      yield* select(other.id, reply.version.id)
      assert.deepStrictEqual(yield* here.names, ["*mine: Map mine"])
      yield* select(reply.version.id, other.id)
      assert.sameMembers([...(yield* here.names)], ["*cave: Mapped", "mine: Map mine"])
    })
  )

  it.effect("branches go their own ways from the maps they share", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const { slotId } = yield* chat.append(null, "human")
      const main = t.user(chat.chatId, slotId, chat.main)
      const shared = yield* main.change({ board: map("inn"), active: "inn" })
      const { fork } = yield* t.writer.CreateFork({
        userId: t.userId,
        chatId: chat.chatId,
        fromForkId: chat.main,
        atSlotId: slotId
      })
      const side = t.user(chat.chatId, slotId, fork.id)
      assert.deepStrictEqual(yield* side.read, shared)
      const mainEdit = yield* main.change({ board: map("inn", "Main") })
      assert.strictEqual((yield* refusal(side.from(mainEdit.revision, { active: null }))).reason, "stale")
      yield* side.from(shared.revision, { board: map("inn", "Side"), active: null })
      assert.deepStrictEqual(yield* main.names, ["*inn: Main"])
      assert.deepStrictEqual(yield* side.names, ["inn: Side"])
    })
  )

  it.effect("a reply's call answers once: made again, it writes nothing", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const { slotId: before } = yield* chat.append(null, "human")
      const reply = yield* chat.append(before)
      const run = yield* t.run(chat, reply.slotId, reply.version.id)
      const receipt = (call: string) =>
        t.reader.RolloutReceipt({ userId: t.userId, rolloutId: run.rolloutId, toolCallId: call })
      const made = yield* run.change({ board: map("inn"), active: "inn" }, "one")
      const told = yield* receipt("one")
      assert.include(told!, made.revision)
      assert.notMatch(told!, /inn|trap/i)
      const next = yield* run.change({ board: map("cave") }, "two", "The cave is drawn.")
      assert.strictEqual(yield* receipt("two"), "The cave is drawn.")

      const again = changeBoard(run.as("one"), { revision: "", board: map("inn"), active: "inn" })
      assert.deepStrictEqual(yield* again, next)
      assert.strictEqual((yield* refusal(run.change({ remove: "gone" }, "three"))).reason, "missing")
      assert.isNull(yield* receipt("three"))
      // The user's change since, which the run hasn't read.
      const edited = yield* t.user(chat.chatId, reply.slotId).change({ board: map("inn", "Mine") })
      const stale = yield* refusal(changeBoard(run.as(), { revision: next.revision, remove: "inn" }))
      assert.deepInclude(stale, { reason: "stale", currentRevision: edited.revision })
      // Another tool's answer is no map change.
      yield* t.sql(
        "INSERT INTO rollout_receipts(rollout_id,tool_call_id,result_json,created_at) VALUES(?,'other','\"Done.\"',1)",
        run.rolloutId
      )
      assert.strictEqual((yield* refusal(run.change({ active: null }, "other"))).reason, "invalid")

      yield* t.sql("UPDATE rollouts SET status = 'completed' WHERE id = ?", run.rolloutId)
      assert.strictEqual(yield* outcome(run.change({ active: null })), "NotFound")
      assert.deepStrictEqual(yield* again, edited)
    })
  )

  it.effect("a Resume keeps the changes of the calls it keeps, and the user's", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const { slotId: before } = yield* chat.append(null, "human")
      const reply = yield* chat.append(before)
      const { slotId } = reply
      const run = yield* t.run(chat, slotId, reply.version.id)
      yield* run.change({ board: map("inn"), active: "inn" }, "kept", "Drawn.")
      yield* t.user(chat.chatId, slotId).change({ board: map("inn", "Edited") })
      yield* run.change({ board: map("cave"), active: "cave" }, "cut")
      yield* t.sql("UPDATE rollouts SET status = 'stopped' WHERE id = ?", run.rolloutId)
      yield* t.sql("UPDATE version_records SET status = 'stopped' WHERE id = ?", reply.version.id)

      const { entry } = yield* t.reader.GetSlot({ userId: t.userId, slotId, forkId: chat.main })
      const rolloutId = uuidv7()
      const resumed = yield* t.writer.StartResumedVersion({
        userId: t.userId,
        versionId: reply.version.id,
        forkId: chat.main,
        expectedRowVersion: entry.rowVersion,
        rolloutId,
        version: new NewVersion({
          speakerEntityId: null,
          writer: "model",
          content: "",
          status: "generating",
          macroMode: "verbatim",
          origin: "resumed",
          sourceVersionId: reply.version.id
        }),
        transcript: "[]",
        steps: 1,
        keptCalls: ["kept"],
        branch: null
      })
      const here = t.user(chat.chatId, slotId)
      assert.deepStrictEqual(yield* here.names, ["*inn: Edited"])
      const ctx = (toolCallId: string) =>
        ({ ...run.as(toolCallId), versionId: resumed.version.id, rolloutId }) as ToolContext
      // The kept call's change isn't made twice, nor is the user's edit since undone by it.
      const replayed = yield* changeBoard(ctx("kept"), { revision: "", board: map("inn"), active: "inn" })
      assert.deepStrictEqual(yield* here.read, replayed)
      const receipt = yield* t.reader.RolloutReceipt({ userId: t.userId, rolloutId, toolCallId: "kept" })
      assert.strictEqual(receipt, "Drawn.")
      yield* changeBoard(ctx("cut"), { revision: replayed.revision, board: map("cave", "Again") })
      assert.deepStrictEqual(yield* here.names, ["*inn: Edited", "cave: Again"])
    })
  )

  it.effect("only a story's own reply changes its maps: no helper, and no workshop", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const { slotId: before } = yield* chat.append(null, "human")
      const reply = yield* chat.append(before)
      const run = yield* t.run(chat, reply.slotId, reply.version.id)
      const made = yield* run.change({ board: map("inn") })
      const helper = yield* t.run(chat, reply.slotId, reply.version.id, { role: "subagent", parent: run.rolloutId })
      assert.deepStrictEqual(yield* helper.read, made)
      assert.strictEqual((yield* refusal(helper.change({ active: "inn" }))).reason, "read_only")

      const workshop = yield* t.api.CreateWorkshop({})
      const there = t.user(workshop.id, workshop.activeLeafSlotId)
      assert.deepStrictEqual(yield* there.read, { revision: "", active: null, boards: [] })
      assert.strictEqual((yield* refusal(there.change({ board: map("inn") }))).reason, "read_only")
      // Nor as any other state: that would skip the revision, the document and its images.
      const event = { key: "board.put", value: { board: "inn", name: "Forged", doc: "0".repeat(64) } } as const
      const forged = t.writer.AddStateEvent({
        userId: t.userId,
        chatId: chat.chatId,
        forkId: chat.main,
        slotId: reply.slotId,
        versionId: null,
        scope: null,
        data: event
      })
      assert.strictEqual(yield* outcome(forged), "NotFound")
      const edited = t.writer.ApplyHistoryEdits({
        userId: t.userId,
        title: "Forged",
        applications: [
          {
            chatId: chat.chatId,
            forkId: chat.main,
            edits: [
              {
                kind: "state_event",
                targetId: "",
                beforeId: "",
                before: "",
                after: JSON.stringify({ scope: null, data: event })
              }
            ]
          }
        ]
      })
      assert.strictEqual(yield* outcome(edited), "HistoryRejected")
      assert.deepStrictEqual(yield* run.read, made)
      const rewritten = t.sql("UPDATE story_boards SET doc_json = '{}' WHERE chat_id = ?", chat.chatId)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(rewritten)))
    })
  )

  it.effect("a map shows only the account's images, and holds them from then on", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const { slotId: before } = yield* chat.append(null, "human")
      const reply = yield* chat.append(before)
      const run = yield* t.run(chat, reply.slotId, reply.version.id)
      const other = yield* t.stranger
      const [mine, theirs, generated, document] = yield* Effect.all([
        t.image(t.userId),
        t.image(other),
        t.image(null),
        t.image(t.userId, "application/pdf")
      ])
      const withToken = (mediaId: string) =>
        map("inn", "Pictured", { items: [{ id: "hero", kind: "token", x: 1, y: 1, radius: 0.5, mediaId }] })
      for (const mediaId of [theirs, generated, document, uuidv7()]) {
        assert.strictEqual(yield* outcome(run.change({ board: withToken(mediaId) })), "NotFound")
        const background = map("inn", "Pictured", { background: { mediaId } })
        const { change } = t.user(chat.chatId, reply.slotId)
        assert.strictEqual(yield* outcome(change({ board: background })), "NotFound")
      }
      assert.deepStrictEqual(yield* t.documents(chat.chatId), [])

      // What the run made is only the run's until a map shows it.
      yield* t.sql(
        "INSERT INTO rollout_media(rollout_id,media_id,owner_user_id,created_at) VALUES(?,?,?,1)",
        run.rolloutId,
        generated,
        t.userId
      )
      yield* run.change({ board: { ...withToken(generated), background: { mediaId: mine } } })
      assert.deepStrictEqual(yield* t.holders(generated), [t.userId])
      yield* run.change({ remove: "inn" })
      assert.deepStrictEqual(yield* t.holders(generated), [t.userId])
      assert.deepStrictEqual(yield* t.holders(theirs), [other])
    })
  )

  it.effect("deleting for good erases the documents nothing left can reach, and no others", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const { userId } = t
      const { slotId: before } = yield* chat.append(null, "human")
      yield* t.user(chat.chatId, before).change({ board: map("inn", "Base") })
      const reply = yield* chat.append(before)
      const first = yield* t.run(chat, reply.slotId, reply.version.id)
      yield* first.change({ board: map("inn", "First") })
      const other = yield* chat.swipe(reply.slotId)
      const second = yield* t.run(chat, reply.slotId, other.id)
      yield* second.change({ board: map("inn", "Second") })

      const swipe = yield* t.writer.DeleteVersion({ userId, versionId: reply.version.id, forkId: chat.main })
      assert.deepStrictEqual(yield* t.documents(chat.chatId), ["Base", "First", "Second"])
      yield* t.writer.PurgeBinItem({ userId, itemId: swipe.id })
      assert.deepStrictEqual(yield* t.documents(chat.chatId), ["Base", "Second"])

      const last = yield* chat.append(reply.slotId, "human")
      yield* t.user(chat.chatId, last.slotId).change({ board: map("inn", "Last") })
      const message = yield* t.writer.DeleteMessage({ userId, slotId: last.slotId, forkId: chat.main })
      const here = t.user(chat.chatId, reply.slotId)
      assert.deepStrictEqual(yield* here.names, ["inn: Second"])
      yield* t.writer.PurgeBinItem({ userId, itemId: message.id })
      assert.deepStrictEqual(yield* t.documents(chat.chatId), ["Base", "Second"])
      // Where the last message was, the maps are changed again.
      yield* here.change({ active: "inn" })
      assert.deepStrictEqual(yield* here.names, ["*inn: Second"])
    })
  )

  it.effect("open tabs hear of the user's change, once, and another account sees none of it", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const { slotId } = yield* chat.append(null, "human")
      const here = t.user(chat.chatId, slotId)
      const events: Array<ChatEvent> = []
      yield* t.api.SubscribeChat({ chatId: chat.chatId }).pipe(
        Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
        Effect.forkScoped
      )
      yield* eventually(() => events.length > 0)
      const states = () => events.filter((event) => event._tag === "State").length
      const seen = states()
      const made = yield* here.change({ board: map("inn"), active: "inn" })
      yield* eventually(() => states() === seen + 1)
      // Saved as it already is: nothing changed, so nobody is told.
      yield* here.change({ board: map("inn"), active: "inn" })
      yield* here.change({ active: null })
      yield* eventually(() => states() === seen + 2)

      const userId = yield* t.stranger
      const at = { chatId: chat.chatId, forkId: null, leafSlotId: slotId }
      assert.strictEqual(yield* outcome(t.reader.GetBoards({ ...at, userId })), "NotFound")
      const change = { revision: made.revision, active: null }
      assert.strictEqual(yield* outcome(t.writer.ChangeBoard({ ...at, userId, change })), "NotFound")
    }).pipe(Effect.scoped)
  )

  it.effect("a story holds so many maps, and one too many can always be taken away", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const { slotId } = yield* chat.append(null, "human")
      const here = t.user(chat.chatId, slotId)
      let revision = ""
      for (let i = 0; i < 32; i++) revision = (yield* here.from(revision, { board: map(`m${i}`) })).revision
      assert.strictEqual((yield* refusal(here.from(revision, { board: map("more") }))).reason, "limit")
      yield* here.from(revision, { board: map("more"), remove: "m0" })
      assert.lengthOf((yield* here.read).boards, 32)

      // Swipes can bring more together than one save may.
      yield* t.sql(
        `INSERT INTO state_events(id,chat_id,slot_id,version_id,seq,fork_id,fork_seq,key,value_json,origin,created_at)
          SELECT id || '-more', chat_id, slot_id, NULL, seq + 100, fork_id, fork_seq, key,
            json_set(value_json, '$.board', 'extra'), origin, created_at
          FROM state_events WHERE chat_id = ? AND value_json ->> '$.board' = 'm1'`,
        chat.chatId
      )
      const over = yield* here.read
      assert.lengthOf(over.boards, 33)
      assert.strictEqual((yield* refusal(here.change({ board: map("m2", "New") }))).reason, "limit")
      assert.lengthOf((yield* here.change({ remove: "extra" })).boards, 32)
    })
  )

  it.effect("the set's size is counted to the byte, as a check of the whole set counts it", () =>
    Effect.gen(function* () {
      const t = yield* setup
      const chat = yield* t.newChat()
      const { slotId } = yield* chat.append(null, "human")
      const here = t.user(chat.chatId, slotId)
      const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8")
      const LIMIT = 2 * 1024 * 1024
      /** A valid map of exactly so many bytes, with letters of two and four bytes in it. */
      const sized = (id: string, bytes: number): Board => {
        const items: Array<Board["items"][number]> = []
        let left = bytes - size(map(id, "Küste 🗺", { items }))
        while (left > 0) {
          const item = (detail: string) => ({ id: `i${items.length}`, kind: "token" as const, x: 1, y: 1, detail })
          const free = left - size(item("")) - (items.length === 0 ? 0 : 1)
          const detail = free > 700 ? "é".repeat(250) : "x".repeat(free > 500 ? 300 : free)
          items.push(item(detail))
          left = free - size(detail) + 2
        }
        return map(id, "Küste 🗺", { items })
      }
      let set = yield* here.from("", { board: sized("m0", 250_000), active: "m0" })
      for (let i = 1; i < 8; i++) set = yield* here.from(set.revision, { board: sized(`m${i}`, 250_000) })
      const left = LIMIT - size(set) - 1
      const over = { ...set, boards: [...set.boards, sized("last", left + 1)] }
      assert.strictEqual(size(over), LIMIT + 1)
      const refused = yield* refusal(here.from(set.revision, { board: over.boards.at(-1)! }))
      assert.deepStrictEqual([refused.reason, refused.message], ["limit", boardSetProblem(over)])
      const full = yield* here.from(set.revision, { board: sized("last", left) })
      assert.deepStrictEqual([size(full), boardSetProblem(full)], [LIMIT, null])

      // What isn't a map is refused by storage itself, whoever asks.
      const wrong = { revision: full.revision, board: map("m0", "Wrong", { width: 0 }) }
      const at = { userId: t.userId, chatId: chat.chatId, forkId: null, leafSlotId: slotId }
      assert.strictEqual((yield* refusal(t.writer.ChangeBoard({ ...at, change: wrong }))).reason, "invalid")
    })
  )
})
