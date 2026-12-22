import { ToolInputRefused } from "./tools.ts"
// Asking first (spec/WORKSHOP.md §3.4). Before a tool runs, its capability's standing in the
// workshop decides: Off refuses with a plain message the model also receives; Allowed runs it;
// Ask first records a pending approval (bound to the rollout, the call id and the arguments'
// digest) and waits, holding no provider request, until the user answers through
// `AnswerToolApproval`, Stop cancels the wait, or the process ends. A run the process ended is
// parked as interrupted, and the built Resume runs the call through here again: its approval row
// supplies uncertainty only; consent never transfers to a new run. Resume describes the
// current targets again, and a call that may have started asks with a warning.
import { createHash } from "node:crypto"
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import type { ApprovalAnswer, CapabilityMode } from "@dreamspan/shared/workshopApi.ts"
import { Deferred, Effect } from "effect"
import type { Reader, Writer } from "../db/Database.ts"
import { mcpToolAllowed } from "@dreamspan/shared/mcp.ts"
import { type CapabilityRegistries, MCP_CAPABILITY, resolveMode } from "./capabilities.ts"
import { ledgerCall, mcpHostOf, mcpStoryOn, mcpWorkshopMode } from "./tools/mcp.ts"
import type { McpToolRef, RolloutTool, ToolContext } from "./tools.ts"

/** Classes whose calls never leave the reply: no capability, no asking (a swipe undoes them). */
const IN_REPLY = new Set(["read", "chat_state"])

const stable = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(stable)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, stable((value as Record<string, unknown>)[key])])
        )
      : value

/** The arguments' digest an answer must name. */
export const argsDigest = (args: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(stable(args ?? {})))
    .digest("hex")

const DECLINED = "The user declined this."
/** What the model hears of an interrupted call that isn't run again (spec/MCP.md §8.3): never that nothing was done. */
const NOT_RERUN = "This was interrupted and may already have happened; it wasn't run again."
/** `open`: the call may have run before a stop, so nothing says that it wasn't done. */
const notDone = (open: boolean) => (open ? "" : ", so this wasn't done")
const storyOffText = (label: string, open: boolean) =>
  `“${label}” is turned off for this chat${notDone(open)}. Don't try it again unless the user turns it on.`
const offText = (label: string, open: boolean) =>
  `“${label}” is turned off in this workshop${notDone(open)}. Don't try it again unless the user turns it on.`

/** Waiting calls by `<rollout>:<call>`. A rollout id is unique, so one map serves every server. */
type Answer = { readonly answer: ApprovalAnswer; readonly note: string | null; readonly revoked?: boolean }
const waiters = new Map<
  string,
  {
    readonly chatId: string
    readonly capability: string
    /** One target of the capability (an MCP server) the wait is for. */
    readonly target?: string
    readonly settle: (answer: Answer) => void
  }
>()
const keyOf = (rolloutId: string, toolCallId: string) => `${rolloutId}:${toolCallId}`

/** Hands an answer the server stored to the call waiting for it; false when none waits here. */
export const deliverAnswer = (rolloutId: string, toolCallId: string, answer: ApprovalAnswer, note: string | null) => {
  const waiter = waiters.get(keyOf(rolloutId, toolCallId))
  if (!waiter) return false
  waiters.delete(keyOf(rolloutId, toolCallId))
  waiter.settle({ answer, note })
  return true
}

/** Off also ends current waits, including one displayed in another tab. */
export const cancelCapability = (chatId: string, capability: string, target?: string) => {
  for (const [key, waiter] of waiters) {
    if (waiter.chatId !== chatId || waiter.capability !== capability) continue
    if (target !== undefined && waiter.target !== target) continue
    waiters.delete(key)
    waiter.settle({ answer: "deny", note: null, revoked: true })
  }
}

/** The arguments as they are, one row a field: the description of a tool that has none of its own. */
export const argumentRows = (args: unknown) =>
  args !== null && typeof args === "object" && !Array.isArray(args)
    ? Object.entries(args as Record<string, unknown>).map(([label, value]) => ({
        label,
        value: typeof value === "string" ? value : JSON.stringify(value, null, 2)
      }))
    : [{ label: "arguments", value: JSON.stringify(args) }]

export type PermitResult =
  | { readonly run: true; readonly approvalDigest?: string }
  | {
      readonly run: false
      readonly text: string
      /** The user refused this action, or turned its access off while it waited. */
      readonly reason?: "declined" | "revoked"
      /**
       * It isn't run now, but it was made before a stop and may have happened then. Whoever keeps
       * the result goes by this, never by the text.
       */
      readonly uncertain?: true
    }

export interface PermitInput {
  /**
   * Why the call can't go ahead, or undefined. Asked before anything is described, and again right
   * before the user is asked: reading what the question shows may take a while. Dispatcher lookups
   * must not reveal a forbidden name.
   */
  readonly validate?: () => string | undefined
  readonly unavailableText?: string
  readonly tool: RolloutTool<never>
  readonly context: ToolContext
  readonly args: unknown
  /**
   * The exact content this call lets in (`RolloutTool.approvalTarget`). An earlier "Allow in this
   * workshop" for the same digest allows it; the answer to this one is remembered for it alone.
   */
  readonly grantTarget?: string
  /** The call was made before a stop or a restart and had no result: it may have run. */
  readonly dangling: boolean
  /** The user gave it new arguments since, so this call was never made: it is asked about, but nothing says it may have run. */
  readonly edited?: boolean
  /** The call starts or stops waiting, with what it will do. */
  readonly onWaiting: (prompt: ApprovalPrompt | null) => void
}

/** Which MCP servers and tools may be used now, read once and then asked of any tool. */
export const readMcpAccess = ({
  reader,
  userId,
  chatId,
  story
}: Pick<PermitDeps, "reader" | "userId" | "chatId" | "story">) =>
  Effect.gen(function* () {
    const workflowBindings = story?.workflowBindingsNow
      ? yield* story.workflowBindingsNow.pipe(
          Effect.orElseSucceed(
            () =>
              new Map<string, ReadonlySet<string> | null>() as ReadonlyMap<string, ReadonlySet<string> | null> | null
          )
        )
      : null
    const choices =
      story && workflowBindings === null
        ? story.choicesNow
          ? yield* story.choicesNow.pipe(Effect.orElseSucceed(() => story.mcpChoices))
          : story.mcpChoices
        : undefined
    const entries = story
      ? (yield* reader.McpStoryConnections({ userId: userId as never })).map((connection) => ({
          connection,
          grant: (workflowBindings !== null ? workflowBindings.has(connection.id) : mcpStoryOn(connection, choices))
            ? ("allow" as const)
            : ("off" as const)
        }))
      : yield* reader.McpWorkshopConnections({ userId: userId as never, chatId: chatId as never })
    return (ref: Pick<McpToolRef, "connection" | "tool">) => {
      const entry = entries.find(({ connection }) => connection.id === ref.connection)
      if (!entry) return { standing: "missing" } as const
      const { connection } = entry
      if (mcpWorkshopMode(entry) === "off") return { standing: "off", connection } as const
      const listed = connection.tools.find((t) => t.name === ref.tool)
      const stageSubset = workflowBindings?.get(ref.connection)
      return !listed || !mcpToolAllowed(listed, connection.use) || (stageSubset && !stageSubset.has(ref.tool))
        ? ({ standing: "tool_off", connection } as const)
        : ({ standing: "allowed", connection } as const)
    }
  })

export interface PermitDeps {
  readonly registries: CapabilityRegistries
  readonly reader: Reader["Service"]
  readonly writer: Writer["Service"]
  readonly userId: string
  readonly chatId: string
  readonly rolloutId: string
  /**
   * A story reply (spec/MCP.md §5.1): the branch's own server choices at the reply's parent
   * (`agent.mcp`), frozen with the run, decide over the account's Stories switch. Absent: a workshop.
   */
  readonly story?: {
    readonly mcpChoices: Readonly<Record<string, boolean>>
    /**
     * The branch's choices as they are now, read at each call: a server turned off since the run
     * began (a Resume's included) is off. Absent or failing: the frozen ones.
     */
    readonly choicesNow?: Effect.Effect<Readonly<Record<string, boolean>>, unknown>
    /**
     * For workflow stages: live map of active bound `mcp_server` connectionId -> allowed tool subset
     * (`null` = all server-allowed tools). `null` indicates legacy branch mode (use `choicesNow`).
     * Checked on every MCP call so unbinding or narrowing a tool slot revokes access immediately.
     */
    readonly workflowBindingsNow?: Effect.Effect<ReadonlyMap<string, ReadonlySet<string> | null> | null, unknown>
  }
}

/**
 * Whether a call may run now. `access`: whose grants, servers and live bindings it goes by, for a
 * run's scratch, which is cleared once some of that is taken away (javascript/scratchAccess.ts).
 */
export interface Permit {
  (input: PermitInput): Effect.Effect<PermitResult>
  readonly access?: Omit<PermitDeps, "reader" | "writer"> | undefined
}

export const makePermit = ({ reader, writer, ...access }: PermitDeps): Permit =>
  Object.assign(permitWith({ reader, writer, ...access }), { access })

/**
 * What a story allows now, read once. Fails where it can't be read: a call then goes by no servers
 * or by the frozen choices (`readMcpAccess`), neither of which says what is so now.
 */
const storyNow = (story: NonNullable<PermitDeps["story"]>) =>
  Effect.gen(function* () {
    const bindings = story.workflowBindingsNow ? yield* story.workflowBindingsNow : null
    if (bindings !== null) return { mcpChoices: story.mcpChoices, workflowBindingsNow: Effect.succeed(bindings) }
    return { mcpChoices: story.choicesNow ? yield* story.choicesNow : story.mcpChoices }
  })

/**
 * Whether what this tool gave earlier may still be seen, by the access its calls go by now: the same
 * grants, servers and live bindings, where a permit would refuse the call outright. It never asks the
 * user anything, and a grant that asks first counts unless `asks` is false (a run that can't ask).
 * Fails where the access can't be read.
 */
export const stillAllowed = (
  deps: Omit<PermitDeps, "writer">,
  tool: Pick<RolloutTool<never>, "capability" | "requiredCapabilities" | "effect" | "mcp">,
  { asks = true }: { readonly asks?: boolean } = {}
) =>
  Effect.gen(function* () {
    const { capability, requiredCapabilities = [], effect, mcp } = tool
    // As `resolveMode` has it: what leaves the reply without a capability is off.
    if (capability === undefined && !IN_REPLY.has(effect)) return false
    const needed = capability === undefined ? requiredCapabilities : [capability, ...requiredCapabilities]
    if (needed.length > 0) {
      const grants = new Map<string, CapabilityMode>(
        (yield* deps.reader.WorkshopGrants({
          userId: deps.userId as never,
          chatId: deps.chatId as never,
          now: Date.now()
        })).map((g) => [g.capability, g.mode])
      )
      const modes = needed.map((id) => resolveMode(deps.registries, grants, id, effect))
      if (modes.some((mode) => mode === "off" || (mode === "ask" && !asks))) return false
    }
    if (mcp === undefined) return true
    const story = deps.story && (yield* storyNow(deps.story))
    return (yield* readMcpAccess({ ...deps, ...(story ? { story } : {}) }))(mcp).standing === "allowed"
  })

/**
 * Interrupting it (Stop) while it waits cancels the approval, and the call's result says it was
 * stopped, as for any running tool.
 */
const permitWith =
  (deps: PermitDeps) =>
  ({
    tool,
    context,
    args,
    grantTarget,
    dangling,
    edited = false,
    onWaiting,
    unavailableText,
    validate
  }: PermitInput): Effect.Effect<PermitResult> =>
    Effect.gen(function* () {
      const { reader, writer, userId, rolloutId, registries } = deps
      if (tool.capability === undefined && IN_REPLY.has(tool.effect)) {
        const invalid = validate?.()
        return invalid ? ({ run: false, text: invalid } as const) : ({ run: true } as const)
      }
      const grants = new Map<string, CapabilityMode>(
        (yield* reader.WorkshopGrants({ userId: userId as never, chatId: deps.chatId as never, now: Date.now() })).map(
          (g) => [g.capability, g.mode]
        )
      )
      const resolved = resolveMode(registries, grants, tool.capability, tool.effect)
      // These arguments ask whatever the capability's mode, and only this one call can be allowed.
      const forced =
        resolved !== "off" &&
        (tool.alwaysAsk?.(args as never) === true ||
          (tool.mustAsk ? yield* tool.mustAsk(context, args as never).pipe(Effect.orElseSucceed(() => true)) : false))
      const mode =
        resolved === "off"
          ? "off"
          : tool.approval === "always" || forced
            ? "ask"
            : tool.approval === "rollback"
              ? "allow"
              : resolved
      const capability = tool.capability ?? `effect:${tool.effect}`
      const capabilityLabel = registries.workshopCapabilities.get(tool.capability ?? "")?.label ?? tool.label
      // Stages asking at once can have the same provider id. A script's calls have ids of their own,
      // which its journal finds their questions by.
      const toolCallId =
        context.parentCallId === undefined ? (context.scopedCallId ?? context.toolCallId) : context.toolCallId
      // The content's digest is part of what an answer names: an answer can't move to other content.
      const digest = argsDigest({ tool: tool.id, capability, args, ...(grantTarget ? { target: grantTarget } : {}) })
      const again = dangling && !IN_REPLY.has(tool.effect)
      const mcpCall = tool.capability === MCP_CAPABILITY && tool.mcp !== undefined
      /** What the ledger knows of a server's call made before a stop. */
      const sent =
        again && mcpCall
          ? yield* reader.McpCallsFor({ userId: userId as never, rolloutId, ...ledgerCall(context) })
          : []
      const prior =
        again && !mcpCall
          ? yield* reader.ToolApprovalFor({ userId: userId as never, rolloutId, toolCallId, digest })
          : null
      // Only waiting before: it never ran, unless that very question already said that it may have.
      const uncertain =
        again &&
        (mcpCall
          ? sent.length > 0
          : prior?.uncertain === true || (prior?.status !== "pending" && prior?.status !== "cancelled"))
      /** What a refusal may say, and keep for later. */
      const open = uncertain && !edited
      const refused = (text: string, reason?: "declined" | "revoked") =>
        ({
          run: false,
          text: open ? `${NOT_RERUN} ${text}` : text,
          ...(reason ? { reason } : {}),
          ...(open ? { uncertain: true as const } : {})
        }) as const
      if (mode === "off") return refused(unavailableText ?? offText(capabilityLabel, open))
      // An MCP server's tool (spec/MCP.md §5.1, §8.3): the server's own On or Off here decides,
      // checked at the call (it may have been turned off since the turn began). Enabling is the
      // consent: a fresh call runs. A call the app may already have sent asks first, with what
      // the ledger knows; one it never sent runs.
      let rerun: ApprovalPrompt["rerun"] | undefined
      if (mcpCall && tool.mcp) {
        const ref = tool.mcp
        const story = deps.story
        const now = (yield* readMcpAccess(deps))(ref)
        if (now.standing === "missing")
          return refused(unavailableText ?? `${ref.connectionName} isn't available here now.`)
        const { connection } = now
        if (now.standing === "off")
          return refused(unavailableText ?? (story ? storyOffText : offText)(connection.name, open))
        if (now.standing === "tool_off")
          return refused(
            unavailableText ??
              `${connection.name}'s tool “${ref.tool}” isn't allowed now${notDone(open)}. Don't try it again unless the user allows it.`
          )
        const invalidCall = validate?.()
        if (invalidCall) return { run: false, text: invalidCall } as const
        const last = sent.at(-1)
        if (!last) return { run: true } as const
        rerun = {
          connectionId: connection.id,
          connection: connection.name,
          host: mcpHostOf(connection),
          sentAt: last.startedAt,
          status: last.status
        }
      }
      const invalid = rerun ? undefined : validate?.()
      if (invalid) return { run: false, text: invalid } as const
      // One that may have run asks below, whatever an earlier answer said.
      if (mode === "allow" && !uncertain) return { run: true } as const
      // This exact content was allowed in this workshop before (and the capability isn't Off).
      if (grantTarget && !uncertain && !rerun) {
        const remembered = yield* reader.WorkshopGrants({
          userId: userId as never,
          chatId: deps.chatId as never,
          now: Date.now(),
          target: grantTarget
        })
        if (remembered.some((g) => g.capability === capability && g.mode === "allow")) return { run: true } as const
      }

      // A missing target cannot become a different target after the user approves.
      const described = rerun
        ? ({ title: `Run “${tool.label}” again`, rows: argumentRows(args) } as Pick<
            ApprovalPrompt,
            "title" | "rows" | "changes" | "storyAt" | "storyScope" | "plugin" | "presentation" | "once"
          >)
        : tool.describe
          ? yield* Effect.suspend(() => tool.describe!(context, args as never)).pipe(
              Effect.catch((error) =>
                Effect.succeed(error instanceof ToolInputRefused ? { refused: error.message } : undefined)
              ),
              Effect.catchCause(() => Effect.succeed(undefined))
            )
          : undefined
      if (described && "refused" in described) return refused(described.refused)
      if (tool.describe && !described && !rerun)
        return refused("This change couldn't be described safely. Read the item again before trying.")
      const prompt: ApprovalPrompt = {
        // Only a call on the story is bound to the asking tab's position; a library or
        // setting change can be allowed from any tab.
        ...(described?.presentation ? { presentation: described.presentation } : {}),
        ...(described?.plugin ? { plugin: described.plugin } : {}),
        ...(described?.storyAt ? { storyAt: described.storyAt } : {}),
        ...(described?.storyScope ? { storyScope: described.storyScope } : {}),
        rolloutId,
        toolCallId,
        digest,
        capability,
        capabilityLabel,
        ...(grantTarget ? { grantTarget } : {}),
        title: described?.title ?? `${capabilityLabel}: ${tool.id}`,
        rows: described?.rows ?? argumentRows(args),
        ...(described?.changes ? { changes: described.changes } : {}),
        ...(described?.once || forced ? { once: true } : {}),
        uncertain,
        ...(rerun ? { rerun } : {})
      }
      const late = validate?.()
      if (late) return { run: false, text: late } as const
      const key = keyOf(rolloutId, toolCallId)
      if (waiters.has(key)) return { run: false, text: "This call is already waiting. Use a new call." } as const
      // Waiting before the row exists, so an answer can't arrive with no one to hand it to.
      const deferred = Deferred.makeUnsafe<Answer>()
      waiters.set(key, {
        chatId: deps.chatId,
        capability,
        ...(rerun ? { target: rerun.connectionId } : {}),
        settle: (answer) => Deferred.doneUnsafe(deferred, Effect.succeed(answer))
      })
      const answered = yield* writer
        .RequestToolApproval({ userId: userId as never, rolloutId, toolCallId, digest, capability, prompt })
        .pipe(
          Effect.andThen(Effect.sync(() => onWaiting(prompt))),
          Effect.andThen(Deferred.await(deferred)),
          Effect.onInterrupt(() =>
            writer
              .SettleToolApproval({ userId: userId as never, rolloutId, toolCallId, status: "cancelled" })
              .pipe(Effect.ignore)
          ),
          Effect.ensuring(Effect.sync(() => (waiters.delete(key), onWaiting(null))))
        )
      const off = () => refused(unavailableText ?? offText(capabilityLabel, open), "revoked")
      if (answered.revoked) return off()
      if (answered.answer === "deny") {
        const declined = rerun ? NOT_RERUN : open ? `${DECLINED} ${NOT_RERUN}` : DECLINED
        return {
          ...refused("", "declined"),
          text: answered.note ? `${declined} Their note: ${answered.note}` : declined
        }
      }
      const grantsNow = new Map<string, CapabilityMode>(
        (yield* reader.WorkshopGrants({ userId: userId as never, chatId: deps.chatId as never, now: Date.now() })).map(
          (g) => [g.capability, g.mode]
        )
      )
      if (resolveMode(registries, grantsNow, tool.capability, tool.effect) === "off") return off()
      const consumed = yield* writer.SettleToolApproval({
        userId: userId as never,
        rolloutId,
        toolCallId,
        status: "used"
      })
      return consumed
        ? ({ run: true, approvalDigest: digest } as const)
        : refused("This approval is no longer current. Ask again.")
    }).pipe(
      Effect.catchTag(["NotFound", "StorageError", "RpcClientError", "ApprovalRefused"], () =>
        // One made before a stop may have run, and now nothing can tell.
        Effect.succeed<PermitResult>(
          dangling && !edited && !IN_REPLY.has(tool.effect)
            ? { run: false, text: `${NOT_RERUN} The app couldn't check whether this is allowed.`, uncertain: true }
            : { run: false, text: "The app couldn't check whether this is allowed. Try again." }
        )
      )
    )

/**
 * The tools a fresh turn offers, given the workshop's grants: a capability turned Off takes its
 * tools out of the next turn's definitions (the cache breaks once), and is named in the
 * instructions. Ask first and Allowed change only execution, so the definitions stay as they were.
 */
export const offeredByGrants = <
  T extends {
    readonly capability?: string | undefined
    readonly requiredCapabilities?: ReadonlyArray<string> | undefined
    readonly gatedBy?: ReadonlyArray<string> | undefined
    readonly effect: string
  }
>(
  deps: Pick<PermitDeps, "registries" | "reader" | "userId" | "chatId">,
  tools: ReadonlyArray<T>
): Effect.Effect<{ readonly tools: ReadonlyArray<T>; readonly off: ReadonlyArray<string> }> =>
  Effect.gen(function* () {
    // Story tools carry no capability: nothing to read, and their definitions stay byte-identical.
    if (!tools.some((tool) => tool.capability !== undefined || tool.requiredCapabilities?.length || tool.gatedBy))
      return { tools, off: [] }
    const grants = new Map<string, CapabilityMode>(
      (yield* deps.reader
        .WorkshopGrants({ userId: deps.userId as never, chatId: deps.chatId as never, now: Date.now() })
        .pipe(Effect.orElseSucceed(() => []))).map((g) => [g.capability, g.mode])
    )
    const off = new Set<string>()
    const noteOff = (id: string) => off.add(deps.registries.workshopCapabilities.get(id)?.label ?? id)
    const offered = tools.filter((tool) => {
      const required =
        tool.capability === undefined
          ? tool.requiredCapabilities
          : [tool.capability, ...(tool.requiredCapabilities ?? [])]
      const blocked = required?.filter((id) => resolveMode(deps.registries, grants, id, tool.effect) === "off") ?? []
      blocked.forEach(noteOff)
      return blocked.length === 0
    })
    // A library class turned off here keeps its tools (what's in view is read with them),
    // but it's named, so the assistant asks for an attachment instead (WORKSHOP-CARDS §2.2).
    for (const tool of tools) for (const id of tool.gatedBy ?? []) if (grants.get(id) === "off") noteOff(id)
    return { tools: offered, off: [...off] }
  })

/**
 * Asks the user one question about a call that isn't a tool's own permit, with the same pending
 * row, wait and answer as Ask first: a subagent that couldn't be resumed (spec/SUBAGENTS.md §8),
 * "Start the task again" or "Leave it". `allow` only when the user chose to; Stop, Off and a
 * stale answer are `deny`. Its row (and the prompt's `toolCallId`, which an answer names) is
 * `<call>:ask`; the prompt shows on the call's own step.
 *
 * `callerEnded` (`ToolContext.callerEnded`) is asked right before the question, which then isn't
 * shown, and once the user allowed it, which then counts for nothing here. The answer has its text.
 * What the user declined, or Off, is told as that.
 *
 * `denied`: the user declined it, or its access was withdrawn before the answer could be used. Absent
 * on another `allow: false`: the question couldn't be asked or its answer couldn't be read.
 */
export const askUser = (
  deps: Pick<PermitDeps, "reader" | "writer" | "userId" | "chatId" | "rolloutId">,
  input: {
    readonly toolCallId: string
    readonly capability: string
    readonly prompt: Omit<ApprovalPrompt, "rolloutId" | "toolCallId" | "digest" | "capability">
    readonly onWaiting: (prompt: ApprovalPrompt | null) => void
    /** Its row's key beside the call's (`<call>:<key>`): one per question a call may ask. Default `ask`. */
    readonly key?: string
    readonly callerEnded?: (() => string | undefined) | undefined
  }
): Effect.Effect<{
  readonly allow: boolean
  readonly note: string | null
  readonly callerEnded?: string
  readonly denied?: "declined" | "revoked"
}> =>
  Effect.gen(function* () {
    const { writer, userId, rolloutId } = deps
    const { capability } = input
    // Its own row and answer key beside the call's: the call's permit may already have asked
    // (Resume runs a dangling call through it), and a call asks its permit question once.
    const toolCallId = `${input.toolCallId}:${input.key ?? "ask"}`
    const digest = argsDigest({ ask: input.prompt.title, capability, rows: input.prompt.rows })
    const prompt: ApprovalPrompt = { ...input.prompt, rolloutId, toolCallId, digest, capability }
    const key = keyOf(rolloutId, toolCallId)
    if (waiters.has(key)) return { allow: false, note: null }
    const over = input.callerEnded?.()
    if (over !== undefined) return { allow: false, note: null, callerEnded: over }
    const deferred = Deferred.makeUnsafe<Answer>()
    waiters.set(key, {
      chatId: deps.chatId,
      capability,
      settle: (answer) => Deferred.doneUnsafe(deferred, Effect.succeed(answer))
    })
    const answered = yield* writer
      .RequestToolApproval({ userId: userId as never, rolloutId, toolCallId, digest, capability, prompt })
      .pipe(
        Effect.andThen(Effect.sync(() => input.onWaiting(prompt))),
        Effect.andThen(Deferred.await(deferred)),
        Effect.onInterrupt(() =>
          writer
            .SettleToolApproval({ userId: userId as never, rolloutId, toolCallId, status: "cancelled" })
            .pipe(Effect.ignore)
        ),
        Effect.ensuring(Effect.sync(() => (waiters.delete(key), input.onWaiting(null))))
      )
    if (answered.revoked) return { allow: false, note: answered.note, denied: "revoked" as const }
    if (answered.answer === "deny") return { allow: false, note: answered.note, denied: "declined" as const }
    const consumed = yield* writer.SettleToolApproval({
      userId: userId as never,
      rolloutId,
      toolCallId,
      status: "used"
    })
    // Allowed, but turned off (or its run stopped) before the answer was used.
    if (!consumed) return { allow: false, note: null, denied: "revoked" as const }
    const late = input.callerEnded?.()
    return late === undefined ? { allow: true, note: null } : { allow: false, note: null, callerEnded: late }
  }).pipe(
    Effect.catchTag(["NotFound", "StorageError", "RpcClientError", "ApprovalRefused"], () =>
      Effect.succeed({ allow: false, note: null })
    )
  )
