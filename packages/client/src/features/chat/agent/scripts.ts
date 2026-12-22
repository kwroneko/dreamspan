// The scripts behind `run_js` steps (spec/JAVASCRIPT.md §7): reading them, which one a step is, and
// what its row says. Apart from React's parts, so it's tested on its own. Nothing is read until a
// script's row is on screen, which is inside an open Steps panel.
import type { RolloutStep, SubagentRow } from "@dreamspan/shared/agent.ts"
import type { ScriptDetails } from "@dreamspan/shared/scriptDetails.ts"
import { asksOf, type ScriptOutcome } from "@dreamspan/shared/scriptJournal.ts"
import type { ScriptCallView, ScriptDetail, ScriptStep } from "@dreamspan/shared/scriptSteps.ts"
import type { Version } from "@dreamspan/shared/chat.ts"
import { Atom } from "effect/reactivity"
import { createContext, useSyncExternalStore, type ComponentType } from "react"
import { makeRegistry } from "../../../registry.ts"
import { AppClient } from "../../../rpc.ts"
import type { ChatSession } from "../session.ts"
import { durationText } from "./steps.ts"

type ToolStep = Extract<RolloutStep, { kind: "tool" }>

/** Reactivity key of every script read: an answer given in one reads it again at once. */
export const SCRIPTS_KEY = "step-scripts"

/** How often a script still running is read again: its own events carry only the outer step. */
export const SCRIPT_POLL_MS = 1500

/** The scripts of one version's runs, without their code or calls. */
export const versionScriptsAtom = Atom.family((versionId: string) =>
  AppClient.query("ListStepScripts", { versionId: versionId as Version["id"] }, { reactivityKeys: [SCRIPTS_KEY] })
)

/** One script opened, by "version script". An undo anywhere in the app reads its changes again. */
export const scriptDetailAtom = Atom.family((key: string) => {
  const [versionId, scriptId] = key.split(" ") as [Version["id"], string]
  return AppClient.query("GetStepScript", { versionId, scriptId }, { reactivityKeys: [SCRIPTS_KEY, "rollout-effects"] })
})

/** The subagent's run the steps inside belong to; null: the reply's own. Its call ids are its own. */
export const StepRunContext = createContext<string | null>(null)

/**
 * The script a step is. Providers number calls, so stages, background runs and subagents may use
 * one id: the step's stage or subagent decides, and only a run without stages answers for a stage.
 */
export const scriptOf = (scripts: ReadonlyArray<ScriptStep>, step: ToolStep, subagent: string | null) => {
  const same = scripts.filter(
    (script) => script.callId === step.id && (subagent === null ? !script.subagent : script.rolloutId === subagent)
  )
  const stage = step.stage?.id ?? null
  return same.find((script) => script.stageId === stage) ?? same.find((script) => script.stageId === null) ?? null
}

/** "340 ms", "14 s", "2 min 5 s". */
export const tookText = (ms: number) => (ms < 1000 ? `${ms} ms` : durationText(ms))

/** What a call's end is called where a direct step would only say failed. */
export const outcomeText: Record<ScriptOutcome, string> = {
  completed: "Done",
  failed: "Failed",
  refused: "Refused",
  cancelled: "Not done",
  unknown: "May have happened"
}

const plural = (n: number, one: string) => (n === 1 ? `1 ${one}` : `${n} ${one}s`)

/** "5 calls · 1 failed · 1 may have happened · 2 s": every way its calls ended, apart from done. */
export const scriptFacts = ({ counts, ms }: ScriptStep) =>
  [
    counts.total === 0 ? "no calls" : plural(counts.total, "call"),
    ...(["failed", "refused", "cancelled", "unknown"] as const).flatMap((outcome) =>
      counts[outcome] === 0 ? [] : [`${counts[outcome]} ${outcomeText[outcome].toLowerCase()}`]
    ),
    ...(ms === null ? [] : [tookText(ms)])
  ].join(" · ")

/** How the script itself ended; null while it runs. */
export const scriptEnd = (status: ScriptStep["status"]): { readonly text: string; readonly done: boolean } | null =>
  status === "running"
    ? null
    : {
        done: status === "completed",
        text: { completed: "Done", failed: "Failed", stopped: "Stopped", interrupted: "Interrupted" }[status]
      }

/**
 * Changes whenever a call was made, asked or ended, or anything recorded beside the calls did, also
 * after the script's end, and when its stage's scratch goes, which may leave no record. An open
 * script is read again only then.
 */
export const scriptStamp = ({ id, status, counts, working, runLive, scratchLive, noted }: ScriptStep) =>
  [id, status, counts.total, counts.open, counts.waiting, working, runLive, scratchLive, noted].join(":")

type FunctionUse = ScriptDetails["functions"][number]

/** The names from the script's own code down to a frame: "check", "roll". */
export const framePath = (functions: ReadonlyArray<FunctionUse>, frame: number): ReadonlyArray<string> => {
  const names: Array<string> = []
  const byFrame = new Map(functions.map((use) => [use.frame, use]))
  // A caller always has an earlier frame, so this ends.
  for (let use = byFrame.get(frame); use; use = use.parent === null ? undefined : byFrame.get(use.parent))
    names.unshift(use.name)
  return names
}

/** The frame whose code made a call; undefined: the script's own code did. */
export const callerOf = (functions: ReadonlyArray<FunctionUse>, callId: string) =>
  functions.find((use) => use.callIds.includes(callId))?.frame

/** Function calls by caller, and all of them with each caller before what it called. */
export const functionTree = (functions: ReadonlyArray<FunctionUse>) => {
  const under = new Map<number | null, Array<FunctionUse>>()
  for (const use of functions) {
    const siblings = under.get(use.parent)
    if (siblings) siblings.push(use)
    else under.set(use.parent, [use])
  }
  const walk = (parent: number | null): ReadonlyArray<FunctionUse> =>
    (under.get(parent) ?? []).flatMap((use) => [use, ...walk(use.frame)])
  return { under, order: walk(null) }
}

/** "Roll dice (3), Search the library", the first few kinds. */
export const listed = (labels: ReadonlyArray<string>, most = 5) => {
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  const shown = [...counts].slice(0, most).map(([label, count]) => (count === 1 ? label : `${label} (${count})`))
  return [...shown, ...(counts.size > most ? [`${counts.size - most} more`] : [])].join(", ")
}

const soon = new Set<string>()
/** Several rows that want the same thing read again at once ask for it once. */
export const readSoon = (key: string, refresh: () => void) => {
  if (soon.has(key)) return
  soon.add(key)
  queueMicrotask(() => {
    soon.delete(key)
    refresh()
  })
}

/** Whether a subagent is still at work, or waits for the user or its turn. */
export const atWork = (row: SubagentRow | undefined) =>
  row !== undefined && ["queued", "running", "waiting"].includes(row.status)

type ChildStep = NonNullable<SubagentRow["steps"]>[number]
const unasked = <S extends ToolStep | ChildStep>(step: S): S => {
  if (step.kind !== "tool" || step.status !== "waiting") return step
  const { approval: _asked, ...rest } = step
  return { ...rest, status: "running" } as S
}
const withStep = (call: ScriptCallView, step: ToolStep): ScriptCallView => ({ ...call, step })

/** A call that waits for the user, by itself or through its subagent. */
export const waits = (call: ScriptCallView) =>
  call.step.status === "waiting" || call.step.subagent?.status === "waiting"

/**
 * The step and its script's calls as they stand now. The live step of a script shows the newest
 * question or subagent of any call inside it, ahead of the last read of the calls: each goes to the
 * row of the call it belongs to, and stays on the step only while that call isn't known yet. One
 * the read says was answered is nobody's, though the live step may still show it for a moment.
 *
 * `asking`: whether the calls' own questions may be shown as open. Not after a failed read, or once
 * the newer list of scripts says nothing waits: an answer to such a question goes nowhere.
 * `open`: every call has its row. Folded, only those that wait do, so a working subagent stays on
 * the step, where it can be stopped.
 */
export const placed = (
  step: ToolStep,
  calls: ReadonlyArray<ScriptCallView>,
  { asking, open }: { readonly asking: boolean; readonly open: boolean }
) => {
  let own = step
  const live = step.status === "running" || step.status === "waiting"
  let rows = asking
    ? calls
    : calls.map((call) => {
        const { subagent } = call.step
        const waits = subagent?.status === "waiting"
        if (!waits && call.step.status !== "waiting") return call
        return withStep(call, {
          ...unasked(call.step),
          ...(waits ? { subagent: { ...subagent, status: "running", steps: (subagent.steps ?? []).map(unasked) } } : {})
        })
      })
  const put = (owner: ScriptCallView, next: ToolStep) => {
    rows = rows.map((call) => (call.step.id === owner.step.id ? withStep(call, next) : call))
  }
  const { approval } = step
  const asker = approval && rows.find((call) => asksOf(call.step.id, approval.toolCallId))
  if (approval && asker) {
    own = unasked(own)
    if (live && asker.outcome === null && !asker.answered.includes(approval.toolCallId))
      put(asker, { ...asker.step, ...approval.presentation, status: "waiting", approval })
  }
  const { subagent } = step
  const starter = subagent && rows.find((call) => call.step.subagent?.rolloutId === subagent.rolloutId)
  const moved = starter && live ? withStep(starter, { ...starter.step, subagent }) : undefined
  if (subagent && (!live || (moved && (open || waits(moved))))) {
    const { subagent: _theirs, ...rest } = own
    own = rest
    if (moved) put(moved, moved.step)
  }
  return { own, calls: rows }
}

export interface ScriptSectionProps {
  readonly script: ScriptDetail
  readonly step: ToolStep
  readonly version: Version
  readonly session: ChatSession
}

export interface ScriptSection {
  readonly id: string
  readonly order: number
  readonly component: ComponentType<ScriptSectionProps>
}

/** What an opened script shows, in order. A plugin, or a later record of the journal, adds its own. */
export const scriptSections = makeRegistry<ScriptSection>()

export const useScriptSections = () => {
  const snapshot = useSyncExternalStore(scriptSections.subscribe, scriptSections.snapshot, scriptSections.snapshot)
  return [...snapshot.entries].sort((a, b) => a.order - b.order)
}
