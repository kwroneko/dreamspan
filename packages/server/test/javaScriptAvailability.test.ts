// Whether agents can use JavaScript on a server (agent/javascript/availability.ts): the operator's
// switch before and after the release, and a runtime that's missing, fails or comes back.
import { assert, beforeEach, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Logger } from "effect"
import { vi } from "vitest"
import { checkJavaScriptAtStartup, javaScriptAvailability } from "../src/agent/javascript/availability.ts"
import type { JavaScriptReadiness } from "../src/agent/javascript/runtime.ts"
import { AppConfig, javaScriptSwitch } from "../src/config.ts"
import { testConfig } from "./support/config.ts"

const readiness = vi.hoisted(() => ({
  checks: [] as Array<unknown>,
  stopped: [] as Array<unknown>,
  answer: undefined as unknown
}))
vi.mock("../src/agent/javascript/runtime.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/javascript/runtime.ts")>()),
  javaScriptReadiness: async (config: unknown) => {
    readiness.checks.push(config)
    return readiness.answer
  },
  stopJavaScriptReadiness: (config: unknown) => void readiness.stopped.push(config)
}))
const answers = (ready: JavaScriptReadiness) => void (readiness.answer = ready)
const missing = "JavaScript isn't available on this server: its process couldn't start"

beforeEach(() => {
  readiness.checks = []
  readiness.stopped = []
  answers({ available: true, protection: "node-permissions" })
})

describe("the operator's switch", () => {
  it("shows the settings before the release only when asked to", () => {
    assert.deepStrictEqual(javaScriptSwitch(undefined, false), { offered: false, disabled: false })
    assert.deepStrictEqual(javaScriptSwitch("off", false), { offered: false, disabled: true })
    assert.deepStrictEqual(javaScriptSwitch("on", false), { offered: true, disabled: false })
  })

  it("can still turn JavaScript off after the release, and the settings stay", () => {
    assert.deepStrictEqual(javaScriptSwitch(undefined, true), { offered: true, disabled: false })
    assert.deepStrictEqual(javaScriptSwitch("on", true), { offered: true, disabled: false })
    // A value it doesn't know never leaves it on.
    for (const value of ["off", "false", "disabled"])
      assert.deepStrictEqual(javaScriptSwitch(value, true), { offered: true, disabled: true })
  })

  it.effect("is read from the environment", () =>
    Effect.gen(function* () {
      const read = (env: Record<string, string>) =>
        AppConfig.pipe(
          Effect.map(({ javaScriptTools, javaScriptDisabled }) => ({ javaScriptTools, javaScriptDisabled })),
          Effect.provide(AppConfig.layer),
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
        )
      const unset = { javaScriptTools: true, javaScriptDisabled: false }
      assert.deepStrictEqual(yield* read({}), unset)
      assert.deepStrictEqual(yield* read({ JAVASCRIPT_TOOLS: "" }), unset)
      assert.deepStrictEqual(yield* read({ JAVASCRIPT_TOOLS: "on" }), {
        javaScriptTools: true,
        javaScriptDisabled: false
      })
      assert.deepStrictEqual(yield* read({ JAVASCRIPT_TOOLS: "off" }), {
        javaScriptTools: true,
        javaScriptDisabled: true
      })
    })
  )
})

describe("availability", () => {
  it.effect("asks the runtime only where the feature is on", () =>
    Effect.gen(function* () {
      const off = { available: false, reason: "JavaScript tool calls are turned off on this server" } as const
      for (const config of [
        testConfig({ javaScriptTools: false }),
        testConfig({ javaScriptTools: true, javaScriptDisabled: true })
      ]) {
        assert.deepStrictEqual(yield* javaScriptAvailability(config), off)
        yield* Effect.scoped(checkJavaScriptAtStartup(config))
      }
      assert.lengthOf(readiness.checks, 0)

      const on = testConfig({ javaScriptTools: true })
      assert.deepStrictEqual(yield* javaScriptAvailability(on), { available: true })
      assert.deepStrictEqual(readiness.checks, [on.javaScript])
    })
  )

  it.effect("follows a runtime that fails and comes back", () =>
    Effect.gen(function* () {
      const on = testConfig({ javaScriptTools: true })
      answers({ available: false, reason: missing })
      assert.deepStrictEqual(yield* javaScriptAvailability(on), { available: false, reason: missing })
      answers({ available: true, protection: "network-filter" })
      assert.deepStrictEqual(yield* javaScriptAvailability(on), { available: true })
    })
  )

  it.effect("ends the runtime's checks with the server", () =>
    Effect.gen(function* () {
      const on = testConfig({ javaScriptTools: true })
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* checkJavaScriptAtStartup(on)
          assert.lengthOf(readiness.stopped, 0)
        })
      )
      assert.deepStrictEqual(readiness.stopped, [on.javaScript])
    })
  )

  it.effect("logs at startup why scripts can't run, and says nothing while they can", () =>
    Effect.gen(function* () {
      const lines: Array<string> = []
      const logger = Logger.make(({ logLevel, message }) => void lines.push(`${logLevel} ${String(message)}`))
      const check = (config: Parameters<typeof checkJavaScriptAtStartup>[0]) =>
        Effect.scoped(checkJavaScriptAtStartup(config)).pipe(Effect.provide(Logger.layer([logger])))
      yield* check(testConfig({ javaScriptTools: true }))
      yield* check(testConfig())
      assert.lengthOf(lines, 0)
      answers({ available: false, reason: missing })
      yield* check(testConfig({ javaScriptTools: true }))
      yield* check(testConfig({ javaScriptTools: true, javaScriptDisabled: true }))
      assert.deepStrictEqual(lines, [
        `Warn Agents can't use JavaScript: ${missing}`,
        "Info JavaScript tool calls are turned off on this server"
      ])
    })
  )
})
