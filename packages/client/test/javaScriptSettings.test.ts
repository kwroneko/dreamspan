import { describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { newWorkflowDoc, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { JavaScriptControls } from "../src/features/chat/JavaScriptSetting.tsx"
import { StageJavaScriptField } from "../src/features/editor/StageJavaScript.tsx"
import { WorkflowEditor } from "../src/features/editor/WorkflowEditor.tsx"
import { inheritedModes, stageJavaScript } from "../src/features/pickers/javaScript.ts"
import { TooltipProvider } from "../src/ui/Tooltip.tsx"

vi.hoisted(() => {
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1" })
})

const render = (element: React.ReactElement) => renderToStaticMarkup(createElement(TooltipProvider, null, element))
const reply = newWorkflowDoc().stages.find((s) => s.kind === "reply")!
const shown = { mode: undefined, reply: true, hasTools: true, chat: null, account: null } as const

describe("JavaScript tool-call settings", () => {
  it("names what Inherit means now, and where it comes from", () => {
    expect(stageJavaScript(shown)).toMatchObject({ inherited: "mixed", note: "Uses the standard default." })
    expect(stageJavaScript({ ...shown, account: "only" })).toMatchObject({
      inherited: "only",
      note: "Uses your account default."
    })
    expect(stageJavaScript({ ...shown, account: "only", chat: {} })).toMatchObject({
      inherited: "off",
      note: "Uses Off: this chat doesn’t follow your account default."
    })
    expect(inheritedModes("mixed", "").map((item) => item.label)).toEqual([
      "Inherit (Direct + JavaScript)",
      "Off",
      "Direct + JavaScript",
      "JavaScript only"
    ])
  })

  it("warns only when the stage's own choice makes a plain reply a tool run", () => {
    const plain = { ...shown, hasTools: false }
    expect(stageJavaScript(plain)).toMatchObject({ inherited: "off", warn: false })
    expect(stageJavaScript({ ...plain, mode: "off" }).warn).toBe(false)
    const on = stageJavaScript({ ...plain, mode: "only" })
    expect(on.warn).toBe(true)
    expect(on.note).toContain("prefill isn’t sent")
    expect(stageJavaScript({ ...shown, mode: "only" }).warn).toBe(false)
  })

  it("shows an imported mode as a suggestion, read-only or to accept", () => {
    const field = (stage: WorkflowStage, disabled: boolean) =>
      render(
        createElement(StageJavaScriptField, {
          stage,
          hasTools: true,
          disabled,
          account: null,
          chat: null,
          change: () => {}
        })
      )
    const suggested = { ...reply, importedJavaScript: "only" } as const
    expect(field(reply, false)).not.toContain("asked for")
    expect(field(suggested, false)).toContain("asked for JavaScript only")
    expect(field(suggested, false)).toContain("Use it")
    expect(field(suggested, true)).not.toContain("Use it")
  })

  it("offers a mode of its own only in a workshop, with its source", () => {
    const controls = (workshop: boolean, cast: Parameters<typeof JavaScriptControls>[0]["cast"]) =>
      render(
        createElement(JavaScriptControls, {
          workshop,
          cast,
          account: "only",
          pending: false,
          error: null,
          change: () => {}
        })
      )
    expect(controls(true, {})).toContain("Reset")
    expect(controls(false, {})).not.toContain("Reset")
    expect(controls(false, {})).toContain("Tool calls: Off.")
    expect(controls(false, { javaScriptFollowsAccount: true })).toContain(
      "Tool calls: JavaScript only (your account default)."
    )
  })

  it("stays out of the workflow editor until the server turns it on", () => {
    const html = render(
      createElement(WorkflowEditor, {
        layout: "column",
        readOnly: true,
        refId: "builtin:example",
        doc: newWorkflowDoc()
      })
    )
    expect(html).not.toContain("JavaScript")
  })
})
