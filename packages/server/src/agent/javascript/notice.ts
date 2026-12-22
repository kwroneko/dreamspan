// What the host says about a script's tool calls beside the script's own result (spec/JAVASCRIPT.md
// §4, §6): what is done and stays, the rolls made, and what may have happened, whether or not the
// script mentions it. It becomes the result's frame, outside the quoted data, so it holds nothing a
// tool, server or script wrote: names, our own ids, a roll's checked numbers, and of the scratch keys
// a script missed only those that read as a plain name.
import type { ScriptOutcome, ScriptRecovery } from "@dreamspan/shared/scriptJournal.ts"
import { escapeToolData } from "../toolData.ts"

export interface NoticedCall {
  readonly callId: string
  readonly tool: string
  readonly recovery: ScriptRecovery
  /** As recorded; undefined when it couldn't be. */
  readonly status: ScriptOutcome | undefined
  /** The shipped dice's own numbers (`rollNumbers`), and whether the roll was a hidden one. */
  readonly roll?: string | undefined
  readonly hidden: boolean
  /** It reported changes it had already made. */
  readonly changed: boolean
}

/**
 * Completed `mcp` calls. Nothing tells a server's search from its changes (its own hints aren't
 * trusted), so they are never called done and in effect, only answered.
 */
export const ANSWERED = "Answered by a server"
/** What holds after any script. A call that may have happened has its own, stricter words. */
export const REPEATING = "Don't repeat changes or rolls, but a lookup can be repeated if needed."

const ROLL = "roll_dice"
/** Calls named in one line. The page a model is shown must keep most of its room for the result. */
const LISTED = 12

const nameOf = (tool: string) => escapeToolData(tool.slice(0, 64).replace(/\s+/g, " "))
const named = (call: NoticedCall) => `${nameOf(call.tool)} (${call.callId})`

/**
 * A roll of the app's own dice, which changes nothing but matters all the same. Another tool under
 * the name (`external`: a plugin's) is an action like any other, and nothing is known of its numbers.
 */
export const isRoll = (call: Pick<NoticedCall, "tool" | "recovery">) => call.tool === ROLL && call.recovery === "read"

/** "1d20+4 = 17" from a roll's structured result, by the numbers alone: its reason is the script's text. */
export const rollNumbers = (data: unknown): string | undefined => {
  const { normalized, total } = (data ?? {}) as { readonly normalized?: unknown; readonly total?: unknown }
  return typeof normalized === "string" && /^[0-9dhkl+\- ]{1,120}$/.test(normalized) && Number.isSafeInteger(total)
    ? `${normalized} = ${String(total)}`
    : undefined
}

const rolled = (call: NoticedCall) =>
  call.roll === undefined ? named(call) : `${call.roll} (${call.hidden ? "hidden, " : ""}${call.callId})`

const line = (
  title: string,
  calls: ReadonlyArray<NoticedCall>,
  show: (call: NoticedCall) => string = named
): ReadonlyArray<string> =>
  calls.length === 0
    ? []
    : [
        `${title}: ${calls.slice(0, LISTED).map(show).join(", ")}${calls.length > LISTED ? ` and ${calls.length - LISTED} more` : ""}.`
      ]

/** The frame of a script's result, or "" when there is nothing to say. `notes` are the host's own sentences. */
export const scriptNotice = (
  calls: ReadonlyArray<NoticedCall>,
  options: { readonly succeeded: boolean; readonly notes?: ReadonlyArray<string> }
): string => {
  const acting = calls.filter((call) => call.recovery !== "read")
  const is = (...statuses: ReadonlyArray<ScriptOutcome | undefined>) =>
    acting.filter((c) => statuses.includes(c.status))
  const unknown = is("unknown", undefined)
  const completed = is("completed")
  const done = completed.filter((call) => call.recovery !== "mcp")
  const rolls = calls.filter((call) => isRoll(call) && call.status === "completed")
  const failed = is("failed")
  const partly = failed.filter((call) => call.changed)
  const lines = [
    ...line("May have happened, so check before doing it again", unknown),
    ...line("Done, and still in effect", done),
    ...line(
      ANSWERED,
      completed.filter((call) => call.recovery === "mcp")
    ),
    ...line("Rolled", rolls, rolled),
    ...line("Failed after changing something", partly),
    ...line(
      "Failed",
      failed.filter((call) => !call.changed)
    ),
    ...line("Not done", is("refused", "cancelled"))
  ]
  const kept = completed.length + rolls.length + partly.length + unknown.length > 0
  return [
    ...(kept
      ? [
          options.succeeded
            ? `What this script did. ${REPEATING}`
            : `The script failed, but what it had already done stays. ${REPEATING}`
        ]
      : []),
    ...lines,
    ...(options.notes ?? [])
  ].join("\n")
}
