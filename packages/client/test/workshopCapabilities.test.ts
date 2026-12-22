// @vitest-environment jsdom
// What the assistant may do, read for the branch a page shows (spec/JAVASCRIPT.md §9): two pages of
// one workshop on different branches keep different rows, and a grant names the branch it was made
// on. The real chip and readers, on a synthetic server.
import type { ChatId, ForkId } from "@dreamspan/shared/chat.ts"
import type { WorkshopCapability } from "@dreamspan/shared/workshopApi.ts"
import { RegistryProvider } from "@effect/atom-react"
import { act, createElement, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { ChatSession } from "../src/features/chat/session.ts"
import { settle } from "./support/page.ts"

type Call = readonly [tag: string, payload: Record<string, unknown>]
const server = vi.hoisted(() => ({ reads: [] as Array<Call>, writes: [] as Array<Call>, rows: {} as object }))
vi.mock("../src/rpc.ts", async () => {
  const { Effect } = await import("effect")
  const { Atom } = await import("effect/reactivity")
  return {
    AppClient: {
      query: (tag: string, payload: Record<string, unknown>) =>
        Atom.make(
          Effect.suspend(() => {
            server.reads.push([tag, payload])
            const rows = (server.rows as Record<string, unknown>)[String(payload?.["forkId"])]
            return tag === "ListWorkshopCapabilities" && rows ? Effect.succeed(rows) : Effect.never
          })
        ),
      runtime: Atom.make(Effect.never)
    }
  }
})
vi.mock("../src/actions.tsx", () => ({
  ErrorAlert: () => null,
  useAction: () => ({
    pending: false,
    error: null,
    run: async (write: (client: (...call: Call) => void) => void) => {
      write((...call) => void server.writes.push(call))
      return { ok: true }
    }
  })
}))

const { CapabilityChip } = await import("../src/features/workshop/CapabilityChip.tsx")
const { capabilitiesAtom, useCapabilities } = await import("../src/features/workshop/capabilities.ts")
const { useWorkshopSubagentSlot } = await import("../src/features/workshop/subagentModels.ts")
const { TooltipProvider } = await import("../src/ui/Tooltip.tsx")

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const row = (id: string, mode: "off" | "ask" | "allow"): WorkshopCapability => ({
  id,
  order: 0,
  label: `Synthetic ${id}`,
  explanation: "Synthetic.",
  mode,
  defaultMode: "ask",
  modes: ["off", "ask", "allow"],
  chosen: false
})
const chat = "synthetic-workshop" as ChatId
const [one, two] = ["fork-one", "fork-two"] as [ForkId, ForkId]

/** A page of the workshop: `show` moves it to another branch, `context` says its next context changed. */
const page = (forkId: ForkId | null, loading = false) => {
  let view = { forkId, loading, cast: {} }
  const listeners = new Set<() => void>()
  const contexts = new Set<(initial: boolean) => void>()
  const on =
    <A>(set: Set<A>) =>
    (listener: A) => {
      set.add(listener)
      return () => void set.delete(listener)
    }
  return {
    session: {
      chatId: chat,
      startedAt: 0,
      subscribe: on(listeners),
      subscribeContext: on(contexts),
      snapshot: () => view
    } as unknown as ChatSession,
    show: (next: ForkId) =>
      act(async () => {
        view = { ...view, forkId: next, loading: false }
        for (const listener of listeners) listener()
      }),
    context: () => act(async () => contexts.forEach((listener) => listener(false)))
  }
}
const Chip = CapabilityChip as unknown as (props: { session: ChatSession }) => ReactElement
const Subagents = ({ session }: { session: ChatSession }) =>
  createElement("output", null, `subagents ${useWorkshopSubagentSlot(session, true).allowed}`)
const Other = ({ session }: { session: ChatSession }) => {
  const { result } = useCapabilities(session)
  return createElement("output", null, result._tag)
}

let host: HTMLElement
let root: Root
const render = async (...pages: ReadonlyArray<readonly [string, ReactElement]>) => {
  await act(async () =>
    root.render(
      createElement(
        RegistryProvider,
        null,
        createElement(
          TooltipProvider,
          null,
          pages.map(([key, element]) => createElement("section", { key, id: key }, element))
        )
      )
    )
  )
  await settle(20)
}
const chip = (id: string) => host.querySelector<HTMLElement>(`#${id} [aria-label^="What the assistant may do"]`)
const said = (id: string) => chip(id)?.getAttribute("aria-label")
const reads = () => server.reads.filter(([tag]) => tag === "ListWorkshopCapabilities").map(([, payload]) => payload)

beforeEach(() => {
  server.reads = []
  server.writes = []
  server.rows = {
    [one]: [row("library.functions", "ask"), row("subagents", "allow")],
    [two]: [row("subagents", "off")]
  }
  host = document.body.appendChild(document.createElement("div"))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

it("keeps one read for each branch, the same for whoever asks", () => {
  expect(capabilitiesAtom(chat, one)).toBe(capabilitiesAtom(chat, one))
  expect(capabilitiesAtom(chat, one)).not.toBe(capabilitiesAtom(chat, two))
  expect(capabilitiesAtom(chat, null)).not.toBe(capabilitiesAtom(chat, one))
})

it("shows each page its own branch's rows, and reads them again as that branch changes", async () => {
  const [left, right] = [page(one), page(two)]
  await render(
    ["left", createElement(Chip, left)],
    ["right", createElement(Chip, right)],
    ["models", createElement(Subagents, left)],
    ["others", createElement(Subagents, right)]
  )
  expect(said("left")).toBe("What the assistant may do: 1 allowed, 1 asking first")
  expect(said("right")).toBe("What the assistant may do: 0 allowed, 1 off")
  expect(host.querySelector("#models")!.textContent).toBe("subagents true")
  expect(host.querySelector("#others")!.textContent).toBe("subagents false")
  // One read a branch, whatever reads it.
  expect(reads()).toEqual([
    { chatId: chat, forkId: one },
    { chatId: chat, forkId: two }
  ])

  // A change on the right's branch is read there alone.
  server.rows = { ...server.rows, [two]: [row("library.functions", "ask")] }
  await right.context()
  await settle(20)
  expect(reads().slice(2)).toEqual([{ chatId: chat, forkId: two }])
  expect(said("right")).toBe("What the assistant may do: 0 allowed, 1 asking first")

  await right.show(one)
  await settle(20)
  expect(said("right")).toBe(said("left"))
})

it("waits for a page's branch instead of showing the current one's", async () => {
  const opening = page(null, true)
  await render(["other", createElement(Other, opening)])
  expect(reads()).toEqual([])
  expect(host.textContent).toBe("Initial")
  await opening.show(two)
  await settle(20)
  expect(reads()).toEqual([{ chatId: chat, forkId: two }])
  expect(host.textContent).toBe("Success")
})

it("grants on the branch whose row was pressed", async () => {
  await render(["left", createElement(Chip, page(one))])
  await act(async () => chip("left")!.click())
  await settle(20)
  const choice = () =>
    [...document.querySelectorAll<HTMLElement>('[data-capability="library.functions"] *')].find(
      (el) => el.children.length === 0 && el.textContent === "Allowed"
    )
  expect(choice()).toBeDefined()
  await act(async () => choice()!.click())
  await settle(20)
  expect(server.writes).toEqual([
    ["SetWorkshopGrant", { chatId: chat, forkId: one, capability: "library.functions", mode: "allow" }]
  ])
})
