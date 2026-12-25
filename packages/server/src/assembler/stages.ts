import { stageToken } from "@dreamspan/shared/agentAudience.ts"
import { stageLcmState } from "@dreamspan/shared/stageLcm.ts"
import { forTarget } from "../agent/wire.ts"
import { supportsAnthropicClearAt, supportsOpenAIEphemeralInstructions } from "../providers/ephemeralTail.ts"
import { compactionScopeForModel } from "../providers/compaction.ts"
import { ELIDE_TRIGGER, elidedResultText } from "../agent/continuity.ts"
import { stageTranscriptText, workshopMessageText, type WorkshopMessage } from "../agent/workshopHistory.ts"
import { resolveSummaryModel } from "./summaryModel.ts"
import { cardSkills as readCardSkills, cardSkillsText, offeredSkills, skillsIndexText } from "../agent/toolLoading.ts"
import { prepareTextTokens } from "./textTokens.ts"
import { mergeLayoutStage } from "./merges.ts"
import { gapLinesStage } from "./gapLines.ts"
import { budgetTokens } from "@dreamspan/shared/imageTokens.ts"
import { FINISH_POST, FINISH_PREP, FINISH_SIDECAR, ownToolGuidance } from "@dreamspan/shared/agentInstructions.ts"
import {
  hasWorkshopSections,
  isWorkshopSection,
  WORKSHOP_PURPOSE,
  WORKSHOP_TURN,
  workshopDefaults,
  workshopOverride
} from "@dreamspan/shared/workshopPreset.ts"
import { reasoningSendBack, replySectionsOf, sectionsPrefix } from "@dreamspan/shared/replySections.ts"
import { modelName } from "@dreamspan/shared/cardNames.ts"
import { nameBlock, speakerLabel, speakerLabelOnce } from "./contextMarkup.ts"
import { ASSUMED_MAX_OUTPUT, DEFAULT_RESPONSE, withModelSettings } from "@dreamspan/shared/modelSettings.ts"
import { fitPair, resolveLcm, summaryMacroPrompts } from "@dreamspan/shared/lcmSettings.ts"
import { resolveThinkingPreservation } from "@dreamspan/shared/thinkingPreservation.ts"
import {
  agentInstructionsPrompt,
  charDefinitions,
  newestMessage,
  ownTurnNotes,
  presetOrder,
  stageHandoffsPrompt,
  withMain
} from "@dreamspan/shared/presetOrder.ts"
import { CARD_JOIN_PREFIX, CARD_JOIN_SUFFIX, type PromptCondition } from "@dreamspan/shared/docs/preset.ts"
import { conditionOf, triggersFor } from "@dreamspan/shared/presetConditions.ts"
import {
  CONTINUE_NUDGE,
  CONTINUE_TEXT,
  DIRECTION_PROMPT,
  endOfRequestText,
  FALLBACK_TEXT,
  GROUP_NUDGE,
  IMPERSONATION_PROMPT
} from "@dreamspan/shared/endOfRequest.ts"
import { schemaPrefillBudget } from "./prefill.ts"
import { lcmStage, summaryBlock } from "./lcm.ts"
import { isOtherSpeakerEntry, knowledgeStage, speakerIsolatesThinking, withoutUnknown } from "./knowledge.ts"
import { imageTokensStage, limitImageEstimates } from "./imageTokens.ts"
import { configurationOf, previousCut, previousStart } from "./cutState.ts"
import { assemblyBudget, contextBudget, contextLimit, loreAllowance, loreBudget } from "./budget.ts"
// The built-in assembler stages, in registration order (ARCHITECTURE §15 lists them).
import type { ChatMessage } from "@dreamspan/shared/macros/context.ts"
import type { CardFields } from "@dreamspan/shared/macros/context.ts"
import type { VariableEffect } from "@dreamspan/shared/macros/variables.ts"
import { isMoveCompanion, receivesNote } from "@dreamspan/shared/noteAudience.ts"
import {
  branchOwned,
  type ChatState,
  DEFAULT_HTML_DEPTH,
  DEFAULT_WORKING_BUDGET,
  foldState,
  noteSwitches,
  swappedCard
} from "@dreamspan/shared/state.ts"
import { formatWorkingContext } from "@dreamspan/shared/workingContext.ts"
import { htmlDepthForm } from "./htmlDepth.ts"
import { anyOf, noteCondition } from "@dreamspan/shared/docs/note.ts"
import { AWAY_ACTS_AS_MUTED, awayAt } from "@dreamspan/shared/knowledge.ts"
import { Effect, type Scope } from "effect"
import { loreActivationStage, lorebooksStage } from "./loreStages.ts"
import { SUMMARY_HISTORY, summaryOnPath as selectSummary } from "./summary.ts"
import { cachePrefixDigests, placeBreakpoints, summaryLevelOf } from "./breakpoints.ts"
import { DEFAULT_MAX_IMAGES, imagesStage, messageImagesOf, traceImages } from "./images.ts"
import { reasoningReplayStage } from "./reasoningReplay.ts"
import { attachmentLines } from "./attachments.ts"
import { attachedElements, inlineLimit } from "../agent/libraryView.ts"
import { cardBlock, personaBlock } from "./layouts.ts"
import { cardFieldKey, replacementFor, replacementsStage } from "./replacements.ts"
import { cardFields, makeMacroEnvironment, type MacroEnvironment, type MessagePosition, type Names } from "./macros.ts"
import {
  applyScripts,
  compile,
  makeRegexDeadline,
  makeScriptRunner,
  PLACEMENT,
  REGEX_MS,
  REGEX_OUTPUT,
  type PromptScript,
  type ScriptRunner
} from "./regex.ts"
import { builtinScriptSources, type ScriptSource } from "./scriptSources.ts"
import type { RegexScript } from "@dreamspan/shared/docs/regexScript.ts"
import type { ScriptRef } from "@dreamspan/shared/regexScripts.ts"
import {
  projectedScript,
  projectedScriptKey,
  withLibraryText,
  type Assembly,
  type AssemblerStage,
  AssemblySources,
  type Cast,
  type Mode,
  need,
  type PositionedEvent,
  type ProjectedEntry,
  type ProjectionRegistry,
  type RoleProjection,
  type Scripted,
  type StageRegistry
} from "./pipeline.ts"
import {
  type ChatLine,
  compose,
  disabledIn,
  exampleBlocks,
  type Injection,
  injectInChat,
  merged,
  parseExampleBlock,
  postProcess,
  sanitizeName,
  squash,
  type StMessage,
  type StPrompt,
  type Text,
  tokensOf,
  estimateTokens
} from "./st.ts"
import {
  AssemblyFailed,
  type CardInput,
  type ContextSnapshot,
  type GenerationType,
  type HistoryEntry,
  characterNoteText,
  historyLeafOf,
  type NoteInput,
  noteCard,
  type Target,
  type Role,
  type Source
} from "./types.ts"

/** A stage that reads nothing more; it may fail the assembly with AssemblyFailed. */
const sync = (id: string, run: (assembly: Assembly) => void): AssemblerStage => ({
  id,
  run: (assembly) =>
    Effect.suspend(() => {
      try {
        run(assembly)
      } catch (error) {
        if (error instanceof AssemblyFailed) return Effect.fail(error)
        throw error
      }
      return Effect.succeed(assembly)
    })
})

/** How many messages one read of the path takes. */
const HISTORY_WINDOW = 200

const clipForSummary = (assembly: Assembly, text: string) => {
  const cap = assembly.request.summaryClipTokens
  if (assembly.agentScope || cap === undefined || text.length <= cap * 4) return text
  const marker = "\n[Message clipped for summarization.]"
  return text.slice(0, Math.max(0, cap * 4 - marker.length)) + marker
}

const hasSummary = (assembly: Assembly, piece: number): boolean =>
  assembly.pieces[piece]?.source.kind === "summary" ||
  (assembly.lcmFailurePieces?.some((failure) => failure.piece === piece) ?? false) ||
  (assembly.pieces[piece]?.parts?.some((p) => hasSummary(assembly, p)) ?? false)

const presetSource = (
  assembly: Assembly,
  identifier: string,
  condition?: Exclude<PromptCondition, "always">
): Source => {
  const preset = need(assembly, "preset")
  return { kind: "preset", ref: preset.ref, revision: preset.revision, identifier, ...(condition ? { condition } : {}) }
}

const cardSource = (assembly: Assembly, card: CardInput, field: string): Source => ({
  kind: "card",
  entity: card.entity,
  revision: card.revision,
  ...(need(assembly, "cast").personas.some((p) => p.entity === card.entity) ? { persona: true } : {}),
  field
})

const recorded = (entry: HistoryEntry, cast: Cast) =>
  entry.speaker === null ? undefined : [...cast.characters, ...cast.personas].find((c) => c.entity === entry.speaker)

/** Whether `card` was the persona in `entry`: the user played it there (`Cast.personaAt`). */
const playedIn = (entry: HistoryEntry, cast: Cast, card: CardInput) => {
  const at = cast.personaAt?.get(entry.versionId)
  return at === undefined ? cast.personas.includes(card) : at === card.entity
}

/** The user's side or the model's: a card the user plays speaks on the user's side. */
const sideOf = (entry: HistoryEntry, cast: Cast) => {
  const card = recorded(entry, cast)
  return card ? (playedIn(entry, cast, card) ? "user" : "assistant") : entry.side
}

/** The card a message belongs to: its recorded speaker, else the first of its side. */
const speakerOf = (entry: HistoryEntry, cast: Cast): CardInput | undefined =>
  recorded(entry, cast) ??
  (entry.side === "user"
    ? (cast.personas.find((p) => p.entity === cast.personaAt?.get(entry.versionId)) ?? cast.personas[0])
    : cast.characters[0])

const pathStage: AssemblerStage = {
  id: "path",
  run: (assembly) =>
    Effect.gen(function* () {
      const sources = yield* AssemblySources
      assembly.target = yield* sources.target
      return assembly
    })
}

const stateStage: AssemblerStage = {
  id: "state",
  run: (assembly) =>
    Effect.gen(function* () {
      const sources = yield* AssemblySources
      // The leaf limits message history. For a new swipe, sources.events also includes
      // current user changes on this branch, even those marked below the target (DESIGN §3.4).
      const events = yield* sources.events(historyLeafOf(need(assembly, "target")))
      assembly.events = events
      const state = { ...foldState(events.map((e) => e.event)), ...assembly.request.stageSummaryState }
      const agent = assembly.request.agent
      if (agent?.workflowRef && agent.workflowRef !== state.workflowBinding?.ref)
        state.workflowBinding = { ref: agent.workflowRef }
      const stageId = agent?.stageKind === "stage" ? (agent.stageId ?? "") : ""
      const persistent =
        !agent?.workshop && (agent?.stageContinuity ?? assembly.request.thinkingOverrides?.continuity) === "persistent"
      if (persistent && state.workflowBinding) assembly.agentScope = stageToken(state.workflowBinding.ref, stageId)
      assembly.state = persistent && !assembly.request.stageSummaryState ? stageLcmState(state, stageId) : state
      assembly.thinkingDefaults = sources.thinkingDefaults ? yield* sources.thinkingDefaults() : null
      return assembly
    })
}

const resolvedThinking = (assembly: Assembly) => {
  const base = resolveThinkingPreservation(
    Boolean(assembly.request.agent?.workshop || assembly.request.summaryJob?.workshop),
    need(assembly, "state").thinkingSettings,
    assembly.thinkingDefaults,
    assembly.preset ? reasoningSendBack(replySectionsOf(assembly.preset.doc)) : 0
  )
  const agent = assembly.request.agent
  const plainOverrides = assembly.request.thinkingOverrides
  return {
    ...base,
    ...(plainOverrides?.continuity !== undefined ? { continuity: plainOverrides.continuity } : {}),
    ...(plainOverrides?.mode !== undefined ? { mode: plainOverrides.mode } : {}),
    ...(plainOverrides?.lastN !== undefined ? { lastN: plainOverrides.lastN } : {}),
    ...(agent?.stageContinuity !== undefined ? { continuity: agent.stageContinuity } : {}),
    ...(agent?.stageThinkingMode !== undefined ? { mode: agent.stageThinkingMode } : {}),
    ...(agent?.stageThinkingLastN !== undefined ? { lastN: agent.stageThinkingLastN } : {})
  }
}

const REPLY_BOUND_REMINDERS = new Set(["stage_handoff", "direction", "turn_cue", "ephemeral_tail"])

// A preset can read notes through a field, variable or {{summary}}. Capture the same
// conservative inputs as the request, before adding dependencies from replayed turns.
const reminderMeta = (assembly: Assembly) => JSON.stringify({ noteInputs: [...(assembly.noteInputs ?? [])].sort() })

const REMINDER_KIND_ORDER: Readonly<Record<string, number>> = {
  stage_handoff: 0,
  turn_cue: 1,
  direction: 2,
  working_folder: 3,
  changed_in_view: 4,
  reversal: 5,
  lore: 6,
  note_snapshot: 7,
  custom: 8
}

/**
 * Canonical deterministic ordering for persisted and live `<system-reminder>` blocks so
 * Turn T's tail and Turn T+1's replayed pre-assistant reminder match byte for byte.
 */
const formatReminders = (
  reminders: ReadonlyArray<{ readonly kind?: string; readonly title?: string | null; readonly content: string }>
) =>
  [...reminders]
    .sort(
      (a, b) =>
        (REMINDER_KIND_ORDER[a.kind ?? "custom"] ?? 99) - (REMINDER_KIND_ORDER[b.kind ?? "custom"] ?? 99) ||
        (a.title ?? "").localeCompare(b.title ?? "") ||
        a.content.localeCompare(b.content)
    )
    .map((r) => `<system-reminder>\n${r.content}\n</system-reminder>`)
    .join("\n")

/** The cast a state names, its cards through their layers; `speaker` speaks, when it's known. */
const castOf = (state: ChatState, speakerId: string | null, ordinal: number) =>
  Effect.gen(function* () {
    const sources = yield* AssemblySources
    const selected = state.playedByMe.slice(-1)
    const played = new Set(selected)
    const wanted = [...new Set([...state.participants, ...state.playedByMe, ...(speakerId ? [speakerId] : [])])]
    const cards = new Map((yield* sources.cards(wanted, state.cardBindings)).map((c) => [c.entity, c]))
    const characters = wanted.filter((e) => !played.has(e)).flatMap((e) => cards.get(e) ?? [])
    const personas = selected.flatMap((e) => cards.get(e) ?? [])
    const away = awayAt(state)
    // Muted, and away where it counts as muted (spec/CHARACTER-CONTEXT.md §9.3, `AWAY_ACTS_AS_MUTED`).
    const absent = new Set([...state.absent, ...(AWAY_ACTS_AS_MUTED ? away : [])])
    // A muted or away character is never picked to speak (DESIGN §3.5; spec/CHARACTER-CONTEXT.md
    // §5); it speaks only when named.
    const speaker =
      (speakerId ? cards.get(speakerId) : undefined) ??
      characters.find((c) => !absent.has(c.entity) && !away.includes(c.entity)) ??
      null
    const type: GenerationType =
      speaker && played.has(speaker.entity) ? "impersonate" : ordinal > 0 ? "swipe" : "normal"
    const cast: Cast = { characters, personas, absent, speaker, type }
    return cast
  })

/**
 * A summary's cast: who its range's messages were written with, as their versions recorded them
 * then (`summaryJob.cast`, db/lcmRangeCast.ts), each card at its revision then, every persona of
 * the range among the personas. Its speaker is the range's last speaking character (its last
 * message's speaker unless that was the persona), else the first character present.
 */
const recordedCastOf = (state: ChatState, recorded: NonNullable<NonNullable<ContextSnapshot["summaryJob"]>["cast"]>) =>
  Effect.gen(function* () {
    const sources = yield* AssemblySources
    const speakerId = recorded.speaker ?? null
    const wanted = [...new Set([...recorded.characters, ...recorded.personas, ...(speakerId ? [speakerId] : [])])]
    // Each card at its revision then (owner, 2026-11-29: "as they were then"), not its current one.
    const bindings = { ...state.cardBindings, ...recorded.revisions }
    const cards = new Map((yield* sources.cards(wanted, bindings)).map((c) => [c.entity, c]))
    const characters = recorded.characters.flatMap((e) => cards.get(e) ?? [])
    const personas = recorded.personas.flatMap((e) => cards.get(e) ?? [])
    const away = awayAt(state)
    const absent = new Set([...state.absent, ...(AWAY_ACTS_AS_MUTED ? away : [])])
    const speaker =
      (speakerId ? cards.get(speakerId) : undefined) ??
      characters.find((c) => !absent.has(c.entity) && !away.includes(c.entity)) ??
      null
    const cast: Cast = {
      characters,
      personas,
      absent,
      speaker,
      type: "quiet",
      ...(recorded.persona ? { personaAt: new Map(Object.entries(recorded.persona)) } : {})
    }
    return cast
  })

const castStage: AssemblerStage = {
  id: "cast",
  run: (assembly) =>
    Effect.gen(function* () {
      const target = need(assembly, "target")
      const recorded = assembly.request.summarizing ? assembly.request.summaryJob?.cast : undefined
      if (recorded) {
        assembly.cast = yield* recordedCastOf(need(assembly, "state"), recorded)
        return assembly
      }
      assembly.cast = yield* castOf(
        need(assembly, "state"),
        swappedCard(
          need(assembly, "events").map((e) => e.event),
          target.speaker
        ),
        target.ordinal
      )
      if (assembly.request.summarizing) assembly.cast = { ...assembly.cast, type: "quiet" }
      // ST's Continue: its own generation type, which a preset prompt's trigger can name.
      else if (target.continues) assembly.cast = { ...assembly.cast, type: "continue" }
      return assembly
    })
}

const modelStage: AssemblerStage = {
  id: "model",
  run: (assembly) =>
    Effect.gen(function* () {
      const sources = yield* AssemblySources
      const bindings = need(assembly, "state").modelBindings
      // A summary is written with the summary model: the chat's own, else the account's, else the chat's.
      if (assembly.request.summarizing) {
        const resolved = yield* resolveSummaryModel(sources, bindings)
        assembly.model = resolved.model
        if (resolved.unavailable)
          assembly.issues.push({
            kind: "summary_model_unavailable",
            message:
              "A chosen summary model is unavailable. This summary uses the next available account or chat model."
          })
      } else assembly.model = yield* sources.model(bindings[""] ?? null)
      return assembly
    })
}

const presetStage: AssemblerStage = {
  id: "preset",
  run: (assembly) =>
    Effect.gen(function* () {
      const sources = yield* AssemblySources
      const settings = assembly.request.summarizing
        ? resolveLcm(need(assembly, "state").lcm, sources.lcmDefaults ? yield* sources.lcmDefaults() : null)
        : null
      assembly.preset = yield* sources.preset({
        role: null,
        chat: need(assembly, "state").presetBindings[""] ?? null,
        connection: null,
        ...(settings?.withPreset === "specific" && settings.preset ? { summary: settings.preset } : {})
      })
      // The budget, samplers and wire settings are always the model's (or, with no model, the
      // defaults over the assumed window): whatever a preset document carries never applies.
      const model = assembly.model
      assembly.preset = {
        ...assembly.preset,
        doc: withModelSettings(assembly.preset.doc, model?.settings ?? {}, model?.context, model?.maxOutput)
      }
      // A story can share a preset with a workshop. Exclude its marked sections before
      // computing placement, conditions or macros, including in workflow stages.
      const doc = assembly.preset.doc
      if (
        !assembly.request.agent?.workshop &&
        !assembly.request.summaryJob?.workshop &&
        hasWorkshopSections(doc.prompts)
      ) {
        const ids = new Set(doc.prompts.filter(isWorkshopSection).map((p) => p.identifier))
        assembly.preset = {
          ...assembly.preset,
          doc: {
            ...doc,
            prompts: doc.prompts.filter((p) => !ids.has(p.identifier)),
            order: doc.order.filter((e) => !ids.has(e.identifier))
          }
        }
      }
      // A planner that sizes its turns' replies from the model (spec/WORKSHOP-CONTEXT.md §1.2):
      // the model's max output within a quarter of the context size; its own setting still wins.
      if (
        assembly.request.agent?.response === "model" &&
        model &&
        model.settings?.samplers?.openai_max_tokens === undefined
      ) {
        const samplers = assembly.preset.doc.samplers
        const size = Math.min(samplers.openai_max_context, model.context ?? Number.POSITIVE_INFINITY)
        assembly.preset = {
          ...assembly.preset,
          doc: {
            ...assembly.preset.doc,
            samplers: {
              ...samplers,
              openai_max_tokens: Math.max(1, Math.min(model.maxOutput ?? ASSUMED_MAX_OUTPUT, Math.floor(size / 4)))
            }
          }
        }
      }
      return assembly
    })
}

/** Whether each note the events turned on or off is on, as they last left it. */
const switchesOf = (events: ReadonlyArray<PositionedEvent>, notes: ReadonlyArray<NoteInput> = []) =>
  noteSwitches(
    events.map((e) => e.event),
    notes
  )

/** A card's note on in every chat unless the chat switches it off (`on_by_default`). */
const onByDefault = (note: NoteInput) => noteCard(note.doc) !== null && note.doc.on_by_default === true

/**
 * The notes that are on (DESIGN §4.1): a card's note with `on_by_default` (an imported
 * Character's Note, which ST always sends) unless the chat turned it off; any other note,
 * the chat's own included, once the chat turns it on (`note.activate`). A slot linked to a
 * shared note that's gone (in the bin) sends nothing.
 */
const activeNotes = (switches: ReadonlyMap<string, boolean>, notes: ReadonlyArray<NoteInput>) =>
  notes.filter((note) => (switches.get(note.entity) ?? onByDefault(note)) && note.link?.revision !== null)

/** Whether a note has a condition, which makes it come and go with the turn (DESIGN §4.1). */
const conditioned = (note: NoteInput) =>
  noteCondition(note.doc).when !== "always" ||
  (note.doc.placement.mode === "section" && note.doc.placement.section === "own_turn")

/**
 * Whether a note's condition holds for the message being generated: on the turn of any of its
 * cards, when the speaker is one of them (a swipe's or continuation's included); while any of
 * its cards isn't muted. A card that isn't in the cast at the leaf counts for neither.
 */
const noteConditionHolds = (note: NoteInput, cast: Cast, events: ReadonlyArray<PositionedEvent> = []) => {
  const condition = noteCondition(note.doc)
  const placement = note.doc.placement
  if (placement.mode === "section" && placement.section === "own_turn" && cast.speaker?.entity !== noteCard(note.doc))
    return false
  if (condition.when === "always") return true
  if (condition.when === "own_turn") return noteCard(note.doc) !== null && cast.speaker?.entity === noteCard(note.doc)
  const named = inCastOf(condition.cards, cast, events)
  return condition.when === "turn"
    ? named.some((card) => cast.speaker?.entity === card.entity)
    : named.some((card) => !isMuted(cast, card.entity))
}

/** Placement and every macro, including historical card macros, use the same test. */
const noteDue = (assembly: Assembly, note: NoteInput, cast: Cast, events: ReadonlyArray<PositionedEvent>) => {
  const own =
    note.doc.condition?.when === "own_turn" ||
    (note.doc.placement.mode === "section" && note.doc.placement.section === "own_turn")
  if (!assembly.request.summarizing || !own) return noteConditionHolds(note, cast, events)
  const owner = noteCard(note.doc)
  const audience = assembly.request.summaryJob?.audience
  return owner !== null && audience !== undefined && audience.length > 0 && audience.every((id) => id === owner)
}

/** The cards of `cards` in the cast at the leaf, in their order, following branch swaps (`card.swap`). */
const inCastOf = (cards: ReadonlyArray<string>, cast: Cast, events: ReadonlyArray<PositionedEvent> = []) => {
  const members = [...cast.characters, ...cast.personas]
  const raw = events.map((e) => e.event)
  const seen = new Set<string>()
  return cards.flatMap((entity) => {
    const resolved = raw.length > 0 ? (swappedCard(raw, entity) ?? entity) : entity
    if (seen.has(resolved)) return []
    const card = members.find((c) => c.entity === resolved)
    if (!card) return []
    seen.add(resolved)
    return [card]
  })
}

/** Whether a card is muted at the leaf (DESIGN §3.5): unit P1-1's mute is `presence.set`. */
const isMuted = (cast: Cast, entity: string) => cast.absent.has(entity)

/** A condition in words, for the request inspector. */
const conditionText = (note: NoteInput, cast: Cast, events: ReadonlyArray<PositionedEvent> = []) => {
  const condition = noteCondition(note.doc)
  if (
    condition.when === "always" &&
    !(note.doc.placement.mode === "section" && note.doc.placement.section === "own_turn")
  )
    return undefined
  if (condition.when === "always" || condition.when === "own_turn") {
    const owner = [...cast.characters, ...cast.personas].find((c) => c.entity === noteCard(note.doc))
    return `only on ${owner ? modelName(owner.doc) : "its card"}'s turns`
  }
  // A card not in the cast never counts, so only the cast's are named, unless none of them is.
  const inCast = inCastOf(condition.cards, cast, events)
  const names = inCast.length > 0 ? inCast.map((c) => modelName(c.doc)) : ["a card not in the chat"]
  return condition.when === "turn"
    ? `on ${anyOf(names.map((name) => `${name}'s`))} turn`
    : `while ${anyOf(names)} isn't muted`
}

/**
 * An imported summary as ST would send it on this path: the newest of its texts saved on a
 * message of the path, up to the leaf (DATA-MODEL §15, invariant 5); none when the path has
 * none of them. A text with no message (one the user wrote) applies anywhere. The
 * template and placement are the current revision's, which alone keeps them.
 */
const summaryOnPath = (notes: ReadonlyArray<NoteInput>, target: Target) =>
  Effect.gen(function* () {
    const sources = yield* AssemblySources
    const leaf = historyLeafOf(target)
    const placed = yield* Effect.forEach(notes, (note) =>
      Effect.gen(function* () {
        if (note.doc.kind !== "imported_summary" || note.doc.source_slot_id === undefined) return [note]
        const history = yield* sources.noteHistory(note.entity, note.revision, SUMMARY_HISTORY)
        const saved = [...new Set(history.flatMap((r) => (r.doc.source_slot_id ? [r.doc.source_slot_id] : [])))]
        const onPath = yield* sources.onPath(leaf, saved)
        const found = selectSummary(note.doc, history, onPath)
        return found ? [{ ...note, ...found }] : []
      })
    )
    return placed.flat()
  })

const notesStage: AssemblerStage = {
  id: "notes",
  run: (assembly) =>
    Effect.gen(function* () {
      const sources = yield* AssemblySources
      const state = need(assembly, "state")
      const cast = need(assembly, "cast")
      const target = need(assembly, "target")
      const notes = yield* sources.notes(
        [...cast.characters, ...cast.personas].map((c) => c.entity),
        state.noteRevisions
      )
      // Before anything reads a note: macros, replacements, lore and placement see only its own agent's.
      const agent = assembly.request.noteAgent
      const excluded = assembly.request.summaryJob?.excludedNotes
      const received = notes.filter(
        (note) =>
          isMoveCompanion(note.doc) ||
          (!excluded?.includes(note.entity) && receivesNote(state.noteAudiences, note, agent))
      )
      const withheld = notes.filter((note) => !received.includes(note))
      const switches = switchesOf(need(assembly, "events"), notes)
      if (withheld.length > 0) {
        assembly.notesWithheld = withheld.map((note) => note.entity)
        // For the user's request inspector only: ids, no text.
        assembly.skippedPrompts = activeNotes(switches, withheld).map((note) => ({
          kind: "note",
          entity: note.entity,
          revision: note.revision,
          activation: {
            kind: "note",
            activation: switches.get(note.entity) === true ? "explicit" : "default",
            interval: null,
            userMessages: null,
            due: false,
            otherAgents: true
          }
        }))
      }
      const active = yield* summaryOnPath(activeNotes(switches, received), target)
      // A summary request sends no notes unless the chat says so: they can tell of events after
      // the chunk (DESIGN §8).
      if (
        assembly.request.summarizing &&
        !resolveLcm(state.lcm, sources.lcmDefaults ? yield* sources.lcmDefaults() : null).withNotes
      ) {
        // Moving a passage changes the shared definition, even when a summary omits
        // notes. Dropping its replacement would restore the private original field.
        assembly.omitNotes = true
        assembly.notes = active.filter((note) => isMoveCompanion(note.doc))
        return assembly
      }
      assembly.notes = active
      return assembly
    })
}

/**
 * Gate after the history's roles exist, before any note can change its last role: a note
 * whose condition doesn't hold this turn isn't due. It sends no text and has no macro
 * effects, but keeps its place as a cache boundary. A note's old `interval` is ignored.
 */
const noteGateStage = sync("note-gate", (assembly) => {
  assembly.sendIfEmpty =
    need(assembly, "projected").at(-1)?.role === "assistant" &&
    need(assembly, "preset").doc.utility_prompts.send_if_empty !== ""
  const cast = need(assembly, "cast")
  const events = need(assembly, "events")
  const active = assembly.notes ?? []
  const switches = switchesOf(events, active)
  const holds = new Map(active.map((note) => [note.entity, noteDue(assembly, note, cast, events)]))
  assembly.noteDecisions = new Map(
    active.map((note) => {
      const condition = conditionText(note, cast, events)
      return [
        note.entity,
        {
          kind: "note" as const,
          activation: switches.get(note.entity) === true ? ("explicit" as const) : ("default" as const),
          interval: null,
          userMessages: null,
          ...(condition === undefined ? {} : { condition }),
          due: holds.get(note.entity)!
        }
      ]
    })
  )
  assembly.skippedNotes = active.filter((note) => !holds.get(note.entity))
  for (const note of assembly.skippedNotes) {
    if (
      note.doc.condition?.when === "own_turn" ||
      (note.doc.placement.mode === "section" && note.doc.placement.section === "own_turn")
    )
      need(assembly, "macros").verbatim(`note:${note.entity}`, noteSource(assembly, note), "")
  }
  assembly.notes = active.filter((note) => holds.get(note.entity))
  // Capture before replacements consume notes and before lore and macros can move their
  // effects into pieces with completely different sources.
  if (assembly.request.summaryJob?.withPreset !== false)
    for (const note of assembly.notes) (assembly.noteInputs ??= new Set<string>()).add(note.entity)
})

const modeOf = (state: ChatState): Mode => ({
  projection: state.rolesProjection ?? "by_writer",
  loreBelowHistory: state.loreBelowHistory ?? true,
  cardsRotation: state.cardsRotation ?? false,
  htmlDepth: state.htmlDepth ?? DEFAULT_HTML_DEPTH
})

const modeStage = sync("mode", (assembly) => {
  const state = need(assembly, "state")
  assembly.mode = modeOf(state)
  // Card layout is the preset's, never the chat's (DESIGN §5.0): an old choice is ignored, and said once.
  if (state.layoutCards !== null)
    assembly.issues.push({
      kind: "layout_ignored",
      message: `This chat chose the "${state.layoutCards}" card layout, which no longer applies: the preset's markers place the cards.`
    })
})

/**
 * The bindings macros see (DESIGN §5.3): in preset text `{{char}}` is the cast and `{{user}}`
 * the characters the user plays, which for one character and one persona are ST's.
 */
const namesFor = (state: ChatState, cast: Cast): Names => {
  const pinned = state.macroBindings
  const join = (cards: ReadonlyArray<CardInput>) => cards.map((c) => modelName(c.doc)).join(", ")
  const everyone = [...cast.characters, ...cast.personas]
  // One persona for a reply; a summary over a persona switch names each it was written with.
  const persona = join(cast.personas)
  return {
    user: pinned["user"] ?? (persona || "User"),
    char: pinned["char"] ?? join(cast.characters),
    group: join(cast.characters),
    groupNotMuted: join(cast.characters.filter((c) => !cast.absent.has(c.entity))),
    notChar: join(everyone.filter((c) => c.entity !== cast.speaker?.entity))
  }
}

/**
 * Macro expansion by source (DESIGN §5.6): sets up the expander the later stages use for
 * preset and card text. The path's messages come in once they're read (`resolve`).
 */
/**
 * The card fields preset text reads: ST's character, or the first of the cast, which stays the
 * same from turn to turn, with its in-chat notes that are on as ST's Character's Note.
 */
const macroCard = (
  assembly: Assembly,
  cast: Cast,
  candidates: ReadonlyArray<NoteInput> | undefined,
  events: ReadonlyArray<PositionedEvent> = [],
  inputs?: Set<string>
) => {
  const card = cast.characters[0]
  const notes = candidates?.filter((note) => noteDue(assembly, note, cast, events))
  const fields = cardFields(card, cast.personas, characterNoteText(notes, card?.entity), notes, inputs)
  if (!inputs || !card || !fields.depthPrompt) return fields
  const text = fields.depthPrompt
  Object.defineProperty(fields, "depthPrompt", {
    get() {
      for (const note of notes ?? []) if (characterNoteText([note], card.entity)) inputs.add(note.entity)
      return text
    }
  })
  return fields
}

const macrosStage = sync("macros", (assembly) => {
  const cast = need(assembly, "cast")
  const events = need(assembly, "events")
  const preset = need(assembly, "preset").doc
  const written = summaryNotes(assembly).filter((note) => note.doc.content.trim() !== "")
  // The note gate comes later; a summary note not due by its condition fills nothing, as it sends nothing.
  const switchedOn = written.filter((note) => noteDue(assembly, note, cast, events))
  const filled = switchedOn.map((note) => note.doc.content.trim()).join("\n\n")
  assembly.summaryFill = {
    prompts: summaryMacroPrompts(preset),
    kind: switchedOn.length ? "notes" : "none",
    count: switchedOn.length,
    tokens: estimateTokens(filled),
    titles: switchedOn.map((note) => note.doc.title)
  }
  assembly.macros = makeMacroEnvironment(assembly, {
    names: namesFor(need(assembly, "state"), cast),
    card: macroCard(assembly, cast, assembly.notes, events, (assembly.noteInputs ??= new Set<string>())),
    collapseNewlines: preset.collapse_newlines === true,
    messages: [],
    model: assembly.model?.key ?? "",
    maxContextTokens: preset.samplers.openai_max_context,
    maxResponseTokens: preset.samplers.openai_max_tokens,
    type: cast.type,
    chatId: need(assembly, "target").chatId,
    variables: need(assembly, "state").vars,
    // `{{summary}}` is ST's one summary (DESIGN §8): the chat's switched-on summary notes on this
    // path that are due by their condition, in note order, never the summaries; a note that is off
    // sends nothing anywhere. A condition can change from turn to turn, so then it's never cached.
    summary: filled,
    summaryNotes: switchedOn.map((note) => note.entity),
    summaryVolatile: written.some((note) => noteCondition(note.doc).when !== "always"),
    // Who the model writes as, and the direction (DESIGN §2.2); a summary has neither.
    ...(assembly.request.summarizing
      ? {}
      : {
          speaker: cast.speaker ? modelName(cast.speaker.doc) : namesFor(need(assembly, "state"), cast).char,
          direction: need(assembly, "target").direction ?? ""
        })
  })
})

const scriptsStage: AssemblerStage = {
  id: "scripts",
  run: (assembly) =>
    Effect.gen(function* () {
      const lists: Array<{ readonly source: ScriptSource; readonly scripts: ReadonlyArray<RegexScript> }> = []
      for (const source of assembly.request.scriptSources?.list() ?? builtinScriptSources)
        lists.push({ source, scripts: yield* source.scripts(assembly) })
      assembly.scripts = compileScripts(assembly, lists)
      return assembly
    })
}

const placementOf = (entry: HistoryEntry, cast: Cast) =>
  sideOf(entry, cast) === "user" ? PLACEMENT.userInput : PLACEMENT.aiOutput

/**
 * The path, newest first, as far back as the budget could use: whole windows are read
 * until the text read, as the regex scripts leave it, would fill the budget on its own.
 * The budget then decides exactly which messages go (`compose`).
 */
const historyStage: AssemblerStage = {
  id: "history",
  run: (assembly) =>
    Effect.gen(function* () {
      const sources = yield* AssemblySources
      const target = need(assembly, "target")
      const cast = need(assembly, "cast")
      const runner = need(assembly, "scripts")
      const viewerScope =
        assembly.knowledge && assembly.knowledge.view !== "shared"
          ? {
              separate: true,
              identities: assembly.knowledge.viewer ? (assembly.knowledge.aliases ?? [assembly.knowledge.viewer]) : null
            }
          : undefined
      assembly.previousHistoryStart = yield* sources.historyStart(historyLeafOf(target), viewerScope)
      const stretch = assembly.knowledge?.stretch
      const stageView =
        viewerScope ??
        (stretch && (stretch.stored || stretch.ranges?.length)
          ? { identities: stretch.aliases ?? [stretch.viewer], stretch: true as const }
          : undefined)
      assembly.historyRevision = yield* sources.historyRevision(
        historyLeafOf(target),
        assembly.previousHistoryStart?.depth ?? 0
      )
      const budget = contextBudget(assembly)
      const scripted = new Map<string, Scripted>()
      const windows: Array<ReadonlyArray<HistoryEntry>> = []
      let leaf = historyLeafOf(target)
      let tokens = 0
      let depth = 0
      const nativeScopeKey = assembly.model ? compactionScopeForModel(assembly.model) : null
      const usableMidRun = (entry: HistoryEntry): boolean => {
        const nc = entry.nativeRunCompaction
        if (!nc) return false
        // Another character's summary holds what only they were sent.
        if (summarizedForAnother(assembly, entry)) return false
        return (nativeScopeKey !== null && nc.scopeKey === nativeScopeKey) || Boolean(nc.contentText?.trim())
      }
      let hitMidRunCompaction = false
      const allowReminder = (notes: readonly string[]) =>
        !assembly.omitNotes &&
        notes.every(
          (entity) =>
            !assembly.request.summaryJob?.excludedNotes?.includes(entity) &&
            receivesNote(need(assembly, "state").noteAudiences, { entity, doc: {} }, assembly.request.noteAgent)
        )
      while (
        leaf !== null &&
        leaf !== assembly.lcm?.cursor &&
        (tokens < budget || depth < (assembly.loreScanDepth ?? 0))
      ) {
        const read = yield* sources.history(
          leaf,
          HISTORY_WINDOW,
          assembly.lcm?.cursor ?? undefined,
          nativeScopeKey,
          stageView,
          true,
          allowReminder
        )
        // In a separate context, what the speaker missed is left out before the budget counts it.
        const window = { ...read, entries: yield* withoutUnknown(assembly, read.entries) }
        windows.push(window.entries)
        // A template's stored text isn't what it expands to, which may be nothing: it counts as
        // nothing here, so it never ends the read early.
        const verbatim: Array<{ readonly entry: HistoryEntry; readonly depth: number }> = []
        for (let i = window.entries.length - 1; i >= 0; i--) {
          const entry = window.entries[i]!
          if (!entry.inContext) continue
          if (entry.macroMode === "verbatim") verbatim.push({ entry, depth })
          depth++
        }
        const results = applyScripts(
          assembly,
          runner,
          verbatim.map(({ entry, depth }) => ({ text: entry.content, placement: placementOf(entry, cast), depth }))
        )
        verbatim.forEach(({ entry, depth }, i) => {
          const result = {
            ...results[i]!,
            text: clipForSummary(assembly, results[i]!.text || (entry.images?.length ? "[Image]" : ""))
          }
          scripted.set(entry.versionId, { ...result, depth })
          tokens += tokensOf({ content: result.text }, assembly.countText)
        })
        if (!assembly.request.rewrite && assembly.model && window.entries.some(usableMidRun)) {
          hitMidRunCompaction = true
          break
        }
        leaf = window.older
      }
      let entries: Array<HistoryEntry> = []
      for (let i = windows.length - 1; i >= 0; i--) {
        const chunk = windows[i]!
        for (let j = 0; j < chunk.length; j++) entries.push(chunk[j]!)
      }
      let historyOmitted =
        leaf === null ? 0 : Math.max(0, (entries[0]?.depth ?? target.depth) - (assembly.lcm?.cursorDepth ?? -1) - 1)
      if (!assembly.request.rewrite && assembly.model && (hitMidRunCompaction || entries.some(usableMidRun))) {
        const midIdx = entries.findLastIndex(usableMidRun)
        if (midIdx >= 0) {
          const entry = entries[midIdx]!
          const nc = entry.nativeRunCompaction!
          const sameScope = nativeScopeKey !== null && nc.scopeKey === nativeScopeKey
          entries = entries.slice(midIdx)
          if (assembly.lcm) assembly.lcm = { ...assembly.lcm, summaries: [] }
          assembly.providerCompaction = {
            id: nc.summaryId,
            scopeKey: nc.scopeKey,
            providerKind: nc.providerKind,
            format: nc.format,
            firstSlotId: nc.firstCoveredSlotId ?? entry.slotId,
            lastSlotId: nc.lastCoveredSlotId ?? entry.slotId,
            slotCount: nc.coveredSlotCount,
            contentText: nc.contentText,
            payloadJson: nc.payloadJson,
            coveredPrefixHash: nc.coveredPrefixHash,
            tokenCount: nc.tokenCount,
            triggerKind: "on_demand",
            degraded: !sameScope
          }
          historyOmitted = 0
        }
      }
      assembly.history = entries
      assembly.historyOmitted = historyOmitted
      assembly.scripted = scripted
      return assembly
    })
}

/**
 * Tagged sections at the start of replies (spec/REPLY-SECTIONS.md) go back to the model only
 * as the preset says: the last `send_back` replies of the card being written that have them,
 * in their original tags before the text, as ST's `add_to_prompts` / `max_additions` (only
 * the speaker's own, as ST does in a group). They're volatile: they leave as the chat grows.
 * Never in a summary request.
 */
const replySectionsStage = sync("reply-sections", (assembly) => {
  const { send_back: sendBack } = replySectionsOf(need(assembly, "preset").doc)
  // A summary sees the replies' text only.
  if (sendBack === 0 || assembly.request.summaryJob) return
  const speaker = need(assembly, "cast").speaker?.entity ?? null
  const scripted = new Map(need(assembly, "scripted"))
  let left = sendBack
  let hidden = 0
  // What the thinking panels show as sent or not (`reasoning-replay` records it).
  const sent: Array<import("@dreamspan/shared/thinkingSends.ts").ThinkingSend> = []
  for (const entry of [...need(assembly, "history")].reverse()) {
    // Another card's (both known and different) are skipped without counting, and recorded as `speaker`.
    if (!entry.inContext || !entry.replySections?.sections.length) continue
    if (speaker !== null && entry.speaker !== null && entry.speaker !== speaker) {
      sent.push({
        versionId: entry.versionId as import("@dreamspan/shared/chat.ts").VersionId,
        part: "sections",
        sent: false,
        reason: entry.thinkingHidden?.includes("sections") ? "hidden" : entry.side === "user" ? "unrecorded" : "speaker"
      })
      continue
    }
    if (left === 0) continue
    const read = scripted.get(entry.versionId)
    if (!read) continue
    // Thinking the user hid stays out, and only it: it still counts as one of the replies that
    // send theirs, so no older reply's thinking takes its place (SetThinkingHidden).
    if (entry.thinkingHidden?.includes("sections")) {
      hidden++
      left--
      sent.push({
        versionId: entry.versionId as import("@dreamspan/shared/chat.ts").VersionId,
        part: "sections",
        sent: false,
        reason: "hidden"
      })
      continue
    }
    // Each section's text through the prompt-only reasoning scripts at the message's depth,
    // as ST runs them on the reasoning it adds to a prompt, then back in its tags.
    const sections = entry.replySections
    const texts = applyScripts(
      assembly,
      need(assembly, "scripts"),
      sections.sections.map((section) => ({ text: section.text, placement: PLACEMENT.reasoning, depth: read.depth }))
    )
    const prefix = sectionsPrefix({
      ...sections,
      sections: sections.sections.map((section, i) => ({ ...section, text: texts[i]!.text }))
    })
    const applied = [...(read.applied ?? []), ...texts.flatMap((text) => text.applied ?? [])]
    scripted.set(entry.versionId, {
      ...read,
      text: prefix + read.text,
      volatile: true,
      ...(applied.length ? { applied } : {})
    })
    sent.push({
      versionId: entry.versionId as import("@dreamspan/shared/chat.ts").VersionId,
      part: "sections",
      sent: true,
      reason: "sent"
    })
    left--
  }
  assembly.thinkingSent = sent
  if (hidden > 0)
    assembly.issues.push({
      kind: "thinking_left_out",
      message:
        hidden === 1
          ? "Thinking you hid on an earlier reply was left out."
          : `Thinking you hid on ${hidden} earlier replies was left out.`
    })
  assembly.scripted = scripted
})

/** Lore scanning sees the prompt-side templates too; composition reuses these results. */
const loreScanStage = sync("lore-scan", (assembly) => {
  if (!need(assembly, "lorebooks").length) return
  const projected = need(assembly, "projected")
  const scripted = new Map(need(assembly, "scripted"))
  const rest = projected.flatMap((p, i) =>
    projectedScript(scripted, p)?.depth === projected.length - 1 - i ? [] : [i]
  )
  const results = applyScripts(
    assembly,
    need(assembly, "scripts"),
    rest.map((i) => ({
      text: need(assembly, "macros").text(projected[i]!.piece),
      placement: placementOf(projected[i]!.entry, need(assembly, "cast")),
      depth: projected.length - 1 - i
    }))
  )
  rest.forEach((index, i) =>
    scripted.set(projectedScriptKey(projected[index]!), { ...results[i]!, depth: projected.length - 1 - index })
  )
  assembly.scripted = scripted
})

/** Where a template message is: the cast, names and card its macros saw there. */
interface Position {
  readonly cast: Cast
  readonly names: Names
  readonly card: CardFields
  readonly restrictedCard?: boolean
}

/** What decides a position's cast, names and card: equal keys share them. */
const positionKey = (state: ChatState, events: ReadonlyArray<PositionedEvent>) =>
  JSON.stringify([
    state.participants,
    state.playedByMe,
    state.absent,
    awayAt(state),
    state.cardBindings,
    state.macroBindings,
    state.layoutCards,
    state.rolesProjection,
    state.noteRevisions,
    state.noteAudiences,
    [...switchesOf(events)]
  ])

/** `received`: whether the agent this is assembled for gets a note, there and now. */
const positionOf = (
  assembly: Assembly,
  state: ChatState,
  events: ReadonlyArray<PositionedEvent>,
  received: (state: ChatState, note: NoteInput) => boolean,
  current: ChatState["noteAudiences"],
  inputs: Set<string>
) =>
  Effect.gen(function* () {
    const sources = yield* AssemblySources
    const cast = yield* castOf(state, null, 0)
    const card = cast.characters[0]
    const all = card ? yield* sources.notes([card.entity], state.noteRevisions) : []
    const notes = activeNotes(switchesOf(events, all), all).filter((note) => received(state, note))
    const position: Position = {
      cast,
      names: namesFor(state, cast),
      card: macroCard(assembly, cast, notes, events, inputs),
      restrictedCard: notes.some(
        (note) => !receivesNote(state.noteAudiences, note, undefined) || !receivesNote(current, note, undefined)
      )
    }
    return position
  })

/**
 * The path's messages, verbatim unless they're templates, which expand with the chat as it
 * was at their position and, the first time, hand back their writes (§15 "Macros by source").
 */
const resolveStage: AssemblerStage = {
  id: "resolve",
  run: (assembly) =>
    Effect.gen(function* () {
      const cast = need(assembly, "cast")
      const env = need(assembly, "macros")
      const events = need(assembly, "events")
      // A note taken from this agent since doesn't come back through an older message's macros.
      const current = need(assembly, "state").noteAudiences
      const inputs = (assembly.noteInputs ??= new Set<string>())
      const received = (then: ChatState, note: NoteInput) =>
        isMoveCompanion(note.doc) ||
        (!assembly.omitNotes &&
          !assembly.request.summaryJob?.excludedNotes?.includes(note.entity) &&
          [then.noteAudiences, current].every((audiences) => receivesNote(audiences, note, assembly.request.noteAgent)))
      const positions = new Map<string, Position>([
        [
          positionKey(need(assembly, "state"), events),
          { cast, names: env.names, card: macroCard(assembly, cast, assembly.notes, events, inputs) }
        ]
      ])
      // Older messages that weren't read still count for the macros that number messages.
      const omitted: ChatMessage = { text: "", fromUser: false, system: true }
      const messages: Array<ChatMessage> = Array.from({ length: assembly.historyOmitted ?? 0 }, () => omitted)
      const resolved: Array<{ entry: HistoryEntry; piece: number }> = []
      // Writes of templates not expanded before, as events at their positions.
      const written: Array<PositionedEvent> = []
      const withWritten = () =>
        written.length === 0
          ? events
          : [...events, ...written].sort(
              (a, b) =>
                Number(branchOwned.has(a.event.data.key)) - Number(branchOwned.has(b.event.data.key)) ||
                (a.depth ?? -1) - (b.depth ?? -1)
            )
      for (const entry of need(assembly, "history")) {
        // A display path's positions include summarized history and deleted gaps. Keep
        // numbering aligned without changing the message arrays used by older snapshots.
        if (need(assembly, "target").displayPositions) while (messages.length < entry.depth) messages.push(omitted)
        if (!entry.inContext) {
          messages.push(omitted)
          continue
        }
        let at: MessagePosition | undefined
        if (entry.macroMode === "template") {
          const before = withWritten().filter((e) => e.depth === null || e.depth < entry.depth)
          const state = foldState(before.map((e) => e.event))
          const key = positionKey(state, before)
          const position = positions.get(key) ?? (yield* positionOf(assembly, state, before, received, current, inputs))
          positions.set(key, position)
          const speaker = speakerOf(entry, position.cast)
          const own = speaker && !position.cast.personas.includes(speaker) ? { char: modelName(speaker.doc) } : {}
          at = {
            names: { ...position.names, ...own },
            card: position.card,
            ...(position.restrictedCard === undefined ? {} : { restrictedCard: position.restrictedCard }),
            variables: state.vars,
            ...(entry.macroMode === "template" && !entry.written
              ? {
                  writes: (effects: ReadonlyArray<VariableEffect>, shared: ReadonlyArray<VariableEffect>) => {
                    if (effects.length === 0) return
                    if (shared.length) assembly.templateWrites.push({ version: entry.versionId, writes: shared })
                    for (const { name, value } of effects) {
                      written.push({
                        depth: entry.depth,
                        event: { scope: null, data: { key: "var.set", value: { name, value } } }
                      })
                    }
                  }
                }
              : {})
          }
        }
        const piece = env.message(
          entry.content || !entry.images?.length || entry.attachments?.length
            ? entry
            : { ...entry, content: "[Image]" },
          messages,
          at
        )
        resolved.push({ entry, piece })
        messages.push({
          text: env.text(piece),
          fromUser: sideOf(entry, cast) === "user",
          sentAt: entry.sentAt,
          versions: entry.versions,
          selectedVersion: entry.selectedOrdinal
        })
      }
      env.setMessages(messages)
      if (written.length > 0) env.rebase(foldState(withWritten().map((e) => e.event)).vars)
      assembly.resolved = resolved
      // A speaker who has left (an earlier persona, say) still names its messages (owner 2026-10-28).
      const inCast = new Set([...cast.characters, ...cast.personas].map((c) => c.entity))
      const gone = [
        ...new Set(
          resolved.flatMap(({ entry }) => (entry.speaker && !inCast.has(entry.speaker) ? [entry.speaker] : []))
        )
      ]
      const departed =
        gone.length > 0 ? yield* (yield* AssemblySources).cards(gone, need(assembly, "state").cardBindings) : []
      assembly.departed = new Map(departed.map((card) => [card.entity, card]))
      return assembly
    })
}

/**
 * Role projection (DESIGN §5.4): by writer (ST's: the user's side is `user`), strict
 * alternation by position (even depths, the greeting's, are `assistant`), or by
 * perspective (the speaker's own turns are `assistant`).
 */
const builtinProjections: ReadonlyArray<RoleProjection> = [
  {
    id: "by_writer",
    label: "By author",
    description: "Your messages are user, the characters' are assistant.",
    role: ({ side }) => side
  },
  {
    id: "alternate",
    label: "Alternating",
    description:
      "User and assistant alternate message by message, whoever wrote each, for a model that rejects two of the same role in a row. Nothing is merged.",
    role: ({ entry }) => (entry.depth % 2 === 0 ? "assistant" : "user")
  },
  {
    id: "perspective",
    label: "By perspective",
    description: "The replying character's messages are assistant; yours and the other characters' are user.",
    role: ({ speaker, cast }) => (speaker !== undefined && speaker === cast.speaker ? "assistant" : "user")
  }
]

export const registerBuiltinProjections = (registry: ProjectionRegistry): Effect.Effect<void, never, Scope.Scope> =>
  Effect.forEach(builtinProjections, (projection) => registry.register(projection), { discard: true })

const rolesStage = sync("roles", (assembly) => {
  const cast = need(assembly, "cast")
  const { projection: chosen } = need(assembly, "mode")
  // Resolved at use: a plugin's projection may be gone since the chat chose it.
  const found = assembly.request.projections.get(chosen)
  if (!found) {
    assembly.issues.push({
      kind: "role_projection_missing",
      message: `This chat's role projection "${chosen}" isn't installed (a plugin may be off); roles are by author instead.`
    })
  }
  const projection = found ?? assembly.request.projections.get("by_writer")
  const names = need(assembly, "macros").names
  assembly.projected = need(assembly, "resolved").map(({ entry, piece }): ProjectedEntry => {
    const speaker = speakerOf(entry, cast)
    const side = sideOf(entry, cast)
    const persona = speaker ? playedIn(entry, cast, speaker) : side === "user"
    // A speaker who has left still names its own messages; otherwise the side's first card does.
    const named =
      (entry.speaker && !recorded(entry, cast) ? assembly.departed?.get(entry.speaker) : undefined) ?? speaker
    const role = projection?.role({ entry, cast, speaker, side }) ?? side
    return {
      entry,
      role,
      name: (named ? modelName(named.doc) : undefined) ?? (persona ? names.user : names.char),
      persona,
      piece
    }
  })
})

/** ST's baseChatReplace collapses expanded card fields, before removing carriage returns. */
const cardNewlines = (assembly: Assembly, piece: number): Text => {
  const original = need(assembly, "macros").text(piece)
  const text = (need(assembly, "preset").doc.collapse_newlines ? original.replace(/\n+/g, "\n") : original).replace(
    /\r/g,
    ""
  )
  assembly.pieces[piece] = { ...assembly.pieces[piece]!, text }
  return { text, piece }
}

/** A card field as ST's baseChatReplace gives it: trimmed, expanded without card fields, no carriage returns. */
const ownCardText = (
  assembly: Assembly,
  card: CardInput,
  field: keyof CardInput["doc"],
  names?: Partial<Names>
): Text => {
  const env = need(assembly, "macros")
  const raw = String(card.doc[field] ?? "").trim()
  const piece = env.piece(`card:${card.entity}:${String(field)}`, cardSource(assembly, card, String(field)), raw, {
    withoutCard: true,
    ...(names ? { names } : {})
  })
  return cardNewlines(assembly, piece)
}

/**
 * A card field this turn: the note that replaces it in this chat, in its place (DESIGN §4.2),
 * expanded and cleaned as the field would be; else the field itself.
 */
const cardText = (assembly: Assembly, card: CardInput, field: keyof CardInput["doc"], names?: Partial<Names>): Text =>
  withReplacement(
    assembly,
    cardFieldKey(card.entity, String(field)),
    () => ownCardText(assembly, card, field, names),
    { withoutCard: true, ...(names ? { names } : {}) },
    (piece) => cardNewlines(assembly, piece)
  ) ?? ownCardText(assembly, card, field, names)

type PieceOptions = NonNullable<Parameters<MacroEnvironment["piece"]>[3]>

/**
 * A target's text this turn (DESIGN §4.2; spec/NOTE-OVERRIDES.md §3): the replacing note's in its
 * place, `{{original}}` the target's own text; nothing when the note goes at its own position;
 * else the target's own (`own`). A target whose note has a condition comes and goes with the
 * turn, due or not, so it's volatile either way.
 */
const withReplacement = <T extends Text | null>(
  assembly: Assembly,
  key: string,
  own: () => T,
  options: PieceOptions = {},
  finish: (piece: number) => Text = (piece) => ({ text: need(assembly, "macros").text(piece), piece })
): Text | T => {
  const found = replacementFor(assembly, key)
  if (!found) return own()
  const env = need(assembly, "macros")
  const { note, record } = found
  const changing = conditioned(note)
  if (changing) env.potentialVariableWrite()
  if (record.status === "not_due" || record.status === "disabled") {
    const text = own()
    if (text && changing) env.markVolatile(text.piece)
    return text
  }
  if (record.status === "own_position") {
    const piece = env.verbatim(`replaced:${key}`, noteSource(assembly, note), "")
    record.piece = piece
    return { text: "", piece }
  }
  const raw = note.doc.content.trim()
  const originalText = /\{\{\s*original\s*\}\}/i.test(raw) ? own() : undefined
  const original = originalText === undefined ? undefined : (originalText?.text ?? "")
  const owner = noteCard(note.doc)
  const ownerCard =
    owner === null
      ? undefined
      : [...need(assembly, "cast").characters, ...need(assembly, "cast").personas].find((c) => c.entity === owner)
  const piece = env.piece(`note:${note.entity}:${key}`, noteSource(assembly, note), raw, {
    ...options,
    ...(ownerCard && !key.startsWith("card:") ? { names: { ...options.names, char: modelName(ownerCard.doc) } } : {}),
    ...(original === undefined ? {} : { original })
  })
  if (changing || (originalText && env.isVolatile(originalText.piece))) env.markVolatile(piece)
  record.piece = piece
  return finish(piece)
}

const presetText = (
  assembly: Assembly,
  id: string,
  text: string,
  names: Partial<Names> = {},
  condition?: Exclude<PromptCondition, "always">
): Text => {
  const env = need(assembly, "macros")
  const piece = env.piece(`preset:${id}`, presetSource(assembly, id, condition), text, { names })
  const expanded = env.text(piece)
  return { text: expanded, piece, volatile: env.isVolatile(piece) }
}

/** Whether a prompt's condition holds for this generation (DESIGN §2.2). */
const conditionHolds = (assembly: Assembly, condition: PromptCondition) => {
  // A summary isn't written as anyone, and has no direction: only prompts sent always.
  if (assembly.request.summarizing) return condition === "always"
  const { speaker, personas } = need(assembly, "cast")
  const roles = need(assembly, "state").roles
  const isCharacter = speaker !== null && !personas.includes(speaker)
  const isNarrator = isCharacter && roles[speaker.entity] === "narrator"
  switch (condition) {
    case "always":
      return true
    case "as_user":
      return speaker !== null && personas.includes(speaker)
    case "as_character":
      return isCharacter
    case "as_narrator":
      return isNarrator
    case "as_non_narrator":
      return isCharacter && !isNarrator
    case "with_direction":
      return Boolean(need(assembly, "target").direction?.trim())
  }
}

/**
 * The prompt collection, as ST's PromptManager builds it: the order's enabled prompts whose
 * condition holds and whose ST triggers allow this generation type, prepared (macros
 * expanded); a disabled `main` stays as an empty prompt. A conditioned prompt after the
 * history changes from turn to turn, so it's never inside the cached part.
 * Legacy `PromptPhase` fields on stored preset prompts are ignored (spec/WORKFLOWS.md §6.1).
 */
const collectionOf = (assembly: Assembly): Array<StPrompt> => {
  const doc = withMain(need(assembly, "preset").doc)
  const type = need(assembly, "cast").type
  const prompts = new Map(
    [...doc.prompts, ...(doc.prompts.some((p) => p.identifier === "newestMessage") ? [] : [newestMessage])].map((p) => [
      p.identifier,
      p
    ])
  )
  const collection: Array<StPrompt> = []
  let afterHistory = false
  const skipped: Array<Source> = []
  const instructionsPlace = agentInstructionsAt(assembly)
  const handoffsPlace = stageHandoffsAt(assembly)
  const persistentStage =
    Boolean(assembly.request.agent) &&
    !assembly.request.agent?.workshop &&
    !assembly.request.summarizing &&
    resolvedThinking(assembly).continuity === "persistent"
  for (const entry of presetOrder(doc.prompts, doc.order)) {
    const prompt = prompts.get(entry.identifier)
    // The end-of-request texts are sent by their own stage, never from the order (DESIGN §2.2).
    if (
      !prompt ||
      endOfRequestText(prompt.identifier) ||
      (assembly.request.agent?.workshop && prompt.identifier === WORKSHOP_TURN)
    )
      continue
    // Pure placement markers appear in the order only when enabled before later non-tail prompts.
    if (prompt.identifier === agentInstructionsPrompt.identifier) {
      if (!entry.enabled || instructionsPlace !== "order" || (persistentStage && afterHistory)) continue
      const text = agentInstructionsText(assembly)
      if (!text) continue
      collection.push({
        identifier: prompt.identifier,
        role: prompt.role,
        ...(afterHistory ? { kind: "volatile" as const } : {}),
        content: text.text,
        piece: text.piece,
        system_prompt: prompt.system_prompt,
        injection_position: prompt.injection_position,
        injection_depth: prompt.injection_depth,
        injection_order: prompt.injection_order,
        forbid_overrides: true
      })
      continue
    }
    if (prompt.identifier === stageHandoffsPrompt.identifier) {
      if (handoffsPlace !== "order") continue
      const text = stageHandoffsText(assembly)
      if (!text) continue
      collection.push({
        identifier: prompt.identifier,
        role: prompt.role,
        kind: "volatile",
        content: text.text,
        piece: text.piece,
        system_prompt: prompt.system_prompt,
        injection_position: prompt.injection_position,
        injection_depth: prompt.injection_depth,
        injection_order: prompt.injection_order,
        forbid_overrides: true
      })
      continue
    }
    const condition = conditionOf(prompt)
    const allowed = entry.enabled && triggersFor(prompt, type) && conditionHolds(assembly, condition)
    if (entry.identifier === "chatHistory") afterHistory = true
    if (entry.enabled && !allowed) {
      if (!triggersFor(prompt, type))
        skipped.push({
          kind: "preset",
          ref: need(assembly, "preset").ref,
          revision: need(assembly, "preset").revision,
          identifier: prompt.identifier,
          triggers: [...prompt.injection_trigger]
        })
      else if (condition !== "always") skipped.push(presetSource(assembly, prompt.identifier, condition))
    }
    if (!allowed && entry.identifier !== "main") continue
    const own = () =>
      allowed && prompt.content
        ? presetText(assembly, prompt.identifier, prompt.content, {}, condition === "always" ? undefined : condition)
        : null
    // A note may replace it in this chat (DESIGN §4.2).
    const text = allowed ? withReplacement(assembly, `preset:${prompt.identifier}`, own) : null
    const summary = text !== null && hasSummary(assembly, text.piece)
    collection.push({
      identifier: prompt.identifier,
      role: text && summary ? "system" : prompt.role,
      ...(summary
        ? { kind: "summary" as const }
        : afterHistory && condition !== "always"
          ? { kind: "volatile" as const }
          : {}),
      content: text?.text ?? "",
      piece: text?.piece ?? null,
      system_prompt: prompt.system_prompt,
      injection_position: prompt.injection_position,
      injection_depth: prompt.injection_depth,
      injection_order: prompt.injection_order,
      forbid_overrides: prompt.forbid_overrides
    })
  }
  // In persistent workflow stages, full stage instructions live ONCE in the
  // static system prefix (before `chatHistory`), never repeating or mutating in the volatile tail.
  if (persistentStage && !collection.some((p) => p.identifier === agentInstructionsPrompt.identifier)) {
    const text = agentInstructionsText(assembly)
    if (text?.text.trim()) {
      const historyIdx = collection.findIndex((p) => p.identifier === "chatHistory")
      const entry: StPrompt = {
        generated: true,
        identifier: "agent:instructions",
        role: "system",
        kind: "prefix",
        content: text.text,
        piece: text.piece,
        system_prompt: true,
        injection_position: "relative",
        injection_depth: 0,
        injection_order: 100,
        forbid_overrides: true
      }
      if (historyIdx >= 0) collection.splice(historyIdx, 0, entry)
      else collection.push(entry)
    }
  }
  assembly.skippedPrompts = [...(assembly.skippedPrompts ?? []), ...skipped]
  return collection
}

const effectiveStageHandoffs = (agent: Assembly["request"]["agent"]): string =>
  [agent?.stageHandoffs?.trim(), agent?.turnPrep?.trim()].filter(Boolean).join("\n\n")

/**
 * Pure placement marker for workflow/stage instructions (spec/WORKFLOWS.md §6.2):
 * absent, disabled, or last among enabled prompts -> `"end"` (volatile tail);
 * enabled before any later enabled prompt -> `"order"` (inline at that exact position).
 * For persistent + append-only workflow stages, always places instructions in the static prefix.
 */
const agentInstructionsAt = (assembly: Assembly): "order" | "end" | null => {
  const agent = assembly.request.agent
  if (!agent || agent.workshop || assembly.request.summarizing) return null
  if (!agent.instructions.trim() && !agent.splitContract?.trim()) return null
  const thinking = resolvedThinking(assembly)
  if (thinking.continuity === "persistent") return "order"
  const doc = need(assembly, "preset").doc
  const ordered = presetOrder(doc.prompts, doc.order)
  const at = ordered.findIndex((e) => e.identifier === agentInstructionsPrompt.identifier)
  if (at < 0 || !ordered[at]!.enabled) return "end"
  return ordered.slice(at + 1).some((e) => e.enabled) ? "order" : "end"
}

/**
 * Pure placement marker for turn-scoped stage handoffs (spec/WORKFLOWS.md §6.2):
 * defaults to `"end"` (volatile tail right before stage instructions) unless explicitly enabled
 * earlier in the prompt order.
 */
const stageHandoffsAt = (assembly: Assembly): "order" | "end" | null => {
  const agent = assembly.request.agent
  if (!agent || agent.workshop || assembly.request.summarizing) return null
  if (!effectiveStageHandoffs(agent)) return null
  const doc = need(assembly, "preset").doc
  const ordered = presetOrder(doc.prompts, doc.order)
  const at = ordered.findIndex((e) => e.identifier === stageHandoffsPrompt.identifier)
  if (at < 0 || !ordered[at]!.enabled) return "end"
  const hasLaterNonTail = ordered
    .slice(at + 1)
    .some((e) => e.enabled && e.identifier !== agentInstructionsPrompt.identifier)
  return hasLaterNonTail ? "order" : "end"
}

/** How `finish_stage` names a result that a script got. */
const SCRIPT_CALL_IDS = "In include_call_ids, use the callId of a result you got in run_js."

/**
 * Stage instructions come directly from the workflow stage, or are the app's reply contract after
 * its tool guidance, which the preset can word (`toolGuidance`). They're never overridden by the preset's
 * `agentInstructions` body text or legacy `utility_prompts.prep_prompt`/`post_sync_prompt`/`sidecar_prompt`),
 * with macros expanded against the active turn's macro environment.
 */
const agentInstructionsText = (assembly: Assembly): Text | null => {
  const agent = assembly.request.agent
  if (!agent) return null
  // The default guidance is the preset's to word; a workflow's own text comes without any.
  const own = agent.guidance === undefined ? null : ownToolGuidance(need(assembly, "preset").doc.utility_prompts)
  const base = [own ?? agent.guidance ?? "", agent.instructions.trim()].filter(Boolean).join(own ? "\n\n" : " ")
  const contract = agent.splitContract?.trim() ?? ""
  let raw = base
  if (contract) {
    if (!raw) {
      raw = contract
    } else if (
      !raw.includes("finish_stage") &&
      !raw.includes(FINISH_PREP) &&
      !raw.includes(FINISH_POST) &&
      !raw.includes(FINISH_SIDECAR)
    ) {
      raw = `${raw}\n\n${contract}`
    }
  }
  if (!raw) return null
  // Said here, also after a workflow's own text: calls inside a script have no id the model saw.
  if (agent.javaScript && contract.includes("include_call_ids")) raw = `${raw}\n\n${SCRIPT_CALL_IDS}`
  const env = need(assembly, "macros")
  const piece = env.piece(
    "agent:instructions",
    { kind: "assembler", what: agent.stageName ? `Stage instructions (${agent.stageName})` : "Stage instructions" },
    raw
  )
  const text = env.text(piece).trim()
  return text ? { text, piece } : null
}

const stageHandoffsText = (assembly: Assembly): Text | null => {
  const handoffs = effectiveStageHandoffs(assembly.request.agent)
  if (!handoffs) return null
  return {
    text: handoffs,
    piece: need(assembly, "macros").verbatim(
      "story:stage-handoffs",
      { kind: "assembler", what: "Stage handoffs" },
      handoffs
    )
  }
}

/** Puts a prompt where its marker is, or at the end when the order has none (preparePromptsForChatCompletion). */
const place = (collection: Array<StPrompt>, identifier: string, role: Role, text: Text | null) => {
  const at = collection.findIndex((p) => p.identifier === identifier)
  const prompt = merged(at === -1 ? undefined : collection[at], identifier, role, text)
  if (at === -1) collection.push(prompt)
  else collection[at] = prompt
}

/**
 * A card's prompt override (the speaker's, DESIGN §5.0) replaces a preset prompt unless the
 * preset forbids it or turned it off. ST expands the override with the card's other fields, before the preset's prompts,
 * and fills `{{original}}` (the prompt it replaces) once the prompt is known: the first
 * `{{original}}` becomes it and any other nothing, as ST's macro does.
 */
const override = (
  assembly: Assembly,
  collection: Array<StPrompt>,
  disabled: (identifier: string) => boolean,
  identifier: "main" | "jailbreak",
  text: Text,
  card: CardInput
) => {
  // An empty card prompt does nothing, and isn't worth showing in the editors.
  if (!text.text) return
  // A note that replaces the prompt in this chat wins over the card's (DESIGN §4.2).
  const noted = replacementFor(assembly, `preset:${identifier}`)?.record.status
  if (noted === "replaced" || noted === "own_position") return
  const at = collection.findIndex((p) => p.identifier === identifier)
  const status =
    at === -1
      ? "missing"
      : collection[at]!.forbid_overrides
        ? "forbidden"
        : disabled(identifier)
          ? "disabled"
          : "replaced"
  assembly.cardOverrides?.push({ identifier, entity: card.entity, revision: card.revision, status })
  if (status !== "replaced") return
  const original = collection[at]!
  let first = true
  const content = text.text.replace(/\{\{original\}\}/gi, () => {
    if (!first) return ""
    first = false
    return original.content
  })
  const record = assembly.pieces[text.piece]!
  assembly.pieces[text.piece] = {
    ...record,
    text: content,
    parts: first || original.piece === null ? [] : [original.piece]
  }
  collection[at] = {
    ...original,
    content,
    piece: text.piece,
    kind: hasSummary(assembly, text.piece) ? "summary" : "prefix"
  }
}

/**
 * The preset's assistant prefill (impersonation prefill when the user's character speaks):
 * sent where the model can be prefilled, and otherwise dropped and reported (DESIGN §1.2).
 */
const prefill = (assembly: Assembly) => {
  if (assembly.request.summarizing) return
  const continues = need(assembly, "target").continues
  if (continues) return continuePrefill(assembly, continues)
  const doc = need(assembly, "preset").doc
  const type = need(assembly, "cast").type
  const raw = type === "impersonate" ? doc.prefill.impersonation : doc.prefill.assistant
  const id = type === "impersonate" ? "prefill.impersonation" : "prefill.assistant"
  const expanded = raw ? presetText(assembly, id, raw).text : ""
  const text = expanded.trimEnd()
  if (!text) return
  const agent = assembly.request.agent
  const plainReplyStage =
    agent !== undefined &&
    (agent.allowPrefill === true || (agent.splitPhase === "write" && agent.instructions.trim() === ""))
  const nonReplyStage =
    agent !== undefined &&
    (agent.stageKind === "stage" ||
      agent.splitPhase === "prep" ||
      agent.splitPhase === "post" ||
      agent.splitPhase === "sidecar")
  const toolRun = agent ? !plainReplyStage : assembly.request.toolRun === true
  if (toolRun && type !== "impersonate") {
    if (!nonReplyStage) {
      assembly.issues.push({
        kind: "prefill_dropped",
        message: "The preset's prefill wasn't sent: the reply mode uses tools."
      })
    }
    return
  }
  if (assembly.model && assembly.model.prefill !== "none" && !assembly.model.continueUnavailable) {
    assembly.prefill = text
    if (doc.prefill.include_in_reply) assembly.replyPrefix = expanded
  } else {
    assembly.issues.push({
      kind: "prefill_dropped",
      message: assembly.model
        ? assembly.model.continueUnavailable && assembly.model.prefill === "none"
          ? `The preset's prefill wasn't sent: ${assembly.model.continueUnavailable}`
          : `The preset's prefill wasn't sent: ${assembly.model.key} isn't known to take one. Set its prefill capability if it does.`
        : "The preset's prefill wasn't sent: no model is chosen."
    })
  }
}

/**
 * Continue sends the text it continues as the start of the reply, in place of the preset's
 * prefill (ST's "continue prefill"), so the model writes on from its end. Trailing whitespace
 * goes, which Anthropic refuses at the end of a prefill. A model that can't take one (its
 * capability `none`, or an endpoint without the prefill, `continueUnavailable`) gets the text
 * as its own last message instead, and the end-of-request instruction asks it to write only
 * what follows (owner, 2026-10-31; ST's continue nudge).
 */
const continuePrefill = (assembly: Assembly, continues: NonNullable<Target["continues"]>) => {
  const model = assembly.model
  if (!model) {
    throw new AssemblyFailed({ reason: "no_model", message: "Continue needs a model: none is chosen." })
  }
  const text = continues.text
  if (continuesWithoutPrefill(assembly)) {
    const piece = need(assembly, "macros").verbatim(
      `continue:${continues.version}`,
      { kind: "message", slot: need(assembly, "target").slotId, version: continues.version },
      text
    )
    const join = /\s$/.test(text) ? "" : need(assembly, "preset").doc.prefill.continue_postfix
    assembly.continuation = { text, piece, join }
    // A model that takes a prefill, but not here: say why it didn't get one.
    if (model.prefill !== "none" && model.continueUnavailable)
      assembly.issues.push({
        kind: "prefill_dropped",
        message: `Continue sent the reply as ${model.key}'s own last message with the continue instruction after it, not as a prefill: ${model.continueUnavailable}`
      })
    return
  }
  assembly.prefill = model.prefill === "tool_schema" ? text : text.trimEnd()
}

/** Continue on a model it can't prefill: the text it continues goes as the model's last message. */
const continuesWithoutPrefill = (assembly: Assembly): boolean =>
  need(assembly, "target").continues !== undefined &&
  assembly.model !== undefined &&
  assembly.model !== null &&
  (assembly.model.prefill === "none" || assembly.model.continueUnavailable !== undefined)

/** A run made for another character's own view: what it summarized may hold what only they know. */
const summarizedForAnother = (assembly: Assembly, entry: HistoryEntry): boolean =>
  (speakerIsolatesThinking(assembly) || (assembly.knowledge !== undefined && assembly.knowledge.view !== "shared")) &&
  isOtherSpeakerEntry(assembly, entry)

/** A message of the path as ST sends it, with the preset's names behavior (setOpenAIMessages). */
const chatLine = (
  assembly: Assembly,
  projected: ProjectedEntry,
  groupNames: boolean,
  scripted: { readonly text: string; readonly volatile: boolean },
  assistantRankFromEnd?: number,
  isLastUserLine = false
): ChatLine => {
  const behavior = need(assembly, "preset").doc.names_behavior
  const prose = scripted.text.replace(/\r/gm, "")
  let text = withLibraryText(projected, prose) || (projected.entry.images?.length ? "[Image]" : "")
  if (projected.libraryText) {
    const piece = assembly.pieces[projected.piece]!
    assembly.pieces[projected.piece] = { ...piece, text: withLibraryText(projected, piece.text ?? "") }
  }
  const pieces = [projected.piece]
  const baseReminders = projected.entry.reminders ?? []
  const extraPending =
    isLastUserLine && assembly.pendingPersistReminders?.length
      ? assembly.pendingPersistReminders.filter(
          (p) =>
            !REPLY_BOUND_REMINDERS.has(p.kind) &&
            (!p.dedupeKey || !baseReminders.some((r) => r.kind === p.kind && r.dedupeKey === p.dedupeKey))
        )
      : []
  const allReminders = extraPending.length ? [...baseReminders, ...extraPending] : baseReminders
  const ephemeralTailItems = allReminders.filter((r) => r.kind === "ephemeral_tail")
  const reminders = allReminders.filter((r) => r.kind !== "ephemeral_tail")
  let preAssistantReminder: ChatLine["preAssistantReminder"]
  let ephemeralTailReminder: ChatLine["ephemeralTailReminder"]
  if (reminders.length) {
    const rendered = formatReminders(reminders)
    const reminderPiece = need(assembly, "macros").verbatim(
      `reminders:${projected.entry.versionId}`,
      { kind: "assembler", what: "Turn reminders" },
      rendered
    )
    assembly.pieces[reminderPiece]!.reminderNotes = baseReminders.flatMap((r) =>
      r.kind === "ephemeral_tail" ? [] : (r.noteInputs ?? [])
    )
    if (projected.role === "user") {
      text = text ? `${text}\n\n${rendered}` : rendered
      pieces.push(reminderPiece)
    } else {
      preAssistantReminder = { content: rendered, piece: reminderPiece }
    }
  }
  if (projected.role === "assistant" && ephemeralTailItems.length > 0) {
    const tailContent = ephemeralTailItems
      .map((r) => r.content)
      .filter(Boolean)
      .join("\n\n")
    if (tailContent) {
      const tailPiece = need(assembly, "macros").verbatim(
        `ephemeral-tail:${projected.entry.versionId}`,
        { kind: "assembler", what: "Cleared turn tail" },
        tailContent
      )
      assembly.pieces[tailPiece]!.reminderNotes = baseReminders.flatMap((r) =>
        r.kind === "ephemeral_tail" ? (r.noteInputs ?? []) : []
      )
      ephemeralTailReminder = { content: tailContent, piece: tailPiece }
    }
  }
  const images = projected.entry.images?.length ? { images: projected.entry.images } : {}
  // A merged chat's section and join (assembler/merges.ts): system text, as summaries are sent.
  if (projected.system)
    return { role: "system", content: text, pieces, kind: scripted.volatile ? "volatile" : "history" }
  const workshop =
    assembly.request.agent?.workshop &&
    (!assembly.request.summarizing || assembly.request.summaryJob?.withPreset !== false)
  const model = assembly.model
  const thinking = resolvedThinking(assembly)
  const liveCompactionSummary =
    Boolean(assembly.request.summarizing) &&
    Boolean(assembly.request.summaryJob?.providerCompaction) &&
    Boolean(assembly.request.summaryJob?.sameReplyModel) &&
    assembly.request.summaryJob?.withPreset !== false
  const persistentTrace =
    Boolean(workshop) ||
    (thinking.continuity === "persistent" &&
      (!assembly.request.summarizing || liveCompactionSummary || !!assembly.agentScope))
  const isNonReplyStage = assembly.request.agent?.stageKind === "stage"
  const stripByPolicy =
    thinking.mode === "off" ||
    (thinking.mode === "last_n" && assistantRankFromEnd !== undefined && assistantRankFromEnd >= thinking.lastN)
  const editedForStage = !isNonReplyStage && Boolean(projected.entry.workshopEdited)
  const otherSpeaker =
    !isNonReplyStage && speakerIsolatesThinking(assembly) && isOtherSpeakerEntry(assembly, projected.entry)
  // What another character's run summarized stays theirs: only its message is sent.
  const theirSummary = projected.entry.compactedTrace === true && summarizedForAnother(assembly, projected.entry)
  // The run whose native summary this request starts from: the summary was made after its briefs
  // and, for a stage that follows the reply, after the reply.
  const startsFromSummary =
    persistentTrace &&
    !workshop &&
    projected.entry.nativeRunCompaction !== undefined &&
    assembly.providerCompaction?.id === projected.entry.nativeRunCompaction.summaryId
  const position = assembly.request.agent?.stagePosition
  const replySummarized = startsFromSummary && (position === "downstream" || position === "background_post")
  if (startsFromSummary && projected.role === "assistant") preAssistantReminder = undefined
  const trace =
    persistentTrace &&
    !theirSummary &&
    projected.role === "assistant" &&
    model &&
    projected.entry.workshopHistory?.length
      ? (forTarget(
          projected.entry.workshopHistory,
          { api: model.api, key: model.key, kind: model.kind },
          editedForStage ||
            Boolean(projected.entry.thinkingHidden?.includes("reasoning")) ||
            stripByPolicy ||
            otherSpeaker
        ) as Array<WorkshopMessage>)
      : undefined
  // Only replace the final assistant message on edit for Reply/Workshop traces — never clobber a
  // persistent non-reply stage's (e.g. Research's) own trace when the Writer's prose is amended.
  if (trace && editedForStage) {
    const final = trace.findLastIndex((m) => m.role === "assistant" && !m.content.some((p) => p.type === "toolCall"))
    const own = trace[final]
    if (own?.role === "assistant") trace[final] = { ...own, content: [{ type: "text", text }] }
    else {
      const last = trace.findLast((m) => m.role === "assistant")
      if (last) trace.push({ ...last, content: [{ type: "text", text }], stopReason: "stop" })
    }
  }
  const named = (prefix: boolean): ChatLine => ({
    role: projected.role,
    content: prefix ? (assembly.nameLabel ?? speakerLabel)(projected.name, text) : text,
    ...images,
    pieces,
    // A depth-bounded regex script changes it as the chat grows: it isn't part of the stable prefix.
    kind: !workshop && scripted.volatile ? "volatile" : "history",
    ...(trace?.length ? { workshopHistory: trace } : {}),
    ...(isNonReplyStage && !replySummarized && trace?.length && text.trim().length > 0
      ? { stageStoryReply: true as const }
      : {}),
    ...(preAssistantReminder ? { preAssistantReminder } : {}),
    ...(ephemeralTailReminder ? { ephemeralTailReminder } : {})
  })
  switch (behavior) {
    case "content":
      return named(true)
    case "completion":
      return { ...named(false), name: sanitizeName(projected.name) }
    case "default":
      return named(groupNames && !projected.persona)
    case "none":
      return named(false)
  }
}

/** Patterns longer than this are left out. */
const MAX_PATTERN = 20_000
/** Scripts after this many are left out. */
const MAX_SCRIPTS = 1_000

const SCOPE_NAMES = { global: "global", preset: "preset's", character: "character's" } as const

/**
 * The scripts of every registered list, in order (ARCHITECTURE §15): the prompt-only ones for
 * a context, or for a rewrite the ones with neither flag; the pattern compiled under the shared
 * VM deadline, with its macros expanded when the script asks for that, and the replacement and
 * trim strings expanded. Each list decides whether its scripts may run (approval). A script that
 * can't run safely is left out and reported.
 */
const compileScripts = (
  assembly: Assembly,
  lists: ReadonlyArray<{ readonly source: ScriptSource; readonly scripts: ReadonlyArray<RegexScript> }>
): ScriptRunner => {
  const limits = { ms: REGEX_MS, output: REGEX_OUTPUT }
  const deadline = makeRegexDeadline(limits.ms)
  const wanted = (script: RegexScript) =>
    assembly.request.rewrite ? !script.prompt_only && !script.markdown_only : script.prompt_only
  const usable = lists.flatMap(({ source, scripts }) =>
    scripts
      .filter((script) => !script.disabled && wanted(script) && script.find_regex)
      .map((script) => ({ source, script }))
  )
  if (usable.length > MAX_SCRIPTS) {
    assembly.issues.push({
      kind: "regex_skipped",
      message: `Only the first ${MAX_SCRIPTS} of the ${usable.length} ${assembly.request.rewrite ? "" : "prompt "}regex scripts run.`
    })
  }
  const list: Array<PromptScript> = []
  for (const { source, script } of usable.slice(0, MAX_SCRIPTS)) {
    if (deadline.expired) break
    const what = source.scope === "preset" ? "The" : `The ${SCOPE_NAMES[source.scope]}`
    const skip = (why: string) => {
      assembly.issues.push({
        kind: "regex_skipped",
        message: `${what} regex script "${script.name}" was left out: ${why}.`
      })
    }
    // The preset's pieces keep their ids; other lists' are namespaced by scope.
    const key = source.scope === "preset" ? `regex:${script.id}` : `regex:${source.scope}:${script.id}`
    if (script.substitute_regex === "escaped") {
      skip("macros escaped into its pattern aren't supported")
      continue
    }
    const find =
      script.substitute_regex === "raw"
        ? presetText(assembly, `${key}:find`, script.find_regex).text
        : script.find_regex
    if (find.length > MAX_PATTERN) {
      skip("its pattern is too long")
      continue
    }
    let regex: RegExp | null = null
    const compiled = deadline.run(() => {
      regex = compile(find)
    })
    if (!compiled) {
      assembly.issues.push({
        kind: "regex_skipped",
        message: `The regex scripts ran out of time (${REGEX_MS} ms for one context): the rest of the messages are sent without them.`
      })
      break
    }
    if (regex === null) {
      skip("its pattern isn't a valid regular expression")
      continue
    }
    if ((regex as RegExp).source.length > MAX_PATTERN) {
      skip("its pattern is too long")
      continue
    }
    const replacement = script.replace_string ? presetText(assembly, `${key}:replace`, script.replace_string).text : ""
    const trim = script.trim_strings.map((t, i) => presetText(assembly, `${key}:trim:${i}`, t).text)
    list.push({ ref: { scope: source.scope, id: script.id, name: script.name }, script, regex, replacement, trim })
  }
  return makeScriptRunner(list, limits, deadline)
}

/** The example dialogue of one card, block by block (setOpenAIMessageExamples). */
const exampleLines = (assembly: Assembly, card: CardInput, char: string, prefixNames: boolean) => {
  const names = need(assembly, "macros").names
  const examples = cardText(assembly, card, "mes_example", prefixNames ? { char } : undefined)
  return exampleBlocks(examples.text).map((block) =>
    parseExampleBlock(block, names.user, char, prefixNames).map((line): ChatLine => ({
      role: "system",
      content: line.content,
      name: line.name,
      pieces: [examples.piece],
      kind: "prefix"
    }))
  )
}

/** A summary note of the chat's: kind `imported_summary`, as ST's Summarize extension kept it (DESIGN §8.1). */
const isSummaryNote = (note: NoteInput) => note.doc.kind === "imported_summary" && noteCard(note.doc) === null

/** The chat's summary notes that are switched on, in note order. */
const summaryNotes = (assembly: Assembly, notes = assembly.notes) => (notes ?? []).filter(isSummaryNote)

const noteSource = (assembly: Assembly, note: NoteInput): Source => ({
  kind: "note",
  ...(note.doc.condition?.when === "own_turn" ||
  (note.doc.placement.mode === "section" && note.doc.placement.section === "own_turn")
    ? { ownTurn: true }
    : {}),
  entity: note.entity,
  revision: note.revision,
  activation: assembly.noteDecisions?.get(note.entity)
})

/**
 * The summary as the extension sends it (formatMemoryValue): its template with `{{summary}}`
 * replaced, or `Summary: ` before it without one, expanded.
 */
const summaryText = (assembly: Assembly, note: NoteInput): Text | null => {
  const content = note.doc.content.trim()
  if (!content) return null
  const { template } = note.doc
  const formatted = template ? template.replace(/\{\{summary\}\}/gi, () => content) : `Summary: ${content}`
  const expanded = noteText(assembly, note, null, formatted)
  return expanded ? { ...expanded, text: expanded.text.trim() } : null
}

/** A note's text, expanded: a card's with `{{char}}` bound to the card, the chat's with the chat's bindings. */
const noteText = (
  assembly: Assembly,
  note: NoteInput,
  owner: CardInput | null,
  content = note.doc.content.trim()
): Text | null => {
  const env = need(assembly, "macros")
  const replacing = [...(assembly.replacements?.values() ?? [])].find(
    (r) => r.note === note && r.record.status === "own_position"
  )
  let original: Text | null | undefined
  if (replacing && /\{\{\s*original\s*\}\}/i.test(content)) {
    const target = replacing.record.target
    if (target.kind === "preset_prompt") {
      const prompt = need(assembly, "preset").doc.prompts.find((p) => p.identifier === target.identifier)
      original = prompt ? presetText(assembly, target.identifier, prompt.content) : null
    } else {
      const cast = need(assembly, "cast")
      const card = [...cast.characters, ...cast.personas].find((c) => c.entity === target.card)
      original = card
        ? ownCardText(
            assembly,
            card,
            target.field,
            cast.personas.includes(card) ? { user: modelName(card.doc) } : { char: modelName(card.doc) }
          )
        : null
    }
  }
  const piece = env.piece(`note:${note.entity}`, noteSource(assembly, note), content, {
    ...(owner ? { withoutCard: true, names: { char: modelName(owner.doc) } } : {}),
    ...(original === undefined ? {} : { original: original?.text ?? "" })
  })
  if (original && env.isVolatile(original.piece)) env.markVolatile(piece)
  const text = env.text(piece)
  return { text, piece }
}

/**
 * Where a note goes: in-chat at a depth with a role (a tail note at depth 0, DESIGN §4.1's
 * "tail/D0"), or beside the main prompt, before or after it. The other sections aren't
 * placed yet.
 */
type NotePlace =
  | { readonly at: "chat"; readonly depth: number; readonly role: Role }
  | {
      readonly at: "start" | "end" | "context_start" | "tail_start" | "tail_end" | "own_turn"
      readonly volatile: boolean
      readonly role: Role
    }

const placeOf = (note: NoteInput): NotePlace | null => {
  const { placement } = note.doc
  switch (placement.mode) {
    case "depth":
      return { at: "chat", depth: placement.depth, role: placement.role }
    case "tail":
      return { at: "chat", depth: 0, role: placement.role }
    case "section":
      if (["context_start", "tail_start", "tail_end", "own_turn"].includes(placement.section))
        return {
          at: placement.section as "context_start" | "tail_start" | "tail_end" | "own_turn",
          role: placement.role ?? "system",
          volatile: conditioned(note)
        }
      if (placement.section !== "before_main_prompt" && placement.section !== "after_main_prompt") return null
      // A card's note "with the definitions" goes inside its card's part (`withDefinitions`).
      if (withDefinitions(note)) return null
      return {
        at: placement.section === "before_main_prompt" ? "start" : "end",
        // A note that comes and goes with its condition changes the prefix it's in.
        volatile: conditioned(note),
        role: placement.role ?? "system"
      }
    case "none":
      return null
  }
}

/** A note ready to be placed; `text` expands it when the composition reaches it. */
interface PendingNote {
  readonly place: NotePlace
  readonly id: string
  /** Where the note sorts among ST's extension prompts: the summary, the chat's notes, cards', personas'. */
  readonly rank: number
  readonly baseline: number
  readonly text: () => Text | null
}

/**
 * Whether a card's note goes inside its card's part, at the top (DESIGN §4.1, owner 2026-10-28):
 * placed "with the definitions" (`after_main_prompt`, which a chat's note keeps beside the main
 * prompt) or, as older notes are, `section: card`.
 */
const withDefinitions = (note: NoteInput) =>
  noteCard(note.doc) !== null &&
  note.doc.placement.mode === "section" &&
  (note.doc.placement.section === "card" || note.doc.placement.section === "after_main_prompt")

/** The notes placed with a card's definition, at the top of its part, expanded, in id order. */
const cardNotes = (assembly: Assembly, card: CardInput, owner: CardInput | null): ReadonlyArray<Text> => {
  const env = need(assembly, "macros")
  const skipped = assembly.skippedNotes ?? []
  return [...(assembly.notes ?? []), ...skipped]
    .filter((note) => noteCard(note.doc) === card.entity && withDefinitions(note))
    .toSorted((a, b) => (a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : 0))
    .flatMap((note) => {
      if (!conditioned(note)) {
        const text = noteText(assembly, note, owner)
        return text?.text ? [text] : []
      }
      // A conditioned note comes and goes with the turn, which changes its card's part: that
      // part is volatile, due or not (allowed above the history; the editor warns, DESIGN §4.1).
      env.potentialVariableWrite()
      const text = skipped.includes(note)
        ? { text: "", piece: env.verbatim(`note:${note.entity}`, noteSource(assembly, note), "") }
        : noteText(assembly, note, owner)
      if (!text) return []
      env.markVolatile(text.piece)
      return [text]
    })
}

/** A card's marker text with the notes placed with its definition above it. */
const withCardNotes = (assembly: Assembly, card: CardInput, owner: CardInput | null, field: Text | null) => {
  const top = cardNotes(assembly, card, owner)
  if (top.length === 0) return field
  const parts = field ? [...top, field] : top
  // A skipped conditioned note is an empty part: no text, but its piece keeps the part volatile.
  const text = parts
    .filter((part) => part.text)
    .map((part) => part.text)
    .join("\n")
  return {
    text,
    piece: need(assembly, "macros").verbatim(
      `card-notes:${card.entity}`,
      { kind: "assembler", what: "card definition with notes" },
      text,
      parts.map((part) => part.piece)
    )
  }
}

/**
 * The notes this context sends, in ST's order for its extension prompts (`1_memory`,
 * `2_floating_prompt`, `DEPTH_PROMPT`, `PERSONA_DESCRIPTION`): the chat's summary, its other
 * notes (an imported author's note among them), then the notes of `cards` and of `personas`,
 * each group by id. Notes at one depth and role are joined in this order, and those beside
 * the main prompt go there in it.
 */
const placedNotes = (assembly: Assembly, cards: ReadonlyArray<CardInput>, personas: ReadonlyArray<CardInput>) => {
  const env = need(assembly, "macros")
  // A summary note is placed by its own switch alone, also beside summaries (DESIGN §8 [P]).
  const candidates = [...(assembly.notes ?? []), ...(assembly.skippedNotes ?? [])]
  const isSummary = (note: NoteInput) => isSummaryNote(note)
  const isPersona = (note: NoteInput) => personas.some((p) => p.entity === noteCard(note.doc))
  const rank = (note: NoteInput) => (isSummary(note) ? 0 : isPersona(note) ? 4 : noteCard(note.doc) !== null ? 3 : 2)
  const sorted = candidates
    .filter((note) => note.doc.kind !== "imported_summary" || isSummary(note))
    .toSorted((a, b) => rank(a) - rank(b) || (a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : 0))
  // A persona's text keeps the page's bindings: `{{char}}` is the character, not the persona.
  const textOf = (note: NoteInput, owner: CardInput | null) => (): Text | null => {
    const skipped = assembly.skippedNotes?.includes(note)
    // Every conditioned note is a potential writer; never expand a skipped one to find out.
    if (conditioned(note)) env.potentialVariableWrite()
    const text = skipped
      ? { text: "", piece: env.verbatim(`note:${note.entity}`, noteSource(assembly, note), "") }
      : isSummary(note)
        ? summaryText(assembly, note)
        : noteText(assembly, note, owner)
    if (text && owner && note.doc.placement.mode === "section" && note.doc.placement.section === "own_turn") {
      const name = modelName(owner.doc)
      const wrapped = text.text ? nameBlock(name, text.text) : ""
      return {
        text: wrapped,
        piece: env.verbatim(`own-turn:${note.entity}`, noteSource(assembly, note), wrapped, [text.piece])
      }
    }
    return text
  }
  const ownerOf = (note: NoteInput) => {
    const card = noteCard(note.doc)
    return card === null
      ? null
      : ([
          ...cards,
          ...(note.doc.placement.mode === "section" && note.doc.placement.section === "own_turn" ? personas : [])
        ].find((c) => c.entity === card) ?? null)
  }
  const placed: Array<PendingNote> = sorted.flatMap((note) => {
    const card = noteCard(note.doc)
    const owner = ownerOf(note)
    const place = placeOf(note)
    if (place === null || (card !== null && owner === null && !isPersona(note))) return []
    const skipped = assembly.skippedNotes?.includes(note)
    const content = isSummary(note)
      ? note.doc.template
        ? note.doc.template.replace(/\{\{summary\}\}/gi, () => note.doc.content.trim())
        : `Summary: ${note.doc.content.trim()}`
      : note.doc.content.trim()
    return [
      {
        place,
        id: note.entity,
        rank: rank(note),
        baseline: skipped && !content.includes("{{") ? content.length : 0,
        text: textOf(note, owner)
      }
    ]
  })
  return { placed }
}

/** The context as ST's populateChatCompletion builds it, filled the way the preset says. */
const composeStage = sync("compose", (assembly) => {
  const countMessage = (message: Parameters<typeof tokensOf>[0]) => tokensOf(message, assembly.countText)
  let doc = withMain(need(assembly, "preset").doc)
  const cast = need(assembly, "cast")
  const mode = need(assembly, "mode")
  const env = need(assembly, "macros")
  const names = env.names
  const utility = doc.utility_prompts
  const disabled = disabledIn(doc)
  const optional = (id: string, text: string, options?: Partial<Names>) =>
    text ? presetText(assembly, id, text, options) : null
  // The speaking card, a card the user plays included (owner 2026-10-28: its prompts apply on an
  // impersonation turn, as ST passes the character's prompts for every generation type).
  const speaker = cast.speaker
  // Card-swap (DESIGN §5.2), as ST's "Swap character cards" group mode: the preset's card
  // places hold only the speaking character's card, with its examples and definition notes; the other
  // characters' are left out. Everything else, the persona included, goes where the preset says.
  // Card rotation applies with or without tools.
  const rotation = mode.cardsRotation || assembly.request.agent?.speakerCardOnly === true
  const swapped = rotation && speaker && cast.characters.includes(speaker) ? speaker : null
  const characters = swapped ? [swapped] : cast.characters
  const group = cast.characters.length > 1
  const own = (card: CardInput) => ({ char: modelName(card.doc) })

  // The speaker's card prompts, as ST's group generation takes them, expanded with the card's
  // fields ahead of everything else.
  const overrides = speaker
    ? {
        main: cardText(assembly, speaker, "system_prompt", own(speaker)),
        jailbreak: cardText(assembly, speaker, "post_history_instructions", own(speaker))
      }
    : null

  // Each card field is expanded once, whichever marker it goes to.
  const fields = new Map<string, Text>()
  const field = (card: CardInput, name: "description" | "personality" | "scenario") => {
    const key = `${card.entity}:${name}`
    const found = fields.get(key) ?? cardText(assembly, card, name, own(card))
    fields.set(key, found)
    return found
  }
  const definitions =
    presetOrder(doc.prompts, doc.order).some((e) => e.identifier === charDefinitions.identifier && e.enabled) &&
    doc.prompts.some(
      (p) =>
        p.identifier === charDefinitions.identifier &&
        triggersFor(p, cast.type) &&
        conditionHolds(assembly, conditionOf(p))
    )

  // ST's group join (getGroupCharacterCardsLazy): each character's trimmed field wrapped in the
  // preset's join prefix and suffix, with `{{char}}` that character and `<FIELDNAME>` the field,
  // empty fields skipped, joined with newlines in cast order, muted members included.
  const prefix = utility.card_join_prefix ?? CARD_JOIN_PREFIX
  const suffix = utility.card_join_suffix ?? CARD_JOIN_SUFFIX
  const wrap = (card: CardInput, label: string, id: string, body: ReadonlyArray<Text>): Text | null => {
    if (!body.some((part) => part.text)) return null
    const wrapper = (raw: string, which: string) => {
      const text = raw.replace(/<FIELDNAME>/gi, () => label)
      if (!text) return null
      // One piece per card and field, so each keeps its draws; the source is the utility prompt.
      const piece = env.piece(
        `preset:utility.card_join_${which}:${card.entity}:${id}`,
        presetSource(assembly, `utility.card_join_${which}`),
        text,
        { names: own(card) }
      )
      return { text: env.text(piece), piece }
    }
    const before = wrapper(prefix, "prefix")
    const after = wrapper(suffix, "suffix")
    const text = `${before?.text ?? ""}${body
      .filter((part) => part.text)
      .map((part) => part.text)
      .join("\n")}${after?.text ?? ""}`
    const parts = [before, ...body, after].flatMap((part) => (part ? [part.piece] : []))
    return {
      text,
      piece: env.verbatim(
        `card-part:${card.entity}:${id}`,
        { kind: "assembler", what: `${modelName(card.doc)}'s ${label.toLowerCase()}` },
        text,
        parts
      )
    }
  }
  const joinedLabels: Readonly<Record<string, string>> = {
    description: "descriptions",
    personality: "personalities",
    scenario: "scenarios"
  }
  const joined = (id: string, parts: ReadonlyArray<Text | null>, separator = "\n"): Text | null => {
    const present = parts.filter((part): part is Text => part !== null && part.text !== "")
    if (present.length === 0) return null
    const text = present.map((part) => part.text).join(separator)
    return {
      text,
      piece: env.verbatim(
        `cards:${id}`,
        {
          kind: "assembler",
          what:
            id === "personas"
              ? "Personas"
              : `The characters' ${joinedLabels[id.replace("macro:", "")] ?? "definitions"}`
        },
        text,
        present.map((part) => part.piece)
      )
    }
  }
  const labels = { description: "Description", personality: "Personality", scenario: "Scenario" } as const
  // What `{{description}}` and the others read in preset text: the joined fields, without notes.
  const joinedField = (name: keyof typeof labels) =>
    joined(
      `macro:${name}`,
      characters.map((card) => {
        const value = field(card, name)
        return value.text ? wrap(card, labels[name], `macro:${name}`, [value]) : null
      })
    )
  const macroFields = {
    description: joinedField("description"),
    personality: joinedField("personality"),
    scenario: joinedField("scenario")
  }
  env.setCard({
    ...macroCard(
      assembly,
      cast,
      [
        ...(assembly.notes ?? []),
        ...[...(assembly.replacements?.values() ?? [])]
          .filter(({ record }) => record.status === "replaced" || record.status === "own_position")
          .map(({ note }) => note)
      ],
      need(assembly, "events")
    ),
    joinedVolatile: (Object.keys(macroFields) as Array<keyof typeof macroFields>).filter((key) => {
      const field = macroFields[key]
      return field !== null && ((swapped !== null && cast.characters.length > 1) || env.isChanging(field.piece))
    }),
    joined: {
      description: macroFields.description?.text ?? "",
      personality: macroFields.personality?.text ?? "",
      scenario: macroFields.scenario?.text ?? ""
    }
  })

  let markers: {
    definitions: Text | null
    description: Text | null
    personality: Text | null
    scenario: Text | null
    persona: Text | null
  }
  if (definitions) {
    // The whole-card marker: each character in its labelled block, then each persona.
    const memo = (assembly: Assembly, card: CardInput, name: keyof CardInput["doc"], names?: Partial<Names>) =>
      name === "description" || name === "personality" || name === "scenario"
        ? cast.personas.includes(card)
          ? cardText(assembly, card, name, names)
          : field(card, name)
        : cardText(assembly, card, name, names)
    markers = {
      definitions: joined(
        "definitions",
        [
          ...characters.map((card) => cardBlock(assembly, card, memo, wrap, cardNotes(assembly, card, card))),
          ...cast.personas.map((card) => personaBlock(assembly, card, memo, wrap, cardNotes(assembly, card, null)))
        ],
        "\n\n"
      ),
      description: null,
      personality: null,
      scenario: null,
      persona: null
    }
  } else {
    const perField = (name: keyof typeof labels) =>
      joined(
        name,
        characters.map((card) => {
          const value = field(card, name)
          // Notes placed with the definitions go at the top of their card's part.
          const notes = name === "description" ? cardNotes(assembly, card, card) : []
          return wrap(card, labels[name], name, [...notes, ...(value.text ? [value] : [])])
        })
      )
    // A field with a format is the format expanded, which reads the joined field: ST's
    // scenario_format and personality_format.
    const formatted = (text: Text | null, format: string, id: string) =>
      text && format ? presetText(assembly, id, format) : text
    const persona = (card: CardInput) =>
      withCardNotes(
        assembly,
        card,
        null,
        withReplacement(
          assembly,
          cardFieldKey(card.entity, "description"),
          () =>
            card.doc.description
              ? cardNewlines(
                  assembly,
                  env.piece(
                    `card:${card.entity}:description`,
                    cardSource(assembly, card, "description"),
                    card.doc.description
                  )
                )
              : null,
          {},
          (piece) => cardNewlines(assembly, piece)
        )
      )
    markers = {
      definitions: null,
      description: perField("description"),
      personality: formatted(perField("personality"), utility.personality_format, "utility.personality_format"),
      scenario: formatted(perField("scenario"), utility.scenario_format, "utility.scenario_format"),
      // The persona is a cast card: each wrapped like the characters' parts, one or several (DESIGN §5.0).
      persona: joined(
        "personas",
        cast.personas.map((card) => {
          const text = persona(card)
          return text ? wrap(card, "Persona", "persona", [text]) : null
        })
      )
    }
  }
  // The swapped-in card changes with the speaker, so what holds it can't be cached across turns.
  if (swapped && cast.characters.length > 1)
    for (const marker of [markers.definitions, markers.description, markers.personality, markers.scenario])
      if (marker) env.markVolatile(marker.piece)
  // Examples keep their own handling: parsed per card into example chats, named in a group.
  const examples0 = characters.flatMap((card) =>
    group ? exampleLines(assembly, card, modelName(card.doc), true) : exampleLines(assembly, card, names.char, false)
  )
  let examples: Array<Array<ChatLine>> = examples0
  // Only notes inside the definitions follow the rotating card. Notes at other positions
  // keep their own conditions (CHARACTER-CONTEXT §4.1's documented difference from ST).
  const pendingNotes = placedNotes(assembly, cast.characters, cast.personas)
  const newChat = group
    ? optional("utility.new_group_chat_prompt", utility.new_group_chat_prompt)
    : optional("utility.new_chat_prompt", utility.new_chat_prompt)

  const collection = collectionOf(assembly)
  if (
    pendingNotes.placed.some((n) => n.place.at === "own_turn") &&
    !collection.some((p) => p.identifier === "ownTurnNotes")
  ) {
    const history = collection.findIndex((p) => p.identifier === "chatHistory")
    const tail =
      history < 0 ? collection.length : history + (collection[history + 1]?.identifier === "newestMessage" ? 2 : 1)
    collection.splice(tail, 0, { ...ownTurnNotes, content: "", piece: null, kind: "volatile" })
    assembly.issues.push({
      kind: "layout_ignored",
      message: "Own-turn notes sent at the start of the tail: this preset has no Own-turn notes marker"
    })
  }
  // The cards card-swap left out this turn, for the inspector's "not sent" list.
  if (swapped)
    for (const card of cast.characters)
      if (card !== swapped)
        (assembly.skippedPrompts ??= []).push({
          kind: "card",
          entity: card.entity,
          revision: card.revision,
          field: "definitions",
          swapped: true
        })
  const lore = assembly.lore ?? []
  const loreBlock = (id: string, entries: typeof lore, format = false): Text | null => {
    if (!entries.length) return null
    const parts = entries.map((e) => e.piece)
    let text = parts.map(env.text).filter(Boolean).join("\n")
    if (!text) return null
    if (format && utility.wi_format) {
      const wrapper = presetText(assembly, `utility.wi_format:${id}`, utility.wi_format)
      text = wrapper.text.replace(/\{0\}/g, () => text)
      parts.push(wrapper.piece)
    }
    return { text, piece: env.verbatim(`lore:block:${id}`, { kind: "assembler", what: "lorebook block" }, text, parts) }
  }
  const belowHistory = mode.loreBelowHistory
  // With "only below the history" off, entries go where their position says, as ST places them.
  let positioned = belowHistory ? [] : lore.toReversed()
  const historyAt = collection.findIndex((p) => p.identifier === "chatHistory")
  // A marker the order lacks is appended after everything, so it's never above the history.
  const aboveHistory = (identifier: string) => {
    const at = collection.findIndex((p) => p.identifier === identifier)
    return at >= 0 && historyAt >= 0 && at < historyAt
  }
  const pinnable = (position: string) =>
    !belowHistory &&
    (position === "before_char"
      ? aboveHistory("worldInfoBefore")
      : position === "after_char"
        ? aboveHistory("worldInfoAfter")
        : (position === "em_top" || position === "em_bottom") && aboveHistory("dialogueExamples"))
  const placeLore = () => {
    for (const [identifier, position, id] of [
      ["worldInfoBefore", "before_char", "before"],
      ["worldInfoAfter", "after_char", "after"]
    ] as const) {
      place(
        collection,
        identifier,
        "system",
        loreBlock(
          id,
          positioned.filter((e) => e.entry.position === position),
          true
        )
      )
      if (pinnable(position)) {
        const at = collection.findIndex((p) => p.identifier === identifier)
        collection[at] = { ...collection[at]!, kind: "pinned" }
      }
    }
    const loreExamples = (position: "em_top" | "em_bottom") =>
      (position === "em_top" ? positioned.toReversed() : positioned)
        .filter((e) => e.entry.position === position)
        .flatMap((e) =>
          exampleBlocks(cardNewlines(assembly, e.piece).text).map((block) =>
            parseExampleBlock(block, names.user, names.char, false).map((line): ChatLine => ({
              role: "system",
              content: line.content,
              name: line.name,
              pieces: [e.piece],
              kind: pinnable(position) ? "pinned" : "volatile"
            }))
          )
        )
    examples = doc.strip_examples ? [] : [...loreExamples("em_top"), ...examples0, ...loreExamples("em_bottom")]
  }
  placeLore()
  for (const e of positioned.filter((e) => e.entry.position === "outlet"))
    assembly.issues.push({
      kind: "lorebook_issue",
      message: `Lorebook outlet ${e.entry.outlet_name} has no prompt outlet; entry ${e.entry.uid} was not placed.`
    })
  // Below the history: every activated entry, whatever its position, in one block at the start of
  // the tail, re-evaluated every turn.
  const tailLore = belowHistory ? loreBlock("tail", lore) : null
  const loreCost = countMessage({ content: tailLore?.text ?? "" })
  // When the order has both, Definitions wins and the per-field markers stay empty.
  if (definitions) place(collection, "charDefinitions", "system", markers.definitions)
  place(collection, "charDescription", "system", markers.description)
  place(collection, "charPersonality", "system", markers.personality)
  place(collection, "scenario", "system", markers.scenario)
  place(collection, "quietPrompt", "system", null)
  place(collection, "bias", "assistant", null)
  if (markers.persona) place(collection, "personaDescription", "system", markers.persona)
  // A workshop's Skills and Card skills markers (spec/WORKSHOP-CONTEXT.md §4.2): the skills the
  // run's load_skill offers, listed by the same function the loading plan freezes them with.
  // A card's own skills go by name only: their words reach the model once the user allows one.
  const scriptsOnly = assembly.request.agent?.javaScript?.mode === "only"
  const skillsInput = assembly.request.summarizing ? undefined : assembly.request.agent?.skills
  const filledMarkers: Array<string> = []
  if (skillsInput) {
    const played = new Set<string>(need(assembly, "state").playedByMe)
    const skills = offeredSkills(
      skillsInput.registered.map((s) => ({ ...s, label: s.id, instructions: "" })),
      skillsInput.kind,
      cast.characters
        .filter((c) => !played.has(c.entity))
        .map((c) => readCardSkills(c.doc, { entity: c.entity, name: "" })),
      skillsInput.loadable
    )
    for (const [identifier, what, text] of [
      ["skillsIndex", "Skills", skillsIndexText(skills, scriptsOnly)],
      ["cardSkills", "Card skills", cardSkillsText(skills, scriptsOnly)]
    ] as const)
      // Only where the preset has the marker (a marker, not a prompt of the user's that shares
      // its identifier) and it's on: a preset without one sends nothing more.
      if (
        text &&
        !disabled(identifier) &&
        collection.some((p) => p.identifier === identifier && p.system_prompt === true)
      ) {
        place(collection, identifier, "system", {
          text,
          piece: env.verbatim(`workshop:${identifier}`, { kind: "assembler", what }, text)
        })
        filledMarkers.push(identifier)
      }
  }
  if (overrides && speaker) {
    assembly.cardOverrides = []
    override(assembly, collection, disabled, "main", overrides.main, speaker)
    override(assembly, collection, disabled, "jailbreak", overrides.jailbreak, speaker)
  }

  // A conditional replacement changes its target's slot even when its text is empty,
  // or a skipped Main note lets the card override it. Keep that boundary on the slot.
  for (const { note, record } of assembly.replacements?.values() ?? []) {
    if (!conditioned(note) || !["replaced", "own_position", "not_due"].includes(record.status)) continue
    const target = record.target
    let identifier: string
    if (target.kind === "preset_prompt") identifier = target.identifier
    else {
      const card = [...cast.characters, ...cast.personas].find((c) => c.entity === target.card)
      if (!card) continue
      if (target.field === "system_prompt" || target.field === "post_history_instructions") {
        if (card !== speaker) continue
        identifier = target.field === "system_prompt" ? "main" : "jailbreak"
      } else if (target.field === "mes_example") identifier = "dialogueExamples"
      else {
        if (swapped && card !== swapped && !cast.personas.includes(card)) continue
        identifier = definitions
          ? "charDefinitions"
          : cast.personas.includes(card)
            ? "personaDescription"
            : { description: "charDescription", personality: "charPersonality", scenario: "scenario" }[target.field]
      }
    }
    const index = collection.findIndex((p) => p.identifier === identifier)
    if (index >= 0) collection[index] = { ...collection[index]!, barrier: true }
  }

  const previous = previousCut(assembly)
  const configuration = configurationOf(assembly)
  const identity = JSON.stringify([need(assembly, "preset").ref, assembly.model?.connectionId, assembly.model?.modelId])
  const prior = previous?.state
  const configurationChanged = prior?.configuration !== configuration

  // Placement order is independent of expansion order: summaries see main's writes.
  const notes = pendingNotes.placed.flatMap(({ text, place, id, baseline, rank }) => {
    const expanded = text()
    return expanded ? [{ text: expanded, place, id, baseline, rank }] : []
  })
  const sendIfEmpty = assembly.sendIfEmpty ? optional("utility.send_if_empty", utility.send_if_empty) : null
  const normalFill =
    cast.type === "normal" && sendIfEmpty?.text
      ? {
          role: "user" as const,
          content:
            doc.names_behavior === "content"
              ? (assembly.nameLabel ?? speakerLabel)(names.user, sendIfEmpty.text)
              : sendIfEmpty.text,
          ...(doc.names_behavior === "completion" ? { name: sanitizeName(names.user) } : {}),
          pieces: [sendIfEmpty.piece],
          kind: "volatile" as const
        }
      : null
  const groupNames = group
  const projected = need(assembly, "projected")
  // The history stage ran the scripts on the verbatim messages it read; templates run here.
  const read = need(assembly, "scripted")
  const scripted: Array<
    { readonly text: string; readonly volatile: boolean; readonly applied?: ReadonlyArray<ScriptRef> } | undefined
  > = projected.map((p, i) =>
    projectedScript(read, p)?.depth === projected.length - 1 - i ? projectedScript(read, p) : undefined
  )
  const rest = scripted.flatMap((s, i) => (s ? [] : [i]))
  const ran = applyScripts(
    assembly,
    need(assembly, "scripts"),
    rest.map((i) => ({
      text: env.text(projected[i]!.piece),
      placement: placementOf(projected[i]!.entry, cast),
      depth: projected.length - 1 - i
    }))
  )
  rest.forEach((index, i) => (scripted[index] = { ...ran[i]!, text: clipForSummary(assembly, ran[i]!.text) }))
  // The inspector names the scripts that changed a message beside its source.
  scripted.forEach((result, i) => {
    if (result?.applied?.length) assembly.pieces[projected[i]!.piece]!.scripts = result.applied
  })
  // Notes in-chat are extension prompts at their depth; the others go beside the main prompt,
  // one after another (injectToMain).
  // Lore above the history is pinned: what follows the first place it can go is stable only
  // until the history's start moves, even on a turn with no entry there.
  const slots = [
    ["worldInfoBefore", "before_char"],
    ["worldInfoAfter", "after_char"],
    ["dialogueExamples", "em_top"],
    ["dialogueExamples", "em_bottom"]
  ] as const
  const filled = new Set(
    need(assembly, "lorebooks").flatMap((b) => b.doc.entries.flatMap((e) => (e.enabled ? [e.position] : [])))
  )
  const boundary = Math.min(
    ...slots.flatMap(([identifier, position]) =>
      filled.has(position) && pinnable(position) ? [collection.findIndex((p) => p.identifier === identifier)] : []
    )
  )
  if (Number.isFinite(boundary))
    collection.splice(boundary, 0, {
      ...collection[boundary]!,
      identifier: "lore-pinned-boundary",
      content: "",
      piece: null,
      system_prompt: false,
      injection_position: "relative",
      kind: "pinned",
      barrier: true
    })
  // An earlier run's, where the request must begin as that run's did. A story's summary request is
  // no run of its own, so it takes only what it's given.
  const javaScript =
    assembly.request.javaScript ??
    (assembly.request.summarizing && !assembly.request.agent?.workshop ? undefined : assembly.request.agent?.javaScript)
  const guidance = javaScript?.mode === "only" && javaScript.guidance?.trim() ? javaScript.guidance : null
  const guidancePiece =
    guidance === null
      ? null
      : env.verbatim("javascript:guidance", { kind: "assembler", what: "JavaScript tools" }, guidance)
  const placement = (placed: typeof notes) => {
    const collection = [...baseCollection]
    const layer: Array<StMessage> = []
    const injections: Array<Injection> = placed.flatMap(({ text, place }) =>
      place.at === "chat" ? [{ depth: place.depth, role: place.role, text }] : []
    )
    for (const e of positioned)
      if (e.entry.position === "at_depth")
        injections.push({
          depth: Math.max(0, Math.min(10000, e.entry.depth)),
          role: e.entry.role,
          text: { text: env.text(e.piece), piece: e.piece }
        })
    const beside: Array<{ readonly message: StMessage; readonly at: "start" | "end" }> = []
    // Notes already put at a slot's start, so the next one follows them and the notes keep their order.
    const before = { context_start: 0, tail_start: 0 }
    for (const { text, place, id } of placed) {
      if (place.at === "chat") continue
      if (
        place.at === "context_start" ||
        place.at === "tail_start" ||
        place.at === "tail_end" ||
        place.at === "own_turn"
      ) {
        const history = collection.findIndex((p) => p.identifier === "chatHistory")
        const tail =
          history < 0 ? collection.length : history + (collection[history + 1]?.identifier === "newestMessage" ? 2 : 1)
        const newest = collection.findIndex((p) => p.identifier === "newestMessage")
        const tailEnd = newest > history + 1 ? newest : collection.length
        const index =
          place.at === "own_turn"
            ? collection.findIndex((p) => p.identifier === "ownTurnNotes")
            : place.at === "context_start"
              ? before.context_start++
              : place.at === "tail_start"
                ? tail + before.tail_start++
                : tailEnd
        collection.splice(index, 0, {
          identifier: `note:${id}`,
          role: place.role,
          content: text.text,
          piece: text.piece,
          system_prompt: false,
          injection_position: "relative",
          injection_depth: 0,
          injection_order: 100,
          forbid_overrides: true,
          kind: place.at === "context_start" && !place.volatile ? "prefix" : "volatile",
          barrier: place.volatile && !text.text
        })
        continue
      }
      const main = collection.findIndex((p) => p.identifier === "main")
      const mainPrompt = collection[main]!
      if (mainPrompt.injection_position === "absolute") {
        // Main in-chat: the note is injected beside it, with its role, depth and order.
        collection.splice(place.at === "start" ? main : main + 1, 0, {
          ...mainPrompt,
          identifier: "note",
          role: place.role,
          content: text.text,
          piece: text.piece,
          system_prompt: undefined,
          forbid_overrides: false,
          barrier: (place.volatile || env.isVolatile(text.piece)) && !text.text
        })
      } else {
        const kind = place.volatile ? "volatile" : "prefix"
        beside.push({ message: { role: place.role, content: text.text, pieces: [text.piece], kind }, at: place.at })
      }
    }
    if (belowHistory) {
      // The lore block opens the tail, before its notes; empty, it still bounds the cache.
      const history = collection.findIndex((p) => p.identifier === "chatHistory")
      const tail =
        history < 0 ? collection.length : history + (collection[history + 1]?.identifier === "newestMessage" ? 2 : 1)
      collection.splice(tail, 0, {
        identifier: "lore:tail",
        role: "system",
        content: tailLore?.text ?? "",
        piece: tailLore?.piece ?? null,
        system_prompt: false,
        injection_position: "relative",
        injection_depth: 0,
        injection_order: 100,
        forbid_overrides: true,
        kind: "volatile",
        barrier: true
      })
    }
    // Each summary is its own message just before the history, oldest first, as the history's
    // messages are: a new summary leaves the earlier ones' cached prefix as it was (DESIGN §8).
    assembly.lcm?.summaries.forEach((summary, i) => {
      if (summary.content === "") return
      // Its own piece around the summary's text, so the inspector titles the turn as a group.
      const content = summaryBlock(summary)
      const block = need(assembly, "macros").verbatim(
        `layout:summary:${summary.firstSlotId}:${summary.lastSlotId}`,
        { kind: "assembler", what: `Summary of messages ${summary.from}–${summary.to}` },
        content,
        [assembly.lcmPieces![i]!]
      )
      layer.push({ role: "system", content, pieces: [block], kind: "summary" })
    })
    if (assembly.request.agent?.workshop) {
      const { instructions, facts } = assembly.request.agent
      const override = workshopOverride(doc.prompts)
      const sections = facts !== undefined && hasWorkshopSections(doc.prompts)
      const insert = (at: number, identifier: string, what: string, raw: string) => {
        const piece = env.piece(identifier, { kind: "assembler", what }, raw)
        const content = env.text(piece)
        if (!content.trim()) return at
        collection.splice(at, 0, {
          generated: true,
          identifier,
          role: "system",
          content,
          piece,
          system_prompt: false,
          injection_position: "relative",
          injection_depth: 0,
          injection_order: 100,
          forbid_overrides: true,
          kind: "prefix"
        })
        return at + 1
      }
      const beforeHistory = () => {
        const history = collection.findIndex((p) => p.identifier === "chatHistory")
        return history < 0 ? collection.length : history
      }
      // Compare rendered text so a disabled Main never counts, while a card or
      // note wrapping its {{original}} still supplies the purpose. A copied purpose
      // also covers turns on which a conditional Main is absent.
      const main = collection.find((p) => p.identifier === "main")
      const purposeInMain = !!main?.content && main.content.includes(env.preview("workshop:purpose", WORKSHOP_PURPOSE))
      if (sections && purposeInMain) {
        const redundant = new Set(
          doc.prompts
            .filter(
              (p) =>
                isWorkshopSection(p) && p.dreamspan_workshop === "section-v1" && p.content.trim() === WORKSHOP_PURPOSE
            )
            .map((p) => p.identifier)
        )
        for (let i = collection.length - 1; i >= 0; i--) {
          const p = collection[i]!
          if (redundant.has(p.identifier) && p.piece !== null && assembly.pieces[p.piece]?.source.kind === "preset")
            collection.splice(i, 1)
        }
      }
      let at = beforeHistory()
      if (override || (!sections && instructions)) {
        at = insert(at, "workshop:instructions", "Workshop instructions", override?.content ?? instructions)
      } else if (facts && !sections) {
        for (const { prompt } of workshopDefaults(purposeInMain, names.char.trim() !== "")) {
          at = insert(
            at,
            `workshop:inherited:${prompt.identifier}`,
            `Inherited from Workshop · ${prompt.name}`,
            prompt.content
          )
        }
      }
      // A preset with only `workshopTurn` replaces everything, as it did before the facts were apart.
      if (facts && (sections || !override)) {
        const id = doc.prompts.find(
          (p) => isWorkshopSection(p) && p.dreamspan_workshop === "facts-v1" && p.marker
        )?.identifier
        const marker = collection.findIndex((p) => !p.generated && p.identifier === id)
        if (marker >= 0 && marker < beforeHistory()) at = marker + 1
        if (facts.capabilities) at = insert(at, "workshop:facts", "Workshop capabilities", facts.capabilities)
        if (facts.sideChat) insert(at, "workshop:side-chat", "Side chat", facts.sideChat)
      }
    }
    // Last before the history, so it's cached as the tool definitions it stands for are.
    if (guidance !== null && guidancePiece !== null) {
      const history = collection.findIndex((p) => p.identifier === "chatHistory")
      collection.splice(history < 0 ? collection.length : history, 0, {
        generated: true,
        identifier: "javascript:guidance",
        role: "system",
        content: guidance,
        piece: guidancePiece,
        system_prompt: false,
        injection_position: "relative",
        injection_depth: 0,
        injection_order: 100,
        forbid_overrides: true,
        kind: "prefix"
      })
    }
    const layerCost = layer.reduce((n, message) => n + countMessage(message), 0)
    return { collection, beside, injections, layer, layerCost }
  }
  for (const prompt of collection) {
    if (prompt.piece !== null) assembly.pieces[prompt.piece]!.marker = prompt.identifier
  }
  const baseCollection = collection
  const historyRequested = baseCollection.some((prompt) => prompt.identifier === "chatHistory")
  let actualPlacement = placement(notes)
  let reservedPlacement = actualPlacement
  // Rank assistant turns from the end (0 = newest assistant turn) so Thinking Preservation `last_n`
  // trims older workshop rollout thinking consistently.
  const isolateSpeaker = speakerIsolatesThinking(assembly)
  const assistantRank = new Map<number, number>()
  let rank = 0
  for (let idx = projected.length - 1; idx >= 0; idx--) {
    const p = projected[idx]!
    if (p.role === "assistant" && !p.system && !(isolateSpeaker && isOtherSpeakerEntry(assembly, p.entry)))
      assistantRank.set(idx, rank++)
  }
  const lastProjectedUserIndex =
    projected.length > 0 && projected.at(-1)!.role === "user" && !projected.at(-1)!.system ? projected.length - 1 : -1
  const lines = projected.map((p, i) =>
    chatLine(assembly, p, groupNames, scripted[i]!, assistantRank.get(i), i === lastProjectedUserIndex)
  )
  // The registered end stage owns the renderer. Expand after prompts/notes so its reads see
  // their writes, and its writes cannot change the prefix. Prefill may read its writes next.
  if (assembly.renderEndOfRequest) {
    const end = assembly.renderEndOfRequest()
    if (end) assembly.endOfRequest = end
    else delete assembly.endOfRequest
  }
  prefill(assembly)
  const newExampleChat = optional("utility.new_example_chat_prompt", utility.new_example_chat_prompt)
  const schemaReserve =
    assembly.prefill && assembly.model?.prefill === "tool_schema"
      ? schemaPrefillBudget(assembly.prefill, assembly.countText)
      : null
  const prefillInput =
    schemaReserve?.input ??
    (assembly.prefill
      ? countMessage({ content: assembly.prefill })
      : assembly.continuation
        ? countMessage({ content: assembly.continuation.text })
        : 0)
  const prefixOutput = schemaReserve?.output ?? 0
  // A default response length gives way to the source prefix; only the model's own can exceed the limit.
  const outputLimit = assembly.model?.maxOutput
  const defaultCeiling = outputLimit ?? DEFAULT_RESPONSE
  if (
    schemaReserve &&
    assembly.model?.settings?.samplers?.openai_max_tokens === undefined &&
    defaultCeiling - prefixOutput > 0 &&
    doc.samplers.openai_max_tokens + prefixOutput > defaultCeiling
  ) {
    doc = { ...doc, samplers: { ...doc.samplers, openai_max_tokens: defaultCeiling - prefixOutput } }
    assembly.preset = { ...need(assembly, "preset"), doc }
  }
  if (schemaReserve && doc.samplers.openai_max_tokens + prefixOutput > (assembly.model?.maxOutput ?? Infinity))
    throw new AssemblyFailed({
      reason: "budget",
      message: `The source prefix and requested continuation need about ${doc.samplers.openai_max_tokens + prefixOutput} output tokens, beyond ${assembly.model!.key}'s ${assembly.model!.maxOutput}-token output limit. Choose a model with a larger output limit or reduce the model's response length.`
    })
  // The end-of-request message `messages` sends last (DESIGN §2.2) is budgeted here, so it never
  // takes the request past its target; without one, so is the fallback that may replace it.
  const endOfRequest = assembly.endOfRequest
    ? countMessage(assembly.endOfRequest)
    : !assembly.request.summarizing && !assembly.prefill
      ? countMessage({
          content: assembly.continuation
            ? CONTINUE_TEXT
            : FALLBACK_TEXT.replace("{{speaker}}", cast.speaker ? modelName(cast.speaker.doc) : names.char)
        })
      : 0
  const budgetInfo = assemblyBudget(assembly, prefixOutput)
  const reserve =
    endOfRequest + prefillInput + (belowHistory && assembly.lorebooks?.length ? loreAllowance(assembly) - loreCost : 0)
  const contextMaximum = budgetInfo.maxInput - reserve
  let maximum = contextMaximum
  let desiredTarget = budgetInfo.targetInput - reserve
  let admittedExamples = examples
  // A cut inside a failed range replaces the whole range, never just an unexplained prefix.
  const normalizedStart = (start: number) => {
    let depth = projected[start]?.entry.depth ?? need(assembly, "target").depth
    for (const failure of assembly.lcmFailurePieces ?? []) {
      if (failure.from < depth + 1 && failure.to >= depth + 1) {
        while (start < projected.length && projected[start]!.entry.depth < failure.to) start++
        depth = projected[start]?.entry.depth ?? need(assembly, "target").depth
      }
    }
    return start
  }
  const failuresBefore = (start: number) => {
    const depth = projected[start]?.entry.depth ?? need(assembly, "target").depth
    return (assembly.lcmFailurePieces ?? []).filter((failure) => failure.to <= depth)
  }
  const candidate = (
    start: number,
    budget: number,
    withExamples = true,
    reserved = false,
    includeFailures = true,
    withoutHistory = false
  ) => {
    if (includeFailures) start = normalizedStart(start)
    const { beside, collection, injections, layer } = reserved ? reservedPlacement : actualPlacement
    const markers: Array<StMessage> = (includeFailures ? failuresBefore(start) : []).map((failure) => ({
      role: "system",
      content: assembly.pieces[failure.piece]!.text,
      pieces: [failure.piece],
      kind: "summary"
    }))
    return compose({
      layer: [...layer, ...markers],
      stableExamples: assembly.lcm !== undefined || doc.pin_examples === true,
      beside,
      filled: filledMarkers,
      collection,
      disabled,
      chat: injectInChat(
        [...(withoutHistory ? [] : lines.slice(start)), ...(normalFill ? [normalFill] : [])],
        collection.filter((p) => p.injection_position === "absolute"),
        injections
      ),
      examples: withExamples ? admittedExamples : [],
      newChat,
      newExampleChat,
      sendIfEmpty: cast.type === "normal" ? null : sendIfEmpty,
      budget,
      countText: assembly.countText!
    })
  }
  const postNames = {
    user: names.user,
    char: names.char,
    group: cast.characters.length > 1 ? cast.characters.map((c) => modelName(c.doc)) : []
  }
  const cost = (built: ReturnType<typeof compose>) => {
    const all = built.messages
    const messages = all.filter((message) => message.content)
    const processed = postProcess(doc.squash ? squash(messages) : messages, doc.postprocess, postNames)
    const tokens = (messages: ReadonlyArray<StMessage>) =>
      limitImageEstimates(
        messages,
        assembly.model?.vision === false ? 0 : (assembly.model?.maxImages ?? DEFAULT_MAX_IMAGES)
      ).reduce((sum, message) => sum + countMessage(message), 0)
    return 3 + Math.max(tokens(all), tokens(processed))
  }
  const fixedCost = cost(candidate(projected.length, Number.POSITIVE_INFINITY, false, false, false))
  if (assembly.request.agent?.workshop && !assembly.request.summarizing && !assembly.lcm) {
    let estimated = reserve + cost(candidate(0, Number.POSITIVE_INFINITY))
    if (estimated > contextBudget(assembly) * ELIDE_TRIGGER) {
      for (const [index, line] of lines.entries()) {
        const trace = line.workshopHistory
        if (!trace?.length) continue
        const marker = elidedResultText(projected[index]!.entry.depth + 1)
        const next = trace.map((message): WorkshopMessage => {
          if (estimated <= contextBudget(assembly) / 2 || message.role !== "toolResult") return message
          const text = workshopMessageText(message)
          if (text.length <= marker.length && !message.content.some((part) => part.type === "image")) return message
          estimated -= assembly.countText!(text) - assembly.countText!(marker)
          assembly.elidedToolResults = true
          return { ...message, content: [{ type: "text", text: marker }] }
        })
        lines[index] = { ...line, workshopHistory: next }
      }
    }
  }
  const contextBudgetInfo = (nonHistoryTokens: number) => ({
    maximum: budgetInfo.maximum,
    target: budgetInfo.targetInput,
    responseReserve: budgetInfo.responseReserve,
    nonHistoryTokens: nonHistoryTokens + prefillInput
  })
  if (fixedCost > maximum)
    throw new AssemblyFailed({
      reason: "budget",
      message: "The full notes, fixed context and response reserve don't fit the maximum context size.",
      contextBudget: contextBudgetInfo(fixedCost),
      preset: { ref: need(assembly, "preset").ref, scope: need(assembly, "preset").scope }
    })
  // The pairs (DESIGN §8). When both maxima don't fit beside the fixed part and the reply, both
  // pairs are scaled down by one factor, keeping their proportions; the total limit always wins.
  const settings = assembly.lcm ? (assembly.lcmSettings ?? resolveLcm(need(assembly, "state").lcm, null)) : null
  const room = Math.max(0, budgetInfo.maxInput - (fixedCost - actualPlacement.layerCost))
  const scale = settings ? Math.min(1, room / Math.max(1, settings.recentMax + settings.layerMax)) : 1
  const layerPair = settings
    ? fitPair(Math.floor(settings.layerTarget * scale), Math.floor(settings.layerMax * scale), budgetInfo.maxInput)
    : null
  const layerReserve = layerPair
    ? Math.max(0, Math.min(maximum - fixedCost, layerPair.target - actualPlacement.layerCost))
    : 0
  if (layerPair) assembly.lcmBudget = { target: layerPair.target, maximum: layerPair.maximum }
  maximum -= layerReserve
  desiredTarget -= layerReserve
  const oldNotes = configurationChanged ? undefined : prior?.noteBudget
  const sizes = Object.fromEntries(
    notes
      .filter((note) => !hasSummary(assembly, note.text.piece))
      .map((note) => [note.id, Math.max(oldNotes?.sizes[note.id] ?? 0, note.baseline, note.text.text.length)])
  )
  const noteBudgetChanged =
    oldNotes !== undefined &&
    notes.some(
      (note) => !hasSummary(assembly, note.text.piece) && note.text.text.length > (oldNotes.sizes[note.id] ?? 0)
    )
  // Only unused capacity is speculative. Actual note text is always present in both budgets.
  const allowance = Math.max(
    0,
    Math.min(oldNotes?.allowance ?? Math.min(1024, loreBudget(assembly)), maximum - fixedCost)
  )
  const reserveNotes = (characters: number) => {
    let left = characters
    reservedPlacement = placement(
      notes.map((note) => {
        const extra = Math.min(left, Math.max(0, (sizes[note.id] ?? note.text.text.length) - note.text.text.length))
        left -= extra
        return { ...note, text: { ...note.text, text: note.text.text + "x".repeat(extra) } }
      })
    )
    return cost(candidate(projected.length, Number.POSITIVE_INFINITY, false, true, false))
  }
  let totalExtra = 0
  for (const note of notes) {
    totalExtra += Math.max(0, (sizes[note.id] ?? note.text.text.length) - note.text.text.length)
  }
  let lowReserve = 0
  if (totalExtra > 0 && allowance > 0) {
    let highReserve = Math.min(allowance * 4, totalExtra)
    while (lowReserve < highReserve) {
      const mid = Math.ceil((lowReserve + highReserve) / 2)
      if (reserveNotes(mid) <= fixedCost + allowance) lowReserve = mid
      else highReserve = mid - 1
    }
    if (lowReserve > 0) reserveNotes(lowReserve)
    else reservedPlacement = actualPlacement
  }
  const budgetCost = (start: number, withExamples = true, includeFailures = true) => {
    const actual = cost(candidate(start, Number.POSITIVE_INFINITY, withExamples, false, includeFailures))
    if (lowReserve === 0) return actual
    const reserved = cost(candidate(start, Number.POSITIVE_INFINITY, withExamples, true, includeFailures))
    return Math.max(actual, Math.min(reserved, actual + allowance))
  }
  const admit = () => {
    // Unpinned examples use only the room left by history. At a cut, keep the
    // normal stepped target; between cuts the admitted examples stay stable.
    let history = projected.length
    let limit = maximum
    if (!doc.pin_examples) {
      if (budgetCost(0, false, false) > maximum) limit = desiredTarget
      let low = 0,
        high = projected.length
      while (low < high) {
        const mid = Math.floor((low + high) / 2)
        if (budgetCost(mid, false, false) <= limit) high = mid
        else low = mid + 1
      }
      history = low
    }
    let low = 0,
      high = examples.length
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      admittedExamples = examples.slice(0, mid)
      if (budgetCost(history, true, false) <= limit) low = mid
      else high = mid - 1
    }
    admittedExamples = examples.slice(0, low)
  }
  if (configurationChanged || noteBudgetChanged) admit()
  else admittedExamples = examples.slice(0, prior.examples)
  const minimum = budgetCost(projected.length, true, false)
  // With LCM on, recent messages kept as written have their own pair (DESIGN §8): stepped history
  // holds until they pass its maximum, then cuts toward its target. The pair is scaled down whole
  // when the history allowance is smaller; the total limit always wins.
  const recentPair = settings
    ? fitPair(
        Math.floor(settings.recentTarget * scale),
        Math.floor(settings.recentMax * scale),
        Math.max(0, maximum - minimum)
      )
    : null
  // The history allowance before the recent pair caps it: fresh failed ranges stay raw within it.
  const windowMaximum = maximum
  // A summary request is cut at its chunk's end and needs the whole chunk: only the window bounds it.
  if (recentPair && !assembly.request.summarizing) {
    maximum = Math.min(maximum, minimum + recentPair.maximum)
    desiredTarget = Math.min(desiredTarget, minimum + recentPair.target)
    assembly.lcmRecent = { target: recentPair.target, maximum: recentPair.maximum }
  }
  let target = Math.max(desiredTarget, minimum)
  const fits = (start: number, budget: number) => {
    start = normalizedStart(start)
    const built = candidate(start, Number.POSITIVE_INFINITY, true, true)
    const pieces = new Set(built.messages.flatMap((m) => m.pieces))
    return (
      lines.slice(start).every((line) => !line.content || line.pieces.every((piece) => pieces.has(piece))) &&
      budgetCost(start) <= budget
    )
  }
  const earliestFit = (end: number) => {
    // Moving Newest before History can make removing an older image admit a more
    // expensive newest image at the cap. Those suffix costs need not be monotonic.
    const order = actualPlacement.collection
    const newest = order.findIndex((prompt) => prompt.identifier === "newestMessage")
    const history = order.findIndex((prompt) => prompt.identifier === "chatHistory")
    if (newest >= 0 && newest < history && !disabled("newestMessage") && lines.some((line) => line.images?.length)) {
      for (let start = 0; start < end; start++) if (fits(start, target)) return start
      return end
    }
    let low = 0,
      high = end
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (fits(mid, target)) high = mid
      else low = mid + 1
    }
    return low
  }
  const earlier = previous ? projected.findIndex((p) => p.entry.depth >= previous.depth) : 0
  let start = earlier < 0 ? projected.length : earlier
  let budget = maximum
  const mayRestore =
    !assembly.lcm &&
    prior &&
    (budgetInfo.maxInput > prior.maximum ||
      budgetInfo.targetInput > prior.target ||
      identity !== prior.identity ||
      assembly.historyRevision !== prior.revision)
  const exceeded =
    !fits(start, maximum) ||
    (previous !== null &&
      previous !== undefined &&
      previous.depth < (assembly.history?.[0]?.depth ?? 0) &&
      (assembly.historyOmitted ?? 0) > 0)
  if (exceeded) {
    admit()
    target = Math.max(desiredTarget, budgetCost(projected.length, true, false))
  }
  const restored = mayRestore ? earliestFit(start) : start
  if (previous && restored < start) {
    start = restored
    budget = target
    assembly.historyMove = "restore"
  } else if (exceeded || (!assembly.lcm && noteBudgetChanged)) {
    assembly.historyMove = exceeded ? "maximum" : "budget"
    start = Math.max(previous ? start : 0, earliestFit(projected.length))
    budget = target
  } else assembly.historyMove = previous ? "unchanged" : previousStart(assembly) ? "restore" : "initial"
  // The recent pair cuts only messages that can be summarized: fresh failed leaf ranges beyond the
  // cursor remain raw while the window fits (§16), the earliest first. A start at a range's first
  // message keeps that range and every later one raw, and turns no other range into a marker.
  if (maximum < windowMaximum) {
    const kept = failuresBefore(normalizedStart(start))
      .map((failure) => projected.findIndex((p) => p.entry.depth + 1 >= failure.from))
      .find((from) => from >= 0 && fits(from, windowMaximum))
    if (kept !== undefined) {
      start = kept
      budget = windowMaximum
    }
  }
  start = normalizedStart(start)
  // Stepped history targets and LCM's recent-message/summary reserves decide when older history
  // leaves; they never block sending a newest message that fits the model's context window.
  if (historyRequested && !assembly.request.summarizing && projected.length > 0 && start >= projected.length) {
    const newestStart = normalizedStart(projected.length - 1)
    if (newestStart < projected.length) {
      const fitsNewest = () => {
        const built = candidate(newestStart, Number.POSITIVE_INFINITY, true, false)
        const pieces = new Set(built.messages.flatMap((m) => m.pieces))
        return (
          lines.slice(newestStart).every((line) => !line.content || line.pieces.every((piece) => pieces.has(piece))) &&
          cost(built) <= contextMaximum
        )
      }
      if (!fitsNewest() && !doc.pin_examples && admittedExamples.length > 0) admittedExamples = []
      if (fitsNewest()) {
        start = newestStart
        budget = contextMaximum
      }
    }
  }
  // A summary must see its whole declared range, including its images; partial input
  // would permanently replace unseen material with a summary that never described it.
  if (assembly.request.summarizing && start > 0) {
    const images = lines.flatMap((line) => line.images ?? []).filter((image) => image.estimate?.sent !== false)
    const tokens = images.reduce((sum, image) => sum + budgetTokens(image.estimate), 0)
    throw new AssemblyFailed({
      reason: "budget",
      message: `The summary chunk cannot fit the history limit of ${Math.max(0, budget - minimum).toLocaleString("en-US")} tokens${images.length ? `; its images need about ${tokens.toLocaleString("en-US")} tokens` : ""}. Reduce the chunk or increase the context target.`
    })
  }
  // Never send a reply after cutting away the very turn it should answer.
  if (
    projected.length > 0 &&
    start >= projected.length &&
    !assembly.request.summarizing &&
    budgetCost(projected.length - 1) > budget
  ) {
    const newest = lines.at(-1)!
    const images = (newest.images ?? []).filter((image) => image.estimate?.sent !== false)
    const imageTokens = images.reduce((sum, image) => sum + budgetTokens(image.estimate), 0)
    const baseCost = cost(candidate(projected.length, Number.POSITIVE_INFINITY, true, false, false))
    const limit = Math.max(0, contextMaximum - baseCost)
    throw new AssemblyFailed({
      reason: "budget",
      message: images.length
        ? `The newest message's ${images.length === 1 ? "image needs" : "images need"} about ${imageTokens.toLocaleString("en-US")} tokens; the history limit is ${limit.toLocaleString("en-US")} tokens. Reduce the images or increase the context size.`
        : `The newest message needs about ${countMessage(newest).toLocaleString("en-US")} tokens; the history limit is ${limit.toLocaleString("en-US")} tokens. Shorten it or increase the context size.`,
      contextBudget: contextBudgetInfo(fixedCost),
      preset: { ref: need(assembly, "preset").ref, scope: need(assembly, "preset").scope }
    })
  }
  const first = projected[start]?.entry
  const startDepth = first?.depth ?? need(assembly, "target").depth
  if (historyRequested && start > 0)
    assembly.historyCut = { first: projected[0]!.entry.depth, last: projected[start - 1]!.entry.depth }
  // Pins hold while the history's start does: when it moves (a cut, a restore, LCM's cursor),
  // entries kept only by their pin go, and what matched this turn is pinned in their place.
  const released = lore.filter((e) => e.pinnedOnly)
  if (released.length && (!previous || previous.depth !== startDepth || assembly.historyMove !== "unchanged")) {
    const gone = new Set(released.map((e) => e.piece))
    positioned = positioned.filter((e) => !gone.has(e.piece))
    placeLore()
    admittedExamples = admittedExamples.filter((block) => !block.some((line) => line.pieces.some((p) => gone.has(p))))
    actualPlacement = placement(notes)
    for (const piece of gone) {
      const record = assembly.pieces[piece]!
      if (record.source.kind === "lorebook")
        assembly.pieces[piece] = {
          ...record,
          text: "",
          source: {
            ...record.source,
            activation: { status: "skipped", step: 0, reason: "pin released: the history's start moved" }
          }
        }
    }
  }
  const pinnedLore = positioned.flatMap((e) =>
    pinnable(e.entry.position) ? [{ book: e.book, revision: e.revision, uid: e.entry.uid }] : []
  )
  assembly.contextBudget = contextBudgetInfo(cost(candidate(start, Number.POSITIVE_INFINITY, true, false, true, true)))
  assembly.historyStart = {
    slotId: first?.slotId ?? null,
    depth: startDepth,
    state: {
      ...(assembly.request.legacyHistoryStart ? {} : { lcm: assembly.lcm !== undefined }),
      configuration,
      identity,
      maximum: budgetInfo.maxInput,
      target: budgetInfo.targetInput,
      examples: admittedExamples.length,
      noteBudget: { sizes, allowance },
      revision: assembly.historyRevision ?? 0,
      ...(belowHistory ? {} : { pinnedLore })
    }
  }
  // The outer cut already admits the whole image-aware candidate in final request order.
  // ST's inner chronological cut cannot repeat that decision when Newest message moves:
  // the image it would charge can be the one dispatch leaves out by the last-N limit.
  const imageHistory = lines.some((line) => line.images?.length || traceImages(line) > 0)
  const admitted = candidate(start, imageHistory ? Number.POSITIVE_INFINITY : budget)
  if (imageHistory && cost(admitted) > contextMaximum)
    throw new AssemblyFailed({
      reason: "budget",
      message: `The image-bearing history needs about ${cost(admitted).toLocaleString("en-US")} tokens; the context input limit is ${contextMaximum.toLocaleString("en-US")} tokens. Reduce the images or increase the context size.`
    })
  const composition = {
    ...admitted,
    historyBudget:
      candidate(projected.length, maximum, true, false, false).historyBudget -
      failuresBefore(start).reduce(
        (n, failure) => n + countMessage({ content: assembly.pieces[failure.piece]!.text }),
        0
      ),
    // Examples only count as cut when the order sends them: with the marker off, none were meant to go.
    examplesTotal: actualPlacement.collection.some((p) => p.identifier === "dialogueExamples") ? examples.length : 0
  }
  const truncated =
    start > 0 || composition.historySent < composition.historyTotal || (assembly.historyOmitted ?? 0) > 0
  assembly.postNames = postNames
  assembly.composition = composition
  if (recentPair && layerPair)
    assembly.lcmMeasure = {
      context: budgetInfo.maximum,
      fixed: Math.max(0, minimum - actualPlacement.layerCost),
      reply: budgetInfo.responseReserve,
      recentNow: Math.max(0, budgetCost(start) - minimum),
      layerNow: actualPlacement.layerCost,
      recentClamped: scale < 1 || recentPair.clamped,
      layerClamped: scale < 1 || layerPair.clamped
    }
  if (assembly.lcm) {
    assembly.lcmFailures = failuresBefore(start).map(({ from, to }) => ({ from, to }))
    for (const failure of assembly.lcmFailures)
      assembly.issues.push({
        kind: "summary_failed",
        message:
          failure.from === failure.to
            ? `Message ${failure.from} could not be summarized; a failure marker replaces its original.`
            : `Messages ${failure.from}–${failure.to} could not be summarized; a failure marker replaces their originals.`
      })
    const sentPieces = new Set(composition.messages.flatMap((m) => m.pieces))
    const retained = projected.filter((p) => sentPieces.has(p.piece))
    const first = truncated
      ? Math.min(need(assembly, "target").depth, ...retained.map((p) => p.entry.depth))
      : assembly.lcm.cursorDepth + 1
    assembly.lcmOmitted =
      first > assembly.lcm.cursorDepth + 1 ? [{ from: assembly.lcm.cursorDepth + 2, to: first }] : []
    assembly.lcmVerbatim =
      first < need(assembly, "target").depth ? { from: first + 1, to: need(assembly, "target").depth } : null
  }
  if (historyRequested && truncated) {
    assembly.issues.push({
      kind: "history_truncated",
      message: assembly.lcmOmitted?.length
        ? assembly.lcmOmitted
            .map(
              (r) =>
                `${r.from === r.to ? `Message ${r.from}` : `Messages ${r.from}–${r.to}`} left out: not summarized yet.`
            )
            .join(" ")
        : composition.historySent === 1
          ? `The context holds only the last message: older ones don't fit ${contextLimit(assembly)}.`
          : `The context holds the last ${composition.historySent} messages: older ones don't fit ${contextLimit(assembly)}.`
    })
  }
  if (composition.examplesSent < composition.examplesTotal) {
    assembly.issues.push({
      kind: "examples_truncated",
      message:
        composition.examplesTotal - composition.examplesSent === 1
          ? `1 example dialogue didn't fit ${contextLimit(assembly)}.`
          : `${composition.examplesTotal - composition.examplesSent} example dialogues didn't fit ${contextLimit(assembly)}.`
    })
  }
})

/**
 * The end-of-request instruction (DESIGN §2.2, owner 2026-10-29): one user message, the
 * request's last, with the speaker's turn text (when your card speaks if the speaker is one you
 * play, else when a character speaks; when you continue a reply, on a Continue the model can't
 * be prefilled for) and, when the version has a direction, the direction text
 * on a new line. Neither conditions nor ST's triggers apply to them. A summary request puts its
 * instruction there instead (`summary-request`), so it sends none. Expansion is deferred until
 * `compose` has prepared ordinary prompts and notes; `compose` budgets it and
 * `messages` sends it; without this stage the fallback alone applies.
 */
const endOfRequestStage = sync("end-of-request", (assembly) => {
  if (assembly.request.summarizing) return
  assembly.renderEndOfRequest = () => {
    const doc = need(assembly, "preset").doc
    const { speaker, personas } = need(assembly, "cast")
    const agent = assembly.request.agent
    const pos = agent?.stagePosition
    const split = agent?.splitPhase
    const turn = continuesWithoutPrefill(assembly)
      ? CONTINUE_NUDGE
      : speaker !== null && personas.includes(speaker)
        ? IMPERSONATION_PROMPT
        : GROUP_NUDGE
    // Suppress duplicate volatile turn cues in Workshops and whenever a persisted `turn_cue`
    // anchor was already queued for a consecutive assistant turn.
    const suppressTailNudge =
      Boolean(agent?.workshop) || Boolean(assembly.pendingPersistReminders?.some((r) => r.kind === "turn_cue"))
    const hasDirection = Boolean(need(assembly, "target").direction?.trim())
    const direction = hasDirection ? [DIRECTION_PROMPT] : []
    // Upstream stages (and pre-reply background stages) see OOC direction without the prose nudge;
    // downstream / post-reply background stages omit both and send only handoffs & stage instructions.
    const isDownstreamOrPostBg =
      pos === "downstream" || pos === "background_post" || split === "post" || split === "sidecar"
    const isUpstreamOrPreBg = pos === "upstream" || pos === "background_pre" || split === "prep"
    const identifiers = isDownstreamOrPostBg
      ? []
      : isUpstreamOrPreBg
        ? direction
        : [...(suppressTailNudge ? [] : [turn]), ...direction]
    const parts = identifiers.flatMap((identifier) => {
      const content = doc.prompts.find((p) => p.identifier === identifier)?.content ?? ""
      if (content.trim() === "") return []
      const text = presetText(assembly, identifier, content)
      return text.text.trim() === "" ? [] : [text]
    })
    // Stage handoffs default to the volatile tail right before stage instructions (spec/WORKFLOWS.md §6.2).
    if (stageHandoffsAt(assembly) === "end") {
      const text = stageHandoffsText(assembly)
      if (text?.text.trim()) parts.push(text)
    }
    // Stage instructions default to the volatile tail so stages sharing model + preset share KV cache.
    if (agentInstructionsAt(assembly) === "end") {
      const text = agentInstructionsText(assembly)
      if (text?.text.trim()) parts.push(text)
    }
    if (parts.length === 0) return
    return {
      role: "user",
      content: parts.map((t) => t.text).join("\n"),
      pieces: parts.map((t) => t.piece),
      kind: "volatile"
    }
  }
})

/**
 * A message's attachments saved in Files (spec/FILES-AND-ENVIRONMENT.md §6.1): their
 * `<attachment>` lines after its text, in its message piece, so a carried turn sends them too.
 * A summary request reads them as well, so a summary can keep the paths.
 */
const attachmentsStage = sync("attachments", (assembly) => {
  const env = need(assembly, "macros")
  const scripted = new Map(need(assembly, "scripted"))
  let changed = false
  assembly.resolved = need(assembly, "resolved").map(({ entry, piece }) => {
    if (!entry.attachments?.length) return { entry, piece }
    const lines = attachmentLines(
      entry.attachments,
      assembly.model?.vision,
      assembly.countText ?? estimateTokens,
      inlineLimit(assemblyBudget(assembly).maximum)
    ).join("\n")
    const previous = scripted.get(entry.versionId)
    if (previous)
      scripted.set(entry.versionId, { ...previous, text: previous.text ? `${previous.text}\n${lines}` : lines })
    changed = true
    const text = env.text(piece)
    return {
      entry,
      piece: env.verbatim(
        `attachments:${entry.versionId}`,
        { kind: "message", slot: entry.slotId, version: entry.versionId },
        text ? `${text}\n${lines}` : lines
      )
    }
  })
  if (changed) assembly.scripted = scripted
})

/**
 * Cards, lorebooks and presets a workshop message carries (spec/WORKSHOP-CARDS.md §4.3): an
 * `<attached_…>` element each after its text, the item as it was at the revision the message
 * recorded. A message's items share one budget, the inline limit (8,000 tokens, or a fifth of a
 * smaller window, in the model's own tokens): whole while that lasts, else a summary, else a
 * compact reference for the read tools to page (`attachedElements`).
 */
const libraryAttachmentsStage = sync("library-attachments", (assembly) => {
  const projected = need(assembly, "projected")
  if (!projected.some(({ entry }) => entry.library?.length)) return
  const count = assembly.countText ?? estimateTokens
  const limit = inlineLimit(assemblyBudget(assembly).maximum)
  assembly.projected = projected.map((message) =>
    message.entry.library?.length
      ? { ...message, libraryText: attachedElements(message.entry.library, count, limit).join("\n") }
      : message
  )
})

/** The shown map's name and nothing of what is on it: the reminder that a scene has one. */
const shownMap = (boards: ChatState["boards"]): string => {
  const name = boards?.list.find((board) => board.id === boards.active)?.name
  if (name === undefined) return ""
  const text = name.replace(/\s+/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  return `<story_map>The player sees the map “${text}”. Its state is in read_board.</story_map>`
}

/**
 * Tail working context for story chats (spec/AGENTIC-RP.md §4.3, §5.2): active branch-causal
 * pinned references (`<working_context>`) and any read-only reference folder manifest, prepended
 * to the volatile end-of-request tail so history KV-cache prefixes are never invalidated.
 */
const workingContextStage = sync("working-context", (assembly) => {
  if (assembly.request.summarizing || assembly.request.agent?.workshop) return
  const state = need(assembly, "state")
  const pins = state.workingPins ?? []
  const manifest = assembly.request.agent?.referenceManifest?.trim() ?? ""
  const assetsManifest = assembly.request.agent?.assetsManifest?.trim() ?? ""
  const writtenReasoning = assembly.request.agent?.writtenReasoning?.trim() ?? ""
  const map = assembly.request.agent?.namesMap ? shownMap(state.boards) : ""
  if (pins.length === 0 && !manifest && !assetsManifest && !map && !writtenReasoning) return
  const previous = assembly.renderEndOfRequest
  assembly.renderEndOfRequest = () => {
    const end = previous?.()
    const env = need(assembly, "macros")
    const count = assembly.countText ?? estimateTokens
    const currentDepth = (assembly.history?.length ?? 0) + 1
    const extras: Array<{ readonly text: string; readonly piece: number }> = []
    if (manifest) {
      const piece = env.verbatim("story:reference-folder", { kind: "assembler", what: "Reference folder" }, manifest)
      extras.push({ text: manifest, piece })
    }
    if (assetsManifest) {
      const piece = env.verbatim(
        "story:visual-assets",
        { kind: "assembler", what: "Story visual assets" },
        assetsManifest
      )
      extras.push({ text: assetsManifest, piece })
    }
    if (map) {
      const piece = env.verbatim("story:map", { kind: "assembler", what: "Shown map" }, map)
      extras.push({ text: map, piece })
    }
    if (pins.length > 0) {
      const budget = assembly.request.agent?.workingBudget ?? state.workingBudget ?? DEFAULT_WORKING_BUDGET
      const rendered = formatWorkingContext(pins, budget, currentDepth, count)
      const piece = env.verbatim("story:working-context", { kind: "assembler", what: "Working context" }, rendered)
      extras.push({ text: rendered, piece })
    }
    if (writtenReasoning) {
      const wrapped = `<writer_reasoning>\n${writtenReasoning}\n</writer_reasoning>`
      const piece = env.verbatim("story:writer-reasoning", { kind: "assembler", what: "Writer reasoning" }, wrapped)
      extras.push({ text: wrapped, piece })
    }
    if (extras.length === 0) return end
    return {
      role: "user",
      content: [...extras.map((e) => e.text), end?.content].filter(Boolean).join("\n\n"),
      pieces: [...extras.map((e) => e.piece), ...(end?.pieces ?? [])],
      kind: "volatile"
    }
  }
})

/** Workshop text has its own registered stage and inspector piece, after end-of-request. */
const workshopInstructionsStage = sync("workshop-instructions", (assembly) => {
  if (!assembly.request.agent?.workshop || assembly.request.summarizing) return
  const previous = assembly.renderEndOfRequest
  assembly.renderEndOfRequest = () => {
    const end = previous?.()
    const env = need(assembly, "macros")
    // Volatile turn notes (direct callers without persisted turn_reminders).
    const own = (assembly.request.agent!.turnNotes ?? []).map((line, i) => ({
      text: line,
      piece: env.verbatim(`workshop:turn-note:${i}`, { kind: "assembler", what: "Turn note" }, line)
    }))
    if (own.length === 0) return end
    return {
      role: "user",
      content: [end?.content, ...own.map((o) => o.text)].filter(Boolean).join("\n"),
      pieces: [...(end?.pieces ?? []), ...own.map((o) => o.piece)],
      kind: "volatile"
    }
  }
})

/** Squashing and post-processing, as ST does them before sending (ARCHITECTURE §15). */
const messagesStage = sync("messages", (assembly) => {
  const doc = need(assembly, "preset").doc
  // An empty skipped note still marks the next sent message as the potential boundary.
  const workshop =
    assembly.request.agent?.workshop &&
    (!assembly.request.summarizing || assembly.request.summaryJob?.withPreset !== false)
  let barrier = false
  // After the first place pinned lore can go, the prefix holds only until the history's start moves.
  let pinned = false
  let messages: Array<StMessage & { readonly fromHistory?: boolean }> = need(assembly, "composition").messages.map(
    (message) => {
      if (message.kind === "volatile" || message.pieces.some(need(assembly, "macros").isVolatile)) barrier = true
      if (message.kind === "pinned") pinned = true
      const summary = message.pieces.some((p) => hasSummary(assembly, p))
      return {
        ...message,
        ...(message.kind === "history" ? { fromHistory: true } : {}),
        ...(workshop
          ? { kind: summary ? ("summary" as const) : message.kind === "pinned" ? ("prefix" as const) : message.kind }
          : barrier
            ? { kind: "volatile" as const }
            : pinned && message.kind !== "history"
              ? { kind: "pinned" as const }
              : summary
                ? { kind: "summary" as const }
                : {}),
        summary
      }
    }
  )
  messages = messages.filter(
    (m) => m.content || m.workshopHistory?.length || m.preAssistantReminder || m.ephemeralTailReminder
  )
  const thinking = resolvedThinking(assembly)
  const useAnthropicClearAt =
    !assembly.request.summarizing &&
    !assembly.prefill &&
    doc.postprocess !== "single" &&
    supportsAnthropicClearAt(assembly.model)
  const useOpenAIEphemeral =
    !assembly.request.summarizing &&
    !assembly.prefill &&
    doc.postprocess !== "single" &&
    supportsOpenAIEphemeralInstructions(assembly.model)
  const useNativeEphemeralTail = useAnthropicClearAt || useOpenAIEphemeral
  const replayAnthropicClearAt =
    supportsAnthropicClearAt(assembly.model) && thinking.mode !== "off" && doc.postprocess !== "single"
  const isDownstreamStage =
    assembly.request.agent?.stageKind === "stage" &&
    (assembly.request.agent.stagePosition === "downstream" ||
      assembly.request.agent.stagePosition === "background_post")
  const isPersistentStage = thinking.continuity === "persistent"
  const expandPreReminder = (m: StMessage): Array<StMessage> => {
    const pre: Array<StMessage> = m.preAssistantReminder
      ? [
          {
            role: "user",
            content: m.preAssistantReminder.content,
            pieces: [
              m.preAssistantReminder.piece,
              ...(assembly.request.summarizing && assembly.agentScope ? m.pieces : [])
            ],
            kind: "history",
            separateReminder: true
          }
        ]
      : []
    const clearedTail: Array<StMessage> =
      replayAnthropicClearAt && m.ephemeralTailReminder
        ? [
            {
              role: "system",
              content: m.ephemeralTailReminder.content,
              pieces: [m.ephemeralTailReminder.piece],
              kind: "history",
              clearAt: "next_user_message"
            }
          ]
        : []
    if (m.workshopHistory?.length) {
      const stageReplyMsg: Array<StMessage> =
        m.stageStoryReply && m.content.trim()
          ? [
              {
                role: "user",
                content: `<story_reply>\n${m.content}\n</story_reply>`,
                pieces: m.pieces,
                kind: "history",
                separateReminder: true
              }
            ]
          : []
      const traceMsgs = m.workshopHistory.map((workshopMessage): StMessage => ({
        role: workshopMessage.role === "assistant" ? "assistant" : "user",
        content:
          assembly.request.summarizing && assembly.agentScope && !assembly.request.summaryJob?.workshopTools?.length
            ? stageTranscriptText(workshopMessage)
            : workshopMessageText(workshopMessage),
        pieces: m.pieces,
        kind: "history",
        ...(assembly.request.summarizing && assembly.agentScope && !assembly.request.summaryJob?.workshopTools?.length
          ? {}
          : { workshopMessage })
      }))
      // Downstream/post persistent stages receive the completed Writer prose BEFORE running;
      // upstream persistent stages run BEFORE Writer so they see `<story_reply>` AFTER their trace.
      return isDownstreamStage
        ? [...stageReplyMsg, ...pre, ...clearedTail, ...traceMsgs]
        : [...pre, ...clearedTail, ...traceMsgs, ...stageReplyMsg]
    }
    return [...pre, ...clearedTail, m]
  }
  // On providers supporting native ephemeral tails (Anthropic 4.8/5.x `clear_at` or OpenAI
  // GPT-6.2+ top-level `instructions`), extract trailing post-history volatile messages BEFORE
  // `postProcess` so volatile lore/tail notes/post-history instructions never mutate `U_T`.
  // Never extract actual chat history messages even when an earlier sliding note (`depth > 0`)
  // or conditional prefix note set `barrier = true` and marked later messages `"volatile"`.
  const trailingVolatile: Array<StMessage> = []
  if (useNativeEphemeralTail) {
    const lastHistory = messages.findLastIndex((m) => m.fromHistory)
    const lastStable = Math.max(
      lastHistory,
      messages.findLastIndex((m) => m.kind !== "volatile")
    )
    if (lastHistory >= 0 && lastStable < messages.length - 1) {
      const tailSlice = messages.slice(lastStable + 1)
      const allExtractable = tailSlice.every(
        (m) =>
          m.kind === "volatile" &&
          !m.fromHistory &&
          !m.images?.length &&
          !m.workshopHistory?.length &&
          !m.preAssistantReminder &&
          !m.ephemeralTailReminder &&
          !m.separateReminder
      )
      if (allExtractable) {
        trailingVolatile.push(...tailSlice)
        messages = messages.slice(0, lastStable + 1)
      }
    }
  }
  if (workshop) {
    const prefix = messages.filter((m) => m.kind === "prefix")
    messages = [
      ...(doc.squash ? squash(prefix) : prefix),
      ...messages.filter((m) => m.kind === "summary"),
      ...messages.filter((m) => m.kind === "history").flatMap(expandPreReminder),
      ...messages.filter((m) => m.kind === "volatile")
    ]
  } else {
    messages = messages.flatMap((m) =>
      m.preAssistantReminder || m.ephemeralTailReminder || m.workshopHistory?.length ? expandPreReminder(m) : [m]
    )
    if (doc.squash) messages = squash(messages)
    messages = postProcess(messages, doc.postprocess, need(assembly, "postNames"))
  }
  // Emit persisted reply-bound reminders (`stage_handoff`, `turn_cue`) and any user-bound
  // reminders when there is no trailing user message right before the volatile end-of-request tail
  // so Turn T's `user` anchor matches Turn T+1's `expandPreReminder` byte-for-byte.
  if (!assembly.request.summarizing) {
    const lastProjectedIsUser =
      (assembly.projected?.length ?? 0) > 0 &&
      assembly.projected!.at(-1)!.role === "user" &&
      !assembly.projected!.at(-1)!.system
    const extraAssistantReminders = assembly.request.agent?.pendingReminders ?? []
    const persistedTailReminders = [
      ...(assembly.pendingPersistReminders ?? []).filter(
        (r) => r.kind !== "ephemeral_tail" && (REPLY_BOUND_REMINDERS.has(r.kind) || !lastProjectedIsUser)
      ),
      ...extraAssistantReminders
    ]
    if (persistedTailReminders.length > 0) {
      const text = formatReminders(persistedTailReminders)
      const piece = need(assembly, "macros").verbatim(
        "append-only:pending-reminders",
        { kind: "assembler", what: "Turn reminders" },
        text
      )
      messages.push({ role: "user", content: text, pieces: [piece], kind: "history", separateReminder: true })
    }
  }
  // DESIGN §2.2 requires one separate final user message, even in merging/single modes.
  const end = assembly.request.summarizing ? undefined : assembly.endOfRequest
  // Continue without a prefill (owner, 2026-10-31): the reply so far, the model's own message,
  // then the instruction to write only what follows it.
  const continuation = assembly.continuation
  if (continuation)
    messages.push({ role: "assistant", content: continuation.text, pieces: [continuation.piece], kind: "volatile" })
  const writtenReply = assembly.request.agent?.writtenReply
  if (writtenReply) {
    const formattedWritten =
      isDownstreamStage && isPersistentStage ? `<story_reply>\n${writtenReply}\n</story_reply>` : writtenReply
    const piece = need(assembly, "macros").verbatim(
      "story:written-reply",
      { kind: "assembler", what: "Written reply" },
      formattedWritten
    )
    messages.push(
      isDownstreamStage && isPersistentStage
        ? { role: "user", content: formattedWritten, pieces: [piece], kind: "volatile", separateReminder: true }
        : { role: "assistant", content: formattedWritten, pieces: [piece], kind: "volatile" }
    )
  }
  const ephemeralCandidates = [...trailingVolatile, ...(end ? [end] : [])]
  const ephemeralText = ephemeralCandidates
    .map((m) => m.content.trim())
    .filter(Boolean)
    .join("\n\n")
  const ephemeralPieces = ephemeralCandidates.flatMap((m) => m.pieces)
  if (useOpenAIEphemeral && ephemeralText) {
    assembly.ephemeralTail = ephemeralText
    assembly.ephemeralTailPieces = ephemeralPieces
    assembly.endsWithEnd = false
  } else if (useAnthropicClearAt && ephemeralText && messages.at(-1)?.role === "user") {
    messages.push({
      role: "system",
      content: ephemeralText,
      pieces: ephemeralPieces,
      kind: "volatile",
      clearAt: "next_user_message"
    })
    // Persist the cleared tail on the reply version when thinking preservation is active so
    // Turn T+1 replays the exact cleared block required by Anthropic's signature check (0 billed tokens).
    if (thinking.mode !== "off") {
      const pending = (assembly.pendingPersistReminders ??= [])
      if (!pending.some((r) => r.kind === "ephemeral_tail")) {
        pending.push({
          kind: "ephemeral_tail",
          dedupeKey: "ephemeral_tail",
          title: "Ephemeral tail",
          content: ephemeralText,
          metaJson: reminderMeta(assembly)
        })
      }
    }
    assembly.endsWithEnd = false
  } else {
    if (trailingVolatile.length > 0) messages.push(...trailingVolatile)
    if (end) messages.push({ ...end, kind: "volatile" })
    assembly.endsWithEnd = !!end
  }
  // The only fallback (DESIGN §2.2): without an end-of-request message, a request that would end
  // on an assistant message, with no prefill to continue it, asks for the speaker's message (or,
  // continuing, for the rest of it). Decided on the whole final request, including trailing system prompts.
  if (
    !end &&
    !assembly.ephemeralTail &&
    !assembly.request.summarizing &&
    !assembly.prefill &&
    messages.at(-1)?.role === "assistant"
  ) {
    const env = need(assembly, "macros")
    const piece = continuation
      ? env.piece(
          "assembler:last-turn",
          { kind: "assembler", what: "end of request fallback: continue the reply" },
          CONTINUE_TEXT
        )
      : env.piece(
          "assembler:last-turn",
          { kind: "assembler", what: "end of request fallback: who writes next" },
          FALLBACK_TEXT
        )
    messages.push({ role: "user", content: env.text(piece), pieces: [piece], kind: "volatile" })
    assembly.endsWithEnd = true
  }
  assembly.messages = messages.map(({ role, content, name, clearAt, pieces, kind, workshopMessage }) => ({
    role,
    content,
    ...(name !== undefined ? { name } : {}),
    ...(clearAt !== undefined ? { clearAt } : {}),
    pieces,
    kind,
    ...(workshopMessage ? { workshopMessage } : {})
  }))
})

/** The provider-neutral request, and which message each piece ended up in. */
const requestStage = sync("request", (assembly) => {
  const doc = need(assembly, "preset").doc
  const messages = need(assembly, "messages")
  const s = doc.samplers
  const firstSummary = messages.findIndex((m) => m.pieces.some((p) => hasSummary(assembly, p)))
  const imagesOf = messageImagesOf(assembly)
  if ((assembly.lcm?.summaries.some((s) => s.content !== "") || assembly.lcmFailures?.length) && firstSummary < 0)
    throw new AssemblyFailed({
      reason: "invalid_document",
      message: "This preset has no enabled placement for its summaries."
    })
  const workshop = assembly.request.agent?.workshop && !assembly.request.summarizing
  const liveWorkshopPrefix =
    Boolean(assembly.request.agent?.workshop) &&
    (!assembly.request.summarizing || assembly.request.summaryJob?.withPreset !== false)
  assembly.result = {
    ...(workshop ? { workshop: true as const } : {}),
    ...(firstSummary >= 0 ? { summaryStart: firstSummary } : {}),
    messages: limitImageEstimates(
      messages.map(({ role, content, name, clearAt, pieces, kind, workshopMessage }) => {
        // Images the fork took out are left out here, so every limit counts only what's sent.
        const images = workshopMessage ? [] : imagesOf(pieces).map(({ image }) => image)
        return {
          role,
          content,
          ...(workshop ? { kind } : {}),
          ...(workshopMessage ? { workshopMessage } : {}),
          ...(name ? { name } : {}),
          ...(clearAt !== undefined ? { clearAt } : {}),
          ...(images.length ? { images } : {})
        }
      }),
      assembly.model?.maxImages ?? DEFAULT_MAX_IMAGES
    ),
    ...(assembly.ephemeralTail ? { ephemeralTail: assembly.ephemeralTail } : {}),
    prefill: assembly.prefill ?? null,
    ...(assembly.replyPrefix ? { replyPrefix: assembly.replyPrefix } : {}),
    ...(assembly.continuation ? { continuation: { join: assembly.continuation.join } } : {}),
    samplers: {
      temperature: s.temperature,
      frequency_penalty: s.frequency_penalty,
      presence_penalty: s.presence_penalty,
      top_p: s.top_p,
      top_k: s.top_k,
      top_a: s.top_a,
      min_p: s.min_p,
      repetition_penalty: s.repetition_penalty,
      max_tokens: s.openai_max_tokens,
      seed: s.seed
    },
    ...(messages.some((m) => m.kind === "pinned")
      ? { pinnedStart: messages.findIndex((m) => m.kind === "pinned") }
      : {}),
    useSystemPrompt: liveWorkshopPrefix || doc.use_sysprompt,
    breakpoints: assembly.breakpoints ?? [],
    ...(assembly.cacheHistoryCandidate ? { cacheHistoryCandidate: assembly.cacheHistoryCandidate } : {}),
    names: assembly.postNames ?? { user: "", char: "", group: [] },
    ...(assembly.endsWithEnd ? { endMessage: true as const } : {})
  }
  const imageCount = assembly.result.messages.reduce(
    (n, m) => n + (m.images?.length ?? 0) + (assembly.model?.vision === false ? 0 : traceImages(m)),
    0
  )
  if (imageCount && assembly.model?.vision === false)
    assembly.issues.push({
      kind: "images_unsupported",
      message: "This model cannot see images. Choose a vision model before replying."
    })
  if (imageCount > (assembly.model?.maxImages ?? DEFAULT_MAX_IMAGES))
    assembly.issues.push({
      kind: "images_limited",
      message:
        (assembly.model?.maxImages ?? DEFAULT_MAX_IMAGES) === 1
          ? "Only the last image will be sent."
          : `Only the last ${assembly.model?.maxImages ?? DEFAULT_MAX_IMAGES} images will be sent.`
    })
  const mark = (piece: number, i: number) => {
    const record = assembly.pieces[piece]!
    for (const id of record.reminderNotes ?? []) (assembly.noteInputs ??= new Set<string>()).add(id)
    if (!record.messages.includes(i)) record.messages.push(i)
    for (const part of record.parts ?? []) mark(part, i)
  }
  messages.forEach((message, i) => {
    for (const piece of message.pieces) mark(piece, i)
  })
  if (assembly.ephemeralTailPieces?.length) {
    const tailIdx = Math.max(0, messages.length - 1)
    for (const piece of assembly.ephemeralTailPieces) mark(piece, tailIdx)
  }
})

/** Free explicit markers beside the one pi-ai puts on the last message (Anthropic's four, less it). */
const EXPLICIT_MARKERS = 3

const breakpointsStage = sync("breakpoints", (assembly) => {
  const previous = previousStart(assembly)
  const moved =
    previous !== null &&
    (assembly.historyMove !== "unchanged" || previous.depth !== need(assembly, "historyStart").depth)
  const messages = need(assembly, "messages")
  const firstHistory = messages.findIndex((m) => m.kind === "history")
  const fromPrompt = (index: number): boolean => {
    const piece = assembly.pieces[index]!
    return ["preset", "card", "note"].includes(piece.source.kind) || (piece.parts?.some(fromPrompt) ?? false)
  }
  const changingPrefix = messages.findIndex(
    (m, i) =>
      (firstHistory < 0 || i < firstHistory) &&
      m.pieces.some((p) => fromPrompt(p) && (m.kind === "volatile" || assembly.macros?.isChanging(p)))
  )
  if (changingPrefix >= 0)
    assembly.issues.push({
      kind: "cache_breakpoints",
      message: "A prefix prompt can change between replies. A change prevents cache reuse from that prompt onward."
    })
  const exact = assembly.model?.cacheBreakpoints === "explicit" && assembly.model.cacheLayout?.lookback === false
  const digests = exact ? cachePrefixDigests(messages) : []
  // In a separate context, each character's request repeats the position of its own last one
  // (spec/CHARACTER-CONTEXT.md §2.3, unit C7): another character's history differs after the
  // first message one of them missed. The whole path's (a shared context, a narrator) stays
  // `cacheHistory`; both are carried forward through every request.
  // Read whole, a separate join's stretch makes a character's history its own from there.
  const viewer =
    assembly.knowledge?.viewer ??
    (assembly.knowledge?.stretch?.ranges?.length || assembly.parallelStretches?.length
      ? (assembly.knowledge?.stretch?.viewer ?? null)
      : null)
  const byView = previous?.state?.cacheHistoryByView
  const previousHistory = viewer === null ? previous?.state?.cacheHistory : byView?.[viewer]
  assembly.breakpoints = placeBreakpoints(
    messages.map((m) => ({
      ...m,
      summary: m.pieces.some((p) => hasSummary(assembly, p)),
      summaryLevel: summaryLevelOf(assembly.pieces, m.pieces)
    })),
    moved,
    assembly.model?.cacheBreakpoints === "explicit"
      ? {
          ...assembly.model.cacheLayout,
          inputOnly: assembly.model.api === "openai-responses",
          previousHistory: previousHistory ? digests.indexOf(previousHistory) : -1
        }
      : {}
  )
  const history = assembly.breakpoints.find((b) => b.reason === "history")
  const start = assembly.historyStart
  if (exact && start?.state) {
    if (history && !assembly.request.summaryJob)
      assembly.cacheHistoryCandidate = { message: history.message, digest: digests[history.message]!, viewer }
    const shared = previous?.state?.cacheHistory
    assembly.historyStart = {
      ...start,
      state: {
        ...start.state,
        ...(shared === undefined ? {} : { cacheHistory: shared }),
        ...(byView === undefined ? {} : { cacheHistoryByView: byView })
      }
    }
  }
  // A provider that can't mark every boundary keeps the first ones; say which it can't keep.
  const dropped = assembly.breakpoints.slice(EXPLICIT_MARKERS)
  if (assembly.model?.cacheBreakpoints === "explicit" && dropped.length)
    assembly.issues.push({
      kind: "cache_breakpoints",
      message: `The provider takes ${EXPLICIT_MARKERS} cache markers here; ${dropped.map((b) => `"${b.reason}"`).join(", ")} ${dropped.length === 1 ? "isn't" : "aren't"} marked.`
    })
})

/**
 * "HTML in older messages sent to the model" (`context.htmlDepth`, spec/HTML-MESSAGES.md §3.6):
 * from depth N on, a message's text after its prompt scripts loses its HTML (`htmlDepthForm`).
 * Its prefix stays cacheable as the scripts' does: a message that will change when it reaches
 * depth N is volatile until then. As written (the default) changes nothing; nor does a summary
 * request, which reads the messages as the scripts leave them.
 */
const htmlDepthStage = sync("context.htmlDepth", (assembly) => {
  const { mode, n } = need(assembly, "mode").htmlDepth
  if (mode === "as_written" || assembly.request.summaryJob) return
  const projected = need(assembly, "projected")
  const scripted = new Map(need(assembly, "scripted"))
  const depthOf = (i: number) => projected.length - 1 - i
  // Templates the history stage didn't run the scripts on run here, as lore scanning does.
  const rest = projected.flatMap((p, i) => (projectedScript(scripted, p)?.depth === depthOf(i) ? [] : [i]))
  const ran = applyScripts(
    assembly,
    need(assembly, "scripts"),
    rest.map((i) => ({
      text: need(assembly, "macros").text(projected[i]!.piece),
      placement: placementOf(projected[i]!.entry, need(assembly, "cast")),
      depth: depthOf(i)
    }))
  )
  rest.forEach((index, i) => scripted.set(projectedScriptKey(projected[index]!), { ...ran[i]!, depth: depthOf(index) }))
  projected.forEach((p, i) => {
    const read = projectedScript(scripted, p)!
    const form = htmlDepthForm(read.text, mode)
    if (form === read.text) return
    scripted.set(projectedScriptKey(p), depthOf(i) >= n ? { ...read, text: form } : { ...read, volatile: true })
  })
  assembly.scripted = scripted
})

/**
 * The speaker's name in a history line's content (`names.label`), where the preset's names
 * behavior adds it: ST's setOpenAIMessages adds "<name>: " to every line, and its cleanUpMessage
 * has already taken a reply's own leading "<name>:" off when it was saved (the default "Show
 * {{char}}: in responses" off). Stored text here keeps what the model wrote, so a line that
 * already starts with exactly "<name>:" keeps it as it is and the request reads as ST's would,
 * with the name once. Every other line is labeled exactly as before. Without this stage the
 * plain label is always added.
 */
const nameLabelStage = sync("names.label", (assembly) => {
  assembly.nameLabel = speakerLabelOnce
})

/**
 * Queues persisted turn cues (`turn_cue`) when thinking preservation is active on consecutive
 * assistant turns or persistent workflow stages so Turn T+1 replays Turn T's exact `user` anchor.
 */
const appendOnlyRemindersStage: AssemblerStage = {
  id: "append-only-reminders",
  run: (assembly) =>
    Effect.sync(() => {
      if (assembly.request.summarizing || assembly.request.rewrite) return assembly
      const thinking = resolvedThinking(assembly)
      if (thinking.mode === "off" && thinking.continuity !== "persistent") return assembly
      const agent = assembly.request.agent
      const pos = agent?.stagePosition
      const split = agent?.splitPhase
      const isDownstreamOrPostBg =
        pos === "downstream" || pos === "background_post" || split === "post" || split === "sidecar"
      const isUpstreamOrPreBg = pos === "upstream" || pos === "background_pre" || split === "prep"
      const cast = need(assembly, "cast")
      const { speaker, personas } = cast
      const doc = need(assembly, "preset").doc
      const target = need(assembly, "target")
      const lastHistoryRole = assembly.projected?.at(-1)?.role
      const trailingReminders =
        assembly.projected?.length && assembly.projected.at(-1)!.role === "user"
          ? (assembly.projected.at(-1)!.entry.reminders ?? [])
          : []
      const pending = (assembly.pendingPersistReminders ??= [])
      if (!isDownstreamOrPostBg && !isUpstreamOrPreBg && !agent?.workshop && thinking.mode !== "off") {
        const turn = continuesWithoutPrefill(assembly)
          ? CONTINUE_NUDGE
          : speaker !== null && personas.includes(speaker)
            ? IMPERSONATION_PROMPT
            : GROUP_NUDGE
        // Only consecutive assistant turns / Continue need a persisted user-role anchor so
        // native ephemeral tail (`clear_at` on Anthropic) always has a preceding `user` turn.
        const needsPersistedCue = lastHistoryRole !== "user" || target.continues !== undefined
        if (needsPersistedCue) {
          const content = doc.prompts.find((p) => p.identifier === turn)?.content ?? ""
          if (content.trim() !== "") {
            const rendered = presetText(assembly, turn, content).text.trim()
            const dedupeKey = `turn_cue:${speaker ?? "next"}`
            if (
              rendered &&
              !trailingReminders.some((r) => r.kind === "turn_cue" && r.dedupeKey === dedupeKey) &&
              !pending.some((r) => r.kind === "turn_cue" && r.dedupeKey === dedupeKey)
            ) {
              pending.push({
                kind: "turn_cue",
                dedupeKey,
                title: "Turn cue",
                content: rendered,
                metaJson: reminderMeta(assembly)
              })
            }
          }
        }
      }
      if (!agent?.workshop && agent?.stageKind === "stage" && thinking.continuity === "persistent") {
        const label = agent.stageName?.trim() || agent.stageId || "stage"
        const dedupeKey = `stage_cue:${agent.stageId ?? label}`
        if (
          !trailingReminders.some((r) => r.kind === "turn_cue" && r.dedupeKey === dedupeKey) &&
          !pending.some((r) => r.kind === "turn_cue" && r.dedupeKey === dedupeKey)
        ) {
          pending.push({
            kind: "turn_cue",
            dedupeKey,
            title: "Stage turn cue",
            content: `Run stage: ${label}.`
          })
        }
      }
      return assembly
    })
}

const builtinStages: ReadonlyArray<AssemblerStage> = [
  pathStage,
  stateStage,
  castStage,
  modelStage,
  presetStage,
  notesStage,
  modeStage,
  lorebooksStage,
  knowledgeStage,
  lcmStage,
  macrosStage,
  scriptsStage,
  {
    id: "text-tokens",
    run: (assembly) =>
      Effect.gen(function* () {
        assembly.countText = yield* prepareTextTokens(
          assembly.request.textCounters?.list() ?? [],
          assembly.model ?? null
        )
        return assembly
      })
  },
  historyStage,
  replySectionsStage,
  resolveStage,
  sync("workshop-step-summaries", (assembly) => {
    const summaries = assembly.request.agent?.stepSummaries
    if (!summaries) return
    const env = need(assembly, "macros")
    const scripted = new Map(need(assembly, "scripted"))
    assembly.resolved = need(assembly, "resolved").map(({ entry, piece }) => {
      const line = summaries[entry.versionId]
      if (!line) return { entry, piece }
      const previous = scripted.get(entry.versionId)
      if (previous) scripted.set(entry.versionId, { ...previous, text: `${previous.text}\n${line}` })
      return {
        entry,
        piece: env.verbatim(
          `workshop-steps:${entry.versionId}`,
          {
            kind: "message",
            slot: entry.slotId,
            version: entry.versionId
          },
          `${env.text(piece)}\n${line}`
        )
      }
    })
    assembly.scripted = scripted
  }),
  attachmentsStage,
  imageTokensStage,
  rolesStage,
  mergeLayoutStage,
  gapLinesStage,
  noteGateStage,
  replacementsStage,
  libraryAttachmentsStage,
  loreScanStage,
  loreActivationStage,
  htmlDepthStage,
  appendOnlyRemindersStage,
  endOfRequestStage,
  workingContextStage,
  nameLabelStage,
  workshopInstructionsStage,
  composeStage,
  messagesStage,
  breakpointsStage,
  requestStage,
  imagesStage,
  reasoningReplayStage()
]

export const registerBuiltinStages = (registry: StageRegistry): Effect.Effect<void, never, Scope.Scope> =>
  Effect.forEach(builtinStages, (stage) => registry.register(stage), { discard: true })
