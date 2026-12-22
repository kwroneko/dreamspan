// Errors as the user reads them. Each tag the server sends (@dreamspan/shared/errors.ts) gets a
// sentence; the server's own messages are shown as given, since they name the problem.
import { BoardRefused } from "@dreamspan/shared/boardsApi.ts"
import { FunctionRefused } from "@dreamspan/shared/functions.ts"
import { FunctionTestRefused } from "@dreamspan/shared/functionTestApi.ts"
import { McpRefused } from "@dreamspan/shared/mcp.ts"
import { PluginRejected } from "@dreamspan/shared/plugins.ts"
import { LcmEstimateChanged } from "@dreamspan/shared/lcm.ts"
import { BinChanged, CannotDeleteLastFork } from "@dreamspan/shared/bin.ts"
import { InvalidNetworkSettings, Unauthorized } from "@dreamspan/shared/api.ts"
import {
  AccountRejected,
  AutoRefused,
  Forbidden,
  LeafMoved,
  ModelKeyTaken,
  NotFound,
  ProviderError,
  ServerError,
  StaleWrite
} from "@dreamspan/shared/errors.ts"
import { ForkNotesChanged, GenerationUnavailable, NotAmendable } from "@dreamspan/shared/chatApi.ts"
import { EditConflict, EditRefused, InvalidDocument } from "@dreamspan/shared/editorApi.ts"
import { StFolderUnreadable } from "@dreamspan/shared/stImportApi.ts"
import { StImportPlanChanged } from "@dreamspan/shared/stReimportPlan.ts"
import { MergeChanged, MergeRefused } from "@dreamspan/shared/mergeApi.ts"
import { NotResumable } from "@dreamspan/shared/agent.ts"
import { ApprovalRefused, EffectUndoRefused, GrantRefused } from "@dreamspan/shared/workshopApi.ts"
import { Cause } from "effect"
import { RpcClientError } from "effect/rpc"
import { UpdateRejected } from "@dreamspan/shared/updates.ts"

export interface AppError {
  readonly tag: string
  readonly message: string
  /** Separate problems, when the server lists them. */
  readonly problems: ReadonlyArray<string>
  /** The provider error's or account rejection's reason, when there is one. */
  readonly reason: string | null
  readonly binConfirmation?: EffectUndoRefused["binConfirmation"]
}

/** "wrong handle or password" → "Wrong handle or password." */
const sentence = (text: string) => {
  const trimmed = text.trim()
  if (trimmed === "") return trimmed
  const capital = trimmed[0]!.toUpperCase() + trimmed.slice(1)
  return /[.!?]$/.test(capital) ? capital : `${capital}.`
}

/** "It's already being resumed." → "it's already being resumed.", to follow a colon. */
const lowerFirst = (text: string) => (text === "" ? text : text[0]!.toLowerCase() + text.slice(1))

const make = (tag: string, message: string, reason: string | null = null, problems: ReadonlyArray<string> = []) => ({
  tag,
  message,
  reason,
  problems
})

/**
 * The user's word for an entity the server names: a message's alternative texts are versions
 * in the code and swipes to the user (DESIGN §3.1, owner 2026-11-23).
 */
const ENTITY_WORDS: Readonly<Record<string, string>> = {
  version: "swipe",
  "generating version": "generating swipe",
  "human version": "swipe",
  "version amendment": "edit of a swipe"
}
const entityWord = (entity: string) => ENTITY_WORDS[entity] ?? entity

/** `useAction` reloads what the write would have changed, so the user sees the latest version. */
const stale = (entity: string) =>
  make(
    "StaleWrite",
    `This ${entityWord(entity)} changed since you opened it, maybe in another tab. The latest version is loaded: check it, then make your change again.`
  )

const CLOSE_CODES: Readonly<Record<number, string>> = {
  1000: "connection closed normally",
  1001: "server restarting or going away",
  1002: "connection protocol error",
  1003: "unsupported message type",
  1006: "connection closed unexpectedly",
  1007: "invalid message data",
  1008: "connection rejected by policy",
  1009: "message too large",
  1011: "server encountered an unexpected error",
  1012: "server restarting",
  1013: "server temporarily overloaded"
}

/** A stored function's refusal: a moved revision and a taken name in the user's words, the rest as given. */
const functionRefused = ({ reason, message }: FunctionRefused) =>
  make(
    "FunctionRefused",
    reason === "stale"
      ? "This function changed since you opened it, maybe by an agent or in another tab. The latest version is loaded: check it, then make your change again."
      : reason === "exists"
        ? "A function with this name exists already. Use another name, or rename the other function first."
        : reason === "missing"
          ? "This function isn't here any more."
          : sentence(message),
    reason
  )

/** Rejects raw internal error names or stack frames so they never leak into user-visible copy. */
const INTERNAL_ERROR_TEXT =
  /\b(?:StorageError|RpcClientError|ServerError|Unhandled(?:PromiseRejection)?|TypeError|Error):?|\bat (?:async )?\S+ \([^\n]+:\d+:\d+\)/

const cleanCloseReason = (value: string | undefined): string | null => {
  if (value === undefined) return null
  const trimmed = value.replace(/\s+/g, " ").trim()
  if (trimmed === "" || trimmed.length > 120 || INTERNAL_ERROR_TEXT.test(trimmed)) return null
  return trimmed
}

const causeText = (cause: unknown): string => {
  if (typeof cause === "string") return cause
  if (cause instanceof Error) return cause.message
  if (typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string") {
    return cause.message
  }
  return ""
}

const transportDetail = (error: RpcClientError.RpcClientError): string | null => {
  const { reason } = error
  switch (reason._tag) {
    case "SocketCloseError": {
      const label = CLOSE_CODES[reason.code] ?? "connection closed"
      const note = cleanCloseReason(reason.closeReason)
      return note ? `${label}, code ${reason.code}: ${note}` : `${label}, code ${reason.code}`
    }
    case "SocketReadError": {
      const text = causeText(reason.cause).toLowerCase()
      if (text.includes("ping timeout")) return "connection timed out waiting for server keepalive"
      if (text.includes("highwatermark")) return "server response exceeded connection buffer limit"
      return "connection interrupted while reading"
    }
    case "SocketOpenError":
      return reason.kind === "Timeout"
        ? "timed out opening the WebSocket connection"
        : "could not open the WebSocket connection"
    case "SocketWriteError":
      return "failed to send the request over the WebSocket"
    case "SocketUpgradeError":
      return "connection upgrade failed"
    case "RpcClientDefect":
      return reason.message === "Error decoding message"
        ? "received an unreadable message from the server"
        : "connection protocol error"
    default:
      return null
  }
}

const describeError = (error: unknown): AppError => {
  if (error instanceof UpdateRejected) return make("UpdateRejected", error.message)
  if (error instanceof PluginRejected) return make("PluginRejected", sentence(error.message))
  if (error instanceof ForkNotesChanged) return make("ForkNotesChanged", error.message)
  if (error instanceof LcmEstimateChanged) return make("LcmEstimateChanged", error.message)
  if (error instanceof CannotDeleteLastFork)
    return make("CannotDeleteLastFork", "A chat keeps at least one branch, so this one can't be deleted.")
  if (error instanceof Unauthorized) return make("Unauthorized", "Your session has ended. Log in again.")
  if (error instanceof RpcClientError.RpcClientError) {
    const detail = transportDetail(error)
    return make(
      "RpcClientError",
      detail
        ? `Can't reach the server (${detail}). Check that it's running.`
        : "Can't reach the server. Check that it's running.",
      error.reason._tag
    )
  }
  if (error instanceof BinChanged)
    return make(
      "BinChanged",
      "The bin or affected branches changed since you opened this confirmation. Close it to reload the bin, then check and confirm again."
    )
  if (error instanceof NotFound)
    return make(
      "NotFound",
      // A library entry is an "item" to the user; a link to one may be stale or mistyped.
      error.entity === "story-persona"
        ? "A workshop beside a story can't use the story's persona or one of its characters. Pick another persona and send again."
        : error.entity === "ref"
          ? "This item was deleted or never existed."
          : `This ${entityWord(error.entity)} doesn't exist any more.`
    )
  if (error instanceof StaleWrite) return stale(error.entity)
  if (error instanceof ProviderError) return make("ProviderError", sentence(error.message), error.reason)
  if (error instanceof AccountRejected) return make("AccountRejected", sentence(error.message), error.reason)
  if (error instanceof Forbidden) return make("Forbidden", sentence(error.message))
  if (error instanceof StFolderUnreadable) return make("StFolderUnreadable", sentence(error.message))
  if (error instanceof StImportPlanChanged) return make("StImportPlanChanged", sentence(error.message))
  if (error instanceof InvalidNetworkSettings) {
    return make("InvalidNetworkSettings", "These settings can't be used:", null, error.problems.map(sentence))
  }
  if (error instanceof ModelKeyTaken) {
    return make("ModelKeyTaken", `This connection already has a model called “${error.key}”.`)
  }
  // Chats
  if (error instanceof AutoRefused)
    return make(
      "AutoRefused",
      error.reason === "settings"
        ? "A setting, preset, model or library entry changed, so nothing more was sent."
        : error.reason === "expired"
          ? "The server restarted, so nothing more was sent."
          : "This chat changed, so nothing more was sent.",
      error.reason
    )
  if (error instanceof LeafMoved)
    return make("LeafMoved", "A newer message arrived meanwhile. The chat is up to date now: try again.")
  if (error instanceof GenerationUnavailable) return make("GenerationUnavailable", sentence(error.message))
  if (error instanceof NotAmendable)
    return make("NotAmendable", "Only a finished message you wrote can be changed in place.")
  if (error instanceof NotResumable)
    return make(
      "NotResumable",
      `This reply can't be carried on: ${lowerFirst(sentence(error.message))}`,
      // Its stored request can still be sent unchanged, if the user chooses to (Message.tsx).
      error.savedRequest ? "saved_request" : null
    )
  if (error instanceof MergeRefused) return make("MergeRefused", sentence(error.message))
  if (error instanceof MergeChanged)
    return make("MergeChanged", "One of the chats changed while this was open. Check what merging brings now.")
  // Workshops: the server's reason, said for the user.
  if (error instanceof EffectUndoRefused)
    return { ...make("EffectUndoRefused", sentence(error.message)), binConfirmation: error.binConfirmation }
  if (error instanceof ApprovalRefused) return make("ApprovalRefused", sentence(error.message))
  if (error instanceof GrantRefused) return make("GrantRefused", sentence(error.message))
  // MCP servers: what to fix, in the server's words for the user.
  if (error instanceof McpRefused) return make("McpRefused", sentence(error.message))
  if (error instanceof BoardRefused) return make("BoardRefused", sentence(error.message), error.reason)
  if (error instanceof FunctionRefused) return functionRefused(error)
  if (error instanceof FunctionTestRefused) return make("FunctionTestRefused", sentence(error.message), error.reason)
  // Editors
  if (error instanceof InvalidDocument) {
    return make("InvalidDocument", "These changes wouldn't make a valid document:", null, error.problems)
  }
  if (error instanceof EditRefused) return make("EditRefused", sentence(error.message))
  if (error instanceof EditConflict) {
    return make("EditConflict", "Some fields changed in the saved version since you started editing them.")
  }
  if (error instanceof ServerError) {
    return make("ServerError", "Something failed on the server. The details are in the server's log.")
  }
  return make("Unknown", "Something went wrong.")
}

const loggedTransportErrors = new WeakSet<object>()

/** Logs a client transport error's underlying reason once to the console for debugging. */
export const logTransportCause = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  if (!(error instanceof RpcClientError.RpcClientError) || loggedTransportErrors.has(error)) return
  loggedTransportErrors.add(error)
  console.warn("[dreamspan] RPC transport error:", error.reason._tag, error.reason)
}

export const describeCause = (cause: Cause.Cause<unknown>): AppError =>
  Cause.hasInterruptsOnly(cause) ? make("Interrupted", "Cancelled.") : describeError(Cause.squash(cause))
