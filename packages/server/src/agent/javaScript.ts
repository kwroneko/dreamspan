// How a run calls its tools from JavaScript (spec/JAVASCRIPT.md §3, §7): decided once by the shared
// resolver, frozen with the run, and read back on Resume. Every planner goes through here. Nothing
// here runs code or changes a request.
import type { GenerationDefaults } from "@dreamspan/shared/generation.ts"
import {
  type JavaScriptChatChoice,
  type JavaScriptInputs,
  JavaScriptMode,
  type JavaScriptResolution,
  type JavaScriptSource,
  resolveStageJavaScript,
  resolveWorkshopJavaScript
} from "@dreamspan/shared/javaScriptMode.ts"
import { Effect, Schema } from "effect"
import type { AppConfigShape } from "../config.ts"
import { javaScriptAvailability } from "./javascript/availability.ts"
import { offerableTools } from "./loadingPlan.ts"
import { type FrozenTool, type OfferContext, offeredFor, type RolloutTool } from "./tools.ts"

/** The interface a run's scripts are written against. A run frozen with another one can't go on here. */
const JAVASCRIPT_API_VERSION = 1

/** A run's JavaScript record, as its snapshot keeps it. A run without one was made before the feature: off. */
export interface RunJavaScript {
  readonly mode: JavaScriptMode
  /** `unread`: the account default would have decided and couldn't be read; off, since nothing could run anyway. */
  readonly source: JavaScriptSource | "unread"
  readonly apiVersion: typeof JAVASCRIPT_API_VERSION
  /** The inherited mode the server couldn't run when it started: it kept direct calls. */
  readonly withheld?: JavaScriptMode
}

/** What a planner does about a run's JavaScript. */
export type JavaScriptPlan =
  | { readonly _tag: "Run"; readonly javaScript: RunJavaScript }
  | {
      /** The run can't start as chosen or as frozen: say so before inference, never run it another way. */
      readonly _tag: "Refused"
      /** `unread`: the account default that decides it couldn't be read, so another try may work. */
      readonly reason: "unavailable" | "unread"
      readonly message: string
      /** What was asked for, where that's known. */
      readonly javaScript?: RunJavaScript
    }

/** Whether scripts can run on this server now, as the resolver takes it: `unavailable` is why not. */
type JavaScriptNow = Pick<JavaScriptInputs, "available" | "unavailable">

/** Ask once for each run, and plan all of it by that answer: another run's can differ (§5). */
export const javaScriptAvailable = (config: AppConfigShape): Effect.Effect<JavaScriptNow> =>
  Effect.map(javaScriptAvailability(config), (now) =>
    now.available ? { available: true } : { available: false, unavailable: now.reason }
  )

interface JavaScriptPlanInput extends JavaScriptNow {
  readonly chat: JavaScriptChatChoice
  /** The account's defaults; null when they couldn't be read, which is no choice of the account's. */
  readonly defaults: Pick<GenerationDefaults, "javaScript"> | null
}

const plan = (
  { available, unavailable, chat, defaults }: JavaScriptPlanInput,
  resolve: (input: JavaScriptInputs) => JavaScriptResolution
): JavaScriptPlan => {
  const resolved = resolve({ available, unavailable, chat, account: defaults?.javaScript })
  if (resolved._tag === "Unavailable")
    return {
      _tag: "Refused",
      reason: "unavailable",
      message: resolved.message,
      javaScript: { mode: resolved.requested, source: resolved.source, apiVersion: JAVASCRIPT_API_VERSION }
    }
  // The resolver took the failed read for an account that chose nothing.
  if (defaults === null && resolved.source === "release")
    return available
      ? {
          _tag: "Refused",
          reason: "unread",
          message: "Your default for JavaScript tool calls couldn't be read. Try again."
        }
      : // Off whatever the account says, so its default isn't needed.
        { _tag: "Run", javaScript: { mode: "off", source: "unread", apiVersion: JAVASCRIPT_API_VERSION } }
  return {
    _tag: "Run",
    javaScript: {
      mode: resolved.mode,
      source: resolved.source,
      apiVersion: JAVASCRIPT_API_VERSION,
      ...(resolved.withheld === undefined ? {} : { withheld: resolved.withheld })
    }
  }
}

/**
 * Whether a run has a tool of its own to call: `hasTools` for a stage. `tools` are the ones resolved
 * for it (`resolveStageTools`), which leaves out what's bound but can't be used here, an image tool
 * without a model say; `offeredFor` then drops those with nothing to work on at this position, and
 * `offerableTools` the ones this user may not have, as `planToolLoading` does. What a stage only
 * lists (`stageHasTools`) is a hint for settings pages.
 */
export const offersWork = (tools: ReadonlyArray<RolloutTool<never>>, context: OfferContext) =>
  offeredFor(tools, context).pipe(
    Effect.flatMap((offered) => offerableTools(context, offered)),
    Effect.map((offered) => offered.length > 0)
  )

/** A new run of a workflow stage. `hasTools`: `offersWork`. */
export const planStageJavaScript = (
  input: JavaScriptPlanInput & {
    readonly stage: { readonly javaScript?: JavaScriptMode | undefined }
    readonly hasTools: boolean
  }
): JavaScriptPlan =>
  plan(input, (inputs) => resolveStageJavaScript({ ...inputs, stage: input.stage, hasTools: input.hasTools }))

/**
 * What a new run of a stage is refused for by the stage's own choice alone, or undefined: known
 * without its tools or the account's defaults, so before anything is paid for.
 */
export const refusedStageChoice = (
  stage: { readonly javaScript?: JavaScriptMode | undefined },
  now: JavaScriptNow
): Extract<JavaScriptPlan, { readonly _tag: "Refused" }> | undefined => {
  if (stage.javaScript === undefined) return undefined
  const planned = planStageJavaScript({ ...now, chat: {}, defaults: null, stage, hasTools: true })
  return planned._tag === "Refused" ? planned : undefined
}

/** A new Workshop turn. */
export const planWorkshopJavaScript = (input: JavaScriptPlanInput): JavaScriptPlan =>
  plan(input, resolveWorkshopJavaScript)

const isMode = Schema.is(JavaScriptMode)

/**
 * A resumed run's, from its snapshot. Undefined when it froze none: it goes on as it always did.
 * What it was frozen with is never exchanged for the settings as they are now.
 */
export const resumedJavaScript = (
  frozen: unknown,
  { available, unavailable }: JavaScriptNow
): JavaScriptPlan | undefined => {
  if (frozen === undefined || frozen === null) return undefined
  const { mode, apiVersion } = frozen as { readonly mode?: unknown; readonly apiVersion?: unknown }
  if (!isMode(mode))
    return {
      _tag: "Refused",
      reason: "unavailable",
      message: "How this reply called its tools couldn't be read, so it can't go on. Regenerate it."
    }
  const javaScript = frozen as RunJavaScript
  if (mode === "off") return { _tag: "Run", javaScript }
  if (apiVersion !== JAVASCRIPT_API_VERSION)
    return {
      _tag: "Refused",
      reason: "unavailable",
      message:
        "This reply started with another version of JavaScript tool calls, so it can't go on on this server. Regenerate it.",
      javaScript
    }
  if (!available)
    return {
      _tag: "Refused",
      reason: "unavailable",
      message: `${unavailable ?? "JavaScript tool calls aren't available on this server now"}. This reply started with JavaScript, so it can't go on without it. Regenerate it, or ask an administrator to make JavaScript available.`,
      javaScript
    }
  return { _tag: "Run", javaScript }
}

/** Whether a run calls tools from JavaScript, so it's a tool run even with no tool to call. */
export const usesJavaScript = (javaScript: RunJavaScript | undefined): boolean =>
  javaScript !== undefined && javaScript.mode !== "off"

/**
 * The record as a run's snapshot and its `AgentRun` carry it, made where the run's own offer is
 * final. Every planner calls it, so what a run must also freeze of its wire offer and callable
 * catalog (§7) is added to the record here; `resumedJavaScript` gives the record back whole.
 */
export const freezeJavaScript = ({
  javaScript
}: {
  readonly javaScript: RunJavaScript | undefined
  /** The tools the run may call. */
  readonly tools: ReadonlyArray<RolloutTool<never>>
  /** The definitions offered to the provider: a fork's are its parent's. */
  readonly offered: ReadonlyArray<FrozenTool>
}): { readonly javaScript?: RunJavaScript } => (javaScript === undefined ? {} : { javaScript })

/** A new subagent's: its parent's mode, less anything the parent froze for its own offer. */
export const childJavaScript = (parent: RunJavaScript | undefined): RunJavaScript | undefined =>
  parent && {
    mode: parent.mode,
    source: parent.source,
    apiVersion: parent.apiVersion,
    ...(parent.withheld === undefined ? {} : { withheld: parent.withheld })
  }

/**
 * An earlier subagent's when it goes on. One resumed with its reply, and any fork, keeps what it
 * was frozen with: a fork's requests repeat the tool definitions it started with. A follow-up to
 * another is a new run and takes its parent's. Neither uses JavaScript where the parent doesn't.
 */
export const priorChildJavaScript = (input: {
  readonly parent: RunJavaScript | undefined
  readonly frozen: unknown
  readonly keep: boolean
}): JavaScriptPlan | undefined => {
  if (!input.keep) {
    const javaScript = childJavaScript(input.parent)
    return javaScript && { _tag: "Run", javaScript }
  }
  const parentUses = usesJavaScript(input.parent)
  const own = resumedJavaScript(input.frozen, { available: true })
  if (own?._tag !== "Run" || parentUses || !usesJavaScript(own.javaScript)) return own
  return {
    _tag: "Refused",
    reason: "unavailable",
    message: "It started with JavaScript tool calls, which this reply doesn't use.",
    javaScript: own.javaScript
  }
}

/**
 * Each stage's record, by stage id: `workflow.javaScript` in a turn's snapshot, `javaScript` in its
 * sent context. Null: the stage is to run and has none yet, so it's planned from the settings when it
 * does. No entry at all: the turn is from before the feature, and its stages stay without.
 */
export type StageJavaScript = Readonly<Record<string, unknown>>

/**
 * A turn's saved records. Its snapshot has those it started with; a rerun's snapshot is its source's,
 * so what ran again is saved with its sent context (`FreezeStageJavaScript`) and stands over it.
 */
export const savedStageJavaScript = (
  snapshot: StageJavaScript | undefined,
  sent: { readonly javaScript?: unknown } | null
): StageJavaScript | undefined => {
  const later = sent?.javaScript as StageJavaScript | undefined
  return later === undefined ? snapshot : { ...snapshot, ...later }
}

/**
 * What a rerun's new version is made with (`PrepareSplitSwipe`), for the stages it doesn't keep: no
 * record yet. It may stop before it plans them, and Resume must not take the source turn's for theirs.
 */
export const unresolvedStageJavaScript = (
  stages: ReadonlyArray<{ readonly id: string }>,
  keeps: (stageId: string) => boolean
): Readonly<Record<string, null>> => Object.fromEntries(stages.flatMap(({ id }) => (keeps(id) ? [] : [[id, null]])))

/**
 * The stages whose record differs from the one saved with the turn: what a rerun must save before
 * it starts, so a later Resume finds how each stage ran. A stage saved without one was off.
 */
export const changedStageJavaScript = (
  saved: StageJavaScript | undefined,
  now: ReadonlyMap<string, RunJavaScript>
): Record<string, RunJavaScript> =>
  Object.fromEntries(
    [...now].filter(([id, javaScript]) => {
      const before = saved?.[id]
      return before === undefined ? usesJavaScript(javaScript) : JSON.stringify(before) !== JSON.stringify(javaScript)
    })
  )
