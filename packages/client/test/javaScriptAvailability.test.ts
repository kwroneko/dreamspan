// @vitest-environment jsdom
// The JavaScript settings against a server whose answer changes: what shows without the settings
// but for a choice that's still refused, the Model access row's warning beside a story's tools,
// and the answer being asked again. The real components, on a synthetic server.
import type { Cast, CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import { BUILTIN_WORKFLOWS } from "@dreamspan/shared/builtins/workflows.ts"
import { newWorkflowDoc, type WorkflowDoc, type WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import { RegistryProvider } from "@effect/atom-react"
import { act, createElement, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChatSession } from "../src/features/chat/session.ts"

const server = vi.hoisted(() => ({ answers: {} as Record<string, () => unknown>, asked: [] as Array<string> }))
vi.mock("../src/rpc.ts", async () => {
  const { Effect } = await import("effect")
  const { Atom } = await import("effect/reactivity")
  // One atom a query, as the real client keeps them.
  const queries = new Map<string, unknown>()
  const query = (tag: string, payload: unknown) => {
    const key = `${tag} ${JSON.stringify(payload)}`
    if (!queries.has(key))
      queries.set(
        key,
        Atom.make(
          Effect.suspend(() => {
            server.asked.push(tag)
            const answer = server.answers[tag]
            return answer ? Effect.suspend(() => Effect.succeed(answer())) : Effect.never
          })
        )
      )
    return queries.get(key)
  }
  return { AppClient: { query, runtime: Atom.make(Effect.never) } }
})

const { AgentPermissionsSection } = await import("../src/features/chat/agent/AgentPermissionsSection.tsx")
const { JavaScriptDefaultSection, JavaScriptSetting } = await import("../src/features/chat/JavaScriptSetting.tsx")
const { StageJavaScript } = await import("../src/features/editor/StageJavaScript.tsx")
const { TooltipProvider } = await import("../src/ui/Tooltip.tsx")

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OFF = "JavaScript tool calls are turned off on this server"
const WORKFLOW = "0190a000-0000-7000-8000-000000000001"
const reply = newWorkflowDoc().stages.find((s) => s.kind === "reply")!
const docOf = (stage: Partial<WorkflowStage>): WorkflowDoc => ({
  ...newWorkflowDoc(),
  stages: [{ ...reply, after: [], builtinTools: [], toolSlots: [], ...stage }]
})

/** A chat as the settings read it; changes to its cast are applied at once. */
const chatOf = (kind: "story" | "workshop", cast: Partial<Cast> = {}) => {
  let snapshot = {
    chat: { kind },
    cast: { ...cast, ...(kind === "story" ? { workflowBinding: { ref: WORKFLOW } } : {}) },
    forkId: null,
    leafSlotId: null
  }
  const listeners = new Set<() => void>()
  const changes: Array<CastChange> = []
  return {
    changes,
    session: {
      id: `synthetic-${kind}`,
      startedAt: 0,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      subscribeContext: () => () => {},
      snapshot: () => snapshot,
      call: () => Promise.resolve({ ok: true, value: { tools: [] } }),
      changeCast: async (change: CastChange) => {
        changes.push(change)
        if (change._tag === "JavaScriptMode") {
          const { javaScript: _, ...rest } = snapshot.cast as Partial<Cast>
          snapshot = { ...snapshot, cast: { ...rest, ...(change.mode ? { javaScript: change.mode } : {}) } }
          for (const listener of listeners) listener()
        }
        return { ok: true }
      }
    } as unknown as ChatSession
  }
}

const settings = (answer: { enabled: boolean; unavailable?: string }) =>
  void (server.answers["GetJavaScriptSettings"] = () => answer)
const asked = () => server.asked.filter((tag) => tag === "GetJavaScriptSettings").length
const giveWorkflow = (doc: WorkflowDoc) => {
  server.answers["ListLibrary"] = () => [{ id: WORKFLOW, kind: "workflow", label: "Synthetic", headRevisionId: "head" }]
  server.answers["GetRevision"] = () => doc
}

let host: HTMLElement
let root: Root
const settle = () => act(() => vi.advanceTimersByTimeAsync(50))
const show = async (element: ReactElement) => {
  act(() => root.render(createElement(RegistryProvider, null, createElement(TooltipProvider, null, element))))
  await settle()
}
beforeEach(() => {
  vi.useFakeTimers()
  server.asked = []
  server.answers = {
    GetGenerationDefaults: () => ({ model: null, preset: null }),
    ListBuiltinWorkflows: () => BUILTIN_WORKFLOWS,
    ListLibrary: () => [],
    ListConnections: () => [],
    GetSlotBindings: () => ({ models: {}, presets: {}, tools: {} }),
    GetAgentPermissions: () => ({ notes: [], cards: [] })
  }
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name)

describe("a story's Model access row", () => {
  const row = (doc: WorkflowDoc) => {
    giveWorkflow(doc)
    return show(createElement(AgentPermissionsSection, { session: chatOf("story").session, openDetail: () => {} }))
  }
  const warning = "1 stage can’t run: JavaScript isn’t available"

  it("warns about a stage that can't run whatever tools the workflow has", async () => {
    settings({ enabled: true, unavailable: "Synthetic reason" })
    await row(docOf({ builtinTools: ["edit_note"], javaScript: "only" }))
    expect(host.textContent).toContain("No note or card edits")
    expect(host.textContent).toContain(warning)
  })

  it("warns about a stage that only computes, without any tool", async () => {
    settings({ enabled: true, unavailable: "Synthetic reason" })
    await row(docOf({ javaScript: "mixed" }))
    expect(host.querySelector('[data-chat-detail="access"]')).not.toBeNull()
    expect(host.textContent).toContain(warning)
  })

  it("still warns with the settings gone, and says nothing of JavaScript where nothing asks for it", async () => {
    settings({ enabled: false, unavailable: OFF })
    await row(docOf({ builtinTools: ["edit_note"], javaScript: "only" }))
    expect(host.textContent).toContain(warning)
    await act(async () => root.render(null))
    for (const doc of [docOf({ builtinTools: ["edit_note"] }), docOf({ javaScript: "off" }), docOf({})]) {
      await row(doc)
      expect(host.textContent).not.toMatch(/JavaScript|Tool calls/)
      await act(async () => root.render(null))
    }
  })

  it("doesn't warn while scripts can run", async () => {
    settings({ enabled: true })
    await row(docOf({ builtinTools: ["edit_note"], javaScript: "only" }))
    expect(host.textContent).toContain("No note or card edits")
    expect(host.textContent).not.toContain("can’t run")
  })
})

describe("without the settings", () => {
  beforeEach(() => settings({ enabled: false, unavailable: OFF }))

  it("shows a workshop's own mode so it can be reset, and nothing else of the feature", async () => {
    const { session, changes } = chatOf("workshop", { javaScript: "only", javaScriptFollowsAccount: true })
    await show(createElement(JavaScriptSetting, { session }))
    expect(host.textContent).toContain("This workshop can’t reply")
    expect(host.textContent).toContain(`${OFF}. Set Tool calls to Off or Inherit for this workshop`)
    expect(host.textContent).not.toContain("Follow account default")
    act(() => button("Reset")!.click())
    await settle()
    expect(changes).toEqual([{ _tag: "JavaScriptMode", mode: null }])
    // The control stays where it was until it's closed.
    expect(host.textContent).not.toContain("can’t reply")
    expect(button("Reset")).toBeDefined()
    await act(async () => root.render(null))
    await show(createElement(JavaScriptSetting, { session }))
    expect(host.textContent).toBe("")
  })

  it("shows nothing to a chat or an account that never chose it", async () => {
    for (const cast of [{}, { javaScriptFollowsAccount: true }, { javaScript: "off" }] as const)
      await show(createElement(JavaScriptSetting, { session: chatOf("workshop", cast).session })).then(() =>
        expect(host.textContent).toBe("")
      )
    server.answers["GetGenerationDefaults"] = () => ({ model: null, preset: null, javaScript: "only" })
    await show(createElement(JavaScriptDefaultSection))
    expect(host.textContent).toBe("")
  })

  it("shows a stage's own mode in the editor, and no other stage's field", async () => {
    const field = (javaScript: JavaScriptMode | undefined) => {
      const { javaScript: _, ...plain } = reply
      const stage = { ...plain, importedJavaScript: "mixed", ...(javaScript ? { javaScript } : {}) } as const
      const doc = docOf(stage)
      return show(
        createElement(StageJavaScript, {
          key: javaScript,
          stage,
          doc,
          workflowKey: "synthetic",
          disabled: false,
          session: null,
          change: () => {}
        })
      )
    }
    await field(undefined)
    expect(host.textContent).toBe("")
    await field("off")
    expect(host.textContent).toBe("")
    await field("only")
    expect(host.textContent).toContain(`${OFF}. Set Tool calls to Off or Inherit for this stage`)
    expect(host.textContent).not.toContain("asked for")
  })
})

describe("the server's answer", () => {
  const shown = () => show(createElement(JavaScriptDefaultSection))
  const reason = "Synthetic reason"

  it("is asked again when the connection or the user comes back", async () => {
    settings({ enabled: true })
    await shown()
    expect(host.textContent).not.toContain(reason)
    settings({ enabled: true, unavailable: reason })
    act(() => void window.dispatchEvent(new Event("rp:connected")))
    await settle()
    expect(host.textContent).toContain(reason)
    for (const back of [
      () => window.dispatchEvent(new Event("focus")),
      () => document.dispatchEvent(new Event("visibilitychange"))
    ]) {
      const before = asked()
      act(() => void back())
      await settle()
      expect(asked()).toBe(before + 1)
    }
  })

  it("is asked again from time to time only while scripts can't run", async () => {
    settings({ enabled: true, unavailable: reason })
    await shown()
    expect(host.textContent).toContain(reason)
    settings({ enabled: true })
    await act(() => vi.advanceTimersByTimeAsync(15_000))
    expect(host.textContent).not.toContain(reason)
    const before = asked()
    await act(() => vi.advanceTimersByTimeAsync(120_000))
    expect(asked()).toBe(before)
  })

  it("stays while it's asked again, and when that fails", async () => {
    settings({ enabled: true, unavailable: reason })
    await shown()
    server.answers["GetJavaScriptSettings"] = () => {
      throw new Error("Synthetic drop")
    }
    act(() => void window.dispatchEvent(new Event("rp:connected")))
    await settle()
    expect(host.textContent).toContain(reason)
    // Nothing listens or asks once nothing shows it.
    await act(async () => root.render(null))
    await act(() => vi.advanceTimersByTimeAsync(1000))
    const before = asked()
    act(() => void window.dispatchEvent(new Event("rp:connected")))
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(asked()).toBe(before)
  })
})
