// The next reply's request with the agent runs its turn would start and the tools each would be
// offered (spec/JAVASCRIPT.md §3, §4, §10), for the preview of it. Each run is planned with what
// the generator plans it with (turnOffer.ts, agent/javaScript.ts), from the settings, tools,
// servers and saved functions as they are now at the position previewed. Nothing is saved, no
// script runs and no provider or server is asked anything; the turn plans all of it again.
//
// The messages are the assembler's (`NextRequest`). A reader can only guess what the reply's prompt
// says of its tools from the branch's last run (db/nextJavaScript.ts), so where the plan says
// otherwise, as at a first run or after a change of mode, they're assembled again with the plan's.
// The context chip asks for the same plan (`plannedTold`), so it counts the request it opens.
import type { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { type DraftRequest, type NextRunOffer, NextRequestUnavailable } from "@dreamspan/shared/inspectorApi.ts"
import type { McpConnection } from "@dreamspan/shared/mcp.ts"
import { noteAgentId, WRITER_AGENT } from "@dreamspan/shared/noteAudience.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import {
  manualSkippedBackgroundIds,
  type PlannedStage,
  planWorkflowStages,
  type ResolvedWorkflowSlots
} from "@dreamspan/shared/workflowResolution.ts"
import { Effect } from "effect"
import { isDeepStrictEqual } from "node:util"
import { offeredByGrants } from "../agent/approvals.ts"
import { dispatcherDefinition } from "../agent/dispatcher.ts"
import { admitsEffect } from "../agent/effects.ts"
import {
  firstDefinitions,
  freezeJavaScript,
  javaScriptAvailable,
  type JavaScriptPlan,
  mainScriptAccess,
  offersWork,
  planStageJavaScript,
  planWorkshopJavaScript,
  type RunJavaScript,
  usesJavaScript
} from "../agent/javaScript.ts"
import { recordedJavaScript } from "../agent/javascript/recordedOffer.ts"
import { mcpOutputs } from "../agent/javascript/toolDocs.ts"
import { loadingWireFor, planToolLoading } from "../agent/loadingPlan.ts"
import { defaultMode, planTurn } from "../agent/modes.ts"
import { frozenOffer } from "../agent/toolLoading.ts"
import { type FrozenTool, frozenTool, type OfferContext, offeredFor, type RolloutTool } from "../agent/tools.ts"
import {
  enabledServers,
  enabledStoryServers,
  mcpLoadingOverrides,
  mcpSkillOf,
  type McpWorkshopEntry
} from "../agent/tools/mcp.ts"
import { finishStageDefinition, synthesizeLegacySingleStageWorkflow } from "../agent/workflowEngine.ts"
import { javaScriptAssembly, javaScriptGuidance } from "../assembler/javaScriptPrompt.ts"
import type { ModelInput, SnapshotInputs } from "../assembler/types.ts"
import type { AppConfigShape } from "../config.ts"
import type { Reader } from "../db/Database.ts"
import type { ToldRun } from "../db/nextJavaScript.ts"
import { NextRequestUnbuilt } from "../db/ops.ts"
import type { ExecutionRegistry } from "../execution.ts"
import type { McpConnectionsShape } from "../mcp/McpConnections.ts"
import type { CapturedRequestTools } from "../providers/requestTools.ts"
import {
  plannerGone,
  presenceRefusal,
  replyEndings,
  replyTerms,
  stageToolResolver,
  storyWorkflowOf,
  unstagedTools,
  WORKFLOW_GONE
} from "./turnOffer.ts"

/** What the assembled next request says of its turn, and the models asked for (`NextRequest`'s `run`). */
export type NextRun = Pick<SnapshotInputs, "cards" | "model"> & {
  /** Absent where the assembly failed: it isn't known. */
  readonly speaker?: SnapshotInputs["speaker"]
  /** What the request was assembled with. */
  readonly told: ToldRun
  /** In the order asked for: null without a model, `failed` where it's gone. */
  readonly models: ReadonlyArray<ModelInput | { readonly failed: string } | null>
}

interface NextOfferDeps {
  readonly reader: Reader["Service"]
  readonly execution: ExecutionRegistry["Service"]
  readonly config: AppConfigShape
  readonly mcp: McpConnectionsShape | undefined
}

interface Position {
  readonly userId: UserId
  readonly chatId: ChatId
  readonly leafSlotId: SlotId | null
  readonly forkId: ForkId | null
}

type ModelPick = { readonly connection: ConnectionId; readonly model: ModelId }
type StageOffer = NonNullable<NextRunOffer["stage"]>

/** One agent run before its offer is final. */
interface PlannedRun {
  readonly stage?: StageOffer
  /** Null: the previewed request's own model. */
  readonly model: ModelPick | null
  readonly javaScript: JavaScriptPlan | undefined
  /** Null: a plain message, not a tool run. */
  readonly offer: {
    readonly tools: ReadonlyArray<RolloutTool<never>>
    /** What `offeredFor` is told of the run besides where it is. */
    readonly context: Pick<OfferContext, "contract" | "subagentModelPicks" | "availableImageModels">
    readonly servers: ReadonlyArray<McpWorkshopEntry>
    /** How it ends, after its own tools. */
    readonly endings: ReadonlyArray<FrozenTool>
    readonly noteAgent: string
    /** Its record is a stage's, in a turn of several. */
    readonly staged: boolean
  } | null
  readonly addsToolRun?: true
}

/** One planned: what's shown of it, and what's left to count of its definitions. */
interface FinishedRun {
  readonly shown: NextRunOffer
  /** The reply's: what its prompt says of its tools. */
  readonly told?: ToldRun
  /** It's stopped only by having no model. */
  readonly modelless?: true
  readonly count?: Parameters<Reader["Service"]["CountToolDefinitions"]>[0]["offers"][number]
}

const refusedOffer = (message: string, stage?: StageOffer): NextRunOffer => ({
  ...(stage ? { stage } : {}),
  refused: message
})
/** One that can't start whatever its tools are. */
const refusedRun = (message: string, stage?: StageOffer) => ({ refusal: refusedOffer(message, stage) })

/** The definitions of a request not sent, as a sent one's are captured. */
const captured = (tools: ReadonlyArray<{ readonly name: string }>): CapturedRequestTools => ({
  latest: "next",
  definitions: Object.fromEntries(tools.map((tool) => [tool.name, JSON.stringify(tool)])),
  attempts: { next: tools.map((tool) => tool.name) }
})

const isReply = (stage: StageOffer | undefined) => stage === undefined || stage.when === "reply"

/** The next turn as the chat's settings have it, to plan once its request says who speaks and with what. */
const nextTurn = (
  { reader, execution, config, mcp }: NextOfferDeps,
  position: Position,
  /** Where the next reply is read from (`NextContextAccess`). */
  at: Pick<Position, "leafSlotId" | "forkId">
) =>
  Effect.gen(function* () {
    const { userId, chatId } = position
    const chat = yield* reader.GetChat({ userId, chatId })
    const profile = execution.chatKinds.get(chat.kind)
    // The message the reply is shown after, as its turn reads it: one inserted below the tip counts.
    const { events, ...here } = yield* reader.StateAtDisplayPosition({
      userId,
      chatId,
      slotId: at.leafSlotId,
      forkId: at.forkId
    })
    const state = foldState(events)
    const defaults = yield* reader.GetGenerationDefaults({ userId }).pipe(Effect.orElseSucceed(() => null))
    const outside = profile?.allowsOutside === true

    // Which run or stages the turn has, as the generator branches (chat/ContextGenerator.ts).
    const workflow =
      profile === undefined || outside
        ? undefined
        : yield* reader
            .ReadStoryWorkflow(storyWorkflowOf(userId, state))
            .pipe(Effect.catchTag("NotFound", () => Effect.succeed("gone" as const)))
    const bound = workflow === "gone" ? undefined : workflow
    const unstaged =
      outside ||
      (profile !== undefined &&
        execution.orchestrationModes.get(profile.planner) !== defaultMode &&
        bound?.explicit !== true)
    const slots = bound && (JSON.parse(bound.resolvedSlotsJson) as ResolvedWorkflowSlots)
    const replyModel: ModelPick | null = unstaged ? null : (slots?.models["main"]?.models[0] ?? defaults?.model ?? null)
    const modelOf = (planned: PlannedStage): ModelPick | null =>
      planned.stage.kind === "reply" ? replyModel : (slots?.models[planned.stage.modelSlot]?.models[0] ?? replyModel)

    const legacy = bound !== undefined && !bound.explicit && state.agentEnabled === true
    const doc = bound && (legacy ? synthesizeLegacySingleStageWorkflow(state) : bound.doc)
    const keyOf = (pick: ModelPick) => `${pick.connection} ${pick.model}`
    const picks = new Map<string, ModelPick>()
    if (doc && !unstaged) {
      const { upstreamWaves, reply, downstreamWaves, backgroundStages } = planWorkflowStages(doc)
      for (const planned of [...upstreamWaves.flat(), reply, ...downstreamWaves.flat(), ...backgroundStages]) {
        const pick = modelOf(planned)
        if (pick) picks.set(keyOf(pick), pick)
      }
    }

    // One answer for all of it, as a turn asks once.
    const scripts = yield* javaScriptAvailable(config)
    const settings = { ...scripts, chat: state, defaults }
    const where = { reader, userId, chatId, forkId: here.forkId, leafSlotId: here.slotId, kind: chat.kind, execution }
    const usable = <T extends { readonly connection: McpConnection }>(entries: ReadonlyArray<T>) =>
      entries.filter((entry) => entry.connection.transport !== "stdio" || mcp?.localPrograms)

    if (profile === undefined || workflow === "gone")
      return {
        models: [],
        scripts: scripts.available,
        plan: (_run: NextRun, _replyOnly?: boolean): Effect.Effect<ReadonlyArray<FinishedRun>> =>
          Effect.succeed([{ shown: refusedOffer(profile ? WORKFLOW_GONE : "This chat kind is unavailable.") }])
      }

    /** A Workshop's turn, or a story's with a planner of its own. */
    const planUnstaged = (plainTurn: boolean) =>
      Effect.gen(function* () {
        const planned = planTurn(execution.orchestrationModes, state, chat.kind, profile.planner, null)
        if ("unavailable" in planned) return refusedRun(plannerGone(planned.unavailable))
        const { plan } = planned
        if (plainTurn || plan.strategy === "reply")
          return { model: null, javaScript: undefined, offer: null } satisfies PlannedRun
        const presence = presenceRefusal(state, plan)
        if (presence) return refusedRun(presence)
        const listed = !mcp
          ? []
          : outside
            ? enabledServers(yield* reader.McpWorkshopConnections({ userId, chatId }))
            : admitsEffect({ ...profile, allowsOutside: false }, "mcp")
              ? enabledStoryServers(yield* reader.McpStoryConnections({ userId }), state.agentMcp ?? {})
              : []
        const servers = usable(listed)
        const { tools } = yield* offeredByGrants(
          { registries: execution, reader, userId, chatId },
          unstagedTools({
            execution,
            chatKind: chat.kind,
            allowsOutside: outside,
            planned: plan.tools,
            mcp,
            mcpServers: servers
          })
        )
        const context = { contract: plan.contract }
        return {
          model: null,
          javaScript: outside
            ? planWorkshopJavaScript(settings)
            : planStageJavaScript({
                ...settings,
                stage: {},
                hasTools: yield* offersWork(tools, { ...where, ...context })
              }),
          offer: { tools, context, servers, endings: replyEndings(plan), noteAgent: WRITER_AGENT, staged: false }
        } satisfies PlannedRun
      })

    /** A story's stages, in the order they'd run; those only started by hand aren't part of the turn. */
    const planStages = (plainTurn: boolean, replyOnly: boolean) =>
      Effect.gen(function* () {
        const plan = planWorkflowStages(plainTurn ? getBuiltinWorkflow("plain")!.doc : doc!)
        const manual = manualSkippedBackgroundIds(plan, state.stageTriggers)
        const isLegacy = legacy && !plainTurn
        const resolveTools = stageToolResolver({
          execution,
          mcp,
          allMcpConnections: mcp ? yield* reader.McpStoryConnections({ userId }) : [],
          chatKind: chat.kind,
          state,
          resolvedSlots: slots!,
          imageModelKeys: bound!.imageModelKeys,
          mainModelChoice: replyModel,
          legacy: isLegacy
        })
        const inTurn = [
          ...plan.upstreamWaves.flat().map((planned) => ({ planned, when: "before" as const })),
          { planned: plan.reply, when: "reply" as const },
          ...plan.downstreamWaves.flat().map((planned) => ({ planned, when: "after" as const })),
          ...plan.backgroundStages.map((planned) => ({ planned, when: "background" as const }))
        ]
        const staged = inTurn.length > 1
        return yield* Effect.forEach(
          inTurn.filter(({ planned, when }) => (replyOnly ? when === "reply" : !manual.has(planned.stage.id))),
          ({ planned, when }) =>
            Effect.gen(function* () {
              const own = planned.stage
              const stage: StageOffer = { id: own.id, name: own.name, when }
              const model = modelOf(planned)
              const resolved = resolveTools(planned, model)
              const picked = {
                ...(resolved.subagentModelPicks ? { subagentModelPicks: resolved.subagentModelPicks } : {}),
                ...(resolved.availableImageModels ? { availableImageModels: resolved.availableImageModels } : {})
              }
              const hasTools = yield* offersWork(resolved.tools, { ...where, ...picked, contract: "final_text" })
              const javaScript = planStageJavaScript({ ...settings, stage: own, hasTools })
              const offer = {
                tools: resolved.tools,
                servers: resolved.mcpServers,
                noteAgent: noteAgentId(bound!.workflowRef, own),
                staged
              }
              if (own.kind !== "reply")
                return {
                  stage,
                  model,
                  javaScript,
                  offer: {
                    ...offer,
                    context: { ...picked, contract: "final_text" },
                    endings: [finishStageDefinition(planned, when === "before" && own.allowPass === true)]
                  }
                } satisfies PlannedRun
              const offersTools = resolved.tools.length > 0 || isLegacy
              const scripted = javaScript._tag === "Run" && usesJavaScript(javaScript.javaScript)
              const terms = replyTerms({ stage: own, state, hasTools: offersTools || scripted, passed: false })
              const presence = presenceRefusal(state, terms)
              if (presence && javaScript._tag === "Run") return refusedRun(presence, stage)
              return {
                stage,
                model,
                javaScript,
                ...(scripted && !offersTools ? { addsToolRun: true as const } : {}),
                offer:
                  offersTools || scripted
                    ? { ...offer, context: { ...picked, contract: terms.contract }, endings: terms.endings }
                    : null
              } satisfies PlannedRun
            })
        )
      })

    /** The run's offer as it would be frozen, with what's left to count. */
    const finish = (planned: PlannedRun, run: NextRun, models: ReadonlyMap<string, NextRun["models"][number]>) =>
      Effect.gen(function* () {
        const { stage, offer } = planned
        if (planned.javaScript?._tag === "Refused") return { shown: refusedOffer(planned.javaScript.message, stage) }
        const resolved = planned.model ? models.get(keyOf(planned.model)) : run.model
        if (resolved && "failed" in resolved) return { shown: refusedOffer(resolved.failed, stage) }
        const model = resolved ?? run.model
        if (!model) return { shown: refusedOffer("No model is chosen.", stage), modelless: true as const }
        const chosen = planned.javaScript?.javaScript
        const shown = (javaScript: RunJavaScript | undefined, sent: ReadonlyArray<string>): NextRunOffer => {
          const recorded = recordedJavaScript(javaScript, sent)
          return {
            ...(stage ? { stage } : {}),
            ...(recorded ? { javaScript: recorded } : {}),
            ...(recorded?.withheld === undefined
              ? {}
              : {
                  withheldReason: scripts.available
                    ? "Its tools can't be called from JavaScript"
                    : (scripts.unavailable ?? "JavaScript tool calls aren't available on this server")
                }),
            ...(planned.addsToolRun ? { addsToolRun: true } : {})
          }
        }
        if (offer === null)
          return { shown: shown(chosen, []), ...(isReply(stage) ? { told: { toolRun: false, javaScript: null } } : {}) }
        const servers = offer.servers.map((entry) => entry.connection)
        const loadingWire = loadingWireFor(execution, model)
        const loading = yield* planToolLoading(
          { execution, reader, userId },
          {
            kind: chat.kind,
            tools: yield* offeredFor(offer.tools, { ...where, ...offer.context }),
            model,
            skills: servers.map((connection) => mcpSkillOf(connection, !outside)),
            ...(servers.length ? { loading: mcpLoadingOverrides(offer.servers, !outside) } : {}),
            cards: outside ? run.cards.filter((card) => !state.playedByMe.includes(card.entity as never)) : []
          }
        )
        const offered: ReadonlyArray<FrozenTool> = [
          ...frozenOffer(loading.offer.tools, loading.offer.deferred, frozenTool),
          ...offer.endings,
          ...(loading.offer.deferred.size && loadingWire?.dispatcher
            ? [{ ...dispatcherDefinition, label: "Called a loaded tool", effect: "read" as const }]
            : [])
        ]
        // Only reads: the generator saves what this returns, and nothing here does.
        const frozen = yield* freezeJavaScript({
          actor: {
            execution,
            reader,
            userId,
            chatId,
            forkId: here.forkId,
            slotId: here.slotId,
            noteAgent: offer.noteAgent
          },
          javaScript: chosen,
          offered,
          tools: loading.offer.tools,
          cardSkills: loading.cardSkills,
          loadingWire,
          access: mainScriptAccess(outside),
          outputs: mcpOutputs(servers),
          images: model.vision !== false,
          ...(offer.staged ? { stage: { mcp } } : {})
        })
        if (frozen._tag === "Refused") return { shown: refusedOffer(frozen.message, stage) }
        const { javaScript } = frozen.run
        const { tools, waits } = firstDefinitions(javaScript, offered, loadingWire)
        return {
          shown: {
            ...shown(
              javaScript,
              tools.map((tool) => tool.name)
            ),
            ...(waits ? { loadsTools: true as const } : {})
          },
          ...(isReply(stage)
            ? { told: { toolRun: true, javaScript: javaScriptAssembly(javaScript).javaScript ?? null } }
            : {}),
          count: {
            model: JSON.stringify(model),
            tools: JSON.stringify(captured(tools)),
            frozen: JSON.stringify([...offered, ...(javaScript?.wire ? [javaScript.wire.tool] : [])]),
            // The reply's is in the messages; the other stages' messages aren't known.
            guidance: isReply(stage) ? null : javaScriptGuidance(javaScript)
          }
        }
      }).pipe(Effect.map((finished): FinishedRun => finished))

    return {
      /** The models its stages use, for `NextRequest` to resolve. */
      models: [...picks.values()],
      scripts: scripts.available,
      /** `replyOnly`: just the run that writes the reply. */
      plan: (run: NextRun, replyOnly = false) =>
        Effect.gen(function* () {
          const models = new Map([...picks.keys()].map((key, i) => [key, run.models[i] ?? null]))
          // A reply by a character the user plays runs no stage. Where who speaks isn't known, neither is
          // that, so only what stops either is found.
          const plainTurn =
            run.speaker === undefined
              ? state.playedByMe.length > 0
              : run.speaker !== null && state.playedByMe.includes(run.speaker as never)
          const planned: ReadonlyArray<PlannedRun | ReturnType<typeof refusedRun>> = unstaged
            ? [yield* planUnstaged(plainTurn)]
            : yield* planStages(plainTurn, replyOnly)
          return yield* Effect.forEach(planned, (one) =>
            "refusal" in one ? Effect.succeed<FinishedRun>({ shown: one.refusal }) : finish(one, run, models)
          )
        })
    }
  })

/** What the plan says the reply's prompt is told, where that isn't what `run` was assembled with. */
const toldInstead = (finished: ReadonlyArray<FinishedRun>, run: NextRun) => {
  const told = finished.find((one) => one.told !== undefined)?.told
  return told === undefined || isDeepStrictEqual(told, run.told) ? undefined : told
}

/** For the context chip: what the next reply's prompt is told, where its reader guessed something else. */
export const plannedTold = (deps: NextOfferDeps, position: Position, run: NextRun) =>
  Effect.gen(function* () {
    const turn = yield* nextTurn(deps, position, yield* deps.reader.NextContextAccess(position))
    return toldInstead(yield* turn.plan(run, true), run)
  })

/**
 * The next reply's request and its agent runs. Null where no model is chosen; it fails with why,
 * and what else stops the turn, where the request can't be built or more than the model is missing.
 */
export const nextRequest = (
  deps: NextOfferDeps,
  position: Position,
  /** Where the next reply is read from (`NextContextAccess`). */
  at: Pick<Position, "leafSlotId" | "forkId">
) =>
  Effect.gen(function* () {
    const { reader, execution } = deps
    const turn = yield* nextTurn(deps, position, at)
    const assembled = (more: Pick<Parameters<typeof reader.NextRequest>[0], "models" | "planned">) =>
      reader
        .NextRequest({
          ...position,
          builtinWorkshop: execution.previewsWorkshopDefaults(),
          javaScriptAvailable: turn.scripts,
          ...more
        })
        .pipe(Effect.catchTag("NextRequestUnbuilt", (unbuilt) => Effect.succeed(unbuilt)))
    const first = yield* assembled({ models: turn.models })
    const run = JSON.parse(first.run) as NextRun
    const finished = yield* turn.plan(run)
    const planned = first instanceof NextRequestUnbuilt ? undefined : toldInstead(finished, run)
    const next = planned === undefined ? first : yield* assembled({ planned })

    if (next instanceof NextRequestUnbuilt) {
      const runs = finished.flatMap(({ shown, modelless }) =>
        shown.refused === undefined || modelless || shown.refused === next.message ? [] : [shown]
      )
      if (next.reason === "no_model" && runs.length === 0) return null
      return yield* new NextRequestUnavailable({ message: next.message, runs })
    }

    const offers = finished.flatMap((one) => (one.count ? [one.count] : []))
    const counted = offers.length ? yield* reader.CountToolDefinitions({ offers }) : []
    let i = 0
    const { run: _run, ...request } = next
    return {
      ...request,
      runs: finished.map((one): NextRunOffer => {
        if (!one.count) return one.shown
        const { toolDeclarations, guidanceTokens } = counted[i++]!
        return { ...one.shown, toolDeclarations, ...(guidanceTokens === null ? {} : { guidanceTokens }) }
      })
    } satisfies DraftRequest
  })
