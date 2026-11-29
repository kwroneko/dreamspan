import { afterEach, expect, it, vi } from "vitest"
import { createElement, type ReactElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ClientPlugin } from "@dreamspan/shared/pluginClient.ts"
import type { PluginSettingsV1, SettingsSectionContext } from "../../plugin-api/src/client.ts"

const settings: PluginSettingsV1 = vi.hoisted(() => ({
  ready: true,
  pending: false,
  list: [{ key: "sections/greeting", scope: "user", value: "Hello", revision: 2, writable: true }],
  get: () => undefined,
  set: async () => ({ ok: true, revision: 3 })
}))
// The host's live state each card handed its settings, and the detail route's parameter.
const seen = vi.hoisted(() => ({ live: [] as Array<() => boolean>, pluginId: "" }))
vi.mock("../src/features/plugins/sections.tsx", async (original) => ({
  ...(await original<typeof import("../src/features/plugins/sections.tsx")>()),
  usePluginSettings: (_target: unknown, live: () => boolean) => {
    seen.live.push(live)
    return settings
  }
}))
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useParams: () => ({ pluginId: seen.pluginId })
}))
import { clientPluginHost, loadClientPlugin } from "../src/plugins.tsx"
import { settingsContext, settingsSections, settingWrite } from "../src/features/plugins/sections.tsx"
import { register as registerPlugins } from "../src/features/plugins/index.tsx"
import { routes } from "../src/routes.tsx"

const fixture = (id: string, scope: "instance" | "user" = "user", surfaces = ["settingsSections"]): ClientPlugin => ({
  scope,
  id,
  commit: "b".repeat(40),
  manifest: {
    id,
    name: id,
    api: 1,
    client: "client.tsx",
    server: null,
    worker: null,
    network: false,
    surfaces: surfaces.map((s) => `client:${s}`),
    overrides: [],
    replaces: [],
    base: null
  }
})
const dom = () => vi.stubGlobal("document", { activeElement: null, body: {}, querySelector: () => null })
afterEach(() => vi.unstubAllGlobals())

it("registers one section per plugin under its own page, hands it only the settings context, and revokes it", () => {
  dom()
  const scope = clientPluginHost(fixture("sections"))
  const handle = scope.host.registries.settingsSections!
  let props: SettingsSectionContext | undefined
  handle.register({
    id: "sections",
    component: (context) => {
      props = context
      return createElement("p", null, "Synthetic settings")
    }
  })
  const entry = settingsSections.get("user~sections")!
  expect(entry).toBeDefined()
  const html = renderToStaticMarkup(createElement(entry.component))
  expect(html).toContain("Settings")
  expect(html).toContain("Synthetic settings")
  expect(html).not.toContain("Open page")
  expect(Object.keys(props!)).toEqual(["settings"])
  expect(props!.settings).toBe(settings)
  expect(handle.list()).toEqual([{ id: "sections" }])
  expect(() => handle.register({ id: "sections", component: () => null })).toThrow("owned")
  scope.close()
  expect(settingsSections.get("user~sections")).toBeUndefined()
  expect(() => handle.register({ id: "sections", component: () => null })).toThrow("off")
})

it("refuses another plugin's section, undeclared handles, replacements and pages outside /extensions/", () => {
  dom()
  const scope = clientPluginHost(fixture("owner-only"))
  const handle = scope.host.registries.settingsSections!
  expect(() => handle.register({ id: "someone-else", component: () => null })).toThrow("only its own")
  expect(() => handle.register({ id: "owner-only", page: "/settings/plugins", component: () => null })).toThrow(
    "Unsupported route path"
  )
  expect(() => handle.disable("someone-else")).toThrow()
  expect(settingsSections.get("user~someone-else")).toBeUndefined()
  expect(
    clientPluginHost(fixture("no-surface", "user", ["appBanners"])).host.registries.settingsSections
  ).toBeUndefined()
  scope.close()
})

it("keeps instance and private plugins of one name apart", () => {
  dom()
  const instance = clientPluginHost(fixture("twin", "instance"))
  const own = clientPluginHost(fixture("twin", "user"))
  instance.host.registries.settingsSections!.register({ id: "twin", component: () => null })
  own.host.registries.settingsSections!.register({ id: "twin", component: () => null })
  expect(settingsSections.get("instance~twin")).toBeDefined()
  expect(settingsSections.get("user~twin")).toBeDefined()
  instance.close()
  expect(settingsSections.get("instance~twin")).toBeUndefined()
  expect(settingsSections.get("user~twin")).toBeDefined()
  own.close()
})

it("links only a page the plugin itself registered", () => {
  dom()
  const other = clientPluginHost(fixture("page-owner", "user", ["routes"]))
  other.host.registries.routes!.register({ id: "page-owner.page", path: "/extensions/borrowed", component: () => null })
  const scope = clientPluginHost(fixture("page-borrower"))
  scope.host.registries.settingsSections!.register({
    id: "page-borrower",
    page: "/extensions/borrowed",
    component: () => null
  })
  expect(renderToStaticMarkup(createElement(settingsSections.get("user~page-borrower")!.component))).not.toContain(
    "Open page"
  )
  scope.close()
  other.close()
})

it("drops a section whose plugin fails to start, without touching another plugin's", async () => {
  dom()
  const healthy = clientPluginHost(fixture("healthy"))
  healthy.host.registries.settingsSections!.register({ id: "healthy", component: () => null })
  await loadClientPlugin(fixture("crashing"), async () => ({
    activate: (host) => {
      host.registries.settingsSections!.register({ id: "crashing", component: () => null })
      throw new Error("synthetic")
    }
  }))
  expect(settingsSections.get("user~crashing")).toBeUndefined()
  expect(settingsSections.get("user~healthy")).toBeDefined()
  healthy.close()
})

it("reports revision conflicts and refused values without the server's wording", () => {
  const error = (tag: string, message: string) => ({
    ok: false as const,
    error: { tag, message, problems: [], reason: null }
  })
  expect(settingWrite({ ok: true, value: 4 })).toEqual({ ok: true, revision: 4 })
  expect(settingWrite(error("StaleWrite", "Changed elsewhere."))).toEqual({ ok: false, reason: "changed" })
  expect(settingWrite(error("PluginRejected", "This value isn't accepted."))).toEqual({ ok: false, reason: "invalid" })
  expect(settingWrite(error("PluginRejected", "This setting isn't available."))).toEqual({
    ok: false,
    reason: "unavailable"
  })
  expect(settingWrite(error("ServerError", "Plugin operation failed."))).toEqual({ ok: false, reason: "unavailable" })
})

it("stops a revoked plugin's settings context from writing", async () => {
  dom()
  const scope = clientPluginHost(fixture("revoked"))
  let kept: PluginSettingsV1 | undefined
  scope.host.registries.settingsSections!.register({
    id: "revoked",
    component: (context) => {
      kept = context.settings
      return null
    }
  })
  seen.live.length = 0
  renderToStaticMarkup(createElement(settingsSections.get("user~revoked")!.component))
  expect(kept).toBe(settings)
  const [live] = seen.live
  expect(live!()).toBe(true)
  scope.close()
  expect(live!()).toBe(false)

  // The context itself: once the host isn't live, a save never reaches the server.
  let on = true
  const save = vi.fn(async () => ({ ok: true as const, value: 3 }))
  const context = settingsContext(
    { ready: true, pending: false, list: [{ key: "revoked/a", scope: "user", value: 1, revision: 2, writable: true }] },
    () => on,
    save
  )
  expect(await context.set("revoked/a", 5)).toEqual({ ok: true, revision: 3 })
  expect(save).toHaveBeenCalledWith({ key: "revoked/a", value: 5, expectedRevision: 2 })
  on = false
  expect(await context.set("revoked/a", 6)).toEqual({ ok: false, reason: "unavailable" })
  expect(save).toHaveBeenCalledTimes(1)
})

it("remounts the plugin page's loader when the route moves to another plugin", () => {
  registerPlugins()
  const Page = routes.get("settings.plugins.detail")!.component as () => ReactElement<{ id: string }>
  seen.pluginId = "instance~first"
  const first = Page()
  seen.pluginId = "instance~second"
  const second = Page()
  seen.pluginId = "user~first"
  const own = Page()
  // One loader component, keyed per plugin: React mounts a fresh one (and so decides again
  // whether to wait for the settings card) instead of reusing the previous plugin's.
  expect(second.type).toBe(first.type)
  expect([first.key, second.key, own.key]).toEqual(["instance~first", "instance~second", "user~first"])
  expect(first.props.id).toBe("first")
})
