// Settings a plugin declares in its manifest: private (browser-only) plugins get saved values too.
import { describe, expect, it } from "vitest"
import { Effect, Schema } from "effect"
import {
  declaredSettingSchema,
  PluginManifest,
  settingDeclarationProblem,
  settingDeclarationShapeProblem,
  type PluginSettingDeclaration
} from "@dreamspan/shared/plugins.ts"
import { pluginAccessGrows, pluginConsent } from "@dreamspan/shared/pluginConsent.ts"
import { pluginFolder, repoVersions, saveFiles } from "../src/plugins/repo.ts"
import { checkPlugin } from "../src/plugins/check.ts"
import { client, login, serverLayer, testConfig } from "./support/config.ts"
import { tempDir } from "./support/tempDir.ts"

const declarations: ReadonlyArray<PluginSettingDeclaration> = [
  { key: "greeting", label: "Greeting", type: "string", maxLength: 10, default: "Hi" },
  { key: "loud", label: "Loud", type: "boolean", default: false },
  { key: "level", label: "Level", type: "number", min: 0, max: 5, integer: true, default: 1 },
  { key: "mood", label: "Mood", type: "choice", options: ["calm", "bold"], default: "calm" }
]
const manifest = (id: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    id,
    name: id,
    api: 1,
    server: null,
    worker: null,
    client: "client.tsx",
    surfaces: ["client:settingsSections"],
    overrides: [],
    replaces: [],
    network: false,
    base: null,
    settings: declarations,
    ...extra
  })
const plugin = (id: string, extra: Record<string, unknown> = {}) => ({
  "dreamspan-plugin.json": manifest(id, extra),
  "client.tsx": `import type { Activate } from "@dreamspan/plugin-api/client"
export const activate: Activate = (host) => { host.registries.settingsSections!.register({ id: host.id, component: () => null }) }`
})

describe("declared settings", () => {
  const decode = Schema.decodeUnknownSync(PluginManifest)
  const bare = () => {
    const { settings: _, ...rest } = JSON.parse(manifest("tuned")) as Record<string, unknown>
    return rest
  }
  it("decodes the four types and refuses malformed declarations", () => {
    expect(decode(JSON.parse(manifest("tuned"))).settings).toEqual(declarations)
    // Manifests without settings still decode.
    expect(decode(bare()).settings).toBeUndefined()
    for (const bad of [
      { key: "a/b", label: "Slash", type: "boolean", default: true },
      { key: "Upper", label: "Upper", type: "boolean", default: true },
      { key: "empty", label: "", type: "boolean", default: true },
      { key: "colour", label: "Colour", type: "colour", default: "red" },
      { key: "text", label: "No limit", type: "string", default: "" },
      { key: "text", label: "Huge", type: "string", maxLength: 70000, default: "" },
      { key: "pick", label: "No options", type: "choice", options: [], default: "" },
      { key: "flag", label: "Wrong default", type: "boolean", default: "yes" }
    ])
      expect(() => decode({ ...JSON.parse(manifest("tuned")), settings: [bad] }), JSON.stringify(bad)).toThrow()
  })
  it("refuses duplicate keys, impossible bounds, repeated options and defaults the type refuses", () => {
    expect(settingDeclarationProblem(declarations)).toBeNull()
    expect(settingDeclarationProblem([declarations[0]!, declarations[0]!])).toMatch(/declared twice/)
    expect(settingDeclarationProblem([{ key: "n", label: "N", type: "number", min: 5, max: 1, default: 3 }])).toMatch(
      /minimum above/
    )
    expect(
      settingDeclarationProblem([{ key: "c", label: "C", type: "choice", options: ["a", "a"], default: "a" }])
    ).toMatch(/option twice/)
    for (const setting of [
      { key: "n", label: "N", type: "number", min: 0, max: 5, default: 6 },
      { key: "i", label: "I", type: "number", integer: true, default: 1.5 },
      { key: "s", label: "S", type: "string", maxLength: 2, default: "abc" },
      { key: "c", label: "C", type: "choice", options: ["a"], default: "b" }
    ] as const)
      expect(settingDeclarationProblem([setting]), setting.key).toMatch(/default/)
    expect(
      settingDeclarationProblem(
        Array.from({ length: 33 }, (_, n) => ({ key: `k${n}`, label: "K", type: "boolean" as const, default: true }))
      )
    ).toMatch(/at most 32/)
  })
  it("validates values with the declared type", () => {
    const accepts = (index: number, value: unknown) => Schema.is(declaredSettingSchema(declarations[index]!))(value)
    expect([accepts(0, "Hello"), accepts(0, "Much too long"), accepts(0, 3)]).toEqual([true, false, false])
    expect([accepts(1, true), accepts(1, "true")]).toEqual([true, false])
    expect([accepts(2, 0), accepts(2, 5), accepts(2, 6), accepts(2, -1), accepts(2, 2.5), accepts(2, NaN)]).toEqual([
      true,
      true,
      false,
      false,
      false,
      false
    ])
    expect([accepts(3, "bold"), accepts(3, "loud")]).toEqual([true, false])
  })
  it("names saved settings in the consent and asks again when a version adds them", () => {
    const withSettings = decode(JSON.parse(manifest("tuned")))
    const without = decode(bare())
    expect(pluginConsent(withSettings, "user")).toContain("Saves its own settings in your account.")
    expect(pluginConsent(withSettings, "instance")).toContain("Saves its own settings for each account.")
    expect(pluginConsent(without, "user").some((line) => line.startsWith("Saves its own settings"))).toBe(false)
    expect(pluginAccessGrows(without, withSettings)).toBe(true)
    expect(pluginAccessGrows(withSettings, withSettings)).toBe(false)
  })
  it("fails the manifest check with the reason", { timeout: 60_000, tags: ["slow"] }, async () => {
    const dir = tempDir("plugin-declared-settings")
    const commit = await saveFiles(
      dir,
      "",
      "tuned",
      plugin("tuned", { settings: [declarations[0], declarations[0]] }),
      true,
      "Duplicate setting"
    )
    expect(await checkPlugin(dir, "", "tuned", commit)).toMatchObject({
      ok: false,
      step: "manifest",
      message: 'The setting "greeting" is declared twice.',
      detail: 'The setting "greeting" is declared twice.'
    })
  })
  const malformed = [
    [
      "an uppercase key",
      { key: "Greeting", label: "Greeting", type: "boolean", default: true },
      /^The setting key "Greeting" isn't allowed\. A key starts with a lowercase letter/
    ],
    [
      "a string with no maximum length",
      { key: "text", label: "Text", type: "string", default: "" },
      /^The setting "text" needs a maximum length\.$/
    ],
    [
      "a label over 80 characters",
      { key: "long", label: "L".repeat(81), type: "boolean", default: true },
      /^The setting "long" needs a label of 1 to 80 characters\.$/
    ]
  ] as const
  it("names a malformed declaration's key and problem in plain words", () => {
    for (const [name, setting, reason] of malformed)
      expect(settingDeclarationShapeProblem([setting]), name).toMatch(reason)
    expect(settingDeclarationShapeProblem(undefined)).toBeNull()
    expect(settingDeclarationShapeProblem(declarations)).toBeNull()
    expect(settingDeclarationShapeProblem({})).toMatch(/must be a list/)
    expect(settingDeclarationShapeProblem([declarations[0], 3])).toMatch(/^Setting 2 /)
    expect(settingDeclarationShapeProblem([{ key: "c", label: "C", type: "colour", default: "red" }])).toMatch(
      /unknown type/
    )
    // A long malformed key is shortened.
    expect(
      settingDeclarationShapeProblem([{ key: "X".repeat(500), label: "X", type: "boolean", default: true }])!.length
    ).toBeLessThan(200)
  })
  it(
    "fails the check of a malformed declaration with that reason and still lists the version",
    { timeout: 120_000, tags: ["slow"] },
    async () => {
      const dir = tempDir("plugin-malformed-settings")
      for (const [name, setting, reason] of malformed) {
        const id = `bad-${malformed.findIndex(([other]) => other === name)}`
        const commit = await saveFiles(dir, "", id, plugin(id, { settings: [setting] }), true, `Version with ${name}`)
        const report = await checkPlugin(dir, "", id, commit)
        expect(report, name).toMatchObject({ ok: false, step: "manifest" })
        expect(report.message, name).toMatch(reason)
        expect(report.detail, name).toMatch(reason)
        const versions = await repoVersions(pluginFolder(dir, "", id), [])
        expect(versions, name).toEqual([
          { commit, message: `Version with ${name}\n`, manifest: null, problem: expect.stringMatching(reason) }
        ])
      }
    }
  )
})

const tag = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) => (error as { readonly _tag: string })._tag)

it(
  "gives a private plugin its own saved settings, per account and plugin, kept while off and removed with its data",
  { timeout: 240_000, tags: ["slow"] },
  async () => {
    const config = testConfig()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const local = yield* client(),
            admin = yield* local.Whoami()
          yield* local.SetPassword({ userId: admin.id, currentPassword: null, newPassword: "synthetic-admin-password" })
          const api = yield* client({ cookie: (yield* login(admin.handle, "synthetic-admin-password")).cookie })
          const other = yield* api.CreateUser({
            handle: "other-admin",
            displayName: "Other admin",
            role: "admin",
            password: "synthetic-other-password"
          })
          const otherApi = yield* client({ cookie: (yield* login(other.handle, "synthetic-other-password")).cookie })
          const enable = (
            as: typeof api,
            scope: "instance" | "user",
            id: string,
            files: Record<string, string> = plugin(id)
          ) =>
            Effect.flatMap(as.CreatePlugin({ scope, id, files }), (commit) =>
              as.EnablePlugin({ scope, id, commit, consent: true })
            )
          const mine = { scope: "user" as const, id: "tuned" }
          const values = (as: typeof api, target: { scope: "instance" | "user"; id: string }) =>
            Effect.map(as.GetPluginSettings(target), (list) =>
              Object.fromEntries(list.map((s) => [s.key, [s.value, s.revision]]))
            )

          // Before it's on there's nothing to read or write.
          expect(yield* api.GetPluginSettings(mine)).toEqual([])
          expect((yield* enable(api, "user", "tuned")).ok).toBe(true)
          const listed = yield* api.GetPluginSettings(mine)
          expect(listed.map((s) => [s.key, s.scope, s.value, s.revision, s.writable, s.label, s.default])).toEqual([
            ["greeting", "user", "Hi", 0, true, "Greeting", "Hi"],
            ["loud", "user", false, 0, true, "Loud", false],
            ["level", "user", 1, 0, true, "Level", 1],
            ["mood", "user", "calm", 0, true, "Mood", "calm"]
          ])

          expect(yield* api.SetPluginSetting({ ...mine, key: "greeting", value: "Hello", expectedRevision: 0 })).toBe(1)
          // The same snapshot written twice: the second loses.
          expect(
            yield* tag(api.SetPluginSetting({ ...mine, key: "greeting", value: "Other", expectedRevision: 0 }))
          ).toBe("StaleWrite")
          for (const [key, value] of [
            ["greeting", "Far too long"],
            ["greeting", 3],
            ["loud", "yes"],
            ["level", 6],
            ["level", 2.5],
            ["mood", "loud"]
          ] as const)
            expect(
              yield* tag(api.SetPluginSetting({ ...mine, key, value, expectedRevision: key === "greeting" ? 1 : 0 })),
              `${key}=${value}`
            ).toBe("PluginRejected")
          expect(yield* api.SetPluginSetting({ ...mine, key: "level", value: 4, expectedRevision: 0 })).toBe(1)
          // Never a core key, a stored key spelled out, or a key the manifest doesn't declare.
          for (const key of [
            "display",
            "shell.pinsCollapsed",
            "tuned/greeting",
            "plugin:user:tuned/greeting",
            "missing"
          ])
            expect(yield* tag(api.SetPluginSetting({ ...mine, key, value: true, expectedRevision: 0 })), key).toBe(
              "PluginRejected"
            )

          // Another private plugin with the same declarations has its own values.
          expect((yield* enable(api, "user", "neighbour")).ok).toBe(true)
          expect((yield* values(api, { scope: "user", id: "neighbour" })).greeting).toEqual(["Hi", 0])
          // An instance plugin of the same name, too.
          expect((yield* enable(api, "instance", "tuned")).ok).toBe(true)
          const instance = { scope: "instance" as const, id: "tuned" }
          expect((yield* values(api, instance)).greeting).toEqual(["Hi", 0])
          expect(
            yield* api.SetPluginSetting({ ...instance, key: "greeting", value: "Shared", expectedRevision: 0 })
          ).toBe(1)
          expect((yield* values(api, mine)).greeting).toEqual(["Hello", 1])

          // Another account never reaches this account's private plugin.
          expect(yield* otherApi.GetPluginSettings(mine)).toEqual([])
          expect(
            yield* tag(otherApi.SetPluginSetting({ ...mine, key: "greeting", value: "Theirs", expectedRevision: 1 }))
          ).toBe("PluginRejected")
          // Its own private plugin of the same name has its own values; the instance one is per account too.
          expect((yield* enable(otherApi, "user", "tuned")).ok).toBe(true)
          expect((yield* values(otherApi, mine)).greeting).toEqual(["Hi", 0])
          expect(
            yield* otherApi.SetPluginSetting({ ...mine, key: "greeting", value: "Theirs", expectedRevision: 0 })
          ).toBe(1)
          expect((yield* values(otherApi, instance)).greeting).toEqual(["Hi", 0])
          expect(
            yield* otherApi.SetPluginSetting({ ...instance, key: "greeting", value: "Theirs", expectedRevision: 0 })
          ).toBe(1)
          expect((yield* values(api, mine)).greeting).toEqual(["Hello", 1])
          expect((yield* values(api, instance)).greeting).toEqual(["Shared", 1])

          // The data list shows the saved values' sizes.
          const data = (yield* api.GetPlugin(mine)).data
          expect(data?.filter((row) => row.setting).map((row) => [row.key, row.bytes])).toEqual([
            ["greeting", JSON.stringify("Hello").length],
            ["level", 1]
          ])
          // Every account's values of an instance plugin, summed.
          expect((yield* api.GetPlugin(instance)).data?.find((row) => row.setting)).toEqual({
            key: "greeting",
            bytes: JSON.stringify("Shared").length + JSON.stringify("Theirs").length,
            setting: true
          })

          // Off: nothing to read or write, values kept.
          yield* api.DisablePlugin(mine)
          expect(yield* api.GetPluginSettings(mine)).toEqual([])
          expect(
            yield* tag(api.SetPluginSetting({ ...mine, key: "greeting", value: "Off", expectedRevision: 1 }))
          ).toBe("PluginRejected")
          const commit = (yield* api.GetPlugin(mine)).pin!.commit
          expect((yield* api.EnablePlugin({ ...mine, commit, consent: true })).ok).toBe(true)
          expect((yield* values(api, mine)).greeting).toEqual(["Hello", 1])

          // Deleting its data removes this account's values only.
          yield* api.DeletePluginData(mine)
          expect(yield* values(api, mine)).toEqual({
            greeting: ["Hi", 0],
            loud: [false, 0],
            level: [1, 0],
            mood: ["calm", 0]
          })
          expect((yield* api.GetPlugin(mine)).data?.some((row) => row.setting)).toBe(false)
          expect((yield* values(otherApi, mine)).greeting).toEqual(["Theirs", 1])
          expect((yield* values(api, instance)).greeting).toEqual(["Shared", 1])
          // An instance plugin's data deletion removes every account's values, never private ones.
          yield* api.DeletePluginData(instance)
          expect((yield* values(api, instance)).greeting).toEqual(["Hi", 0])
          expect((yield* values(otherApi, instance)).greeting).toEqual(["Hi", 0])
          expect((yield* values(otherApi, mine)).greeting).toEqual(["Theirs", 1])
        })
      ).pipe(Effect.provide(serverLayer(config)))
    )
  }
)

it(
  "reads a stored value a later version refuses as the default and saves over it with the stored revision",
  { timeout: 240_000, tags: ["slow"] },
  async () => {
    const config = testConfig()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const local = yield* client(),
            admin = yield* local.Whoami()
          yield* local.SetPassword({ userId: admin.id, currentPassword: null, newPassword: "synthetic-admin-password" })
          const api = yield* client({ cookie: (yield* login(admin.handle, "synthetic-admin-password")).cookie })
          const target = { scope: "user" as const, id: "narrowed" }
          const values = Effect.map(api.GetPluginSettings(target), (list) =>
            Object.fromEntries(list.map((s) => [s.key, [s.value, s.revision]]))
          )
          const first = yield* api.CreatePlugin({ ...target, files: plugin(target.id) })
          expect((yield* api.EnablePlugin({ ...target, commit: first, consent: true })).ok).toBe(true)
          expect(yield* api.SetPluginSetting({ ...target, key: "level", value: 4, expectedRevision: 0 })).toBe(1)
          expect(yield* api.SetPluginSetting({ ...target, key: "mood", value: "bold", expectedRevision: 0 })).toBe(1)

          // The next version narrows the maximum and drops the stored option.
          const second = yield* api.CommitPlugin({
            ...target,
            files: plugin(target.id, {
              settings: [
                { key: "level", label: "Level", type: "number", min: 0, max: 3, integer: true, default: 1 },
                { key: "mood", label: "Mood", type: "choice", options: ["calm", "quiet"], default: "calm" }
              ]
            }),
            message: "Narrower settings"
          })
          expect((yield* api.EnablePlugin({ ...target, commit: second, consent: true })).ok).toBe(true)
          expect(yield* values).toEqual({ level: [1, 1], mood: ["calm", 1] })

          // The stored revision still guards the save over the refused value.
          expect(yield* tag(api.SetPluginSetting({ ...target, key: "level", value: 2, expectedRevision: 0 }))).toBe(
            "StaleWrite"
          )
          expect(yield* api.SetPluginSetting({ ...target, key: "level", value: 2, expectedRevision: 1 })).toBe(2)
          expect(yield* api.SetPluginSetting({ ...target, key: "mood", value: "quiet", expectedRevision: 1 })).toBe(2)
          expect(yield* values).toEqual({ level: [2, 2], mood: ["quiet", 2] })
        })
      ).pipe(Effect.provide(serverLayer(config)))
    )
  }
)
