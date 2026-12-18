// Non-blocking 4th-role Sidecar runner (spec/IMAGE-MODELS-AND-SIDECAR.md §4):
// executes sidecar turns as linked child rollouts (`spawned_by_rollout_id`, `role = 'sidecar'`)
// either concurrently with Write (`during_write` after Prep) or non-blocking after Write (`after_write`),
// as well as on-demand via `RunSidecar`. Preserves KV-cache prefix alignment when sharing a model
// with Prep or Write.
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import {
  parseImageModelPick,
  parsePostSyncModelPick,
  parsePrepModelPick,
  resolveAgentSettings
} from "@dreamspan/shared/agentDefaults.ts"
import { sidecarContract, sidecarInstructions } from "@dreamspan/shared/agentInstructions.ts"
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { NotFound } from "@dreamspan/shared/errors.ts"
import { uuidv7 } from "@dreamspan/shared/id.ts"
import type { RefId, RevisionId } from "@dreamspan/shared/library.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { foldState, type FoldableEvent } from "@dreamspan/shared/state.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Stream } from "effect"
import { makePermit } from "../agent/approvals.ts"
import { dispatcherDefinition } from "../agent/dispatcher.ts"
import { loadingWireFor, planToolLoading, type skillMarkerInput } from "../agent/loadingPlan.ts"
import { makeRolloutMediaHost } from "../agent/mediaHost.ts"
import { DEFAULT_SIDECAR_TOOL_IDS, buildTurnPrep, extractSplitPrep } from "../agent/splitTurn.ts"
import { frozenOffer } from "../agent/toolLoading.ts"
import { type FrozenTool, type RolloutTool, finishSidecarDefinition, frozenTool } from "../agent/tools.ts"
import {
  type McpWorkshopEntry,
  enabledSidecarServers,
  mcpLoadingOverrides,
  mcpOfferTools,
  mcpSkillOf,
  readResultTool
} from "../agent/tools/mcp.ts"
import { VISUAL_MEDIA_TOOL_IDS } from "../agent/tools/visualMedia.ts"
import { buildStoryAssetsManifest } from "../agent/visualAssetsManifest.ts"
import type { Generation } from "../assembler/types.ts"
import { AppConfig } from "../config.ts"
import { Reader, Writer } from "../db/Database.ts"
import { executionRegistry, toolForKind } from "../execution.ts"
import { MediaHolds } from "../importer/MediaHolds.ts"
import { McpConnections } from "../mcp/McpConnections.ts"
import { Providers } from "../providers/Providers.ts"
import { ChatHub } from "./ChatHub.ts"
import { hydrateMessageImages } from "./messageImages.ts"
import { Notices } from "./Notices.ts"
import type { GenerationRequest } from "./Generator.ts"

export interface SidecarLaunchInput {
  readonly userId: UserId
  readonly chatId: ChatId
  readonly forkId: ForkId | null
  readonly slotId: SlotId
  readonly versionId: VersionId
  readonly parentRolloutId: string
  readonly leafSlotId: SlotId | null
  readonly model: { readonly connection: ConnectionId; readonly model: ModelId }
  readonly defaultImageModel?: { readonly connection: ConnectionId; readonly model: ModelId } | null
  readonly timing: "during_write" | "after_write"
  readonly tools: ReadonlyArray<RolloutTool<never>>
  readonly mcpServers?: ReadonlyArray<McpWorkshopEntry>
  readonly mcpChoices?: Readonly<Record<string, boolean>>
  readonly assemblyNow?: number
  readonly partialBatch?: boolean
  readonly admittedLore?: {
    readonly stamp: string
    readonly lore: ReadonlyArray<{ readonly entry: string; readonly probability: number }>
  }
  readonly referenceManifest?: string
  readonly markerSkills?: ReturnType<typeof skillMarkerInput>
  readonly turnPrep?: string
  readonly writtenReply?: string
  readonly writtenReasoning?: string
  readonly speakerCardOnly: boolean
  readonly turnCap?: number
  readonly request: GenerationRequest
}

interface ActiveSidecar {
  readonly userId: UserId
  readonly chatId: ChatId
  readonly versionId: VersionId
  label: string
  steps: ReadonlyArray<RolloutStep>
  fiber: Fiber.Fiber<void, never> | undefined
}

const currentLabelOf = (steps: ReadonlyArray<RolloutStep>): string => {
  const running = [...steps].reverse().find((s) => s.kind === "tool" && s.status === "running")
  if (running && running.kind === "tool") {
    return running.progress || running.label || "Working…"
  }
  const last = [...steps].reverse().find((s) => s.kind === "tool")
  if (last && last.kind === "tool") return last.label || "Working…"
  return "Working…"
}

const presetBindingOf = (state: ReturnType<typeof foldState>) => {
  const b = state.presetBindings[""]
  if (!b) return null
  return {
    ...(b.ref ? { ref: b.ref as RefId } : {}),
    ...(b.revision ? { revision: b.revision as RevisionId } : {})
  }
}

export class SidecarRunner extends Context.Service<
  SidecarRunner,
  {
    readonly launch: (input: SidecarLaunchInput) => Effect.Effect<void>
    readonly cancelInternal: (versionId: VersionId) => Effect.Effect<void>
    readonly stop: (userId: UserId, versionId: VersionId) => Effect.Effect<boolean>
    readonly liveIn: (chatId: ChatId) => Array<{
      readonly versionId: VersionId
      readonly label?: string
      readonly steps?: ReadonlyArray<RolloutStep>
    }>
    readonly runManual: (input: {
      readonly userId: UserId
      readonly versionId: VersionId
      readonly forkId?: ForkId | null
    }) => Effect.Effect<boolean, NotFound>
  }
>()("rp/chat/SidecarRunner") {
  static readonly layer = Layer.effect(
    SidecarRunner,
    Effect.gen(function* () {
      const reader = yield* Reader
      const writer = yield* Writer
      const hub = yield* ChatHub
      const notices = yield* Notices
      const config = yield* AppConfig
      const execution = yield* executionRegistry
      const providersOpt = yield* Effect.serviceOption(Providers)
      const mcpOpt = yield* Effect.serviceOption(McpConnections)
      const holdsOpt = yield* Effect.serviceOption(MediaHolds)
      const scope = yield* Effect.scope

      const active = new Map<VersionId, ActiveSidecar>()

      const cancelInternal = (versionId: VersionId) =>
        Effect.gen(function* () {
          const entry = active.get(versionId)
          if (!entry) return
          active.delete(versionId)
          if (entry.fiber) yield* Fiber.interrupt(entry.fiber)
        })

      const launch = (input: SidecarLaunchInput): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (Option.isNone(providersOpt)) return
          const providers = providersOpt.value
          const outputStrategy = execution.replies.get("reply")
          const agentStrategy = execution.replyStrategies.get("agent")
          if (!outputStrategy || !agentStrategy) return

          yield* cancelInternal(input.versionId)

          const entry: ActiveSidecar = {
            userId: input.userId,
            chatId: input.chatId,
            versionId: input.versionId,
            label: "Starting…",
            steps: [],
            fiber: undefined
          }
          active.set(input.versionId, entry)
          hub.publish(input.chatId, {
            _tag: "Sidecar",
            versionId: input.versionId,
            status: "running",
            label: entry.label
          })

          let failureMessage: string | undefined
          const runEffect = Effect.gen(function* () {
            const hasVisualTools = input.tools.some((t) => VISUAL_MEDIA_TOOL_IDS.has(t.id))
            const hasMcpTools = input.tools.some((t) => t.id.startsWith("mcp:"))
            const assetsManifest = hasVisualTools
              ? yield* buildStoryAssetsManifest(reader, {
                  userId: input.userId,
                  chatId: input.chatId,
                  forkId: input.forkId,
                  leafSlotId: input.leafSlotId
                })
              : ""

            const assembled = yield* reader
              .AssembleContext({
                userId: input.userId,
                chatId: input.chatId,
                slotId: input.slotId,
                versionId: input.versionId,
                forkId: input.forkId,
                now: input.assemblyNow ?? Date.now(),
                timeZone: "UTC",
                frozen: null,
                ...(input.partialBatch ? { partialBatch: input.partialBatch } : {}),
                includeVersionState: input.timing === "after_write",
                model: input.model,
                ...(input.admittedLore ? { decisions: input.admittedLore } : {}),
                agent: {
                  instructions: sidecarInstructions(
                    input.tools.map((t) => t.id),
                    input.timing
                  ),
                  splitContract: sidecarContract(),
                  speakerCardOnly: input.speakerCardOnly,
                  splitPhase: "sidecar",
                  ...(input.referenceManifest ? { referenceManifest: input.referenceManifest } : {}),
                  ...(assetsManifest ? { assetsManifest } : {}),
                  ...(hasMcpTools && input.markerSkills ? { skills: input.markerSkills } : {}),
                  ...(input.turnPrep ? { turnPrep: input.turnPrep } : {}),
                  ...(input.writtenReply ? { writtenReply: input.writtenReply } : {}),
                  ...(input.writtenReasoning ? { writtenReasoning: input.writtenReasoning } : {})
                }
              })
              .pipe(Effect.mapError((e) => new Error(String(e))))

            const sidecarGen = JSON.parse(assembled.generation) as Generation
            const sidecarModel = sidecarGen.model
            if (!sidecarModel) return

            const sidecarMcpServers = input.mcpServers ?? []
            const sidecarLoading = yield* planToolLoading(
              { execution, reader, userId: input.userId },
              {
                kind: "rp",
                tools: input.tools,
                model: sidecarModel,
                skills: sidecarMcpServers.map((entry) => mcpSkillOf(entry.connection, true)),
                ...(sidecarMcpServers.length ? { loading: mcpLoadingOverrides(sidecarMcpServers, true) } : {}),
                cards: []
              }
            )
            const sidecarLoadingWire = loadingWireFor(execution, sidecarModel)
            const sidecarFrozen: ReadonlyArray<FrozenTool> = [
              ...frozenOffer(sidecarLoading.offer.tools, sidecarLoading.offer.deferred, frozenTool),
              finishSidecarDefinition,
              ...(sidecarLoading.offer.deferred.size && sidecarLoadingWire?.dispatcher
                ? [{ ...dispatcherDefinition, label: "Called a loaded tool", effect: "read" as const }]
                : [])
            ]
            const sidecarRolloutId = uuidv7()
            const snapshot = JSON.stringify({
              ...JSON.parse(assembled.snapshot),
              sidecar: { versionId: input.versionId },
              agent: {
                mode: "default",
                contract: "final_text",
                turnCap: Math.min(6, input.turnCap ?? 6),
                inspection: sidecarGen.inspection,
                tools: sidecarFrozen
              }
            })

            yield* writer
              .StartSidecarRollout({
                userId: input.userId,
                parentRolloutId: input.parentRolloutId,
                rolloutId: sidecarRolloutId,
                connectionId: sidecarModel.connectionId as ConnectionId,
                modelId: sidecarModel.modelId as ModelId,
                snapshot,
                mode: "default",
                forkId: input.forkId,
                versionId: input.versionId
              })
              .pipe(Effect.mapError((e) => new Error(String(e))))

            const finishRollout = (status: "completed" | "failed" | "stopped", error: string | null) =>
              writer
                .FinishRollout({
                  userId: input.userId,
                  rolloutId: sidecarRolloutId,
                  versionId: input.versionId,
                  status,
                  error
                })
                .pipe(Effect.catch(() => Effect.void))

            const media = makeRolloutMediaHost({
              dataDir: config.dataDir,
              userId: input.userId,
              chatId: input.chatId,
              versionId: input.versionId,
              rolloutId: sidecarRolloutId,
              reader,
              writer,
              providers,
              ...(Option.isSome(holdsOpt) ? { holds: holdsOpt.value } : {}),
              ...(input.request.autoGuard !== undefined ? { auto: input.request.autoGuard } : {}),
              defaultImageModel: input.defaultImageModel ?? null
            })

            const choicesNow = reader
              .StateEventsAt({
                userId: input.userId,
                chatId: input.chatId,
                slotId: input.leafSlotId,
                forkId: input.forkId
              })
              .pipe(
                Effect.map((events) => foldState(events as unknown as ReadonlyArray<FoldableEvent>).agentMcp ?? {}),
                Effect.orElseSucceed(() => ({}) as Readonly<Record<string, boolean>>)
              )

            const stream = agentStrategy.run({
              purpose: "generation",
              request: input.request,
              generation: sidecarGen,
              rolloutId: sidecarRolloutId,
              output: outputStrategy.create({
                prefix: null,
                request: input.request,
                generation: sidecarGen,
                rolloutId: sidecarRolloutId
              }),
              providers,
              agent: {
                plan: {
                  strategy: "agent",
                  tools: input.tools.map((t) => t.id),
                  contract: "final_text",
                  turnCap: Math.min(6, input.turnCap ?? 6)
                },
                mode: "default",
                allowsOutside: false,
                tools: sidecarLoading.offer.tools,
                offered: sidecarFrozen,
                kind: "rp",
                cardSkills: sidecarLoading.cardSkills,
                ...(sidecarLoadingWire ? { loadingWire: sidecarLoadingWire } : {}),
                reader,
                writer,
                media,
                permit: makePermit({
                  registries: execution,
                  reader,
                  writer,
                  userId: input.userId,
                  chatId: input.chatId,
                  rolloutId: sidecarRolloutId,
                  story: { mcpChoices: input.mcpChoices ?? {}, choicesNow }
                }),
                onChanged: (target) => {
                  hub.publish(target, { _tag: "Reload" })
                },
                onState: () => hub.publish(input.chatId, { _tag: "State" }),
                onDisplayChanged: () => notices.publish(input.userId, { _tag: "DisplayPrefsChanged" }),
                onLibraryChanged: () => notices.publish(input.userId, { _tag: "LibraryChanged" }),
                splitPhase: {
                  kind: "sidecar",
                  onSteps: (steps) => {
                    entry.steps = steps
                    entry.label = currentLabelOf(steps)
                    hub.publish(input.chatId, {
                      _tag: "Sidecar",
                      versionId: input.versionId,
                      status: "running",
                      label: entry.label,
                      steps: [...steps]
                    })
                  }
                }
              },
              resolveImages: (assembledReq) =>
                hydrateMessageImages(
                  assembledReq,
                  sidecarModel,
                  (id) => reader.GetMediaFile({ userId: input.userId, mediaId: id }),
                  config.dataDir
                )
            })

            yield* Stream.runDrain(stream).pipe(
              Effect.onExit((exit) => {
                const status = Exit.isSuccess(exit)
                  ? "completed"
                  : Cause.hasInterruptsOnly(exit.cause)
                    ? "stopped"
                    : "failed"
                const errText = Exit.isFailure(exit)
                  ? Option.getOrNull(
                      Option.map(Cause.findErrorOption(exit.cause), (e) => (e instanceof Error ? e.message : String(e)))
                    )
                  : null
                if (errText) failureMessage = errText.slice(0, 240)
                return finishRollout(status, errText)
              })
            )
          }).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (active.get(input.versionId) === entry) active.delete(input.versionId)
                const status = Exit.isSuccess(exit)
                  ? ("done" as const)
                  : Cause.hasInterruptsOnly(exit.cause)
                    ? ("stopped" as const)
                    : ("failed" as const)
                const errLabel =
                  status === "failed"
                    ? (failureMessage ??
                      (Exit.isFailure(exit)
                        ? Option.getOrUndefined(
                            Option.map(Cause.findErrorOption(exit.cause), (e) =>
                              (e instanceof Error ? e.message : String(e)).slice(0, 240)
                            )
                          )
                        : undefined))
                    : undefined
                hub.publish(input.chatId, {
                  _tag: "Sidecar",
                  versionId: input.versionId,
                  status,
                  ...(errLabel ? { label: errLabel } : {}),
                  ...(entry.steps.length > 0 ? { steps: [...entry.steps] } : {})
                })
                hub.publish(input.chatId, { _tag: "Reload" })
                hub.publish(input.chatId, { _tag: "State" })
              })
            ),
            Effect.catch((error) =>
              Effect.logWarning(`Sidecar failed for version ${input.versionId}`, error).pipe(Effect.asVoid)
            )
          )

          entry.fiber = yield* Effect.forkIn(runEffect, scope)
        })

      const stop = (userId: UserId, versionId: VersionId): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          const entry = active.get(versionId)
          if (!entry || entry.userId !== userId) return false
          yield* cancelInternal(versionId)
          return true
        })

      const liveIn = (chatId: ChatId) => {
        const out: Array<{
          readonly versionId: VersionId
          readonly label?: string
          readonly steps?: ReadonlyArray<RolloutStep>
        }> = []
        for (const entry of active.values()) {
          if (entry.chatId !== chatId) continue
          out.push({
            versionId: entry.versionId,
            label: entry.label,
            ...(entry.steps.length > 0 ? { steps: [...entry.steps] } : {})
          })
        }
        return out
      }

      const runManual = ({
        userId,
        versionId,
        forkId
      }: {
        readonly userId: UserId
        readonly versionId: VersionId
        readonly forkId?: ForkId | null
      }): Effect.Effect<boolean, NotFound> =>
        Effect.gen(function* () {
          const material = yield* reader
            .SplitSwipeMaterial({ userId, versionId })
            .pipe(
              Effect.catchTag(["StorageError", "RpcClientError"], () =>
                Effect.fail(new NotFound({ entity: "version", id: versionId }))
              )
            )
          const chatId = material.chatId
          const slotId = material.slotId
          const [chatRow, defaults] = yield* Effect.all([
            reader
              .GetChat({ userId, chatId })
              .pipe(
                Effect.catchTag(["StorageError", "RpcClientError"], () =>
                  Effect.fail(new NotFound({ entity: "chat", id: chatId }))
                )
              ),
            reader.GetGenerationDefaults({ userId }).pipe(Effect.orElseSucceed(() => null))
          ])
          const effectiveFork = forkId ?? chatRow.currentForkId
          const slot = yield* reader
            .GetSlot({ userId, slotId, forkId: effectiveFork })
            .pipe(
              Effect.catchTag(["StorageError", "RpcClientError"], () =>
                Effect.fail(new NotFound({ entity: "slot", id: slotId }))
              )
            )
          const versions = yield* reader
            .ListVersions({ userId, slotId, forkId: effectiveFork })
            .pipe(Effect.orElseSucceed(() => []))
          const version = versions.find((v) => v.id === versionId) ?? slot.entry.version
          if (!version || version.id !== versionId) return yield* new NotFound({ entity: "version", id: versionId })

          const events = yield* reader
            .StateEventsAt({ userId, chatId, slotId: slot.entry.parentSlotId, forkId: effectiveFork })
            .pipe(Effect.orElseSucceed(() => []))
          const state = foldState(events as unknown as ReadonlyArray<FoldableEvent>)
          const presetBinding = presetBindingOf(state)
          const presetDefaults = yield* reader
            .GetPresetAgentDefaults({
              userId,
              binding: presetBinding
            })
            .pipe(Effect.orElseSucceed(() => null))
          const resolved = resolveAgentSettings(state, presetDefaults, defaults)

          const writeModel =
            material.connectionId && material.modelId
              ? { connection: material.connectionId, model: material.modelId }
              : (defaults?.model ?? null)
          if (!writeModel) return false

          const chatSummarizer = state.modelBindings["summarizer"]
          const summaryModelChoice =
            chatSummarizer && chatSummarizer.connection && chatSummarizer.model
              ? { connection: chatSummarizer.connection as ConnectionId, model: chatSummarizer.model as ModelId }
              : (defaults?.lcm?.summarizer ?? null)

          const parsedPrep = parsePrepModelPick(resolved.prepModel)
          const prepModel =
            parsedPrep.kind === "model"
              ? { connection: parsedPrep.connection as ConnectionId, model: parsedPrep.model as ModelId }
              : parsedPrep.kind === "summary" && summaryModelChoice
                ? summaryModelChoice
                : writeModel

          const parsedSidecar = parsePostSyncModelPick(resolved.sidecarModel)
          const sidecarModel: { readonly connection: ConnectionId; readonly model: ModelId } =
            parsedSidecar.kind === "model"
              ? { connection: parsedSidecar.connection as ConnectionId, model: parsedSidecar.model as ModelId }
              : parsedSidecar.kind === "prep"
                ? prepModel
                : parsedSidecar.kind === "write"
                  ? writeModel
                  : parsedSidecar.kind === "summary" && summaryModelChoice
                    ? summaryModelChoice
                    : prepModel

          const parsedImg = parseImageModelPick(resolved.imageModel)
          const defaultImageModel = parsedImg
            ? { connection: parsedImg.connection as ConnectionId, model: parsedImg.model as ModelId }
            : (defaults?.imageModel ?? null)

          const desiredIds = resolved.sidecarTools ?? DEFAULT_SIDECAR_TOOL_IDS
          const builtinTools: Array<RolloutTool<never>> = desiredIds.flatMap((id) => {
            const tool = toolForKind(execution, "rp", id)
            return tool ? [tool] : []
          })
          const sidecarMcpServers: ReadonlyArray<McpWorkshopEntry> = Option.isSome(mcpOpt)
            ? yield* reader.McpStoryConnections({ userId }).pipe(
                Effect.map((conns) =>
                  enabledSidecarServers(conns, resolved.mcpChoices, resolved.mcpSidecarChoices).filter(
                    (s) => s.connection.transport !== "stdio" || mcpOpt.value.localPrograms
                  )
                ),
                Effect.orElseSucceed(() => [] as Array<McpWorkshopEntry>)
              )
            : []
          const mcpTools: ReadonlyArray<RolloutTool<never>> =
            Option.isSome(mcpOpt) && sidecarMcpServers.length > 0 ? mcpOfferTools(mcpOpt.value, sidecarMcpServers) : []

          const allTools: ReadonlyArray<RolloutTool<never>> = [
            ...builtinTools,
            ...mcpTools,
            ...(mcpTools.length > 0 ? [readResultTool as unknown as RolloutTool<never>] : [])
          ]
          if (allTools.length === 0) return false

          let turnPrep = ""
          if (material.transcript) {
            try {
              const transcript = JSON.parse(material.transcript) as ReadonlyArray<AgentMessage>
              const snap = JSON.parse(material.snapshot) as {
                readonly agent?: { readonly tools?: ReadonlyArray<FrozenTool> }
              }
              const extracted = extractSplitPrep(transcript)
              turnPrep = buildTurnPrep(extracted.prepMessages, snap.agent?.tools ?? [], extracted.handoff)
            } catch {
              // ignore
            }
          }

          yield* launch({
            userId,
            chatId,
            forkId: effectiveFork,
            slotId,
            versionId,
            parentRolloutId: material.rolloutId,
            leafSlotId: slot.entry.parentSlotId,
            model: sidecarModel,
            defaultImageModel,
            timing: "after_write",
            tools: allTools,
            mcpServers: sidecarMcpServers,
            mcpChoices: resolved.mcpChoices,
            ...(turnPrep ? { turnPrep } : {}),
            writtenReply: version.content,
            speakerCardOnly: state.cardsRotation === true,
            turnCap: resolved.requestCap,
            request: {
              userId,
              chatId,
              slotId,
              versionId,
              ...(effectiveFork ? { forkId: effectiveFork } : {})
            }
          })
          return true
        })

      return SidecarRunner.of({
        launch,
        cancelInternal,
        stop,
        liveIn,
        runManual
      })
    })
  )
}
