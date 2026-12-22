import { describe, expect, it, vi } from "vitest"
import type { RequestTool, RequestTools } from "@dreamspan/shared/inspectorApi.ts"
import type { JavaScriptOffer } from "@dreamspan/shared/javaScriptOffer.ts"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  attemptsOf,
  definitionRole,
  JavaScriptModeRow,
  JavaScriptOfferCard,
  javaScriptSourceText
} from "../src/features/chat/agent/JavaScriptOffer.tsx"
import { TooltipProvider } from "../src/ui/Tooltip.tsx"

vi.hoisted(() => {
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1" })
})
// The server's answer needs a page to stay current; these render without one, with the settings hidden.
const settings = vi.hoisted(() => ({ enabled: false }))
vi.mock("../src/features/pickers/javaScript.ts", () => ({ useJavaScriptSettings: () => settings }))
// Folded sections mount their contents only once opened: open them all to read what they hold.
const folded = vi.hoisted(() => ({ open: false }))
vi.mock("../src/ui/Surface.tsx", async (original) => {
  const actual = await original<typeof import("../src/ui/Surface.tsx")>()
  const { createElement: h } = await import("react")
  return {
    ...actual,
    Disclosure: (props: Parameters<typeof actual.Disclosure>[0]) =>
      h(actual.Disclosure, { ...props, ...(folded.open ? { defaultOpen: true } : {}) })
  }
})

const render = (element: React.ReactElement) =>
  renderToStaticMarkup(createElement(TooltipProvider, null, element))
    .replaceAll(/<[^>]*>/g, "\n")
    .replaceAll("&#x27;", "'")
    .replaceAll(/\n+/g, "\n")
const opened = (element: React.ReactElement) => {
  folded.open = true
  try {
    return render(element)
  } finally {
    folded.open = false
  }
}

const definition = (name: string, tokens: number, over: Partial<RequestTool> = {}): RequestTool => ({
  name,
  label: name,
  description: `Definition of ${name}`,
  parameters: {},
  tokens,
  ...over
})
const declarations: RequestTools = {
  latest: "b",
  definitions: {
    js: definition("run_js", 120),
    send: definition("send_message", 30),
    read: definition("read_card", 55, { loadedBy: "load_skill" })
  },
  attempts: { a: ["js", "send"], b: ["js", "send", "read"], c: [] }
}
const offer: JavaScriptOffer = {
  mode: "mixed",
  source: "account",
  callable: {
    tools: [{ name: "read_card" }, { name: "mcp_atlas_lookup", server: "Atlas" }],
    functions: ["scout_room"]
  },
  controls: ["send_message"],
  loading: { how: "native", names: ["read_card", "edit_card"] }
}
const card = (over: Partial<JavaScriptOffer> = {}, ids = ["a", "b"]) =>
  createElement(JavaScriptOfferCard, {
    offer: { ...offer, ...over },
    declarations,
    attempts: ids.map((id, i) => ({ id, label: `Attempt ${i + 1}` }))
  })

describe("the JavaScript offer of a request", () => {
  it("says the mode, who chose it and what was withheld", () => {
    const row = render(createElement(JavaScriptModeRow, { offer }))
    expect(row).toContain("Direct + JavaScript.")
    expect(row).toContain("Your account default.")
    expect(javaScriptSourceText({ ...offer, mode: "off", withheld: "only" })).toBe(
      "Your account default. JavaScript only was inherited but couldn't be used for this run."
    )
    expect(javaScriptSourceText({ ...offer, source: "stage", actor: "fork" })).toBe(
      "Set on the stage, from the run that started it."
    )
    const { source: _source, ...unread } = offer
    expect(render(createElement(JavaScriptModeRow, { offer: { ...unread, mode: null } }))).toContain(
      "Couldn't be read from this run."
    )
  })

  it("stays out of the way where scripts were off", () => {
    const off = { mode: "off", source: "chat", callable: null, controls: null } as const
    // The settings aren't on here, so an Off nobody chose has no row.
    expect(render(createElement(JavaScriptModeRow, { offer: off })).trim()).toBe("")
    settings.enabled = true
    expect(render(createElement(JavaScriptModeRow, { offer: off }))).toContain("Off.")
    settings.enabled = false
    expect(render(createElement(JavaScriptModeRow, { offer: { ...off, withheld: "mixed" } }))).toContain("Off.")
    expect(render(card(off)).trim()).toBe("")
    expect(render(card({ mode: null, callable: null, controls: null })).trim()).toBe("")
  })

  it("counts what scripts can call, and names it only once opened", () => {
    const closed = render(card())
    expect(closed).toContain("2 tools")
    expect(closed).toContain("1 saved function")
    for (const name of ["scout_room", "mcp_atlas_lookup", "read_card"]) expect(closed).not.toContain(name)
    const open = opened(card())
    for (const name of ["scout_room", "mcp_atlas_lookup", "Atlas", "edit_card"]) expect(open).toContain(name)
    expect(open).not.toContain("Definition of")
  })

  it("lists each attempt's definitions with their part and size", () => {
    const closed = render(card({}, ["a", "b", "c", "lost"]))
    expect(closed).toContain("Attempt 1: 2 definitions, about 150 tokens")
    expect(closed).toContain("Attempt 2: 3 definitions, about 205 tokens")
    expect(closed).toContain("Attempt 3: no definitions")
    expect(closed).toContain("Attempt 4: not recorded")
    const open = opened(card())
    for (const text of ["runs scripts", "control", "loaded by load_skill", "120 tokens"]) expect(open).toContain(text)
    expect(definitionRole({ name: "agent" }, { ...offer, refused: ["agent"] })).toBe("can't be called here")
    expect(definitionRole({ name: "roll_dice" }, offer)).toBe("direct")
    expect(render(card({}, []))).toContain("Nothing was sent")
  })

  it("counts requests only the capture names, before the run's own and once each", () => {
    const ids = (requests: ReadonlyArray<string>, captured: typeof declarations | undefined) =>
      attemptsOf(
        requests.map((id) => ({ id }) as never),
        captured
      ).map((attempt) => attempt.id)
    expect(ids(["a", "lost"], undefined)).toEqual(["a", "lost"])
    expect(ids(["b", "lost"], declarations)).toEqual(["a", "c", "b", "lost"])
    // A stage a rewrite kept has none of its own.
    const kept = render(
      createElement(JavaScriptOfferCard, { offer, declarations, attempts: attemptsOf([], declarations) })
    )
    expect(kept).toContain("Attempt 1: 2 definitions, about 150 tokens")
    expect(kept).toContain("Attempt 2: 3 definitions")
    expect(kept).not.toContain("Nothing was sent")
    expect(attemptsOf([], undefined)).toEqual([])
  })

  it("says what wasn't recorded, and what a fork can't call", () => {
    const early = render(card({ callable: null, controls: null }))
    expect(early.match(/Not recorded/g)).toHaveLength(2)
    const fork = opened(card({ actor: "fork", controls: [], refused: ["send_message"] }))
    expect(fork).toContain("Not callable")
    expect(fork).toContain("can't be called here")
  })
})
