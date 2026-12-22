// What a provider is sent when a run has JavaScript (spec/JAVASCRIPT.md §3): today's direct offer
// with `run_js` added (Mixed), or `run_js` and the native controls alone (Only), and which direct
// calls and load points go with it. Off is today's offer, untouched. Pure, and decided from the
// frozen run, so a preview, the run and its Resume agree. The callable tools are the catalog's:
// nothing here grants a call.
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { Message, Tool } from "@earendil-works/pi-ai"
import type { ToolLoadingRequest } from "../../providers/toolLoading.ts"
import { CALL_TOOL, dispatcherMessages, missingTool } from "../dispatcher.ts"
import { loadPoints } from "../toolLoading.ts"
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
  /** The native controls, in the offer's order. */
  readonly controls: ReadonlyArray<string>
  /** Only's instructions, for the frozen prefix; null in Mixed, whose definition says enough. */
  readonly guidance: string | null
}

type Named = Pick<Tool, "name">

/** The tools called natively in every mode, each once, in the offer's order. A deferred one counts too. */
const nativeControls = <T extends Named>(tools: ReadonlyArray<T>, more: ReadonlyArray<string>): Array<T> => {
  const seen = new Set([RUN_JS, CALL_TOOL])
  return tools.filter(({ name }) => {
    if (seen.has(name) || !(NATIVE_TOOLS.has(name) || more.includes(name))) return false
    seen.add(name)
    return true
  })
}

/**
 * Freezes a fresh run's JavaScript, or null when it's off. `direct` and `deferred` are the offer
 * `offeredTools` is given; `controls` the names given to the catalog beyond the built-in ones.
 * Only refuses a work tool that the catalog doesn't have, since nothing could call it any more.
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
  const controls = nativeControls(tools, input.controls ?? []).map((tool) => tool.name)
  if (mode === "only") {
    const reachable = new Set([RUN_JS, CALL_TOOL, ...controls, ...catalog.tools.map((tool) => tool.name)])
    const lost = tools.find((tool) => !reachable.has(tool.name))
    if (lost) throw new CatalogRefused(`${JSON.stringify(lost.name.slice(0, 80))} can't be called from JavaScript.`)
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
 * native controls in Only. `runJs` is the frozen definition in the offer's own form, so a request
 * (`Tool`) and a snapshot or preview (`FrozenTool`) select alike.
 */
export const offeredTools = <T extends Named>(
  direct: ReadonlyArray<T>,
  deferred: ReadonlyArray<T>,
  javaScript: FrozenJavaScript | null,
  runJs: T | undefined
): ReadonlyArray<T> =>
  !javaScript || !runJs
    ? direct
    : javaScript.mode === "only"
      ? [runJs, ...nativeControls([...direct, ...deferred], javaScript.controls)]
      : [...direct.filter((tool) => tool.name !== RUN_JS), runJs]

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
  /**
   * A fork's parent's `tools`, sent exactly as they are for its cached prefix. `javaScript` is then
   * the parent's too, while `direct` stays the fork's own, which decides what it may call.
   */
  readonly inherited?: ReadonlyArray<Tool> | undefined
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
    tools: input.inherited ?? tools,
    deferred: only ? [] : deferred,
    dispatch: !only && input.dispatch,
    native: only ? new Set(tools.map((tool) => tool.name)) : null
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
 * The deferred tools each `run_js` call loaded, by its outer call id, from the host's record of
 * the loading calls inside it. Never from what a script returned.
 */
export type ScriptLoads = ReadonlyMap<string, ReadonlyArray<string>>

/** Load points of direct calls and scripts, in transcript order, each tool at its first one. */
const allLoadPoints = (
  messages: ReadonlyArray<AgentMessage | Message>,
  deferred: ReadonlySet<string>,
  scripts: ScriptLoads | undefined
): ReturnType<typeof loadPoints> => {
  const own = loadPoints(messages, deferred)
  if (!scripts?.size) return own
  const direct = new Map(own.map((point) => [point.toolCallId, point.names]))
  const seen = new Set<string>()
  return messages.flatMap((message) => {
    if (message.role !== "toolResult") return []
    const { toolCallId } = message
    const names = [...new Set((message.toolName === RUN_JS ? scripts : direct).get(toolCallId))].filter(
      (name) => deferred.has(name) && !seen.has(name)
    )
    for (const name of names) seen.add(name)
    return names.length ? [{ toolCallId, names }] : []
  })
}

/**
 * The deferred tools loaded so far, for the loaders and Resume, in every mode: Only keeps real
 * loads although its requests carry none. `deferred` is this actor's own.
 */
export const loadedTools = (
  messages: ReadonlyArray<AgentMessage | Message>,
  deferred: ReadonlySet<string>,
  scripts?: ScriptLoads
): ReadonlySet<string> => new Set(allLoadPoints(messages, deferred, scripts).flatMap((point) => point.names))

const namesOf = (tools: ReadonlyArray<Tool>) => new Set(tools.map((tool) => tool.name))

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
  const loads = allLoadPoints(messages, namesOf(offer.deferred), request.scripts)
  const loaders = new Map(
    loads.length ? messages.flatMap((m) => (m.role === "toolResult" ? [[m.toolCallId, m.toolName] as const] : [])) : []
  )
  return {
    api: offer.dispatch ? "dispatcher" : request.api,
    deferred: offer.deferred,
    loads: loads.map((point) => ({ ...point, loader: loaders.get(point.toolCallId) ?? "a loading call" }))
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
