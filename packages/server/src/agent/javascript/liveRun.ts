// What a running agent does about its JavaScript mode (spec/JAVASCRIPT.md §§3, 7): the plan its
// planner froze (javaScript.ts), checked against the run, and the small checks its loop asks for.
// session.ts wires the results into the loop. Nothing here runs a script or calls a tool.
//
// A run never goes on another way than it was frozen: one without its whole plan, or whose plan
// doesn't match what it sends, is refused before a request is sent. No part is ever made up here.
import { isDeepStrictEqual } from "node:util"
import { SCRIPT_CALL_PREFIX } from "@dreamspan/shared/scriptJournal.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { AssistantMessage, Message, Tool } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import { argsDigest } from "../approvals.ts"
import { BAD_ARGS } from "../dispatcher.ts"
import { hasWholePlan, type RunJavaScript, runCatalog, runWire } from "../javaScript.ts"
import { scrubbedJsonText } from "../structuredData.ts"
import { loadedSet } from "../toolLoading.ts"
import type { FrozenTool } from "../tools.ts"
import { CatalogRefused, type JavaScriptCatalog, RUN_JS } from "./catalog.ts"
import type { JavaScriptHost } from "./runTool.ts"
import { forkOffer, type FrozenJavaScript, type WireOffer, wireOffer } from "./wireOffer.ts"

export interface LiveJavaScript {
  readonly mode: FrozenJavaScript["mode"]
  /** What scripts may call. */
  readonly catalog: JavaScriptCatalog
  /** `run_js` as this run sends it. */
  readonly tool: FrozenTool
  /** The frozen offer, byte for byte. */
  readonly offer: WireOffer
  /** What each script starts with beyond the catalog, where the run's host doesn't say. */
  readonly prepare?: NonNullable<JavaScriptHost["prepare"]>
}

/** The run can't go on as it was frozen; the message is for the user. */
export class LiveJavaScriptRefused extends Error {}

const refused = (why: string) => new LiveJavaScriptRefused(`${why} Regenerate it.`)
const UNREADABLE = "How this reply runs JavaScript wasn't saved whole, so it can't go on."
const MISMATCH = "This reply's tools don't match the ones it started with, so it can't go on."

const sameNames = (a: Iterable<string>, b: Iterable<string>) => {
  const [left, right] = [new Set(a), new Set(b)]
  return left.size === right.size && [...left].every((name) => right.has(name))
}
const names = (tools: ReadonlyArray<{ readonly name: string }>) => tools.map((tool) => tool.name)

/** `fn` for a run whose table is empty: there, with nothing in it. */
const EMPTY_FUNCTIONS = `Object.defineProperty(globalThis, "fn", { value: Object.freeze(Object.create(null)), enumerable: true })`

/**
 * The run's JavaScript as it goes out and as its scripts see it, or undefined when it's off: its
 * frozen plan, by `runWire` and `runCatalog` alone. Throws `LiveJavaScriptRefused`.
 *
 * Tools the run has lost since (a server removed, a grant turned off) refuse nothing: the plan
 * still names them, and a call to one fails as unavailable.
 */
export const liveJavaScript = (input: {
  readonly javaScript: RunJavaScript | undefined
  /** The direct offer as it would go out without JavaScript. A fork's: its parent's definitions. */
  readonly direct: ReadonlyArray<Tool>
  readonly deferred: ReadonlyArray<Tool>
  readonly dispatch: boolean
  /** For a fork: the definitions it may use itself. */
  readonly forkOwn?: ReadonlyArray<Pick<FrozenTool, "name">> | undefined
  /** The run's host can bind saved functions (`JavaScriptHost.prepare`). */
  readonly bindsFunctions: boolean
}): LiveJavaScript | undefined => {
  const { javaScript, direct, deferred, dispatch, forkOwn, bindsFunctions } = input
  if (javaScript === undefined || javaScript.mode === "off") return undefined
  const { mode, wire, functions } = javaScript
  const offer = runWire(javaScript)
  if (!hasWholePlan(javaScript) || !wire || !offer || wire.mode !== mode || wire.tool.name !== RUN_JS)
    throw refused(UNREADABLE)
  // Its bytes are the frozen ones. What they offer has to be what this run can answer.
  const expected = forkOwn
    ? forkOffer({
        parent: { tools: direct, deferred: offer.deferred, dispatch: offer.dispatch },
        javaScript: wire,
        own: forkOwn
      })
    : wireOffer({ direct, deferred, dispatch, javaScript: wire })
  if (
    offer.dispatch !== expected.dispatch ||
    !sameNames(names(offer.tools), names(expected.tools)) ||
    !sameNames(names(offer.deferred), names(expected.deferred)) ||
    (offer.native === null) !== (expected.native === null) ||
    !sameNames(offer.native ?? [], expected.native ?? [])
  )
    throw refused(MISMATCH)
  if (functions?.length && !bindsFunctions)
    throw new LiveJavaScriptRefused(
      "This reply has saved JavaScript functions, which can't run on this server yet. Set Tool calls to Off, or remove the functions."
    )
  try {
    const catalog = runCatalog(javaScript)
    if (catalog.libraryVersion !== javaScript.libraryVersion)
      throw refused("This reply started with another version of the JavaScript library, so it can't go on.")
    return {
      mode,
      catalog,
      tool: wire.tool,
      offer,
      // Null is a run whose scripts have no `fn` at all.
      ...(functions === null ? {} : { prepare: () => Effect.succeed({ bootstrap: EMPTY_FUNCTIONS }) })
    }
  } catch (error) {
    if (error instanceof LiveJavaScriptRefused) throw error
    if (error instanceof CatalogRefused)
      throw new LiveJavaScriptRefused(`JavaScript can't be offered with this reply's tools. ${error.message}`)
    throw refused(UNREADABLE)
  }
}

/** Whether a kept transcript has a script in it, whose scratch went with the run that made it. */
export const ranScript = (messages: ReadonlyArray<AgentMessage>): boolean =>
  messages.some(
    (message) =>
      message.role === "assistant" && message.content.some((part) => part.type === "toolCall" && part.name === RUN_JS)
  )

/** A call's arguments as they are recorded: `scrub` run on every key, string and number in them. */
export const scrubbedArgs = (args: unknown, scrub: (text: string) => string): unknown => {
  const { text } = scrubbedJsonText(args, { scrub, maxChars: Number.POSITIVE_INFINITY })
  return text === JSON.stringify(args) ? args : (JSON.parse(text) as unknown)
}

/**
 * The definitions one request sends, for counting it and for a summary that reuses its prefix:
 * deferred ones only once loaded, unless `call_tool` carries them as text (`wireDefinitions`). They
 * keep the mark that says so, as in `countedTools`: a summary declares them the way the run does, and
 * knows which loads need a stub. Only defers nothing, so nothing is marked there.
 */
export const countedOffer = (
  offer: WireOffer,
  messages: ReadonlyArray<Message | AgentMessage>
): ReadonlyArray<FrozenTool> => {
  const waits = new Set(names(offer.deferred))
  const deferred = (tool: Tool) => ({ ...tool, deferred: true as const })
  const counted = offer.dispatch
    ? [...offer.tools, ...offer.deferred.map(deferred)]
    : (() => {
        const loaded = loadedSet(messages, waits)
        const declared = new Set(names(offer.tools))
        return [
          ...offer.tools.flatMap((tool) =>
            !waits.has(tool.name) ? [tool] : loaded.has(tool.name) ? [deferred(tool)] : []
          ),
          ...offer.deferred.filter((tool) => loaded.has(tool.name) && !declared.has(tool.name)).map(deferred)
        ]
      })()
  return counted as unknown as ReadonlyArray<FrozenTool>
}

/**
 * Marks each `run_js` call whose arguments weren't the JSON the provider sent: the parser repairs
 * a broken or cut-off one, and half a script must not run. `resolveDispatch` does it with a dispatcher.
 */
export const refuseRepairedScripts = (
  message: AssistantMessage,
  rawArguments: Readonly<Record<string, string>> | undefined
): AssistantMessage => {
  const repaired = (id: string, args: unknown) => {
    const raw = rawArguments?.[id]
    if (raw === undefined) return false
    try {
      return !isDeepStrictEqual(JSON.parse(raw), args)
    } catch {
      return true
    }
  }
  return {
    ...message,
    content: message.content.map((part) =>
      part.type === "toolCall" && part.name === RUN_JS && repaired(part.id, part.arguments)
        ? { ...part, dispatchRefusal: BAD_ARGS }
        : part
    )
  }
}

/** A provider's turn took an id that only this app gives (`usesReservedCallId`). */
export const RESERVED_CALL = `The model used a tool call ID starting with “${SCRIPT_CALL_PREFIX}”, which this app keeps for itself. Regenerate the reply.`

/** The same words as the journal's own refusal (db/scriptJournalOps.ts). */
export const REPEATED_ACTION =
  "This same action was interrupted earlier and may already have happened. It wasn't done again."
export const REPEAT_UNCHECKED =
  "The app couldn't check whether this same action may already have happened, so it wasn't done."

/** One action, for comparing a script's with a direct one. `args` as they are recorded. */
export const actionDigest = (tool: string, args: unknown) => argsDigest({ tool, args: args ?? {} })

/** One direct call that may have acted, by `actionDigest`. */
export interface UncertainAction {
  readonly toolCallId: string
  readonly digest: string
}

/** The direct calls of a kept transcript whose results say so (`details.uncertain`). */
export const uncertainActions = (messages: ReadonlyArray<AgentMessage>): Array<UncertainAction> =>
  messages.flatMap((message) => {
    if (message.role !== "toolResult") return []
    const digest = (message.details as { readonly uncertain?: unknown } | null | undefined)?.uncertain
    return typeof digest === "string" ? [{ toolCallId: message.toolCallId, digest }] : []
  })

/** A direct call as it was made. */
interface DirectAction {
  /** With its workflow stage: stages share these and can reuse a provider's id. */
  readonly toolCallId: string
  readonly tool: string
  /** As its tool took them, after its schema converted what the model wrote. Kept in memory only. */
  readonly args: unknown
}

/**
 * The direct actions of a rollout that may have happened, one set for all its workflow stages.
 * Several calls can have made the same one, so a call that turns out to have a definite end takes
 * only itself away.
 */
export const makeUncertainDirect = () => {
  const open = new Map<string, { readonly action?: DirectAction; readonly digest?: string }>()
  /** Calls a stage has spoken for since it started: storage may still tell of them as they were. */
  const spoken = new Set<string>()
  const key = ({ toolCallId, tool, args }: DirectAction) => JSON.stringify([toolCallId, actionDigest(tool, args)])
  return {
    /** What a kept result says (`uncertainActions`). */
    marked: (known: ReadonlyArray<UncertainAction>) => {
      for (const { toolCallId, digest } of known) open.set(JSON.stringify([toolCallId, digest, "marked"]), { digest })
    },
    /** What storage says of earlier calls. `digest`: the action as a result recorded it. */
    restore: (calls: ReadonlyArray<DirectAction & { readonly digest: string | null }>) => {
      for (const { digest, ...action } of calls)
        if (!spoken.has(key(action))) open.set(key(action), { action, ...(digest === null ? {} : { digest }) })
    },
    add: (action: DirectAction) => {
      spoken.add(key(action))
      open.set(key(action), { action })
    },
    settle: (action: DirectAction) => {
      spoken.add(key(action))
      open.delete(key(action))
    },
    /**
     * Whether one of them is this action. `digestOf` is the asking run's own, applied to both sides:
     * each run takes out the secrets it knows, as they are when it asks.
     */
    has: (tool: string, args: unknown, digestOf: (tool: string, args: unknown) => string) => {
      const digest = digestOf(tool, args)
      return [...open.values()].some(
        (known) =>
          known.digest === digest ||
          (known.action?.tool === tool && digestOf(known.action.tool, known.action.args) === digest)
      )
    }
  }
}
export type UncertainDirect = ReturnType<typeof makeUncertainDirect>
