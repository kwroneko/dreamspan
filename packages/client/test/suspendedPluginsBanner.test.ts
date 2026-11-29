import { afterEach, expect, it, vi } from "vitest"
import { createElement, type ComponentType } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { AsyncResult } from "effect/reactivity"
import { Cause } from "effect"
import type { PluginDetails, PluginView } from "@dreamspan/shared/plugins.ts"

// The first atom read is the plugin list; any other is a plugin's details (Go back).
const reads = vi.hoisted(() => ({
  listAtom: undefined as unknown,
  list: undefined as unknown,
  detail: undefined as unknown
}))
vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) => {
    reads.listAtom ??= atom
    return atom === reads.listAtom ? reads.list : reads.detail
  }
}))
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ children }: { children: unknown }) => createElement("a", null, children as never),
  useNavigate: () => () => undefined
}))
vi.mock("../src/session.ts", async (original) => ({
  ...(await original<typeof import("../src/session.ts")>()),
  useSession: () => ({ user: { role: "admin" } })
}))
import { register } from "../src/features/plugins/index.tsx"
import { appBanners } from "../src/features/shell.tsx"

register()
const banner = appBanners.get("plugins.host.suspended")!.component as ComponentType
const render = () => renderToStaticMarkup(createElement(banner))
const commit = "a".repeat(40)
const suspended: typeof PluginView.Type = {
  scope: "user",
  id: "synthetic",
  commit,
  manifest: null,
  report: null,
  pin: {
    commit,
    enabledAt: 1,
    enabledBy: "u",
    previousCommit: "b".repeat(40),
    suspended: { reason: "Check failed", at: 2, appStamp: "x" }
  }
}
afterEach(() => {
  reads.list = undefined
  reads.detail = undefined
})

it("renders nothing while plugin status is loading", () => {
  reads.list = AsyncResult.initial(true)
  expect(render()).toBe("")
  reads.list = AsyncResult.initial(false)
  expect(render()).toBe("")
})

it("renders nothing when the status read fails or reports no suspended plugin", () => {
  reads.list = AsyncResult.failure(Cause.fail("offline"))
  expect(render()).toBe("")
  const { suspended: _, ...running } = suspended.pin!
  reads.list = AsyncResult.success([{ ...suspended, pin: running }])
  expect(render()).toBe("")
})

it("shows a suspended plugin, without a loading line while its Go back details are read", () => {
  reads.list = AsyncResult.success([suspended])
  reads.detail = AsyncResult.initial(true)
  const loading = render()
  expect(loading).toContain("synthetic is off")
  expect(loading).not.toContain("Go back")
  expect(loading).not.toMatch(/Loading|Reading/)
  const detail: typeof PluginDetails.Type = { ...suspended, revision: 1, versions: [], data: null }
  reads.detail = AsyncResult.success(detail)
  expect(render()).toContain("Go back")
})
