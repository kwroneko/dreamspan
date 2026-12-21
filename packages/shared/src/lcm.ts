import { ContextDisplay, InspectedRequest } from "./inspectorApi.ts"
import { LlmRequest } from "./usage.ts"
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { ChatId, EntityId, ForkId, SlotId, VersionId } from "./chat.ts"
import { TextTooLong } from "./composerApi.ts"
import { ObservedDeletion, Draft, DraftHistoryPolicy, DraftRestore, DraftState } from "./drafts.ts"
import { NotFound, ServerError, StaleWrite } from "./errors.ts"
import { idSchema } from "./id.ts"
import {
  AgentSummarizer,
  CompactionMode,
  ContextLcmChange,
  LcmDefaults,
  LcmSettings,
  LcmStageId,
  LcmWhen,
  ModelChoice,
  SummaryPreset
} from "./lcmSettings.ts"
import { RefId } from "./library.ts"
import { ConnectionId, ModelId } from "./providers.ts"

export const SummaryId = idSchema("SummaryId", "summaries")
export const SummaryRevisionId = idSchema("SummaryRevisionId", "summary_revisions")
export const SummaryInput = Schema.Struct({
  slotId: SlotId,
  versionId: Schema.NullOr(VersionId),
  amendCount: Schema.Int
})
export const SummaryChild = Schema.Struct({ summaryId: SummaryId, revisionId: SummaryRevisionId })
export class Summary extends Schema.Class<Summary>("Summary")({
  id: SummaryId,
  chatId: ChatId,
  level: Schema.Int,
  firstSlotId: SlotId,
  lastSlotId: SlotId,
  from: Schema.Int,
  to: Schema.Int,
  slotCount: Schema.Int,
  revisionNumber: Schema.Int,
  revisionId: SummaryRevisionId,
  rolloutId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  content: Schema.String,
  tokens: Schema.Int,
  /** What it compacted, in tokens: its messages (level 1) or its parts. Absent where unknown. */
  inputTokens: Schema.optionalKey(Schema.Int),
  origin: Schema.Literals(["generated", "user", "changeset", "imported"]),
  status: Schema.Literals(["complete", "truncated", "superseded", "failed"]),
  error: Schema.NullOr(Schema.String),
  batchId: Schema.NullOr(Schema.String),
  rowVersion: Schema.Int,
  fresh: Schema.Boolean,
  inputs: Schema.Array(SummaryInput),
  children: Schema.Array(SummaryChild),
  /** A separate context's own summary (spec/CHARACTER-CONTEXT.md §2.3): its character's identities. Absent: the whole path. */
  audience: Schema.optionalKey(Schema.Array(Schema.String))
}) {}
const SummaryStatus = Schema.Literals(["complete", "truncated", "superseded", "failed"])
const SummaryOrigin = Schema.Literals(["generated", "user", "changeset", "imported"])

/**
 * A summary as the UI lists it: where it sits (`from`..`to` are message numbers on the
 * path, one-based), its state, and whether the user asked for it to be done again with the
 * next reply. `content` is null in coverage reads, which only draw bars.
 */
export const LcmSummary = Schema.Struct({
  id: SummaryId,
  level: Schema.Int,
  firstSlotId: SlotId,
  lastSlotId: SlotId,
  from: Schema.Int,
  to: Schema.Int,
  slotCount: Schema.Int,
  status: SummaryStatus,
  error: Schema.NullOr(Schema.String),
  fresh: Schema.Boolean,
  tokens: Schema.Int,
  /** What it compacted, in tokens: its messages (level 1) or its parts. Absent where unknown. */
  inputTokens: Schema.optionalKey(Schema.Int),
  origin: SummaryOrigin,
  revisionNumber: Schema.Int,
  /** The summary whichever swipe it shows: its swipe group's first row (spec/LCM-SWIPES.md §3.1). */
  groupId: SummaryId,
  /** The swipe it shows, one-based, and how many it has: "2/3". */
  swipeNumber: Schema.Int,
  swipeCount: Schema.Int,
  rowVersion: Schema.Int,
  revisionId: SummaryRevisionId,
  /**
   * It is being written again in this branch, queued (`pending`) or running (`processing`): a
   * live job over its level, range and view, a new swipe of it or, for a failed one, its retry.
   * Absent: none.
   */
  writing: Schema.optionalKey(Schema.Literals(["pending", "processing"])),
  resolved: Schema.optionalKey(Schema.Boolean),
  content: Schema.NullOr(Schema.String),
  /** The summaries this one condenses, in order; empty at level 1. */
  children: Schema.Array(SummaryId),
  /** A separate context's own summary: the identities of the character it was written for. Absent: shared. */
  audience: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * In a persistent agent's list: a summary the agent has from the chat (spec/PERSISTENT-AGENTS.md
   * §3), its edits there the agent's only. Absent: the agent's own, or Main's list.
   */
  inherited: Schema.optionalKey(Schema.Boolean)
})
export type LcmSummary = typeof LcmSummary.Type

/** Work on the path that hasn't produced a summary: queued, running, or given up on. */
export const LcmJob = Schema.Struct({
  id: Schema.String,
  level: Schema.Int,
  from: Schema.Int,
  to: Schema.Int,
  firstSlotId: SlotId,
  status: Schema.Literals(["pending", "processing", "failed"]),
  error: Schema.NullOr(Schema.String),
  /** A failed job tried again (Retry), the retry queued or running in this branch, as `LcmSummary.writing`. */
  writing: Schema.optionalKey(Schema.Literals(["pending", "processing"])),
  /** A separate context's own work: its character's identities, as `LcmSummary.audience`. Absent: shared. */
  audience: Schema.optionalKey(Schema.Array(Schema.String))
})
export type LcmJob = typeof LcmJob.Type

/** Read-only markers in one selected attempt. An empty preview denotes opaque content. */
export const TurnCompaction = Schema.Struct({
  slotId: SlotId,
  versionId: VersionId,
  rolloutId: Schema.String,
  number: Schema.Int,
  events: Schema.Array(Schema.Struct({ id: Schema.String, preview: Schema.String }))
})
export type TurnCompaction = typeof TurnCompaction.Type

/**
 * What stands in for older history on the path to a leaf (DESIGN §8): the layer in use,
 * in path order; failed summaries and jobs on the path; and the cursor, the last message the
 * layer covers: its slot, its position on the fork's display path (spec/MESSAGE-INSERT.md §3.4)
 * and its depth (-1: none). Summaries' and jobs' `from` and `to` are one-based positions.
 */
export class LcmState extends Schema.Class<LcmState>("LcmState")({
  chatId: ChatId,
  leafSlotId: SlotId,
  enabled: Schema.Boolean,
  layer: Schema.Array(LcmSummary),
  /** Status only. No private ranges, prompts, model output or errors cross tabs. */
  agentWork: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        stageId: Schema.String,
        active: Schema.Boolean,
        failed: Schema.Boolean
      })
    )
  ),
  /** Partial story turns never participate in layer substitution or cursor movement. */
  turnCompactions: Schema.optionalKey(Schema.Array(TurnCompaction)),
  /** Workshop in-run summaries on this path; read-only, originals remain in the run inspector. */
  runSummaries: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        from: Schema.Int,
        through: Schema.Int,
        content: Schema.String,
        model: Schema.optionalKey(Schema.String)
      })
    )
  ),
  failed: Schema.Array(LcmSummary),
  jobs: Schema.Array(LcmJob),
  cursorDepth: Schema.Int,
  cursorSlotId: Schema.optionalKey(Schema.NullOr(SlotId)),
  /** The cursor's position on the display path; its depth in a fork without insertions. */
  cursorPosition: Schema.optionalKey(Schema.Int),
  /**
   * A join that kept each character to its own thread is on the path (spec/THREADS.md §7.3,
   * TH7): in a chat with one shared context, characters that missed part of it have summaries
   * of their own, so "Summaries of" offers them. Absent: none.
   */
  stretchViews: Schema.optionalKey(Schema.Boolean)
}) {}

/** Every summary on the path overlapping a range of message depths, for the coverage rail. */
export class LcmCoverage extends Schema.Class<LcmCoverage>("LcmCoverage")({
  leafSlotId: SlotId,
  summaries: Schema.Array(LcmSummary)
}) {}

export const SummaryRevision = Schema.Struct({
  id: SummaryRevisionId,
  number: Schema.Int,
  origin: SummaryOrigin,
  tokens: Schema.Int,
  content: Schema.String,
  createdAt: Schema.Number,
  selected: Schema.Boolean,
  rolloutId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  requests: Schema.optionalKey(Schema.Array(LlmRequest))
})
export type SummaryRevision = typeof SummaryRevision.Type

/**
 * One swipe of a summary as a fork shows it (spec/LCM-SWIPES.md §7): `id` is the text shown for
 * it there (the swipe, or its amendment), `swipeId` the swipe itself, `summaryId` the row it is
 * on, whose figures it has (`inputTokens`: what that row compacted).
 */
export const SummarySwipe = Schema.Struct({
  id: SummaryRevisionId,
  swipeId: SummaryRevisionId,
  summaryId: SummaryId,
  number: Schema.Int,
  origin: SummaryOrigin,
  tokens: Schema.Int,
  inputTokens: Schema.optionalKey(Schema.Int),
  content: Schema.String,
  createdAt: Schema.Number,
  selected: Schema.Boolean,
  /** Its text was changed after it was written (an edit of the user's swipe, Search and replace). */
  amended: Schema.Boolean,
  rolloutId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  requests: Schema.optionalKey(Schema.Array(LlmRequest))
})
export type SummarySwipe = typeof SummarySwipe.Type

/** What is asked to be done again: a summary (stale, edited, failed) or a job that failed. */
export const RerunTarget = Schema.Union([
  Schema.TaggedStruct("Summary", { summaryId: SummaryId }),
  Schema.TaggedStruct("Job", { jobId: Schema.String })
])
export type RerunTarget = typeof RerunTarget.Type

/**
 * What summarizing a chat's older history will take, by the formula in spec/LCM.md §2.11:
 * counts of what is sent and returned. The money comes from the summarizer's cost formulas,
 * which only the main thread has (`BackfillEstimate`).
 */
export const BackfillCounts = Schema.Struct({
  /** Approval is specific to the measured workflow history. Ordinary stories omit this. */
  stageToken: Schema.optionalKey(Schema.String),
  plannedRequests: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        uncachedInput: Schema.Int,
        cachedInput: Schema.Int,
        cacheWrite: Schema.Int,
        output: Schema.Int,
        thinking: Schema.optionalKey(Schema.Int)
      })
    )
  ),
  /** Messages and estimated tokens before the window that no summary covers yet. */
  messages: Schema.Int,
  tokens: Schema.Int,
  /** Level-1 summaries and the condensations over them that the work comes to. */
  l1Jobs: Schema.Int,
  condensations: Schema.Int,
  uncachedInput: Schema.Int,
  cachedInput: Schema.Int,
  cacheWrite: Schema.Int,
  /** Tokens returned, the model's thinking included, as the ledger counts output. */
  output: Schema.Int,
  /** The part of `output` expected to be thinking: absent or 0 for a model that doesn't think. */
  thinking: Schema.optionalKey(Schema.Int),
  /** The thinking is the average measured on this model's recent summaries, not the default share of its room. */
  thinkingMeasured: Schema.optionalKey(Schema.Boolean),
  /** The model has a cache lifetime, so the preset and the summaries so far are counted as cache reads. */
  cached: Schema.Boolean,
  /** The summarizer's model; null when none is chosen, and then nothing can be summarized. */
  model: Schema.NullOr(
    Schema.Struct({ connection: ConnectionId, model: ModelId, name: Schema.String, sharesCache: Schema.Boolean })
  ),
  /** Why nothing can be summarized: no model, or a context too small for two chunks between the window's ends. */
  blocked: Schema.NullOr(Schema.Literals(["no_model", "runway"])),
  /** From the model's recent output speed; null without a history of requests. */
  seconds: Schema.NullOr(Schema.Int),
  /**
   * In a chat set to separate contexts, the characters that get summaries of their own (each
   * missed something), with the part of the totals above that is theirs: the messages they knew
   * after they diverged, and the requests those come to. The shared pass is the rest.
   */
  views: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ entity: EntityId, messages: Schema.Int, l1Jobs: Schema.Int, condensations: Schema.Int })
    )
  )
})
export type BackfillCounts = typeof BackfillCounts.Type

/** Keep the choice through approval, even when both On and Follow enable the agent. */
export const AgentEnable = Schema.Literals(["on", "follow", "followAll"])
export type AgentEnable = typeof AgentEnable.Type

/** The counts, and what they come to through the user's cost formulas; null when none prices this model. */
const HistoryEstimate = Schema.Struct({
  ...BackfillCounts.fields,
  cost: Schema.NullOr(Schema.Struct({ amount: Schema.Number, currency: Schema.String }))
})
/** Main's choice also approves each newly enabled history, at its own rates and limits. */
export const BackfillEstimate = Schema.Struct({
  ...HistoryEstimate.fields,
  agentEnable: Schema.optionalKey(AgentEnable),
  followers: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, ...HistoryEstimate.fields })))
})
export type BackfillEstimate = typeof BackfillEstimate.Type

export class LcmEstimateChanged extends Schema.TaggedError<LcmEstimateChanged>()("LcmEstimateChanged", {
  message: Schema.String,
  estimate: BackfillEstimate
}) {}

const Source = Schema.Literals(["chat", "account", "builtin"])

/** How an agent's (or the Writer's) next compaction runs, and why when the setting asked for another way. */
export const CompactionMethod = Schema.Struct({
  method: Schema.Literals(["native", "lcm", "off"]),
  reason: Schema.Literals(["disabled", "chosen", "thinking_on", "thinking_off", "unsupported", "no_model"])
})
export type CompactionMethod = typeof CompactionMethod.Type

/** One persistent agent of the branch's workflow, and the settings it has of its own. */
export const LcmAgent = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The `LcmField`s (and `summarizer`) it sets over Main's; empty: it follows Main throughout. */
  customized: Schema.Array(Schema.String)
})
export type LcmAgent = typeof LcmAgent.Type
const Pair = Schema.Struct({ target: Schema.Int, maximum: Schema.Int, clamped: Schema.Boolean })

/** A chat's summarization settings (DESIGN §8): what it stores, what applies, and how that fits the model. */
export const LcmSettingsView = Schema.Struct({
  /** The chat's own `lcm.settings`; null for a chat from before they existed. */
  stored: Schema.NullOr(LcmSettings),
  /** What applies, each field from the chat, the account default or the built-in. */
  resolved: Schema.Struct({
    enabled: Schema.Boolean,
    providerCompaction: CompactionMode,
    withPreset: SummaryPreset,
    preset: Schema.NullOr(RefId),
    withNotes: Schema.Boolean,
    tail: Schema.NullOr(Schema.String),
    recentTarget: Schema.Int,
    recentMax: Schema.Int,
    layerTarget: Schema.Int,
    layerMax: Schema.Int,
    when: LcmWhen,
    style: Schema.String,
    leafInput: Schema.NullOr(Schema.Int),
    backlogInput: Schema.Int,
    leafTarget: Schema.Int,
    from: Schema.Record(Schema.String, Source)
  }),
  /** The account default, for "Reset to account default". */
  account: Schema.NullOr(LcmDefaults),
  /**
   * The pairs as assembly uses them, scaled to what the model leaves, the chunk, and the chunk for
   * older history fitted to the summary model with the summary length it asks for; null without a model.
   */
  fitted: Schema.NullOr(
    Schema.Struct({
      recent: Pair,
      layer: Pair,
      chunk: Schema.Int,
      backlog: Schema.Struct({ chunk: Schema.Int, length: Schema.Int, clamped: Schema.Boolean })
    })
  ),
  /** The model's room: its context, the fixed part (preset, cards, notes) and the reply reserve. */
  room: Schema.NullOr(Schema.Struct({ context: Schema.Int, fixed: Schema.Int, reply: Schema.Int })),
  /** The current figures of the next context: recent messages kept as written and the summary block. */
  now: Schema.NullOr(Schema.Struct({ recent: Schema.Int, layer: Schema.Int })),
  /** One sentence per setting that doesn't fit, under the field it is about. */
  fit: Schema.Array(
    Schema.Struct({
      field: Schema.Literals(["recentMax", "recentTarget", "layerMax", "layerTarget", "leafInput", "summaryModel"]),
      message: Schema.String
    })
  ),
  /** The branch's persistent agents, in workflow order; absent: none, only the Writer has history. */
  agents: Schema.optionalKey(Schema.Array(LcmAgent)),
  /** How the next compaction runs here: the setting, the thinking kept and the model's support together. */
  compaction: Schema.optionalKey(CompactionMethod),
  /** For a persistent agent (`stageId`): `resolved` above is its own; this is Main's, which it follows. */
  stage: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      workflow: Schema.String,
      name: Schema.String,
      customized: Schema.Array(Schema.String),
      /** Main's resolved values, before anything of the agent's. */
      main: Schema.Record(Schema.String, Schema.Unknown),
      /** The agent's own choice of summary model; null: it follows Main's. */
      summarizer: Schema.NullOr(AgentSummarizer),
      /** The model the agent answers with, and the one its summaries are written with. */
      model: Schema.NullOr(ModelChoice),
      summaryModel: Schema.NullOr(ModelChoice)
    })
  )
})
export type LcmSettingsView = typeof LcmSettingsView.Type

/** A summary style registered on the server: what "Written as" names it and says on hover. */
const SummaryStyleInfo = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.NullOr(Schema.String)
})

/** A change would leave a target at or above its maximum in the chat's own settings. */
export class LcmSettingsInvalid extends Schema.TaggedError<LcmSettingsInvalid>()("LcmSettingsInvalid", {
  message: Schema.String
}) {}

/** An ST summary the chat can adopt as the first level over the run it covers (DESIGN §8.1). */
const ImportedSummaryOffer = Schema.Struct({
  /** Messages 1 to `to`. */
  to: Schema.Int,
  tokens: Schema.Int,
  /** Of those messages, how many are hidden now; adopting shows them, as the summary stands in. */
  hidden: Schema.Int,
  preview: Schema.String
})

const EnableCounts = Schema.Struct({
  ...BackfillCounts.fields,
  agentEnable: Schema.optionalKey(AgentEnable),
  followers: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, ...BackfillCounts.fields })))
})

/** What the reader measures for enabling and for the backfill panel: priced on the main thread. */
export const BackfillBasis = Schema.Struct({
  enabled: Schema.Boolean,
  imported: Schema.NullOr(ImportedSummaryOffer),
  /** The work from the first message (or from the summaries' cursor), with the imported run shown. */
  fromScratch: EnableCounts,
  adopted: Schema.NullOr(EnableCounts),
  /** The chat's imported summary notes switched on at the leaf: enabling switches them off in the same write. */
  summaryNotesOn: Schema.optionalKey(Schema.Array(EntityId))
})
export type BackfillBasis = typeof BackfillBasis.Type

const BackfillState = Schema.Literals(["waiting", "running", "paused", "capped", "done"])

/**
 * A model's prices as its admission bound counts them (`boundRates`): the highest rate per token of
 * input (cache reads and writes included) and of output, and the fee per request, in `currency`.
 * Comparing the rates a backfill was approved at with a request's own tells admission how much
 * dearer the request is than the approved estimate.
 */
export const BoundRates = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  request: Schema.Number,
  currency: Schema.String
})
export type BoundRates = typeof BoundRates.Type

/** What the writer needs of an estimate to hold the work to it: its billed tokens and money, and its jobs. */
export const BackfillApproval = Schema.Struct({
  /** The server rechecks the estimate's history again in the publication transaction. */
  stageToken: Schema.optionalKey(Schema.NullOr(Schema.String)),
  jobs: Schema.Int,
  tokens: Schema.Int,
  cost: Schema.NullOr(Schema.Number),
  currency: Schema.NullOr(Schema.String),
  /** The summarizing model's bound rates when the estimate was priced; null when it has none. */
  rates: Schema.optionalKey(Schema.NullOr(BoundRates))
})
export type BackfillApproval = typeof BackfillApproval.Type

/** A chat's backfill as stored, with what the ledger shows spent against it. */
export const BackfillStatus = Schema.Struct({
  state: BackfillState,
  choice: Schema.Literals(["adopt", "scratch"]),
  startedAt: Schema.Number,
  armed: Schema.Boolean,
  paused: Schema.Boolean,
  capped: Schema.Boolean,
  drive: Schema.Boolean,
  spentTokens: Schema.Int,
  spentCost: Schema.NullOr(Schema.Number),
  capTokens: Schema.Int,
  capCost: Schema.NullOr(Schema.Number),
  currency: Schema.NullOr(Schema.String)
})
export type BackfillStatus = typeof BackfillStatus.Type

/** What the enable dialog shows: the imported summary if one can be adopted, and each choice's estimate. */
export class LcmEnableOffer extends Schema.Class<LcmEnableOffer>("LcmEnableOffer")({
  chatId: ChatId,
  leafSlotId: SlotId,
  enabled: Schema.Boolean,
  imported: Schema.NullOr(ImportedSummaryOffer),
  fromScratch: BackfillEstimate,
  /** What is left after the imported summary stands in for its run; null without an offer. */
  adopted: Schema.NullOr(BackfillEstimate),
  /** The imported summary note is switched on: enabling switches it off (DESIGN §8 [P], Q4). */
  summaryNoteOn: Schema.optionalKey(Schema.Boolean)
}) {}

export const EnableChoice = Schema.Literals(["adopt", "scratch"])
export type EnableChoice = typeof EnableChoice.Type

/**
 * The backfill of a chat that LCM was enabled on (spec/LCM.md §2.11): its state, what was
 * approved and what has been spent against it, and what is left.
 */
export class LcmBackfill extends Schema.Class<LcmBackfill>("LcmBackfill")({
  chatId: ChatId,
  /**
   * waiting: started by the next reply or "Summarize now"; running; paused by the user;
   * capped: spending reached 150% of the estimate and waits for Continue; done.
   */
  state: BackfillState,
  choice: EnableChoice,
  startedAt: Schema.Number,
  /** Billed tokens (input, cache and output) and money the summaries since have used, from the ledger. */
  spentTokens: Schema.Int,
  spentCost: Schema.NullOr(Schema.Number),
  /** Where spending stops until the user continues: 150% of the estimate. */
  capTokens: Schema.Int,
  capCost: Schema.NullOr(Schema.Number),
  currency: Schema.NullOr(Schema.String),
  /** What is left to do now. */
  remaining: BackfillEstimate
}) {}

export const SummaryChange = Schema.Struct({ summary: Summary, recovered: Schema.Int })

/**
 * Text typed into a summary's edit: the draft it was typed into as the client last had it,
 * and the text now. Also what a browser copy replays (`summaries` in `POST /library/drafts`).
 */
export const SummaryDraftSave = Schema.Struct({
  forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
  stageId: Schema.optionalKey(LcmStageId),
  workflow: Schema.optionalKey(Schema.String),
  summaryId: SummaryId,
  observedDeletion: Schema.optionalKey(ObservedDeletion),
  draftId: Schema.NullOr(Schema.String),
  content: Schema.String,
  expectedRowVersion: Schema.NullOr(Schema.Int),
  expectedSession: Schema.NullOr(Schema.Int),
  /** The revision the text started from. */
  baseRevisionId: Schema.NullOr(SummaryRevisionId)
})
export class SummaryAttempt extends Schema.Class<SummaryAttempt>("SummaryAttempt")({
  rolloutId: Schema.String,
  request: Schema.NullOr(ContextDisplay),
  requests: Schema.Array(LlmRequest),
  responses: Schema.Array(Schema.Struct({ requestId: Schema.String, response: Schema.String }))
}) {}

/** Stored provenance of the generation, even when the selected text was edited later. */
export class SummaryDetails extends Schema.Class<SummaryDetails>("SummaryDetails")({
  chatId: ChatId,
  forkId: Schema.NullOr(ForkId),
  jobId: Schema.NullOr(Schema.String),
  attempts: Schema.NullOr(Schema.Int),
  /** How many summaries it condenses; 0 at level 1. Its Details say "Condensing 5 summaries". */
  parts: Schema.Int,
  model: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.Number),
  endedAt: Schema.NullOr(Schema.Number),
  requests: Schema.Array(LlmRequest),
  request: Schema.NullOr(ContextDisplay),
  generations: Schema.optionalKey(Schema.Array(SummaryAttempt))
}) {}

/**
 * A summary's request in the request inspector: the same captured request a reply's inspector
 * shows (`InspectedRequest`), and what only a summary has.
 */
export class SummaryRunContext extends Schema.Class<SummaryRunContext>("SummaryRunContext")({
  ...InspectedRequest.fields,
  summary: Schema.Struct({
    summaryId: SummaryId,
    /** The revision asked about; null: the selected one. */
    revisionId: Schema.NullOr(SummaryRevisionId),
    /** The fork it was written in, for the way back. */
    forkId: Schema.NullOr(ForkId),
    level: Schema.Int,
    /** Message numbers on the path it was written in, one-based. */
    from: Schema.Int,
    to: Schema.Int,
    /** How many summaries it condenses; 0 at level 1. */
    parts: Schema.Int,
    /** The model that answered, as it named itself, else the one asked. */
    model: Schema.NullOr(Schema.String),
    /** The length the instruction asked for, in tokens. */
    target: Schema.NullOr(Schema.Int),
    /** The most material the request could carry, in tokens. */
    clipTokens: Schema.NullOr(Schema.Int),
    /** Attempts of its job, this one included. */
    attempts: Schema.NullOr(Schema.Int),
    /**
     * Each request's reply as the model sent it, in its parts: text, reasoning, a tool call (its
     * name, the arguments as JSON), and the provider's error if it ended in one.
     */
    responses: Schema.Array(
      Schema.Struct({
        requestId: Schema.String,
        parts: Schema.Array(
          Schema.Struct({
            kind: Schema.Literals(["text", "reasoning", "tool"]),
            text: Schema.String,
            name: Schema.optionalKey(Schema.String)
          })
        ),
        error: Schema.NullOr(Schema.String)
      })
    )
  })
}) {}

export class SummaryRequestApi extends RpcGroup.make(
  /** A summary's (or one revision's) captured request, for the request inspector. */
  Rpc.make("GetSummaryRunContext", {
    payload: { summaryId: SummaryId, revisionId: Schema.optionalKey(SummaryRevisionId) },
    success: SummaryRunContext,
    error: Schema.Union([NotFound, ServerError])
  }),
  Rpc.make("GetSummaryRevisionRequest", {
    payload: { revisionId: SummaryRevisionId },
    success: SummaryDetails,
    error: Schema.Union([NotFound, ServerError])
  }),
  /** The summary styles registered now, built-in and added ones, for the "Written as" picker. */
  Rpc.make("ListSummaryStyles", { success: Schema.Array(SummaryStyleInfo), error: ServerError })
) {}

export class LcmApi extends RpcGroup.make(
  Rpc.make("GetSummaryDetails", {
    payload: { summaryId: SummaryId },
    success: SummaryDetails,
    error: Schema.Union([NotFound, ServerError])
  }),
  Rpc.make("GetSummary", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      workflow: Schema.optionalKey(Schema.String),
      summaryId: SummaryId
    },
    success: Summary,
    error: Schema.Union([NotFound, ServerError])
  }),
  Rpc.make("EditSummary", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      workflow: Schema.optionalKey(Schema.String),
      summaryId: SummaryId,
      content: Schema.String,
      expectedRowVersion: Schema.Int,
      commitDraft: Schema.NullOr(Schema.Struct({ draftId: Schema.String, session: Schema.Int }))
    },
    success: SummaryChange,
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  }),
  Rpc.make("SelectSummaryRevision", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      workflow: Schema.optionalKey(Schema.String),
      summaryId: SummaryId,
      revisionId: SummaryRevisionId,
      expectedRowVersion: Schema.Int
    },
    success: Summary,
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  }),
  Rpc.make("GetLcmState", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      leafSlotId: SlotId,
      /** A character whose separate context to read: the shared summaries and its own (unit C7). */
      viewer: Schema.optionalKey(EntityId)
    },
    success: LcmState,
    error: Schema.Union([NotFound, ServerError])
  }),
  /**
   * Summaries overlapping message positions `fromPosition`..`toPosition` on the fork's display
   * path, outermost levels included. Without them, `fromDepth`..`toDepth` are read as positions
   * (the same numbers in a fork without insertions).
   */
  Rpc.make("GetLcmCoverage", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      chatId: ChatId,
      leafSlotId: SlotId,
      includeResolved: Schema.optionalKey(Schema.Boolean),
      fromDepth: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      toDepth: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      fromPosition: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      toPosition: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      /** As GetLcmState's. */
      viewer: Schema.optionalKey(EntityId)
    },
    success: LcmCoverage,
    error: Schema.Union([NotFound, ServerError])
  }),
  Rpc.make("ListSummaryRevisions", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      summaryId: SummaryId
    },
    success: Schema.Array(SummaryRevision),
    error: Schema.Union([NotFound, ServerError])
  }),
  /** What enabling LCM on this chat would do and cost, for the dialog. Reads only. */
  Rpc.make("GetLcmEnableOffer", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      agentEnable: Schema.optionalKey(AgentEnable),
      leafSlotId: SlotId,
      /** For Reset summaries: the work of summarizing the branch again from its first message. */
      reset: Schema.optionalKey(Schema.Boolean)
    },
    success: LcmEnableOffer,
    error: Schema.Union([NotFound, ServerError])
  }),
  /**
   * Turns LCM on with the user's choice (spec/LCM.md §2.7): `adopt` makes the imported
   * summary the level-1 summary over the run it covers, `scratch` summarizes from the first
   * message. Either way the run is shown again, the imported summary stays in its own note,
   * and nothing is generated until the next reply or "Summarize now".
   */
  Rpc.make("EnableLcm", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      workflow: Schema.optionalKey(Schema.String),
      agentEnable: Schema.optionalKey(AgentEnable),
      leafSlotId: SlotId,
      choice: EnableChoice,
      approved: Schema.optionalKey(BackfillEstimate)
    },
    /** The backfill it started; null when there was nothing to summarize beyond the window. */
    success: Schema.NullOr(LcmBackfill),
    error: Schema.Union([NotFound, ServerError, LcmEstimateChanged])
  }),
  /** The chat's backfill, if it has one: its state, spending and what is left. */
  Rpc.make("GetLcmBackfill", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      chatId: ChatId,
      leafSlotId: SlotId
    },
    success: Schema.NullOr(LcmBackfill),
    error: Schema.Union([NotFound, ServerError])
  }),
  /**
   * Pause, continue past the spending cap (with a new cap of 150% of what is left), or start
   * now instead of waiting for the next reply. "Summarize now" is the one click that plans.
   */
  Rpc.make("SetLcmBackfill", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      chatId: ChatId,
      leafSlotId: SlotId,
      action: Schema.Literals(["pause", "continue", "summarizeNow"]),
      approved: Schema.optionalKey(BackfillEstimate)
    },
    success: Schema.NullOr(LcmBackfill),
    error: Schema.Union([NotFound, ServerError, LcmEstimateChanged])
  }),
  /** The chat's summarization settings, at the leaf whose next context they are measured against. */
  Rpc.make("GetLcmSettings", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      leafSlotId: Schema.NullOr(SlotId)
    },
    success: LcmSettingsView,
    error: Schema.Union([NotFound, ServerError])
  }),
  /**
   * Changes the chat's settings, the others kept; null makes a field follow the account default
   * again (with `stageId`, a persistent agent's follow Main's again). Turning summarizing on for a
   * chat with messages goes through `EnableLcm`.
   */
  Rpc.make("ChangeLcmSettings", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      workflow: Schema.optionalKey(Schema.String),
      change: ContextLcmChange
    },
    success: Schema.Void,
    error: Schema.Union([NotFound, ServerError, LcmSettingsInvalid])
  }),
  /** Turns LCM on or off for the whole chat; it keeps its other settings. `ChangeLcmSettings` with `enabled` only. */
  Rpc.make("SetLcmEnabled", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      enabled: Schema.Boolean
    },
    success: Schema.Void,
    error: Schema.Union([NotFound, ServerError])
  }),
  // --- The edit of a summary goes through a draft like any text field (ARCHITECTURE §3.10).
  Rpc.make("GetSummaryDraft", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      workflow: Schema.optionalKey(Schema.String),
      summaryId: SummaryId
    },
    success: Schema.NullOr(Draft),
    error: Schema.Union([NotFound, ServerError])
  }),
  Rpc.make("SaveSummaryDraft", {
    payload: SummaryDraftSave.fields,
    success: Draft,
    error: Schema.Union([NotFound, StaleWrite, TextTooLong, ServerError])
  }),
  Rpc.make("SummaryDraftHistory", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      workflow: Schema.optionalKey(Schema.String),
      summaryId: SummaryId,
      limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: DraftHistoryPolicy.maxEntries + 1 })),
      /** Pages on to the states before this seq: an edit's history outlives its saves (owner, 2026-11-02). */
      before: Schema.optionalKey(Schema.Int)
    },
    success: Schema.Array(DraftState),
    error: Schema.Union([NotFound, ServerError])
  }),
  Rpc.make("RestoreSummaryDraft", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      workflow: Schema.optionalKey(Schema.String),
      summaryId: SummaryId,
      draftId: Schema.String,
      ...DraftRestore
    },
    success: Draft,
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  }),
  /** Ends the edit unsaved: the draft goes back to the saved text as a state of its history, the text cancelled one step back. */
  Rpc.make("DiscardSummaryDraft", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      workflow: Schema.optionalKey(Schema.String),
      summaryId: SummaryId,
      draftId: Schema.String,
      expectedRowVersion: Schema.Int
    },
    success: Draft,
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  })
) {}

/** A summary's swipes (spec/LCM-SWIPES.md), in a group of its own: AppCoreApi is at TypeScript's instantiation depth. */
export class SummarySwipesApi extends RpcGroup.make(
  /** A shown summary's swipes in the fork, in the order written, each with the text the fork shows for it. */
  Rpc.make("ListSummarySwipes", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      summaryId: SummaryId
    },
    success: Schema.Array(SummarySwipe),
    error: Schema.Union([NotFound, ServerError])
  }),
  /**
   * Generates another swipe of a shown summary now (owner, 2026-11-30), as a message's › does: its
   * job is enqueued at once in the fork and lands picked there. Nothing new while one is already
   * queued or being written; a ServerError says why it couldn't start.
   */
  Rpc.make("GenerateSummarySwipe", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      chatId: ChatId,
      leafSlotId: SlotId,
      summaryId: SummaryId
    },
    success: Schema.Void,
    error: Schema.Union([NotFound, ServerError])
  }),
  /**
   * Retry: a failed summary, or a job that gave up, written again now through the same path as ›
   * (an explicit user action never waits for a reply). Nothing new while its retry is already
   * queued or running; a ServerError says why it couldn't start.
   */
  Rpc.make("RetrySummary", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      chatId: ChatId,
      leafSlotId: SlotId,
      target: RerunTarget,
      /** A model to write it with instead of the chat's summarizer. */
      model: Schema.optionalKey(ModelChoice)
    },
    success: Schema.Void,
    error: Schema.Union([NotFound, ServerError])
  })
) {}

/** One state's whole text in a summary edit's history, in a group of its own: AppCoreApi is at TypeScript's instantiation depth. */
export class SummaryDraftStateApi extends RpcGroup.make(
  /** For the edit history to show (`ui/EditHistory`), as `EditorDraftState` for a note's field. */
  Rpc.make("SummaryDraftState", {
    payload: {
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      workflow: Schema.optionalKey(Schema.String),
      summaryId: SummaryId,
      seq: Schema.Int
    },
    success: Schema.String,
    error: Schema.Union([NotFound, ServerError])
  })
) {}

/** Reset summaries, in a group of its own: AppCoreApi is at TypeScript's instantiation depth. */
export class ResetSummariesApi extends RpcGroup.make(
  /**
   * Reset summaries: this branch stops using every summary it has (failed ones too), its queued
   * and running summary work stops, and it is summarized again from the first message at once,
   * as after enabling from scratch and Summarize now. Other branches keep theirs. `approved` is
   * the offer's `fromScratch` with `reset`; a higher estimate is refused as for EnableLcm.
   */
  Rpc.make("ResetSummaries", {
    payload: {
      chatId: ChatId,
      forkId: Schema.optionalKey(Schema.NullOr(ForkId)),
      stageId: Schema.optionalKey(LcmStageId),
      leafSlotId: SlotId,
      approved: Schema.optionalKey(BackfillEstimate)
    },
    success: Schema.NullOr(LcmBackfill),
    error: Schema.Union([NotFound, ServerError, LcmEstimateChanged])
  })
) {}
