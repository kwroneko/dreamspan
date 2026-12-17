import { Notices } from "./Notices.ts"
import { admitsEffect, outsideEffect } from "../agent/effects.ts"
import { toolForKind } from "../execution.ts"
import { storyReadStamp, type ContinuousSnapshot } from "../agent/continuity.ts"
import { AppConfig } from "../config.ts"
import { hydrateMessageImages } from "./messageImages.ts"
import { executionRegistry } from "../execution.ts"
import { Summarizer } from "../lcm/Summarizer.ts"
// The real generator: assembly, rollout, provider stream (ARCHITECTURE §15, "Generation").
import { uuidv7 } from "@dreamspan/shared/id.ts"
import { type SlotId, type VersionId } from "@dreamspan/shared/chat.ts"
import type { ConnectionId, ModelId } from "@dreamspan/shared/providers.ts"
import { Cause, Effect, Exit, Layer, Option, Stream } from "effect"
import { type ContextSnapshot, type Generation, generationOf } from "../assembler/types.ts"
import { Reader, Writer } from "../db/Database.ts"
import { Providers } from "../providers/Providers.ts"
import { GenerationFailed, type GenerationRequest, Generator } from "./Generator.ts"
import { throughParse } from "./replySections.ts"
import { ChatHub } from "./ChatHub.ts"
import {
  parseImageModelPick,
  parsePostSyncModelPick,
  parsePrepModelPick,
  parseSidecarModelPick,
  resolveAgentSettings
} from "@dreamspan/shared/agentDefaults.ts"
import {
  postSyncContract,
  postSyncInstructions,
  prepContract,
  prepInstructions
} from "@dreamspan/shared/agentInstructions.ts"
import { type ReplySections, sectionsDisplay } from "@dreamspan/shared/replySections.ts"
import type { RolloutStep } from "@dreamspan/shared/agent.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { RefId, RevisionId } from "@dreamspan/shared/library.ts"
import { planTurn } from "../agent/modes.ts"
import type { OutputContract } from "../agent/modes.ts"
import {
  buildTurnPrep,
  DEFAULT_SIDECAR_TOOL_IDS,
  DM_WRITER_TOOL_IDS,
  POST_SYNC_TOOL_IDS,
  WRITE_DM_TOOL_IDS,
  type PrepHandoff
} from "../agent/splitTurn.ts"
import { makeRolloutMediaHost } from "../agent/mediaHost.ts"
import { VISUAL_MEDIA_TOOL_IDS } from "../agent/tools/visualMedia.ts"
import { buildStoryAssetsManifest } from "../agent/visualAssetsManifest.ts"
import { SidecarRunner } from "./SidecarRunner.ts"
import type { Tool } from "@earendil-works/pi-ai"
import {
  finishPostDefinition,
  finishPrepDefinition,
  type FrozenTool,
  frozenTool,
  offeredFor,
  type RolloutTool,
  noReplyDefinition,
  sendMessageDefinition,
  sendMessageWithPresence,
  severalMessageDefinition,
  prepareToolSnapshots,
  toolWriter
} from "../agent/tools.ts"
import { makePermit, offeredByGrants } from "../agent/approvals.ts"
import { makeLibrarySight } from "../agent/librarySight.ts"
import { loaderFor, loadingWireFor, offerableTools, planToolLoading, skillMarkerInput } from "../agent/loadingPlan.ts"
import { dispatcherDefinition } from "../agent/dispatcher.ts"
import { frozenOffer, type Skill } from "../agent/toolLoading.ts"
import { DecisionEngine } from "../decision/engine.ts"
import { RefusalJudge } from "../decision/RefusalJudge.ts"
import { McpConnections } from "../mcp/McpConnections.ts"
import { STORY_REF_TOOLS } from "../agent/tools/storyFiles.ts"
import { WorkshopFiles } from "../files/WorkshopFiles.ts"
import { MediaHolds } from "../importer/MediaHolds.ts"
import {
  enabledServers,
  enabledSidecarServers,
  enabledStoryServers,
  mcpLoadingOverrides,
  mcpOfferTools,
  mcpSkillOf,
  mcpToolFromFrozen,
  readResultTool
} from "../agent/tools/mcp.ts"
import type { LoreAdmission, LoreInput } from "../decision/points/lore.ts"

/** What a failed storage or worker call says on the version: the details stay in the log. */
const serverFailure = (operation: string) => (error: unknown) =>
  Effect.logError(`${operation} failed`, error).pipe(
    Effect.andThen(
      Effect.fail(new GenerationFailed({ class: "server", message: "The server couldn't prepare the request." }))
    )
  )

export const layer = Layer.effect(
  Generator,
  Effect.gen(function* () {
    const execution = yield* executionRegistry
    const summaries = yield* Summarizer
    const reader = yield* Reader
    const writer = yield* Writer
    const providers = yield* Providers
    const config = yield* AppConfig
    const hub = yield* ChatHub
    const notices = yield* Notices
    // Optional, as decision models are (DESIGN §7.6): without the engine the keywords decide.
    const decisions = yield* Effect.serviceOption(DecisionEngine)
    const refusalJudge = Option.getOrUndefined(yield* Effect.serviceOption(RefusalJudge))
    // MCP servers' tools (spec/MCP.md M2), where the server runs the MCP client.
    const mcp = Option.getOrUndefined(yield* Effect.serviceOption(McpConnections))
    const workshopFiles = Option.getOrUndefined(yield* Effect.serviceOption(WorkshopFiles))
    const sidecarRunner = Option.getOrUndefined(yield* Effect.serviceOption(SidecarRunner))
    const mediaHolds = Option.getOrUndefined(yield* Effect.serviceOption(MediaHolds))

    // Rollouts a previous process left running ended with it; their versions were
    // interrupted the same way (Generations).
    const { interrupted } = yield* writer.InterruptRollouts()
    if (interrupted > 0) yield* Effect.logWarning(`${interrupted} rollouts were interrupted by the last shutdown`)

    const finishing = (request: GenerationRequest, rolloutId: string) => (exit: Exit.Exit<unknown, unknown>) =>
      writer
        .FinishRollout({
          userId: request.userId,
          rolloutId,
          versionId: request.versionId,
          status: Exit.isSuccess(exit) ? "completed" : Cause.hasInterruptsOnly(exit.cause) ? "stopped" : "failed",
          error: Exit.isFailure(exit)
            ? Option.getOrNull(
                Option.map(Cause.findErrorOption(exit.cause), (e) =>
                  e instanceof GenerationFailed ? e.message : String(e)
                )
              )
            : null
        })
        .pipe(Effect.catch((error) => Effect.logError(`closing rollout ${rolloutId} failed`, error)))

    /** The registered reply parsers, in order, over a strategy's chunks (replySections.ts). */
    /**
     * A prefilled reply that ends with no text after the prefill isn't a reply (liveapi F12): it
     * fails, so the error shows and the reply can be retried, instead of saving an empty complete
     * version Continue then refuses. The same for every provider and prefill kind; a continuation
     * and an agent reply are left as they are.
     */
    const emptyAfterPrefill = (
      request: GenerationRequest,
      generation: Generation,
      agentic: boolean,
      reply: Stream.Stream<import("./Generator.ts").GenerationChunk, GenerationFailed>
    ) => {
      if (agentic || request.initial || !generation.request.prefill) return reply
      let text = false
      return reply.pipe(
        Stream.tap((chunk) =>
          Effect.sync(() => {
            const said =
              typeof chunk === "string" ? chunk : "text" in chunk ? chunk.text : "held" in chunk ? chunk.held : ""
            if (said.trim() !== "") text = true
          })
        ),
        Stream.concat(
          Stream.suspend(() =>
            text
              ? Stream.empty
              : Stream.fail(
                  new GenerationFailed({
                    class: "empty_reply",
                    message: "The model returned no text after the reply's prefill."
                  })
                )
          )
        )
      )
    }

    const parsed = (
      request: GenerationRequest,
      generation: Generation,
      reply: Stream.Stream<import("./Generator.ts").GenerationChunk, GenerationFailed>
    ) =>
      execution.replyParsers
        .list()
        .flatMap((parser) => {
          const parse = parser.create({ request, generation })
          return parse ? [{ parse, fresh: () => parser.create({ request, generation })! }] : []
        })
        .reduce((stream, { parse, fresh }) => throughParse(stream, parse, fresh), reply)

    /**
     * A resumed agent reply (spec/AGENTIC.md §4.2): no assembly. The stopped run's frozen
     * snapshot is the request, its frozen tools are what's offered, and its transcript goes on,
     * so every request is the one the stopped run would have sent.
     */
    const resumed = (request: GenerationRequest, resume: NonNullable<GenerationRequest["resume"]>) =>
      Effect.gen(function* () {
        const snapshot = JSON.parse(resume.snapshot) as ContextSnapshot & {
          readonly agent?: {
            readonly mode: string
            readonly contract: OutputContract
            /** Absent: no cap (a workshop's). */
            readonly turnCap?: number
            readonly tools: ReadonlyArray<FrozenTool>
            readonly cardSkills?: ReadonlyArray<Skill>
            readonly inspection?: Generation["inspection"]
            /** A story branch's own MCP server choices at the reply's parent (`agent.mcp`). */
            readonly mcpChoices?: Readonly<Record<string, boolean>>
          }
        }
        const generation = {
          ...generationOf(snapshot),
          ...(snapshot.agent?.inspection ? { inspection: snapshot.agent.inspection } : {})
        }
        const { model } = generation
        const frozen = snapshot.agent
        if (model === null || frozen === undefined)
          return yield* new GenerationFailed({ class: "unavailable", message: "This reply can't be resumed." })
        const { rolloutId } = resume
        yield* Effect.addFinalizer(finishing(request, rolloutId))
        const outputStrategy = execution.replies.get("reply")
        const strategy = execution.replyStrategies.get("agent")
        if (!outputStrategy || !strategy)
          return yield* new GenerationFailed({ class: "unavailable", message: "Reply strategy is unavailable." })
        const output = outputStrategy.create({ prefix: null, request, generation, rolloutId })
        // A tool no longer registered is still offered as frozen; calling it is a tool error.
        const chat = yield* reader
          .GetChat({ userId: request.userId, chatId: request.chatId })
          .pipe(Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("GetChat")))
        const profile = execution.chatKinds.get(chat.kind)
        if (!profile)
          return yield* new GenerationFailed({ class: "unavailable", message: "This chat kind is unavailable." })
        const tools = frozen.tools.flatMap((t) => {
          const tool =
            toolForKind(execution, chat.kind, t.name) ??
            loaderFor(execution, t) ??
            mcpToolFromFrozen(mcp, t) ??
            (t.name === readResultTool.id ? (readResultTool as unknown as RolloutTool<never>) : undefined)
          return tool && admitsEffect(profile, tool.effect) ? [tool] : []
        })
        const resumeDefaults = !profile.allowsOutside
          ? yield* reader.GetGenerationDefaults({ userId: request.userId }).pipe(Effect.orElseSucceed(() => null))
          : null
        const resumeMedia = !profile.allowsOutside
          ? makeRolloutMediaHost({
              dataDir: config.dataDir,
              userId: request.userId,
              chatId: request.chatId,
              versionId: request.versionId,
              rolloutId,
              reader,
              writer,
              providers,
              ...(mediaHolds ? { holds: mediaHolds } : {}),
              ...(request.autoGuard !== undefined ? { auto: request.autoGuard } : {}),
              defaultImageModel: resumeDefaults?.imageModel ?? null
            })
          : undefined
        const reply = strategy.run({
          purpose: profile.purpose,
          request,
          generation,
          rolloutId,
          output,
          providers,
          agent: {
            plan: {
              strategy: "agent",
              tools: tools.map((t) => t.id),
              contract: frozen.contract,
              ...(frozen.turnCap === undefined ? {} : { turnCap: frozen.turnCap })
            },
            mode: frozen.mode,
            ...(snapshot.sendNudge === undefined ? {} : { sendNudge: snapshot.sendNudge }),
            checkpoints: (snapshot as ContinuousSnapshot).continuity?.breakpoints ?? [],
            recentPrefix: ((snapshot as ContinuousSnapshot).continuity?.prefix ?? snapshot).lcm?.measure?.recentNow,
            allowsOutside: profile.allowsOutside,
            tools,
            offered: frozen.tools,
            kind: chat.kind,
            cardSkills: frozen.cardSkills ?? [],
            ...(loadingWireFor(execution, model) ? { loadingWire: loadingWireFor(execution, model)! } : {}),
            reader,
            writer,
            ...(resumeMedia ? { media: resumeMedia } : {}),
            ...(refusalJudge ? { refusalJudge } : {}),
            ...(profile.allowsOutside
              ? {
                  sight: makeLibrarySight({
                    registries: execution,
                    reader,
                    writer,
                    userId: request.userId,
                    chatId: request.chatId,
                    rolloutId
                  })
                }
              : {}),
            permit: makePermit({
              registries: execution,
              reader,
              writer,
              userId: request.userId,
              chatId: request.chatId,
              rolloutId,
              ...(profile.allowsOutside
                ? {}
                : { story: { mcpChoices: frozen.mcpChoices ?? {}, choicesNow: branchMcpNow(request) } })
            }),
            onChanged: (target) => {
              hub.publish(target, { _tag: "Reload" })
              hub.publish(target, { _tag: "Lcm" })
            },
            onState: () => hub.publish(request.chatId, { _tag: "State" }),
            onDisplayChanged: () => notices.publish(request.userId, { _tag: "DisplayPrefsChanged" }),
            onLibraryChanged: () => notices.publish(request.userId, { _tag: "LibraryChanged" }),
            resume: {
              transcript: resume.transcript,
              historical: (snapshot as ContinuousSnapshot).continuity?.historical ?? 0,
              ...(resume.continuation === undefined ? {} : { continuation: resume.continuation })
            }
          },
          resolveImages: (input) =>
            hydrateMessageImages(
              input,
              model,
              (id) => reader.GetMediaFile({ userId: request.userId, mediaId: id }),
              config.dataDir
            )
        })
        return parsed(request, generation, reply)
      })

    const presetBindingOf = (state: ReturnType<typeof foldState>) => {
      const b = state.presetBindings[""]
      if (!b) return null
      return {
        ...(b.ref === undefined ? {} : { ref: b.ref as RefId }),
        ...(b.revision === undefined ? {} : { revision: b.revision as RevisionId })
      }
    }

    /**
     * A story branch's effective MCP choices now, at the reply's own slot (spec/MCP.md §5.1):
     * active preset defaults overlaid with branch `agent.mcp` choices.
     */
    const branchMcpNow = (request: GenerationRequest) =>
      Effect.gen(function* () {
        const events = yield* reader.StateEventsAt({
          userId: request.userId,
          chatId: request.chatId,
          slotId: request.slotId,
          forkId: request.forkId ?? null
        })
        const state = foldState(events)
        const presetDefaults = yield* reader
          .GetPresetAgentDefaults({ userId: request.userId, binding: presetBindingOf(state) })
          .pipe(Effect.orElseSucceed(() => null))
        return resolveAgentSettings(state, presetDefaults).mcpChoices
      })

    const generate = (request: GenerationRequest) =>
      request.resume ? Stream.unwrap(resumed(request, request.resume)) : fresh(request)

    const fresh = (request: GenerationRequest) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const { userId, chatId, slotId, versionId } = request
          // Read in the fork it was started in: the chat's current fork may be another by now.
          const forkId = request.forkId ?? null
          let slot = yield* reader
            .GetSlot({ userId, slotId, forkId })
            .pipe(Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("GetSlot")))
          const parent = slot.entry.parentSlotId
          const partialBatch =
            parent && !request.replyOnly
              ? yield* summaries.beforeReply({
                  userId,
                  chatId,
                  leafSlotId: parent,
                  ...(forkId === null ? {} : { forkId })
                })
              : false
          // The registered planner combines the chat settings at this point (spec/AGENTIC.md §6).
          const events = yield* reader
            .StateEventsAt({ userId, chatId, slotId: parent, forkId })
            .pipe(Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("StateEventsAt")))
          // Points that act before the reply is written (spec/AGENTIC.md §7): "Who replies next" may
          // give a reply Auto picked another speaker, which every tab hears before its first word.
          const changed =
            !request.replyOnly && Option.isSome(decisions)
              ? yield* decisions.value.beforeReply({
                  userId,
                  chatId,
                  slotId,
                  versionId,
                  forkId,
                  parentSlotId: parent,
                  version: slot.entry.version,
                  events
                })
              : false
          // A reply the decision model was to choose a speaker for shows none until it's chosen:
          // when it wasn't, the decision point can settle to an eligible fallback before this default.
          const settled =
            slot.entry.version.speakerPick?.by === "auto"
              ? yield* writer
                  .SettleSpeaker({ userId, versionId })
                  .pipe(
                    Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], (error) =>
                      Effect.as(Effect.logWarning("SettleSpeaker failed", error), false)
                    )
                  )
              : false
          if (changed || settled)
            slot = yield* reader.GetSlot({ userId, slotId, forkId }).pipe(
              Effect.tap(({ entry }) => Effect.sync(() => hub.publish(chatId, { _tag: "Slot", entry }))),
              Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("GetSlot"))
            )
          const state = foldState(events)
          const chat = yield* reader
            .GetChat({ userId, chatId })
            .pipe(Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("GetChat")))
          const profile = execution.chatKinds.get(chat.kind)
          if (!profile)
            return yield* new GenerationFailed({ class: "unavailable", message: "This chat kind is unavailable." })
          const presetDefaults = !profile.allowsOutside
            ? yield* reader
                .GetPresetAgentDefaults({ userId, binding: presetBindingOf(state) })
                .pipe(Effect.orElseSucceed(() => null))
            : null
          const planned = planTurn(execution.orchestrationModes, state, chat.kind, profile.planner, presetDefaults)
          if ("unavailable" in planned)
            return yield* new GenerationFailed({
              class: "unavailable",
              message: `The reply planner “${planned.unavailable}” is unavailable.`
            })
          // Continue keeps the source prefill; Write for remains a single plain turn.
          // Partial split-model swipes (`post_sync`) also carry `request.initial` to keep the
          // written reply text intact, but still run agentic Post-sync tools.
          const plainTurn =
            (request.initial !== undefined && !request.splitSwipe) ||
            (slot.entry.version.speakerEntityId !== null &&
              state.playedByMe.includes(slot.entry.version.speakerEntityId))
          // Another version of a silent line asks for an actual reply (spec/REPLY-CONTRACT.md §3.1):
          // a reply written where the character already passed may not pass again.
          const passedHere =
            !plainTurn && planned.plan.noReply === true && slot.entry.versionCount > 1
              ? (yield* reader
                  .ListVersions({ userId, slotId, forkId })
                  .pipe(
                    Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("ListVersions"))
                  )).some((v) => v.id !== versionId && v.mark === "silent")
              : false
          const plan = plainTurn
            ? { ...planned.plan, strategy: "reply", tools: [], contract: "final_text" as const }
            : passedHere
              ? { ...planned.plan, noReply: false }
              : planned.plan
          if (plan.sendPresence && plan.contract !== "final_text" && (state.contextPerSpeaker ?? "shared") === "shared")
            return yield* new GenerationFailed({
              class: "context_view",
              message:
                "Replies that say who's in the scene need Separate contexts. Choose Separate contexts, or set Who's in the scene to Replies don't say."
            })
          const agentic = plan.strategy !== "reply"
          // The MCP servers on in this workshop or for this story branch (spec/MCP.md §5.1), read
          // from storage: planning never reaches a server. A story's own choices are the branch's
          // at the reply's parent, frozen with the run.
          const accountDefaults =
            agentic && !plainTurn && !profile.allowsOutside
              ? yield* reader.GetGenerationDefaults({ userId }).pipe(Effect.orElseSucceed(() => null))
              : null
          const resolvedAgent = resolveAgentSettings(state, presetDefaults, accountDefaults)
          const storyMcp = agentic && mcp !== undefined && admitsEffect({ ...profile, allowsOutside: false }, "mcp")
          const mcpChoices = resolvedAgent.mcpChoices
          const parsedPrep = parsePrepModelPick(resolvedAgent.prepModel)
          const parsedPost = parsePostSyncModelPick(resolvedAgent.postSyncModel)
          const parsedSidecar = parseSidecarModelPick(resolvedAgent.sidecarModel)
          const parsedImg = parseImageModelPick(resolvedAgent.imageModel)
          const defaultImageModel: { readonly connection: ConnectionId; readonly model: ModelId } | null = parsedImg
            ? { connection: parsedImg.connection as ConnectionId, model: parsedImg.model as ModelId }
            : (accountDefaults?.imageModel ?? null)
          const makeMediaFor = (targetRolloutId: string) =>
            makeRolloutMediaHost({
              dataDir: config.dataDir,
              userId,
              chatId,
              versionId,
              rolloutId: targetRolloutId,
              reader,
              writer,
              providers,
              ...(mediaHolds ? { holds: mediaHolds } : {}),
              ...(request.autoGuard !== undefined ? { auto: request.autoGuard } : {}),
              defaultImageModel
            })
          const mcpListed =
            agentic && mcp && !profile.allowsOutside
              ? storyMcp
                ? enabledStoryServers(
                    yield* reader
                      .McpStoryConnections({ userId })
                      .pipe(Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("McpStoryConnections"))),
                    mcpChoices
                  )
                : []
              : agentic && mcp && profile.allowsOutside
                ? enabledServers(
                    yield* reader
                      .McpWorkshopConnections({ userId, chatId })
                      .pipe(
                        Effect.catchTag(
                          ["StorageError", "RpcClientError", "NotFound"],
                          serverFailure("McpWorkshopConnections")
                        )
                      )
                  )
                : []
          // A local program's tools are offered only where the instance runs local programs.
          const mcpServers = mcpListed.filter((entry) => entry.connection.transport !== "stdio" || mcp?.localPrograms)
          const candidates = [
            ...plan.tools.flatMap((id) => {
              const tool = toolForKind(execution, chat.kind, id)
              // Tools with effects outside the chat are never offered in an RP turn (DESIGN §7.3).
              return tool && (profile.allowsOutside || !outsideEffect(tool.effect)) ? [tool] : []
            }),
            // Attached read-only reference folder tools for story chats (spec/AGENTIC-RP.md §5.2).
            ...(agentic && !profile.allowsOutside && state.storyReferenceFolder
              ? STORY_REF_TOOLS.flatMap((id) => {
                  const tool = toolForKind(execution, chat.kind, id)
                  return tool ? [tool] : []
                })
              : []),
            // After the built-in tools: servers in creation order, each one's tools by name (§4.3).
            ...(mcp && mcpServers.length ? mcpOfferTools(mcp, mcpServers) : []),
            // A story pages a long server result with read_result, which reads only this run (§9).
            ...(mcp && mcpServers.length && !profile.allowsOutside
              ? [readResultTool as unknown as RolloutTool<never>]
              : [])
          ]
          // A capability turned off in the workshop isn't offered (spec/WORKSHOP.md §3.4).
          const { tools, off } = yield* offeredByGrants({ registries: execution, reader, userId, chatId }, candidates)
          // The run's skills for the preset's skill markers, from what the loading plan lists them by.
          const markerSkills = agentic
            ? skillMarkerInput(execution, chat.kind, yield* offerableTools({ reader, userId }, tools))
            : undefined
          // A workshop turn's tail lines (agent/turnNotes.ts), such as its working folder.
          const notes = plan.assembly?.workshop
            ? (yield* Effect.forEach(execution.turnNotes.list(), (note) =>
                note
                  .line({
                    userId,
                    chatId,
                    forkId,
                    leafSlotId: parent,
                    kind: chat.kind,
                    state,
                    offered: tools.map((t) => t.id)
                  })
                  .pipe(Effect.orElseSucceed(() => null))
              )).flatMap((line) => {
                const note = typeof line === "string" ? { text: line, events: [] } : line
                return note?.text.trim() ? [note] : []
              })
            : []
          const turnNotes = notes.map((note) => note.text)
          const referenceManifest =
            agentic && !profile.allowsOutside && state.storyReferenceFolder && workshopFiles
              ? yield* workshopFiles.storyReferenceManifest(userId, state.storyReferenceFolder)
              : null
          const hasVisualTools = !profile.allowsOutside && tools.some((t) => VISUAL_MEDIA_TOOL_IDS.has(t.id))
          const assetsManifest =
            agentic && hasVisualTools
              ? yield* buildStoryAssetsManifest(reader, { userId, chatId, forkId, leafSlotId: parent })
              : ""
          const assemblyNow = Date.now()
          const assembleWith = (admitted?: { readonly stamp: string; readonly lore: ReadonlyArray<LoreAdmission> }) =>
            reader
              .AssembleContext({
                userId,
                chatId,
                slotId,
                versionId,
                forkId,
                now: assemblyNow,
                timeZone: "UTC",
                frozen: null,
                partialBatch,
                ...(request.model ? { model: request.model } : {}),
                ...(admitted ? { decisions: admitted } : {}),
                ...(plan.assembly || agentic
                  ? {
                      agent: {
                        instructions:
                          plan.assembly?.instructions(
                            tools.map((t) => t.id),
                            plan.contract,
                            { off, noReply: plan.noReply === true }
                          ) ?? "",
                        speakerCardOnly: plan.assembly?.speakerCardOnly ?? false,
                        ...(plan.assembly?.workshop ? { workshop: true } : {}),
                        ...(turnNotes.length ? { turnNotes } : {}),
                        ...(referenceManifest ? { referenceManifest } : {}),
                        ...(assetsManifest ? { assetsManifest } : {}),
                        ...(plan.assembly?.response ? { response: plan.assembly.response } : {}),
                        ...(markerSkills ? { skills: markerSkills } : {})
                      }
                    }
                  : {})
              })
              .pipe(
                Effect.catchTag("AssemblyFailed", (error) =>
                  Effect.fail(new GenerationFailed({ class: error.reason, message: error.message }))
                ),
                Effect.catchTag("NotFound", () =>
                  Effect.fail(
                    new GenerationFailed({ class: "not_found", message: "The message being generated is gone." })
                  )
                ),
                Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("AssembleContext"))
              )
          const assemble = assembleWith()
          let assembled = yield* assemble
          // Live text is what's sent (owner, 2026-11-01): what the assembly read and has changed
          // since its last revision gets a revision labelled with this reply, and the reply is
          // assembled again from it. A new revision can bring in another entry (a note's link),
          // so a few rounds, each only when something was cut.
          for (let round = 0; round < 3; round++) {
            const { cut } = yield* writer
              .CheckpointLiveText({
                userId,
                chatId,
                forkId,
                slotId,
                versionId,
                leafSlotId: (JSON.parse(assembled.generation) as Generation).leafSlotId as SlotId | null,
                message: assembled.message,
                used: assembled.used
              })
              .pipe(
                Effect.catchTag(["StorageError", "RpcClientError", "NotFound"], serverFailure("CheckpointLiveText"))
              )
            if (cut === 0) break
            hub.publish(chatId, { _tag: "State" })
            assembled = yield* assemble
          }
          // Lorebook entries the keys left out but that ask a decision model (spec/AGENTIC.md §7):
          // only when the user turned the point on for a connection. A yes is assembled in, and
          // frozen in the snapshot.
          let admittedLore: { readonly stamp: string; readonly lore: ReadonlyArray<LoreAdmission> } | undefined
          if (
            !request.replyOnly &&
            assembled.loreDecision &&
            Option.isSome(decisions) &&
            decisions.value.points.get("lore")
          ) {
            const outcome = yield* decisions.value.evaluate<LoreInput, ReadonlyArray<LoreAdmission>>(
              "lore",
              assembled.loreDecision,
              { userId, chatId, slotId, forkId, requestClass: "interactive" }
            )
            if (outcome.source === "model" && outcome.value.length > 0) {
              admittedLore = { stamp: assembled.loreDecision.stamp, lore: outcome.value }
              assembled = yield* assembleWith(admittedLore)
            }
          }
          // Points a connection has on that this chat turned off (`decision.points`): nothing was
          // asked; the snapshot says which, so the inspector can say what decided instead.
          const decisionsOff =
            !request.replyOnly && Option.isSome(decisions) && state.decisionsOff?.length
              ? yield* decisions.value.skippedIn(userId, { state, loreAsked: assembled.loreDecision !== undefined })
              : []
          let generation = JSON.parse(assembled.generation) as Generation
          let snapshot = JSON.parse(assembled.snapshot) as ContinuousSnapshot
          if (request.storyAt)
            snapshot = {
              ...snapshot,
              storyStamp:
                (yield* storyReadStamp(reader, request.userId, request.storyAt).pipe(
                  Effect.catch(serverFailure("StoryReadStamp"))
                )) ?? null
            }
          // Definitions that depend on this chat at the run's position (the agent tool's models).
          const runTools = agentic
            ? yield* offeredFor(tools, {
                reader,
                userId,
                chatId,
                forkId: forkId ?? null,
                leafSlotId: generation.leafSlotId as SlotId | null,
                contract: plan.contract,
                kind: chat.kind,
                execution
              })
            : tools
          // Dynamic tool loading (spec/TOOL-LOADING.md): what's sent from the start, what's loaded later.
          const { offer, cardSkills } = agentic
            ? yield* planToolLoading(
                { execution, reader, userId },
                {
                  kind: chat.kind,
                  tools: runTools,
                  model: generation.model,
                  // Each server is a skill: its index line is the user's own "What it's for". Its
                  // "Send its tools" decides, in both kinds, whether its tools wait for loading.
                  skills: mcpServers.map((entry) => mcpSkillOf(entry.connection, !profile.allowsOutside)),
                  ...(mcpServers.length ? { loading: mcpLoadingOverrides(mcpServers, !profile.allowsOutside) } : {}),
                  // A story's cards bring no skills: only its servers' tools can wait for loading.
                  cards: profile.allowsOutside
                    ? snapshot.inputs.cards.filter((c) => !state.playedByMe.includes(c.entity as never))
                    : []
                }
              )
            : { offer: { tools: runTools, deferred: new Set<string>() }, cardSkills: [] }
          const contractTools =
            plan.contract === "final_text"
              ? []
              : [
                  plan.contract === "several"
                    ? severalMessageDefinition
                    : plan.sendPresence
                      ? sendMessageWithPresence(plan.sendPresence)
                      : sendMessageDefinition,
                  // The pass beside the send (spec/REPLY-CONTRACT.md §3.1), frozen with it for Resume.
                  ...(plan.noReply && plan.contract === "send_message" ? [noReplyDefinition] : [])
                ]
          const frozenTools: ReadonlyArray<FrozenTool> = [
            ...frozenOffer(offer.tools, offer.deferred, frozenTool),
            ...contractTools,
            ...(offer.deferred.size && loadingWireFor(execution, generation.model)?.dispatcher
              ? [{ ...dispatcherDefinition, label: "Called a loaded tool", effect: "read" as const }]
              : [])
          ]
          const { model } = generation
          if (model === null) {
            return yield* new GenerationFailed({
              class: "no_model",
              message: "No model is chosen: bind one to this chat, or choose a default model."
            })
          }

          const replyModelChoice: { readonly connection: ConnectionId; readonly model: ModelId } = request.model ?? {
            connection: model.connectionId as ConnectionId,
            model: model.modelId as ModelId
          }
          const summaryModelChoice: { readonly connection: ConnectionId; readonly model: ModelId } | null = (() => {
            const sum = state.modelBindings["summarizer"] ?? accountDefaults?.lcm?.summarizer ?? null
            return sum ? { connection: sum.connection as ConnectionId, model: sum.model as ModelId } : null
          })()
          const prepModelChoice: { readonly connection: ConnectionId; readonly model: ModelId } =
            parsedPrep.kind === "same"
              ? replyModelChoice
              : parsedPrep.kind === "summary"
                ? (summaryModelChoice ?? replyModelChoice)
                : { connection: parsedPrep.connection as ConnectionId, model: parsedPrep.model as ModelId }
          const postSyncModelChoice: { readonly connection: ConnectionId; readonly model: ModelId } | null =
            parsedPost.kind === "off"
              ? null
              : parsedPost.kind === "prep"
                ? prepModelChoice
                : parsedPost.kind === "write"
                  ? replyModelChoice
                  : parsedPost.kind === "summary"
                    ? (summaryModelChoice ?? replyModelChoice)
                    : { connection: parsedPost.connection as ConnectionId, model: parsedPost.model as ModelId }
          const sidecarModelChoice: { readonly connection: ConnectionId; readonly model: ModelId } | null =
            parsedSidecar.kind === "off" || !sidecarRunner
              ? null
              : parsedSidecar.kind === "prep"
                ? prepModelChoice
                : parsedSidecar.kind === "write"
                  ? replyModelChoice
                  : parsedSidecar.kind === "summary"
                    ? (summaryModelChoice ?? replyModelChoice)
                    : { connection: parsedSidecar.connection as ConnectionId, model: parsedSidecar.model as ModelId }
          const sidecarBuiltinTools: Array<RolloutTool<never>> =
            sidecarModelChoice !== null
              ? (resolvedAgent.sidecarTools ?? DEFAULT_SIDECAR_TOOL_IDS).flatMap((id) => {
                  const tool = toolForKind(execution, chat.kind, id)
                  return tool && !outsideEffect(tool.effect) ? [tool] : []
                })
              : []
          const sidecarMcpServers =
            sidecarModelChoice !== null && mcp && !profile.allowsOutside
              ? yield* reader.McpStoryConnections({ userId }).pipe(
                  Effect.map((conns) =>
                    enabledSidecarServers(conns, mcpChoices, resolvedAgent.mcpSidecarChoices).filter(
                      (s) => s.connection.transport !== "stdio" || mcp.localPrograms
                    )
                  ),
                  Effect.orElseSucceed(() => [])
                )
              : []
          const sidecarMcpTools: ReadonlyArray<RolloutTool<never>> =
            mcp && sidecarMcpServers.length > 0 ? mcpOfferTools(mcp, sidecarMcpServers) : []
          const sidecarRunTools: ReadonlyArray<RolloutTool<never>> = [
            ...sidecarBuiltinTools,
            ...sidecarMcpTools,
            ...(sidecarMcpTools.length > 0 ? [readResultTool as unknown as RolloutTool<never>] : [])
          ]

          const buildWriteStream = (opts: {
            readonly rolloutId: string
            readonly outputStrategy: NonNullable<ReturnType<typeof execution.replies.get>>
            readonly agentStrategy: NonNullable<ReturnType<typeof execution.replyStrategies.get>>
            readonly plainStrategy: NonNullable<ReturnType<typeof execution.replyStrategies.get>>
            readonly writeRunTools: ReadonlyArray<RolloutTool<never>>
            readonly turnPrep: string
            readonly priorSteps: ReadonlyArray<RolloutStep>
            readonly priorMessages: ReadonlyArray<AgentMessage>
            readonly onChunk: (chunk: import("./Generator.ts").GenerationChunk) => void
            readonly onDone: (result: {
              readonly messages: ReadonlyArray<AgentMessage>
              readonly steps: ReadonlyArray<RolloutStep>
              readonly wireTools: ReadonlyArray<Tool>
            }) => void
          }): Stream.Stream<import("./Generator.ts").GenerationChunk, GenerationFailed> =>
            Stream.unwrap(
              Effect.gen(function* () {
                const writeIsAgentic = opts.writeRunTools.length > 0
                const writeHasMcp = writeIsAgentic && opts.writeRunTools.some((t) => t.id.startsWith("mcp:"))
                const writeHasStoryFiles =
                  writeIsAgentic &&
                  opts.writeRunTools.some((t) => (STORY_REF_TOOLS as ReadonlyArray<string>).includes(t.id))
                const writerAssembled = yield* reader
                  .AssembleContext({
                    userId,
                    chatId,
                    slotId,
                    versionId,
                    forkId,
                    now: assemblyNow,
                    timeZone: "UTC",
                    frozen: null,
                    partialBatch,
                    includeVersionState: true,
                    ...(request.model ? { model: request.model } : {}),
                    ...(admittedLore ? { decisions: admittedLore } : {}),
                    agent: {
                      instructions: writeIsAgentic
                        ? (plan.assembly?.instructions(
                            opts.writeRunTools.map((t) => t.id),
                            plan.contract,
                            { off, noReply: plan.noReply === true }
                          ) ?? "")
                        : "",
                      speakerCardOnly: plan.assembly?.speakerCardOnly ?? false,
                      ...(resolvedAgent.splitMode !== "single" ? { splitPhase: "write" as const } : {}),
                      ...(opts.turnPrep ? { turnPrep: opts.turnPrep } : {}),
                      ...(writeHasStoryFiles && referenceManifest ? { referenceManifest } : {}),
                      ...(writeIsAgentic &&
                      opts.writeRunTools.some((t) => VISUAL_MEDIA_TOOL_IDS.has(t.id)) &&
                      assetsManifest
                        ? { assetsManifest }
                        : {}),
                      ...(writeHasMcp && markerSkills ? { skills: markerSkills } : {})
                    }
                  })
                  .pipe(
                    Effect.catchTag("AssemblyFailed", (error) =>
                      Effect.fail(new GenerationFailed({ class: error.reason, message: error.message }))
                    ),
                    Effect.catchTag("NotFound", () =>
                      Effect.fail(
                        new GenerationFailed({
                          class: "not_found",
                          message: "The message being generated is gone."
                        })
                      )
                    ),
                    Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("AssembleContext"))
                  )
                const writerGen = JSON.parse(writerAssembled.generation) as Generation
                const writerSnapshot = JSON.parse(writerAssembled.snapshot) as ContinuousSnapshot
                const writerModel = writerGen.model
                if (writerModel === null) {
                  return yield* new GenerationFailed({
                    class: "no_model",
                    message: "No model is chosen: bind one to this chat, or choose a default model."
                  })
                }
                if (!writeIsAgentic) {
                  const writerOutput = opts.outputStrategy.create({
                    prefix: writerModel.prefill === "tool_schema" ? writerGen.request.prefill : null,
                    request,
                    generation: writerGen,
                    rolloutId: opts.rolloutId
                  })
                  const rawReply = opts.plainStrategy.run({
                    purpose: profile.purpose,
                    request,
                    generation: writerGen,
                    rolloutId: opts.rolloutId,
                    output: writerOutput,
                    providers,
                    splitPhase: "write",
                    resolveImages: (input) =>
                      hydrateMessageImages(
                        input,
                        writerModel,
                        (id) => reader.GetMediaFile({ userId, mediaId: id }),
                        config.dataDir
                      )
                  })
                  return parsed(request, writerGen, emptyAfterPrefill(request, writerGen, false, rawReply)).pipe(
                    Stream.tap((chunk) => Effect.sync(() => opts.onChunk(chunk)))
                  )
                }
                const writeLoading = yield* planToolLoading(
                  { execution, reader, userId },
                  {
                    kind: chat.kind,
                    tools: opts.writeRunTools,
                    model: writerModel,
                    skills: writeHasMcp ? mcpServers.map((entry) => mcpSkillOf(entry.connection, true)) : [],
                    ...(writeHasMcp && mcpServers.length ? { loading: mcpLoadingOverrides(mcpServers, true) } : {}),
                    cards: []
                  }
                )
                const writeFrozenTools: ReadonlyArray<FrozenTool> = [
                  ...frozenOffer(writeLoading.offer.tools, writeLoading.offer.deferred, frozenTool),
                  ...contractTools,
                  ...(writeLoading.offer.deferred.size && loadingWireFor(execution, writerModel)?.dispatcher
                    ? [{ ...dispatcherDefinition, label: "Called a loaded tool", effect: "read" as const }]
                    : [])
                ]
                const writerOutput = opts.outputStrategy.create({
                  prefix: null,
                  request,
                  generation: writerGen,
                  rolloutId: opts.rolloutId
                })
                const rawReply = opts.agentStrategy.run({
                  purpose: profile.purpose,
                  request,
                  generation: writerGen,
                  rolloutId: opts.rolloutId,
                  output: writerOutput,
                  providers,
                  agent: {
                    plan: {
                      ...plan,
                      tools: opts.writeRunTools.map((t) => t.id)
                    },
                    ...(writerSnapshot.sendNudge === undefined ? {} : { sendNudge: writerSnapshot.sendNudge }),
                    mode: planned.mode,
                    recentPrefix: writerSnapshot.lcm?.measure?.recentNow,
                    allowsOutside: false,
                    tools: writeLoading.offer.tools,
                    offered: writeFrozenTools,
                    kind: chat.kind,
                    cardSkills: writeLoading.cardSkills,
                    ...(loadingWireFor(execution, writerModel)
                      ? { loadingWire: loadingWireFor(execution, writerModel)! }
                      : {}),
                    reader,
                    writer,
                    media: makeMediaFor(opts.rolloutId),
                    ...(refusalJudge ? { refusalJudge } : {}),
                    permit: makePermit({
                      registries: execution,
                      reader,
                      writer,
                      userId,
                      chatId,
                      rolloutId: opts.rolloutId,
                      story: { mcpChoices, choicesNow: branchMcpNow(request) }
                    }),
                    onChanged: (target) => {
                      hub.publish(target, { _tag: "Reload" })
                      hub.publish(target, { _tag: "Lcm" })
                    },
                    onState: () => hub.publish(chatId, { _tag: "State" }),
                    onDisplayChanged: () => notices.publish(userId, { _tag: "DisplayPrefsChanged" }),
                    onLibraryChanged: () => notices.publish(userId, { _tag: "LibraryChanged" }),
                    splitPhase: {
                      kind: "write",
                      priorSteps: opts.priorSteps,
                      priorMessages: opts.priorMessages,
                      onDone: opts.onDone
                    }
                  },
                  resolveImages: (input) =>
                    hydrateMessageImages(
                      input,
                      writerModel,
                      (id) => reader.GetMediaFile({ userId, mediaId: id }),
                      config.dataDir
                    )
                })
                return parsed(request, writerGen, emptyAfterPrefill(request, writerGen, true, rawReply)).pipe(
                  Stream.tap((chunk) => Effect.sync(() => opts.onChunk(chunk)))
                )
              })
            )

          // Partial split-model swipe (`rewrite_keep_prep` or `post_sync`): reuse the kept Prep
          // phase & rollout created by `PrepareSplitSwipe` without re-running Phase 1.
          if (request.splitSwipe) {
            const sw = request.splitSwipe
            const rolloutId = sw.rolloutId
            const outputStrategy = execution.replies.get("reply")
            const agentStrategy = execution.replyStrategies.get("agent")
            const plainStrategy = execution.replyStrategies.get("reply")
            if (!outputStrategy || !agentStrategy || !plainStrategy)
              return yield* new GenerationFailed({
                class: "unavailable",
                message: "Reply strategy is unavailable."
              })
            const finish = finishing(request, rolloutId)
            yield* Effect.acquireRelease(Effect.void, (_, exit) => finish(exit))

            const prepMessages = sw.prepMessages as ReadonlyArray<AgentMessage>
            const prepTools = sw.prepTools as ReadonlyArray<FrozenTool>
            const turnPrep = buildTurnPrep(prepMessages, prepTools, sw.prepHandoff)
            let writtenText = request.initial?.text ?? ""
            let writtenReasoningText = request.initial?.reasoning ?? ""
            let writtenSections: ReplySections | undefined = request.initial?.sections
            let writeDone:
              { readonly messages: ReadonlyArray<AgentMessage>; readonly steps: ReadonlyArray<RolloutStep> } | undefined

            const initStream = Stream.fromIterable<import("./Generator.ts").GenerationChunk>([
              { agentic: true },
              ...(sw.prepSteps.length > 0 ? [{ steps: sw.prepSteps }] : [])
            ])

            const rewriteTools =
              resolvedAgent.splitMode === "research_agent" ? runTools.filter((t) => WRITE_DM_TOOL_IDS.has(t.id)) : []
            const writeStream =
              sw.mode === "rewrite_keep_prep"
                ? buildWriteStream({
                    rolloutId,
                    outputStrategy,
                    agentStrategy,
                    plainStrategy,
                    writeRunTools: rewriteTools,
                    turnPrep,
                    priorSteps: sw.prepSteps,
                    priorMessages: prepMessages,
                    onChunk: (chunk) => {
                      if (typeof chunk === "string") {
                        writtenText += chunk
                      } else if (typeof chunk === "object" && chunk !== null) {
                        if ("reasoning" in chunk && typeof chunk.reasoning === "string") {
                          writtenReasoningText += chunk.reasoning
                        } else if ("sections" in chunk && chunk.sections) {
                          writtenSections = chunk.sections
                        }
                      }
                    },
                    onDone: (res) => {
                      writeDone = res
                    }
                  })
                : Stream.empty

            const postStream = Stream.unwrap(
              Effect.gen(function* () {
                const shouldPost = sw.mode === "post_sync" || postSyncModelChoice !== null
                if (!shouldPost || writtenText.trim() === "") return Stream.empty
                const postTools = runTools.filter((t) => POST_SYNC_TOOL_IDS.has(t.id))
                if (postTools.length === 0) {
                  if (sw.mode === "post_sync") {
                    request.onNotice?.("No state-mutation tools (notes, presence, cards) are enabled for post-sync.")
                  }
                  return Stream.empty
                }
                const postModelChoice = postSyncModelChoice ?? prepModelChoice
                const reasoningParts: Array<string> = []
                const nativeReasoning = writtenReasoningText.trim()
                if (nativeReasoning) reasoningParts.push(nativeReasoning)
                const sectionReasoning = sectionsDisplay(writtenSections).trim()
                if (sectionReasoning && sectionReasoning !== nativeReasoning) reasoningParts.push(sectionReasoning)
                const combinedReasoning = reasoningParts.join("\n\n")
                const maxReasoningChars = 24_000
                const writtenReasoning =
                  combinedReasoning.length <= maxReasoningChars
                    ? combinedReasoning
                    : `${combinedReasoning.slice(0, maxReasoningChars)}\n[Truncated at ${maxReasoningChars} characters.]`
                const postAssembled = yield* reader
                  .AssembleContext({
                    userId,
                    chatId,
                    slotId,
                    versionId,
                    forkId,
                    now: assemblyNow,
                    timeZone: "UTC",
                    frozen: null,
                    partialBatch,
                    includeVersionState: true,
                    model: postModelChoice,
                    ...(admittedLore ? { decisions: admittedLore } : {}),
                    agent: {
                      instructions: postSyncInstructions(postTools.map((t) => t.id)),
                      splitContract: postSyncContract(),
                      speakerCardOnly: plan.assembly?.speakerCardOnly ?? false,
                      splitPhase: "post",
                      ...(turnPrep ? { turnPrep } : {}),
                      writtenReply: writtenText,
                      ...(writtenReasoning ? { writtenReasoning } : {})
                    }
                  })
                  .pipe(
                    Effect.map((value) => ({ ok: true as const, value })),
                    Effect.catch((error) =>
                      Effect.logWarning("Post-reply sync assembly failed", error).pipe(
                        Effect.as({ ok: false as const })
                      )
                    )
                  )
                if (!postAssembled.ok) {
                  request.onNotice?.("Post-reply note sync failed; your reply was kept.")
                  return Stream.empty
                }
                const postGen = JSON.parse(postAssembled.value.generation) as Generation
                const postModel = postGen.model
                if (postModel === null) return Stream.empty
                const postFrozenTools: ReadonlyArray<FrozenTool> = [...postTools.map(frozenTool), finishPostDefinition]
                const postOutput = outputStrategy.create({
                  prefix: null,
                  request,
                  generation: postGen,
                  rolloutId
                })
                return agentStrategy
                  .run({
                    purpose: profile.purpose,
                    request,
                    generation: postGen,
                    rolloutId,
                    output: postOutput,
                    providers,
                    agent: {
                      plan: {
                        ...plan,
                        tools: postTools.map((t) => t.id),
                        turnCap: Math.min(4, plan.turnCap ?? 4)
                      },
                      mode: planned.mode,
                      allowsOutside: false,
                      tools: postTools,
                      offered: postFrozenTools,
                      kind: chat.kind,
                      cardSkills: [],
                      reader,
                      writer,
                      media: makeMediaFor(rolloutId),
                      ...(refusalJudge ? { refusalJudge } : {}),
                      onChanged: (target) => {
                        hub.publish(target, { _tag: "Reload" })
                        hub.publish(target, { _tag: "Lcm" })
                      },
                      onState: () => hub.publish(chatId, { _tag: "State" }),
                      onDisplayChanged: () => notices.publish(userId, { _tag: "DisplayPrefsChanged" }),
                      onLibraryChanged: () => notices.publish(userId, { _tag: "LibraryChanged" }),
                      splitPhase: {
                        kind: "post",
                        priorSteps: writeDone?.steps ?? sw.prepSteps,
                        priorMessages: writeDone?.messages ?? prepMessages
                      }
                    },
                    resolveImages: (input) =>
                      hydrateMessageImages(
                        input,
                        postModel,
                        (id) => reader.GetMediaFile({ userId, mediaId: id }),
                        config.dataDir
                      )
                  })
                  .pipe(
                    Stream.catch((error) =>
                      Stream.unwrap(
                        Effect.logWarning("Post-reply sync failed", error).pipe(
                          Effect.tap(() =>
                            Effect.sync(() => request.onNotice?.("Post-reply note sync failed; your reply was kept."))
                          ),
                          Effect.as(Stream.empty)
                        )
                      )
                    )
                  )
              })
            )

            return initStream.pipe(Stream.concat(writeStream), Stream.concat(postStream))
          }

          // Multi-phase turn workflows (spec/AGENTIC-RP.md):
          //   - `single`: no Prep phase; enters multi-phase only when independent Post-sync is on.
          //   - `agent_writer`: Prep has ALL enabled tools (DM/referee, never stripped even with Post-sync) → 0-tool Write.
          //   - `research_writer`: Prep has read/research/pins only → 0-tool Write.
          //   - `research_agent`: Prep has read/research/pins only → Write has DM tools (dice/notes/presence/cards).
          // Independent Post-sync (`postSyncModel !== "off"`) runs after Write in ANY workflow.
          const postRunTools = postSyncModelChoice !== null ? runTools.filter((t) => POST_SYNC_TOOL_IDS.has(t.id)) : []
          const hasPrepPhase = resolvedAgent.splitMode !== "single"
          const hasPostPhase = postSyncModelChoice !== null && postRunTools.length > 0
          const hasSidecarPhase =
            sidecarModelChoice !== null && sidecarRunTools.length > 0 && sidecarRunner !== undefined
          const effectiveSidecarTiming: "during_write" | "after_write" =
            resolvedAgent.sidecarTiming === "during_write" && hasPrepPhase ? "during_write" : "after_write"
          const wantsMultiPhase =
            agentic && !plainTurn && !profile.allowsOutside && (hasPrepPhase || hasPostPhase || hasSidecarPhase)
          if (wantsMultiPhase) {
            const writeRunTools: ReadonlyArray<RolloutTool<never>> =
              resolvedAgent.splitMode === "agent_writer" || resolvedAgent.splitMode === "research_writer"
                ? []
                : resolvedAgent.splitMode === "research_agent"
                  ? runTools.filter((t) => WRITE_DM_TOOL_IDS.has(t.id))
                  : runTools
            const prepRunTools =
              resolvedAgent.splitMode === "research_writer" || resolvedAgent.splitMode === "research_agent"
                ? runTools.filter((t) => !DM_WRITER_TOOL_IDS.has(t.id))
                : runTools
            const prepAssembled = hasPrepPhase
              ? yield* reader
                  .AssembleContext({
                    userId,
                    chatId,
                    slotId,
                    versionId,
                    forkId,
                    now: assemblyNow,
                    timeZone: "UTC",
                    frozen: null,
                    partialBatch,
                    model: prepModelChoice,
                    ...(admittedLore ? { decisions: admittedLore } : {}),
                    agent: {
                      instructions: prepInstructions(
                        prepRunTools.map((t) => t.id),
                        {
                          noReply: plan.noReply === true,
                          mode:
                            resolvedAgent.splitMode === "research_writer" ||
                            resolvedAgent.splitMode === "research_agent"
                              ? resolvedAgent.splitMode
                              : "agent_writer"
                        }
                      ),
                      splitContract: prepContract(plan.noReply === true),
                      speakerCardOnly: plan.assembly?.speakerCardOnly ?? false,
                      splitPhase: "prep",
                      ...(referenceManifest ? { referenceManifest } : {}),
                      ...(prepRunTools.some((t) => VISUAL_MEDIA_TOOL_IDS.has(t.id)) && assetsManifest
                        ? { assetsManifest }
                        : {}),
                      ...(markerSkills ? { skills: markerSkills } : {})
                    }
                  })
                  .pipe(
                    Effect.map((value) => ({ ok: true as const, value })),
                    Effect.catchTag("AssemblyFailed", (error) =>
                      error.reason === "no_model"
                        ? Effect.sync(() => {
                            request.onNotice?.("Prep model is unavailable; using the reply model instead.")
                            return { ok: false as const }
                          })
                        : Effect.fail(new GenerationFailed({ class: error.reason, message: error.message }))
                    ),
                    Effect.catchTag("NotFound", () =>
                      Effect.fail(
                        new GenerationFailed({ class: "not_found", message: "The message being generated is gone." })
                      )
                    ),
                    Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("AssembleContext"))
                  )
              : { ok: true as const, value: null }
            if (prepAssembled.ok) {
              let prepGeneration = prepAssembled.value
                ? (JSON.parse(prepAssembled.value.generation) as Generation)
                : null
              const prepModel = prepGeneration?.model ?? null
              if (hasPrepPhase && prepModel === null) {
                request.onNotice?.("Prep model is unavailable; using the reply model instead.")
              } else {
                const prepSnapshot = prepAssembled.value
                  ? (JSON.parse(prepAssembled.value.snapshot) as ContinuousSnapshot)
                  : null
                const prepLoading =
                  hasPrepPhase && prepModel
                    ? yield* planToolLoading(
                        { execution, reader, userId },
                        {
                          kind: chat.kind,
                          tools: prepRunTools,
                          model: prepModel,
                          skills: mcpServers.map((entry) => mcpSkillOf(entry.connection, true)),
                          ...(mcpServers.length ? { loading: mcpLoadingOverrides(mcpServers, true) } : {}),
                          cards: []
                        }
                      )
                    : null
                const prepFrozenTools: ReadonlyArray<FrozenTool> =
                  prepLoading && prepModel
                    ? [
                        ...frozenOffer(prepLoading.offer.tools, prepLoading.offer.deferred, frozenTool),
                        finishPrepDefinition(plan.noReply === true),
                        ...(prepLoading.offer.deferred.size && loadingWireFor(execution, prepModel)?.dispatcher
                          ? [{ ...dispatcherDefinition, label: "Called a loaded tool", effect: "read" as const }]
                          : [])
                      ]
                    : []
                // Snapshot tool metadata includes Prep, Write, and Post tools (deduplicated by name)
                // so step labels and inspector tool metadata resolve across every phase.
                const seenNames = new Set<string>()
                const snapshotFrozenTools: Array<FrozenTool> = []
                const addFrozen = (list: ReadonlyArray<FrozenTool>) => {
                  for (const t of list) {
                    if (seenNames.has(t.name)) continue
                    seenNames.add(t.name)
                    snapshotFrozenTools.push(t)
                  }
                }
                addFrozen(prepFrozenTools)
                if (writeRunTools.length > 0) {
                  addFrozen(writeRunTools.map(frozenTool))
                  addFrozen(contractTools)
                }
                if (hasPostPhase) {
                  addFrozen(postRunTools.map(frozenTool))
                  addFrozen([finishPostDefinition])
                }
                const rolloutId = uuidv7()
                const prepared = yield* prepareToolSnapshots(runTools, {
                  userId,
                  chatId,
                  slotId,
                  versionId,
                  forkId: forkId ?? null,
                  leafSlotId: (prepGeneration ?? generation).leafSlotId as SlotId | null,
                  viewers: (prepGeneration ?? generation).viewers,
                  rolloutId,
                  toolCallId: "",
                  cache: new Map(),
                  reader,
                  writer: toolWriter(writer)
                }).pipe(Effect.catchCause((cause) => serverFailure("PrepareToolSnapshots")(cause)))
                if (Object.keys(prepared.frozen).length > 0) snapshot = { ...snapshot, agentToolState: prepared.frozen }
                if (Object.keys(prepared.state).length > 0 && prepGeneration)
                  prepGeneration = { ...prepGeneration, agentToolState: prepared.state }

                const finish = finishing(request, rolloutId)
                yield* Effect.acquireRelease(
                  writer.StartRollout({
                    userId,
                    chatId,
                    slotId,
                    versionId,
                    rolloutId,
                    leafSlotId: generation.leafSlotId as SlotId | null,
                    forkId,
                    connectionId: model.connectionId as ConnectionId,
                    modelId: model.modelId as ModelId,
                    snapshot: `${JSON.stringify({
                      ...snapshot,
                      ...(request.storyAt ? { storyAt: request.storyAt } : {}),
                      ...(decisionsOff.length ? { decisionsOff } : {})
                    }).slice(0, -1)},"agent":${JSON.stringify({
                      mode: planned.mode,
                      contract: plan.contract,
                      turnCap: plan.turnCap,
                      inspection: generation.inspection,
                      tools: snapshotFrozenTools,
                      ...(prepLoading?.cardSkills.length ? { cardSkills: prepLoading.cardSkills } : {}),
                      ...(storyMcp && Object.keys(mcpChoices).length ? { mcpChoices } : {})
                    })}}`,
                    mode: planned.mode,
                    issues: generation.issues,
                    variables: generation.variables,
                    frozenMessages: generation.frozenMessages.map((m) => ({
                      ...m,
                      versionId: m.versionId as VersionId
                    }))
                  }),
                  (_, exit) => finish(exit)
                ).pipe(
                  Effect.catchTag("NotFound", () =>
                    Effect.fail(
                      new GenerationFailed({ class: "not_found", message: "The model or the message is gone." })
                    )
                  ),
                  Effect.catchTag("AutoRefused", (refused) =>
                    Effect.fail(
                      new GenerationFailed({
                        class: "auto_refused",
                        message:
                          refused.reason === "settings"
                            ? "Not sent: your settings changed after auto replies started this reply."
                            : "Not sent: this chat changed after auto replies started this reply."
                      })
                    )
                  ),
                  Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("StartRollout"))
                )

                const outputStrategy = execution.replies.get("reply")
                const agentStrategy = execution.replyStrategies.get("agent")
                const plainStrategy = execution.replyStrategies.get("reply")
                if (!outputStrategy || !agentStrategy || !plainStrategy)
                  return yield* new GenerationFailed({
                    class: "unavailable",
                    message: "Reply strategy is unavailable."
                  })

                let phase1:
                  | {
                      readonly handoff: PrepHandoff
                      readonly messages: ReadonlyArray<AgentMessage>
                      readonly steps: ReadonlyArray<RolloutStep>
                      readonly wireTools: ReadonlyArray<Tool>
                    }
                  | undefined = hasPrepPhase ? undefined : { handoff: {}, messages: [], steps: [], wireTools: [] }
                let writeDone:
                  | {
                      readonly messages: ReadonlyArray<AgentMessage>
                      readonly steps: ReadonlyArray<RolloutStep>
                      readonly wireTools: ReadonlyArray<Tool>
                    }
                  | undefined
                let writtenText = ""
                let writtenReasoningText = ""
                let writtenSections: ReplySections | undefined
                let phase2TurnPrep = ""

                const phase1Stream =
                  hasPrepPhase && prepGeneration && prepModel && prepLoading && prepSnapshot
                    ? agentStrategy.run({
                        purpose: profile.purpose,
                        request,
                        generation: prepGeneration,
                        rolloutId,
                        output: outputStrategy.create({
                          prefix: null,
                          request,
                          generation: prepGeneration,
                          rolloutId
                        }),
                        providers,
                        agent: {
                          plan,
                          mode: planned.mode,
                          recentPrefix: prepSnapshot.lcm?.measure?.recentNow,
                          allowsOutside: false,
                          tools: prepLoading.offer.tools,
                          offered: prepFrozenTools,
                          kind: chat.kind,
                          cardSkills: prepLoading.cardSkills,
                          ...(loadingWireFor(execution, prepModel)
                            ? { loadingWire: loadingWireFor(execution, prepModel)! }
                            : {}),
                          reader,
                          writer,
                          media: makeMediaFor(rolloutId),
                          ...(refusalJudge ? { refusalJudge } : {}),
                          permit: makePermit({
                            registries: execution,
                            reader,
                            writer,
                            userId,
                            chatId,
                            rolloutId,
                            story: { mcpChoices, choicesNow: branchMcpNow(request) }
                          }),
                          onChanged: (target) => {
                            hub.publish(target, { _tag: "Reload" })
                            hub.publish(target, { _tag: "Lcm" })
                          },
                          onState: () => hub.publish(chatId, { _tag: "State" }),
                          onDisplayChanged: () => notices.publish(userId, { _tag: "DisplayPrefsChanged" }),
                          onLibraryChanged: () => notices.publish(userId, { _tag: "LibraryChanged" }),
                          splitPhase: {
                            kind: "prep",
                            noReply: plan.noReply === true,
                            onDone: (res) => {
                              phase1 = res
                            }
                          }
                        },
                        resolveImages: (input) =>
                          hydrateMessageImages(
                            input,
                            prepModel,
                            (id) => reader.GetMediaFile({ userId, mediaId: id }),
                            config.dataDir
                          )
                      })
                    : Stream.empty

                const launchSidecar = (timing: "during_write" | "after_write", writtenReasoningTextArg?: string) =>
                  hasSidecarPhase && sidecarModelChoice && sidecarRunner
                    ? sidecarRunner.launch({
                        userId,
                        chatId,
                        forkId,
                        slotId,
                        versionId,
                        parentRolloutId: rolloutId,
                        leafSlotId: generation.leafSlotId as SlotId | null,
                        model: sidecarModelChoice,
                        defaultImageModel,
                        timing,
                        tools: sidecarRunTools,
                        mcpServers: sidecarMcpServers,
                        mcpChoices,
                        assemblyNow,
                        ...(partialBatch ? { partialBatch } : {}),
                        ...(admittedLore ? { admittedLore } : {}),
                        ...(referenceManifest ? { referenceManifest } : {}),
                        ...(markerSkills ? { markerSkills } : {}),
                        ...(phase2TurnPrep ? { turnPrep: phase2TurnPrep } : {}),
                        ...(timing === "after_write" ? { writtenReply: writtenText } : {}),
                        ...(timing === "after_write" && writtenReasoningTextArg
                          ? { writtenReasoning: writtenReasoningTextArg }
                          : {}),
                        speakerCardOnly: plan.assembly?.speakerCardOnly ?? false,
                        ...(plan.turnCap !== undefined ? { turnCap: plan.turnCap } : {}),
                        request
                      })
                    : Effect.void

                const phase2Stream = Stream.unwrap(
                  Effect.gen(function* () {
                    if (!phase1) return Stream.empty
                    if (phase1.handoff.pass === true && plan.noReply === true) {
                      return Stream.succeed<import("./Generator.ts").GenerationChunk>({ silent: true })
                    }
                    const turnPrep = hasPrepPhase ? buildTurnPrep(phase1.messages, prepFrozenTools, phase1.handoff) : ""
                    phase2TurnPrep = turnPrep
                    const startedDuringWrite = hasSidecarPhase && effectiveSidecarTiming === "during_write"
                    if (startedDuringWrite) {
                      yield* launchSidecar("during_write")
                    }
                    const writeStream = buildWriteStream({
                      rolloutId,
                      outputStrategy,
                      agentStrategy,
                      plainStrategy,
                      writeRunTools,
                      turnPrep,
                      priorSteps: phase1.steps,
                      priorMessages: phase1.messages,
                      onChunk: (chunk) => {
                        if (typeof chunk === "string") {
                          writtenText += chunk
                        } else if (typeof chunk === "object" && chunk !== null) {
                          if ("reasoning" in chunk && typeof chunk.reasoning === "string") {
                            writtenReasoningText += chunk.reasoning
                          } else if ("sections" in chunk && chunk.sections) {
                            writtenSections = chunk.sections
                          }
                        }
                      },
                      onDone: (res) => {
                        writeDone = res
                      }
                    })
                    return startedDuringWrite && sidecarRunner
                      ? writeStream.pipe(
                          Stream.onExit((exit) =>
                            Exit.isFailure(exit) ? sidecarRunner.cancelInternal(versionId) : Effect.void
                          )
                        )
                      : writeStream
                  })
                )

                const phase3Stream = Stream.unwrap(
                  Effect.gen(function* () {
                    const reasoningParts: Array<string> = []
                    const nativeReasoning = writtenReasoningText.trim()
                    if (nativeReasoning) reasoningParts.push(nativeReasoning)
                    const sectionReasoning = sectionsDisplay(writtenSections).trim()
                    if (sectionReasoning && sectionReasoning !== nativeReasoning) reasoningParts.push(sectionReasoning)
                    const combinedReasoning = reasoningParts.join("\n\n")
                    const maxReasoningChars = 24_000
                    const writtenReasoning =
                      combinedReasoning.length <= maxReasoningChars
                        ? combinedReasoning
                        : `${combinedReasoning.slice(0, maxReasoningChars)}\n[Truncated at ${maxReasoningChars} characters.]`

                    // Non-blocking after_write Sidecar fires right when Write finishes (concurrently with Post-sync & reading).
                    if (
                      hasSidecarPhase &&
                      effectiveSidecarTiming === "after_write" &&
                      phase1 &&
                      phase1.handoff.pass !== true &&
                      writtenText.trim() !== ""
                    ) {
                      yield* launchSidecar("after_write", writtenReasoning || undefined)
                    }

                    if (
                      !hasPostPhase ||
                      !postSyncModelChoice ||
                      !phase1 ||
                      phase1.handoff.pass === true ||
                      writtenText.trim() === ""
                    )
                      return Stream.empty
                    const postAssembled = yield* reader
                      .AssembleContext({
                        userId,
                        chatId,
                        slotId,
                        versionId,
                        forkId,
                        now: assemblyNow,
                        timeZone: "UTC",
                        frozen: null,
                        partialBatch,
                        includeVersionState: true,
                        model: postSyncModelChoice,
                        ...(admittedLore ? { decisions: admittedLore } : {}),
                        agent: {
                          instructions: postSyncInstructions(postRunTools.map((t) => t.id)),
                          splitContract: postSyncContract(),
                          speakerCardOnly: plan.assembly?.speakerCardOnly ?? false,
                          splitPhase: "post",
                          ...(postRunTools.some((t) => VISUAL_MEDIA_TOOL_IDS.has(t.id)) && assetsManifest
                            ? { assetsManifest }
                            : {}),
                          ...(phase2TurnPrep ? { turnPrep: phase2TurnPrep } : {}),
                          writtenReply: writtenText,
                          ...(writtenReasoning ? { writtenReasoning } : {})
                        }
                      })
                      .pipe(
                        Effect.map((value) => ({ ok: true as const, value })),
                        Effect.catch((error) =>
                          Effect.logWarning("Post-reply sync assembly failed", error).pipe(
                            Effect.as({ ok: false as const })
                          )
                        )
                      )
                    if (!postAssembled.ok) {
                      request.onNotice?.("Post-reply note sync failed; your reply was kept.")
                      return Stream.empty
                    }
                    const postGen = JSON.parse(postAssembled.value.generation) as Generation
                    const postModel = postGen.model
                    if (postModel === null) return Stream.empty
                    const postFrozenTools: ReadonlyArray<FrozenTool> = [
                      ...postRunTools.map(frozenTool),
                      finishPostDefinition
                    ]
                    const postOutput = outputStrategy.create({
                      prefix: null,
                      request,
                      generation: postGen,
                      rolloutId
                    })
                    return agentStrategy
                      .run({
                        purpose: profile.purpose,
                        request,
                        generation: postGen,
                        rolloutId,
                        output: postOutput,
                        providers,
                        agent: {
                          plan: {
                            ...plan,
                            tools: postRunTools.map((t) => t.id),
                            turnCap: Math.min(4, plan.turnCap ?? 4)
                          },
                          mode: planned.mode,
                          allowsOutside: false,
                          tools: postRunTools,
                          offered: postFrozenTools,
                          kind: chat.kind,
                          cardSkills: [],
                          reader,
                          writer,
                          media: makeMediaFor(rolloutId),
                          ...(refusalJudge ? { refusalJudge } : {}),
                          onChanged: (target) => {
                            hub.publish(target, { _tag: "Reload" })
                            hub.publish(target, { _tag: "Lcm" })
                          },
                          onState: () => hub.publish(chatId, { _tag: "State" }),
                          onDisplayChanged: () => notices.publish(userId, { _tag: "DisplayPrefsChanged" }),
                          onLibraryChanged: () => notices.publish(userId, { _tag: "LibraryChanged" }),
                          splitPhase: {
                            kind: "post",
                            priorSteps: writeDone?.steps ?? phase1.steps,
                            priorMessages: writeDone?.messages ?? phase1.messages
                          }
                        },
                        resolveImages: (input) =>
                          hydrateMessageImages(
                            input,
                            postModel,
                            (id) => reader.GetMediaFile({ userId, mediaId: id }),
                            config.dataDir
                          )
                      })
                      .pipe(
                        Stream.catch((error) =>
                          Stream.unwrap(
                            Effect.logWarning("Post-reply sync failed", error).pipe(
                              Effect.tap(() =>
                                Effect.sync(() =>
                                  request.onNotice?.("Post-reply note sync failed; your reply was kept.")
                                )
                              ),
                              Effect.as(Stream.empty)
                            )
                          )
                        )
                      )
                  })
                )

                return phase1Stream.pipe(Stream.concat(phase2Stream), Stream.concat(phase3Stream))
              }
            }
          }
          if (agentic && plan.assembly?.workshop) {
            // Even an empty list tracks dispatch.
            const turnEvents = notes.flatMap((note, i) =>
              snapshot.pieces.some((piece) => piece.id === `workshop:turn-note:${i}` && piece.messages.length)
                ? note.events
                : []
            )
            snapshot = { ...snapshot, turnEvents }
          }
          const rolloutId = uuidv7()
          if (agentic) {
            const prepared = yield* prepareToolSnapshots(runTools, {
              userId,
              chatId,
              slotId,
              versionId,
              forkId: forkId ?? null,
              leafSlotId: generation.leafSlotId as SlotId | null,
              viewers: generation.viewers,
              rolloutId,
              toolCallId: "",
              cache: new Map(),
              reader,
              writer: toolWriter(writer)
            }).pipe(Effect.catchCause((cause) => serverFailure("PrepareToolSnapshots")(cause)))
            // The snapshot keeps the frozen form; this run reads the prepared state itself.
            if (Object.keys(prepared.frozen).length > 0) snapshot = { ...snapshot, agentToolState: prepared.frozen }
            if (Object.keys(prepared.state).length > 0) generation = { ...generation, agentToolState: prepared.state }
          }
          const finish = finishing(request, rolloutId)
          // Opened and closed as a resource of the stream's scope: once it's open, it's closed
          // whenever and however the generation ends, a stop before the first token included.
          yield* Effect.acquireRelease(
            writer.StartRollout({
              userId,
              chatId,
              slotId,
              versionId,
              rolloutId,
              leafSlotId: generation.leafSlotId as SlotId | null,
              forkId,
              connectionId: model.connectionId as ConnectionId,
              modelId: model.modelId as ModelId,
              // An agent turn's tools and contract are frozen with its context (spec/AGENTIC.md §3.3).
              snapshot: agentic
                ? `${JSON.stringify({ ...snapshot, ...(request.storyAt ? { storyAt: request.storyAt } : {}), ...(decisionsOff.length ? { decisionsOff } : {}) }).slice(0, -1)},"agent":${JSON.stringify(
                    {
                      mode: planned.mode,
                      contract: plan.contract,
                      turnCap: plan.turnCap,
                      inspection: generation.inspection,
                      tools: frozenTools,
                      ...(cardSkills.length ? { cardSkills } : {}),
                      ...(storyMcp && Object.keys(mcpChoices).length ? { mcpChoices } : {})
                    }
                  )}}`
                : decisionsOff.length
                  ? `${assembled.snapshot.slice(0, -1)},"decisionsOff":${JSON.stringify(decisionsOff)}}`
                  : assembled.snapshot,
              ...(agentic ? { mode: planned.mode } : {}),
              issues: generation.issues,
              variables: generation.variables,
              frozenMessages: generation.frozenMessages.map((m) => ({ ...m, versionId: m.versionId as VersionId }))
            }),
            (_, exit) => finish(exit)
          ).pipe(
            Effect.catchTag("NotFound", () =>
              Effect.fail(new GenerationFailed({ class: "not_found", message: "The model or the message is gone." }))
            ),
            // An Auto turn whose chat changed before its request was made (db/autoGuard.ts).
            Effect.catchTag("AutoRefused", (refused) =>
              Effect.fail(
                new GenerationFailed({
                  class: "auto_refused",
                  message:
                    refused.reason === "settings"
                      ? "Not sent: your settings changed after auto replies started this reply."
                      : "Not sent: this chat changed after auto replies started this reply."
                })
              )
            ),
            Effect.catchTag(["StorageError", "RpcClientError"], serverFailure("StartRollout"))
          )
          const outputStrategy = execution.replies.get("reply")
          if (!outputStrategy)
            return yield* new GenerationFailed({
              class: "unavailable",
              message: "Reply output strategy is unavailable."
            })
          const output = outputStrategy.create({
            prefix: !agentic && model.prefill === "tool_schema" ? generation.request.prefill : null,
            request,
            generation,
            rolloutId
          })
          const strategy = execution.replyStrategies.get(plan.strategy)
          if (!strategy)
            return yield* new GenerationFailed({ class: "unavailable", message: "Reply strategy is unavailable." })
          const reply = strategy.run({
            purpose: profile.purpose,
            request,
            generation,
            rolloutId,
            output,
            providers,
            ...(agentic
              ? {
                  agent: {
                    plan,
                    ...(snapshot.sendNudge === undefined ? {} : { sendNudge: snapshot.sendNudge }),
                    mode: planned.mode,
                    recentPrefix: snapshot.lcm?.measure?.recentNow,
                    allowsOutside: profile.allowsOutside,
                    tools: offer.tools,
                    offered: frozenTools,
                    kind: chat.kind,
                    cardSkills,
                    ...(loadingWireFor(execution, model) ? { loadingWire: loadingWireFor(execution, model)! } : {}),
                    reader,
                    writer,
                    ...(!profile.allowsOutside ? { media: makeMediaFor(rolloutId) } : {}),
                    ...(refusalJudge ? { refusalJudge } : {}),
                    ...(profile.allowsOutside
                      ? {
                          sight: makeLibrarySight({ registries: execution, reader, writer, userId, chatId, rolloutId })
                        }
                      : {}),
                    permit: makePermit({
                      registries: execution,
                      reader,
                      writer,
                      userId,
                      chatId,
                      rolloutId,
                      ...(profile.allowsOutside ? {} : { story: { mcpChoices, choicesNow: branchMcpNow(request) } })
                    }),
                    onChanged: (target) => {
                      hub.publish(target, { _tag: "Reload" })
                      hub.publish(target, { _tag: "Lcm" })
                    },
                    onState: () => hub.publish(chatId, { _tag: "State" }),
                    onDisplayChanged: () => notices.publish(userId, { _tag: "DisplayPrefsChanged" }),
                    onLibraryChanged: () => notices.publish(userId, { _tag: "LibraryChanged" })
                  }
                }
              : {}),
            resolveImages: (input) =>
              hydrateMessageImages(input, model, (id) => reader.GetMediaFile({ userId, mediaId: id }), config.dataDir)
          })
          return parsed(request, generation, emptyAfterPrefill(request, generation, agentic, reply))
        })
      )

    return Option.some({ kind: "provider" as const, generate, requiresModel: true })
  })
)
