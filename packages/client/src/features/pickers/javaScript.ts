// The JavaScript tool-call choices (spec/JAVASCRIPT.md §3) as the account, stage and chat
// settings word them, and what each reads.
import {
  JAVASCRIPT_MODE_LABELS,
  JAVASCRIPT_RELEASE_DEFAULT,
  type JavaScriptChatChoice,
  type JavaScriptMode,
  type JavaScriptResolution,
  resolveStageJavaScript,
  stageHasTools
} from "@dreamspan/shared/javaScriptMode.ts"
import type { WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import type { ResolvedWorkflowSlots } from "@dreamspan/shared/workflowResolution.ts"
import { useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"
import { AppClient } from "../../rpc.ts"
import type { SelectItem } from "../../ui/Select.tsx"
import { defaultsAtom } from "./defaults.ts"
import { referenceTools } from "./workflowSelection.ts"

const settingsAtom = AppClient.query("GetJavaScriptSettings", {}, { timeToLive: "5 minutes" })

/** Whether the JavaScript settings show, and the account default; `account` is undefined until it's read. */
export function useJavaScriptSettings() {
  const settings = useAtomValue(settingsAtom)
  const defaults = useAtomValue(defaultsAtom)
  return {
    enabled: AsyncResult.isSuccess(settings) && settings.value.enabled,
    account: AsyncResult.isSuccess(defaults) ? (defaults.value.javaScript ?? null) : undefined
  }
}

export const TOOL_CALLS_ABOUT =
  "How the model calls its tools. With JavaScript, it can write a short script that calls several tools and works with their results before it answers. A script gets no tools or permissions the model doesn't already have."

const javaScriptModes: ReadonlyArray<SelectItem<JavaScriptMode>> = [
  { value: "off", label: JAVASCRIPT_MODE_LABELS.off, description: "The model calls each tool directly." },
  {
    value: "mixed",
    label: JAVASCRIPT_MODE_LABELS.mixed,
    description: "The model calls tools directly or from a script, whichever suits the step."
  },
  {
    value: "only",
    label: JAVASCRIPT_MODE_LABELS.only,
    description: "The model reaches its tools only through scripts."
  }
]

/** The account default's choices: no choice of its own first, kept apart from choosing the same mode. */
export const accountModes: ReadonlyArray<SelectItem<JavaScriptMode | "standard">> = [
  {
    value: "standard",
    label: `Standard default (${JAVASCRIPT_MODE_LABELS[JAVASCRIPT_RELEASE_DEFAULT]})`,
    description: "No choice of your own: if a later version changes the standard default, yours changes too."
  },
  ...javaScriptModes
]

/** Where an inherited mode comes from. */
export const inheritedSource = (source: "chat" | "account" | "release") =>
  source === "chat"
    ? "this chat doesn’t follow your account default"
    : source === "account"
      ? "your account default"
      : "the standard default"

/** The same as a sentence, for Inherit's explanation. */
export const inheritedHelp = (source: "chat" | "account" | "release") =>
  source === "chat" ? `Uses Off: ${inheritedSource(source)}.` : `Uses ${inheritedSource(source)}.`

/** The choices with Inherit first, naming what it means now. */
export const inheritedModes = (
  inherited: JavaScriptMode,
  description: string
): ReadonlyArray<SelectItem<JavaScriptMode | "inherit">> => [
  { value: "inherit", label: `Inherit (${JAVASCRIPT_MODE_LABELS[inherited]})`, description },
  ...javaScriptModes
]

/** What the editor can tell about the tools a stage would have. */
export interface StageTools {
  /** Null: it depends on something not known here (the story's reference folder, unread slot choices). */
  readonly hasTools: boolean | null
  /** Why it has none, or may have none; empty when it has some. */
  readonly reason: string
}

/**
 * A stage's tools from what its slots hold now, leaving out those a run wouldn't be offered (as
 * `resolveStageTools` does on the server): image generation without an image model, and the
 * reference tools without a folder. Servers and tools that are off or gone count as there: only
 * the planner knows (ARCHITECTURE.md, "JavaScript mode settings and resolution").
 */
export const stageTools = (
  stage: Pick<WorkflowStage, "builtinTools" | "toolSlots">,
  /** Null: the slots' contents couldn't be read. */
  slots: ResolvedWorkflowSlots["tools"] | null,
  /** Whether the story has a reference folder; null when there is no story. */
  referenceFolder: boolean | null
): StageTools => {
  const bound = stage.toolSlots.flatMap((id) => slots?.[id]?.items ?? [])
  const named = [...stage.builtinTools, ...bound.flatMap((item) => (item.kind === "builtin" ? [item.toolId] : []))]
  const imageModel = bound.some((item) => item.kind === "image_model")
  const offered = (id: string) =>
    id === "generate_image" ? imageModel : !referenceTools.has(id) || referenceFolder === true
  // Slots' built-in tools count by name, their servers and image models by being there.
  const others = { bound: { items: bound.filter((item) => item.kind !== "builtin") } }
  if (stageHasTools({ builtinTools: named.filter(offered), toolSlots: ["bound"] }, others))
    return { hasTools: true, reason: "" }
  const unread = slots === null && stage.toolSlots.length > 0
  const reads = named.some((id) => referenceTools.has(id))
  const unknown = unread || (reads && referenceFolder === null)
  const why = [
    unread
      ? "what its tool slots hold couldn’t be read"
      : stage.toolSlots.length > 0 && bound.length === 0
        ? "its tool slots are empty"
        : null,
    named.includes("generate_image") ? "making images needs an image model in a tool slot" : null,
    reads
      ? referenceFolder === null
        ? "the reference file tools need a story with a reference folder"
        : "this story has no reference folder"
      : null
  ].filter((part) => part !== null)
  return {
    hasTools: unknown ? null : false,
    reason: `This stage ${unknown ? "may have" : "has"} no tools${why.length > 0 ? ` to use: ${why.join(", and ")}` : ""}`
  }
}

/** What a stage's Tool calls field says under it. */
export const stageJavaScript = (input: {
  readonly mode: JavaScriptMode | undefined
  readonly reply: boolean
  readonly tools: StageTools
  /** The story the workflow is edited beside; null when it's edited on its own. */
  readonly chat: JavaScriptChatChoice | null
  readonly account: JavaScriptMode | null
}): {
  readonly inherited: JavaScriptMode
  readonly inheritHelp: string
  readonly note: string
  readonly warn: boolean
} => {
  const { hasTools, reason } = input.tools
  // Edited on its own, the workflow is shown as a new chat would run it.
  const resolved = (mode: JavaScriptMode | undefined, withTools: boolean) =>
    resolveStageJavaScript({
      available: true,
      stage: { javaScript: mode },
      hasTools: withTools,
      chat: input.chat ?? { javaScriptFollowsAccount: true },
      account: input.account
    }) as Extract<JavaScriptResolution, { _tag: "Resolved" }>
  const inherit = resolved(undefined, hasTools !== false)
  const inheritHelp =
    inherit.source === "no_tools"
      ? `${reason}. There is nothing to call.`
      : inheritedHelp(inherit.source as "chat" | "account" | "release") + (hasTools === null ? ` ${reason}.` : "")
  const shown = { inherited: inherit.mode, inheritHelp }
  if (resolved(input.mode, hasTools === true).addsToolRun)
    return {
      ...shown,
      warn: true,
      note: `${reason}. ${hasTools === null ? "Without any" : "With JavaScript"}, ${
        input.reply
          ? "a plain reply becomes a tool run that can only compute: the preset’s prefill isn’t sent, and the reply follows the output contract."
          : "it becomes a tool run that can only compute, and the preset’s prefill isn’t sent."
      }`
    }
  return {
    ...shown,
    warn: false,
    note: input.mode === undefined ? inheritHelp : "Set for this stage, whatever the chat or account uses."
  }
}
