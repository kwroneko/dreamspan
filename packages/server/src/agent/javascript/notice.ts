// What the host says about a script's tool calls beside the script's own result (spec/JAVASCRIPT.md
// §4, §6): what is done and stays, the rolls made, and what may have happened, whether or not the
// script mentions it. It becomes the result's frame, outside the quoted data, so it holds nothing a
// tool, server or script wrote: names, our own ids, and a roll's checked numbers.
import type { ScriptOutcome, ScriptRecovery } from "@dreamspan/shared/scriptJournal.ts"
import { escapeToolData } from "../toolData.ts"

export interface NoticedCall {
  readonly callId: string
  readonly tool: string
  readonly recovery: ScriptRecovery
  /** As recorded; undefined when it couldn't be. */
  readonly status: ScriptOutcome | undefined
  readonly args: Readonly<Record<string, unknown>>
  /** The tool's structured result. */
  readonly data?: unknown
  /** It reported changes it had already made. */
  readonly changed: boolean
}

const ROLL = "roll_dice"
/** Calls named in one line. The page a model is shown must keep most of its room for the result. */
const LISTED = 12

const nameOf = (tool: string) => escapeToolData(tool.slice(0, 64).replace(/\s+/g, " "))
const named = (call: NoticedCall) => `${nameOf(call.tool)} (${call.callId})`

/** "1d20+4 = 17", from the numbers alone: the reason for a roll is the script's text. */
const rolled = (call: NoticedCall) => {
  const { normalized, total } = (call.data ?? {}) as { readonly normalized?: unknown; readonly total?: unknown }
  const known =
    typeof normalized === "string" && /^[0-9dhkl+\- ]{1,120}$/.test(normalized) && Number.isSafeInteger(total)
  const hidden = call.args["hidden"] === true ? "hidden, " : ""
  return known ? `${normalized} = ${String(total)} (${hidden}${call.callId})` : named(call)
}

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
  const acting = calls.filter((call) => call.recovery !== "read" && call.tool !== ROLL)
  const is = (...statuses: ReadonlyArray<ScriptOutcome | undefined>) =>
    acting.filter((c) => statuses.includes(c.status))
  const unknown = is("unknown", undefined)
  const done = is("completed")
  const rolls = calls.filter((call) => call.tool === ROLL && call.status === "completed")
  const failed = is("failed")
  const partly = failed.filter((call) => call.changed)
  const lines = [
    ...line("May have happened, so check before doing it again", unknown),
    ...line("Done, and still in effect", done),
    ...line("Rolled", rolls, rolled),
    ...line("Failed after changing something", partly),
    ...line(
      "Failed",
      failed.filter((call) => !call.changed)
    ),
    ...line("Not done", is("refused", "cancelled"))
  ]
  const kept = done.length + rolls.length + partly.length + unknown.length > 0
  return [
    ...(kept
      ? [
          options.succeeded
            ? "What this script did. Don't repeat it."
            : "The script failed, but what it had already done stays. Don't repeat it."
        ]
      : []),
    ...lines,
    ...(options.notes ?? [])
  ].join("\n")
}
