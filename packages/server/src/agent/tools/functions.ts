// The tools scripts write, read and list stored functions with (spec/JAVASCRIPT.md §9;
// ARCHITECTURE.md "Stored function tools"). They are for the callable JavaScript catalog only:
// nothing registers them, so no provider request declares them.
//
//   const extra = functionTools({ read: true, write: mayWriteStory && !helper, workshop })
//   // catalog = [...the run's own tools, ...extra]; each call goes through the shared executor:
//   const output = yield* tool.execute({ ...ctx, ...(digest ? { approvalDigest: digest } : {}) }, args)
//   table = functionTableAfter(table, output) // for the run's next invocation only
//   reject({ code: functionErrorCode(output) }) // where it failed: a projected error has no `data`
//
// The executor does for these what it does for any tool: checks the arguments against `parameters`,
// asks through the permit (the tools that change the library have a capability and a `describe`), holds
// the chat-state mutex for `chat_state`, and announces a changed library after `library`. What the
// library shows is gated inside the tools, through `ctx.sight`; without it they refuse.
//
// A call answered from its receipt carries no change, so it can't move a newer table back. Never run
// it again for one: after a restart, rebuild the table from what the run froze before its first call.
//
//   const changed = yield* recoverFunctionChange(tool, { ...ctx, toolCallId }) // reads the receipt only
//   table = functionTableFrom(snapshot, [{ order, changed }, ...]) // every recorded call of the run
import { Type } from "@earendil-works/pi-ai"
import {
  advanceFunctionTable,
  type AgentFunctionChange,
  type AgentLibraryFunctionChange,
  type BranchFunction,
  type FrozenFunction,
  type BranchFunctionSource,
  type FunctionChanged,
  FunctionDefinition,
  type FunctionId,
  FunctionRefused,
  type FunctionRevisionId,
  type FunctionSourceView,
  type FunctionUses,
  functionUses,
  isFunctionName,
  type LibraryFunction
} from "@dreamspan/shared/functions.ts"
import { Effect, Schema } from "effect"
import { agentFunctions, checkChange } from "../../functions/FunctionStore.ts"
import { functionSignature, shorten } from "../../functions/signature.ts"
import { LIBRARY_CLASSES } from "../capabilities.ts"
import { parallelRead, type RolloutTool, ToolInputRefused, type ToolContext, type ToolOutput } from "../tools.ts"

/** What one actor may do with functions, decided by the host for the run and never by a script. */
export interface FunctionToolAccess {
  /** It runs scripts here: it may list functions and read their sources. Without it, no tools. */
  readonly read: boolean
  /** It may change this chat: an agent with ordinary write access, never a read-only helper. */
  readonly write: boolean
  /** The chat is a Workshop (`allowsOutside`), which also has the user's library. */
  readonly workshop: boolean
}

/** Only this module can set these: a script, a plugin or a server's result can't claim a change or a code. */
const functionChange = Symbol("functionChange")
const functionFailure = Symbol("functionFailure")
const changesFunctions = Symbol("changesFunctions")

/** `data` is the result as JSON for scripts, and `returns` its shape. */
interface FunctionToolOutput extends ToolOutput {
  readonly data?: unknown
  readonly [functionChange]?: FunctionChanged
  /** Why it failed. */
  readonly [functionFailure]?: string
}
export interface FunctionTool<A = never> extends RolloutTool<A> {
  /** Its receipts hold a change of the branch's functions. */
  readonly [changesFunctions]?: true
  readonly returns: string
  readonly execute: (context: ToolContext, args: A) => Effect.Effect<FunctionToolOutput>
}

/** What a call changed on the branch, from the write itself; undefined for anything else, a replay too. */
export const functionChangeOf = (output: ToolOutput): FunctionChanged | undefined =>
  (output as FunctionToolOutput)[functionChange]

/**
 * What an earlier call of this run changed on the branch, read back from its receipt; null for a refused
 * call, one without a receipt and any tool but these. `ctx` has the call's own id and the run's scoped
 * reader. It writes nothing, checks no body and needs no arguments. A storage failure is the caller's to
 * retry: going on without the change would give the run a table it never had.
 */
export const recoverFunctionChange = (tool: RolloutTool<never>, ctx: ToolContext) =>
  (tool as FunctionTool)[changesFunctions] ? agentFunctions(ctx).recovered() : Effect.succeed(null)

/**
 * A run's table from the start: `snapshot`, frozen before the run's first call, and what each of its
 * calls changed. `order` is the call's place in the whole run (its script, then its ordinal in it), so
 * changes apply once each and in the order they were made however they are listed. Applying one alone to
 * a later table would bring back an older revision, or a name removed since.
 */
export const functionTableFrom = (
  snapshot: ReadonlyArray<FrozenFunction>,
  calls: ReadonlyArray<{ readonly order: number; readonly changed: FunctionChanged | null | undefined }>
): ReadonlyArray<FrozenFunction> =>
  [...new Map(calls.map((call) => [call.order, call])).values()]
    .sort((a, b) => a.order - b.order)
    .reduce((table, { changed }) => (changed ? advanceFunctionTable(table, changed) : table), snapshot)

/**
 * A run's function table for its next invocation, right after one of its own calls, in the order they
 * were made: a failed call, a read, a replay and a library change leave it as it is. The invocation that
 * made the call keeps the old one.
 */
export const functionTableAfter = (
  table: ReadonlyArray<FrozenFunction>,
  output: ToolOutput
): ReadonlyArray<FrozenFunction> => {
  const changed = functionChangeOf(output)
  return changed === undefined ? table : advanceFunctionTable(table, changed)
}

/**
 * Why a call of these tools failed, as the code a script catches ("stale", "exists", …). Undefined for
 * any other output, whatever its `data` says: safe to ask of every tool's.
 */
export const functionErrorCode = (output: ToolOutput): string | undefined =>
  output.isError ? (output as FunctionToolOutput)[functionFailure] : undefined

const MAX_ERROR_CHARS = 1_500
/** One page of a list as JSON in UTF-8 bytes, whatever the functions in it say. */
const PAGE_BYTES = 12_000
const PAGE = 20
const MAX_PAGE = 50
const MAX_GROUPS = 20
const MAX_USES = 12
const DESCRIPTION_CHARS = 160

// --- Failures

/** A failure for the model, with the revision to go on from where there is one. Never a source. */
const refusal = (error: unknown): FunctionToolOutput => {
  const failure = (error ?? {}) as Partial<Pick<FunctionRefused, "message" | "reason" | "currentRevision">> & {
    readonly _tag?: string
    readonly entity?: string
  }
  const answer = (reason: string, text: string, currentRevision?: string | null) => ({
    text: shortenLines(text),
    isError: true,
    data: { reason, ...(currentRevision === undefined ? {} : { currentRevision }) },
    [functionFailure]: reason
  })
  if (error instanceof ToolInputRefused) return answer("invalid", error.message)
  switch (failure._tag) {
    case "FunctionRefused":
      return answer(
        failure.reason!,
        `${failure.message}${failure.currentRevision ? ` Its current revision is ${failure.currentRevision}.` : ""}`,
        failure.currentRevision
      )
    case "EffectUndoRefused":
      return answer("refused", failure.message!)
    case "NotFound":
      return failure.entity?.includes("rollout")
        ? answer("unavailable", "This run can't change functions now.")
        : answer("missing", "There is no such function or revision here. Look it up in the list.")
    default:
      return answer("failed", "The functions could not be read or saved. Try again.")
  }
}
/** Each line and the whole bounded: a schema error quotes the value it refuses. */
const shortenLines = (text: string) => {
  const short = text
    .split("\n")
    .map((line) => (line.length <= 300 ? line : `${line.slice(0, 299).toWellFormed()}…`))
    .join("\n")
  return short.length <= MAX_ERROR_CHARS ? short : `${short.slice(0, MAX_ERROR_CHARS - 1).toWellFormed()}…`
}

/** A tool's body, answering every failure as a result the script can catch. Stop still interrupts it. */
const answering = <E>(tool: string, body: Effect.Effect<FunctionToolOutput, E>): Effect.Effect<FunctionToolOutput> =>
  body.pipe(
    Effect.catch((error) => {
      const output = refusal(error)
      const reason = (output.data as { readonly reason: string }).reason
      // The error itself may hold the source.
      return reason === "failed"
        ? Effect.as(
            Effect.logWarning(`${tool} failed`, (error as { readonly _tag?: string } | null)?._tag ?? "unknown"),
            output
          )
        : Effect.succeed(output)
    }),
    Effect.catchDefect(() => Effect.as(Effect.logWarning(`${tool} failed unexpectedly`), refusal(null)))
  )

const refuse = (message: string) => Effect.fail(new ToolInputRefused(message))

/** A changing call's receipt, before anything else of it: what was done or refused stays that. */
const receiptOf = ({ reader, userId, rolloutId, toolCallId }: ToolContext) =>
  reader.RolloutToolReceipt({ userId, rolloutId, toolCallId })

// --- Arguments

const strict = { additionalProperties: false } as const
const nameField = Type.String({ minLength: 1, maxLength: 64, description: "As it's called: fn.<name>." })
const revisionField = (description: string) =>
  Type.Union([Type.String({ maxLength: 100 }), Type.Null()], { description })
const schemaField = (description: string) => Type.Object({}, { additionalProperties: true, description })
const names = Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 64 }))
const definitionFields = {
  name: nameField,
  description: Type.String({ maxLength: 1000, description: "What it does, for whoever looks for it." }),
  parameters: schemaField('JSON Schema of its one argument, with type "object".'),
  body: Type.String({
    minLength: 1,
    description: "Body of an async function. Its only local is args; it can use tools, fn and lib, and returns a value."
  }),
  result: Type.Optional(schemaField("JSON Schema of what it returns.")),
  group: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: "The group it's listed under." })),
  requires: Type.Optional(
    Type.Object({ tools: names, functions: names }, { ...strict, description: "Tools and functions it needs." })
  )
}
const pageFields = {
  query: Type.Optional(Type.String({ maxLength: 200, description: "Words in the name, group or description." })),
  group: Type.Optional(Type.String({ minLength: 1, maxLength: 60 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "The nextOffset of the page before." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PAGE }))
}

interface DefinitionArgs {
  readonly name: string
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
  readonly body: string
  readonly result?: Readonly<Record<string, unknown>>
  readonly group?: string
  readonly requires?: { readonly tools?: ReadonlyArray<string>; readonly functions?: ReadonlyArray<string> }
}
interface PageArgs {
  readonly query?: string
  readonly group?: string
  readonly offset?: number
  readonly limit?: number
}

/** A group as it is stored, without the spaces around it. */
const groupField = (group: string | undefined) =>
  group === undefined
    ? Effect.succeed({})
    : group.trim() === ""
      ? refuse("A group needs a name. Leave group out for none.")
      : Effect.succeed({ group: group.trim() })

const decodeDefinition = Schema.decodeUnknownEffect(FunctionDefinition)
const definitionOf = ({ name, description, parameters, body, result, group, requires }: DefinitionArgs) =>
  Effect.gen(function* () {
    const { tools = [], functions = [] } = requires ?? {}
    return yield* decodeDefinition({
      name,
      description,
      parameters,
      body,
      ...(result === undefined ? {} : { result }),
      ...(yield* groupField(group)),
      ...(tools.length + functions.length === 0 ? {} : { requires: { tools, functions } })
    }).pipe(Effect.mapError((error) => new ToolInputRefused(`This function can't be saved. ${error.message}`)))
  })

// --- What a script gets

const uses = ({ tools, functions }: FrozenFunction["uses"]) => ({
  ...(tools.length ? { tools: tools.slice(0, MAX_USES) } : {}),
  ...(functions.length ? { functions: functions.slice(0, MAX_USES) } : {})
})
const summary = (one: BranchFunction | LibraryFunction, call: string) => ({
  signature: functionSignature(call, one),
  description: shorten(one.description, DESCRIPTION_CHARS),
  ...(one.group === null ? {} : { group: one.group }),
  revision: one.revisionId,
  ...uses(one.uses),
  sourceBytes: one.sourceBytes
})
const SUMMARY = "signature, description, group?, revision, tools?, functions?, sourceBytes"

/** Whole rows up to the size of a page, at least one, and where the next page starts. */
const fitted = <A, Row>(
  page: { readonly items: ReadonlyArray<A>; readonly nextOffset: number | null },
  offset: number,
  row: (item: A) => Row,
  limit = page.items.length
) => {
  const rows: Array<Row> = []
  let size = 0
  for (const item of page.items.slice(0, limit)) {
    const next = row(item)
    size += Buffer.byteLength(JSON.stringify(next))
    if (rows.length > 0 && size > PAGE_BYTES) break
    rows.push(next)
  }
  return { rows, nextOffset: rows.length < page.items.length ? offset + rows.length : page.nextOffset }
}
const more = (nextOffset: number | null) => (nextOffset === null ? "" : ` More from offset ${nextOffset}.`)

/** What a page of functions says. */
const listing = <A extends { readonly name: string }, Row>(
  page: {
    readonly items: ReadonlyArray<A>
    readonly total: number
    readonly groups: ReadonlyArray<{ readonly group: string | null; readonly count: number }>
    readonly nextOffset: number | null
  },
  offset: number,
  status: string,
  row: (item: A) => Row
): FunctionToolOutput => {
  const { rows: functions, nextOffset } = fitted(page, offset, row)
  const shown = page.items.slice(0, functions.length).map((item) => item.name)
  return {
    text:
      `${page.total} ${status}${shown.length ? `, from ${offset + 1}: ${shown.join(", ")}` : ""}.` + more(nextOffset),
    data: {
      functions,
      total: page.total,
      nextOffset,
      // Once, with the first page.
      ...(offset === 0
        ? {
            groups: page.groups.slice(0, MAX_GROUPS),
            ...(page.groups.length > MAX_GROUPS ? { moreGroups: page.groups.length - MAX_GROUPS } : {})
          }
        : {})
    }
  }
}
const LISTING = "total:number, nextOffset:number|null, groups?:[{group:string|null, count:number}], moreGroups?:number"

/** The whole source in `data`: a script that edits a cut one would save it cut. */
const sourceOf = (name: string, { revision, definition }: FunctionSourceView) => {
  const { name: _name, ...rest } = definition
  return {
    name,
    ...rest,
    revision: revision.revisionId,
    current: revision.current,
    parentRevision: revision.parentRevisionId,
    sourceBytes: revision.sourceBytes
  }
}
const SOURCE =
  "description, group?, parameters, result?, requires?, body:string, revision, current:boolean, parentRevision:string|null, sourceBytes"
const sourceText = (call: string, view: FunctionSourceView) =>
  `${functionSignature(call, view.definition)}, ${view.revision.current ? "current" : "earlier"} revision ` +
  `${view.revision.revisionId}, ${view.revision.sourceBytes} bytes. Its source is in data.body.`

// --- A branch's own functions

const changedData = (changed: FunctionChanged) => ({
  action: changed.action,
  name: changed.name,
  revision: changed.revisionId,
  previousRevision: changed.previousRevisionId,
  callable: changed.binding !== null,
  ...(changed.binding === null ? {} : { signature: functionSignature(`fn.${changed.name}`, changed.binding) })
})
/** Saves, removes or restores, and hands the host what the write did: once, so never for a replay. */
const changeBranch = <E>(ctx: ToolContext, planned: Effect.Effect<AgentFunctionChange, E>) =>
  Effect.gen(function* (): Effect.fn.Return<FunctionToolOutput, unknown> {
    const functions = agentFunctions(ctx)
    const receipt = yield* receiptOf(ctx)
    if (receipt) {
      const earlier = receipt.isError ? null : yield* functions.recovered()
      if (earlier !== null) return { text: receipt.text, data: changedData(earlier), replayed: true }
      return receipt.isError ? { ...receipt, replayed: true } : yield* refuse("This call id is another call's already.")
    }
    const { text, changed, replayed } = yield* functions.change(yield* planned)
    return { text, data: changedData(changed), ...(replayed ? { replayed: true } : { [functionChange]: changed }) }
  })
const CHANGED =
  "{action:string, name:string, revision:string|null, previousRevision:string|null, callable:boolean, signature?:string}"

const saveFunction: FunctionTool<DefinitionArgs & { readonly expectedRevision: string | null }> = {
  [changesFunctions]: true,
  source: import.meta.url,
  id: "save_function",
  storyRead: "account",
  label: "Saved a function",
  titleField: "name",
  explanation: "Save a JavaScript function in this chat for later scripts.",
  effect: "chat_state",
  description:
    "Saves a named function on this branch, for you and every other agent here to call as fn.<name>(args), from your next script on. " +
    "It isn't run. The whole definition is replaced. A later revision needs the current one as expectedRevision; if it changed, read it again first. " +
    "Everyone here can read its source and description: pass private facts as arguments instead.",
  parameters: Type.Object(
    {
      ...definitionFields,
      expectedRevision: revisionField("null for a new function, else the revision it replaces.")
    },
    strict
  ),
  returns: CHANGED,
  summarize: ({ name }) => name,
  execute: (ctx, args) =>
    answering(
      "save_function",
      changeBranch(
        ctx,
        Effect.map(definitionOf(args), (definition) => ({
          _tag: "Save" as const,
          definition,
          expectedRevision: args.expectedRevision as FunctionRevisionId | null
        }))
      )
    )
}

interface RemoveArgs {
  readonly name: string
  readonly expectedRevision: string | null
  readonly action?: "remove" | "archive" | "restore"
  readonly revision?: string
}
const removal = ({ name, expectedRevision, action = "remove", revision }: RemoveArgs) =>
  Effect.gen(function* () {
    if (!isFunctionName(name)) return yield* refuse(`"${name}" isn't a function name.`)
    const expected = expectedRevision as FunctionRevisionId | null
    if (action === "restore" && revision !== undefined)
      return {
        _tag: "Restore",
        name,
        revisionId: revision as FunctionRevisionId,
        expectedRevision: expected
      } satisfies AgentFunctionChange
    if (revision !== undefined) return yield* refuse('revision goes with action "restore" only.')
    if (expected === null)
      return yield* refuse(
        action === "restore"
          ? `Give the revision of "${name}" to restore. list_functions with status "removed" or history has it.`
          : `Give the current revision of "${name}" as expectedRevision.`
      )
    if (action === "remove") return { _tag: "Remove", name, expectedRevision: expected } satisfies AgentFunctionChange
    return {
      _tag: "Archive",
      name,
      archived: action === "archive",
      expectedRevision: expected
    } satisfies AgentFunctionChange
  })

const removeFunction: FunctionTool<RemoveArgs> = {
  [changesFunctions]: true,
  source: import.meta.url,
  id: "remove_function",
  storyRead: "account",
  label: "Changed a saved function",
  titleField: "name",
  explanation: "Remove, archive or restore a function saved in this chat.",
  effect: "chat_state",
  description:
    "Removes one of this branch's own functions, archives it (out of use, name kept) or restores it. Its revisions are kept. " +
    "restore takes it out of the archive; with revision, it puts back that earlier revision, also of a removed function (expectedRevision null).",
  parameters: Type.Object(
    {
      name: nameField,
      expectedRevision: revisionField("Its current revision; null only to restore a removed one."),
      action: Type.Optional(
        Type.Union([Type.Literal("remove"), Type.Literal("archive"), Type.Literal("restore")], {
          description: "remove unless given."
        })
      ),
      revision: Type.Optional(
        Type.String({ minLength: 1, maxLength: 100, description: "For restore: the earlier revision to put back." })
      )
    },
    strict
  ),
  returns: CHANGED,
  summarize: ({ name, action }) => (action === undefined || action === "remove" ? name : `${name} (${action})`),
  execute: (ctx, args) => answering("remove_function", changeBranch(ctx, removal(args)))
}

/** Which of the two a name is here: an attachment is the library's, under the id it has there. */
const originOf = ({ source, revision }: BranchFunctionSource) => ({
  source,
  ...(source === "attached" ? { libraryId: revision.functionId } : {})
})
const ORIGIN = 'source:"local"|"attached", libraryId?'

const readFunction: FunctionTool<{ readonly name: string; readonly revision?: string }> = {
  source: import.meta.url,
  id: "read_function",
  storyRead: "account",
  label: "Read a function",
  titleField: "name",
  explanation: "Read the source of a function this chat can use.",
  effect: "read",
  [parallelRead]: true,
  description:
    "Reads one function's whole definition, source included, by name: its current revision or an earlier one it had on this branch. " +
    "source \"attached\" is the user's library function under that name: it can't be saved over or removed here. " +
    "Calling a function doesn't need this.",
  parameters: Type.Object(
    { name: nameField, revision: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })) },
    strict
  ),
  returns: `{name, ${ORIGIN}, ${SOURCE}}`,
  summarize: ({ name }) => name,
  execute: (ctx, { name, revision }) =>
    answering(
      "read_function",
      Effect.map(
        agentFunctions(ctx).read({
          name,
          ...(revision === undefined ? {} : { revisionId: revision as FunctionRevisionId })
        }),
        (view) => ({
          text: sourceText(`fn.${name}`, view) + (view.source === "attached" ? " It's attached from the library." : ""),
          data: { ...originOf(view), ...sourceOf(name, view) }
        })
      )
    )
}

const listFunctions: FunctionTool<
  PageArgs & { readonly status?: "active" | "archived" | "removed"; readonly history?: string }
> = {
  source: import.meta.url,
  id: "list_functions",
  storyRead: "account",
  label: "Listed functions",
  explanation: "List the functions this chat can use.",
  effect: "read",
  [parallelRead]: true,
  description:
    "Lists the functions here with their signatures and revisions, never their sources: this branch's own (local) and the user's library ones attached to it. " +
    "blocked ones can't be called; unresolved names what one needs that isn't here. history lists one local function's revisions instead, newest first; only offset and limit go with it.",
  parameters: Type.Object(
    {
      ...pageFields,
      status: Type.Optional(
        Type.Union([Type.Literal("active"), Type.Literal("archived"), Type.Literal("removed")], {
          description: "active unless given."
        })
      ),
      history: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "A function's name." }))
    },
    strict
  ),
  returns:
    `{functions:[{name, ${ORIGIN}, ${SUMMARY}, blocked?, unresolved?, updateAvailable?}], ${LISTING}}; ` +
    "with history: {name, revisions:[{revision, current, by, description, sourceBytes, createdAt}], nextOffset}",
  summarize: ({ query, history }) => history ?? query ?? "",
  execute: (ctx, { history, status, offset = 0, limit = PAGE, query, group }) =>
    answering(
      "list_functions",
      Effect.gen(function* () {
        const functions = agentFunctions(ctx)
        if (history !== undefined) {
          if (query !== undefined || group !== undefined || status !== undefined)
            return yield* refuse("history lists one function's revisions: query, group and status don't go with it.")
          const page = fitted(
            yield* functions.history({ name: history, offset }),
            offset,
            (one) => ({
              revision: one.revisionId,
              current: one.current,
              by: one.origin,
              description: shorten(one.description, DESCRIPTION_CHARS),
              sourceBytes: one.sourceBytes,
              createdAt: one.createdAt
            }),
            limit
          )
          return {
            text: `fn.${history}: ${page.rows.length} revisions, from ${offset + 1}.` + more(page.nextOffset),
            data: { name: history, revisions: page.rows, nextOffset: page.nextOffset }
          }
        }
        const wanted = status ?? "active"
        const page = yield* functions.list({
          status: wanted,
          offset,
          limit,
          ...(query === undefined ? {} : { query }),
          ...(yield* groupField(group))
        })
        return listing(page, offset, `${wanted} functions`, (one) => ({
          name: one.name,
          source: one.source,
          ...(one.source === "attached" ? { libraryId: one.functionId } : {}),
          ...summary(one, `fn.${one.name}`),
          ...(one.blocked === null ? {} : { blocked: one.blocked }),
          ...(one.unresolved.length ? { unresolved: one.unresolved.slice(0, MAX_USES) } : {}),
          ...(one.updateAvailable ? { updateAvailable: true } : {})
        }))
      })
    )
}

// --- The user's library, from a Workshop (spec/WORKSHOP-CARDS.md §2). What it holds is looked at under
// the `library.functions` class, except what is in view; changing it needs `library.write` besides.

const LIBRARY = { gatedBy: [LIBRARY_CLASSES.function], storyRead: "library", replyTool: false } as const
const LIBRARY_WRITE = { ...LIBRARY, capability: "library.write" } as const

/** Asks the user's leave to look at the library, once a reply; `line` says what this call would do. */
const lookThrough = (ctx: ToolContext, line: string) =>
  Effect.gen(function* () {
    const allowed = ctx.sight
      ? yield* ctx.sight.gate(LIBRARY_CLASSES.function, line)
      : { ok: false as const, text: "The function library isn't available here." }
    if (!allowed.ok) return yield* new FunctionRefused({ reason: "unavailable", message: allowed.text })
  })

/**
 * A library function's newest revision, or `revision` of it, as far as the reply may see it: in view, or
 * after its class is allowed. An id that isn't there asks as well, so nothing about it is told before.
 */
const openLibrary = (ctx: ToolContext, id: string, revision?: string) =>
  Effect.gen(function* () {
    const { library } = agentFunctions(ctx)
    const functionId = id as FunctionId
    const read = library.read({
      functionId,
      ...(revision === undefined ? {} : { revisionId: revision as FunctionRevisionId })
    })
    const found = yield* read.pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
    if (found && (yield* library.inView(functionId, found.source.revision.revisionId))) return found
    yield* lookThrough(ctx, `It wants to open the function “${found?.function.name ?? id}”.`)
    // As it is now: the question may have waited a while.
    return yield* read
  })
/**
 * Another function in the library with this name, where the reply may know of it without asking. Only
 * looked up: `sight.gate` would answer an unseen one as access refused, which ends a script.
 */
const visibleNamesake = (ctx: ToolContext, name: string, except: string | undefined) =>
  Effect.gen(function* () {
    const { library } = agentFunctions(ctx)
    for (const status of ["active", "archived"] as const) {
      const { items } = yield* library.list({ status, query: name })
      const one = items.find((item) => item.name === name && item.functionId !== except)
      if (one === undefined) continue
      if (yield* library.inView(one.functionId, one.revisionId)) return one
      const allowed = yield* ctx.sight?.allows?.(LIBRARY_CLASSES.function) ?? Effect.succeed(false)
      return allowed ? one : undefined
    }
    return undefined
  })
const LibraryAnswer = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    revision: Schema.String,
    unchanged: Schema.optionalKey(Schema.Boolean)
  })
)

/** A library change with its receipt first: a refusal kept from an earlier try is still a refusal. */
const changeLibrary = (ctx: ToolContext, planned: Effect.Effect<AgentLibraryFunctionChange, ToolInputRefused>) =>
  Effect.gen(function* () {
    const receipt = yield* receiptOf(ctx)
    if (receipt?.isError) return { ...receipt, replayed: true as const }
    const change = yield* planned
    const write = Effect.gen(function* () {
      if (change._tag !== "Create") yield* openLibrary(ctx, change.functionId)
      return yield* agentFunctions(ctx).library.change(change, yield* ctx.sight?.position ?? Effect.undefined)
    })
    const text = receipt?.text ?? (yield* write)
    const saved = yield* Schema.decodeUnknownEffect(LibraryAnswer)(text)
    return {
      text,
      data: {
        ...saved,
        ...("definition" in change ? { signature: functionSignature(saved.name, change.definition) } : {})
      },
      ...(receipt === null ? {} : { replayed: true as const })
    }
  })

/** The entry a change names, as it is now: what an approval shows, and that the change is still of it. */
const libraryTarget = (ctx: ToolContext, id: string, expectedRevision: string) =>
  Effect.gen(function* () {
    const { function: one, source } = yield* openLibrary(ctx, id)
    if (one.deletedAt !== null) return yield* refuse("That function is no longer in the library.")
    if (one.revisionId !== expectedRevision)
      return yield* refuse(
        `"${one.name}" changed since that revision. Read it again before changing it. Its current revision is ${one.revisionId}.`
      )
    return { one, definition: source.definition }
  })

const json = (value: unknown) => (value === undefined ? "" : JSON.stringify(value, null, 2))
const shownFields = (definition: FunctionDefinition | undefined): ReadonlyArray<readonly [string, string]> => {
  const list = (needs: FunctionUses | undefined) =>
    needs ? [...needs.tools, ...needs.functions.map((name) => `fn.${name}`)].join(", ") : ""
  return [
    ["Name", definition?.name ?? ""],
    ["Description", definition?.description ?? ""],
    ["Group", definition?.group ?? ""],
    ["Input", json(definition?.parameters)],
    ["Result", json(definition?.result)],
    // What it says it needs, and with it what its source calls: either can change without the other.
    ["Requires", list(definition?.requires)],
    ["Uses", list(definition && functionUses(definition))],
    ["Source", definition?.body ?? ""]
  ]
}
/** What the user is asked, or the refusal that spares them the question. */
const described = <A, E>(body: Effect.Effect<A, E>) =>
  Effect.mapError(body, (error) => new ToolInputRefused(refusal(error).text))

interface SaveLibraryArgs extends DefinitionArgs {
  readonly id?: string
  readonly expectedRevision: string | null
  readonly message?: string
}
const libraryChange = (args: SaveLibraryArgs) =>
  Effect.gen(function* () {
    const { id, expectedRevision, message } = args
    if ((id === undefined) !== (expectedRevision === null))
      return yield* refuse(
        "Give both id and expectedRevision to revise a library function, or neither (expectedRevision null) for a new one."
      )
    const definition = yield* definitionOf(args)
    if (id === undefined) return { _tag: "Create", definition } satisfies AgentLibraryFunctionChange
    return {
      _tag: "Revise",
      functionId: id as FunctionId,
      definition,
      expectedRevision: expectedRevision as FunctionRevisionId,
      ...(message === undefined ? {} : { message })
    } satisfies AgentLibraryFunctionChange
  })

const saveLibraryFunction: FunctionTool<SaveLibraryArgs> = {
  ...LIBRARY_WRITE,
  source: import.meta.url,
  id: "save_library_function",
  label: "Saved a library function",
  titleField: "name",
  explanation: "Create or revise a JavaScript function in your library, with Undo.",
  effect: "library",
  description:
    "Creates a function in the user's library, or revises one by id with its current revision. The whole definition is replaced; nothing is run. " +
    "Chats use it only after the user attaches it, and keep the revision they attached. For this workshop's own use, use save_function.",
  parameters: Type.Object(
    {
      ...definitionFields,
      id: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "The library function to revise." })),
      expectedRevision: revisionField("null for a new function, else the revision it replaces."),
      message: Type.Optional(Type.String({ maxLength: 500, description: "What this revision changes, in a line." }))
    },
    strict
  ),
  returns: "{id:string, name:string, revision:string, unchanged?:boolean, signature:string}",
  summarize: ({ name }) => name,
  describe: (ctx, args) =>
    described(
      Effect.gen(function* () {
        const change = yield* libraryChange(args)
        // A body that can't be saved is refused before the user is asked.
        yield* checkChange(change, ctx.userId)
        const { name } = change.definition
        const after = shownFields(change.definition)
        const target =
          change._tag === "Create" ? undefined : yield* libraryTarget(ctx, change.functionId, change.expectedRevision)
        // Asked only for what can be saved. A name taken by one the reply hasn't seen is left to the write,
        // which refuses it without saying what has it.
        const taken = yield* visibleNamesake(ctx, name, target?.one.functionId)
        if (taken)
          return yield* refuse(
            `The library has a function "${name}" already, with id ${taken.functionId} and current revision ${taken.revisionId}. Revise that one or pick another name.`
          )
        if (target === undefined)
          return {
            title: `Create the library function “${name}”`,
            rows: after.flatMap(([label, value]) => (value === "" ? [] : [{ label, value }]))
          }
        const { one, definition } = target
        const before = new Map(shownFields(definition))
        return {
          title: `Edit the library function “${one.name}”`,
          rows: args.message === undefined ? [] : [{ label: "Message", value: args.message }],
          changes: after.flatMap(([field, value]) =>
            before.get(field) === value ? [] : [{ field, before: before.get(field)!, after: value }]
          )
        }
      })
    ),
  execute: (ctx, args) => answering("save_library_function", changeLibrary(ctx, libraryChange(args)))
}

const archiveLibraryFunction: FunctionTool<{
  readonly id: string
  readonly expectedRevision: string
  readonly archived: boolean
}> = {
  ...LIBRARY_WRITE,
  source: import.meta.url,
  id: "archive_library_function",
  label: "Archived or restored a library function",
  titleField: "id",
  explanation: "Archive a function in your library or bring it back, with Undo.",
  effect: "library",
  description:
    "Archives a function of the user's library, or takes it out of the archive. Chats that attached it keep it. Only the user can delete one.",
  parameters: Type.Object(
    {
      id: Type.String({ minLength: 1, maxLength: 100 }),
      expectedRevision: Type.String({ minLength: 1, maxLength: 100, description: "Its current revision." }),
      archived: Type.Boolean()
    },
    strict
  ),
  returns: "{id:string, name:string, revision:string, unchanged?:boolean}",
  summarize: ({ archived }) => (archived ? "archive" : "restore"),
  describe: (ctx, { id, expectedRevision, archived }) =>
    described(
      Effect.map(libraryTarget(ctx, id, expectedRevision), ({ one }) => ({
        title: `${archived ? "Archive" : "Unarchive"} the library function “${one.name}”`,
        rows: [{ label: "Description", value: one.description }]
      }))
    ),
  execute: (ctx, { id, expectedRevision, archived }) =>
    answering(
      "archive_library_function",
      changeLibrary(
        ctx,
        Effect.succeed({
          _tag: "SetArchived",
          functionId: id as FunctionId,
          archived,
          expectedRevision: expectedRevision as FunctionRevisionId
        })
      )
    )
}

const readLibraryFunction: FunctionTool<{ readonly id: string; readonly revision?: string }> = {
  ...LIBRARY,
  source: import.meta.url,
  id: "read_library_function",
  label: "Read a library function",
  titleField: "id",
  explanation: "Read the source of a function in your library.",
  effect: "read",
  description:
    "Reads one function of the user's library by id, source included: its newest revision, or an earlier one (parentRevision leads back).",
  parameters: Type.Object(
    {
      id: Type.String({ minLength: 1, maxLength: 100 }),
      revision: Type.Optional(Type.String({ minLength: 1, maxLength: 100 }))
    },
    strict
  ),
  returns: `{id, name, archived:boolean, deleted:boolean, ${SOURCE}}`,
  summarize: ({ id }) => id,
  execute: (ctx, { id, revision }) =>
    answering(
      "read_library_function",
      Effect.map(openLibrary(ctx, id, revision), ({ function: one, source }) => ({
        text: sourceText(source.definition.name, source),
        data: {
          id: one.functionId,
          archived: one.archivedAt !== null,
          deleted: one.deletedAt !== null,
          ...sourceOf(source.definition.name, source)
        }
      }))
    )
}

const listLibraryFunctions: FunctionTool<PageArgs & { readonly status?: "active" | "archived" }> = {
  ...LIBRARY,
  source: import.meta.url,
  id: "list_library_functions",
  label: "Listed library functions",
  explanation: "List the functions in your library.",
  effect: "read",
  description:
    "Lists the functions in the user's library with their ids, signatures and revisions, never their sources.",
  parameters: Type.Object(
    {
      ...pageFields,
      status: Type.Optional(
        Type.Union([Type.Literal("active"), Type.Literal("archived")], { description: "active unless given." })
      )
    },
    strict
  ),
  returns: `{functions:[{id, name, ${SUMMARY}}], ${LISTING}}`,
  summarize: ({ query }) => query ?? "",
  execute: (ctx, { status = "active", offset = 0, limit = PAGE, query, group }) =>
    answering(
      "list_library_functions",
      Effect.gen(function* () {
        const words = query?.trim()
        const inGroup = yield* groupField(group)
        yield* lookThrough(
          ctx,
          words
            ? `It wants to search your functions for “${words}”, and to read what it finds.`
            : "It wants to list your functions, and to read what it finds."
        )
        const page = yield* agentFunctions(ctx).library.list({
          status,
          offset,
          limit,
          ...(query === undefined ? {} : { query }),
          ...inGroup
        })
        return listing(page, offset, `${status} library functions`, (one) => ({
          id: one.functionId,
          name: one.name,
          ...summary(one, one.name)
        }))
      })
    )
}

/**
 * The function tools one actor's scripts can call, for the JavaScript catalog. Frozen with the run
 * like the rest of the catalog, and no grant: the write itself still refuses a story's helper, and
 * the library still asks or refuses, for looking (`gatedBy`) and for changing (`capability`) apart.
 */
export const functionTools = ({ read, write, workshop }: FunctionToolAccess): ReadonlyArray<FunctionTool> => {
  if (!read) return []
  return [
    listFunctions,
    readFunction,
    ...(write ? [saveFunction, removeFunction] : []),
    ...(workshop ? [listLibraryFunctions, readLibraryFunction] : []),
    ...(workshop && write ? [saveLibraryFunction, archiveLibraryFunction] : [])
  ]
}
