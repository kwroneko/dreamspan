// @vitest-environment jsdom
// A script in Steps as it runs (spec/JAVASCRIPT.md §7): what a mounted row reads again, when, and
// what stops showing. Real atoms and effects over a synthetic server; no socket.
import { RegistryContext } from "@effect/atom-react"
import type { ScriptCallView, ScriptDetail, ScriptStep } from "@dreamspan/shared/scriptSteps.ts"
import type { Version } from "@dreamspan/shared/chat.ts"
import type { RolloutEffect } from "@dreamspan/shared/workshopApi.ts"
import { Effect } from "effect"
import { Atom, AtomRegistry } from "effect/reactivity"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  approval,
  call,
  detail,
  details,
  effect,
  NONE,
  scratchReport,
  script,
  step,
  subagent,
  type Step,
  use
} from "./scriptFixtures.ts"

type Payload = Record<string, unknown>
const server = vi.hoisted(() => ({
  answer: (_tag: string, _payload: Record<string, unknown>): unknown => undefined,
  asked: [] as Array<{ tag: string; payload: Record<string, unknown> }>,
  synced: 0
}))
const ask = async (tag: string, payload: Payload) => {
  server.asked.push({ tag, payload })
  return server.answer(tag, payload)
}
const run = async (work: (client: never) => unknown) => {
  try {
    return { ok: true, value: await work(ask as never) }
  } catch (error) {
    return { ok: false, error }
  }
}

vi.mock("../src/rpc.ts", async (original) => {
  const { AppClient } = await original<typeof import("../src/rpc.ts")>()
  return {
    AppClient: new Proxy(AppClient, {
      get: (target, key) =>
        key === "query"
          ? (tag: string, payload: Payload) => Atom.make(Effect.tryPromise(() => ask(tag, payload)))
          : (Reflect.get(target, key) as unknown)
    })
  }
})
vi.mock("../src/actions.tsx", async (original) => ({
  ...(await original<typeof import("../src/actions.tsx")>()),
  useAction: () => ({ run, pending: false, error: null, clearError: () => undefined })
}))
vi.mock("../src/features/editor/caller.ts", () => ({ useCaller: () => run }))
vi.mock("../src/features/editor/durable.tsx", async (original) => ({
  ...(await original<typeof import("../src/features/editor/durable.tsx")>()),
  useDurableText: () => ({ text: "", ready: true, setText: () => undefined })
}))
vi.mock("../src/pluginLifecycle.ts", async (original) => ({
  ...(await original<typeof import("../src/pluginLifecycle.ts")>()),
  syncClientPlugins: async () => void server.synced++
}))
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ children }: { children: string }) => createElement("a", { "data-open": "" }, children),
  useLocation: () => "/"
}))

import { ApprovalPanel } from "../src/features/chat/agent/ApprovalPanel.tsx"
import { ScriptFunctions } from "../src/features/chat/agent/ScriptFunctions.tsx"
import { SCRATCH_STALE_MS, ScriptScratch } from "../src/features/chat/agent/ScriptScratch.tsx"
import { ScriptCalls, ScriptCode, ScriptResultSection } from "../src/features/chat/agent/ScriptSteps.tsx"
import { SCRIPT_POLL_MS, scriptSections } from "../src/features/chat/agent/scripts.ts"
import { stepActions } from "../src/features/chat/agent/stepActions.ts"
import { StepRow } from "../src/features/chat/agent/Steps.tsx"
import { SubagentPanel } from "../src/features/chat/agent/SubagentPanel.tsx"
import { chatKindLooks } from "../src/features/chat/kindLooks.ts"
import { rpcConnection } from "../src/rpcConnection.ts"
import { CHANGES } from "../src/features/workshop/effects.ts"
import { StepEffects } from "../src/features/workshop/StepEffects.tsx"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** What the server holds now: each read answers from it, unless a test answers by itself. */
let held: {
  scripts: ReadonlyArray<ScriptStep>
  detail: ScriptDetail
  whole: (callId: string) => unknown
  effects: ReadonlyArray<RolloutEffect>
  steps: ReadonlyArray<Step>
  scratch: (key?: string) => unknown
  source: unknown
  broken: string | null
}
const view = { chat: { kind: "workshop" } }
/** Reads the page still waits for, of those it can give up. The server answers a given-up one all the same. */
const awaited = new Set<AbortSignal>()
const session = {
  call: async (work: (client: never) => unknown, signal?: AbortSignal) => {
    if (!signal) return run(work)
    awaited.add(signal)
    signal.addEventListener("abort", () => awaited.delete(signal))
    const result = await run(work)
    awaited.delete(signal)
    return result
  },
  subscribe: () => () => undefined,
  snapshot: () => view
} as never

let undo: Array<() => void> = []
let host: HTMLElement
let root: Root
let registry: AtomRegistry.AtomRegistry
let version: Version
let shown = 0

const flush = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    // The atoms' own scheduler is real.
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve))
  })
const show = async (...steps: ReadonlyArray<Step>) => {
  act(() =>
    root.render(
      createElement(
        RegistryContext.Provider,
        { value: registry },
        createElement(
          "ol",
          null,
          steps.map((one, index) => createElement(StepRow, { key: one.id, step: one, index, version, session }))
        )
      )
    )
  )
  await flush()
}
const find = (selector: string) => host.querySelector<HTMLElement>(selector)
const count = (selector: string) => host.querySelectorAll(selector).length
const button = (name: string) =>
  [...host.querySelectorAll("button")].find((one) => one.textContent.trim().startsWith(name))
const press = async (target: HTMLElement | null | undefined) => {
  expect(target).toBeTruthy()
  act(() => target!.click())
  await flush()
}
const unfold = () => press(find('[data-script] button[aria-expanded="false"]'))
/** The arguments and result of the script's only call. */
const unfoldCall = () => press(find('[data-script] ol button[aria-expanded="false"]'))
const reads = (tag: string) => server.asked.filter((one) => one.tag === tag).length
/** The held script and its opened form, which the server describes the same. */
const hold = (calls: ReadonlyArray<ScriptCallView>, over: Partial<ScriptStep> = {}) => {
  const summary = script({
    counts: {
      ...NONE,
      total: calls.length,
      completed: calls.filter((one) => one.outcome === "completed").length,
      open: calls.filter((one) => one.outcome === null).length,
      waiting: calls.filter((one) => one.step.status === "waiting" || one.step.subagent?.status === "waiting").length
    },
    changes: calls.flatMap((one) => one.effects).length,
    ...over
  })
  held.scripts = [summary]
  held.detail = { ...detail(calls), ...summary, ...(summary.status === "running" ? { result: null } : {}) }
}
const running = { status: "running", ms: null } as const
const open = (id: string, over: Partial<Step> = {}, rest: Partial<ScriptCallView> = {}) =>
  call(id, {
    outcome: null,
    ms: null,
    step: step({ id, tool: "create_card", label: "Create a card", title: id, status: "running", ...over }),
    ...rest
  })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  held = {
    scripts: [],
    detail: detail([]),
    whole: () => null,
    effects: [],
    steps: [],
    scratch: () => null,
    source: null,
    broken: null
  }
  server.asked = []
  server.synced = 0
  awaited.clear()
  server.answer = (tag, payload) => {
    if (held.broken === tag) throw new Error("offline")
    if (tag === "ListStepScripts") return held.scripts
    if (tag === "GetStepScript") return "callId" in payload ? held.whole(payload["callId"] as string) : held.detail
    if (tag === "GetStepScratch") return held.scratch(payload["key"] as string | undefined)
    if (tag === "GetStepFunction") return held.source
    if (tag === "ListVersionEffects") return held.effects
    if (tag === "GetRolloutSteps") return held.steps
    return undefined
  }
  undo.push(
    stepActions.register({ id: "agent.approval", order: 10, component: ApprovalPanel }),
    stepActions.register({ id: "agent.subagent", order: 20, component: SubagentPanel }),
    stepActions.register({ id: "workshop.step-effects", order: 20, component: StepEffects }),
    scriptSections.register({ id: "script.code", order: 10, component: ScriptCode }),
    scriptSections.register({ id: "script.calls", order: 20, component: ScriptCalls }),
    scriptSections.register({ id: "script.functions", order: 25, component: ScriptFunctions }),
    scriptSections.register({ id: "script.result", order: 40, component: ScriptResultSection }),
    scriptSections.register({ id: "script.scratch", order: 60, component: ScriptScratch })
  )
  if (!chatKindLooks.get("workshop")) undo.push(chatKindLooks.register({ id: "workshop", shows: [CHANGES] } as never))
  // Atoms are kept by version, so each test has its own.
  version = { id: `live-${++shown}` } as Version
  registry = AtomRegistry.make()
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  registry.dispose()
  host.remove()
  for (const dispose of undo.reverse()) dispose()
  undo = []
  vi.useRealTimers()
})

it("Show all on a call still running is asked again once it ends, whatever the first answer says later", async () => {
  const args = { text: "short…" }
  hold([open("dsjs_a", { args }, { clipped: true })], running)
  let first: (value: unknown) => void = () => undefined
  held.whole = () => new Promise((resolve) => (first = resolve))
  await show(step({ status: "running" }))
  await unfold()
  await unfoldCall()
  await press(button("Show all of it"))

  const ended = (result: string) =>
    call("dsjs_a", { clipped: true, step: step({ id: "dsjs_a", tool: "create_card", title: "dsjs_a", args, result }) })
  hold([ended("The start of the resu…")])
  held.whole = () => ({ ...held.detail, calls: [ended("The start of the result, and THE END")] })
  await show(step())
  await flush(SCRIPT_POLL_MS)
  expect(host.textContent).toContain("THE END")
  // What was read while it ran comes late, without a result.
  first({ ...held.detail, calls: [open("dsjs_a", { args: { text: "short and LATE" } })] })
  await flush()
  expect(host.textContent).toContain("THE END")
  expect(host.textContent).not.toContain("LATE")
  expect(server.asked.filter((one) => "callId" in one.payload)).toHaveLength(2)
})

it("Show all read before a call ended does not stand for its result", async () => {
  hold([open("dsjs_a", {}, { clipped: true })], running)
  held.whole = () => ({ ...held.detail, calls: [open("dsjs_a")] })
  await show(step({ status: "running" }))
  await unfold()
  await unfoldCall()
  await press(button("Show all of it"))
  expect(button("Show all of it")).toBeUndefined()

  hold([call("dsjs_a", { clipped: true, step: step({ id: "dsjs_a", title: "dsjs_a", result: "The start…" }) })])
  held.whole = () => {
    throw new Error("offline")
  }
  await show(step())
  await flush(SCRIPT_POLL_MS)
  expect(host.textContent).toContain("The start…")
  expect(host.textContent).toContain("It couldn’t be read. Try again.")
  expect(button("Show all of it")).toBeDefined()
})

it("a failed read of an opened script says so, offers no dead answer, and is tried again", async () => {
  hold([open("dsjs_a", { status: "waiting", approval })], running)
  await show(step({ status: "waiting", approval }))
  await unfold()
  expect(count("[data-approval]")).toBe(1)

  // The script ended while the calls couldn't be read.
  held.broken = "GetStepScript"
  const done = call("dsjs_a", { step: step({ id: "dsjs_a", title: "dsjs_a", result: "made" }) })
  hold([done])
  await show(step())
  await flush(SCRIPT_POLL_MS)
  expect(host.textContent).toContain("The script couldn’t be read.")
  expect(find('[data-script] [role="alert"]')).not.toBeNull()
  expect(count("[data-approval]")).toBe(0)
  // What was read before stays beside it.
  expect(host.textContent).toContain("await tools.create_card({})")

  held.broken = null
  await flush(3 * SCRIPT_POLL_MS)
  expect(host.textContent).not.toContain("couldn’t be read")
  expect(host.textContent).toContain("Two harbors")
  expect(count("[data-approval]")).toBe(0)
  // Nothing more to read.
  const before = server.asked.length
  await flush(10 * SCRIPT_POLL_MS)
  expect(server.asked).toHaveLength(before)
})

it("an answered question leaves the step at once, though the live step still shows it", async () => {
  const asked = { ...approval, toolCallId: "dsjs_a:class:library.cards" }
  hold([open("dsjs_a", { status: "waiting", approval: asked }, { answered: ["dsjs_a"] })], running)
  const live = step({ status: "waiting", approval: asked })
  await show(live)
  expect([...host.querySelectorAll("[data-approval]")].map((one) => one.getAttribute("data-approval"))).toEqual([
    asked.toolCallId
  ])
  await press(button("Allow"))
  const answer = server.asked.find((one) => one.tag === "AnswerToolApproval")!
  // The key it was asked under, not the call's.
  expect(answer.payload).toMatchObject({ toolCallId: asked.toolCallId, answer: "allow" })
  hold([open("dsjs_a", {}, { answered: ["dsjs_a", asked.toolCallId] })], running)
  await flush(SCRIPT_POLL_MS)
  await flush()
  expect(count("[data-approval]")).toBe(0)
  await unfold()
  expect(count("[data-approval]")).toBe(0)
})

it("a call's subagent has one panel, and one that waits can be answered with the script folded", async () => {
  const helper = subagent()
  hold([open("dsjs_a", { subagent: helper }), open("dsjs_b")], running)
  await show(step({ status: "running", subagent: helper }))
  expect(count("[data-subagent]")).toBe(1)
  await unfold()
  expect(count("[data-subagent]")).toBe(1)
  expect(find("ol ol [data-subagent]")).not.toBeNull()

  const { subagent: _none, ...child } = step({ id: "x", tool: "create_card", status: "waiting" })
  const asks = { ...approval, rolloutId: "helper-run", toolCallId: "x" }
  const waiting = subagent({ status: "waiting", steps: [{ ...child, approval: asks }] })
  hold([open("dsjs_a", { subagent: waiting }), open("dsjs_b")], running)
  await show(step({ status: "running", subagent: waiting }))
  await flush(SCRIPT_POLL_MS)
  expect([count("[data-subagent]"), count("[data-approval]")]).toEqual([1, 1])
  await press(find('[data-script] button[aria-expanded="true"]'))
  expect([count("[data-subagent]"), count("[data-approval]")]).toEqual([1, 1])
  expect(find("[data-script-asking]")).not.toBeNull()
  expect(find("[data-script]")!.textContent).toContain("Waiting for you")
})

it("a detached subagent is followed after the script ended, and through the script alone", async () => {
  const at = (over: Parameters<typeof subagent>[0]) =>
    call("dsjs_a", { step: step({ id: "dsjs_a", tool: "agent", subagent: subagent({ detached: true, ...over }) }) })
  hold([at({ status: "running", progress: "Read 1 of 3" })], { working: 1 })
  await show(step())
  await unfold()
  expect(host.textContent).toContain("Read 1 of 3")
  hold([at({ status: "running", progress: "Read 2 of 3" })], { working: 1 })
  await flush(SCRIPT_POLL_MS)
  expect(host.textContent).toContain("Read 2 of 3")
  hold([at({ status: "done" })])
  await flush(SCRIPT_POLL_MS)
  await flush()
  expect(find("[data-subagent]")!.getAttribute("data-subagent-status")).toBe("done")
  expect(reads("GetRolloutSteps")).toBe(0)
  const before = server.asked.length
  await flush(10 * SCRIPT_POLL_MS)
  expect(server.asked).toHaveLength(before)
})

it("Open goes from an item a later call of the script moved to the bin, on every row that made it", async () => {
  const made = effect({ outerCallId: "1" })
  const mine = call("dsjs_a", { effects: [made] })
  // A step before the script changed the same item.
  const direct = step({ id: "0", tool: "edit_card", label: "Edit a card", effectClass: "library" })
  const edited = effect({ toolCallId: "0", kind: "library.revise", title: "Edited the card" })
  held.effects = [edited, made]
  hold([mine, open("dsjs_b")], running)
  await show(direct, step({ status: "running" }))
  await unfold()
  expect(count("[data-open]")).toBe(2)

  const binned = effect({
    toolCallId: "dsjs_b",
    outerCallId: "1",
    kind: "library.delete",
    title: "Deleted the card",
    createdAt: 2
  })
  held.effects = [binned, edited, made]
  hold([mine, call("dsjs_b", { effects: [binned] })])
  await show(direct, step())
  await flush(SCRIPT_POLL_MS)
  await flush()
  expect(count("[data-effect]")).toBe(3)
  expect(count("[data-open]")).toBe(0)
})

it("a folded script that bins an item takes Open from the step that made it", async () => {
  const direct = step({ id: "0", tool: "create_card", label: "Create a card", effectClass: "library" })
  const made = effect({ toolCallId: "0" })
  held.effects = [made]
  hold([open("dsjs_b")], running)
  await show(direct, step({ status: "running" }))
  expect(count("[data-open]")).toBe(1)
  const binned = effect({ toolCallId: "dsjs_b", outerCallId: "1", kind: "library.delete" })
  held.effects = [binned, made]
  hold([call("dsjs_b", { effects: [binned] })])
  await show(direct, step())
  await flush(SCRIPT_POLL_MS)
  await flush()
  expect(count("[data-open]")).toBe(0)
  expect(reads("ListVersionEffects")).toBe(2)
})

it("a finished script reads Done, never Failed, while its record loads", async () => {
  let answer: (value: unknown) => void = () => undefined
  const usual = server.answer
  server.answer = (tag, payload) =>
    tag === "ListStepScripts" ? new Promise((resolve) => (answer = resolve)) : usual(tag, payload)
  await show(step())
  const status = () => find('[data-step="tool"] [data-step-status]')!.textContent
  expect(status()).toBe("Done")
  hold([call("dsjs_a")])
  answer(held.scripts)
  await flush()
  expect(find("[data-script]")).not.toBeNull()
  expect(status()).toBe("Done")
})

it("turning a plugin on from a script follows that call alone, and stops when it fails", async () => {
  const asks = { ...approval, plugin: { id: "synthetic" } } as unknown as typeof approval
  hold([open("dsjs_a", { status: "waiting", approval: asks })], running)
  held.whole = () => ({ ...held.detail, calls: [open("dsjs_a")] })
  await show(step({ status: "waiting", approval: asks }))
  await press(button("Turn on"))
  const follows = () => server.asked.filter((one) => one.payload["callId"] === "dsjs_a").length
  await flush(1000)
  const early = follows()
  expect(early).toBeGreaterThan(1)
  // Slower the longer it takes: five a second for a minute was 600 of them.
  expect(early).toBeLessThan(6)
  held.whole = () => ({ ...held.detail, calls: [call("dsjs_a", { outcome: "failed" })] })
  await flush(2000)
  const ended = follows()
  await flush(60_000)
  expect(follows()).toBe(ended)
  expect(server.synced).toBe(0)
  expect(reads("GetRolloutSteps") + reads("ListVersionEffects")).toBe(0)
})

it("a plugin a script turned on is loaded in this tab", async () => {
  const asks = { ...approval, plugin: { id: "synthetic" } } as unknown as typeof approval
  hold([open("dsjs_a", { status: "waiting", approval: asks })], running)
  held.whole = () => ({
    ...held.detail,
    calls: [call("dsjs_a", { effects: [effect({ kind: "plugin.enable", targetKind: "plugin" })] })]
  })
  await show(step({ status: "waiting", approval: asks }))
  await press(button("Turn on"))
  await flush(200)
  expect(server.synced).toBe(1)
})

it("several scripts of one reply are read together, and progress reads nothing", async () => {
  const other = script({ ...running, id: "s2", callId: "2" })
  hold([open("dsjs_a")], running)
  held.scripts = [...held.scripts, other]
  const rows = (progress: string, status: Step["status"] = "running") => [
    step({ status, progress }),
    step({ id: "2", status, progress })
  ]
  await show(...rows("1"))
  expect(reads("ListStepScripts")).toBe(1)
  for (const progress of ["2", "3", "4"]) await show(...rows(progress))
  expect(reads("ListStepScripts")).toBe(1)
  await flush(SCRIPT_POLL_MS)
  expect(reads("ListStepScripts")).toBe(2)
  expect(reads("GetStepScript")).toBe(0)
  held.scripts = held.scripts.map((one) => ({ ...one, status: "completed", counts: NONE }))
  await show(...rows("4", "done"))
  expect(reads("ListStepScripts")).toBe(3)
})

const SECRET = '[{"name":"Hidden harbor"}]'
/** A finished script of a run that goes on, whose scratch can be looked at. */
const keeping = (over: Partial<ScriptStep> = {}, more: Partial<ScriptDetail> = {}) => {
  hold([call("dsjs_a")], { runLive: true, scratch: true, scratchLive: true, noted: "a", ...over })
  held.detail = {
    ...held.detail,
    details: details({ scratch: scratchReport({ outcome: "committed" }) }),
    ...more
  }
}
const kept = (key?: string, text = SECRET) => ({
  bytes: 120,
  maxBytes: 16_777_216,
  entries: [
    { key: "rows", bytes: 120 },
    { key: "tides", bytes: 9 }
  ],
  value: key === undefined ? null : { key, text, truncated: false },
  reset: null
})
const showKept = async () => {
  held.scratch = (key) => kept(key)
  await show(step())
  await unfold()
  expect(reads("GetStepScratch")).toBe(0)
  await press(button("Show what’s kept now"))
  expect(host.textContent).not.toContain(SECRET)
  await press(button("rows"))
  expect(host.textContent).toContain(SECRET)
}

it("shows a kept value on request, and drops it as soon as it is reset or the run ends", async () => {
  keeping()
  await showKept()
  held.scratch = () => ({ ...kept(), entries: [], bytes: 0, reset: { reason: "permissions", keys: 2 } })
  await flush(SCRIPT_POLL_MS)
  expect(host.textContent).not.toContain(SECRET)
  expect(host.textContent).toContain("Cleared because what the agent may use was reduced. 2 keys were lost.")

  held.scratch = () => null
  await flush(SCRIPT_POLL_MS)
  expect(host.textContent).toContain("Nothing is kept any more.")
  const asked = reads("GetStepScratch")
  await flush(SCRIPT_POLL_MS)
  expect(reads("GetStepScratch")).toBe(asked)
})

it("hides kept values when the connection drops, and shows none that was asked for before", async () => {
  keeping()
  await showKept()
  let late: (value: unknown) => void = () => undefined
  held.scratch = () => new Promise((resolve) => (late = resolve))
  await flush(SCRIPT_POLL_MS)
  act(() => void window.dispatchEvent(new Event("rp:disconnected")))
  expect(host.textContent).not.toContain(SECRET)
  late(kept("rows"))
  await flush()
  expect(host.textContent).not.toContain(SECRET)
  // Connected again, only a fresh answer shows.
  held.scratch = (key) => kept(key, '"after"')
  act(() => void window.dispatchEvent(new Event("rp:connected")))
  await flush()
  expect(host.textContent).toContain('"after"')
})

it("hides kept values when no answer comes, a read fails, or another key is chosen", async () => {
  keeping()
  await showKept()
  held.scratch = () => new Promise(() => undefined)
  await flush(SCRATCH_STALE_MS)
  expect(host.textContent).not.toContain(SECRET)
  act(() => void window.dispatchEvent(new Event("rp:connected")))
  held.scratch = (key) => kept(key)
  act(() => void window.dispatchEvent(new Event("rp:connected")))
  await flush()
  expect(host.textContent).toContain(SECRET)
  held.scratch = () => new Promise(() => undefined)
  await flush(SCRATCH_STALE_MS - 1000)
  await press(button("tides"))
  expect(host.textContent).not.toContain(SECRET)
  // Back at once: neither its old value, nor the keys for longer than they were good for.
  await press(button("rows"))
  expect(host.textContent).not.toContain(SECRET)
  expect(button("rows")).toBeDefined()
  await flush(1000)
  expect(button("rows")).toBeUndefined()
  held.scratch = (key) => kept(key)
  act(() => void window.dispatchEvent(new Event("rp:connected")))
  await flush()
  expect(host.textContent).toContain(SECRET)
  held.broken = "GetStepScratch"
  await flush(SCRIPT_POLL_MS)
  expect(host.textContent).not.toContain(SECRET)
  expect(host.textContent).toContain("It couldn’t be read. Trying again…")
})

/** The answers to kept-value reads, given when the test says. */
const slowly = () => {
  const answers: Array<(value: unknown) => void> = []
  held.scratch = () => new Promise((resolve) => answers.push(resolve))
  return answers
}

it("a kept value is shown for five seconds from when it was asked for, however late it comes", async () => {
  keeping()
  await showKept()
  const answers = slowly()
  await flush(SCRIPT_POLL_MS)
  // Within its time, but most of that is gone.
  await flush(SCRATCH_STALE_MS - 1000)
  answers[0]!(kept("rows", '"slow"'))
  await flush()
  expect(host.textContent).toContain('"slow"')
  await flush(999)
  expect(host.textContent).toContain('"slow"')
  await flush(1)
  expect(host.textContent).not.toContain('"slow"')
})

it("an answer after its time never shows, not even one from before a reset for a key set again", async () => {
  keeping()
  await showKept()
  const answers = slowly()
  await flush(SCRIPT_POLL_MS)
  expect(answers).toHaveLength(1)
  await flush(SCRATCH_STALE_MS)
  expect(host.textContent).toContain("It couldn’t be read. Trying again…")
  // The store was cleared since, and the same key set again.
  answers[0]!(kept("rows", '"before the reset"'))
  await flush()
  expect(host.textContent).not.toContain("before the reset")
  await flush(3 * SCRIPT_POLL_MS)
  expect(answers).toHaveLength(2)
  answers[1]!({ ...kept("rows", '"set again"'), reset: { reason: "permissions", keys: 2 } })
  await flush()
  expect(host.textContent).toContain('"set again"')

  // A minute late, after the computer slept and before any timer noticed.
  await flush(SCRIPT_POLL_MS)
  vi.setSystemTime(Date.now() + 60_000)
  answers[2]!(kept("rows", '"a minute old"'))
  await flush()
  expect(host.textContent).not.toContain("a minute old")
})

it("reads that never end are given up and asked again, one at a time, only while seen and connected", async () => {
  keeping()
  await showKept()
  const answers = slowly()
  for (let i = 0; i < 30; i++) {
    await flush(1000)
    expect(awaited.size).toBeLessThan(2)
  }
  const tried = answers.length
  expect(tried).toBeGreaterThan(2)
  expect(tried).toBeLessThan(6)

  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true)
  act(() => void document.dispatchEvent(new Event("visibilitychange")))
  expect(awaited.size).toBe(0)
  await flush(30_000)
  expect(answers).toHaveLength(tried)
  // Seen again without a connection.
  rpcConnection.onDisconnect()
  hidden.mockReturnValue(false)
  act(() => void document.dispatchEvent(new Event("visibilitychange")))
  await flush(30_000)
  expect(answers).toHaveLength(tried)
  rpcConnection.onConnect()
  act(() => void window.dispatchEvent(new Event("rp:connected")))
  await flush()
  expect(answers).toHaveLength(tried + 1)
  hidden.mockRestore()

  // Folded, nothing is waited for or asked.
  await press(button("Hide what’s kept now"))
  expect(awaited.size).toBe(0)
  answers.at(-1)!(kept("rows"))
  await flush(30_000)
  expect(answers).toHaveLength(tried + 1)
  expect(host.textContent).not.toContain(SECRET)
})

it("choosing another key gives up the read before it, and shows nothing that one answers", async () => {
  keeping()
  await showKept()
  const answers = slowly()
  await press(button("tides"))
  await press(button("rows"))
  await press(button("tides"))
  expect(answers).toHaveLength(3)
  expect(awaited.size).toBe(1)
  answers[1]!(kept("rows", '"late rows"'))
  answers[0]!(kept("tides", '"first tides"'))
  await flush()
  expect(host.textContent).not.toMatch(/late rows|first tides/)
  answers[2]!(kept("tides", '"last tides"'))
  await flush()
  expect(host.textContent).toContain('"last tides"')
})

it("stops offering what is kept once its stage is over, though its run goes on and nothing else changed", async () => {
  keeping()
  await show(step())
  await unfold()
  expect(button("Show what’s kept now")).toBeDefined()
  keeping({ scratchLive: false })
  await flush(SCRIPT_POLL_MS)
  await flush()
  expect(button("Show what’s kept now")).toBeUndefined()
  expect(reads("GetStepScratch")).toBe(0)
})

it("reads the script again when what it kept turns out to be gone", async () => {
  keeping()
  await showKept()
  const before = reads("GetStepScript")
  held.scratch = () => null
  held.detail = { ...held.detail, scratchLive: false }
  // Before the list is read again.
  act(() => void window.dispatchEvent(new Event("rp:connected")))
  await flush()
  await flush()
  expect(reads("GetStepScript")).toBe(before + 1)
  expect(button("Hide what’s kept now")).toBeUndefined()
  expect(host.textContent).toContain("Nothing is kept any more.")
})

it("follows an open script's scratch after its end, and just past its run's", async () => {
  keeping({}, { details: details({ scratch: scratchReport() }) })
  await show(step())
  await flush(SCRIPT_POLL_MS)
  // Folded, a finished script is read once.
  expect(reads("ListStepScripts")).toBe(1)
  await unfold()
  expect(host.textContent).toContain("Its changes aren’t kept yet.")
  const opened = reads("GetStepScript")
  await flush(SCRIPT_POLL_MS)
  // The list is read again; the script only once something in it changed.
  expect(reads("GetStepScript")).toBe(opened)
  keeping({ noted: "b" })
  await flush(SCRIPT_POLL_MS)
  expect(host.textContent).toContain("Its changes were kept.")

  keeping({ noted: "b", runLive: false, scratchLive: false })
  await flush(SCRIPT_POLL_MS)
  expect(button("Show what’s kept now")).toBeUndefined()
  // The reset is recorded a moment later.
  const over = details({
    scratch: scratchReport({ outcome: "committed" }),
    scratchResets: [{ reason: "ended", keys: 1, at: 2 }]
  })
  keeping({ noted: "c", runLive: false, scratchLive: false }, { details: over })
  await flush(SCRIPT_POLL_MS)
  await flush()
  expect(host.textContent).toContain("Cleared because the agent finished. 1 key was lost.")
  await flush(SCRIPT_POLL_MS)
  await flush(SCRIPT_POLL_MS)
  const done = reads("ListStepScripts")
  await flush(4 * SCRIPT_POLL_MS)
  expect(reads("ListStepScripts")).toBe(done)
})

it("reads a function's code only when it is opened, by the frame that ran it", async () => {
  hold([call("dsjs_a")])
  held.detail = { ...held.detail, details: details({ functions: [use(0, "check"), use(1, "check")] }) }
  held.source = {
    revisionId: "check-r1",
    createdAt: 1,
    definition: { name: "check", description: "Rolls", parameters: { type: "object" }, body: "return 41" }
  }
  await show(step())
  await unfold()
  expect(reads("GetStepFunction")).toBe(0)
  const second = find('[data-function-frame="1"] details') as HTMLDetailsElement
  await act(async () => {
    second.open = true
    second.dispatchEvent(new Event("toggle"))
  })
  await flush()
  expect(host.textContent).toContain("return 41")
  expect(server.asked.find((one) => one.tag === "GetStepFunction")!.payload["frame"]).toBe(1)
})
