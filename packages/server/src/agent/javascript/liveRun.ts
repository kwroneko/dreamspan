// What a running agent does about its JavaScript mode (spec/JAVASCRIPT.md §§3, 7): the frozen
// record read back, or made from the run's final offer, and the small checks its loop asks for.
// session.ts wires the results into the loop. Nothing here runs a script or calls a tool.
//
// A run never goes on another way than it was frozen: a record that can't be read, or that doesn't
// match the run, is refused before a request is sent, not answered with direct calls.
import { isDeepStrictEqual } from "node:util"
import { JAVASCRIPT_RELEASED } from "@dreamspan/shared/javaScriptMode.ts"
import { SCRIPT_CALL_PREFIX } from "@dreamspan/shared/scriptJournal.ts"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { AssistantMessage, Message, Tool } from "@earendil-works/pi-ai"
import { argsDigest } from "../approvals.ts"
import { BAD_ARGS } from "../dispatcher.ts"
import type { RunJavaScript } from "../javaScript.ts"
import { loadedSet, type Skill } from "../toolLoading.ts"
import type { FrozenTool } from "../tools.ts"
import { type CatalogInput, CatalogRefused, type JavaScriptCatalog, javaScriptCatalog, RUN_JS } from "./catalog.ts"
import { forkOffer, freezeJavaScript, type FrozenJavaScript, type WireOffer, wireOffer } from "./wireOffer.ts"

/** What a planner adds to the run's record where its offer is final. All of it, or none. */
export interface FrozenRunFields {
  readonly wire?: FrozenJavaScript
  /** The offer as sent. `native`: null in Mixed. */
  readonly offer?: {
    readonly tools: ReadonlyArray<Tool>
    readonly deferred: ReadonlyArray<Tool>
    readonly dispatch: boolean
    readonly native: ReadonlyArray<string> | null
  }
  /** What the catalog is made from; its `outputs` as a plain record. */
  readonly catalog?: Omit<CatalogInput, "functions" | "outputs"> & {
    readonly outputs?: Readonly<Record<string, unknown>>
  }
  /** Saved functions; none can run until the host binds them (`JavaScriptHost.prepare`). */
  readonly functions?: ReadonlyArray<unknown>
  readonly libraryVersion?: string
}

export interface LiveJavaScript {
  readonly mode: FrozenJavaScript["mode"]
  /** What scripts may call. */
  readonly catalog: JavaScriptCatalog
  /** `run_js` as this run sends it. */
  readonly tool: FrozenTool
  readonly offer: WireOffer
}

/** The run can't go on as it was frozen; the message is for the user. */
export class LiveJavaScriptRefused extends Error {}

const refused = (why: string) => new LiveJavaScriptRefused(`${why} Regenerate it.`)
const UNREADABLE = "How this reply runs JavaScript couldn't be read, so it can't go on."
const MISMATCH = "This reply's tools don't match the ones it started with, so it can't go on."

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const isTool = (value: unknown): value is Tool =>
  isObject(value) &&
  typeof value.name === "string" &&
  typeof value.description === "string" &&
  isObject(value.parameters)
const isTools = (value: unknown): value is ReadonlyArray<Tool> => Array.isArray(value) && value.every(isTool)
const isNames = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((name) => typeof name === "string")
const sameNames = (a: Iterable<string>, b: Iterable<string>) => {
  const [left, right] = [new Set(a), new Set(b)]
  return left.size === right.size && [...left].every((name) => right.has(name))
}
const names = (tools: ReadonlyArray<{ readonly name: string }>) => tools.map((tool) => tool.name)

/** The planner's fields, checked for shape. Undefined when it added none of them. */
const savedFields = (record: RunJavaScript & FrozenRunFields) => {
  const { wire, offer, catalog, functions, libraryVersion } = record
  if ([wire, offer, catalog, functions, libraryVersion].every((field) => field === undefined)) return undefined
  if (
    !isObject(wire) ||
    wire.mode !== record.mode ||
    !isTool(wire.tool) ||
    wire.tool.name !== RUN_JS ||
    !isNames(wire.controls) ||
    !isObject(catalog) ||
    !Array.isArray(catalog.tools) ||
    !catalog.tools.every(isTool) ||
    (functions !== undefined && !Array.isArray(functions)) ||
    (offer !== undefined &&
      (!isObject(offer) ||
        !isTools(offer.tools) ||
        !isTools(offer.deferred) ||
        typeof offer.dispatch !== "boolean" ||
        (record.mode === "only" ? !isNames(offer.native) : offer.native !== null)))
  )
    throw refused(UNREADABLE)
  return { wire, offer, catalog, functions, libraryVersion }
}

/**
 * The run's JavaScript as it goes out and as its scripts see it, or undefined when it's off.
 * Throws `LiveJavaScriptRefused`.
 */
export const liveJavaScript = (input: {
  readonly javaScript: RunJavaScript | undefined
  /** Every definition this actor may call, with its `deferred` flags; native controls included. */
  readonly callable: ReadonlyArray<FrozenTool>
  /** Definitions only its scripts may call. */
  readonly scriptOnly: ReadonlyArray<FrozenTool>
  /** The direct offer as it would go out without JavaScript. */
  readonly direct: ReadonlyArray<Tool>
  readonly deferred: ReadonlyArray<Tool>
  readonly dispatch: boolean
  /** A fork's: its parent's definitions, exactly as sent. */
  readonly parentTools: ReadonlyArray<Tool> | undefined
  readonly skills: ReadonlyArray<Skill>
  readonly vision: boolean
  /** The host can bind saved functions and scratch (`JavaScriptHost.prepare`). */
  readonly prepares: boolean
}): LiveJavaScript | undefined => {
  const record = input.javaScript as (RunJavaScript & FrozenRunFields) | undefined
  if (record === undefined || record.mode === "off") return undefined
  const { mode } = record
  try {
    const saved = savedFields(record)
    // Only a server with the feature still off has records a planner didn't finish. They're made
    // from the run's own frozen offer in the same mode, so it never goes on with direct calls.
    if (!saved && JAVASCRIPT_RELEASED) throw refused("How this reply runs JavaScript wasn't saved, so it can't go on.")
    if (!input.prepares && (saved?.functions?.length || saved?.catalog.scratch === true))
      throw refused("This reply uses saved functions or kept values, which can't run here yet.")
    const catalog = javaScriptCatalog(
      saved
        ? { ...saved.catalog, outputs: new Map(Object.entries(saved.catalog.outputs ?? {})) }
        : { tools: [...input.callable, ...input.scriptOnly], groups: input.skills, images: input.vision }
    )
    if (saved?.libraryVersion !== undefined && saved.libraryVersion !== catalog.libraryVersion)
      throw refused("This reply started with another version of the JavaScript library, so it can't go on.")
    // A script calls nothing the run doesn't have.
    const own = new Set(names([...input.callable, ...input.scriptOnly]))
    if (names(catalog.tools).some((name) => !own.has(name))) throw refused(MISMATCH)

    const fork = input.parentTools
    const parentTool = fork?.find((tool) => tool.name === RUN_JS)
    if (fork && !parentTool) throw refused(MISMATCH)
    // Also checks saved fields against this run: what's callable natively, and that nothing is lost.
    const made = freezeJavaScript({
      mode,
      catalog,
      direct: fork ? input.callable.filter((tool) => tool.name !== RUN_JS) : input.direct,
      // Its parent's may wait there without being its own.
      deferred: fork ? [] : input.deferred,
      ...(saved?.catalog.controls ? { controls: saved.catalog.controls } : {})
    })!
    const wire: FrozenJavaScript =
      saved?.wire ??
      (fork
        ? {
            mode,
            tool: { ...made.tool, ...parentTool! },
            controls: names(fork).filter((name) => name !== RUN_JS),
            guidance: null
          }
        : made)
    const offer = fork
      ? forkOffer({
          parent: {
            tools: fork,
            deferred: mode === "only" ? [] : input.deferred,
            dispatch: mode !== "only" && input.dispatch
          },
          javaScript: wire,
          own: input.callable
        })
      : wireOffer({ direct: input.direct, deferred: input.deferred, dispatch: input.dispatch, javaScript: wire })
    if (saved && !fork && mode === "only" && !sameNames(wire.controls, made.controls)) throw refused(MISMATCH)
    if (!saved?.offer) return { mode, catalog, tool: wire.tool, offer }
    // Its bytes are the ones sent before; what they offer has to be what this run can answer.
    const { tools, deferred, dispatch, native } = saved.offer
    if (
      dispatch !== offer.dispatch ||
      !sameNames(names(tools), names(offer.tools)) ||
      !sameNames(names(deferred), names(offer.deferred)) ||
      (native !== null && !sameNames(native, offer.native ?? []))
    )
      throw refused(MISMATCH)
    return {
      mode,
      catalog,
      tool: wire.tool,
      offer: { tools: fork ?? tools, deferred, dispatch, native: offer.native }
    }
  } catch (error) {
    if (error instanceof LiveJavaScriptRefused) throw error
    if (error instanceof CatalogRefused)
      throw new LiveJavaScriptRefused(`JavaScript can't be offered with this reply's tools. ${error.message}`)
    throw refused(UNREADABLE)
  }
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

/**
 * The run's direct actions that may have happened. Several calls can have made the same one, so a
 * call that turns out to have a definite end takes only itself away.
 */
export const uncertainDirect = (known: ReadonlyArray<UncertainAction>) => {
  const calls = new Map<string, Set<string>>()
  const add = ({ toolCallId, digest }: UncertainAction) => {
    calls.set(digest, (calls.get(digest) ?? new Set()).add(toolCallId))
  }
  known.forEach(add)
  return {
    has: (digest: string) => (calls.get(digest)?.size ?? 0) > 0,
    add,
    settle: ({ toolCallId, digest }: UncertainAction) => {
      calls.get(digest)?.delete(toolCallId)
    }
  }
}
