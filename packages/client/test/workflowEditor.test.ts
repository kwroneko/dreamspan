import { describe, expect, it, vi } from "vitest"
import { Effect } from "effect"
import type { Caller } from "../src/features/editor/caller.ts"
import { EditorStore } from "../src/features/editor/store.ts"
import { planWorkflowStages } from "@dreamspan/shared/workflowResolution.ts"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { WorkflowEditor } from "../src/features/editor/WorkflowEditor.tsx"
import { TooltipProvider } from "../src/ui/Tooltip.tsx"
import { BUILTIN_PRESETS } from "@dreamspan/shared/builtins/presets.ts"
import { BUILTIN_WORKFLOWS } from "@dreamspan/shared/builtins/workflows.ts"
import { newWorkflowDoc, validateWorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import { applyDrafts, textField, validateDoc, valueField } from "@dreamspan/shared/editing.ts"
import { LibraryRef } from "@dreamspan/shared/library.ts"
import { agentInstructionsPrompt, stageHandoffsPrompt } from "@dreamspan/shared/presetOrder.ts"
import type { Session } from "@dreamspan/shared/api.ts"
import { searchable } from "../src/features/editor/fields.ts"
import { addStage, bypass, descendants, toggled, workflowRows } from "../src/features/editor/workflowGraph.ts"
import { placeholderHelp, promptKind } from "../src/features/editor/promptKinds.tsx"
import { LibraryPicker } from "../src/features/pickers/PresetPicker.tsx"
import { visibleToolKinds } from "../src/features/pickers/ToolsPicker.tsx"
import { BackgroundTriggersStrip } from "../src/features/pickers/WorkflowPicker.tsx"
import type { WorkflowSelection } from "../src/features/pickers/workflowSelection.ts"
import { SessionContext } from "../src/session.ts"

vi.hoisted(() => {
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1" })
})

describe("Workflow editor", () => {
  const starter = newWorkflowDoc()
  const [prep, reply, post, sidecar] = starter.stages
  it.each(["column", "document"] as const)("shows a read-only pipeline in the %s layout", (layout) => {
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(WorkflowEditor, { layout, readOnly: true, refId: "builtin:example", doc: starter })
      )
    )
    for (const stage of starter.stages) expect(html).toContain(stage.name)
    expect(html).toContain("Parallel stages")
    expect(html).toContain("Background")
    expect(html).toContain("After: Start")
    expect(html).toContain("After: Prep (off) → Start")
    expect(html).not.toContain("Stage after")
    expect(html).not.toContain("Parallel stage</button>")
  })
  it("shows disabled steps in place and preserves parallel siblings", () => {
    expect(workflowRows(starter.stages)).toEqual([[prep], [reply], [post, sidecar]])
    expect(descendants(starter.stages, "prep")).toEqual(new Set(["reply", "post", "sidecar"]))
  })
  it.each(BUILTIN_WORKFLOWS)("shows every stage after its dependencies in $label", ({ doc }) => {
    const seen = new Set<string>()
    for (const row of workflowRows(doc.stages)) {
      for (const stage of row) expect(stage.after.every((id) => seen.has(id))).toBe(true)
      for (const stage of row) seen.add(stage.id)
    }
    expect(seen.size).toBe(doc.stages.length)
  })
  it("keeps a cycle visible and repairable", () => {
    const stages = starter.stages.map((s) => (s.id === "prep" ? { ...s, enabled: true, after: ["reply"] } : s))
    expect(workflowRows(stages).flat()).toEqual(stages)
    expect(descendants(stages, "prep").has("prep")).toBe(false)
    expect(validateWorkflowDoc({ ...starter, stages }).some((e) => e.code === "cycle")).toBe(true)
  })
  it("distinguishes successors and siblings and never duplicates the Reply anchor", () => {
    const after = addStage(reply!, "after", "after")
    const sibling = addStage(reply!, "parallel", "parallel")
    const duplicate = addStage({ ...reply!, sendNudge: "Send", outputContract: "both" }, "duplicate", "copy")
    expect(after.after).toEqual(["reply"])
    expect(sibling.after).toEqual(["prep"])
    expect(sibling.blocking).toBe(false)
    expect(addStage({ ...sibling, blocking: true }, "parallel", "second", reply).blocking).toBe(false)
    expect(planWorkflowStages({ ...starter, stages: [...starter.stages, sibling] }).backgroundStages).toMatchObject([
      { stage: { id: sibling.id }, startsBeforeReply: true }
    ])
    expect(duplicate.kind).toBe("stage")
    expect(duplicate).not.toHaveProperty("outputContract")
    expect(duplicate).not.toHaveProperty("sendNudge")
    expect(validateWorkflowDoc({ ...starter, stages: [...starter.stages, after, sibling, duplicate] })).toEqual([])
  })
  it("identifies independent blocking stages that the planner runs after Reply", () => {
    const independent = { ...addStage(reply!, "parallel", "independent"), blocking: true }
    const doc = { ...starter, stages: [...starter.stages, independent] }
    expect(
      planWorkflowStages(doc)
        .downstreamWaves.flat()
        .map((p) => p.stage.id)
    ).toEqual(["independent"])
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(WorkflowEditor, { layout: "document", readOnly: true, refId: "builtin:example", doc })
      )
    )
    expect(html).toContain("Runs after Reply")
  })
  it("keeps checked dependencies unique", () => {
    expect(toggled(["one", "one"], "two", true)).toEqual(["one", "two"])
    expect(toggled(["one"], "one", true)).toEqual(["one"])
  })
  it("reconnects dependencies and drops handoffs to deleted stages", () => {
    expect(
      bypass(
        { ...reply!, after: ["prep", "extra"], handoffs: [{ to: "prep", mode: "optional" }] },
        { ...prep!, after: ["extra", "first"] }
      )
    ).toEqual({ after: ["extra", "first"], handoffs: [] })
  })
  it("edits added stages and slots through persistent identity paths and finds their text", () => {
    const stage = addStage(reply!, "after", "art")
    const slot = { id: "artist", scope: "custom", cardinality: "single", label: "Artist" }
    const drafts = [
      { field: valueField(["stages", "id=art"]), content: JSON.stringify(stage) },
      { field: textField(["stages", "id=art", "instructions"]), content: "Illustrate a garden." },
      { field: valueField(["slots", "models", "id=artist"]), content: JSON.stringify(slot) },
      { field: valueField(["stages", "id=art", "modelSlot"]), content: JSON.stringify("artist") },
      { field: textField(["slots", "models", "id=artist", "description"]), content: "Art direction" }
    ]
    const result = applyDrafts("workflow", starter, drafts)
    expect(result.problems).toEqual([])
    expect(validateDoc("workflow", result.doc).ok).toBe(true)
    const fields = searchable("workflow", result.doc)
    expect(fields.map((f) => f.text)).toEqual(
      expect.arrayContaining(["Illustrate a garden.", "Art direction", "Artist"])
    )
    expect(fields.filter((f) => f.path[3] === "label").map((f) => f.text)).toEqual(["Artist"])
  })
  it("searches only nudges that can be edited", () => {
    const nudges = (tools: string[]) =>
      searchable("workflow", {
        ...starter,
        stages: [
          { ...prep!, sendNudge: "Hidden" },
          { ...reply!, sendNudge: "Visible", builtinTools: tools }
        ]
      })
        .filter((f) => f.path[2] === "sendNudge")
        .map((f) => f.text)
    expect(nudges([])).toEqual([])
    expect(nudges(["roll_dice"])).toEqual(["Visible"])
  })

  it("waits for all drafts of an unsaved stage to be discarded before Save", async () => {
    const path = ["stages", "id=temporary"]
    let release!: () => void
    const discard = new Promise<void>((resolve) => {
      release = resolve
    })
    const discarded: string[] = []
    const commits: string[][] = []
    const rpc = (tag: string, input: { field: string; content: string; fields: { field: string }[] }) => {
      const draft = {
        id: input.field,
        rowVersion: 1,
        session: 1,
        recovered: 0,
        baseRevision: "rev",
        content: input.content
      }
      switch (tag) {
        case "OpenEditor":
          return Effect.succeed({
            ref: { id: "workflow", kind: "workflow", headRevisionId: "rev", rowVersion: 1 },
            doc: starter,
            drafts: []
          })
        case "SaveEditorDraft":
          return Effect.succeed({ ...draft, status: "active" })
        case "DiscardEditorDraft":
          discarded.push(input.field)
          return Effect.promise(async () => {
            await discard
            return { ...draft, status: "discarded", rowVersion: 2 }
          })
        case "CommitEditorDrafts":
          commits.push(input.fields.map((f) => f.field))
          return Effect.succeed({ recovered: 0 })
        default:
          throw new Error(tag)
      }
    }
    const call = (async (use: (client: typeof rpc) => Effect.Effect<unknown>) => ({
      ok: true,
      value: await Effect.runPromise(use(rpc))
    })) as unknown as Caller
    const store = new EditorStore("workflow" as never, "synthetic", call, {
      setTimer: () => 0,
      clearTimer: () => {},
      now: () => 1,
      keepalive: async () => false
    })
    await store.load()
    store.setValue(path, addStage(reply!, "parallel", "temporary"))
    // An active, clean child draft also needs to end.
    store.setText([...path, "instructions"], "")
    await store.flush()
    store.setText([...path, "name"], "Temporary")
    const removing = store.removeItem(path)
    store.setText(["description"], "Keep this change")
    const saving = store.commit(null)
    await vi.waitFor(() => expect(discarded).toHaveLength(3))
    expect(commits).toEqual([])
    release()
    await Promise.all([removing, saving])
    expect(commits).toEqual([[textField(["description"])]])
    expect(store.dirtyFields()).toEqual([])
    const slot = ["slots", "models", "id=custom-1"]
    store.setValue(slot, { id: "custom-1", scope: "custom", cardinality: "single", label: "Custom" })
    await store.removeItem(slot)
    expect(store.dirtyFields()).toEqual([])
    expect(store.working().doc).toEqual(starter)
    await store.removeItem(["stages", "id=sidecar"])
    expect(store.dirtyFields()).toEqual([valueField(["stages", "id=sidecar"])])
    expect(store.value(["stages", "id=sidecar"])).toBeUndefined()
  })

  it("keeps workflow markers out of preset Search & Replace", () => {
    const prompts = [
      agentInstructionsPrompt,
      stageHandoffsPrompt,
      { identifier: "custom", name: "Custom", content: "Text" }
    ]
    expect(searchable("preset", { prompts }).map((f) => f.text)).toEqual(["Custom", "Text"])
  })
  it.each([agentInstructionsPrompt, stageHandoffsPrompt])(
    "describes $name as a cache-sensitive placement marker",
    (prompt) => {
      expect(promptKind(prompt)?.label).toBe(prompt.name)
      expect(placeholderHelp(prompt.identifier)).toContain("Chat history")
      expect(placeholderHelp(prompt.identifier)).toContain("Workflow")
    }
  )

  it("shows both built-in and Library workflows in the workflow editor header switcher", () => {
    const custom = new LibraryRef({
      id: "ref-wf-1" as LibraryRef["id"],
      entityId: "entity-wf-1" as LibraryRef["entityId"],
      kind: "workflow",
      label: "Custom Campaign",
      subtitle: "",
      headRevisionId: "rev-wf-1" as LibraryRef["headRevisionId"],
      parentEntityId: null,
      updateAvailable: false,
      rowVersion: 1,
      updatedAt: 1_700_000_000_000,
      archivedAt: null,
      lastUsedAt: null
    })
    const session = { user: { id: "user-1" } } as unknown as Session
    const render = (props: Parameters<typeof LibraryPicker>[0]) =>
      renderToStaticMarkup(
        createElement(
          SessionContext.Provider,
          { value: session },
          createElement(TooltipProvider, null, createElement(LibraryPicker, props))
        )
      )
    const noop = {
      choose: async () => true,
      setArchived: async () => null,
      refresh: () => {},
      error: null,
      pending: false,
      loaded: true
    }
    const baseBody = {
      focus: "search" as const,
      focusRef: { current: null },
      onChosen: () => {},
      onNew: () => {}
    }

    // Both built-in and Library workflow editors list all built-ins and Library workflows.
    for (const value of ["builtin:ttrpg-gm", custom.id]) {
      const html = render({
        ...baseBody,
        workflow: true,
        selection: {
          ...noop,
          usage: "edit",
          value,
          builtin: BUILTIN_WORKFLOWS.find((w) => w.ref === value),
          current: value === custom.id ? custom : null,
          builtins: BUILTIN_WORKFLOWS,
          live: [custom],
          archived: [],
          label: value === custom.id ? custom.label : "TTRPG (GM + Writer)"
        }
      })
      expect(html).toContain("Built-in")
      expect(html).toContain("Your workflows")
      expect(html).toContain("TTRPG (GM + Writer)")
      expect(html).toContain("Illustrated RP")
      expect(html).toContain("Custom Campaign")
      expect(html).toContain("Find a workflow")
      expect(html).toContain("New workflow…")
      expect(html).not.toContain("Lock for this chat")
    }

    // Preset editor header switcher keeps built-ins out for Library presets, but includes them when viewing a built-in preset.
    const presetRef = new LibraryRef({
      id: "ref-p-1" as LibraryRef["id"],
      entityId: "entity-p-1" as LibraryRef["entityId"],
      kind: "preset",
      label: "Custom Preset",
      subtitle: "",
      headRevisionId: "rev-p-1" as LibraryRef["headRevisionId"],
      parentEntityId: null,
      updateAvailable: false,
      rowVersion: 1,
      updatedAt: 1_700_000_000_000,
      archivedAt: null,
      lastUsedAt: null
    })
    const libPresetHtml = render({
      ...baseBody,
      workflow: false,
      selection: {
        ...noop,
        usage: "edit",
        value: presetRef.id,
        current: presetRef,
        live: [presetRef],
        archived: [],
        label: presetRef.label
      }
    })
    expect(libPresetHtml).toContain("Custom Preset")
    expect(libPresetHtml).not.toContain("Default (built-in)")

    const builtinPresetHtml = render({
      ...baseBody,
      workflow: false,
      selection: {
        ...noop,
        usage: "edit",
        builtins: BUILTIN_PRESETS,
        value: BUILTIN_PRESETS[0]!.ref,
        current: null,
        live: [presetRef],
        archived: [],
        label: BUILTIN_PRESETS[0]!.label
      }
    })
    expect(builtinPresetHtml).toContain("Default (built-in)")
    expect(builtinPresetHtml).toContain("Custom Preset")
  })

  it("shows On demand badge for manual background stages and conditionally renders the per-chat trigger strip", () => {
    const manualDoc = {
      ...starter,
      stages: starter.stages.map((s) => (s.id === "sidecar" ? { ...s, enabled: true, trigger: "manual" as const } : s))
    }
    const editorHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(WorkflowEditor, { layout: "document", readOnly: true, refId: "builtin:example", doc: manualDoc })
      )
    )
    expect(editorHtml).toContain("Background")
    expect(editorHtml).toContain("On demand")

    const defaultHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(WorkflowEditor, { layout: "document", readOnly: true, refId: "builtin:example", doc: starter })
      )
    )
    expect(defaultHtml).not.toContain("On demand")

    const makeSelection = (over: Partial<WorkflowSelection>): WorkflowSelection =>
      ({
        canOverrideStageTriggers: true,
        backgroundStages: [],
        setStageTrigger: async () => true,
        ...over
      }) as unknown as WorkflowSelection

    // Zero-background workflow renders nothing
    const emptyStrip = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(BackgroundTriggersStrip, {
          selection: makeSelection({ backgroundStages: [] }),
          surface: "popover"
        })
      )
    )
    expect(emptyStrip).toBe("")

    // Workflow with background stages renders Auto / On demand controls + dependency hint in both popover and panel
    const activeSelection = makeSelection({
      backgroundStages: [
        {
          id: "illustrator",
          name: "Illustrator",
          defaultTrigger: "auto",
          effectiveTrigger: "manual",
          overridden: true,
          waitsOnManualNames: []
        },
        {
          id: "captioner",
          name: "Captioner",
          defaultTrigger: "auto",
          effectiveTrigger: "auto",
          overridden: false,
          waitsOnManualNames: ["Illustrator"]
        }
      ]
    })
    for (const surface of ["popover", "panel"] as const) {
      const html = renderToStaticMarkup(
        createElement(
          TooltipProvider,
          null,
          createElement(BackgroundTriggersStrip, { selection: activeSelection, surface })
        )
      )
      expect(html).toContain(`data-background-triggers="${surface}"`)
      expect(html).toContain("Illustrator")
      expect(html).toContain("Captioner")
      expect(html).toContain("Runs after Illustrator")
      expect(html).toContain("Auto")
      expect(html).toContain("On demand")
    }
  })

  it("scopes ToolsPicker sections to each slot's suggestedKinds while preserving already-bound kinds", () => {
    expect(visibleToolKinds(["mcp", "builtin"], [])).toEqual(["mcp", "builtin"])
    expect(visibleToolKinds(["image_model", "mcp"], [])).toEqual(["image_model", "mcp"])
    expect(visibleToolKinds(["mcp", "builtin", "image_model"], [])).toEqual(["mcp", "builtin", "image_model"])
    expect(visibleToolKinds(undefined, [])).toEqual(["mcp", "image_model", "builtin"])
    expect(visibleToolKinds([], [])).toEqual(["mcp", "image_model", "builtin"])
    // Existing bound items of a non-suggested kind stay visible so they can be removed
    expect(
      visibleToolKinds(
        ["mcp", "builtin"],
        [{ kind: "image_model", connection: "conn-1" as never, model: "mod-1" as never }]
      )
    ).toEqual(["mcp", "builtin", "image_model"])
  })
})
