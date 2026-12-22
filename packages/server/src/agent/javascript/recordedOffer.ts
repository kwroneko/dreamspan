// A run's frozen JavaScript record as the Request Inspector shows it (spec/JAVASCRIPT.md §3, §7).
// It reads that record alone, never the settings, tools or functions as they are now. The record
// is JSON written by whatever version made the run, so each part is checked on its own and one
// that's missing is "not recorded", never guessed. Names go out; sources, schemas and
// descriptions of functions don't.
import { JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import { JavaScriptOffer } from "@dreamspan/shared/javaScriptOffer.ts"
import { Schema } from "effect"
import { CALL_TOOL } from "../dispatcher.ts"
import type { FrozenTool } from "../tools.ts"
import { NATIVE_TOOLS, RUN_JS } from "./catalog.ts"

type Json = Readonly<Record<string, unknown>>
const object = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined
const isMode = Schema.is(JavaScriptMode)
const isSource = Schema.is(JavaScriptOffer.fields.source.schema)

/** The names in a list of definitions, or of names; undefined when there is no list. */
const namesIn = (value: unknown): ReadonlyArray<string> | undefined =>
  Array.isArray(value)
    ? value.flatMap((item: unknown) => {
        const name = typeof item === "string" ? item : object(item)?.name
        return typeof name === "string" ? [name] : []
      })
    : undefined

/** The provider definitions a record froze, for their labels and servers. */
export const recordedDefinitions = (record: unknown): ReadonlyArray<FrozenTool> => {
  const { offered, wire } = object(record) ?? {}
  return [...(Array.isArray(offered) ? (offered as ReadonlyArray<unknown>) : []), object(wire)?.tool].filter(
    (tool): tool is FrozenTool => typeof object(tool)?.name === "string" && typeof object(tool)?.label === "string"
  )
}

/**
 * The record for display, or undefined for a run without one: it's from before the feature, or the
 * stage was never planned. `sent`: the names of every definition its requests were captured with.
 * `child`: a subagent's; `own` is what it may use itself, `fork` what its parent's requests declare.
 */
export const recordedJavaScript = (
  record: unknown,
  sent: ReadonlyArray<string>,
  child?: { readonly own: ReadonlyArray<string>; readonly fork?: ReadonlyArray<string> }
): JavaScriptOffer | undefined => {
  if (record === undefined || record === null) return undefined
  const frozen = object(record) ?? {}
  const mode = isMode(frozen.mode) ? frozen.mode : null
  const base = {
    mode,
    ...(isSource(frozen.source) ? { source: frozen.source } : {}),
    ...(isMode(frozen.withheld) ? { withheld: frozen.withheld } : {}),
    ...(child ? { actor: child.fork ? ("fork" as const) : ("subagent" as const) } : {})
  }
  if (mode === null || mode === "off") return { ...base, callable: null, controls: null }

  const offer = object(frozen.offer)
  const catalog = object(frozen.catalog)
  const native = namesIn(offer?.native)
  const extra = namesIn(catalog?.controls) ?? []
  const control = (name: string) =>
    name !== RUN_JS && name !== CALL_TOOL && (NATIVE_TOOLS.has(name) || extra.includes(name))

  const deferred = namesIn(offer?.deferred) ?? []
  const declared = [...(namesIn(offer?.tools) ?? child?.fork ?? []), ...deferred]
  // Only's direct calls are the frozen list's. Elsewhere, and without that list, a fork's are what it
  // has itself: its parent's controls are never its own.
  const allowed = native ?? (child?.fork ? child.own : undefined)
  const refused = allowed
    ? [...new Set(declared)].filter((name) => name !== RUN_JS && name !== CALL_TOOL && !allowed.includes(name))
    : []
  // A fork's requests repeat its parent's load points too: only its own tools can be loaded for it.
  const waiting = deferred.filter((name) => !refused.includes(name))

  const evidence = declared.length > 0 ? declared : sent
  const controls =
    namesIn(object(frozen.wire)?.controls) ?? (evidence.length > 0 ? [...new Set(evidence)].filter(control) : undefined)

  const tools = catalog && Array.isArray(catalog.tools) ? (catalog.tools as ReadonlyArray<unknown>) : undefined
  return {
    ...base,
    callable: tools
      ? {
          tools: tools.flatMap((tool) => {
            const { name, mcp } = object(tool) ?? {}
            // The catalog leaves out native controls whatever it was given (`javaScriptCatalog`).
            if (typeof name !== "string" || NATIVE_TOOLS.has(name) || extra.includes(name)) return []
            const server = object(mcp)?.connectionName
            return [{ name, ...(typeof server === "string" ? { server } : {}) }]
          }),
          functions: namesIn(frozen.functions)?.toSorted() ?? null
        }
      : null,
    controls: controls?.filter((name) => !refused.includes(name)) ?? null,
    ...(mode === "mixed" && waiting.length > 0
      ? { loading: { how: offer?.dispatch === true ? ("dispatcher" as const) : ("native" as const), names: waiting } }
      : {}),
    ...(refused.length > 0 ? { refused } : {})
  }
}

/** The names of every definition captured for a run's requests (`WireContext.toolDeclarations`). */
export const capturedNames = (
  capture: { readonly definitions: Readonly<Record<string, string>> } | undefined
): ReadonlyArray<string> => [
  ...new Set(Object.values(capture?.definitions ?? {}).map((json) => (JSON.parse(json) as { name: string }).name))
]
