import { describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { newWorkflowDoc, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { WorkflowToolSlot } from "@dreamspan/shared/docs/workflow.ts"
import {
  JavaScriptControls,
  JavaScriptDefaultField,
  JavaScriptUnavailable,
  stageOverrides,
  toolCallsSummary
} from "../src/features/chat/JavaScriptSetting.tsx"
import { StageJavaScriptField } from "../src/features/editor/StageJavaScript.tsx"
import { WorkflowEditor } from "../src/features/editor/WorkflowEditor.tsx"
import { addStage } from "../src/features/editor/workflowGraph.ts"
import { resolveWorkflowSlots, type ToolSlotBindingValue } from "@dreamspan/shared/workflowResolution.ts"
import { accountModes, inheritedModes, stageJavaScript, stageTools } from "../src/features/pickers/javaScript.ts"
import { TooltipProvider } from "../src/ui/Tooltip.tsx"

vi.hoisted(() => {
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1" })
})

const render = (element: React.ReactElement) => renderToStaticMarkup(createElement(TooltipProvider, null, element))
const reply = newWorkflowDoc().stages.find((s) => s.kind === "reply")!
const some = { hasTools: true, reason: "" }
const shown = { mode: undefined, reply: true, tools: some, chat: null, account: null, unavailable: undefined } as const
const why = "JavaScript isn't available on this server: synthetic"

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
    const plain = { ...shown, tools: { hasTools: false, reason: "This stage has no tools" } }
    expect(stageJavaScript(plain)).toMatchObject({ inherited: "off", warn: false })
    expect(stageJavaScript({ ...plain, mode: "off" }).warn).toBe(false)
    const on = stageJavaScript({ ...plain, mode: "only" })
    expect(on.warn).toBe(true)
    expect(on.note).toContain("prefill isn’t sent")
    expect(stageJavaScript({ ...shown, mode: "only" }).warn).toBe(false)
  })

  it("shows an imported mode as a suggestion, read-only or to accept", () => {
    const field = (stage: WorkflowStage, disabled: boolean, enabled = true) =>
      render(
        createElement(StageJavaScriptField, {
          enabled,
          stage,
          tools: some,
          disabled,
          account: null,
          chat: null,
          unavailable: undefined,
          change: () => {}
        })
      )
    const suggested = { ...reply, importedJavaScript: "only" } as const
    expect(field(reply, false)).not.toContain("asked for")
    expect(field(suggested, false)).toContain("asked for JavaScript only")
    expect(field(suggested, false)).toContain("Use it")
    expect(field(suggested, true)).not.toContain("Use it")
    expect(field({ ...suggested, javaScript: "only" }, false, false)).not.toContain("asked for")
  })

  it("counts a stage's tools from what its slots hold, not from the slots", () => {
    const slot: WorkflowToolSlot = { id: "gadgets", scope: "custom", label: "Gadgets" }
    const doc = { ...newWorkflowDoc() }
    doc.slots = { ...doc.slots, tools: [slot] }
    const key = "custom:flow:tool:gadgets"
    const slots = (account: ToolSlotBindingValue | null, chat: ToolSlotBindingValue | null = null) =>
      resolveWorkflowSlots({
        workflowKey: "flow",
        doc,
        accountBindings: { models: {}, presets: {}, tools: account ? { [key]: account } : {} },
        chatSlotBindings: { tools: chat ? { [key]: chat } : {} }
      }).tools
    const stage = { builtinTools: [], toolSlots: ["gadgets"] }
    const server = [{ kind: "mcp_server", connectionId: "server" }] as unknown as ToolSlotBindingValue
    const image = [{ kind: "image_model", connection: "c", model: "m" }] as unknown as ToolSlotBindingValue
    const builtin = (toolId: string): ToolSlotBindingValue => [{ kind: "builtin", toolId }]

    const empty = stageTools(stage, slots(null), true)
    expect(empty).toEqual({ hasTools: false, reason: "This stage has no tools to use: its tool slots are empty" })
    const only = stageJavaScript({ ...shown, tools: empty, mode: "only" })
    expect(only.warn).toBe(true)
    expect(only.note).toContain("its tool slots are empty")
    expect(only.note).toContain("can only compute")
    expect(stageJavaScript({ ...shown, tools: empty })).toMatchObject({ inherited: "off", warn: false })

    expect(stageTools(stage, slots(server), null).hasTools).toBe(true)
    // The story's own choice of tools, none included, beats the account's.
    expect(stageTools(stage, slots(server, []), true).hasTools).toBe(false)
    expect(stageTools(stage, slots(null, builtin("roll_dice")), true).hasTools).toBe(true)

    // Image generation needs an image model, wherever it's named.
    const draws = { builtinTools: ["generate_image"], toolSlots: ["gadgets"] }
    expect(stageTools(draws, slots(null), true)).toMatchObject({
      hasTools: false,
      reason: expect.stringContaining("needs an image model")
    })
    expect(stageTools(stage, slots(builtin("generate_image")), true).hasTools).toBe(false)
    expect(stageTools(draws, slots(image), true).hasTools).toBe(true)

    // The reference tools need the story's folder; without a story, the note says it depends.
    const reads = { builtinTools: ["ref_read_file"], toolSlots: [] }
    expect(stageTools(reads, slots(null), true).hasTools).toBe(true)
    expect(stageTools(reads, slots(null), false)).toMatchObject({ hasTools: false })
    const depends = stageTools(reads, slots(null), null)
    expect(depends.hasTools).toBeNull()
    expect(stageJavaScript({ ...shown, tools: depends })).toMatchObject({ inherited: "mixed", warn: false })
    expect(stageJavaScript({ ...shown, tools: depends }).note).toContain("may have no tools")
    const conditional = stageJavaScript({ ...shown, tools: depends, mode: "mixed" })
    expect(conditional.warn).toBe(true)
    expect(conditional.note).toContain("Without any, a plain reply becomes a tool run")
    expect(stageTools({ ...reads, builtinTools: ["ref_read_file", "roll_dice"] }, slots(null), false).hasTools).toBe(
      true
    )
    // Slots that couldn't be read are neither empty nor full.
    expect(stageTools(stage, null, true).hasTools).toBeNull()
  })

  it("duplicates a stage with its mode, and an unaccepted suggestion as one", () => {
    const copy = addStage({ ...reply, javaScript: "only", importedJavaScript: "mixed" }, "duplicate", "copy")
    expect(copy).toMatchObject({ kind: "stage", javaScript: "only", importedJavaScript: "mixed" })
    const suggested = addStage({ ...reply, importedJavaScript: "only" }, "duplicate", "copy")
    expect(suggested).not.toHaveProperty("javaScript")
    for (const action of ["after", "parallel"] as const) {
      const added = addStage({ ...reply, javaScript: "only", importedJavaScript: "only" }, action, "new")
      expect(added).not.toHaveProperty("javaScript")
      expect(added).not.toHaveProperty("importedJavaScript")
    }
  })

  const controls = (
    workshop: boolean,
    cast: Parameters<typeof JavaScriptControls>[0]["cast"],
    stages: Parameters<typeof JavaScriptControls>[0]["stages"] = [],
    unavailable?: string
  ) =>
    render(
      createElement(JavaScriptControls, {
        enabled: true,
        workshop,
        cast,
        stages,
        account: "only",
        unavailable,
        pending: false,
        error: null,
        change: () => {}
      })
    )

  it("says what a workshop inherits apart from the mode it's set to", () => {
    const off = controls(true, {})
    expect(off).toContain("Reset")
    expect(off).toContain("Inherit uses Off.")
    expect(off).not.toContain("doesn’t inherit")
    // Set to JavaScript only while inheriting Off, and the other way round.
    const only = controls(true, { javaScript: "only" })
    expect(only).toContain("Inherit uses Off.")
    expect(only).toContain("This workshop doesn’t inherit: Tool calls is set to JavaScript only.")
    const own = controls(true, { javaScript: "off", javaScriptFollowsAccount: true })
    expect(own).toContain("Inherit uses JavaScript only (your account default).")
    expect(own).toContain("This workshop doesn’t inherit: Tool calls is set to Off.")
    expect(
      toolCallsSummary({
        cast: { javaScript: "off", javaScriptFollowsAccount: true },
        account: "only",
        unavailable: undefined,
        workshop: true,
        stages: []
      })
    ).toEqual({ summary: "Tool calls: Off", warning: undefined })
  })

  it("says what a story's stages inherit apart from the stages set on their own", () => {
    const stages = stageOverrides({
      stages: [
        { ...reply, name: "Reply", javaScript: "only" },
        { ...reply, id: "prep", name: "Prep" },
        { ...reply, id: "off", name: "Unused", enabled: false, javaScript: "mixed" }
      ]
    })
    expect(stages).toEqual([{ name: "Reply", mode: "only" }])
    const story = controls(false, {}, stages)
    expect(story).not.toContain("Reset")
    expect(story).toContain("Stages with tools inherit Off.")
    expect(story).toContain("Set on the stage instead: Reply (JavaScript only).")
    expect(controls(false, { javaScriptFollowsAccount: true })).toContain(
      "Stages with tools inherit JavaScript only (your account default)."
    )
    expect(controls(false, {})).not.toContain("Set on the stage")
    const row = { cast: {}, account: null, workshop: false, stages }
    expect(toolCallsSummary({ ...row, unavailable: undefined })).toEqual({
      summary: "Tool calls: Off · 1 stage has its own",
      warning: undefined
    })
    expect(toolCallsSummary({ ...row, unavailable: why }).warning).toBe("1 stage can’t run: JavaScript isn’t available")
  })

  it("says why an inherited mode isn't used where scripts can't run", () => {
    const here = { ...shown, unavailable: why }
    const fallback = `Uses Off instead of Direct + JavaScript, the standard default. ${why}.`
    expect(stageJavaScript(here)).toMatchObject({ inherited: "off", note: fallback, warn: false })
    // Nothing was withheld from an account that chose Off, an older chat or a stage without tools.
    expect(stageJavaScript({ ...here, account: "off" }).note).toBe("Uses your account default.")
    expect(stageJavaScript({ ...here, chat: {} }).note).not.toContain(why)
    expect(stageJavaScript({ ...here, tools: { hasTools: false, reason: "No tools" } }).note).not.toContain(why)

    const story = controls(false, { javaScriptFollowsAccount: true }, [], "Synthetic reason")
    expect(story).toContain(
      "Stages with tools inherit Off instead of JavaScript only, your account default. Synthetic reason."
    )
    expect(controls(false, {}, [], "Synthetic reason")).not.toContain("Synthetic reason")
    const notice = render(createElement(JavaScriptUnavailable, { reason: "Synthetic reason" }))
    expect(notice).toContain("Synthetic reason.")
    expect(notice).toContain("call their tools directly")
  })

  it("says what to do about a mode of its own that can't run", () => {
    const own = stageJavaScript({ ...shown, unavailable: why, mode: "only" })
    expect(own.warn).toBe(true)
    expect(own.note).toBe(
      `${why}. Set Tool calls to Off or Inherit for this stage, or ask an administrator to make JavaScript available.`
    )
    expect(stageJavaScript({ ...shown, unavailable: why, mode: "off" }).warn).toBe(false)

    const workshop = controls(true, { javaScript: "only" }, [], "Synthetic reason")
    expect(workshop).toContain("This workshop can’t reply")
    expect(workshop).toContain("Synthetic reason. Set Tool calls to Off or Inherit for this workshop")
    expect(controls(true, { javaScript: "off" }, [], "Synthetic reason")).not.toContain("can’t reply")
    const stages = [
      { name: "Prep", mode: "mixed" },
      { name: "Reply", mode: "off" }
    ] as const
    expect(controls(false, {}, stages, "Synthetic reason")).toContain("Prep can’t run")
    expect(controls(false, {}, stages)).not.toContain("can’t run")
    expect(
      toolCallsSummary({ cast: { javaScript: "only" }, account: null, unavailable: why, workshop: true, stages: [] })
    ).toEqual({
      summary: "Tool calls: JavaScript only",
      warning: "This workshop can’t reply: JavaScript isn’t available"
    })
  })

  it("keeps an unset account default apart from choosing the same mode", () => {
    const field = (account: "mixed" | null) =>
      render(createElement(JavaScriptDefaultField, { account, pending: false, error: undefined, change: () => {} }))
    expect(accountModes.map((item) => item.value)).toEqual(["standard", "off", "mixed", "only"])
    expect(field(null)).toContain("Standard default (Direct + JavaScript)")
    expect(field("mixed")).toContain("Direct + JavaScript")
    expect(field("mixed")).not.toContain("Standard default")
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
