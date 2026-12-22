// What a running agent does about its JavaScript mode (spec/JAVASCRIPT.md §§3, 7): the plan its
// planner froze (javaScript.ts), checked against the run, and the small checks its loop asks for.
// session.ts wires the results into the loop. Nothing here runs a script or calls a tool. The saved
// functions of its scripts (§9) are bound here too (`liveFunctions`).
//
// A run never goes on another way than it was frozen: one without its whole plan, or whose plan
// doesn't match what it sends, is refused before a request is sent. No part is ever made up here.
import { isDeepStrictEqual } from "node:util"
import { SCRIPT_CALL_PREFIX } from "@dreamspan/shared/scriptJournal.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { AssistantMessage, Message, Tool } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import { agentFunctions } from "../../functions/FunctionStore.ts"
import { argsDigest } from "../approvals.ts"
import { BAD_ARGS } from "../dispatcher.ts"
import { hasWholePlan, type RunJavaScript, runCatalog, runWire } from "../javaScript.ts"
import { scrubbedJsonText } from "../structuredData.ts"
import { loadedSet } from "../toolLoading.ts"
import type { FrozenTool, ToolContext } from "../tools.ts"
import { CatalogRefused, type JavaScriptCatalog, RUN_JS } from "./catalog.ts"
import { runFunctions } from "./runFunctions.ts"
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
}): LiveJavaScript | undefined => {
  const { javaScript, direct, deferred, dispatch, forkOwn } = input
  if (javaScript === undefined || javaScript.mode === "off") return undefined
  const { mode, wire } = javaScript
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
  try {
    const catalog = runCatalog(javaScript)
    if (catalog.libraryVersion !== javaScript.libraryVersion)
      throw refused("This reply started with another version of the JavaScript library, so it can't go on.")
    return { mode, catalog, tool: wire.tool, offer }
  } catch (error) {
    if (error instanceof LiveJavaScriptRefused) throw error
    if (error instanceof CatalogRefused)
      throw new LiveJavaScriptRefused(`JavaScript can't be offered with this reply's tools. ${error.message}`)
    throw refused(UNREADABLE)
  }
}

/**
 * What gives the scripts of one actor their `fn`, for its host: the table the run froze, moved on by
 * its own scripts (runFunctions.ts), and documented by the same revisions. An empty table gives an
 * empty `fn`. Undefined where the run froze none (null): its scripts have no `fn` at all. Make it once
 * for a live run, and pass it every report.
 */
export const liveFunctions = (run: {
  readonly javaScript: Pick<RunJavaScript, "catalog" | "functions" | "appliedScripts">
  /** Made from that record. */
  readonly catalog: JavaScriptCatalog
  /** The receipt scope, as `journal` has it. */
  readonly scope: string | null
  readonly journal: Parameters<typeof runFunctions>[0]["journal"]
  /** The actor's own, as a call has it now. Its reader adds `scope` to receipt ids. */
  readonly context: (toolCallId: string) => ToolContext
}): Required<Pick<JavaScriptHost, "prepare" | "onCall" | "onEnd">> | undefined => {
  const { javaScript, scope, journal } = run
  const { functions: initial, appliedScripts: applied } = javaScript
  if (!initial) return undefined
  let functions: ReturnType<typeof runFunctions> | undefined
  let documented = { table: initial, catalog: run.catalog }
  return {
    prepare: ({ scriptId, callId, restarted }) =>
      Effect.suspend(() => {
        const context = run.context(callId)
        functions ??= runFunctions({ initial, applied, scope, journal, context })
        return functions.prepare({ scriptId, restarted }).pipe(
          Effect.tapError((error) => Effect.logWarning(`run_js: ${error.message}`)),
          Effect.map((table) => {
            if (table !== documented.table) documented = { table, catalog: runCatalog(javaScript, table) }
            // Where the actor is now: each use is checked there.
            return { catalog: documented.catalog, functions: { table, load: agentFunctions(context).load } }
          }),
          // The host records the script as failed, and doesn't run it.
          Effect.orDie
        )
      }),
    onCall: (call) => Effect.suspend(() => functions?.onCall(call) ?? Effect.void),
    onEnd: (end) => Effect.suspend(() => functions?.onEnd(end) ?? Effect.void)
  }
}

const ranScript = (messages: ReadonlyArray<AgentMessage>): boolean =>
  messages.some(
    (message) =>
      message.role === "assistant" && message.content.some((part) => part.type === "toolCall" && part.name === RUN_JS)
  )

/**
 * Why a run's scratch starts empty though its transcript has scripts that may have kept something, or
 * undefined where it has none. `own`: where its own work starts, after what a fork was given of its
 * parent's. `receiptStart`: where this run's does, after what a follow-up carries on from.
 * `restarted`: the server had stopped under the run it carries on, which a follow-up may do too.
 */
export const scratchAfter = (
  transcript: ReadonlyArray<AgentMessage>,
  at: { readonly own: number; readonly receiptStart: number; readonly restarted: boolean }
): "resumed" | "restarted" | "ended" | "forked" | undefined =>
  ranScript(transcript.slice(at.own))
    ? at.restarted
      ? "restarted"
      : ranScript(transcript.slice(at.receiptStart))
        ? "resumed"
        : "ended"
    : ranScript(transcript)
      ? "forked"
      : undefined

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

/**
 * In place of a digest, for an uncertain action whose secrets couldn't be read when it ended: one
 * taken anyway would be stored with a secret in it. No script calls its tool in that turn.
 */
export const uncheckedAction = (tool: string) => `unchecked:${tool}`

/**
 * In place of a digest, for an uncertain action of a workflow stage in a turn without scripts: no
 * secrets are read there. A later run of the turn that has scripts compares the call's arguments.
 */
export const openAction = (tool: string) => `open:${tool}`

/** One direct call that may have acted, by `actionDigest`, `uncheckedAction` or `openAction`. */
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
  /** As its tool took them, after its schema converted what the model wrote. Secrets included, so in memory only. */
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
    /** `digest`: as the call's result records it, an `uncheckedAction` too. */
    add: (action: DirectAction, digest: string) => {
      spoken.add(key(action))
      open.set(key(action), { action, digest })
    },
    settle: (action: DirectAction) => {
      spoken.add(key(action))
      open.delete(key(action))
    },
    /**
     * Whether one of them is this action. `digestOf` is the asking run's own, applied to both sides:
     * each run takes out the secrets it knows, as they are when it asks. A recorded digest may be
     * from before a key changed.
     */
    has: (tool: string, args: unknown, digestOf: (tool: string, args: unknown) => string) => {
      const digest = digestOf(tool, args)
      return [...open.values()].some(
        (known) =>
          known.digest === digest ||
          (known.action?.tool === tool && digestOf(known.action.tool, known.action.args) === digest)
      )
    },
    /** One of the tool's actions can't be compared, whichever stage made it. */
    unchecked: (tool: string) => [...open.values()].some(({ digest }) => digest === uncheckedAction(tool))
  }
}
export type UncertainDirect = ReturnType<typeof makeUncertainDirect>
