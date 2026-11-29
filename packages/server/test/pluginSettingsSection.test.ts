// A plugin's settings section reads and writes only its own registered keys (client:settingsSections).
import { expect, it } from "vitest"
import { Effect } from "effect"
import { client, login, serverLayer, testConfig } from "./support/config.ts"

const plugin = (id: string, worker: string) => ({
  "dreamspan-plugin.json": JSON.stringify({
    id,
    name: id,
    api: 1,
    client: null,
    server: null,
    worker: "worker.ts",
    surfaces: ["worker:settingsRegistry"],
    overrides: [],
    replaces: [],
    network: false,
    base: null
  }),
  "worker.ts": `import {Effect,Schema,type Activate} from "@dreamspan/plugin-api/worker"
export const activate: Activate = host => Effect.gen(function* () { ${worker} })`
})
const key = (id: string, scope: string, schema: string) =>
  `yield* host.registries.settingsRegistry!.register({ id: ${JSON.stringify(id)}, scope: ${JSON.stringify(scope)}, schema: ${schema} });`
const tag = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) => (error as { readonly _tag: string })._tag)

it(
  "scopes a plugin's settings to its own keys, checks schemas and revisions, and hides them while off",
  { timeout: 180_000, tags: ["slow"] },
  async () => {
    const config = testConfig()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const local = yield* client(),
            admin = yield* local.Whoami()
          yield* local.SetPassword({ userId: admin.id, currentPassword: null, newPassword: "synthetic-admin-password" })
          const api = yield* client({ cookie: (yield* login(admin.handle, "synthetic-admin-password")).cookie })
          const enable = (id: string, files: Record<string, string>) =>
            Effect.flatMap(api.CreatePlugin({ scope: "instance", id, files }), (commit) =>
              api.EnablePlugin({ scope: "instance", id, commit, consent: true })
            )
          const target = { scope: "instance" as const, id: "tuned" }
          expect(
            (yield* enable(
              "tuned",
              plugin(
                "tuned",
                key("tuned/greeting", "user", "Schema.String") +
                  key("tuned/mode", "app", 'Schema.Literals(["calm", "bold"])') +
                  key("tuned/device", "device", "Schema.Boolean")
              )
            )).ok
          ).toBe(true)
          expect(
            (yield* enable("neighbour", plugin("neighbour", key("neighbour/secret", "user", "Schema.String")))).ok
          ).toBe(true)
          // Another plugin's prefix can't be registered, so it can't reach this plugin's section.
          const intruder = yield* enable("intruder", plugin("intruder", key("tuned/stolen", "user", "Schema.String")))
          expect(intruder.ok).toBe(false)

          const listed = yield* api.GetPluginSettings(target)
          expect(listed.map((s) => [s.key, s.scope, s.value, s.revision, s.writable])).toEqual([
            ["tuned/greeting", "user", null, 0, true],
            ["tuned/mode", "app", null, 0, true]
          ])
          expect(
            yield* api.SetPluginSetting({ ...target, key: "tuned/greeting", value: "Hello", expectedRevision: 0 })
          ).toBe(1)
          // A second writer with the same snapshot loses: the stale-write path of the settings table.
          expect(
            yield* tag(api.SetPluginSetting({ ...target, key: "tuned/greeting", value: "Other", expectedRevision: 0 }))
          ).toBe("StaleWrite")
          expect(
            yield* tag(api.SetPluginSetting({ ...target, key: "tuned/greeting", value: 42, expectedRevision: 1 }))
          ).toBe("PluginRejected")
          expect(
            yield* tag(api.SetPluginSetting({ ...target, key: "tuned/mode", value: "loud", expectedRevision: 0 }))
          ).toBe("PluginRejected")
          expect(
            yield* api.SetPluginSetting({ ...target, key: "tuned/mode", value: "bold", expectedRevision: 0 })
          ).toBe(1)
          // Never another plugin's key, a core key or a device key.
          for (const other of ["neighbour/secret", "display", "shell.pinsCollapsed", "tuned/device", "tuned/missing"])
            expect(
              yield* tag(api.SetPluginSetting({ ...target, key: other, value: true, expectedRevision: 0 })),
              other
            ).toBe("PluginRejected")
          expect((yield* api.GetPluginSettings({ scope: "instance", id: "neighbour" })).map((s) => s.key)).toEqual([
            "neighbour/secret"
          ])
          // A private plugin of the same name never sees the instance plugin's keys.
          expect(yield* api.GetPluginSettings({ scope: "user", id: "tuned" })).toEqual([])

          const user = yield* api.CreateUser({
            handle: "settings-user",
            displayName: "Settings user",
            role: "user",
            password: "synthetic-user-password"
          })
          const userApi = yield* client({ cookie: (yield* login(user.handle, "synthetic-user-password")).cookie })
          // App values are instance-wide: another account sees the key, but not its value.
          const seen = yield* userApi.GetPluginSettings(target)
          expect(seen.map((s) => [s.key, s.value, s.revision, s.writable])).toEqual([
            ["tuned/greeting", null, 0, true],
            ["tuned/mode", null, 0, false]
          ])
          for (const revision of [0, 1])
            expect(
              yield* tag(
                userApi.SetPluginSetting({ ...target, key: "tuned/mode", value: "calm", expectedRevision: revision })
              )
            ).toBe("PluginRejected")
          expect((yield* api.GetPluginSettings(target)).find((s) => s.key === "tuned/mode")?.value).toBe("bold")
          expect(
            yield* userApi.SetPluginSetting({ ...target, key: "tuned/greeting", value: "Mine", expectedRevision: 0 })
          ).toBe(1)
          expect((yield* api.GetPluginSettings(target)).find((s) => s.key === "tuned/greeting")?.value).toBe("Hello")

          yield* api.DisablePlugin(target)
          expect(yield* api.GetPluginSettings(target)).toEqual([])
          expect(
            yield* tag(api.SetPluginSetting({ ...target, key: "tuned/greeting", value: "Off", expectedRevision: 1 }))
          ).toBe("PluginRejected")
        })
      ).pipe(Effect.provide(serverLayer(config)))
    )
  }
)
