// Stored JavaScript functions (spec/JAVASCRIPT.md §9): what one is, how it is named and bounded,
// the changes users and agents make, and the pure rules for the table of functions a run holds.
// Nothing here runs or parses a body: that is the runtime's, through the server's body check.
import { Schema } from "effect"
import { ChatId, ForkId } from "./chatPosition.ts"
import { idSchema } from "./id.ts"
import { NoteAgentId } from "./noteAudience.ts"

/** A stored function, whatever its revisions: a story branch's own, or one in the user's library. */
export const FunctionId = idSchema("FunctionId", "function")
export type FunctionId = typeof FunctionId.Type
/** One immutable revision of a function: its signature and its source. */
export const FunctionRevisionId = idSchema("FunctionRevisionId", "functionRevision")
export type FunctionRevisionId = typeof FunctionRevisionId.Type

/** A function's source, in UTF-8 bytes (spec/JAVASCRIPT.md §5). */
export const MAX_FUNCTION_SOURCE_BYTES = 256 * 1024
/** One input or result schema, as JSON in UTF-8 bytes. */
const MAX_FUNCTION_SCHEMA_BYTES = 8 * 1024
const MAX_FUNCTION_SCHEMA_DEPTH = 12
/** Names a story branch can hold, archived ones included, and attachments apart. */
export const MAX_BRANCH_FUNCTIONS = 1000
export const MAX_BRANCH_ATTACHMENTS = 200
/** A branch's signatures together: what a run's table loads at once. */
export const MAX_BRANCH_SIGNATURE_BYTES = 2 * 1024 * 1024
export const MAX_LIBRARY_FUNCTIONS = 2000
/** Functions calling functions: the deepest call that runs (spec/JAVASCRIPT.md §9, Calling). */
export const MAX_FUNCTION_DEPTH = 8
/** Sources one read returns. */
export const MAX_FUNCTION_SOURCES = 32
export const FUNCTION_PAGE = 50
const MAX_FUNCTION_PAGE = 100

const utf8 = new TextEncoder()
const byteLength = (text: string) => utf8.encode(text).length

/**
 * Names a function can't have: the runtime's own namespaces, JavaScript's reserved words, and
 * members a plain or awaited object already answers to (`fn.then` would make `fn` a promise).
 */
const RESERVED_NAMES = new Set(
  (
    "args arguments async await break case catalog catch class console const constructor continue debugger default " +
    "delete do else enum eval export extends false finally fn for function globalThis if implements import in " +
    "instanceof interface isPrototypeOf let lib new null package private propertyIsEnumerable protected prototype " +
    "public return scratch showImage static super switch then this throw toJSON toLocaleString toString tools true " +
    "try typeof undefined valueOf var void while with yield hasOwnProperty NaN Infinity"
  ).split(" ")
)
export const isFunctionName = (name: string) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) && !RESERVED_NAMES.has(name)

/** The name a function is called by, as `fn.<name>`. */
export const FunctionName = Schema.String.check(
  Schema.makeFilter(isFunctionName, {
    expected: "a function name: a letter, then up to 63 letters, digits or underscores, not a reserved word"
  })
)

/** What's wrong with an input or result schema, or undefined. Its keywords are checked at a call, not here. */
const schemaProblem = (value: Readonly<Record<string, unknown>>): string | undefined => {
  let nodes = 0
  const visit = (node: unknown, depth: number): string | undefined => {
    if (depth > MAX_FUNCTION_SCHEMA_DEPTH) return `nested deeper than ${MAX_FUNCTION_SCHEMA_DEPTH} levels`
    // Bounds the walk itself, before the size is known.
    if (++nodes > MAX_FUNCTION_SCHEMA_BYTES) return `larger than ${MAX_FUNCTION_SCHEMA_BYTES} bytes`
    if (node === null || typeof node === "string" || typeof node === "boolean") return undefined
    if (typeof node === "number") return Number.isFinite(node) ? undefined : "a number JSON can't hold"
    if (typeof node !== "object") return "a value JSON can't hold"
    for (const [key, child] of Object.entries(node)) {
      if (key === "__proto__") return `a "__proto__" key`
      if ((key === "$ref" || key === "$dynamicRef") && !(typeof child === "string" && child.startsWith("#")))
        return `a "${key}" outside the schema`
      const problem = visit(child, depth + 1)
      if (problem !== undefined) return problem
    }
    return undefined
  }
  const problem = visit(value, 0)
  if (problem !== undefined) return problem
  return byteLength(JSON.stringify(value)) > MAX_FUNCTION_SCHEMA_BYTES
    ? `larger than ${MAX_FUNCTION_SCHEMA_BYTES} bytes`
    : undefined
}

const JsonSchema = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.makeFilter((value) => {
    const problem = schemaProblem(value)
    return problem === undefined ? undefined : `the schema has or is ${problem}`
  })
)
/** Arguments are one JSON object, so an input schema describes an object. */
const ParametersSchema = JsonSchema.check(
  Schema.makeFilter((value) => (value["type"] === "object" ? undefined : `the input schema needs type "object"`))
)

const ToolName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
/** What a function calls: the tools and other functions its author says it needs, or its source names. */
export const FunctionUses = Schema.Struct({
  tools: Schema.Array(ToolName).check(Schema.isMaxLength(64)),
  functions: Schema.Array(FunctionName).check(Schema.isMaxLength(64))
})
export type FunctionUses = typeof FunctionUses.Type

const Description = Schema.String.check(Schema.isMaxLength(1000))
const Group = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60), Schema.isTrimmed())

/** Everything a revision holds. `body` is an async function's body whose only local is `args`. */
export const FunctionDefinition = Schema.Struct({
  name: FunctionName,
  description: Description,
  /** The group it is listed under; left out, it is listed without one. */
  group: Schema.optionalKey(Group),
  parameters: ParametersSchema,
  result: Schema.optionalKey(JsonSchema),
  /** What it needs, as its author declares it. */
  requires: Schema.optionalKey(FunctionUses),
  body: Schema.String.check(
    Schema.isMinLength(1),
    Schema.makeFilter((body: string) => byteLength(body) <= MAX_FUNCTION_SOURCE_BYTES, {
      expected: `at most ${MAX_FUNCTION_SOURCE_BYTES} bytes of source`
    })
  )
})
export type FunctionDefinition = typeof FunctionDefinition.Type

/**
 * What a definition calls: what it declares, then `tools.x`, `tools["x"]` and `fn.x` as its source
 * spells them. A hint for listings and warnings, never a permission: comments count, and a computed
 * name is missed.
 */
export const functionUses = (definition: FunctionDefinition): FunctionUses => {
  const tools = new Set(definition.requires?.tools)
  const functions = new Set(definition.requires?.functions)
  const spelled = /\b(tools|fn)\s*(?:\?\.\s*)?(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*(["'`])([^"'`\\\n]{1,200})\3\s*\])/g
  for (const match of definition.body.matchAll(spelled)) {
    const name = match[2] ?? match[4]!
    if (match[1] === "tools") {
      if (tools.size < 64 && name.length <= 200) tools.add(name)
    } else if (functions.size < 64 && isFunctionName(name)) functions.add(name)
  }
  return { tools: [...tools], functions: [...functions] }
}

/** Where a callable function comes from: the story branch's own, or a library revision attached to it. */
const FunctionSource = Schema.Literals(["local", "attached"])

/** One callable name of a run's frozen table: its exact revision and its signature, never its source. */
export const FrozenFunction = Schema.Struct({
  name: Schema.String,
  source: FunctionSource,
  functionId: FunctionId,
  revisionId: FunctionRevisionId,
  description: Schema.String,
  group: Schema.NullOr(Schema.String),
  parameters: Schema.Record(Schema.String, Schema.Unknown),
  result: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  uses: FunctionUses
})
export type FrozenFunction = typeof FrozenFunction.Type

/** Names whose `uses` aren't in reach where they are listed. */
const Unresolved = Schema.Array(Schema.String)

const FunctionStatus = Schema.Literals(["active", "archived", "removed"])
export type FunctionStatus = typeof FunctionStatus.Type

/** A function as a story branch lists it. */
export const BranchFunction = Schema.Struct({
  ...FrozenFunction.fields,
  /** `removed` keeps its history on the branch and can be restored; it isn't listed unless asked for. */
  status: FunctionStatus,
  /** The one agent an attachment is for (noteAudience.ts ids); null: every agent of the chat. */
  agent: Schema.NullOr(Schema.String),
  /** Why the name can't be called though it's here: its library original is deleted, or an attachment has the name. */
  blocked: Schema.NullOr(Schema.Literals(["deleted", "shadowed"])),
  /** The library original has a newer revision than the one attached. */
  updateAvailable: Schema.Boolean,
  unresolved: Unresolved,
  sourceBytes: Schema.Int,
  createdAt: Schema.Number
})
export type BranchFunction = typeof BranchFunction.Type

/** A function as the user's library lists it, by its newest revision. */
export const LibraryFunction = Schema.Struct({
  functionId: FunctionId,
  revisionId: FunctionRevisionId,
  name: Schema.String,
  description: Schema.String,
  group: Schema.NullOr(Schema.String),
  parameters: Schema.Record(Schema.String, Schema.Unknown),
  result: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  uses: FunctionUses,
  archivedAt: Schema.NullOr(Schema.Number),
  deletedAt: Schema.NullOr(Schema.Number),
  sourceBytes: Schema.Int,
  createdAt: Schema.Number,
  updatedAt: Schema.Number
})
export type LibraryFunction = typeof LibraryFunction.Type

/** One revision as history lists it. */
export const FunctionRevision = Schema.Struct({
  revisionId: FunctionRevisionId,
  functionId: FunctionId,
  parentRevisionId: Schema.NullOr(FunctionRevisionId),
  /** The revision this one was copied from: a story's when published, a library one when duplicated. */
  copiedFromRevisionId: Schema.NullOr(FunctionRevisionId),
  name: Schema.String,
  description: Schema.String,
  origin: Schema.Literals(["user", "agent"]),
  message: Schema.NullOr(Schema.String),
  sourceBytes: Schema.Int,
  createdAt: Schema.Number,
  /** The revision in force. */
  current: Schema.Boolean
})
export type FunctionRevision = typeof FunctionRevision.Type

/** One revision with its source. */
export const FunctionSourceView = Schema.Struct({
  revision: FunctionRevision,
  definition: FunctionDefinition
})
export type FunctionSourceView = typeof FunctionSourceView.Type
/** One read by the name a branch has it under: its own, or the library's attached there. */
export const BranchFunctionSource = Schema.Struct({ ...FunctionSourceView.fields, source: FunctionSource })
export type BranchFunctionSource = typeof BranchFunctionSource.Type

/**
 * A change that wasn't made, and why. `currentRevision` is the revision in force, for `stale` and
 * `exists`: read it, then try again with it as `expectedRevision`.
 */
export class FunctionRefused extends Schema.TaggedError<FunctionRefused>()("FunctionRefused", {
  reason: Schema.Literals([
    "stale",
    "exists",
    "missing",
    "name_conflict",
    "archived",
    "invalid",
    "limit",
    "read_only",
    "unavailable"
  ]),
  message: Schema.String,
  currentRevision: Schema.optionalKey(Schema.NullOr(Schema.String))
}) {}

/**
 * What the caller last read: null for a name that isn't there (never, or removed), else the
 * revision in force. Anything else is refused as `stale` or `exists`.
 */
const ExpectedRevision = Schema.NullOr(FunctionRevisionId)
const change = <const Tag extends string, F extends Schema.Struct.Fields>(tag: Tag, fields: F) =>
  Schema.Struct({ _tag: Schema.tag(tag), ...fields })

const saveChange = change("Save", { definition: FunctionDefinition, expectedRevision: ExpectedRevision })
const removeChange = change("Remove", { name: FunctionName, expectedRevision: FunctionRevisionId })
const archiveChange = change("Archive", {
  name: FunctionName,
  archived: Schema.Boolean,
  expectedRevision: FunctionRevisionId
})
/** Puts back a revision the name had earlier on this branch, removed or not. The revision itself is reused. */
const restoreChange = change("Restore", {
  name: FunctionName,
  revisionId: FunctionRevisionId,
  expectedRevision: ExpectedRevision
})

/** What an agent changes in its own branch, with the write access its role has. */
export const AgentFunctionChange = Schema.Union([saveChange, removeChange, archiveChange, restoreChange])
export type AgentFunctionChange = typeof AgentFunctionChange.Type

/** What the user changes on a branch: its own functions, and which library ones are attached. */
export const BranchFunctionChange = Schema.Union([
  saveChange,
  removeChange,
  archiveChange,
  restoreChange,
  /** Attaches an exact library revision under `alias`, for one agent or all; again, to move the pin. */
  change("Attach", {
    alias: FunctionName,
    functionId: FunctionId,
    revisionId: FunctionRevisionId,
    agent: Schema.NullOr(NoteAgentId),
    expectedRevision: ExpectedRevision
  }),
  change("Detach", { alias: FunctionName, agent: Schema.NullOr(NoteAgentId), expectedRevision: FunctionRevisionId })
])
export type BranchFunctionChange = typeof BranchFunctionChange.Type

/** What a workshop's agent changes in the library, under the library write capability. */
export const AgentLibraryFunctionChange = Schema.Union([
  change("Create", { definition: FunctionDefinition }),
  change("Revise", {
    functionId: FunctionId,
    definition: FunctionDefinition,
    expectedRevision: FunctionRevisionId,
    message: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500)))
  }),
  change("SetArchived", { functionId: FunctionId, archived: Schema.Boolean, expectedRevision: FunctionRevisionId })
])
export type AgentLibraryFunctionChange = typeof AgentLibraryFunctionChange.Type

export const LibraryFunctionChange = Schema.Union([
  ...AgentLibraryFunctionChange.members,
  change("Duplicate", { functionId: FunctionId, revisionId: FunctionRevisionId, name: FunctionName }),
  /** Copies a branch's own function to the library: a new entry, or a new revision of `into`. */
  change("Publish", {
    chatId: ChatId,
    forkId: Schema.NullOr(ForkId),
    name: FunctionName,
    revisionId: FunctionRevisionId,
    as: FunctionName,
    into: Schema.optionalKey(Schema.Struct({ functionId: FunctionId, expectedRevision: FunctionRevisionId }))
  }),
  /** Makes an earlier revision the newest again, without copying it. */
  change("RestoreRevision", {
    functionId: FunctionId,
    revisionId: FunctionRevisionId,
    expectedRevision: FunctionRevisionId
  }),
  /** Out of the library; stories that attached it can't call it until it's put back. */
  change("Delete", { functionId: FunctionId, expectedRevision: FunctionRevisionId }),
  change("Undelete", { functionId: FunctionId }),
  /** Erases a deleted function and every revision of it, for good. */
  change("Purge", { functionId: FunctionId })
])
export type LibraryFunctionChange = typeof LibraryFunctionChange.Type

/** What a change to a branch did. */
export const FunctionChanged = Schema.Struct({
  action: Schema.Literals([
    "created",
    "updated",
    "unchanged",
    "removed",
    "archived",
    "unarchived",
    "restored",
    "attached",
    "detached"
  ]),
  name: Schema.String,
  /** The revision in force after it; null when the name is gone. */
  revisionId: Schema.NullOr(FunctionRevisionId),
  previousRevisionId: Schema.NullOr(FunctionRevisionId),
  /** The name as the next invocation calls it (`advanceFunctionTable`); null when it can't. */
  binding: Schema.NullOr(FrozenFunction)
})
export type FunctionChanged = typeof FunctionChanged.Type

/** `any`: every status at once, for what became of names (`names`). */
export const FunctionStatusFilter = Schema.Literals(["active", "archived", "removed", "any"])
/** Exactly these names, each with every row it has: a name can be attached for several agents. */
export const FunctionNames = Schema.Array(FunctionName).check(Schema.isMaxLength(64))
export const LibraryStatusFilter = Schema.Literals(["active", "archived", "deleted"])
export const FunctionListQuery = {
  /** Words that must all appear in the name, group or description. */
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  group: Schema.optionalKey(Schema.NullOr(Group)),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_FUNCTION_PAGE })))
}
/** The groups of everything the status filter lets through, with counts, whatever the search. */
const Groups = Schema.Array(Schema.Struct({ group: Schema.NullOr(Schema.String), count: Schema.Int }))
const page = <A extends Schema.Top>(item: A) =>
  Schema.Struct({ items: Schema.Array(item), total: Schema.Int, groups: Groups, nextOffset: Schema.NullOr(Schema.Int) })
export const BranchFunctionPage = page(BranchFunction)
export const LibraryFunctionPage = page(LibraryFunction)
export const FunctionHistoryPage = Schema.Struct({
  items: Schema.Array(FunctionRevision),
  nextOffset: Schema.NullOr(Schema.Int)
})

/**
 * How many stories and workshops, and branches of them, have a library function attached at the end
 * of what they show: what deleting it takes it from. Chats and branches in the bin aren't counted.
 */
export const FunctionAttachmentCount = Schema.Struct({ chats: Schema.Int, branches: Schema.Int })

/** One page of `all`, name order: an exact name first, then names that match, then the rest. */
export const searchFunctions = <A extends { name: string; group: string | null; description: string }>(
  all: ReadonlyArray<A>,
  ask: {
    readonly query?: string | undefined
    readonly group?: string | null | undefined
    readonly offset?: number | undefined
    readonly limit?: number | undefined
  }
) => {
  const counts = new Map<string | null, number>()
  for (const { group } of all) counts.set(group, (counts.get(group) ?? 0) + 1)
  const whole = (ask.query ?? "").trim().toLowerCase()
  const words = whole.split(/\s+/).filter((word) => word !== "")
  const rank = (item: A) => {
    const name = item.name.toLowerCase()
    return name === whole ? 0 : words.every((word) => name.includes(word)) ? 1 : 2
  }
  const matched = all
    .filter((item) => {
      if (ask.group !== undefined && item.group !== ask.group) return false
      const text = `${item.name} ${item.group ?? ""} ${item.description}`.toLowerCase()
      return words.every((word) => text.includes(word))
    })
    .map((item) => ({ item, rank: words.length === 0 ? 0 : rank(item) }))
    .sort((a, b) => a.rank - b.rank || compare(a.item.name, b.item.name))
  const offset = ask.offset ?? 0
  const end = offset + (ask.limit ?? FUNCTION_PAGE)
  return {
    items: matched.slice(offset, end).map(({ item }) => item),
    total: matched.length,
    groups: [...counts]
      .map(([group, count]) => ({ group, count }))
      .sort((a, b) => (a.group === null ? 1 : b.group === null ? -1 : compare(a.group, b.group))),
    nextOffset: end < matched.length ? end : null
  }
}
/** By code unit, so a list is in one order whatever the server's locale. */
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/**
 * A run's table after one of its own successful changes, for its next invocation: other agents'
 * changes and attachments wait for a fresh run. A name an attachment holds stays the attachment's.
 */
export const advanceFunctionTable = (
  table: ReadonlyArray<FrozenFunction>,
  changed: Pick<FunctionChanged, "name" | "binding">
): ReadonlyArray<FrozenFunction> => {
  if (table.some((entry) => entry.name === changed.name && entry.source === "attached")) return table
  const rest = table.filter((entry) => entry.name !== changed.name)
  return changed.binding === null ? rest : [...rest, changed.binding].sort((a, b) => compare(a.name, b.name))
}

/** Which of `uses` aren't callable: a missing function as `fn.<name>`, a missing tool as `tools.<name>`. */
export const unresolvedUses = (
  uses: FunctionUses,
  reach: { readonly functions: ReadonlySet<string>; readonly tools?: ReadonlySet<string> }
): ReadonlyArray<string> => [
  ...uses.functions.filter((name) => !reach.functions.has(name)).map((name) => `fn.${name}`),
  ...(reach.tools === undefined
    ? []
    : uses.tools.filter((name) => !reach.tools!.has(name)).map((name) => `tools.${name}`))
]

/**
 * Why `next` can't be called with `stack` already running (outermost first), or undefined. A
 * function is known by its id, so two revisions or two names of one function are still a cycle.
 */
export const functionCallProblem = (
  stack: ReadonlyArray<Pick<FrozenFunction, "functionId" | "name">>,
  next: Pick<FrozenFunction, "functionId" | "name">
): string | undefined => {
  const path = [...stack, next].map((frame) => `fn.${frame.name}`).join(" → ")
  if (stack.some((frame) => frame.functionId === next.functionId)) return `Functions can't call themselves: ${path}`
  return stack.length >= MAX_FUNCTION_DEPTH
    ? `Functions can call each other at most ${MAX_FUNCTION_DEPTH} deep: ${path}`
    : undefined
}
