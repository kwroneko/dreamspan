// Every id in every state key's value, through the real writer (DESIGN §11). The oracle
// below says what a correct event is, independently of `stateKeyIds`: a valid value built
// from one user's things, whether a key may name things in the bin (it removes them), and
// which fields must belong to another field of the value. The ids are the fields whose
// value differs between two users' things. Every key that `stateKeyIds` gives ids must
// have an entry, so a new key gets these checks too.
import { assert, describe, it, layer } from "@effect/vitest"
import { newChatNote } from "@dreamspan/shared/editing.ts"
import type { ChatId, EntityId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { EntityKind, RefId, RevisionId } from "@dreamspan/shared/library.ts"
import type { McpConnectionId } from "@dreamspan/shared/mcp.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { type FoldableEvent, type StateEventData, stateKeyIds } from "@dreamspan/shared/state.ts"
import { Context, Effect, Layer } from "effect"
import * as Database from "../src/db/Database.ts"
import { tempDir } from "./support/tempDir.ts"
import { docFor } from "./support/docs.ts"
import { testWorkers } from "./support/bundles.ts"

interface Item {
  readonly entity: EntityId
  readonly ref: RefId
  readonly revision: RevisionId
}

/** One user's things: an entity of each kind, with its ref and head revision, and a model. */
type Things = { readonly [K in EntityKind]: Item } & {
  readonly connection: ConnectionId
  readonly model: ModelId
  /** An MCP server of the user's (spec/MCP.md §5.1). */
  readonly mcp: McpConnectionId
  /** A story chat other than the one the events go to (a workshop's attachment names one). */
  readonly chat: ChatId
}

type Value = Readonly<Record<string, unknown>>

interface Expected {
  readonly value: (t: Things) => Value
  /** Takes something out of the state, so it may name things in the bin. */
  readonly removes?: true
  /** Fields that must belong to another field: a ref or revision of its entity, a model of its connection. */
  readonly belongs?: ReadonlyArray<string>
  readonly creationOnly?: true
}

const oracle: { readonly [K in StateEventData["key"]]?: Expected } = {
  "lcm.settings": { value: (t) => ({ enabled: true, withPreset: "specific", preset: t.preset.ref }), removes: true },
  "lcm.stage_settings": {
    value: (t) => ({
      workflow: "builtin:plain",
      stageId: "research",
      withPreset: "specific",
      preset: t.preset.ref,
      connection: t.connection,
      model: t.model
    }),
    removes: true,
    belongs: ["model"]
  },
  "participant.join": { value: (t) => ({ entity: t.card.entity }) },
  "participant.leave": { value: (t) => ({ entity: t.card.entity }), removes: true },
  "presence.set": { value: (t) => ({ entity: t.card.entity, present: false }), removes: true },
  "away.set": { value: (t) => ({ entity: t.card.entity, away: true }), removes: true },
  "cast.role": { value: (t) => ({ entity: t.card.entity, role: "narrator" }), removes: true },
  "played_by_me.set": { value: (t) => ({ entities: [t.card.entity] }) },
  "card.swap": { value: (t) => ({ entity: t.card.entity, replaces: t.card.entity }) },
  "card.binding": {
    value: (t) => ({ entity: t.card.entity, ref: t.card.ref, revision: t.card.revision }),
    belongs: ["ref", "revision"]
  },
  "note.activate": { value: (t) => ({ note: t.note.entity }) },
  "note.deactivate": { value: (t) => ({ note: t.note.entity }), removes: true },
  "note.binding": { value: (t) => ({ note: t.note.entity, revision: t.note.revision }), belongs: ["revision"] },
  "note.audience": { value: (t) => ({ note: t.note.entity, agents: ["main"] }) },
  "preset.binding": { value: (t) => ({ ref: t.preset.ref, revision: t.preset.revision }), belongs: ["revision"] },
  "workflow.binding": { value: (t) => ({ ref: t.workflow.ref, revision: t.workflow.revision }), belongs: ["revision"] },
  "slot.model.binding": { value: (t) => ({ scopeKey: "builtin:model:agent", picks: [`${t.connection} ${t.model}`] }) },
  "slot.preset.binding": {
    value: (t) => ({ scopeKey: "builtin:preset:agent", ref: t.preset.ref, revision: t.preset.revision }),
    belongs: ["revision"]
  },
  "slot.tool.binding": {
    value: (t) => ({
      scopeKey: "builtin:tool:images",
      items: [
        { kind: "mcp_server", connectionId: t.mcp },
        { kind: "image_model", connection: t.connection, model: t.model }
      ]
    })
  },
  "preset_overlay.binding": { value: (t) => ({ overlay: t.preset_overlay.entity, on: true }) },
  "model.binding": { value: (t) => ({ connection: t.connection, model: t.model }), belongs: ["model"] },
  "lorebook.binding": { value: (t) => ({ entity: t.card.entity, ref: t.lorebook.ref }) },
  "lorebook.attach": { value: (t) => ({ ref: t.lorebook.ref }) },
  "lorebook.detach": { value: (t) => ({ ref: t.lorebook.ref }), removes: true },
  "lorebook.remove": { value: (t) => ({ ref: t.lorebook.ref }), removes: true },
  "lorebook.embedded": { value: (t) => ({ entity: t.card.entity, on: false }) },
  "agent.mcp": { value: (t) => ({ connection: t.mcp, on: true }) },
  "agent.mcp_helper": { value: (t) => ({ connection: t.mcp, on: true }) },
  "agent.mcp_sidecar": { value: (t) => ({ connection: t.mcp, on: true }) },
  "agent.permission": { value: (t) => ({ note: t.note.entity, card: t.card.entity, field: "description", on: true }) },
  "workshop.attached": { value: (t) => ({ chat: t.chat }), creationOnly: true },
  // Written only by CreateWorkshop and the fork hook (pairing), and by the version insert (story_at).
  // A chat's first fork has the chat's id.
  "workshop.paired": { value: (t) => ({ fork: t.chat }), creationOnly: true },
  "workshop.story_at": { value: (t) => ({ leaf: t.chat }), creationOnly: true },
  // Written only by the function operations, which check what they name (storedFunctions.test.ts).
  "function.bind": { value: (t) => ({ name: "check", function: t.chat, revision: t.chat }), creationOnly: true },
  "function.attach": {
    value: (t) => ({ alias: "check", function: t.chat, revision: t.chat, agent: null }),
    creationOnly: true
  }
}

const kinds: ReadonlyArray<EntityKind> = ["card", "preset", "lorebook", "note", "preset_overlay", "workflow"]

class Fixture extends Context.Service<
  Fixture,
  {
    /** Adds the event as bob; "ok" or the error tag. */
    readonly add: (key: string, value: Value, scope?: string) => Effect.Effect<string>
    readonly own: Things
    /** bob's too, but other things than `own`: a link from an `own` field fails. */
    readonly second: Things
    /** bob's, in the bin. */
    readonly deleted: Things
    readonly foreignNote: Item
    readonly theirs: Things
  }
>()("test/stateKeys/Fixture") {}

const fixture = Layer.effect(
  Fixture,
  Effect.gen(function* () {
    const writer = yield* Database.Writer
    const things = (userId: UserId, chatId: ChatId) =>
      Effect.gen(function* () {
        const items = yield* Effect.forEach(kinds, (kind) =>
          writer
            .CreateEntity({
              userId,
              kind,
              label: kind,
              subtitle: "",
              doc: kind === "note" ? newChatNote(chatId, kind) : docFor(kind, kind),
              schemaVersion: 1,
              origin: "user",
              sourcePath: null
            })
            .pipe(
              Effect.map(({ entityId, ref }) => [kind, { entity: entityId, ref: ref.id, revision: ref.headRevisionId }])
            )
        )
        const connection = yield* writer.CreateConnection({
          userId,
          connectionId: uuidv7() as ConnectionId,
          kind: "openai-chat",
          api: "openai-completions",
          settings: {
            name: "Local",
            baseUrl: "http://127.0.0.1:9/v1",
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          },
          credential: { existing: null }
        })
        const model = yield* writer.AddUserModel({ userId, connectionId: connection.id, key: "m", overrides: {} })
        const mcp = yield* writer.CreateMcpConnection({
          userId,
          connectionId: uuidv7() as McpConnectionId,
          settings: {
            name: "Tools",
            about: "",
            transport: "streamable-http",
            url: "http://127.0.0.1:9/mcp",
            timeoutS: 60
          },
          credential: { existing: null },
          at: Date.now()
        })
        const story = yield* writer.CreateChat({
          userId,
          kind: "rp",
          status: "active",
          title: "Story",
          participants: [],
          greeting: null
        })
        return {
          ...Object.fromEntries(items),
          connection: connection.id,
          model: model.id,
          mcp: mcp.id,
          chat: story.id
        } as Things
      })
    const bob = (yield* writer.EnsureUser({ handle: "bob", displayName: "Bob" })).id
    const ana = (yield* writer.EnsureUser({ handle: "ana", displayName: "Ana" })).id
    const chat = yield* writer.CreateChat({
      userId: bob,
      kind: "rp",
      status: "active",
      title: "",
      participants: [],
      greeting: null
    })
    const deleted = yield* things(bob, chat.id)
    for (const kind of kinds) yield* writer.DeleteEntity({ userId: bob, entityId: deleted[kind].entity })
    yield* writer.DeleteConnection({ userId: bob, connectionId: deleted.connection })
    yield* writer.DeleteMcpConnection({ userId: bob, connectionId: deleted.mcp })
    yield* writer.DeleteChat({ userId: bob, chatId: deleted.chat })
    const otherChat = yield* writer.CreateChat({
      userId: bob,
      kind: "rp",
      status: "active",
      title: "Other",
      participants: [],
      greeting: null
    })
    const foreign = yield* writer.CreateChatNote({ userId: bob, chatId: otherChat.id, title: "Foreign" })
    return {
      foreignNote: { entity: foreign.entityId, ref: foreign.id, revision: foreign.headRevisionId },
      add: (key: string, value: Value, scope?: string) =>
        writer
          .AddStateEvent({
            userId: bob,
            chatId: chat.id,
            slotId: null,
            versionId: null,
            scope: (scope ?? null) as FoldableEvent["scope"],
            data: { key, value } as StateEventData
          })
          .pipe(
            Effect.map(() => "ok"),
            Effect.catch((error) => Effect.succeed(error._tag))
          ),
      own: yield* things(bob, chat.id),
      second: yield* things(bob, chat.id),
      deleted,
      theirs: yield* things(ana, otherChat.id)
    }
  })
).pipe(
  Layer.provide(
    Database.layer({
      dataDir: tempDir("state-keys"),
      readers: 1,
      allowNetworkFs: false,
      ...testWorkers
    })
  )
)

const withIds = Object.entries(stateKeyIds)
  .filter(([, declared]) => Object.keys(declared.ids).length > 0)
  .map(([key]) => key)

/** The kind and table of an id among `t`'s library things, if it's one. */
const libraryItem = (t: Things, id: unknown) => {
  for (const kind of kinds) {
    for (const table of ["entity", "ref", "revision"] as const) {
      if (t[kind][table] === id) return { kind, table }
    }
  }
  return undefined
}

describe("state key oracle", () => {
  it("covers every key that names ids", () => {
    assert.deepStrictEqual(
      withIds.filter((key) => !(key in oracle)),
      []
    )
  })
})

layer(fixture, { excludeTestServices: true, timeout: "60 seconds" })("state key ids", (it) => {
  for (const [key, expected] of Object.entries(oracle) as Array<[string, Expected]>) {
    const outcome = (value: (f: Fixture["Service"]) => Value, result: string) =>
      Effect.flatMap(Fixture, (f) => Effect.map(f.add(key, value(f)), (r) => assert.strictEqual(r, result)))
    // The fields that hold ids: they differ between two users' things.
    const fields = Object.keys(expected.value(placeholder("a"))).filter(
      (field) =>
        JSON.stringify(expected.value(placeholder("a"))[field]) !==
        JSON.stringify(expected.value(placeholder("b"))[field])
    )
    const swap = (f: Fixture["Service"], field: string, from: Things) => ({
      ...expected.value(f.own),
      [field]: expected.value(from)[field]
    })

    it.effect(`${key}: the user's own things${expected.creationOnly ? " require creation" : ""}`, () =>
      outcome((f) => expected.value(f.own), expected.creationOnly ? "NotFound" : "ok")
    )
    it.effect(`${key}: things in the bin ${expected.removes ? "can be taken out" : "are NotFound"}`, () =>
      outcome((f) => expected.value(f.deleted), expected.removes ? "ok" : "NotFound")
    )
    for (const field of fields) {
      it.effect(`${key}.${field}: another user's is NotFound`, () =>
        outcome((f) => swap(f, field, f.theirs), "NotFound")
      )
      const held = expected.value(placeholder("a"))[field]
      const item = libraryItem(placeholder("a"), Array.isArray(held) ? held[0] : held)
      if (item !== undefined) {
        const other = item.kind === "card" ? "note" : "card"
        it.effect(`${key}.${field}: a ${other} instead of a ${item.kind} is NotFound`, () =>
          outcome((f) => {
            const id = f.own[other][item.table]
            return { ...expected.value(f.own), [field]: Array.isArray(held) ? [id] : id }
          }, "NotFound")
        )
      }
      if (expected.belongs?.includes(field)) {
        it.effect(`${key}.${field}: one that doesn't belong to the value's other ids is NotFound`, () =>
          outcome((f) => swap(f, field, f.second), "NotFound")
        )
      }
    }
  }

  for (const key of ["note.activate", "note.deactivate", "note.binding", "note.audience"] as const) {
    it.effect(`${key}: another chat's note is NotFound`, () =>
      Effect.gen(function* () {
        const f = yield* Fixture
        const value =
          key === "note.binding"
            ? { note: f.foreignNote.entity, revision: f.foreignNote.revision }
            : { note: f.foreignNote.entity, ...(key === "note.audience" ? { agents: ["main"] } : {}) }
        assert.strictEqual(yield* f.add(key, value), "NotFound")
      })
    )
  }

  // An event's scope, when it isn't a role, is a participant: a card of the user's.
  const scoped = (scope: (f: Fixture["Service"]) => string, result: string) =>
    Effect.flatMap(Fixture, (f) =>
      Effect.map(f.add("preset.binding", { ref: f.own.preset.ref }, scope(f)), (r) => assert.strictEqual(r, result))
    )
  it.effect("scope: a role", () => scoped(() => "narrator", "ok"))
  it.effect("scope: the user's own card", () => scoped((f) => f.own.card.entity, "ok"))
  it.effect("scope: another user's card is NotFound", () => scoped((f) => f.theirs.card.entity, "NotFound"))
  it.effect("scope: a note instead of a card is NotFound", () => scoped((f) => f.own.note.entity, "NotFound"))
  it.effect("scope: a card in the bin is NotFound", () => scoped((f) => f.deleted.card.entity, "NotFound"))
})

/** Things with made-up ids, only to tell id fields from the rest. */
function placeholder(prefix: string): Things {
  const item = (kind: string) =>
    ({ entity: `${prefix}-${kind}-e`, ref: `${prefix}-${kind}-r`, revision: `${prefix}-${kind}-v` }) as unknown as Item
  return {
    card: item("card"),
    preset: item("preset"),
    lorebook: item("lorebook"),
    note: item("note"),
    preset_overlay: item("preset_overlay"),
    workflow: item("workflow"),
    connection: `${prefix}-c` as ConnectionId,
    model: `${prefix}-m` as ModelId,
    mcp: `${prefix}-mcp` as McpConnectionId,
    chat: `${prefix}-chat` as ChatId
  }
}
