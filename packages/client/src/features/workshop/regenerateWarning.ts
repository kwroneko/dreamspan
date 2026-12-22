// The regenerate warning (spec/WORKSHOP.md §3.6): a new version of a workshop reply, by Regenerate,
// a swipe or carrying on from one of its steps, doesn't undo what its run changed outside the chat,
// and the assistant may make the same changes again. The guard registered in `replyGuards` asks
// here; the one host in `appTools` (RegenerateWarning.tsx) reads the reply's changes and, when any
// still stand, asks in a dialog, so the asking survives the menu that asked closing.
import { useSyncExternalStore } from "react"
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { ReplyGuardRequest } from "../chat/replyGuards.ts"
import { kindShows } from "../chat/kindLooks.ts"
import { CHANGES } from "./effects.ts"
import { outstanding, type RolloutEffect } from "./effects.ts"
import type { CallResult } from "../editor/caller.ts"

export interface WarningRequest {
  readonly id: number
  readonly request: ReplyGuardRequest
  readonly settle: (go: boolean) => void
}

let current: WarningRequest | null = null
let next = 1
const listeners = new Set<() => void>()
const notify = () => {
  for (const listener of listeners) listener()
}

/**
 * What a new version does and doesn't do (spec/WORKSHOP.md §3.4, §3.6, W5's merged rules): it
 * keeps the reply's own calls (before the step it carries on from) and their changes, undoes
 * nothing, and the run may make the later changes again.
 */
export const warningText = (action: "regenerate" | "resume-step") =>
  action === "regenerate"
    ? "A new swipe runs the assistant’s work again from the start. These changes stay in place, and the assistant may make them again."
    : "Made from this step on, or by the replies its run wrote after this one. Carrying on keeps the steps before it and their changes and undoes none of these, but the assistant may make them again."

/**
 * A step resume retains the preceding calls and, when editing a result, the call itself.
 */
export const keptCalls = (steps: ReadonlyArray<RolloutStep>, request: ReplyGuardRequest) =>
  new Set(
    steps
      .slice(0, request.fromStep ? request.fromStep.index + (request.fromStep.keepsCall ? 1 : 0) : 0)
      .flatMap((step) => (step.kind === "tool" ? [step.id] : []))
  )

/** A failed read cannot prove there were no changes, or which calls regeneration retains. */
export const warningEffects = (
  request: ReplyGuardRequest,
  effects: CallResult<ReadonlyArray<RolloutEffect>>,
  steps: CallResult<ReadonlyArray<RolloutStep>>
): CallResult<ReadonlyArray<RolloutEffect>> => {
  if (!effects.ok) return effects
  const left = outstanding(effects.value)
  if (left.length === 0) return { ok: true, value: [] }
  if (!request.fromStep) return { ok: true, value: left }
  if (!steps.ok) return steps
  const kept = keptCalls(steps.value, request)
  // A subagent's changes go or stay with the `agent` call that started it (spec/SUBAGENTS.md §8),
  // and a script's, with all its calls started, with the `run_js` step.
  return {
    ok: true,
    value: left.filter((effect) => !kept.has(effect.outerCallId ?? effect.subagent?.callId ?? effect.toolCallId))
  }
}

/** The changes as the warning lists them: the reply's own, then each subagent's under its handle. */
export const warningGroups = (effects: ReadonlyArray<RolloutEffect>) => {
  const groups = new Map<string | null, Array<RolloutEffect>>()
  for (const effect of effects) {
    const handle = effect.subagent?.handle ?? null
    const group = groups.get(handle)
    if (group) group.push(effect)
    else groups.set(handle, [effect])
  }
  return [...groups]
    .sort(([a], [b]) => (a === null ? -1 : b === null ? 1 : a.localeCompare(b, undefined, { numeric: true })))
    .map(([handle, effects]) => ({ handle, effects }))
}

/** "This reply's subagent research-2 made 3 changes." */
export const subagentLine = (handle: string, count: number) =>
  `This reply's subagent ${handle} made ${count === 1 ? "1 change" : `${count} changes`}:`

/** Whether a request can need the warning: a reply that made tool calls, in a kind with changes. */
export const mayWarn = (request: ReplyGuardRequest) =>
  request.hasSteps && (request.kind === undefined || kindShows(request.kind, CHANGES))

/** Asks the host; resolves whether the new version goes ahead. */
export const askBeforeReply = (request: ReplyGuardRequest): Promise<boolean> => {
  if (!mayWarn(request)) return Promise.resolve(true)
  // A second ask while one is open cancels the first.
  current?.settle(false)
  return new Promise<boolean>((resolve) => {
    const id = next++
    current = {
      id,
      request,
      settle: (go) => {
        if (current?.id === id) {
          current = null
          notify()
        }
        resolve(go)
      }
    }
    notify()
  })
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const useWarningRequest = () => useSyncExternalStore(subscribe, () => current)
