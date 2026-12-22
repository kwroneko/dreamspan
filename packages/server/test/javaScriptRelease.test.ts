// What a server with nothing configured does about JavaScript since the release (spec/JAVASCRIPT.md
// §§3, 10): new agentic chats get Mixed, chats from before stay off on the same account and
// workflow, and nothing becomes a tool run or fails because of the default. Real turns against a
// loopback provider. Synthetic data only.
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect } from "effect"
import { builtinRefOf } from "@dreamspan/shared/builtins/slots.ts"
import type { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import { AppConfig, type AppConfigShape } from "../src/config.ts"
import {
  account,
  type Api,
  ask,
  type Body,
  DICE,
  record,
  server as plannerServer,
  setup,
  snapshotOf,
  stage,
  TURNED_OFF
} from "./support/javaScriptPlanner.ts"
import { tempDir } from "./support/tempDir.ts"

/** The switch as a server reads it from this environment. */
const switchOf = (env: Record<string, string>) =>
  AppConfig.pipe(
    Effect.map(({ javaScriptTools, javaScriptDisabled }) => ({ javaScriptTools, javaScriptDisabled })),
    Effect.provide(AppConfig.layer),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
  )
const server = (dataDir: string, config: Partial<AppConfigShape>) => plannerServer(dataDir, true, undefined, config)

const offered = (body: Body | null | undefined) =>
  ((body?.tools ?? []) as ReadonlyArray<{ readonly function: { readonly name: string } }>).map((t) => t.function.name)

const ownMode = (api: Api, chatId: Parameters<typeof ask>[1], mode: JavaScriptMode | null) =>
  api.ChangeCast({ chatId, slotId: null, change: { _tag: "JavaScriptMode", mode } })

describe("a server with the released defaults", () => {
  it.live("gives new chats Mixed and leaves the account's older ones off, on one workflow", () => {
    const dataDir = tempDir("javascript-release")
    return Effect.gen(function* () {
      const old = yield* Effect.gen(function* () {
        const { api, requests, runs, story, workflowOf } = yield* setup
        const workflow = yield* workflowOf([stage({ id: "reply", ...DICE })])
        const { chat, version } = yield* story(workflow, null)
        assert.strictEqual(version.status, "complete")
        assert.deepStrictEqual(runs.at(-1)!.javaScript, record("off", "chat"))
        assert.notInclude(offered(requests().at(-1)!.body), "run_js")
        return { workflow, story: chat.id, workshop: (yield* api.CreateWorkshop({})).id }
      }).pipe(Effect.scoped, Effect.provide(server(dataDir, { javaScriptTools: false })))

      yield* Effect.gen(function* () {
        const { api, requests, runs, story } = yield* setup
        /** What the last run froze and was offered. */
        const last = (expected: ReturnType<typeof record>, tool?: string) => {
          assert.deepStrictEqual(runs.at(-1)!.javaScript, expected)
          const names = offered(requests().at(-1)!.body)
          assert.strictEqual(names.includes("run_js"), expected.mode !== "off", names.join())
          if (tool !== undefined) assert.include(names, tool)
        }
        assert.deepStrictEqual(yield* api.GetJavaScriptSettings({}), { enabled: true })

        const made = yield* story(old.workflow, null)
        assert.strictEqual(made.version.status, "complete")
        last(record("mixed", "release"), "roll_dice")
        assert.deepStrictEqual((yield* snapshotOf(api, made.version.id)).agent?.javaScript, record("mixed", "release"))
        const again = (chatId: Parameters<typeof ask>[1]) =>
          Effect.map(ask(api, chatId), (version) =>
            assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
          )
        yield* again(old.story)
        last(record("off", "chat"), "roll_dice")
        yield* again(old.workshop)
        last(record("off", "chat"))
        const workshop = yield* api.CreateWorkshop({})
        yield* again(workshop.id)
        last(record("mixed", "release"))

        // An explicit Off holds, and Reset inherits again.
        yield* ownMode(api, workshop.id, "off")
        yield* again(workshop.id)
        last(record("off", "workshop"))
        yield* ownMode(api, workshop.id, null)
        yield* again(workshop.id)
        last(record("mixed", "release"))
        yield* story([stage({ id: "reply", ...DICE, javaScript: "off" })], null)
        last(record("off", "stage"), "roll_dice")
        yield* account(api, "off")
        yield* again(made.chat.id)
        last(record("off", "account"), "roll_dice")
        yield* account(api, null)

        // The older story follows once the user says so.
        yield* api.ChangeCast({
          chatId: old.story,
          slotId: null,
          change: { _tag: "JavaScriptDefault", follow: true }
        })
        yield* again(old.story)
        last(record("mixed", "release"), "roll_dice")
      }).pipe(Effect.scoped, Effect.provide(server(dataDir, yield* switchOf({}))))
    })
  })

  it.live("gives the built-in workflow with tools Mixed, and keeps a plain Writer one plain request", () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const { api, requests, runs, story } = yield* setup
        for (const plain of [builtinRefOf("plain"), [stage({ id: "reply" })]]) {
          const before = requests().length
          const { version } = yield* story(plain, null)
          assert.strictEqual(version.content, "Mira nods.")
          assert.lengthOf(requests(), before + 1)
          assert.notProperty(requests().at(-1)!.body, "tools")
          assert.notInclude(JSON.stringify(requests().at(-1)!.body), "run_js")
          assert.isEmpty(runs)
          assert.notProperty(yield* snapshotOf(api, version.id), "agent")
        }
        const { version } = yield* story(builtinRefOf("story-tools"), null)
        assert.strictEqual(version.status, "complete", JSON.stringify(version.error))
        assert.deepStrictEqual(runs.at(-1)!.javaScript, record("mixed", "release"))
        assert.include(offered(requests().at(-1)!.body), "run_js")
      }).pipe(Effect.scoped, Effect.provide(server(tempDir("javascript-release-builtin"), yield* switchOf({}))))
    })
  )

  for (const [title, env, config, reason] of [
    ["the operator turned JavaScript off", { JAVASCRIPT_TOOLS: "off" }, {}, TURNED_OFF],
    [
      "the runtime can't run",
      {},
      { javaScript: { memoryMb: 256, totalMemoryMb: 300, activeSeconds: 15 } },
      "JavaScript isn't available on this server: its memory limit has no room for one script"
    ]
  ] as const)
    it.live(`keeps direct calls for new chats where ${title}, and refuses only an explicit choice`, () =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const { api, requests, runs, story } = yield* setup
          assert.deepStrictEqual(yield* api.GetJavaScriptSettings({}), { enabled: true, unavailable: reason })
          const withheld = record("off", "release", "mixed")
          const { version } = yield* story([stage({ id: "reply", ...DICE })], null)
          assert.strictEqual(version.status, "complete")
          assert.deepStrictEqual(runs.at(-1)!.javaScript, withheld)
          const names = offered(requests().at(-1)!.body)
          assert.include(names, "roll_dice")
          assert.notInclude(names, "run_js")
          const workshop = yield* api.CreateWorkshop({})
          assert.strictEqual((yield* ask(api, workshop.id)).status, "complete")
          assert.deepStrictEqual(runs.at(-1)!.javaScript, withheld)

          const sent = requests().length
          const refused = yield* story([stage({ id: "reply", ...DICE, javaScript: "mixed" })], null)
          assert.strictEqual(refused.version.status, "failed")
          assert.include(JSON.stringify(refused.version.error), `${reason}. Set Tool calls`)
          assert.lengthOf(requests(), sent)
        }).pipe(
          Effect.scoped,
          Effect.provide(server(tempDir("javascript-release-missing"), { ...(yield* switchOf(env)), ...config }))
        )
      })
    )
})
