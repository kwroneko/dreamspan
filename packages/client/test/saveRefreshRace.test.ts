// Committing a revision (e.g. a chat's author's note) triggers both library invalidation and a
// chat State refresh; a concurrent refresh starting while commit's own OpenEditor is in flight
// must not make commit return with stale dirty drafts still active, and an older OpenEditor
// finishing late must not overwrite a newer snapshot.
import { Effect } from "effect"
import { expect, it, vi } from "vitest"
import { textField } from "@dreamspan/shared/editing.ts"
import { Draft, DraftKey } from "@dreamspan/shared/drafts.ts"
vi.hoisted(() => {
  const target = new EventTarget()
  vi.stubGlobal("window", target)
  vi.stubGlobal("location", { protocol: "http:", host: "localhost" })
})
vi.mock("../src/features/editor/backup.ts", async (original) => ({
  ...(await original<typeof import("../src/features/editor/backup.ts")>()),
  copiesOf: async () => [],
  keepCopy: async () => {},
  dropCopy: async () => {}
}))
import type { Caller } from "../src/features/editor/caller.ts"
import { EditorStore } from "../src/features/editor/store.ts"
import { notifyLibraryChange } from "../src/libraryChanges.ts"
import { UnsavedTracker } from "../src/ui/UnsavedChanges.tsx"

const deferred = <A>() => {
  let resolve!: (value: A) => void
  const promise = new Promise<A>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const makeDraft = (content: string, status: "active" | "committed", rowVersion: number) =>
  new Draft({
    id: "draft-1",
    key: new DraftKey({ targetKind: "entity_field", targetId: "note-ref/fork-1", field: textField(["content"]) }),
    content,
    status,
    rowVersion,
    clearedVersion: 0,
    session: status === "committed" ? 2 : 1,
    baseRevision: "rev-1",
    createdAt: 1,
    updatedAt: 1,
    historyLength: 1,
    recovered: 0,
    displaced: null
  })

const env = { setTimer: () => 0, clearTimer: () => {}, now: () => 1, keepalive: async () => false }

it("commit still applies its post-commit snapshot when a chat State refresh starts mid-flight", async () => {
  let committed = false
  let openCalls = 0
  const postCommitOpens: Array<ReturnType<typeof deferred<unknown>>> = []

  const snapshot = () => ({
    ref: {
      id: "note-ref",
      kind: "note",
      headRevisionId: committed ? "rev-2" : "rev-1",
      label: "Author's Note",
      rowVersion: 1
    },
    doc: { title: "Author's Note", content: committed ? "Updated note" : "Original note" },
    drafts: [makeDraft("Updated note", committed ? "committed" : "active", committed ? 2 : 1)],
    chatNote: { scope: "fork-1", otherBranches: false }
  })

  const call = (async (
    use: (client: (tag: string) => Effect.Effect<unknown>) => Effect.Effect<unknown>,
    invalidates: ReadonlyArray<string> = []
  ) => {
    const value = await Effect.runPromise(
      use((tag) => {
        if (tag === "CommitEditorDrafts") {
          committed = true
          return Effect.succeed({ ref: snapshot().ref, followers: [], setAside: [], recovered: 0, recoveredFields: [] })
        }
        if (tag === "OpenEditor") {
          openCalls++
          if (!committed) return Effect.succeed(snapshot())
          const gate = deferred<unknown>()
          postCommitOpens.push(gate)
          return Effect.promise(() => gate.promise)
        }
        return Effect.die(`unexpected ${tag}`)
      })
    )
    if (invalidates.length > 0) notifyLibraryChange(invalidates)
    return { ok: true, value }
  }) as unknown as Caller

  const store = new EditorStore("note-ref" as never, "synthetic", call, env, {
    chatId: "chat-1" as never,
    forkId: "fork-1" as never,
    slotId: null
  })
  await store.load()
  const tracker = new UnsavedTracker()
  tracker.add("note", store.unsavedSource)
  expect(store.state().dirty).toBe(1)
  expect(openCalls).toBe(1)

  const commitPromise = store.commit(null)
  // Wait for commit's own post-commit OpenEditor to be in flight.
  await vi.waitFor(() => expect(postCommitOpens).toHaveLength(1))
  // Own write must not launch a redundant self-recheck OpenEditor alongside commit's refresh.
  expect(openCalls).toBe(2)

  // Simulate the chat's State event arriving and calling refreshOpenEditors() while commit's refresh is in flight.
  const stateRefreshPromise = store.refresh()
  await vi.waitFor(() => expect(postCommitOpens).toHaveLength(2))

  // Commit's OpenEditor completes before the State-triggered OpenEditor.
  postCommitOpens[0]!.resolve(snapshot())
  const result = await commitPromise
  expect(result.ok).toBe(true)
  // Save button must already be clean (dirty === 0), not stuck active waiting on the newer refresh.
  expect(store.state().dirty).toBe(0)
  expect(tracker.snapshot().has("note")).toBe(false)

  // The State-triggered refresh finishes afterwards and keeps the store clean.
  postCommitOpens[1]!.resolve(snapshot())
  await stateRefreshPromise
  expect(store.state().dirty).toBe(0)
  tracker.dispose()
})

it("a slower pre-commit OpenEditor finishing after a newer post-commit refresh does not restore stale dirty state", async () => {
  let committed = false
  const pendingOpens: Array<ReturnType<typeof deferred<unknown>>> = []

  const snapshot = (isCommitted: boolean) => ({
    ref: {
      id: "note-ref",
      kind: "note",
      headRevisionId: isCommitted ? "rev-2" : "rev-1",
      label: "Author's Note",
      rowVersion: 1
    },
    doc: { title: "Author's Note", content: isCommitted ? "Updated note" : "Original note" },
    drafts: [makeDraft("Updated note", isCommitted ? "committed" : "active", isCommitted ? 2 : 1)],
    chatNote: { scope: "fork-1", otherBranches: false }
  })

  let initial = true
  const call = (async (use: (client: (tag: string) => Effect.Effect<unknown>) => Effect.Effect<unknown>) => {
    const value = await Effect.runPromise(
      use((tag) => {
        if (tag === "CommitEditorDrafts") {
          committed = true
          return Effect.succeed({
            ref: snapshot(true).ref,
            followers: [],
            setAside: [],
            recovered: 0,
            recoveredFields: []
          })
        }
        if (tag === "OpenEditor") {
          if (initial) {
            initial = false
            return Effect.succeed(snapshot(false))
          }
          const gate = deferred<unknown>()
          pendingOpens.push(gate)
          return Effect.promise(() => gate.promise)
        }
        return Effect.die(`unexpected ${tag}`)
      })
    )
    return { ok: true, value }
  }) as unknown as Caller

  const store = new EditorStore("note-ref" as never, "synthetic", call, env, {
    chatId: "chat-1" as never,
    forkId: "fork-1" as never,
    slotId: null
  })
  await store.load()
  expect(store.state().dirty).toBe(1)

  // A pre-commit refresh starts before commit.
  const staleRefresh = store.refresh()
  await vi.waitFor(() => expect(pendingOpens).toHaveLength(1))

  // Commit runs and starts a post-commit refresh.
  const commitPromise = store.commit(null)
  await vi.waitFor(() => expect(pendingOpens).toHaveLength(2))
  expect(committed).toBe(true)

  // Post-commit refresh finishes first.
  pendingOpens[1]!.resolve(snapshot(true))
  await commitPromise
  expect(store.state().dirty).toBe(0)

  // Slower pre-commit refresh finishes late; must NOT overwrite the newer post-commit state.
  pendingOpens[0]!.resolve(snapshot(false))
  await staleRefresh
  expect(store.state().dirty).toBe(0)
})
