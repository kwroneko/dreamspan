import { describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import { BUILTIN_WORKFLOWS } from "@dreamspan/shared/builtins/workflows.ts"
import type { VersionStage } from "@dreamspan/shared/chat.ts"
import { LibraryRef } from "@dreamspan/shared/library.ts"
import type { Session } from "@dreamspan/shared/api.ts"
import {
  activeWaveLabel,
  bandStepCount,
  finishedBandSummary,
  groupStagesIntoWaves,
  mergeDisplayStages,
  partitionStepsForBand
} from "../src/features/chat/agent/stageBands.ts"
import { LibraryPicker } from "../src/features/pickers/PresetPicker.tsx"
import { SessionContext } from "../src/session.ts"
import { TooltipProvider } from "../src/ui/Tooltip.tsx"
import type { WorkflowSelection } from "../src/features/pickers/workflowSelection.ts"

vi.hoisted(() => {
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1" })
})

const toolStep = (
  id: string,
  stage?: {
    id: string
    name: string
    kind: "reply" | "stage"
    position: "upstream" | "reply" | "downstream" | "background"
  }
): RolloutStep => ({
  kind: "tool",
  id,
  tool: "write_note",
  args: {},
  label: "Updated note",
  title: id,
  effect: "chat_state",
  status: "done",
  ...(stage ? { stage } : {})
})

describe("stageBands 3+1 stage grouping", () => {
  it("partitions persisted stages across preWrite, postWrite, and background bands", () => {
    const stages: VersionStage[] = [
      {
        id: "lore",
        name: "Lore Check",
        kind: "stage",
        position: "upstream",
        status: "done",
        stepCount: 2,
        hasContext: true
      },
      {
        id: "gm",
        name: "GM Prep",
        kind: "stage",
        position: "upstream",
        status: "done",
        stepCount: 1,
        hasContext: true
      },
      {
        id: "reply",
        name: "Reply",
        kind: "reply",
        position: "reply",
        status: "done",
        stepCount: 0,
        after: ["lore", "gm"],
        hasContext: true
      },
      {
        id: "post",
        name: "Post-sync",
        kind: "stage",
        position: "downstream",
        status: "done",
        stepCount: 3,
        after: ["reply"],
        hasContext: true
      },
      {
        id: "art",
        name: "Illustrator",
        kind: "stage",
        position: "background",
        status: "done",
        stepCount: 1,
        after: ["reply"],
        hasContext: true
      }
    ]
    const bands = mergeDisplayStages({
      version: { status: "complete", stages, splitPhases: ["prep", "write", "post"] },
      liveStages: null,
      liveSidecars: []
    })
    expect(bands.preWrite.map((s) => s.id)).toEqual(["lore", "gm", "reply"])
    expect(bands.postWrite.map((s) => s.id)).toEqual(["post"])
    expect(bands.background.map((s) => s.id)).toEqual(["art"])

    const waves = groupStagesIntoWaves(bands.preWrite)
    expect(waves.map((w) => w.map((s) => s.id))).toEqual([["lore", "gm"], ["reply"]])
  })

  it("keeps plain Reply + Post-sync step counts separate so preWrite has 0 steps", () => {
    const stages: VersionStage[] = [
      { id: "reply", name: "Reply", kind: "reply", position: "reply", status: "done", stepCount: 0, hasContext: true },
      {
        id: "post",
        name: "Post-sync",
        kind: "stage",
        position: "downstream",
        status: "done",
        stepCount: 3,
        after: ["reply"],
        hasContext: true
      }
    ]
    const bands = mergeDisplayStages({
      version: { status: "complete", stages },
      liveStages: null,
      liveSidecars: []
    })
    const emptyPre = partitionStepsForBand(null, bands.preWrite, new Set(["upstream", "reply"]))
    const emptyPost = partitionStepsForBand(null, bands.postWrite, new Set(["downstream"]))
    expect(bandStepCount(bands.preWrite, false, emptyPre, 3)).toBe(0)
    expect(bandStepCount(bands.postWrite, false, emptyPost, 0)).toBe(3)

    const fetchedSteps = [
      toolStep("c1", { id: "post", name: "Post-sync", kind: "stage", position: "downstream" }),
      toolStep("c2", { id: "post", name: "Post-sync", kind: "stage", position: "downstream" }),
      toolStep("c3", { id: "post", name: "Post-sync", kind: "stage", position: "downstream" })
    ]
    const loadedPre = partitionStepsForBand(fetchedSteps, bands.preWrite, new Set(["upstream", "reply"]))
    const loadedPost = partitionStepsForBand(fetchedSteps, bands.postWrite, new Set(["downstream"]))
    expect(bandStepCount(bands.preWrite, true, loadedPre, 3)).toBe(0)
    expect(bandStepCount(bands.postWrite, true, loadedPost, 0)).toBe(3)
    expect(loadedPost.byStage.get("post")?.length).toBe(3)
  })

  it("preserves live completed background stages via executedFallback even when blocking stages exist", () => {
    const stages: VersionStage[] = [
      { id: "reply", name: "Reply", kind: "reply", position: "reply", status: "done", stepCount: 0, hasContext: true },
      {
        id: "post",
        name: "Post-sync",
        kind: "stage",
        position: "downstream",
        status: "done",
        stepCount: 1,
        after: ["reply"],
        hasContext: true
      }
    ]
    const bands = mergeDisplayStages({
      version: { status: "complete", stages },
      liveStages: null,
      liveSidecars: [],
      executedFallback: [{ id: "art", name: "Illustrator", phase: "sidecar", after: ["reply"], stepCount: 2 }]
    })
    expect(bands.background).toHaveLength(1)
    expect(bands.background[0]).toMatchObject({ id: "art", name: "Illustrator", status: "done", stepCount: 2 })
  })

  it("overlays live running and failed background stages and formats parallel wave summaries", () => {
    const bands = mergeDisplayStages({
      version: { status: "complete", stages: [] },
      liveStages: null,
      liveSidecars: [
        { stageId: "art", stageName: "Scene Art", status: "running", after: ["reply"], label: "Generating…" },
        { stageId: "music", stageName: "Soundtrack", status: "running", after: ["reply"] }
      ]
    })
    expect(bands.background.map((s) => s.id)).toEqual(["art", "music"])
    expect(groupStagesIntoWaves(bands.background).map((w) => w.map((s) => s.id))).toEqual([["art", "music"]])
    expect(activeWaveLabel(bands.background, "Running…")).toBe("Scene Art, Soundtrack (parallel)")
    expect(finishedBandSummary("Background", bands.background, 3, false)).toBe("Background · 2 stages · 3 steps")
    expect(finishedBandSummary("Background", bands.background, 3, true)).toBe("Background · 2 stages (hidden)")
  })

  it("handles legacy splitPhases fallback cleanly without duplicating Reply", () => {
    const bands = mergeDisplayStages({
      version: { status: "complete", splitPhases: ["prep", "write", "post"] },
      liveStages: null,
      liveSidecars: []
    })
    expect(bands.preWrite.map((s) => s.id)).toEqual(["prep", "write"])
    expect(bands.postWrite.map((s) => s.id)).toEqual(["post"])
    expect(bands.preWrite[0]?.legacyPhase).toBe("prep")
    expect(bands.postWrite[0]?.legacyPhase).toBe("post")
  })
})

describe("Per-chat workflow picker UI", () => {
  it("shows opt-in default-for-new-chats controls and no chat lock toggle", () => {
    const custom = new LibraryRef({
      id: "ref-wf-1" as LibraryRef["id"],
      entityId: "entity-wf-1" as LibraryRef["entityId"],
      kind: "workflow",
      label: "Custom RPG",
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
    const html = renderToStaticMarkup(
      createElement(
        SessionContext.Provider,
        { value: session },
        createElement(
          TooltipProvider,
          null,
          createElement(LibraryPicker, {
            workflow: true,
            focus: "search",
            focusRef: { current: null },
            onChosen: () => {},
            onNew: () => {},
            selection: {
              value: custom.id,
              ref: custom.id,
              forkId: null,
              scope: "this chat",
              doc: BUILTIN_WORKFLOWS[0]!.doc,
              builtin: undefined,
              current: custom,
              builtins: BUILTIN_WORKFLOWS,
              live: [custom],
              archived: [],
              label: custom.label,
              defaultWorkflow: "builtin:plain",
              defaultWorkflowLabel: "Plain chat",
              setDefaultForNewChats: async () => true,
              choose: async () => true,
              setArchived: async () => null,
              refresh: () => {},
              error: null,
              pending: false,
              loaded: true,
              workshop: false,
              slotBindings: { models: {}, presets: {}, tools: {} },
              chatModelLocks: {},
              chatPresetLocks: {},
              chatToolLocks: {},
              needsSetup: false
            } as unknown as WorkflowSelection
          })
        )
      )
    )
    expect(html).toContain("New chats:")
    expect(html).toContain("Plain chat")
    expect(html).toContain("Set as default for new chats")
    expect(html).toContain("Default")
    expect(html).not.toContain("Lock for this chat")
  })
})
