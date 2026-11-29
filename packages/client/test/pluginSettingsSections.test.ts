import { afterEach, expect, it, vi } from "vitest"
import { createElement } from "react"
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
vi.mock("../src/features/plugins/sections.tsx", async (original) => ({
  ...(await original<typeof import("../src/features/plugins/sections.tsx")>()),
  usePluginSettings: () => settings
}))
import { clientPluginHost, loadClientPlugin } from "../src/plugins.tsx"
import { settingsSections, settingWrite } from "../src/features/plugins/sections.tsx"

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
