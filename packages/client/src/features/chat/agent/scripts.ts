// The scripts behind `run_js` steps (spec/JAVASCRIPT.md §7): reading them, which one a step is, and
// what its row says. Apart from React's parts, so it's tested on its own. Nothing is read until a
// script's row is on screen, which is inside an open Steps panel.
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import type { ScriptOutcome } from "@dreamspan/shared/scriptJournal.ts"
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

/** Changes whenever a call was made, asked or ended, so an open script is read again only then. */
export const scriptStamp = ({ id, status, counts }: ScriptStep) =>
  [id, status, counts.total, counts.open, counts.waiting].join(":")

/** The outer step without a question that one of its script's calls asks: that call's row has it. */
export const ownStep = (step: ToolStep, calls: ReadonlyArray<ScriptCallView>): ToolStep => {
  if (!step.approval || !calls.some((call) => call.step.approval?.toolCallId === step.approval!.toolCallId)) return step
  const { approval: _asked, ...own } = step
  return own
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
