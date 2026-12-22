// What a provider is sent when a run has JavaScript (spec/JAVASCRIPT.md §3): today's direct offer
// with `run_js` added (Mixed), or `run_js` and the native controls alone (Only), and which direct
// calls and load points go with it. Off is today's offer, untouched. Pure, and decided from the
// frozen run, so a preview, the run and its Resume agree. The callable tools are the catalog's:
// nothing here grants a call.
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { Message, Tool } from "@earendil-works/pi-ai"
import type { ToolLoadingRequest } from "../../providers/toolLoading.ts"
import { CALL_TOOL, dispatcherMessages, missingTool } from "../dispatcher.ts"
import { loadedBy, pairedLoads } from "../toolLoading.ts"
import type { FrozenTool } from "../tools.ts"
import { CatalogRefused, type JavaScriptCatalog, NATIVE_TOOLS, RUN_JS } from "./catalog.ts"
import { javaScriptOnlyGuidance, runJavaScriptDefinition } from "./offer.ts"

/** A run's effective mode, resolved before planning: inheritance and availability aren't decided here. */
export type JavaScriptMode = "off" | "mixed" | "only"

/** What a run's snapshot keeps, as plain JSON: a Resume sends these bytes, not newly written ones. */
export interface FrozenJavaScript {
  readonly mode: Exclude<JavaScriptMode, "off">
  /** The `run_js` definition as sent. */
  readonly tool: FrozenTool
  /** The native controls, in the offer's order. Decided once: later requests and Resume go by this list alone. */
  readonly controls: ReadonlyArray<string>
  /** Only's instructions, for the frozen prefix; null in Mixed, whose definition says enough. */
  readonly guidance: string | null
}

type Named = Pick<Tool, "name">

/** The names called natively in every mode, each once, in the offer's order. A deferred one counts too. */
const nativeControls = (tools: ReadonlyArray<Named>, more: ReadonlyArray<string>): Array<string> => [
  ...new Set(
    tools.flatMap(({ name }) =>
      name !== RUN_JS && name !== CALL_TOOL && (NATIVE_TOOLS.has(name) || more.includes(name)) ? [name] : []
    )
  )
]

/** A control goes with every request, so it never waits for a load. */
const immediate = <T extends Named>(tool: T): T => {
  if (!("deferred" in tool)) return tool
  const { deferred: _deferred, ...rest } = tool
  return rest as unknown as T
}

const quoted = (name: string) => JSON.stringify(name.slice(0, 80))
const reserved = () => new CatalogRefused(`A tool can't be called ${quoted(RUN_JS)}: scripts are submitted with it.`)

/**
 * Freezes a fresh run's JavaScript, or null when it's off. `direct` and `deferred` are the offer
 * `offeredTools` is given; `controls` the names given to the catalog beyond the built-in ones.
 * Throws `CatalogRefused` for a work tool called `run_js`, a control that the catalog also offers
 * to scripts and, in Only, a work tool that the catalog doesn't have: nothing could call it any more.
 */
export const freezeJavaScript = (input: {
  readonly mode: JavaScriptMode
  readonly catalog: JavaScriptCatalog
  readonly direct: ReadonlyArray<Named>
  readonly deferred?: ReadonlyArray<Named>
  readonly controls?: ReadonlyArray<string>
}): FrozenJavaScript | null => {
  const { mode, catalog } = input
  if (mode === "off") return null
  const tools = [...input.direct, ...(input.deferred ?? [])]
  if (tools.some((tool) => tool.name === RUN_JS)) throw reserved()
  const controls = nativeControls(tools, input.controls ?? [])
  const native = new Set([...controls, ...(input.controls ?? [])])
  const both = catalog.tools.find((tool) => native.has(tool.name))
  if (both) throw new CatalogRefused(`${quoted(both.name)} can't be both a native control and a tool for scripts.`)
  if (mode === "only") {
    const reachable = new Set([RUN_JS, CALL_TOOL, ...controls, ...catalog.tools.map((tool) => tool.name)])
    const lost = tools.find((tool) => !reachable.has(tool.name))
    if (lost) throw new CatalogRefused(`${quoted(lost.name)} can't be called from JavaScript.`)
  }
  return {
    mode,
    tool: runJavaScriptDefinition(catalog),
    controls,
    guidance: mode === "only" ? javaScriptOnlyGuidance(catalog, controls) : null
  }
}

/**
 * The definitions to send, from the direct offer: the same array when JavaScript is off, that
 * offer and then `run_js` in Mixed, so what's before it keeps its bytes, and `run_js` with the
 * frozen controls, in their frozen order, in Only. `runJs` is the frozen definition in the offer's
 * own form, so a request (`Tool`) and a snapshot or preview (`FrozenTool`) select alike. An offer
 * read back from a snapshot may hold the frozen `run_js` already; any other tool of that name is refused.
 */
export const offeredTools = <T extends Pick<Tool, "name" | "description"> & { readonly parameters: unknown }>(
  direct: ReadonlyArray<T>,
  deferred: ReadonlyArray<T>,
  javaScript: FrozenJavaScript | null,
  runJs: T | undefined
): ReadonlyArray<T> => {
  if (!javaScript || !runJs) return direct
  const all = [...direct, ...deferred]
  const text = ({ name, description, parameters }: T) => JSON.stringify([name, description, parameters])
  if (all.some((tool) => tool.name === RUN_JS && text(tool) !== text(runJs))) throw reserved()
  return javaScript.mode === "only"
    ? [runJs, ...javaScript.controls.flatMap((name) => all.find((tool) => tool.name === name) ?? []).map(immediate)]
    : [...direct.filter((tool) => tool.name !== RUN_JS), runJs]
}

/** One run's offer on the wire: the same for each of its requests. */
export interface WireOffer {
  /** Every definition the provider is sent. */
  readonly tools: ReadonlyArray<Tool>
  /** Definitions that travel at their load points. Empty in Only, whose scripts call them as they are. */
  readonly deferred: ReadonlyArray<Tool>
  /** Deferred tools are called through `call_tool`. */
  readonly dispatch: boolean
  /** The only names the model may call directly, or null where today's rules decide. */
  readonly native: ReadonlySet<string> | null
}

export const wireOffer = (input: {
  /** This actor's direct offer as assembled today: controls, native deferred declarations and `call_tool` included. */
  readonly direct: ReadonlyArray<Tool>
  /** Every deferred definition, whether or not `direct` declares it. */
  readonly deferred: ReadonlyArray<Tool>
  readonly dispatch: boolean
  readonly javaScript: FrozenJavaScript | null
}): WireOffer => {
  const { direct, deferred, javaScript } = input
  const runJs = javaScript
    ? ({
        name: javaScript.tool.name,
        description: javaScript.tool.description,
        parameters: javaScript.tool.parameters
      } as Tool)
    : undefined
  const tools = offeredTools(direct, deferred, javaScript, runJs)
  const only = javaScript?.mode === "only"
  return {
    tools,
    deferred: only ? [] : deferred,
    dispatch: !only && input.dispatch,
    native: only ? new Set(tools.map((tool) => tool.name)) : null
  }
}

/**
 * A fork's offer: its parent's whole wire, exactly, so that the shared turns keep their bytes, load
 * points included, and the provider reads them from cache. `javaScript` is the parent's too. `own`
 * is what the fork itself may use, never the parent's offer: it alone decides which of the declared
 * controls the fork may call. Give `requestLoading` and `wireMessages` the parent's script loads
 * with the fork's own.
 */
export const forkOffer = (input: {
  readonly parent: Pick<WireOffer, "tools" | "deferred" | "dispatch">
  readonly javaScript: FrozenJavaScript | null
  readonly own: ReadonlyArray<Named>
}): WireOffer => {
  const { tools, deferred, dispatch } = input.parent
  const own = namesOf(input.own)
  return {
    tools,
    deferred,
    dispatch,
    native:
      input.javaScript?.mode === "only"
        ? new Set([RUN_JS, ...input.javaScript.controls.filter((name) => own.has(name))])
        : null
  }
}

/**
 * Why a direct call can't run, or undefined where today's checks decide. Ask before anything else
 * about the call, a dangling one on Resume included. The answer is the same for every name, so it
 * doesn't tell which tools exist.
 */
export const directRefusal = (offer: Pick<WireOffer, "native">, name: string): string | undefined =>
  !offer.native || offer.native.has(name)
    ? undefined
    : `${missingTool(name.slice(0, 64))}. Do all work through ${RUN_JS}.`

/**
 * What scripts loaded, from the host's record of the loading calls inside them, never from what a
 * script returned. A finished script's result carries it itself (`scriptLoadDetails`,
 * toolLoading.ts), so this is only for a caller whose record isn't in the transcript yet.
 * `occurrence` says which call with that id it was, counting from 0 through the messages it's used
 * with, since turns carried from an earlier run can have the same ids.
 */
export type ScriptLoads = ReadonlyArray<{
  readonly toolCallId: string
  readonly occurrence: number
  readonly names: ReadonlyArray<string>
}>

/**
 * Places each run's record in one transcript. `parts` are all of its messages in order, split by
 * the run they come from; `loads` is that run's record by outer call id, which is unique within a
 * run. A record whose call isn't in its part any more is left out.
 */
export const scriptLoads = (
  parts: ReadonlyArray<{
    readonly messages: ReadonlyArray<AgentMessage | Message>
    readonly loads?: ReadonlyMap<string, ReadonlyArray<string>>
  }>
): ScriptLoads => {
  const occurrences = new Map<string, number>()
  return parts.flatMap(({ messages, loads }) =>
    messages
      .flatMap((message) => (message.role === "assistant" ? message.content : []))
      .flatMap((part) => {
        if (part.type !== "toolCall") return []
        const occurrence = occurrences.get(part.id) ?? 0
        occurrences.set(part.id, occurrence + 1)
        const names = part.name === RUN_JS ? loads?.get(part.id) : undefined
        return names ? [{ toolCallId: part.id, occurrence, names }] : []
      })
  )
}

/**
 * Load points of direct calls and scripts, in transcript order, each tool at its first one. A
 * script in `scripts` loaded what that says; any other, what its own result carries.
 */
const allLoadPoints = (
  messages: ReadonlyArray<AgentMessage | Message>,
  deferred: ReadonlySet<string>,
  scripts: ScriptLoads = []
) =>
  pairedLoads(
    messages,
    deferred,
    (result, occurrence) =>
      (result.toolName === RUN_JS
        ? scripts.find((s) => s.toolCallId === result.toolCallId && s.occurrence === occurrence)?.names
        : undefined) ?? loadedBy(result)
  )

/**
 * The deferred tools loaded so far, for the loaders and Resume, in every mode: Only keeps real
 * loads although its requests carry none. `deferred` is this actor's own.
 */
export const loadedTools = (
  messages: ReadonlyArray<AgentMessage | Message>,
  deferred: ReadonlySet<string>,
  scripts?: ScriptLoads
): ReadonlySet<string> => new Set(allLoadPoints(messages, deferred, scripts).flatMap((point) => point.names))

const namesOf = (tools: ReadonlyArray<Named>) => new Set(tools.map((tool) => tool.name))

/**
 * What the provider transforms are told about deferred tools in one request. Undefined when none
 * travel: nothing is deferred, Only, or a native wire's last request without its tools.
 */
export const requestLoading = (
  offer: WireOffer,
  messages: ReadonlyArray<Message>,
  request: { readonly api: string; readonly offerTools: boolean; readonly scripts?: ScriptLoads }
): ToolLoadingRequest | undefined => {
  if (offer.deferred.length === 0 || !(request.offerTools || offer.dispatch)) return undefined
  return {
    api: offer.dispatch ? "dispatcher" : request.api,
    deferred: offer.deferred,
    loads: allLoadPoints(messages, namesOf(offer.deferred), request.scripts)
  }
}

/** The transcript as this offer sends it: through the dispatcher where it's used, else as it is. */
export const wireMessages = (
  offer: WireOffer,
  messages: ReadonlyArray<Message>,
  scripts?: ScriptLoads
): ReadonlyArray<Message> =>
  offer.dispatch
    ? dispatcherMessages(messages, offer.deferred, allLoadPoints(messages, namesOf(offer.deferred), scripts))
    : messages
