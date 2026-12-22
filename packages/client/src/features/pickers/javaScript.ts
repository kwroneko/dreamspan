// The JavaScript tool-call choices (spec/JAVASCRIPT.md §3) as the account, stage and chat
// settings word them, and what each reads.
import {
  JAVASCRIPT_MODE_LABELS,
  type JavaScriptChatChoice,
  type JavaScriptMode,
  type JavaScriptResolution,
  resolveStageJavaScript
} from "@dreamspan/shared/javaScriptMode.ts"
import { useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"
import { AppClient } from "../../rpc.ts"
import type { SelectItem } from "../../ui/Select.tsx"
import { defaultsAtom } from "./defaults.ts"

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

export const javaScriptModes: ReadonlyArray<SelectItem<JavaScriptMode>> = [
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

/** What a stage's Tool calls field says under it. */
export const stageJavaScript = (input: {
  readonly mode: JavaScriptMode | undefined
  readonly reply: boolean
  readonly hasTools: boolean
  /** The story the workflow is edited beside; null when it's edited on its own. */
  readonly chat: JavaScriptChatChoice | null
  readonly account: JavaScriptMode | null
}): {
  readonly inherited: JavaScriptMode
  readonly inheritHelp: string
  readonly note: string
  readonly warn: boolean
} => {
  // Edited on its own, the workflow is shown as a new chat would run it.
  const resolved = (mode: JavaScriptMode | undefined) =>
    resolveStageJavaScript({
      available: true,
      stage: { javaScript: mode },
      hasTools: input.hasTools,
      chat: input.chat ?? { javaScriptFollowsAccount: true },
      account: input.account
    }) as Extract<JavaScriptResolution, { _tag: "Resolved" }>
  const inherit = resolved(undefined)
  const inheritHelp =
    inherit.source === "no_tools"
      ? "This stage has no tools, so there is nothing to call."
      : inheritedHelp(inherit.source as "chat" | "account" | "release")
  const current = resolved(input.mode)
  if (current.addsToolRun)
    return {
      inherited: inherit.mode,
      inheritHelp,
      warn: true,
      note: input.reply
        ? "This turns a plain reply into a tool run: the preset’s prefill isn’t sent, and the reply follows the output contract."
        : "This stage has no tools. It becomes a tool run that can only compute, and the preset’s prefill isn’t sent."
    }
  return {
    inherited: inherit.mode,
    inheritHelp,
    warn: false,
    note: input.mode === undefined ? inheritHelp : "Set for this stage, whatever the chat or account uses."
  }
}
