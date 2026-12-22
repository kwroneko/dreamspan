// What the user reads about a change to a chat or to the defaults: on its card, in the question that
// may stand in for one, and in its row once it is made. Names and the words the app's own settings
// use, never ids or raw data.
import { SPLIT_WORKFLOW_OPTIONS } from "@dreamspan/shared/agentDefaults.ts"
import { DEFAULT_PRESET_REF, getBuiltinPreset } from "@dreamspan/shared/builtins/presets.ts"
import { isBuiltinRef } from "@dreamspan/shared/builtins/slots.ts"
import { DEFAULT_WORKFLOW_REF, getBuiltinWorkflow } from "@dreamspan/shared/builtins/workflows.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import type { GenerationDefaultsChange } from "@dreamspan/shared/generation.ts"
import { compactionMode, type LcmSettingsChange, summaryPreset } from "@dreamspan/shared/lcmSettings.ts"
import type { EntityKind, LibraryRef, RefId } from "@dreamspan/shared/library.ts"
import { REPLY_ORDERS } from "@dreamspan/shared/naturalOrder.ts"
import type { ChatState } from "@dreamspan/shared/state.ts"
import type {
  ThinkingPreservationDefaults,
  ThinkingPreservationSettings
} from "@dreamspan/shared/thinkingPreservation.ts"
import { type ModelSlotChoice, SLOT_SAME } from "@dreamspan/shared/workflowResolution.ts"
import { Effect } from "effect"
import { executionRegistry, replyTools } from "../../execution.ts"
import { modelName, type SetupInUse } from "../setupInUse.ts"
import type { ToolContext } from "../tools.ts"

const onOff = (on: boolean) => (on ? "On" : "Off")
const switched = (on: boolean) => (on ? "on" : "off")
const labelKey = (entityId: string) => `library:label:${entityId}`
/** Keeps an item's name as the call resolved it, so its words need no second look. */
export const keepLabel = (ctx: ToolContext, { entityId, label }: Pick<LibraryRef, "entityId" | "label">) =>
  ctx.cache.set(labelKey(entityId), label)
/** A library item's name by its entity, archived ones too. */
const entityLabel = ({ reader, userId, cache }: ToolContext, kind: EntityKind, entityId: string) =>
  Effect.gen(function* () {
    const known = cache.get(labelKey(entityId))
    if (typeof known === "string") return known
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

export const presetLabel = (ctx: ToolContext, ref: string | null | undefined) =>
  ref === null || ref === undefined || isBuiltinRef(ref)
    ? Effect.succeed(getBuiltinPreset(ref ?? DEFAULT_PRESET_REF)?.label ?? "Default")
    : refLabel(ctx, "preset", ref)
const modelLabel = (ctx: ToolContext, model: ModelSlotChoice | null | undefined) =>
  Effect.gen(function* () {
    if (!model) return "none"
    const connection = yield* ctx.reader
      .GetConnection({ userId: ctx.userId, connectionId: model.connection })
      .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
    const shown = yield* modelName(ctx.reader, ctx.userId, model)
    return connection && shown ? `${connection.name} · ${shown}` : "a deleted model"
  })

type Row = { readonly label: string; readonly value: string }
/** One change in words: its card, the question that may stand in for the card, and its row once made. */
export interface Said {
  readonly title: string
  readonly rows: ReadonlyArray<Row>
  /** After “It wants to ”. */
  readonly asks: string
  readonly done: string
}
const lowerFirst = (text: string) => text[0]!.toLowerCase() + text.slice(1)
const saying = (title: string, done: string, rows: ReadonlyArray<Row> = [], will?: string): Said => ({
  title,
  rows,
  asks: `${lowerFirst(title)}${will === undefined ? "" : ` (it will use ${will})`}`,
  done
})

/** The setup a change to what a chat's replies are written with starts from, and the one it would leave. */
export interface SetupSeen {
  readonly state: ChatState
  readonly now: SetupInUse
  readonly after: SetupInUse
}

/** A change to a chat's preset, model or workflow, in names; null for any other. */
const saySetupChange = (ctx: ToolContext, change: CastChange, chat: string, { state, now, after }: SetupSeen) =>
  Effect.gen(function* () {
    const preset = now.preset ? yield* presetLabel(ctx, now.preset.ref) : "none"
    switch (change._tag) {
      case "Workflow": {
        const { ref } = change
        const label = getBuiltinWorkflow(ref ?? DEFAULT_WORKFLOW_REF)?.label ?? (yield* refLabel(ctx, "workflow", ref!))
        return saying(`Use the workflow “${label}” in “${chat}”`, `Changed the chat's workflow to ${label}`, [
          { label: "Now", value: now.workflow?.name ?? "A deleted workflow" }
        ])
      }
      case "SlotPreset": {
        const ofSlot = (from: SetupInUse) =>
          (from.workflow?.stages ?? []).filter((stage) => stage.scopeKey === change.scopeKey)
        const stages = ofSlot(after)
        const one = stages.length === 1
        const current = ofSlot(now)[0]?.preset
        const rows = [
          { label: one ? "Stage" : "Stages", value: stages.map((stage) => stage.name).join(", ") },
          { label: "Now", value: current ? yield* presetLabel(ctx, current.ref) : `The chat's preset (${preset})` }
        ]
        const [whose, where] = one ? ["a stage's", "a stage"] : ["the stages'", "stages"]
        if (change.ref === null) {
          const next = stages[0]?.preset ? yield* presetLabel(ctx, stages[0].preset.ref) : undefined
          return saying(
            `Unlock ${whose} preset in “${chat}”`,
            `Unlocked ${whose} preset (now ${next ?? "the chat's own"})`,
            rows,
            next ?? "the chat's preset"
          )
        }
        if (change.ref === SLOT_SAME)
          return saying(
            `Use the chat's preset for ${where} in “${chat}”`,
            `Changed ${whose} preset to the chat's own`,
            rows
          )
        const label = yield* presetLabel(ctx, change.ref)
        return saying(
          `Use the preset “${label}” for ${where} in “${chat}”`,
          `Changed ${whose} preset to ${label}`,
          rows
        )
      }
      case "Preset": {
        const label = yield* presetLabel(ctx, change.ref)
        return saying(`Lock the preset “${label}” in “${chat}”`, `Changed the chat's preset to ${label}`, [
          { label: "Now", value: preset }
        ])
      }
      case "DefaultPreset": {
        const next = after.preset ? yield* presetLabel(ctx, after.preset.ref) : "none"
        return saying(
          `Unlock the preset in “${chat}”`,
          `Unlocked the chat's preset (now ${next})`,
          [
            { label: "Locked now", value: yield* presetLabel(ctx, state.presetBindings[""]?.ref) },
            { label: "Will use", value: next }
          ],
          next
        )
      }
      case "Model":
        return saying(
          `Lock the model “${yield* modelLabel(ctx, change)}” in “${chat}”`,
          `Changed the chat's model to ${(yield* modelName(ctx.reader, ctx.userId, change)) ?? "a deleted model"}`,
          [{ label: "Now", value: yield* modelLabel(ctx, now.model) }]
        )
      case "DefaultModel": {
        const next = yield* modelLabel(ctx, after.model)
        const short = after.model && (yield* modelName(ctx.reader, ctx.userId, after.model))
        return saying(
          `Unlock the model in “${chat}”`,
          `Unlocked the chat's model${short ? ` (now ${short})` : ""}`,
          [
            { label: "Locked now", value: yield* modelLabel(ctx, state.modelBindings[""] as ModelSlotChoice) },
            { label: "Will use", value: next }
          ],
          next
        )
      }
      default:
        return null
    }
  })

/** `change_chat`'s other changes: the cast, lorebooks, notes, tools and who replies. */
const sayCastChange = (ctx: ToolContext, change: CastChange, chat: string) =>
  Effect.gen(function* () {
    const card = (entityId: string) => entityLabel(ctx, "card", entityId)
    switch (change._tag) {
      case "Persona": {
        const name = yield* card(change.entityId)
        return saying(`Play as “${name}” in “${chat}”`, `Changed your persona to ${name}`)
      }
      case "Join": {
        const name = yield* card(change.entityId)
        return saying(`Add “${name}” to “${chat}”`, `Added ${name}`)
      }
      case "Leave": {
        const name = yield* card(change.entityId)
        return saying(`Take “${name}” out of “${chat}”`, `Took out ${name}`)
      }
      case "Swap": {
        const [old, name] = [yield* card(change.replaces), yield* card(change.entityId)]
        return saying(`Replace “${old}” with “${name}” in “${chat}”`, `Replaced ${old} with ${name}`)
      }
      case "Lorebook": {
        const book = yield* refLabel(ctx, "lorebook", change.ref)
        const to = switched(change.active)
        return saying(`Switch ${to} the lorebook “${book}” in “${chat}”`, `Switched ${to} the lorebook ${book}`)
      }
      case "CardLorebook": {
        const own = `${switched(change.on)} ${yield* card(change.entityId)}'s own lorebook`
        return saying(`Switch ${own} in “${chat}”`, `Switched ${own}`)
      }
      case "Note": {
        const [to, title] = [switched(change.active), notedTitle(ctx)]
        return saying(`Switch ${to} the note “${title}” in “${chat}”`, `Switched ${to} the note ${title}`)
      }
      case "CardsRotation":
        return saying(`Turn ${switched(change.on)} card swap in “${chat}”`, `Turned ${switched(change.on)} card swap`, [
          { label: "Cards sent", value: change.on ? "Only the replying character's" : "As the preset places them" }
        ])
      case "ReplyOrder": {
        const order = REPLY_ORDERS[change.order as keyof typeof REPLY_ORDERS] ?? change.order
        return saying(`Change who replies in “${chat}”`, `Changed who replies to ${order}`, [
          { label: "Who replies", value: order }
        ])
      }
      case "AgentEnabled":
        return change.on === null
          ? saying(`Let “${chat}” follow the default for tools`, "Went back to the default for tools")
          : saying(
              `Turn ${switched(change.on)} tools for replies in “${chat}”`,
              `Turned ${switched(change.on)} tools for replies`
            )
      case "AgentTools": {
        if (change.tools === null)
          return saying(
            `Use the app's default tools for replies in “${chat}”`,
            "Went back to the app's default tools for replies"
          )
        const offered = yield* replyToolsNow()
        const names = change.tools.map((id) => {
          const tool = offered.find((one) => one.id === id)
          return tool?.explanation ?? tool?.label ?? "A tool that isn't here"
        })
        const one = names.length === 1
        return saying(
          `Choose the tools for replies in “${chat}”`,
          `Chose ${names.length || "no"} ${one ? "tool" : "tools"} for replies`,
          [{ label: one ? "Tool" : "Tools", value: names.length ? names.join("; ") : "None" }]
        )
      }
      default:
        return saying(`Change the cast or settings of “${chat}”`, "Changed a chat's cast or settings")
    }
  })
export const sayChatChange = (ctx: ToolContext, change: CastChange, chat: string, seen: SetupSeen | null) =>
  Effect.gen(function* () {
    return (seen && (yield* saySetupChange(ctx, change, chat, seen))) ?? (yield* sayCastChange(ctx, change, chat))
  })

/** The tools a chat's replies can be given, as the app's own list offers them. */
export const replyToolsNow = () => Effect.map(Effect.scoped(executionRegistry), replyTools)
/** A note's title, kept as the call resolved it. */
const noteKey = (ctx: ToolContext) => `note:title:${ctx.toolCallId}`
export const keepNotedTitle = (ctx: ToolContext, title: string) => ctx.cache.set(noteKey(ctx), title)
export const notedTitle = (ctx: ToolContext) => String(ctx.cache.get(noteKey(ctx)) ?? "")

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

const THINKING_KINDS = { rp: "Kept thinking in stories", workshop: "Kept thinking in workshops" } as const
/** The kinds of chat whose kept thinking differs between the two. */
export const changedThinking = (was: ThinkingPreservationDefaults, next: ThinkingPreservationDefaults) =>
  (["rp", "workshop"] as const).filter((kind) =>
    (["mode", "lastN", "continuity"] as const).some((field) => was[kind]?.[field] !== next[kind]?.[field])
  )

/** The defaults most chats feel have words of their own in a sentence; the others go by their label. */
const NOUNS: Readonly<Record<string, string>> = {
  [DEFAULTS.persona[0]]: "the persona for new chats",
  [DEFAULTS.model[0]]: "the default model",
  [DEFAULTS.preset[0]]: "the default preset",
  [DEFAULTS.workflow[0]]: "the default workflow"
}
/** How many of the changed defaults a sentence names, and how much of a long text. */
const NAMED = 2
const LONG = 60

/** `change_generation_defaults`: each default it changes, and the preset that comes with a model (`brought`). */
export const sayDefaultsChange = (ctx: ToolContext, change: GenerationDefaultsChange, brought: string | null) =>
  Effect.gen(function* () {
    const { lcm, thinkingDefaults, javaScript: _user, ...rest } = change
    const now = yield* ctx.reader.GetGenerationDefaults({ userId: ctx.userId })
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
    const changed: ReadonlyArray<Row> = [
      ...(yield* rowsOf(DEFAULTS, { ...rest, ...(brought === null ? {} : { preset: brought as RefId }) })),
      ...(lcm ? yield* rowsOf(SUMMARIES, lcm) : []),
      ...(thinkingDefaults === null ? [{ label: "Kept thinking", value: "Default" }] : []),
      ...(thinkingDefaults
        ? changedThinking(now.thinkingDefaults ?? {}, thinkingDefaults).map((kind) => ({
            label: THINKING_KINDS[kind],
            value: kept(thinkingDefaults[kind] ?? {})
          }))
        : [])
    ]
    // The two every chat without a lock uses at once say what they replace.
    const was: Readonly<Record<string, string>> = {
      [DEFAULTS.model[0]]: yield* modelLabel(ctx, now.model),
      [DEFAULTS.preset[0]]: yield* presetLabel(ctx, now.preset)
    }
    const sentence = (quote: (value: string) => string) => {
      const parts = changed.slice(0, NAMED).map(({ label, value }) => {
        const short = value.length > LONG ? `${value.slice(0, LONG)}…` : value
        return `${NOUNS[label] ?? `the default “${label}”`} to ${quote(short)}`
      })
      const more = changed.length - NAMED
      if (more > 0) parts.push(`${more} more ${more === 1 ? "default" : "defaults"}`)
      return parts.length < 2 ? (parts[0] ?? "your defaults") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`
    }
    return {
      title: "Change your defaults",
      rows: changed.map(({ label, value }) => ({
        label,
        value: was[label] === undefined ? value : `${was[label]} → ${value}`
      })),
      asks: `change ${sentence((value) => `“${value}”`)}`,
      done: `Changed ${sentence((value) => value)}`
    } satisfies Said
  })
