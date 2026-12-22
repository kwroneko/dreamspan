// The account's defaults for keeping the model's thinking (`thinkingDefaults`): saved and read back
// through the real API and database worker, used by stories and workshops whose chat has no choice of
// its own, and gone again when cleared. Synthetic chats and a fake provider only.
import { assert, describe, it } from "@effect/vitest"
import type { Chat } from "@dreamspan/shared/chat.ts"
import type { ChatEvent } from "@dreamspan/shared/chatApi.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { GenerationDefaultsChange } from "@dreamspan/shared/generation.ts"
import type {
  ThinkingPreservationDefaults,
  ThinkingPreservationSettings
} from "@dreamspan/shared/thinkingPreservation.ts"
import { Effect, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { databaseFile, writerConnection } from "../src/db/connection.ts"
import { operationPolicies } from "../src/db/operationPolicies.ts"
import { settingsRegistry } from "../src/db/settings.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { type AnthropicBody, enforcingAnthropic } from "./support/enforcingAnthropic.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { startMockProvider } from "./support/mockProvider.ts"

type Api = Effect.Success<ReturnType<typeof client>>

/** A provider whose n-th reply thinks "Thought n.", and every request it got. */
const thinkingProvider = Effect.gen(function* () {
  let n = 0
  const bodies: Array<string> = []
  const fake = enforcingAnthropic({
    chain: true,
    reply: () => {
      n++
      return { thinking: `Thought ${n}.`, text: `Reply ${n}.` }
    }
  })
  const mock = yield* Effect.acquireRelease(
    Effect.promise(() =>
      startMockProvider((request, res) => {
        bodies.push(JSON.stringify(request.body))
        return fake.handler(request, res)
      })
    ),
    (m) => Effect.promise(() => m.close())
  )
  /** The thinking the newest request carried. */
  const sent = () =>
    (JSON.parse(bodies.at(-1)!) as AnthropicBody).messages.flatMap((m) =>
      m.role === "assistant" && Array.isArray(m.content)
        ? (m.content as ReadonlyArray<{ type: string; thinking?: string }>).flatMap((b) =>
            b.type === "thinking" ? [b.thinking] : []
          )
        : []
    )
  return { url: mock.url, bodies, sent }
})

const story = (api: Api, url: string, own?: ThinkingPreservationSettings) =>
  generateReply(api, {
    connection: { kind: "anthropic", baseUrl: url, apiKey: "sk-ant-made-up-for-tests-0000" },
    modelKey: "claude-opus-5",
    model: {},
    ...(own ? { state: [{ key: "thinking.settings", value: own }] } : {})
  })

const watch = (api: Api, chat: Chat) =>
  Effect.gen(function* () {
    const events: Array<ChatEvent> = []
    yield* api.SubscribeChat({ chatId: chat.id }).pipe(
      Stream.runForEach((batch) => Effect.sync(() => events.push(...batch))),
      Effect.forkScoped
    )
    yield* eventually(() => events.length > 0)
    return events
  })

const turn = (api: Api, chat: Chat, events: ReadonlyArray<ChatEvent>, content: string) =>
  Effect.gen(function* () {
    const { activeLeafSlotId } = yield* api.GetChat({ chatId: chat.id })
    const user = yield* posted(
      api.SendMessage({ chatId: chat.id, parentSlotId: activeLeafSlotId, branch: false, content })
    )
    const reply = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: user.entry.slotId, branch: false }))
    yield* eventually(() => finished(events, reply.entry.version.id) !== undefined)
    const version = finished(events, reply.entry.version.id)!
    assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
  })

const save = (api: Api, thinkingDefaults: ThinkingPreservationDefaults | null) =>
  api.ChangeGenerationDefaults({ change: { thinkingDefaults } })

describe("the account's thinking defaults", () => {
  it.live("are saved, kept beside other defaults, and cleared", () =>
    Effect.gen(function* () {
      const api = yield* client()
      const none = yield* api.GetGenerationDefaults()
      assert.notProperty(none, "thinkingDefaults")
      const chosen = { rp: { mode: "last_n", lastN: 3 }, workshop: { mode: "off" } } as const
      assert.deepStrictEqual((yield* save(api, chosen)).thinkingDefaults, chosen)
      yield* api.ChangeGenerationDefaults({ change: { judgeEndings: true } })
      const kept = yield* api.GetGenerationDefaults()
      assert.deepStrictEqual(kept.thinkingDefaults, chosen)
      assert.deepStrictEqual(
        (yield* api.SetGenerationDefaults({ defaults: { ...kept, thinkingDefaults: { rp: { mode: "all" } } } }))
          .thinkingDefaults,
        { rp: { mode: "all" } }
      )
      yield* api.ChangeGenerationDefaults({ change: { judgeEndings: false } })
      yield* save(api, null)
      assert.deepStrictEqual(yield* api.GetGenerationDefaults(), none)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("decide what a story sends back, under the story's own choice", () =>
    Effect.gen(function* () {
      const provider = yield* thinkingProvider
      const api = yield* client()
      yield* save(api, { rp: { mode: "last_n", lastN: 1 }, workshop: { mode: "off" } })
      const { chat, events } = yield* story(api, provider.url)
      yield* turn(api, chat, events, "The tide turns.")
      assert.deepStrictEqual(provider.sent(), ["Thought 1."])
      yield* turn(api, chat, events, "Mira laughs.")
      assert.deepStrictEqual(provider.sent(), ["Thought 2."])
      // What the panel says is what the request did.
      assert.include((yield* api.GetNextContext({ chatId: chat.id, leafSlotId: null })).thinking?.health, {
        mode: "last_n",
        lastN: 1
      })
      // A story with its own choice keeps it, whatever the account's is now.
      const all = yield* story(api, provider.url, { mode: "all" })
      yield* turn(api, all.chat, all.events, "The tide turns.")
      yield* turn(api, all.chat, all.events, "Mira laughs.")
      assert.deepStrictEqual(provider.sent(), ["Thought 4.", "Thought 5."])
      const off = yield* story(api, provider.url, { mode: "off" })
      yield* turn(api, off.chat, off.events, "The tide turns.")
      assert.deepStrictEqual(provider.sent(), [])
      // Cleared, a story sends none again: the built-in.
      yield* save(api, null)
      const after = yield* story(api, provider.url)
      yield* turn(api, after.chat, after.events, "The tide turns.")
      assert.deepStrictEqual(provider.sent(), [])
      yield* turn(api, chat, events, "Night falls.")
      assert.deepStrictEqual(provider.sent(), [])
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("decide what a workshop sends back, under the workshop's own choice", () =>
    Effect.gen(function* () {
      const provider = yield* thinkingProvider
      const api = yield* client()
      yield* story(api, provider.url)
      yield* save(api, { rp: { mode: "all" }, workshop: { mode: "off" } })
      const workshop = yield* api.CreateWorkshop({ title: "Notes" })
      const events = yield* watch(api, workshop)
      yield* turn(api, workshop, events, "Say hello.")
      yield* turn(api, workshop, events, "Again.")
      assert.deepStrictEqual(provider.sent(), [])
      yield* api.ChangeThinkingSettings({ chatId: workshop.id, change: { mode: "last_n", lastN: 1 } })
      yield* turn(api, workshop, events, "Once more.")
      assert.deepStrictEqual(provider.sent(), ["Thought 3."])
      yield* api.ChangeThinkingSettings({ chatId: workshop.id, change: { mode: null, lastN: null } })
      yield* save(api, null)
      const fresh = yield* api.CreateWorkshop({ title: "After" })
      const later = yield* watch(api, fresh)
      yield* turn(api, fresh, later, "Say hello.")
      yield* turn(api, fresh, later, "Again.")
      assert.deepStrictEqual(provider.sent(), ["Thought 5."], "the built-in: all in workshops")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
  )

  it.live("once cleared, leave every request as if never set, byte for byte", () =>
    Effect.gen(function* () {
      const requests = (before: (api: Api) => Effect.Effect<unknown, unknown>) =>
        Effect.gen(function* () {
          const provider = yield* thinkingProvider
          const api = yield* client()
          yield* before(api)
          const { chat, events } = yield* story(api, provider.url)
          yield* turn(api, chat, events, "The tide turns.")
          return provider.bodies
        }).pipe(Effect.scoped, Effect.provide(serverLayer(testConfig())))
      const never = yield* requests(() => Effect.void)
      const cleared = yield* requests((api) =>
        Effect.andThen(save(api, { rp: { mode: "all" }, workshop: { mode: "off" } }), save(api, null))
      )
      assert.lengthOf(never, 2)
      assert.deepStrictEqual(cleared, never)
    })
  )
})

/** One change of every default there is; a new field of the change doesn't compile until it is here. */
const EVERY: Required<GenerationDefaultsChange> = {
  persona: null,
  model: null,
  splitMode: "single",
  prepModel: "summary",
  prepPostSync: true,
  postSyncModel: "off",
  imageModel: null,
  sidecarModel: "off",
  sidecarTiming: "after_write",
  preset: null,
  workflow: "builtin:plain",
  judge: null,
  judgeEndings: true,
  fallback: null,
  summarizer: null,
  tail: "Summarize the story.",
  lcm: { enabled: true },
  thinkingDefaults: { rp: { mode: "all" } },
  javaScript: null
}

describe("the settings a change of defaults writes", () => {
  it.live("are all registered, and all kept for Undo", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const api = yield* client()
      const { id } = yield* api.Whoami()
      const userId = id as UserId
      assert.sameMembers(Object.keys(EVERY), Object.keys(GenerationDefaultsChange.fields))
      const refused: Array<string> = []
      for (const [field, value] of Object.entries(EVERY))
        yield* api
          .ChangeGenerationDefaults({ change: { [field]: value } })
          .pipe(Effect.catch(() => Effect.sync(() => refused.push(field))))
      assert.deepStrictEqual(refused, [])
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const written = (yield* sql<{ key: string }>`SELECT key FROM settings
          WHERE scope = 'user' AND scope_id = ${userId} AND (key LIKE 'generation.%' OR key IN ('chat.persona', 'workflow.default'))`).map(
          ({ key }) => key
        )
        // Each field has its own setting, but for the four parts of `generation.lcm`.
        assert.lengthOf(written, Object.keys(EVERY).length - 3)
        for (const key of written) assert.strictEqual(settingsRegistry.get(key)?.scope, "user", key)
        const policy = operationPolicies.get("ChangeGenerationDefaults")!
        const kept = (yield* policy.before(sql, userId, { change: {} } as never)) as ReadonlyArray<{ key: string }>
        // JavaScript is the user's alone: the assistant can't change it, so there is nothing to undo.
        assert.sameMembers(
          kept.map(({ key }) => key),
          written.filter((key) => key !== "generation.javascript")
        )
      }).pipe(Effect.provide(writerConnection(databaseFile(config.dataDir))))
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })
})
