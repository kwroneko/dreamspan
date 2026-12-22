// The JavaScript catalog (spec/JAVASCRIPT.md §4): the work tools, saved functions and libraries a
// script can use, documented from the same frozen definitions that validate its calls. Pure: the
// same input gives the same bytes. `bootstrap` is the trusted guest source that installs `lib` and
// `catalog`; every name, description and schema travels in it as one JSON string, read with
// JSON.parse, so nothing a server, card or agent wrote is ever source.
import { MCP_TOOL_NAME_LIMIT } from "@dreamspan/shared/mcp.ts"
import { RUN_JS } from "@dreamspan/shared/scriptJournal.ts"
import { createHash } from "node:crypto"
import { matchPatterns, type Skill } from "../toolLoading.ts"
import type { FrozenTool } from "../tools.ts"
import { createCatalog, type GuestCatalogData, type GuestEntry, type GuestGroup } from "./catalogGuest.ts"
import { createLibrary, LIBRARY_VERSION, libraryDocs, libraryModules } from "./library.ts"
import { argumentsText, dataText, literalText, memberText, typeText } from "./signature.ts"
import { builtinToolDocs, builtinToolGroups, type ToolDoc, type ToolGroup } from "./toolDocs.ts"

/** The one reserved tool a script is submitted with. */
export { RUN_JS }

/**
 * Native controls and transports: always called directly, never offered inside a script. Spelled
 * out, since importing their modules would tie this pure one to the agent runtime.
 */
export const NATIVE_TOOLS: ReadonlySet<string> = new Set([
  RUN_JS,
  "call_tool",
  "send_message",
  "no_reply",
  "finish_stage",
  "finish_prep",
  "finish_post",
  "finish_sidecar",
  "ask_user"
])

/** Names a namespace object can't safely carry: they mean something to the language. */
const UNSAFE: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor", "then", "toJSON"])

/** A saved function (spec/JAVASCRIPT.md §9): its documentation, never its source. */
export interface CatalogFunction {
  readonly name: string
  readonly description: string
  readonly parameters: unknown
  readonly result?: unknown
  readonly revision?: string
  /** The author's grouping. */
  readonly group?: string
  /** Tools it says it needs. */
  readonly tools?: ReadonlyArray<string>
}

export interface CatalogInput {
  /** The actor's frozen offer, whatever loads when. Native controls in it are left out. */
  readonly tools: ReadonlyArray<FrozenTool>
  /** More native control names, beyond the built-in ones. */
  readonly controls?: ReadonlyArray<string>
  /**
   * JSON Schemas of what tools return in `data`, by offered name (`mcpOutputs`), frozen with the
   * run. Null or absent: unspecified. An entry wins over a built-in tool's own. A plain record is
   * how a snapshot keeps them.
   */
  readonly outputs?: ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>
  /** Groups to list tools under: the run's skills (`Skill`), servers' ones too. Card skills are ignored. */
  readonly groups?: ReadonlyArray<ToolGroup & Pick<Skill, "source">>
  /** The saved functions, or absent where `fn` isn't available. */
  readonly functions?: ReadonlyArray<CatalogFunction>
  /**
   * Tools known by name alone: those a function's test has results for (functions/functionTest.ts).
   * Listed without a signature, as nothing is known of what the real ones take or give.
   */
  readonly testTools?: ReadonlyArray<string>
  /** `showImage` is installed. */
  readonly images?: boolean
  /** `scratch` is installed. */
  readonly scratch?: boolean
}

export interface JavaScriptCatalog {
  /** The callable work tools, in the offer's order: what the `tools` namespace holds. */
  readonly tools: ReadonlyArray<FrozenTool>
  /** The names of `fn`, or null where it isn't available. */
  readonly functions: ReadonlyArray<string> | null
  readonly images: boolean
  readonly scratch: boolean
  readonly data: GuestCatalogData
  /** Short signatures by tool name, for the index (offer.ts). */
  readonly signatures: ReadonlyMap<string, string>
  /** Synchronous global guest source: defines `globalThis.lib` and `globalThis.catalog`. */
  readonly bootstrap: string
  readonly libraryVersion: string
}

/** The definitions can't make an exact, unambiguous namespace: reported before any request is sent. */
export class CatalogRefused extends Error {}

const checkNames = (kind: string, names: ReadonlyArray<string>, max: number) => {
  const seen = new Set<string>()
  for (const name of names) {
    const shown = JSON.stringify(name.slice(0, 80))
    if (!name || name.length > max)
      throw new CatalogRefused(`A ${kind}'s name must be 1 to ${max} characters: ${shown}.`)
    if (UNSAFE.has(name)) throw new CatalogRefused(`A ${kind} can't be called ${shown} in JavaScript.`)
    if (seen.has(name)) throw new CatalogRefused(`Two ${kind}s are both called ${shown}.`)
    seen.add(name)
  }
}

const oneLine = (text: string, max: number) => {
  const chars = Array.from(text.replace(/\s+/g, " ").trim())
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`
}

const PURPOSE_CHARS = 120
const HELP_DESCRIPTION_CHARS = 400
const SIGNATURE_CHARS = 700
const INDEX_ARGS_CHARS = 200
const INDEX_DATA_CHARS = 160

const EFFECTS: Readonly<Record<FrozenTool["effect"], string>> = {
  read: "Reads only.",
  chat_state: "Changes this story branch.",
  external: "Changes things outside this chat.",
  library: "Changes the library.",
  setup: "Changes the app's setup.",
  outside: "Acts outside this chat.",
  mcp: "Runs on a connected server; it may act outside the app.",
  files: "Changes files."
}

const byName = <T extends { readonly name: string }>(items: ReadonlyArray<T>) =>
  items.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

/** Text someone else wrote, as one quoted line: it can't pass for a line of the catalog's own. */
const quoted = (who: string, text: string, max: number) => {
  const line = oneLine(text, max)
  return line ? `${who}: ${JSON.stringify(line)}` : ""
}

/** A schema as JSON, or null when it can't be written: nested too deeply, or not JSON. */
const schemaJson = (schema: unknown): string | null => {
  try {
    return JSON.stringify(schema) ?? null
  } catch {
    return null
  }
}

/** Arguments must be exact, so a schema nobody could be shown or sent is refused. */
const argumentsJson = (kind: string, name: string, schema: unknown): string => {
  const json = schemaJson(schema)
  if (json === null)
    throw new CatalogRefused(
      `The arguments of the ${kind} ${JSON.stringify(name)} can't be written as JSON: their schema is nested too deeply or isn't JSON.`
    )
  return `Arguments (JSON Schema): ${json}`
}

/** What comes back is only documentation: say it can't be shown. */
const resultJson = (what: string, schema: unknown): string =>
  `${what} (JSON Schema): ${schemaJson(schema) ?? "can't be shown; it's nested too deeply or isn't JSON."}`

const lines = (parts: ReadonlyArray<string | undefined>) => parts.filter(Boolean).join("\n")

/** An entry before its digest. */
type Entry = Omit<GuestEntry, "digest">

interface Documented {
  readonly entry: Entry
  readonly signature: string
}

const toolEntry = (tool: FrozenTool, group: string, outputs: ReadonlyMap<string, unknown> | undefined): Documented => {
  const doc: ToolDoc = (tool.mcp ? undefined : builtinToolDocs[tool.name]) ?? {}
  const known = outputs?.has(tool.name)
  const output = (known ? outputs?.get(tool.name) : doc.output) ?? undefined
  const name = memberText("tools", tool.name)
  const call = (max: number) => `await ${name}(${argumentsText(tool.parameters, max)})`
  const returns = output === undefined ? " → text (output unspecified)" : ` → ${dataText(output, SIGNATURE_CHARS)}`
  const example = doc.example && `Example: (await ${name}(${literalText(doc.example.args)}))${doc.example.then}`
  const notes = [EFFECTS[tool.effect], doc.note].filter(Boolean).join(" ")
  const describe = (max: number) =>
    tool.mcp ? quoted("Server's description", tool.description, max) : oneLine(tool.description, max)
  return {
    signature: `${call(INDEX_ARGS_CHARS)}${output === undefined ? "" : ` → ${dataText(output, INDEX_DATA_CHARS, known ? undefined : doc.brief)}`}`,
    entry: {
      name,
      bare: [tool.name],
      group,
      aliases: doc.aliases ?? [],
      purpose: tool.mcp
        ? JSON.stringify(oneLine(tool.description, PURPOSE_CHARS))
        : oneLine(tool.description, PURPOSE_CHARS),
      help: lines([`${call(SIGNATURE_CHARS)}${returns}`, describe(HELP_DESCRIPTION_CHARS), notes, example]),
      detail: lines([
        `${call(SIGNATURE_CHARS)}${returns}`,
        tool.mcp ? quoted("Server's description", tool.description, Infinity) : tool.description.trim(),
        notes,
        example,
        argumentsJson("tool", tool.name, tool.parameters),
        output === undefined ? "Returns text; data is unspecified." : resultJson("data", output)
      ])
    }
  }
}

const TEST_TOOLS = "tools:test"
const testToolEntry = (tool: string): Entry => {
  const name = memberText("tools", tool)
  const purpose = "Answers with the test's results, in order."
  const help = lines([name, purpose, "What the real tool takes and returns isn't known here."])
  return { name, bare: [tool], group: TEST_TOOLS, aliases: [], purpose, help, detail: help }
}

const functionEntry = (fn: CatalogFunction, group: string, tools: ReadonlySet<string>): Entry => {
  const name = memberText("fn", fn.name)
  const signature = `await ${name}(${argumentsText(fn.parameters, SIGNATURE_CHARS)}) → ${
    fn.result === undefined ? "result unspecified" : typeText(fn.result, SIGNATURE_CHARS)
  }`
  // A tool this actor doesn't have is counted, never named.
  const needs = [...new Set(fn.tools ?? [])]
  const has = needs.filter((tool) => tools.has(tool)).map((tool) => memberText("tools", tool))
  const missing = needs.length - has.length
  const facts = lines([
    fn.revision === undefined ? undefined : `Revision ${JSON.stringify(fn.revision)}.`,
    has.length ? `Uses ${has.join(", ")}.` : undefined,
    missing ? `Needs ${missing === 1 ? "a tool that isn't" : `${missing} tools that aren't`} enabled here.` : undefined
  ])
  return {
    name,
    bare: [fn.name],
    group,
    aliases: [],
    purpose: JSON.stringify(oneLine(fn.description, PURPOSE_CHARS)),
    help: lines([signature, quoted("Author's description", fn.description, HELP_DESCRIPTION_CHARS), facts]),
    detail: lines([
      signature,
      quoted("Author's description", fn.description, Infinity),
      facts,
      argumentsJson("function", fn.name, fn.parameters),
      fn.result === undefined ? undefined : resultJson("Result", fn.result)
    ])
  }
}

const libraryEntries: ReadonlyArray<Entry> = libraryDocs.map((doc) => {
  const name = `lib.${doc.name}`
  const params = Object.entries(doc.params).map(([key, type]) => `${key}:${type}`)
  const help = lines([
    `${name}({${params.join(", ")}}) → ${doc.result}`,
    doc.summary,
    `Pure. ${doc.notes}`,
    `${name}(${literalText(doc.example.args)}) → ${literalText(doc.example.result)}`
  ])
  const [module = "", short = ""] = doc.name.split(".")
  return {
    name,
    bare: [doc.name, short],
    group: `lib.${module}`,
    aliases: doc.aliases,
    purpose: doc.summary,
    help,
    detail: help
  }
})

const HELPERS = "script-helpers"
const imageEntry: Entry = {
  name: "showImage",
  bare: [],
  group: HELPERS,
  aliases: ["image", "picture", "preview", "look", "vision"],
  purpose: "Put an image from this script in its result, so you see it.",
  help: lines([
    "showImage(handle)",
    "Put an image from this script in its result, so you see it. Handles come from a tool result's images and expire when the script ends.",
    "Example: showImage((await tools.name(args)).images[0].handle)"
  ]),
  detail: ""
}
const scratchEntry: Entry = {
  name: "scratch",
  bare: [],
  group: HELPERS,
  aliases: ["store", "remember", "keep", "save", "persist", "variable", "state"],
  purpose: "Keep JSON between scripts of this run.",
  help: lines([
    "scratch.set(key, value) · scratch.get(key) · scratch.keys() · scratch.delete(key)",
    "Keep JSON between scripts of this run. Copies only, saved when the script succeeds and gone when the run ends or restarts.",
    'Example: scratch.set("rows", rows), then const rows = scratch.get("rows") in the next script'
  ]),
  detail: ""
}

/** A skill's index id for a server (`mcpSkillOf`), which also claims `read_result`. */
const serverGroup = (key: string) => `mcp-${key}`

const toolGroupOf = (tool: FrozenTool, given: ReadonlyArray<ToolGroup>): GuestGroup & { readonly rank: number } => {
  if (tool.mcp) {
    const id = serverGroup(tool.mcp.key)
    const own = given.find((group) => group.id === id)
    const label = oneLine(tool.mcp.connectionName, 60)
    return {
      id: `tools:${id}`,
      label,
      purpose: own ? oneLine(own.description, PURPOSE_CHARS) : `Tools from ${label}.`,
      rank: 1
    }
  }
  const group = [...given.filter(({ id }) => !id.startsWith("mcp-")), ...builtinToolGroups].find(
    ({ tools }) => matchPatterns([tool.name], tools).length > 0
  )
  return group
    ? {
        id: `tools:${group.id}`,
        label: oneLine(group.label, 60),
        purpose: oneLine(group.description, PURPOSE_CHARS),
        rank: 0
      }
    : { id: "tools:other", label: "other tools", purpose: "Tools without a group.", rank: 2 }
}

const digested = (entry: Entry): GuestEntry => ({
  ...entry,
  digest: createHash("sha256").update(JSON.stringify(entry)).digest("base64url").slice(0, 12)
})

/** Data as a JavaScript expression: a string literal that only JSON.parse reads. */
const embedded = (value: unknown) =>
  JSON.stringify(JSON.stringify(value)).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029")

const bootstrapOf = (data: GuestCatalogData) => `(() => {
"use strict";
const install = (name, value) => Object.defineProperty(globalThis, name, { value, enumerable: true });
const parse = JSON.parse;
const createLibrary = ${createLibrary.toString()};
const createCatalog = ${createCatalog.toString()};
const data = ${embedded(data)};
install("lib", createLibrary());
install("catalog", createCatalog(() => parse(data)));
})();`

/** Builds the run's catalog. Throws `CatalogRefused` for duplicate or unusable names and unusable arguments. */
export const javaScriptCatalog = (input: CatalogInput): JavaScriptCatalog => {
  const native = new Set([...NATIVE_TOOLS, ...(input.controls ?? [])])
  const tools = input.tools.filter((tool) => !native.has(tool.name))
  checkNames(
    "tool",
    tools.map((tool) => tool.name),
    MCP_TOOL_NAME_LIMIT
  )
  const functions = input.functions ?? []
  checkNames(
    "function",
    functions.map((fn) => fn.name),
    MCP_TOOL_NAME_LIMIT
  )
  for (const { name } of functions)
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name))
      throw new CatalogRefused(`A function's name must be a JavaScript identifier: ${JSON.stringify(name)}.`)
  const images = input.images === true
  const scratch = input.scratch === true

  const outputs =
    input.outputs === undefined || input.outputs instanceof Map
      ? (input.outputs as ReadonlyMap<string, unknown> | undefined)
      : new Map(Object.entries(input.outputs))

  // A card's own words reach the model only once the user approved its skill.
  const given = (input.groups ?? []).filter((group) => !group.source)
  const toolGroups = new Map<string, GuestGroup & { readonly rank: number }>()
  const signatures = new Map<string, string>()
  const entries: Array<Entry> = []
  for (const tool of byName(tools)) {
    const group = toolGroupOf(tool, given)
    toolGroups.set(group.id, group)
    const { entry, signature } = toolEntry(tool, group.id, outputs)
    entries.push(entry)
    signatures.set(tool.name, signature)
  }
  const groups: Array<GuestGroup> = [...toolGroups.values()]
    .toSorted((a, b) => a.rank - b.rank || (a.label < b.label ? -1 : a.label > b.label ? 1 : a.id < b.id ? -1 : 1))
    .map(({ id, label, purpose }) => ({ id, label, purpose }))

  const testTools = (input.testTools ?? []).toSorted()
  if (testTools.length)
    groups.push({ id: TEST_TOOLS, label: "test tools", purpose: "Tools this test has results for." })
  entries.push(...testTools.map(testToolEntry))

  const names = new Set([...tools.map((tool) => tool.name), ...testTools])
  const functionGroups = new Set<string>()
  for (const fn of byName(functions)) {
    const label = fn.group ? oneLine(fn.group, 60) : ""
    functionGroups.add(label)
    entries.push(functionEntry(fn, `fn:${label}`, names))
  }
  for (const label of [...functionGroups].toSorted())
    groups.push({
      id: `fn:${label}`,
      label: label ? `fn: ${label}` : "fn",
      purpose: "Saved functions."
    })

  for (const module of libraryModules)
    groups.push({ id: `lib.${module.id}`, label: `lib.${module.id}`, purpose: module.purpose })
  entries.push(...libraryEntries)

  const helpers = [...(images ? [imageEntry] : []), ...(scratch ? [scratchEntry] : [])]
  if (helpers.length) groups.push({ id: HELPERS, label: "script helpers", purpose: "Built into every script." })
  entries.push(...helpers.map((entry) => ({ ...entry, detail: entry.help })))

  // Listed group by group, and by name within one.
  const order = new Map(groups.map((group, i) => [group.id, i]))
  const data = {
    groups,
    entries: entries.toSorted((a, b) => order.get(a.group)! - order.get(b.group)!).map(digested)
  }
  return {
    tools,
    functions: input.functions ? byName(functions).map((fn) => fn.name) : null,
    images,
    scratch,
    data,
    signatures,
    bootstrap: bootstrapOf(data),
    libraryVersion: LIBRARY_VERSION
  }
}
