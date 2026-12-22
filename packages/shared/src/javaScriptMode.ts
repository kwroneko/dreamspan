// Whether an agent run may call its tools from JavaScript (spec/JAVASCRIPT.md §3): the choices,
// and the one resolver every planner and settings page uses. Nothing here runs code.
import { Schema } from "effect"

/** `off`: direct calls only. `mixed`: direct calls and JavaScript. `only`: JavaScript alone. Absent: inherit. */
export const JavaScriptMode = Schema.Literals(["off", "mixed", "only"])
export type JavaScriptMode = typeof JavaScriptMode.Type

export const JAVASCRIPT_MODE_LABELS: Readonly<Record<JavaScriptMode, string>> = {
  off: "Off",
  mixed: "Direct + JavaScript",
  only: "JavaScript only"
}

/**
 * The release switch. False until the runtime is wired: the settings are hidden, and new chats
 * aren't marked as following the account default, unless the server sets `JAVASCRIPT_TOOLS=on`.
 * Whether scripts can run on a server is another matter (`JavaScriptInputs.available`).
 */
export const JAVASCRIPT_RELEASED = false as boolean

/** What the account default is while the account has chosen nothing. */
export const JAVASCRIPT_RELEASE_DEFAULT: JavaScriptMode = "mixed"

/** What a chat's state says (`ChatState`, or the chat's `Cast`). */
export interface JavaScriptChatChoice {
  /** A Workshop branch's own choice (`agent.javascript`); absent inherits. Stories have none. */
  readonly javaScript?: JavaScriptMode
  /** The chat follows the account default (`agent.javascript_default`). Absent: a chat made before the feature, off. */
  readonly javaScriptFollowsAccount?: true
}

/** Where a resolved mode was chosen. `no_tools`: nothing chose it, and the run has no tools to call. */
export type JavaScriptSource = "stage" | "workshop" | "chat" | "account" | "release" | "no_tools"

export type JavaScriptResolution =
  | {
      readonly _tag: "Resolved"
      /** What the run uses. */
      readonly mode: JavaScriptMode
      readonly source: JavaScriptSource
      /** The inherited mode this server can't run now: the run keeps direct calls, and setup says why. */
      readonly withheld?: JavaScriptMode
      /** The choice makes a run without tools (a plain Reply) into a tool run. */
      readonly addsToolRun?: true
    }
  | {
      /** An explicit choice this server can't run: refuse before inference, showing `message`. */
      readonly _tag: "Unavailable"
      readonly requested: Exclude<JavaScriptMode, "off">
      readonly source: "stage" | "workshop"
      readonly message: string
    }

export interface JavaScriptInputs {
  /** Whether the runtime can run now: the feature is on, and the runtime is present and enabled. */
  readonly available: boolean
  /** Why it can't, for `Unavailable`'s message: a sentence without its period. */
  readonly unavailable?: string | undefined
  readonly chat: JavaScriptChatChoice
  /** `GenerationDefaults.javaScript`; null or absent is the release default. Never pass a failed read as null. */
  readonly account: JavaScriptMode | null | undefined
}

/** What a run with tools gets by inheriting. */
export interface InheritedJavaScript {
  readonly mode: JavaScriptMode
  readonly source: "chat" | "account" | "release"
  /** The mode it would have if this server could run it. */
  readonly withheld?: JavaScriptMode
}

/** The chat's compatibility Off, else the account default, else the release's. Off where scripts can't run. */
export const inheritedJavaScript = ({ available, chat, account }: JavaScriptInputs): InheritedJavaScript => {
  if (chat.javaScriptFollowsAccount !== true) return { mode: "off", source: "chat" }
  const mode = account ?? JAVASCRIPT_RELEASE_DEFAULT
  const source = account ? "account" : "release"
  return available || mode === "off" ? { mode, source } : { mode: "off", source, withheld: mode }
}

const resolve = (
  inputs: JavaScriptInputs,
  own: JavaScriptMode | undefined,
  ownSource: "stage" | "workshop",
  hasTools: boolean
): JavaScriptResolution => {
  if (own !== undefined) {
    if (own === "off") return { _tag: "Resolved", mode: own, source: ownSource }
    if (!inputs.available)
      return {
        _tag: "Unavailable",
        requested: own,
        source: ownSource,
        message: `${inputs.unavailable ?? "JavaScript tool calls aren't available on this server"}. Set Tool calls to Off or Inherit for this ${ownSource}, or ask an administrator to make JavaScript available.`
      }
    return { _tag: "Resolved", mode: own, source: ownSource, ...(hasTools ? {} : { addsToolRun: true }) }
  }
  // A default never turns prose, a summary or a decision into a tool run.
  if (!hasTools) return { _tag: "Resolved", mode: "off", source: "no_tools" }
  return { _tag: "Resolved", ...inheritedJavaScript(inputs) }
}

/**
 * A workflow stage's mode: its own, else what the chat inherits. The same for previews, replies,
 * background stages and reruns. `hasTools`: `stageHasTools`. A child run takes its parent's mode.
 */
export const resolveStageJavaScript = (
  input: JavaScriptInputs & {
    readonly stage: { readonly javaScript?: JavaScriptMode | undefined }
    readonly hasTools: boolean
  }
): JavaScriptResolution => resolve(input, input.stage.javaScript, "stage", input.hasTools)

/** A Workshop turn's mode: the branch's own choice, else what the chat inherits. A Workshop always has tools. */
export const resolveWorkshopJavaScript = (input: JavaScriptInputs): JavaScriptResolution =>
  resolve(input, input.chat.javaScript, "workshop", true)

/** Whether a stage's turn is a tool run: a built-in tool, or a Tool slot with something in it. */
export const stageHasTools = (
  stage: { readonly builtinTools: ReadonlyArray<string>; readonly toolSlots: ReadonlyArray<string> },
  /** `resolvedSlots.tools`. */
  tools: Readonly<Record<string, { readonly items: ReadonlyArray<unknown> } | undefined>>
): boolean => stage.builtinTools.length > 0 || stage.toolSlots.some((id) => (tools[id]?.items.length ?? 0) > 0)
