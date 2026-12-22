// What the user reads on the card of a change to a chat or to the defaults, where the change has no
// words of its own yet: names and the words the app's own settings use, never ids or raw data.
import { SPLIT_WORKFLOW_OPTIONS } from "@dreamspan/shared/agentDefaults.ts"
import { isBuiltinRef } from "@dreamspan/shared/builtins/slots.ts"
import { getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import type { GenerationDefaultsChange } from "@dreamspan/shared/generation.ts"
import { compactionMode, type LcmSettingsChange, summaryPreset } from "@dreamspan/shared/lcmSettings.ts"
import type { EntityKind, RefId } from "@dreamspan/shared/library.ts"
import type { ThinkingPreservationSettings } from "@dreamspan/shared/thinkingPreservation.ts"
import type { ModelSlotChoice } from "@dreamspan/shared/workflowResolution.ts"
import { Effect } from "effect"
import { executionRegistry, toolForKind } from "../../execution.ts"
import type { ToolContext } from "../tools.ts"
import { modelLabel, presetBrought, presetLabel } from "./chatSetupChanges.ts"

const onOff = (on: boolean) => (on ? "On" : "Off")
const switched = (on: boolean) => (on ? "on" : "off")
/** A library item's name by its entity, archived ones too. */
const entityLabel = ({ reader, userId }: ToolContext, kind: EntityKind, entityId: string) =>
  Effect.gen(function* () {
    for (const archived of [false, true]) {
      const found = (yield* reader.ListLibrary({ userId, kind, tag: null, archived })).find(
        (ref) => ref.entityId === entityId
      )
      if (found) return found.label
    }
    return `a deleted ${kind}`
  })
const refLabel = ({ reader, userId }: ToolContext, kind: EntityKind, refId: string) =>
  reader.GetLibraryRef({ userId, refId: refId as RefId }).pipe(
    Effect.map((ref) => ref.label),
    Effect.catchTag("NotFound", () => Effect.succeed(`a deleted ${kind}`))
  )

const REPLY_ORDERS: Readonly<Record<string, string>> = {
  natural: "Natural order",
  list: "List order",
  pooled: "Pooled order",
  manual: "Manual"
}

/** `change_chat`'s other changes: the cast, lorebooks, tools and who replies. */
export const describeCastChange = (ctx: ToolContext, change: CastChange, chat: string) =>
  Effect.gen(function* () {
    const card = (entityId: string) => Effect.map(entityLabel(ctx, "card", entityId), (label) => `“${label}”`)
    const only = (title: string) => ({ title, rows: [] })
    switch (change._tag) {
      case "Persona":
        return only(`Play as ${yield* card(change.entityId)} in “${chat}”`)
      case "Join":
        return only(`Add ${yield* card(change.entityId)} to “${chat}”`)
      case "Leave":
        return only(`Take ${yield* card(change.entityId)} out of “${chat}”`)
      case "Swap":
        return only(`Replace ${yield* card(change.replaces)} with ${yield* card(change.entityId)} in “${chat}”`)
      case "Lorebook": {
        const book = yield* refLabel(ctx, "lorebook", change.ref)
        return only(`Switch ${switched(change.active)} the lorebook “${book}” in “${chat}”`)
      }
      case "CardLorebook":
        return only(`Switch ${switched(change.on)} the own lorebook of ${yield* card(change.entityId)} in “${chat}”`)
      case "CardsRotation":
        return {
          title: `Turn ${switched(change.on)} card swap in “${chat}”`,
          rows: [
            { label: "Cards sent", value: change.on ? "Only the replying character's" : "As the preset places them" }
          ]
        }
      case "ReplyOrder":
        return {
          title: `Change who replies in “${chat}”`,
          rows: [{ label: "Who replies", value: REPLY_ORDERS[change.order] ?? change.order }]
        }
      case "AgentEnabled":
        return only(
          change.on === null
            ? `Let “${chat}” follow the default for tools`
            : `Turn ${switched(change.on)} tools for replies in “${chat}”`
        )
      case "AgentTools": {
        if (change.tools === null) return only(`Use the app's default tools for replies in “${chat}”`)
        const registry = yield* Effect.scoped(executionRegistry)
        const names = change.tools.map((id) => toolForKind(registry, "rp", id)?.explanation ?? "A tool that isn't here")
        return {
          title: `Choose the tools for replies in “${chat}”`,
          rows: [{ label: names.length === 1 ? "Tool" : "Tools", value: names.length ? names.join("; ") : "None" }]
        }
      }
      default:
        return null
    }
  })

const tokens = (value: number | null) => (value === null ? "Built-in" : `${value.toLocaleString("en-US")} tokens`)
const text = (value: string | null) => (value ? value : "Built-in")
type Field<T> = readonly [
  label: string,
  value: (value: Exclude<T, undefined>, ctx: ToolContext) => string | Effect.Effect<string, unknown>
]
type Fields<T> = { readonly [K in keyof T]-?: Field<T[K]> }

const SUMMARIES: Fields<LcmSettingsChange> = {
  enabled: ["Summaries", onOff],
  withPreset: [
    "Summaries sent with",
    (value) =>
      value === null
        ? "Built-in"
        : {
            current: "The current preset",
            specific: "A specific preset",
            raw: "Instruction and messages only"
          }[summaryPreset(value)]
  ],
  preset: ["Preset for summaries", (value, ctx) => (value === null ? "None" : presetLabel(ctx, value))],
  withNotes: ["Notes in summary requests", (value) => (value === null ? "Built-in" : onOff(value))],
  tail: ["Summarization instruction", text],
  recentTarget: ["Recent messages, target", tokens],
  recentMax: ["Recent messages, maximum", tokens],
  layerTarget: ["Summaries, target", tokens],
  layerMax: ["Summaries, maximum", tokens],
  when: [
    "Summaries run",
    (value) =>
      value === null ? "Built-in" : { "after-reply": "Right after a reply", "next-reply": "With the next reply" }[value]
  ],
  style: [
    "Summaries written as",
    (value) => (value === null ? "Built-in" : value === "direct" ? "A reply" : value === "tool" ? "With tools" : value)
  ],
  leafInput: ["Chunk size", tokens],
  backlogInput: ["Chunk size for older history", tokens],
  leafTarget: ["Summary length", tokens],
  providerCompaction: [
    "Compaction mode",
    (value) =>
      value === null
        ? "Built-in"
        : { auto: "Auto", native: "Provider-native", lcm: "Dreamspan's summaries" }[compactionMode(value)]
  ]
}

const model = (value: ModelSlotChoice | null, ctx: ToolContext) => (value === null ? "None" : modelLabel(ctx, value))
/** A phase's model: one of the reply's, or its own. */
const phaseModel = (value: ModelSlotChoice | "off" | "prep" | "write" | "summary" | null, ctx: ToolContext) =>
  value === null || typeof value === "object"
    ? value === null
      ? "Off"
      : modelLabel(ctx, value)
    : { off: "Off", prep: "Same as the prep model", write: "Same as the reply's model", summary: "The summary model" }[
        value
      ]
const DEFAULTS: Fields<Omit<GenerationDefaultsChange, "javaScript" | "lcm" | "thinkingDefaults">> = {
  persona: ["Persona for new chats", (value, ctx) => (value === null ? "None" : entityLabel(ctx, "card", value))],
  model: ["Default model", model],
  preset: ["Default preset", (value, ctx) => presetLabel(ctx, value)],
  workflow: [
    "Default workflow for new chats",
    (value, ctx) =>
      value === null
        ? "Plain chat"
        : isBuiltinRef(value)
          ? (getBuiltinWorkflow(value)?.label ?? "a deleted workflow")
          : refLabel(ctx, "workflow", value)
  ],
  splitMode: [
    "Turn workflow",
    (value) => SPLIT_WORKFLOW_OPTIONS.find((option) => option.value === value)?.label ?? "Default"
  ],
  prepModel: [
    "Prep model",
    (value, ctx) =>
      value === null ? "Same as the reply's model" : value === "summary" ? "The summary model" : modelLabel(ctx, value)
  ],
  prepPostSync: ["Post-reply note sync", onOff],
  postSyncModel: ["Post-reply sync", phaseModel],
  imageModel: ["Image model", model],
  sidecarModel: ["Sidecar model", phaseModel],
  sidecarTiming: [
    "Sidecar timing",
    (value) => (value === null ? "Default" : value === "during_write" ? "During the reply" : "After the reply")
  ],
  judge: ["Refusal judge", model],
  judgeEndings: ["Judge replies that were never sent", onOff],
  summarizer: ["Summary model", (value, ctx) => (value === null ? "The chat's model" : modelLabel(ctx, value))],
  fallback: ["Fallback summarizer", model],
  tail: SUMMARIES.tail
}

const kept = (settings: ThinkingPreservationSettings) =>
  [
    ...(settings.mode === undefined
      ? []
      : [
          settings.mode === "off"
            ? "None"
            : settings.mode === "all"
              ? "All"
              : settings.lastN === undefined
                ? "Recent turns"
                : `Last ${settings.lastN} turns`
        ]),
    ...(settings.continuity === "persistent" ? ["Persistent agent"] : [])
  ].join(", ") || "Default"

/** `change_generation_defaults`: each default it changes, and what comes with a model. */
export const describeDefaultsChange = (ctx: ToolContext, change: GenerationDefaultsChange) =>
  Effect.gen(function* () {
    const { lcm, thinkingDefaults, javaScript: _user, ...rest } = change
    const now = yield* ctx.reader.GetGenerationDefaults({ userId: ctx.userId })
    const brought = yield* presetBrought(ctx, change)
    const rowsOf = <T extends object>(fields: Fields<T>, values: T) =>
      Effect.forEach(
        (Object.keys(fields) as Array<keyof T>).filter((key) => values[key] !== undefined),
        (key) =>
          Effect.gen(function* () {
            const [label, words] = fields[key]
            const value = words(values[key] as never, ctx)
            return { label, value: typeof value === "string" ? value : yield* value }
          })
      )
    const rows = yield* rowsOf(DEFAULTS, { ...rest, ...(brought === null ? {} : { preset: brought }) })
    // The two every chat without a lock uses at once say what they replace.
    const was: Readonly<Record<string, string>> = {
      [DEFAULTS.model[0]]: yield* modelLabel(ctx, now.model),
      [DEFAULTS.preset[0]]: yield* presetLabel(ctx, now.preset)
    }
    return {
      title: "Change your defaults",
      rows: [
        ...rows.map(({ label, value }) => ({
          label,
          value: was[label] === undefined ? value : `${was[label]} → ${value}`
        })),
        ...(lcm ? yield* rowsOf(SUMMARIES, lcm) : []),
        ...(thinkingDefaults === undefined
          ? []
          : thinkingDefaults === null
            ? [{ label: "Kept thinking", value: "Default" }]
            : [
                ...(thinkingDefaults.rp
                  ? [{ label: "Kept thinking in stories", value: kept(thinkingDefaults.rp) }]
                  : []),
                ...(thinkingDefaults.workshop
                  ? [{ label: "Kept thinking in workshops", value: kept(thinkingDefaults.workshop) }]
                  : [])
              ])
      ]
    }
  })
