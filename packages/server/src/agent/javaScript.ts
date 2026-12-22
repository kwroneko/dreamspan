// How a run calls its tools from JavaScript (spec/JAVASCRIPT.md §3, §7): decided once by the shared
// resolver, frozen with the run, and read back on Resume. Every planner goes through here. What a run
// freezes is its whole plan: the wire offer, the callable catalog, how tools load and the saved
// functions it can call. Nothing here runs code or changes a request.
import type { SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import { FrozenFunction } from "@dreamspan/shared/functions.ts"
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
import { WRITER_AGENT } from "@dreamspan/shared/noteAudience.ts"
import type { Tool } from "@earendil-works/pi-ai"
import { Effect, Result, Schema } from "effect"
import { isDeepStrictEqual } from "node:util"
import type { AppConfigShape } from "../config.ts"
import type { ExecutionRegistry } from "../execution.ts"
import type { McpConnectionsShape } from "../mcp/McpConnections.ts"
import { offeredByGrants } from "./approvals.ts"
import { CALL_TOOL, dispatcherDefinition } from "./dispatcher.ts"
import {
  type CatalogInput,
  CatalogRefused,
  type JavaScriptCatalog,
  javaScriptCatalog,
  NATIVE_TOOLS,
  RUN_JS
} from "./javascript/catalog.ts"
import { javaScriptAvailability } from "./javascript/availability.ts"
import { LIBRARY_VERSION } from "./javascript/library.ts"
import {
  forkOffer,
  type FrozenJavaScript,
  freezeJavaScript as freezeWire,
  type WireOffer,
  wireOffer
} from "./javascript/wireOffer.ts"
import { loaderFor, offerableTools } from "./loadingPlan.ts"
import type { Skill, ToolLoadingWire } from "./toolLoading.ts"
import { type FrozenTool, frozenTool, type OfferContext, offeredFor, type RolloutTool } from "./tools.ts"
import { functionTools } from "./tools/functions.ts"
import { mcpToolFromFrozen, readResultTool } from "./tools/mcp.ts"

/** The interface a run's scripts are written against. A run frozen with another one can't go on here. */
const JAVASCRIPT_API_VERSION = 1

/** A `WireOffer` as plain JSON. */
export interface FrozenWireOffer {
  readonly tools: ReadonlyArray<Tool>
  readonly deferred: ReadonlyArray<Tool>
  readonly dispatch: boolean
  readonly native: ReadonlyArray<string> | null
}

/** What the catalog is made from again, less the functions, which the record keeps in full. */
export type FrozenCatalog = Omit<CatalogInput, "functions" | "outputs"> & {
  readonly outputs?: Readonly<Record<string, unknown>>
}

/**
 * A run's JavaScript record, as its snapshot keeps it. A run without one was made before the feature:
 * off. Everything after `withheld` is its plan, frozen where its offer is final (`freezeJavaScript`):
 * plain JSON, with no function's source. A run in another mode than off can't go on without it.
 */
export interface RunJavaScript {
  readonly mode: JavaScriptMode
  /** `unread`: the account default would have decided and couldn't be read; off, since nothing could run anyway. */
  readonly source: JavaScriptSource | "unread"
  readonly apiVersion: typeof JAVASCRIPT_API_VERSION
  /** The inherited mode the server couldn't run when it started: it kept direct calls. */
  readonly withheld?: JavaScriptMode
  /** The `run_js` definition, the native controls and Only's guidance. A fork's is its parent's. */
  readonly wire?: FrozenJavaScript
  /** What the provider is sent (`runWire`). A fork's is its parent's, with the calls it may make itself. */
  readonly offer?: FrozenWireOffer
  /** The loading wire `offer` was made for; null: every tool is sent from the start. */
  readonly loading?: string | null
  /** The actor's own callable tools, those only scripts can call included (`runCatalog`). */
  readonly catalog?: FrozenCatalog
  /**
   * The saved functions in force when it started, by exact revision: none is empty, and null is a run
   * whose scripts have no `fn` at all. Every plan says which; one that doesn't lost its functions.
   */
  readonly functions?: ReadonlyArray<FrozenFunction> | null
  /**
   * A follow-up's: which of the scripts it came with `functions` has the changes of already, each by
   * its first call. Storage names them as it copies the scripts, and every Resume keeps them.
   */
  readonly appliedScripts?: ReadonlyArray<string>
  /** `lib`, as the catalog documents it. */
  readonly libraryVersion?: string
  /** The direct offer and its skills, both in every stage's plan: its turn's snapshot has neither. */
  readonly offered?: ReadonlyArray<FrozenTool>
  readonly cardSkills?: ReadonlyArray<Skill>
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

type Refused = Extract<JavaScriptPlan, { readonly _tag: "Refused" }>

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
): Refused | undefined => {
  if (stage.javaScript === undefined) return undefined
  const planned = planStageJavaScript({ ...now, chat: {}, defaults: null, stage, hasTools: true })
  return planned._tag === "Refused" ? planned : undefined
}

/** A new Workshop turn. */
export const planWorkshopJavaScript = (input: JavaScriptPlanInput): JavaScriptPlan =>
  plan(input, resolveWorkshopJavaScript)

const isMode = Schema.is(JavaScriptMode)

const Json = Schema.Record(Schema.String, Schema.Unknown)
const Names = Schema.Array(Schema.String)
const Definition = Schema.Struct({ name: Schema.String, description: Schema.String, parameters: Json })
const Frozen = Schema.Struct({
  ...Definition.fields,
  effect: Schema.String,
  label: Schema.String,
  deferred: Schema.optionalKey(Schema.Literal(true)),
  mcp: Schema.optionalKey(
    Schema.Struct({
      connection: Schema.String,
      connectionName: Schema.String,
      host: Schema.String,
      key: Schema.String,
      catalogRevision: Schema.Number,
      tool: Schema.String
    })
  )
})
const Group = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.String,
  tools: Names
})
const CardSkill = Schema.Struct({
  ...Group.fields,
  instructions: Schema.String,
  source: Schema.optionalKey(Schema.Struct({ card: Schema.String, name: Schema.String }))
})
const Plan = Schema.Struct({
  wire: Schema.Struct({
    mode: Schema.Literals(["mixed", "only"]),
    tool: Frozen,
    controls: Names,
    guidance: Schema.NullOr(Schema.String)
  }),
  offer: Schema.Struct({
    tools: Schema.Array(Definition),
    deferred: Schema.Array(Definition),
    dispatch: Schema.Boolean,
    native: Schema.NullOr(Names)
  }),
  loading: Schema.NullOr(Schema.String),
  catalog: Schema.Struct({
    tools: Schema.Array(Frozen),
    outputs: Schema.optionalKey(Json),
    groups: Schema.optionalKey(Schema.Array(Group)),
    images: Schema.Boolean,
    scratch: Schema.Boolean
  }),
  functions: Schema.NullOr(Schema.Array(FrozenFunction)),
  appliedScripts: Schema.optionalKey(Names),
  libraryVersion: Schema.String,
  offered: Schema.optionalKey(Schema.Array(Frozen)),
  cardSkills: Schema.optionalKey(Schema.Array(CardSkill))
})
const isPlan = Schema.is(Plan)
const PLAN = Object.keys(Plan.fields) as ReadonlyArray<keyof typeof Plan.fields>

/**
 * Whether a record has every part of a plan, in the right shape. The session asks it of each run;
 * `resumedJavaScript` checks more, against what was saved beside it.
 */
export const hasWholePlan = (javaScript: RunJavaScript): boolean => isPlan(javaScript)

/** Whether a record has any of a plan: without, it's a stage's that never got to start. */
const hasPlan = (javaScript: RunJavaScript) => PLAN.some((part) => javaScript[part] !== undefined)

/**
 * Whose saved plan it is, with what was saved beside it that it has to agree with.
 * - `Run`: a reply's or workshop's own. `offered` is its snapshot's direct offer.
 * - `Stage`: its record holds its direct offer and skills itself. One that did nothing yet
 *   (`started: false`) may still have to freeze its plan.
 * - `Child`: a subagent's. Its snapshot can list more tools than a follow-up was offered, so its
 *   offer is checked against its own catalog.
 * - `Fork`: `offered` is its parent's, whose wire it sends, and `own` what it may use itself.
 */
export type PlanOwner =
  | { readonly _tag: "Run"; readonly offered: ReadonlyArray<FrozenTool> }
  | { readonly _tag: "Stage"; readonly started: boolean }
  | { readonly _tag: "Child" }
  | { readonly _tag: "Fork"; readonly offered: ReadonlyArray<FrozenTool>; readonly own: ReadonlyArray<FrozenTool> }

/**
 * Whether a record's plan can be used as it is: whole, making a catalog, and with an offer that is
 * exactly what its direct tools make in its mode. The `run_js` text is taken as it was sent, never
 * compared with what this version would write. A part that's missing is never taken for an empty one.
 */
const planUsable = (javaScript: RunJavaScript, owner: PlanOwner): boolean => {
  const { mode, wire, offer, loading, catalog, offered, cardSkills } = javaScript
  if (!isPlan(javaScript) || !wire || !offer || !catalog || loading === undefined) return false
  if (wire.mode !== mode || wire.tool.name !== RUN_JS || (wire.guidance !== null) !== (mode === "only")) return false
  if (owner._tag === "Stage" && !(offered && cardSkills)) return false
  if (catalog.tools.some((tool) => NATIVE_TOOLS.has(tool.name))) return false
  try {
    runCatalog(javaScript)
    const declared =
      owner._tag === "Stage"
        ? offered!
        : owner._tag === "Child"
          ? (offer.tools.filter((tool) => tool.name !== RUN_JS) as unknown as ReadonlyArray<FrozenTool>)
          : owner.offered
    const sent = new Set(offer.tools.map((tool) => tool.name))
    const direct = directOffer(
      declared,
      loading === null
        ? undefined
        : {
            id: loading,
            declaresDeferred: offer.deferred.some((tool) => sent.has(tool.name)),
            dispatcher: offer.dispatch
          }
    )
    if (!isDeepStrictEqual(wire.controls, controlsOf(direct.direct))) return false
    const own = wireOffer({ ...direct, javaScript: wire })
    const expected = owner._tag === "Fork" ? forkOffer({ parent: own, javaScript: wire, own: owner.own }) : own
    if (!isDeepStrictEqual(asJson(plainOffer(expected)), offer)) return false
    // Each work tool offered directly is the scripts' too, by the same definition.
    const callable = new Map(catalog.tools.map((tool) => [tool.name, tool]))
    return (owner._tag === "Fork" ? owner.own : declared).every((tool) => {
      if (NATIVE_TOOLS.has(tool.name)) return true
      const mine = callable.get(tool.name)
      return mine !== undefined && isDeepStrictEqual(owner._tag === "Child" ? definition(mine) : mine, workTool(tool))
    })
  } catch {
    return false
  }
}

const UNREAD = "How this reply called its tools couldn't be read, so it can't go on. Regenerate it."
const unusable = (message: string, javaScript?: RunJavaScript): Refused => ({
  _tag: "Refused",
  reason: "unavailable",
  message,
  ...(javaScript ? { javaScript } : {})
})

/**
 * A resumed run's, from its snapshot. Undefined when it froze none: it goes on as it always did.
 * What it was frozen with is never exchanged for the settings as they are now. Only a stage that did
 * nothing yet goes on without a plan. One that has part of a plan is refused, started or not.
 */
export const resumedJavaScript = (
  frozen: unknown,
  { available, unavailable }: JavaScriptNow,
  owner: PlanOwner
): JavaScriptPlan | undefined => {
  if (frozen === undefined || frozen === null) return undefined
  const { mode, apiVersion, libraryVersion } = frozen as { readonly [K in keyof RunJavaScript]?: unknown }
  if (!isMode(mode)) return unusable(UNREAD)
  const javaScript = frozen as RunJavaScript
  if (mode === "off") return { _tag: "Run", javaScript }
  const planned = hasPlan(javaScript)
  const started = owner._tag !== "Stage" || owner.started
  if (
    apiVersion !== JAVASCRIPT_API_VERSION ||
    (planned ? libraryVersion !== undefined && libraryVersion !== LIBRARY_VERSION : started)
  )
    return unusable(
      "This reply started with another version of JavaScript tool calls, so it can't go on on this server. Regenerate it.",
      javaScript
    )
  if (!available)
    return unusable(
      `${unavailable ?? "JavaScript tool calls aren't available on this server now"}. This reply started with JavaScript, so it can't go on without it. Regenerate it, or ask an administrator to make JavaScript available.`,
      javaScript
    )
  if (planned && !planUsable(javaScript, owner)) return unusable(UNREAD, javaScript)
  return { _tag: "Run", javaScript }
}

/** Whether a run calls tools from JavaScript, so it's a tool run even with no tool to call. */
export const usesJavaScript = (javaScript: RunJavaScript | undefined): boolean =>
  javaScript !== undefined && javaScript.mode !== "off"

const definition = ({ name, description, parameters }: Pick<FrozenTool, "name" | "description" | "parameters">) =>
  ({ name, description, parameters }) as Tool

/** A tool as the catalog has it: scripts call each at once, whatever waits on the wire. */
const workTool = ({ deferred: _deferred, ...tool }: FrozenTool): FrozenTool => tool

/** The native controls among an offer's names, as `run_js` is frozen with them (`freezeWire`). */
const controlsOf = (tools: ReadonlyArray<Pick<Tool, "name">>) =>
  tools.flatMap(({ name }) => (NATIVE_TOOLS.has(name) && name !== RUN_JS && name !== CALL_TOOL ? [name] : []))

type LoadingWire = Pick<ToolLoadingWire, "id" | "declaresDeferred" | "dispatcher">

/**
 * A run's direct offer on the wire, from its frozen tools: what the session sends without
 * JavaScript, in its order (agent/session.ts). Tools that wait come last where they're declared.
 */
const directOffer = (offered: ReadonlyArray<FrozenTool>, wire: LoadingWire | undefined) => {
  const work = offered.filter((tool) => tool.name !== CALL_TOOL)
  const deferred = wire ? work.filter((tool) => tool.deferred === true) : []
  const dispatch = wire?.dispatcher === true && deferred.length > 0
  return {
    direct: [
      ...work.filter((tool) => !deferred.includes(tool)),
      ...(wire?.declaresDeferred ? deferred : []),
      ...(dispatch ? [offered.find((tool) => tool.name === CALL_TOOL) ?? dispatcherDefinition] : [])
    ].map(definition),
    deferred: deferred.map(definition),
    dispatch
  }
}

const plainOffer = ({ native, ...offer }: WireOffer): FrozenWireOffer => ({
  ...offer,
  native: native && [...native]
})

/** The wire offer a run froze, the same for each of its requests. Undefined where it has no plan. */
export const runWire = (javaScript: RunJavaScript | undefined): WireOffer | undefined =>
  javaScript?.offer && {
    ...javaScript.offer,
    native: javaScript.offer.native && new Set(javaScript.offer.native)
  }

/**
 * The definitions a new run's first request shows the model: its plan's offer, or its direct one
 * without JavaScript. Tools declared to the provider but shown only once loaded (`waits`) are left
 * out, as `captureRequestTools` leaves them out of a request that was sent.
 */
export const firstDefinitions = (
  javaScript: RunJavaScript | undefined,
  offered: ReadonlyArray<FrozenTool>,
  loadingWire: LoadingWire | undefined
): { readonly tools: ReadonlyArray<Tool>; readonly waits: boolean } => {
  const planned = runWire(javaScript)
  const direct = planned ? undefined : directOffer(offered, loadingWire)
  const { tools, deferred } = planned ?? { tools: direct!.direct, deferred: direct!.deferred }
  const waiting = new Set(deferred.map((tool) => tool.name))
  return { tools: tools.filter((tool) => !waiting.has(tool.name)), waits: waiting.size > 0 }
}

/**
 * The catalog of a run's scripts, from its record alone. `functions`: the table as the run's own
 * changes have left it (`advanceFunctionTable`), else as it was frozen; null: no `fn`. Throws `CatalogRefused`
 * where the run has no plan, so call it for a run that uses JavaScript.
 */
export const runCatalog = (
  { catalog, functions: frozen }: Pick<RunJavaScript, "catalog" | "functions">,
  functions: ReadonlyArray<FrozenFunction> | null | undefined = frozen
): JavaScriptCatalog => {
  if (!catalog) throw new CatalogRefused("The run has no JavaScript catalog.")
  return javaScriptCatalog({
    ...catalog,
    ...(functions
      ? {
          functions: functions.map(({ name, description, parameters, result, revisionId, group, uses }) => ({
            name,
            description,
            parameters,
            ...(result === null ? {} : { result }),
            revision: revisionId,
            ...(group === null ? {} : { group }),
            tools: uses.tools
          }))
        }
      : {})
  })
}

/** The plan as the snapshot will read it back, so a run and its Resume have the same record. */
const asJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/** The parts of a plan that follow from the actor's offer and catalog. Throws `CatalogRefused`. */
const planOffer = (input: {
  readonly mode: Exclude<JavaScriptMode, "off">
  readonly offered: ReadonlyArray<FrozenTool>
  readonly loadingWire: LoadingWire | undefined
  readonly catalog: FrozenCatalog
  readonly functions: ReadonlyArray<FrozenFunction> | null
}) => {
  const { mode, offered, loadingWire, catalog, functions } = input
  const direct = directOffer(offered, loadingWire)
  const built = runCatalog({ catalog, functions })
  const wire = freezeWire({ mode, catalog: built, direct: direct.direct, deferred: direct.deferred })
  return {
    ...(wire ? { wire } : {}),
    offer: plainOffer(wireOffer({ ...direct, javaScript: wire })),
    loading: loadingWire?.id ?? null,
    catalog,
    functions,
    libraryVersion: built.libraryVersion
  } satisfies Partial<RunJavaScript>
}

/** Whose run it is and where: what its functions and grants are read by. */
export interface JavaScriptActor extends Pick<OfferContext, "reader" | "userId" | "chatId" | "forkId"> {
  readonly execution: ExecutionRegistry["Service"]
  /** The message being written; for a preview of the next one, the last message (null: none). */
  readonly slotId: SlotId | null
  /** Absent in a preview: nothing is being written yet, so the shown version decides. */
  readonly versionId?: VersionId
  /** The generation's `noteAgent`: a function attached to one agent is only that agent's. */
  readonly noteAgent?: string | undefined
}

/** What an actor has in scripts beyond its own offer. It's no grant: each call is still checked. */
export interface ScriptAccess {
  /** The saved functions and the tools to manage them; false: no `fn` either. */
  readonly functions: false | { readonly write: boolean; readonly workshop: boolean }
  /** `read_result`, for a run that may page its own results. */
  readonly readResult: boolean
  /** A subagent's: whether its type and its parent let it have the tool. */
  readonly allows?: (tool: RolloutTool<never>) => boolean
}

/** A story's own run or stage, or a workshop's reply. */
export const mainScriptAccess = (workshop: boolean): ScriptAccess => ({
  functions: { write: true, workshop },
  readResult: !workshop
})

/** The tools only this actor's scripts can call, less what's off for the chat now. */
const scriptTools = (
  { execution, reader, userId, chatId }: JavaScriptActor,
  access: ScriptAccess,
  allows: (name: string) => boolean
): Effect.Effect<ReadonlyArray<RolloutTool<never>>> =>
  offeredByGrants(
    { registries: execution, reader, userId, chatId },
    [
      ...(access.functions ? functionTools({ read: true, ...access.functions }) : []),
      ...(access.readResult ? [readResultTool as unknown as RolloutTool<never>] : [])
    ].filter((tool) => allows(tool.id) && (access.allows?.(tool) ?? true))
  ).pipe(Effect.map(({ tools }) => tools))

/**
 * A resumed run's tools that only scripts can call: those its catalog has and its `direct` offer
 * doesn't. What it was frozen with decides which, and the chat's grants now whether it still has them.
 */
export const resumedScriptTools = (input: {
  readonly actor: JavaScriptActor
  readonly javaScript: RunJavaScript | undefined
  readonly direct: ReadonlyArray<Pick<FrozenTool, "name">>
  readonly access: ScriptAccess
}): Effect.Effect<{ readonly scriptTools?: ReadonlyArray<RolloutTool<never>> }> => {
  const { actor, javaScript, direct, access } = input
  if (!javaScript?.catalog || !usesJavaScript(javaScript)) return Effect.succeed({})
  const own = new Set(direct.map((tool) => tool.name))
  const names = new Set(javaScript.catalog.tools.flatMap(({ name }) => (own.has(name) ? [] : [name])))
  return scriptTools(actor, access, (name) => names.has(name)).pipe(Effect.map((tools) => ({ scriptTools: tools })))
}

/** What a run is offered and may call, beside its record. */
export interface RunOffer {
  /** The definitions offered to the provider, as its snapshot keeps them. */
  readonly offered: ReadonlyArray<FrozenTool>
  readonly tools: ReadonlyArray<RolloutTool<never>>
  readonly cardSkills: ReadonlyArray<Skill>
}

/** A run's record for its snapshot, and what its `AgentRun` has with it. */
interface JavaScriptRun {
  readonly javaScript?: RunJavaScript
  readonly scriptTools?: ReadonlyArray<RolloutTool<never>>
}

type FrozenRun = { readonly _tag: "Run"; readonly run: JavaScriptRun; readonly offer: RunOffer } | Refused

const isExplicit = ({ source }: RunJavaScript) => source === "stage" || source === "workshop"

/**
 * Freezes a run's plan, where its own offer is final and before anything is sent for it. Every planner
 * calls it. A run without JavaScript goes on with its record and offer as they are, and nothing is
 * read for it. A record that has its plan (a resumed stage's) keeps it: the offer comes back as it
 * was frozen, with the tools the run still has.
 */
export const freezeJavaScript = (
  input: RunOffer & {
    readonly actor: JavaScriptActor
    readonly javaScript: RunJavaScript | undefined
    readonly loadingWire: LoadingWire | undefined
    readonly access: ScriptAccess
    /** What the tools return in `data`, by name (`mcpOutputs`). */
    readonly outputs?: CatalogInput["outputs"]
    /** The model is shown images (`ModelInput.vision`). */
    readonly images: boolean
    /** For a stage: its record keeps the direct offer too, and its MCP tools are bound again by it. */
    readonly stage?: { readonly mcp?: McpConnectionsShape | undefined }
    /** For a fork: its parent's record. The fork sends that offer, and calls only its own tools. */
    readonly parent?: RunJavaScript | undefined
  }
): Effect.Effect<FrozenRun> =>
  Effect.gen(function* () {
    const { actor, javaScript, loadingWire, access, images, stage, parent } = input
    const { offered, tools, cardSkills } = input
    const offer: RunOffer = { offered, tools, cardSkills }
    if (!javaScript || javaScript.mode === "off")
      return { _tag: "Run", run: javaScript ? { javaScript } : {}, offer } as const
    const { mode, source, apiVersion } = javaScript

    if (stage && hasPlan(javaScript)) {
      const { offered: was, cardSkills: skills } = javaScript
      if (!was || !skills || !planUsable(javaScript, { _tag: "Stage", started: true }))
        return unusable(UNREAD, javaScript)
      const planned = replannedJavaScript(javaScript, was, { offered: was, loadingWire, images })
      if (planned._tag === "Refused") return planned
      const mine = new Map(tools.map((tool) => [tool.id, tool]))
      return {
        _tag: "Run",
        run: {
          javaScript: planned.javaScript,
          ...(yield* resumedScriptTools({ actor, javaScript, direct: was, access }))
        },
        offer: {
          offered: was,
          tools: was.flatMap((frozen) => {
            const tool = mine.get(frozen.name)
            return tool ? [mcpToolFromFrozen(stage.mcp, frozen) ?? tool] : (loaderFor(actor.execution, frozen) ?? [])
          }),
          cardSkills: skills
        }
      } as const
    }

    const names = new Set(offered.map((tool) => tool.name))
    const scripts = yield* scriptTools(actor, access, (name) => !names.has(name))
    const table = access.functions
      ? yield* actor.reader
          .ReadFunctionTable({
            userId: actor.userId,
            chatId: actor.chatId,
            forkId: actor.forkId,
            slotId: actor.slotId,
            ...(actor.versionId === undefined ? {} : { versionId: actor.versionId }),
            agent: actor.noteAgent ?? WRITER_AGENT
          })
          .pipe(Effect.result)
      : undefined
    if (table && Result.isFailure(table)) {
      yield* Effect.logWarning("Reading a run's saved functions failed", table.failure)
      return {
        _tag: "Refused",
        reason: "unread",
        message: "The saved JavaScript functions couldn't be read. Try again.",
        javaScript
      } as const
    }
    const outputs = input.outputs instanceof Map ? Object.fromEntries(input.outputs) : (input.outputs ?? {})
    const known = Object.entries(outputs).filter(([name]) => names.has(name))
    const groups = cardSkills.flatMap(({ id, label, description, tools, source }) =>
      source ? [] : [{ id, label, description, tools }]
    )
    const catalog: FrozenCatalog = {
      tools: [...offered.filter((tool) => !NATIVE_TOOLS.has(tool.name)).map(workTool), ...scripts.map(frozenTool)],
      ...(known.length ? { outputs: Object.fromEntries(known) } : {}),
      ...(groups.length ? { groups } : {}),
      images: parent ? parent.catalog?.images === true : images,
      scratch: true
    }
    const planned = yield* Effect.result(
      Effect.try({
        try: (): RunJavaScript => {
          const plan = planOffer({ mode, offered, loadingWire, catalog, functions: table?.success ?? null })
          if (parent && !(parent.wire && parent.offer)) throw new CatalogRefused("Its parent has no plan to share.")
          return asJson({
            mode,
            source,
            apiVersion,
            ...plan,
            ...(parent?.wire && parent.offer
              ? {
                  wire: parent.wire,
                  offer: plainOffer(forkOffer({ parent: parent.offer, javaScript: parent.wire, own: offered })),
                  loading: parent.loading ?? null
                }
              : {}),
            ...(stage ? { offered, cardSkills } : {})
          })
        },
        catch: (error) => error
      })
    )
    if (Result.isSuccess(planned))
      return { _tag: "Run", run: { javaScript: planned.success, scriptTools: scripts }, offer } as const
    if (!(planned.failure instanceof CatalogRefused))
      yield* Effect.logWarning("Making a run's JavaScript catalog failed", planned.failure)
    // A choice of its own is never run another way. Where the mode was inherited, direct calls go on.
    if (isExplicit(javaScript) || parent)
      return unusable(
        `JavaScript tool calls can't be used with this run's tools. ${
          planned.failure instanceof CatalogRefused ? planned.failure.message : "Their definitions couldn't be read."
        }`,
        javaScript
      )
    return { _tag: "Run", run: { javaScript: { mode: "off", source, apiVersion, withheld: mode } }, offer } as const
  })

/**
 * A resumed run's record where its offer isn't as it was frozen: the user changed the chat's tools or
 * its model. The same tools keep the `run_js` they were sent with, on whatever wire carries them now.
 * `was` is the direct offer the record was made for. Never for a fork, whose offer is its parent's.
 */
export const replannedJavaScript = (
  javaScript: RunJavaScript,
  was: ReadonlyArray<FrozenTool>,
  now: {
    readonly offered: ReadonlyArray<FrozenTool>
    readonly loadingWire: LoadingWire | undefined
    readonly images: boolean
  }
): JavaScriptPlan => {
  const { wire, catalog, functions, mode } = javaScript
  if (mode === "off" || !hasPlan(javaScript)) return { _tag: "Run", javaScript }
  if (!wire || !catalog || functions === undefined) return unusable(UNREAD, javaScript)
  // By definition, since the catalog documents and checks each tool by the one the model is offered.
  const work = (tools: ReadonlyArray<FrozenTool>) => [
    controlsOf(tools),
    tools.filter((tool) => !NATIVE_TOOLS.has(tool.name)).map(workTool)
  ]
  const sameTools = isDeepStrictEqual(work(was), work(now.offered))
  const stage = javaScript.offered ? { offered: now.offered } : {}
  if (sameTools && now.images === (catalog.images === true)) {
    if (isDeepStrictEqual(was, now.offered) && (now.loadingWire?.id ?? null) === javaScript.loading)
      return { _tag: "Run", javaScript }
    const offer = plainOffer(wireOffer({ ...directOffer(now.offered, now.loadingWire), javaScript: wire }))
    return {
      _tag: "Run",
      javaScript: asJson({ ...javaScript, ...stage, offer, loading: now.loadingWire?.id ?? null })
    }
  }
  const direct = new Set([...was, ...now.offered].map((tool) => tool.name))
  try {
    const plan = planOffer({
      mode,
      offered: now.offered,
      loadingWire: now.loadingWire,
      catalog: {
        ...catalog,
        tools: [
          ...now.offered.filter((tool) => !NATIVE_TOOLS.has(tool.name)).map(workTool),
          ...catalog.tools.filter((tool) => !direct.has(tool.name))
        ],
        images: now.images
      },
      functions
    })
    return { _tag: "Run", javaScript: asJson({ ...javaScript, ...stage, ...plan }) }
  } catch (error) {
    if (!(error instanceof CatalogRefused)) throw error
    return unusable(
      `Its JavaScript tool calls can't go on with the tools as they are now. ${error.message}`,
      javaScript
    )
  }
}

/**
 * The direct offer a resumed subagent's plan was frozen with, by its own definitions. Its requests go
 * on with that wire: a tool it has lost since is still named there, and a call to it is unavailable.
 * `saved`: its snapshot's tools, which after a follow-up can be more than its plan has. Never for a
 * fork, whose offer is its parent's.
 */
export const frozenChildOffer = (
  { mode, wire, offer, catalog }: RunJavaScript,
  saved: ReadonlyArray<FrozenTool>
): ReadonlyArray<FrozenTool> => {
  const controls = new Set(wire?.controls)
  const callable = new Map(catalog?.tools.map((tool) => [tool.name, tool]))
  const sent = mode === "mixed" ? new Set(offer?.tools.map((tool) => tool.name)) : undefined
  const direct = saved.flatMap((tool) => (controls.has(tool.name) ? [tool] : (callable.get(tool.name) ?? [])))
  if (!sent) return direct
  // Mixed says itself what was direct, a tool its snapshot doesn't list included.
  const listed = new Set(direct.map((tool) => tool.name))
  return [
    ...direct.filter((tool) => sent.has(tool.name)),
    ...[...callable.values()].filter((tool) => sent.has(tool.name) && !listed.has(tool.name))
  ]
}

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
 * `owner`: whose plan `frozen` is, for one that keeps it.
 */
export const priorChildJavaScript = (input: {
  readonly parent: RunJavaScript | undefined
  readonly frozen: unknown
  readonly keep: boolean
  readonly owner: Extract<PlanOwner, { readonly _tag: "Child" | "Fork" }>
}): JavaScriptPlan | undefined => {
  if (!input.keep) {
    const javaScript = childJavaScript(input.parent)
    return javaScript && { _tag: "Run", javaScript }
  }
  const parentUses = usesJavaScript(input.parent)
  const own = resumedJavaScript(input.frozen, { available: true }, input.owner)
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
