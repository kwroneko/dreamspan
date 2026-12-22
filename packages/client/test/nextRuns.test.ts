import type { NextRunOffer, RequestTools } from "@dreamspan/shared/inspectorApi.ts"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import {
  NextRunProblems,
  NextRunRows,
  NextRunTools,
  NextStages,
  replyRun
} from "../src/features/chat/agent/NextRuns.tsx"
import { TooltipProvider } from "../src/ui/Tooltip.tsx"

vi.hoisted(() => {
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1" })
})
const settings = vi.hoisted(() => ({ enabled: true }))
vi.mock("../src/features/pickers/javaScript.ts", () => ({ useJavaScriptSettings: () => settings }))

const render = (element: React.ReactElement) =>
  renderToStaticMarkup(createElement(TooltipProvider, null, element))
    .replaceAll(/<[^>]*>/g, "\n")
    .replaceAll("&#x27;", "'")
    .replaceAll(/\n+/g, "\n")

const toolDeclarations: RequestTools = {
  latest: "next",
  definitions: Object.fromEntries(
    [
      ["run_js", 1200],
      ["send_message", 34]
    ].map(([name, tokens]) => [name, { name, label: name, description: "", parameters: {}, tokens }])
  ) as RequestTools["definitions"],
  attempts: { next: ["run_js", "send_message"] }
}
const reply: NextRunOffer = {
  stage: { id: "reply", name: "Writer", when: "reply" },
  javaScript: {
    mode: "only",
    source: "account",
    callable: { tools: [{ name: "roll_dice" }], functions: [] },
    controls: ["send_message"]
  },
  toolDeclarations
}
const off = { mode: "off", source: "release", callable: null, controls: null } as const

describe("the next reply's runs", () => {
  it("say the mode and the size of the first request's definitions and of a stage's instructions", () => {
    const rows = render(createElement(NextRunRows, { run: reply }))
    expect(rows).toContain("JavaScript only.")
    expect(rows).toContain("Your account default.")
    expect(rows).toContain("2 definitions, about 1,234 tokens in the first request")
    const tools = render(createElement(NextRunTools, { run: reply }))
    expect(tools).toContain("First request: 2 definitions, about 1,234 tokens")
    expect(tools).not.toContain("Instructions")
    const scribe = { ...reply, stage: { id: "scribe", name: "Scribe", when: "after" }, guidanceTokens: 210 } as const
    expect(render(createElement(NextRunTools, { run: scribe }))).toContain("About 210 tokens")
    expect(tools).not.toContain("Sent to the model")
    expect(render(createElement(NextRunRows, { run: { ...reply, loadsTools: true } }))).toContain("add to this")
  })

  it("say why an inherited mode can't be used, and what choosing it does to a plain reply", () => {
    const run = { javaScript: { ...off, withheld: "mixed" }, withheldReason: "Scripts are off here" } as const
    expect(render(createElement(NextRunRows, { run }))).toContain(
      "Direct + JavaScript is inherited but can't be used: Scripts are off here."
    )
    expect(render(createElement(NextRunRows, { run: { ...reply, addsToolRun: true } }))).toContain("prefill isn’t sent")
    const plain: NextRunOffer = { javaScript: { ...off, source: "no_tools" } }
    expect(render(createElement(NextRunRows, { run: plain }))).not.toContain("definition")
    expect(render(createElement(NextRunTools, { run: plain })).trim()).toBe("")
  })

  it("say what stops the turn apart from what stops a background stage", () => {
    const stopped: NextRunOffer = { stage: { id: "a", name: "Scout", when: "before" }, refused: "No scripts." }
    const alone: NextRunOffer = { stage: { id: "b", name: "Ledger", when: "background" }, refused: "No scripts." }
    const both = render(createElement(NextRunProblems, { runs: [stopped, reply, alone] }))
    expect(both).toContain("This reply can’t be sent as it’s set up")
    expect(both).toContain("A background stage can’t run as it’s set up")
    expect(render(createElement(NextRunProblems, { runs: [reply, alone] }))).not.toContain("can’t be sent")
    expect(render(createElement(NextRunProblems, { runs: [reply] })).trim()).toBe("")
  })

  it("list the other stages, never the reply again", () => {
    const scout: NextRunOffer = { ...reply, stage: { id: "scout", name: "Scout", when: "before" } }
    expect(replyRun([scout, reply])).toBe(reply)
    const stages = render(createElement(NextStages, { runs: [scout, reply] }))
    expect(stages).toContain("Scout")
    expect(stages).toContain("Runs before the reply")
    expect(stages).not.toContain("Writer")
    expect(render(createElement(NextStages, { runs: [reply] })).trim()).toBe("")
    expect(render(createElement(NextStages, { runs: undefined })).trim()).toBe("")
  })
})
