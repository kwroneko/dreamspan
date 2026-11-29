// A plugin's own pages in the Settings sidebar (client:settingsPages): registration, groups,
// collisions and revocation, with synthetic plugins.
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ClientPlugin } from "@dreamspan/shared/pluginClient.ts"
import type { PluginSettingsV1, SettingsSectionContext } from "../../plugin-api/src/client.ts"

const settings: PluginSettingsV1 = vi.hoisted(() => ({
  ready: true,
  pending: false,
  list: [],
  get: () => undefined,
  set: async () => ({ ok: true, revision: 1 })
}))
vi.mock("../src/features/plugins/sections.tsx", async (original) => {
  const { Atom, AsyncResult } = await import("effect/reactivity")
  const read = Atom.make(AsyncResult.success([]))
  return {
    ...(await original<typeof import("../src/features/plugins/sections.tsx")>()),
    usePluginSettings: () => settings,
    sectionSettingsAtom: () => read
  }
})
vi.mock("../src/features/shell.tsx", async (original) => ({
  ...(await original<typeof import("../src/features/shell.tsx")>()),
  useTitle: () => undefined
}))
import { clientPluginHost, loadClientPlugin } from "../src/plugins.tsx"
import { settingsGroups, settingsNav, settingsPages } from "../src/features/settings/groups.ts"
import { fullPath, routes } from "../src/routes.tsx"
import { register as registerSettings } from "../src/features/settings/index.tsx"

const fixture = (id: string, scope: "instance" | "user" = "user", surfaces = ["settingsPages"]): ClientPlugin => ({
  scope,
  id,
  commit: "c".repeat(40),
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
const page = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  label: "Weather",
  description: "Where the forecast comes from.",
  component: () => null,
  ...extra
})
const dom = () => vi.stubGlobal("document", { activeElement: null, body: {}, querySelector: () => null })
const nav = (admin = false) =>
  settingsNav(admin).map(({ group, pages }) => [group.id, pages.map((entry) => fullPath(entry))] as const)
const route = () => routes.get("settings.page")!
afterEach(() => vi.unstubAllGlobals())
beforeAll(() => {
  routes.register({ id: "app", parent: "root", component: () => null })
  registerSettings()
  settingsGroups.register({ id: "plugins", label: "Plugins", order: 25, pages: ["settings.plugins"] })
  routes.register({
    id: "settings.plugins",
    parent: "settings",
    path: "plugins",
    component: () => null,
    nav: { label: "Plugins", order: 50 }
  })
})

it("adds a page at /settings/<plugin id>~<page id> under Plugins, with only the settings context, and revokes it", () => {
  dom()
  const scope = clientPluginHost(fixture("weather"))
  const handle = scope.host.registries.settingsPages!
  let props: SettingsSectionContext | undefined
  handle.register(
    page("forecast", {
      component: (context: SettingsSectionContext) => {
        props = context
        return createElement("p", null, "Synthetic forecast")
      }
    })
  )
  expect(nav()).toContainEqual(["plugins", ["/settings/plugins", "/settings/weather~forecast"]])
  expect(route().found!({ settingsPage: "weather~forecast" })).toBe(true)
  expect(route().found!({ settingsPage: "weather~other" })).toBe(false)
  const html = renderToStaticMarkup(createElement(settingsPages.get("weather~forecast")!.component))
  expect(html).toContain('data-plugin-settings-page="weather~forecast"')
  expect(html).toContain("Synthetic forecast")
  expect(Object.keys(props!)).toEqual(["settings"])
  expect(props!.settings).toBe(settings)
  expect(handle.list()).toEqual([{ id: "forecast" }])
  scope.close()
  expect(settingsPages.get("weather~forecast")).toBeUndefined()
  expect(route().found!({ settingsPage: "weather~forecast" })).toBe(false)
  expect(nav().flatMap(([, pages]) => pages)).not.toContain("/settings/weather~forecast")
  expect(() => handle.register(page("forecast"))).toThrow("off")
})

it("sits under the group it names, and under Plugins for an unknown group or one this user doesn't see", () => {
  dom()
  settingsGroups.register({ id: "models", label: "Models", order: 10 })
  settingsGroups.register({ id: "admin", label: "Admin", order: 40, adminOnly: true })
  const scope = clientPluginHost(fixture("grouped"))
  const handle = scope.host.registries.settingsPages!
  handle.register(page("named", { group: "models", order: 5 }))
  handle.register(page("unknown", { group: "nowhere" }))
  handle.register(page("admins", { group: "admin" }))
  expect(nav()).toContainEqual(["models", ["/settings/grouped~named"]])
  expect(nav()).toContainEqual([
    "plugins",
    ["/settings/plugins", "/settings/grouped~unknown", "/settings/grouped~admins"]
  ])
  expect(nav(true)).toContainEqual(["admin", ["/settings/grouped~admins"]])
  scope.close()
})

it("refuses duplicates, another plugin's pages, hiding pages, bad entries and undeclared handles", () => {
  dom()
  const first = clientPluginHost(fixture("twin", "instance"))
  const second = clientPluginHost(fixture("twin", "user"))
  first.host.registries.settingsPages!.register(page("main"))
  expect(() => first.host.registries.settingsPages!.register(page("main"))).toThrow("owned")
  // A private plugin with an instance plugin's id can't take its page.
  expect(() => second.host.registries.settingsPages!.register(page("main"))).toThrow("owned")
  expect(second.host.registries.settingsPages!.list()).toEqual([])
  expect(() => second.host.registries.settingsPages!.disable("twin~main")).toThrow()
  expect(settingsPages.get("twin~main")).toBeDefined()
  const handle = second.host.registries.settingsPages!
  for (const id of ["Main", "a~b", "a/b", ""]) expect(() => handle.register(page(id))).toThrow("Invalid entry id")
  expect(() => handle.register(page("ok", { label: " " }))).toThrow("label")
  expect(() => handle.register(page("ok", { description: "" }))).toThrow("description")
  expect(() => handle.register(page("ok", { order: Number.NaN }))).toThrow("order")
  expect(clientPluginHost(fixture("no-surface", "user", ["routes"])).host.registries.settingsPages).toBeUndefined()
  first.close()
  second.close()
})

it("keeps core settings pages and the Plugins pages out of reach", () => {
  dom()
  // A core page whose path a plugin page would match.
  routes.register({ id: "settings.core-clash", parent: "settings", path: "clash~page", component: () => null })
  const scope = clientPluginHost(fixture("clash"))
  expect(() => scope.host.registries.settingsPages!.register(page("page"))).toThrow("owned")
  // No page id can produce a core path: every added page's segment has the plugin's id and "~".
  scope.host.registries.settingsPages!.register(page("plugins"))
  expect(fullPath(routes.get("settings.plugins")!)).toBe("/settings/plugins")
  expect(settingsPages.get("plugins")).toBeUndefined()
  expect(settingsPages.get("clash~plugins")).toBeDefined()
  scope.close()
})

it("drops the pages of a plugin that fails to start, without touching another plugin's", async () => {
  dom()
  const healthy = clientPluginHost(fixture("healthy"))
  healthy.host.registries.settingsPages!.register(page("main"))
  await loadClientPlugin(fixture("crashing"), async () => ({
    activate: (host) => {
      host.registries.settingsPages!.register(page("main"))
      throw new Error("synthetic")
    }
  }))
  expect(settingsPages.get("crashing~main")).toBeUndefined()
  expect(settingsPages.get("healthy~main")).toBeDefined()
  healthy.close()
})
