// Functions just made from a new one's boxes. What was written to test a new function is kept under
// one key for each place, which the next new function there has too: creating one says whose it is
// now, and the Test section (FunctionFixtures.tsx) moves it there before anyone types under either
// key. Kept for this tab, across a reload, until it's moved.
import { useContext, useSyncExternalStore } from "react"
import { SessionContext } from "../../session.ts"
import type { FunctionTestProps } from "./testing.ts"

type Target = FunctionTestProps["target"]

/** The branch, or the library. */
export const placeOf = (target: Target) =>
  target.kind === "branch" ? `${target.chatId}:${target.forkId ?? ""}` : "library"

interface Created {
  readonly userId: string
  /** Where it was made; in the library, with the function's own id. */
  readonly target: Target
  readonly name: string
}
export interface CreatedFunction extends Created {
  /** `by`: which section is moving its test. Another one waits: two would write over each other. */
  readonly test: { readonly at: "waiting" | "failed" } | { readonly at: "moving"; readonly by: symbol }
}

const STORAGE = "dreamspan.createdFunctions"
const WAITING = { at: "waiting" } as const
const listeners = new Set<() => void>()
let list: ReadonlyArray<CreatedFunction> = (() => {
  try {
    const kept = JSON.parse(sessionStorage.getItem(STORAGE) ?? "[]") as ReadonlyArray<Created>
    return kept.map((one) => ({ ...one, test: WAITING }))
  } catch {
    return []
  }
})()
const put = (next: ReadonlyArray<CreatedFunction>) => {
  list = next
  try {
    if (next.length === 0) sessionStorage.removeItem(STORAGE)
    else sessionStorage.setItem(STORAGE, JSON.stringify(next.map(({ test: _, ...one }) => one)))
  } catch {
    // The list in memory still works without browser storage.
  }
  listeners.forEach((listener) => listener())
}

const is = (one: Created) => (other: Created) =>
  other.userId === one.userId && placeOf(other.target) === placeOf(one.target)
const setTest = (one: CreatedFunction, test: CreatedFunction["test"]) =>
  put(list.map((other) => (is(one)(other) ? { ...other, test } : other)))

/** Whether the caller is the one to move it now. */
export const startMoving = (one: CreatedFunction, by: symbol) => {
  if (list.find(is(one))?.test.at !== "waiting") return false
  setTest(one, { at: "moving", by })
  return true
}
export const stopMoving = (one: CreatedFunction, moved: boolean) =>
  moved ? put(list.filter((other) => !is(one)(other))) : setTest(one, { at: "failed" })
export const moveAgain = (one: CreatedFunction) => setTest(one, WAITING)

const useUserId = () => useContext(SessionContext)?.user.id ?? ""

/** For the editor of a new function: call it once the function is made, before anything else opens. */
export function useFunctionCreated() {
  const userId = useUserId()
  return (target: Target, name: string) => {
    const made: CreatedFunction = { userId, target, name, test: WAITING }
    // One made before it, whose test hasn't moved yet: nothing could be written since, so it's that one's.
    if (!list.some(is(made))) put([...list, made])
  }
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}
const snapshot = () => list
/** This user's, whose tests are still to be moved. */
export function useCreatedFunctions() {
  const userId = useUserId()
  return useSyncExternalStore(subscribe, snapshot).filter((one) => one.userId === userId)
}
