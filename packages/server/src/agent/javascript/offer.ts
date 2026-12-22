// What the model is told about JavaScript (spec/JAVASCRIPT.md §3 "Prompt budget", §4): the
// `run_js` definition, the same in both modes, and what a JavaScript-only run adds to it: which
// calls stay native, and a short index of the catalog. Both are frozen with the run.
import { Type } from "@earendil-works/pi-ai"
import type { FrozenTool } from "../tools.ts"
import { type JavaScriptCatalog, RUN_JS } from "./catalog.ts"
import { libraryDocs, libraryModules } from "./library.ts"

/** "a", "a and b", "a, b and c". */
const listed = (items: ReadonlyArray<string>) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`

/**
 * The provider tool. Its effect class is `read` because a script itself changes nothing: each
 * call inside it is admitted, approved and recorded under its own tool's class.
 */
export const runJavaScriptDefinition = (
  catalog: Pick<JavaScriptCatalog, "tools" | "functions" | "images" | "scratch">
): FrozenTool => ({
  name: RUN_JS,
  label: "Ran JavaScript",
  description: [
    "Run an async JS body.",
    `Use ${listed([
      ...(catalog.tools.length ? ["await tools.name(args) for enabled tools"] : []),
      ...(catalog.functions ? ["await fn.name(args) for saved functions"] : []),
      "lib for math and geometry"
    ])}.`,
    ...(catalog.tools.length ? ["Tools return {text,data?,images?,callId}."] : []),
    ...(catalog.images ? ["showImage(handle) shows you an image."] : []),
    ...(catalog.scratch ? ['scratch.set("k",json) and scratch.get("k") keep data between calls in this run.'] : []),
    "Return what you need.",
    'For exact signatures and examples use return catalog.help("query"). List groups with catalog.groups().',
    "Fresh locals each call."
  ].join(" "),
  parameters: Type.Object(
    { code: Type.String({ description: "Function body. Return a string or JSON." }) },
    { additionalProperties: false }
  ),
  effect: "read"
})

/** The most the generated index may take, in tokens. */
export const INDEX_TOKENS = 2_048
/** Kept for the groups of what isn't shown, so signatures can't push them out. */
const DIRECTORY_TOKENS = 700
const FUNCTION_NAMES = 12

/**
 * An upper estimate that needs no tokenizer, so the index is the same for every model: three
 * letters or digits a token, one for each other mark, and three for a character outside ASCII.
 */
export const estimateTokens = (text: string) => {
  let tokens = 0
  for (const [part] of text.matchAll(/[A-Za-z0-9]+|[^A-Za-z0-9 ]/gu))
    tokens += /^[A-Za-z0-9]/.test(part) ? Math.ceil(part.length / 3) : part.charCodeAt(0) < 128 ? 1 : 3
  return tokens
}

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`

/** Signatures of the tools sent from the start while they fit, then the groups of the rest. */
export const catalogIndex = (catalog: JavaScriptCatalog): string => {
  const last = 'For more, return catalog.groups() or catalog.help("group, name or words").'
  const libraries = libraryModules.map(
    ({ id }) =>
      `lib.${id}: ${libraryDocs
        .filter((doc) => doc.name.startsWith(`${id}.`))
        .map((doc) => doc.name.slice(id.length + 1))
        .join(", ")}`
  )
  const names = catalog.functions ?? []
  const functions = names.length
    ? [
        `fn (${count(names.length, "saved function")}): ${names.slice(0, FUNCTION_NAMES).join(", ")}${names.length > FUNCTION_NAMES ? ", …" : ""}`
      ]
    : []
  const legend = "Results have .text; → shows .data."
  const fixed = [...libraries, ...functions, legend, last]
  let left = INDEX_TOKENS - DIRECTORY_TOKENS - fixed.reduce((sum, line) => sum + estimateTokens(line) + 1, 0)

  const shown = new Set<string>()
  const signatures: Array<string> = []
  for (const tool of catalog.tools) {
    const signature = catalog.signatures.get(tool.name)
    if (tool.deferred || !signature) continue
    const cost = estimateTokens(signature) + 1
    if (cost > left) continue
    left -= cost
    shown.add(tool.name)
    signatures.push(signature)
  }

  const waiting = new Map<string, number>()
  for (const entry of catalog.data.entries)
    if (entry.group.startsWith("tools:") && !shown.has(entry.bare[0]!))
      waiting.set(entry.group, (waiting.get(entry.group) ?? 0) + 1)
  const directory: Array<string> = []
  // The line that counts what's left out has its room from the start.
  let room = DIRECTORY_TOKENS - 20
  let hidden = 0
  for (const { id, label, purpose } of catalog.data.groups) {
    const tools = waiting.get(id)
    if (!tools) continue
    const line = `${label} (${count(tools, "more tool")}): ${purpose}`
    const cost = estimateTokens(line) + 1
    if (hidden || cost > room) hidden++
    else {
      room -= cost
      directory.push(line)
    }
  }
  if (hidden) directory.push(`…and ${count(hidden, "more group")}.`)

  return [...(signatures.length ? [legend, ...signatures] : []), ...directory, ...libraries, ...functions, last].join(
    "\n"
  )
}

/**
 * What a JavaScript-only run says beside the definition. `controls` are the native tools of this
 * run, in the offer's order; their own definitions say what each one does.
 */
export const javaScriptOnlyGuidance = (catalog: JavaScriptCatalog, controls: ReadonlyArray<string>): string =>
  [
    `Do all work through ${RUN_JS}.${controls.length ? ` Call ${listed(controls)} directly, never from JS.` : ""}`,
    catalogIndex(catalog)
  ].join("\n")
