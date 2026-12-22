// The one path to a tool's work (spec/JAVASCRIPT.md §6). A call the model made (sent directly,
// loaded, dispatched or left dangling by a stop) and a call a running tool makes for itself (a
// nested call) both run through `attempt` and `settle`: the same receipts, snapshots, live
// permission, chat-state lock, saved effects and refresh hooks. session.ts keeps what belongs to
// the provider's transcript: argument repair, load points, paging and the result message.
import { Cause, Data, Effect, Exit, Fiber, Option, Scope, Semaphore } from "effect"
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { Reader, Writer } from "../db/Database.ts"
import { provesOnlyCommit } from "../db/operationReceipts.ts"
import type { PermitInput, PermitResult } from "./approvals.ts"
import type { LibrarySight } from "./librarySight.ts"
import { BAD_ARGS, boundedArguments, CALL_TOOL, fitsTool, missingTool } from "./dispatcher.ts"
import { mayAct, outsideEffect, UNCERTAIN_EFFECT } from "./effects.ts"
import { issueOrder } from "./parallelReads.ts"
import { NO_REPLY, SEND_MESSAGE } from "./steps.ts"
import { FINISH_POST, FINISH_PREP, FINISH_SIDECAR } from "@dreamspan/shared/agentInstructions.ts"
import { FINISH_STAGE } from "./workflowEngine.ts"
import { toolData, toolDataParts } from "./toolData.ts"
import {
  type FrozenTool,
  keepStepTitle,
  knownStepTitle,
  nestedCaller,
  parallelRead,
  type RolloutTool,
  type ToolContext,
  type ToolOutput
} from "./tools.ts"

const NESTED_UNCERTAIN = "This didn't finish. It may already have happened; check before trying it again."

/** What later nested calls are told once one has ended their caller. */
const ENDED = {
  declined: "The user declined an earlier action, so nothing more was done.",
  revoked: "Access was turned off meanwhile, so nothing more was done.",
  unsaved: "An earlier tool call could not be saved, so nothing more was done.",
  stopped: "This was stopped, so nothing more was done.",
  unknown: "An earlier action may or may not have happened, so nothing more was done."
} as const

/** What `NestedCall.beforeDispatch` fails with once `callerEnded` answers, with that answer. */
export class CallerEnded extends Data.TaggedError("CallerEnded")<{ readonly message: string }> {}

/** Effects whose whole work is the saved change a receipt is written with. */
const STORED: ReadonlySet<string> = new Set(["chat_state", "library", "setup"])

/** Tools that work outside storage, and ask the user all they ask before they do anything. */
const ASKS_FIRST: ReadonlySet<string> = new Set(["agent", "message_agent", "export_to_file"])

/** A read that may overlap its neighbours: opted in by the host, and never one that asks, bills or makes calls. */
export const isIndependent = (tool: RolloutTool<never>) =>
  tool[parallelRead] === true &&
  tool.effect === "read" &&
  !tool.mcp &&
  !tool.gatedBy &&
  !tool.subagents &&
  !tool[nestedCaller]

/**
 * One tool call a running tool makes (`ToolContext.nested`). A recorded call that reaches its tool
 * goes `record`, the permission check (which may ask), `beforeDispatch`, the tool, `settled`.
 * `callerEnded` is asked once it has its turn, before anything is asked of the user, before
 * `beforeDispatch`, and before and after each question the tool itself asks.
 *
 * Who settles a call its host already keeps under `id` (an id saved before `call`):
 * - `settled` has every call `record` returned true for, whether or not the tool then ran: refused
 *   by the permission check or by `beforeDispatch`, stopped while it waited, or answered from an
 *   earlier receipt (`output.replayed`) without `beforeDispatch`.
 * - The host itself, from the result it is given, for a call `record` never ran for, or didn't
 *   save: unavailable, invalid or a reused id, over before its turn, its caller's code ended by
 *   then, or no longer allowed.
 *   `settled` isn't run for these, and nothing was done.
 * - A host interrupted while it waits has no result. It closes what it left open when it ends.
 */
export interface NestedCall {
  /** The host's own id for this call, unused in the run: its receipt, approval and effects are kept under it. */
  readonly id: string
  readonly tool: string
  /** One JSON object, exactly as the tool's frozen definition takes it; absent: none. */
  readonly args?: unknown
  /** Interrupts the call when it aborts, also while it waits its turn or for the user. */
  readonly signal?: AbortSignal
  /**
   * Why the call mustn't start any more, or undefined while it may: the code that made it is over,
   * where that can end before the calling tool does (one function of a script). It never throws, and
   * its first answer stands. The call is then refused with it as `caller_ended`, which isn't `fatal`.
   * One that has started goes on, except past a question of its tool's own (a look at the library, a
   * subagent's copy): that isn't shown any more, or allowing it counts for nothing. What else ends
   * the caller still does, declining such a question too.
   */
  readonly callerEnded?: () => string | undefined
  /**
   * Saves that the call is about to be made, with its checked arguments. False (or a failure): it
   * isn't made. Runs after the calls before it, and before anything is asked or done.
   */
  readonly record: (args: unknown) => Effect.Effect<boolean, unknown>
  /**
   * Saves that the tool is about to run: after any approval was given and used, with nothing of the
   * tool's own done yet. A failure: it doesn't run, and the caller ends (`unsaved`), except with
   * `CallerEnded`, which refuses this call alone. A stop waits for it, then keeps the tool from starting.
   */
  readonly beforeDispatch?: Effect.Effect<void, unknown>
  /**
   * How a recorded call ended, also one a stop cut off; runs before the caller has the result. A
   * failure leaves the result as it is, marks it `unsaved` and ends the caller.
   */
  readonly settled?: (result: NestedResult) => Effect.Effect<void, unknown>
}

export interface NestedResult {
  readonly id: string
  readonly tool: string
  /**
   * `refused`: it never ran, or it only read and ended where the user denied it what it asked for.
   * `stopped`: cut off with nothing done outside the app's reach.
   * `unknown`: it started and may have taken effect, but nothing says how it ended.
   */
  readonly outcome: "completed" | "failed" | "refused" | "stopped" | "unknown"
  /**
   * Why it was refused. A name that isn't offered, is off or was never there is `unavailable`, alike.
   * On another outcome, `declined` or `revoked`: the user denied it part of what it asked for; and
   * `caller_ended`: its code was over at a question of the tool's own, and the outcome says what it did.
   */
  readonly reason?:
    "unavailable" | "invalid" | "declined" | "revoked" | "unsaved" | "reused" | "ended" | "caller_ended" | "other"
  /** The calling tool must end: every later call of it is refused. Otherwise it may go on. */
  readonly fatal: boolean
  /** `settled` failed: the outcome and output are the call's own, but the caller's record lacks them. */
  readonly unsaved?: true
  /** What the tool returned, whole: unquoted and unpaged, for the caller's own result to bound and quote. */
  readonly output: ToolOutput
}

/** What a tool that makes calls of its own is given while it runs. Closed, and its calls stopped, when it ends. */
export interface NestedCalls {
  /**
   * The calling tool's own call was made before a stop or a restart and had no result. Its earlier
   * calls may have happened: settle them from their records, never by making them again.
   */
  readonly dangling: boolean
  /** The definitions it may call: the run's frozen offer it can execute, less the controls. */
  readonly tools: ReadonlyArray<FrozenTool>
  /** Calls start in the order these begin; only adjacent independent reads overlap. */
  readonly call: (input: NestedCall) => Effect.Effect<NestedResult>
}

interface Refusal {
  readonly text: string
  readonly reason?: "declined" | "revoked" | "unsaved" | "ended" | "caller_ended"
  /** Not run now, but it may have happened before a stop (`PermitResult`). */
  readonly uncertain?: true
}

interface CallState {
  /** Its body was entered: from here on an outside effect may have happened. */
  dispatched: boolean
  /** The permission check, the arguments or `enter` kept it from running. */
  refused?: Refusal
  invalid?: boolean
  /** A nested call's: what `callerEnded` said when the user was about to be asked, or had allowed it. */
  callerEnded?: string
  /** A nested call's: the user denied it a question of its tool's own (a look at the library, a copy). */
  denied?: "declined" | "revoked"
}

export const callState = (): CallState => ({ dispatched: false })

interface Attempt {
  readonly tool: RolloutTool<never>
  readonly id: string
  readonly args: unknown
  /** Made before a stop or a restart, without a result. */
  readonly dangling: boolean
  /** The user gave it new arguments since, so no run made this very call. */
  readonly edited?: boolean
  /** The model's call this one is made inside. */
  readonly parent?: string
  readonly validate?: () => string | undefined
  /** A nested call's, for the questions its tool asks: it notes its answer in `state`. */
  readonly callerEnded?: () => string | undefined
  readonly unavailableText?: string
  /** The last thing before the body, once it is permitted; a refusal keeps it from running. */
  readonly enter?: Effect.Effect<Refusal | undefined>
  /** What only this call's body is given beside the run's context. */
  readonly extra?: Partial<ToolContext>
  readonly state: CallState
}

export interface ToolExecutorDeps {
  readonly userId: UserId
  readonly rolloutId: string
  readonly reader: Reader["Service"]
  readonly writer: Writer["Service"]
  readonly tools: ReadonlyArray<RolloutTool<never>>
  /** The run's frozen offer. */
  readonly offered: ReadonlyArray<FrozenTool>
  readonly permit?: (input: PermitInput) => Effect.Effect<PermitResult>
  readonly admits: (effect: string) => boolean
  /** Every result is quoted data here (a workshop), not only a server's. */
  readonly quotesAll: boolean
  /** Outside effects are the run's to make, so each non-read call keeps a receipt. */
  readonly allowsOutside: boolean
  /** The id receipts and the MCP ledger are kept under; applied here once, and once by the context's own storage. */
  readonly scoped: (id: string) => string
  readonly context: (id: string, parent?: string) => ToolContext
  readonly cache: Map<string, unknown>
  readonly snapshots?: Readonly<Record<string, unknown>> | undefined
  readonly chatStateMutex?: Semaphore.Semaphore | undefined
  readonly onWaiting: (id: string, prompt: ApprovalPrompt | null) => void
  /** Claims an id for the run; false when a call has it already. */
  readonly claim: (id: string) => boolean
  /** Why the run takes no more calls (it already ended its turn, or is stopping at a limit). */
  readonly over: () => string | undefined
  /** Whether the run itself may still act (a detached task's). */
  readonly authorize?: Effect.Effect<boolean> | undefined
  /**
   * Why an action isn't made again: the same one may already have happened. Asked before a call that
   * may act is permitted, and never where its receipt answers it. Absent: nothing is compared.
   */
  readonly repeated?:
    | ((call: {
        readonly tool: RolloutTool<never>
        readonly id: string
        readonly args: unknown
        readonly nested: boolean
      }) => Effect.Effect<string | undefined>)
    | undefined
  /** Something a refusal's redo must not repeat is about to happen, or did; `parent`: inside that call. */
  readonly irreversible: (parent?: string) => void
  readonly onState?: (() => void) | undefined
  readonly onLibraryChanged?: (() => void) | undefined
}

/** What went wrong, for a log: never the error's own words, which can quote arguments and secrets. */
export const failureKind = (cause: Cause.Cause<unknown>): string => {
  const tag = (Option.getOrUndefined(Cause.findErrorOption(cause)) as { readonly _tag?: unknown } | undefined)?._tag
  return Cause.hasDies(cause)
    ? "defect"
    : typeof tag === "string" && /^\w{1,60}$/.test(tag)
      ? tag
      : Cause.hasFails(cause)
        ? "failure"
        : "interrupted"
}

export const makeToolExecutor = (deps: ToolExecutorDeps) => {
  const { userId, rolloutId, reader, writer, cache } = deps
  // Even independent reads can have a live Ask grant or share a snapshot hook.
  const preparation = Semaphore.makeUnsafe(1)

  const prepare = (tool: RolloutTool<never>, id: string, parent?: string) =>
    Effect.gen(function* () {
      const hook = tool.snapshot
      if (!hook || cache.has(`snapshot:${hook.key}`)) return
      yield* hook.prepare(deps.context(id, parent), deps.snapshots?.[hook.key])
      cache.set(`snapshot:${hook.key}`, true)
    })

  /** Checks and runs one call: its receipt if it has one, else its permission and then its body. */
  const attempt = ({
    tool,
    id,
    args,
    dangling,
    edited = false,
    parent,
    validate,
    callerEnded,
    unavailableText,
    enter,
    extra,
    state
  }: Attempt) => {
    const context = (): ToolContext => {
      const own = deps.context(id, parent)
      keepStepTitle(tool, own)
      const sight = own.sight
      if (parent === undefined) return own
      // The tool turns a denial into its own words, so a nested call's is noted where it is made.
      const userDenied = (reason: "declined" | "revoked") => void (state.denied ??= reason)
      const nested: ToolContext = { ...own, ...(callerEnded ? { callerEnded } : {}), userDenied }
      if (sight === undefined) return nested
      const gate: LibrarySight["gate"] = (capability, line, mode) =>
        Effect.suspend(() =>
          // Refused at an earlier question: a tool that could do without that one still ends here.
          state.callerEnded !== undefined
            ? Effect.succeed({ ok: false, text: state.callerEnded, reason: "caller_ended" } as const)
            : Effect.tap(sight.gate(capability, line, mode, callerEnded), (decision) =>
                Effect.sync(() => {
                  if (!decision.ok && decision.reason && decision.reason !== "caller_ended") userDenied(decision.reason)
                })
              )
        )
      return { ...nested, sight: { ...sight, gate } }
    }
    const refuse = (refused: Refusal): ToolOutput => {
      state.refused = refused
      return { text: refused.text, isError: true }
    }
    const perform = (approvalDigest?: string) => {
      const body = Effect.suspend(() => {
        state.dispatched = true
        const ctx = { ...context(), ...extra, ...(approvalDigest ? { approvalDigest } : {}) }
        // One level only: a nested call never gets to make calls of its own.
        return tool[nestedCaller] && parent === undefined
          ? Effect.acquireUseRelease(
              Effect.sync(() => openNested(id, dangling)),
              ({ calls }) => tool.execute({ ...ctx, nested: calls }, args as never),
              ({ close }) => close
            )
          : tool.execute(ctx, args as never)
      })
      return enter
        ? Effect.flatMap(enter, (refused) => (refused ? Effect.succeed<ToolOutput>(refuse(refused)) : body))
        : body
    }
    // The capability's standing decides, asking the user first where it says so; without
    // a permit, a dangling call with outside effects may already have happened.
    const permitted: Effect.Effect<ToolOutput> = deps.permit
      ? deps
          .permit({
            // A call-specific capability (a card's own skill) is checked as the tool's.
            tool: (() => {
              const capability = tool.capabilityFor?.(context(), args as never)
              return capability ? { ...tool, capability } : tool
            })(),
            context: context(),
            args,
            ...(() => {
              const grantTarget = tool.approvalTarget?.(context(), args as never)
              return grantTarget ? { grantTarget } : {}
            })(),
            dangling,
            ...(edited ? { edited } : {}),
            ...(unavailableText === undefined ? {} : { unavailableText }),
            ...(validate ? { validate } : {}),
            onWaiting: (prompt) => deps.onWaiting(id, prompt)
          })
          .pipe(
            preparation.withPermits(1),
            Effect.flatMap((permit) =>
              permit.run ? perform(permit.approvalDigest) : Effect.succeed<ToolOutput>(refuse(permit))
            )
          )
      : Effect.suspend(() => {
          const invalid = validate?.()
          if (invalid) return Effect.succeed(refuse({ text: invalid }))
          if (outsideEffect(tool.effect) && dangling)
            return Effect.succeed(refuse({ text: UNCERTAIN_EFFECT, ...(edited ? {} : { uncertain: true as const }) }))
          return perform()
        })
    const { repeated } = deps
    const admitted =
      repeated && mayAct(tool) && !tool[nestedCaller]
        ? Effect.flatMap(repeated({ tool, id, args, nested: parent !== undefined }), (text) =>
            text === undefined
              ? permitted
              : Effect.succeed(
                  // The call itself may have been made before a stop, whatever the other one did.
                  refuse({
                    text,
                    ...(dangling && !edited && outsideEffect(tool.effect) ? { uncertain: true as const } : {})
                  })
                )
          )
        : permitted
    // A committed call's receipt takes precedence over validation against its own
    // changed state (a note may now exist, or its old passage may already be gone).
    const execute =
      tool.effect !== "read"
        ? reader
            .RolloutToolReceipt({ userId, rolloutId, toolCallId: deps.scoped(id) })
            .pipe(
              Effect.flatMap((receipt) =>
                receipt !== null ? Effect.succeed<ToolOutput>({ ...receipt, replayed: true }) : admitted
              )
            )
        : admitted
    // Refused and failed calls too: the step says what the call was about, never an id.
    const titled = Effect.map(execute, (output): ToolOutput => {
      const title = output.presentation ? undefined : knownStepTitle(cache, id)
      return title === undefined ? output : { ...output, presentation: { title } }
    })
    const run = prepare(tool, id, parent).pipe(preparation.withPermits(1), Effect.andThen(titled))
    // A tool that makes calls never holds the lock itself: each of its calls takes it in turn.
    return tool.effect === "chat_state" && deps.chatStateMutex && !tool[nestedCaller]
      ? deps.chatStateMutex.withPermits(1)(run)
      : run
  }

  /**
   * What follows a call that returned: its result quoted where it is data, its receipt and effects
   * saved, and the open views told. `raw`: `own` with anything the caller adds to its text.
   */
  const settle = (call: {
    readonly tool: RolloutTool<never>
    readonly id: string
    readonly parent?: string
    readonly own: ToolOutput
    readonly raw?: ToolOutput
    /** Refused though it may have happened: no receipt, since that would settle it for a Resume. */
    readonly uncertain?: boolean
  }) =>
    Effect.gen(function* () {
      const { tool, id, parent, own, raw = own, uncertain = false } = call
      if (tool.id === "agent" && !own.isError && own.subagent?.detached) deps.irreversible(parent)
      // Skills are the intentionally approved instruction channel; loading returns app-owned
      // frozen definitions. Every other fresh workshop result crosses the same data boundary.
      // An MCP server's result is quoted data in a story too (spec/MCP.md §9), and so is what a tool
      // made of its own calls' results.
      const serverData = deps.quotesAll || tool.mcp !== undefined || tool[nestedCaller] === true
      const quote =
        serverData &&
        !(["tool_search", "load_skill"].includes(tool.id) && !raw.isError && !raw.dataOnly) &&
        !raw.replayed &&
        // The app's own refusals, unless the text comes with a frame: only a result has one.
        (own.frame !== undefined || ![BAD_ARGS, missingTool(tool.id)].includes(own.text))
      const result: ToolOutput =
        quote && !raw.dataOnly && cache.get(`tool-data:${id}`) !== raw.text
          ? { ...raw, text: toolData(raw.text, raw.frame), dataOnly: true }
          : raw
      // A story's MCP call keeps its receipt too, so Resume answers from it (spec/MCP.md §8.2).
      if (!uncertain && tool.effect !== "read" && (deps.allowsOutside || tool.mcp !== undefined))
        yield* writer.RecordRolloutEffects({
          userId,
          rolloutId,
          toolCallId: deps.scoped(id),
          result: result.text,
          isError: result.isError === true,
          ...(result.effects ? { effects: result.effects } : {})
        })
      if (tool.effect === "chat_state" && !result.isError) deps.onState?.()
      if (tool.effect === "library" && !result.isError && !raw.replayed) deps.onLibraryChanged?.()
      return { result, serverData, quote }
    })

  /** The tool's own words again, out of the envelope the app put them in: the caller's result quotes once. */
  const unquoted = (id: string, own: ToolOutput): ToolOutput => {
    const { dataOnly, renderPage: _page, ...output } = own
    const formatted = cache.get(`tool-data:${id}`) === own.text
    // Nothing reads it again: a caller may make hundreds of calls, each with a large result.
    cache.delete(`tool-data:${id}`)
    if (!dataOnly && !own.replayed && !formatted) return output
    const parts = toolDataParts(own.text)
    return { ...output, text: parts.text, ...(parts.frame ? { frame: parts.frame } : {}) }
  }

  /** Whether the ledger leaves open what a server's failed call did there. */
  const mcpUncertain = (id: string) =>
    reader.McpCallsFor({ userId, rolloutId, toolCallId: deps.scoped(id), bareCallId: id }).pipe(
      Effect.map((calls) => {
        const last = calls.at(-1)
        return last !== undefined && last.status !== "complete" && last.status !== "error"
      }),
      Effect.catchCause(() => Effect.succeed(true))
    )

  /**
   * What storage proves of a nested call that started and whose own end was lost; null: nothing. A
   * change saved with its receipt was made. That a call which also works outside storage finished,
   * or that a server's failed call did nothing, needs more than that.
   */
  const proof = (tool: RolloutTool<never>, id: string) =>
    reader.RolloutToolReceipt({ userId, rolloutId, toolCallId: deps.scoped(id) }).pipe(
      Effect.flatMap((receipt) => {
        if (receipt === null || (provesOnlyCommit(receipt.text) && !STORED.has(tool.effect)))
          return Effect.succeed(null)
        return tool.mcp && receipt.isError
          ? Effect.map(mcpUncertain(id), (uncertain) => (uncertain ? null : receipt))
          : Effect.succeed(receipt)
      }),
      Effect.catchCause(() => Effect.succeed(null))
    )

  /**
   * Whether a tool that failed because its caller was over at a question surely did nothing: asked
   * before its result is saved, and false where that can't be told.
   */
  const nothingDone = (tool: RolloutTool<never>, id: string, own: ToolOutput): Effect.Effect<boolean> => {
    if (own.isError !== true || own.effects?.length || own.subagent) return Effect.succeed(false)
    if (!mayAct(tool) || ASKS_FIRST.has(tool.id)) return Effect.succeed(true)
    if (!STORED.has(tool.effect)) return Effect.succeed(false)
    return reader.RolloutToolReceipt({ userId, rolloutId, toolCallId: deps.scoped(id) }).pipe(
      Effect.map((receipt) => receipt === null),
      Effect.catchCause(() => Effect.succeed(false))
    )
  }

  /** Logs that a caller's hook failed, without what it was saving or the error's own words. */
  const hookFailed = (hook: "record" | "beforeDispatch" | "settled", id: string, cause: Cause.Cause<unknown>) =>
    Effect.logWarning(`nested call ${id} of run ${rolloutId}: its ${hook} hook failed (${failureKind(cause)})`)

  // The run's own controls and transports: only the model calls them, never a running tool. Named
  // here, not at the module's top: the worker bundles load this file in a cycle with workflowEngine.ts.
  const controls: ReadonlySet<string> = new Set([
    SEND_MESSAGE,
    NO_REPLY,
    FINISH_STAGE,
    FINISH_PREP,
    FINISH_POST,
    FINISH_SIDECAR,
    CALL_TOOL,
    "ask_user"
  ])
  const catalog = deps.offered.filter((definition) => {
    const tool = deps.tools.find((t) => t.id === definition.name)
    return tool !== undefined && !tool[nestedCaller] && !controls.has(tool.id) && deps.admits(tool.effect)
  })

  const openNested = (parent: string, dangling: boolean) => {
    const scope = Scope.makeUnsafe()
    const order = issueOrder()
    /** Set once no later call may start, with what a later one is told. */
    let ended: string | undefined

    const call = (input: NestedCall): Effect.Effect<NestedResult> =>
      // Nothing can stop it between taking its id and its turn and starting the fiber that gives the
      // turn back: a turn left behind would hold up every later call.
      Effect.uninterruptibleMask((restore) => {
        const { id, signal } = input
        const result = (
          outcome: NestedResult["outcome"],
          output: ToolOutput,
          extra: Pick<NestedResult, "reason"> & { readonly fatal?: string } = {}
        ): NestedResult => {
          const { fatal, reason } = extra
          if (fatal !== undefined) ended ??= fatal
          return { id, tool: input.tool, outcome, ...(reason ? { reason } : {}), fatal: fatal !== undefined, output }
        }
        const refused = (reason: NonNullable<NestedResult["reason"]>, text: string, fatal?: string) =>
          result("refused", { text, isError: true }, { reason, ...(fatal === undefined ? {} : { fatal }) })
        const stopped = () => result("stopped", { text: "Stopped.", isError: true }, { fatal: ENDED.stopped })
        const uncertain = (text = NESTED_UNCERTAIN) =>
          result("unknown", { text, isError: true }, { fatal: ENDED.unknown })

        if (ended !== undefined) return Effect.succeed(refused("ended", ended, ended))
        if (signal?.aborted) return Effect.succeed(stopped())
        const definition = catalog.find((t) => t.name === input.tool)
        const tool = definition && deps.tools.find((t) => t.id === definition.name)
        if (!definition || !tool) return Effect.succeed(refused("unavailable", missingTool(input.tool.slice(0, 150))))
        if (!/^\S{1,200}$/.test(id) || !deps.claim(id))
          return Effect.succeed(refused("reused", "This call's id is already used in this run."))

        // Bounded before it is copied; the copy is the call's own, whatever its caller does next.
        const bounded = boundedArguments(input.args ?? {})
        const args: unknown = bounded ? JSON.parse(JSON.stringify(input.args ?? {})) : {}
        const state = callState()
        const callerEnded = () => input.callerEnded?.()
        /** The same at a question to the user, which the call doesn't get past any more. */
        const overAtQuestion = () => {
          const over = callerEnded()
          if (over !== undefined) state.callerEnded ??= over
          return over
        }
        const invalidArguments = () => {
          const invalid = !bounded || !fitsTool(definition, args) ? BAD_ARGS : tool.validateArguments?.(args)
          if (invalid) state.invalid = true
          return invalid
        }
        /** The permission check runs this when it begins and right before it asks, however long either took. */
        const validate = () => overAtQuestion() ?? invalidArguments()
        /** Its body was entered, and it may have changed or started something. */
        const acted = () => state.dispatched && mayAct(tool)
        let recorded = false

        const enter = Effect.suspend((): Effect.Effect<Refusal | undefined> => {
          // A read beside this one may have ended the caller while this one was being checked.
          if (ended !== undefined) return Effect.succeed({ text: ended, reason: "ended" })
          // So may the code that made it, while the user was asked.
          const over = callerEnded()
          if (over !== undefined) return Effect.succeed({ text: over, reason: "caller_ended" })
          if (input.beforeDispatch === undefined) return Effect.succeed(undefined)
          return Effect.uninterruptible(Effect.exit(input.beforeDispatch)).pipe(
            Effect.flatMap((saved): Effect.Effect<Refusal | undefined> => {
              if (Exit.isSuccess(saved)) return Effect.succeed(undefined)
              const error = Option.getOrUndefined(Cause.findErrorOption(saved.cause))
              if (error instanceof CallerEnded) return Effect.succeed({ text: error.message, reason: "caller_ended" })
              return Effect.as(hookFailed("beforeDispatch", id, saved.cause), {
                text: "The tool call could not be saved, so it wasn't made.",
                reason: "unsaved" as const
              })
            })
          )
        })

        /** It started and its own end was lost: what storage proves, else that it may have happened. */
        const recover = (stop: boolean) =>
          Effect.map(proof(tool, id), (receipt) => {
            if (receipt === null) return uncertain()
            if (!receipt.isError && tool.effect === "chat_state") deps.onState?.()
            if (!receipt.isError && tool.effect === "library") deps.onLibraryChanged?.()
            return result(
              receipt.isError ? "failed" : "completed",
              unquoted(id, { ...receipt, replayed: true }),
              stop ? { fatal: ENDED.stopped } : {}
            )
          })

        const conclude = (exit: Exit.Exit<ToolOutput, unknown>) =>
          Effect.gen(function* () {
            const failed = () => result("failed", { text: "The tool failed.", isError: true })
            if (Exit.isFailure(exit)) {
              const stop = Exit.hasInterrupts(exit)
              return acted() ? yield* recover(stop) : stop ? stopped() : failed()
            }
            const own = exit.value
            // What the user denied it comes first: that ends the caller, whether or not its code was over.
            const late = state.denied === undefined ? state.callerEnded : undefined
            const undone = late !== undefined && !state.refused && (yield* nothingDone(tool, id, own))
            const saved = yield* Effect.exit(settle({ tool, id, parent, own }))
            if (state.refused) {
              const { text, reason } = state.refused
              if (reason === "ended") return refused(reason, text, text)
              if (reason === "caller_ended") return refused(reason, text)
              if (reason) return refused(reason, text, ENDED[reason])
              if (late !== undefined) return refused("caller_ended", late)
              // Off comes first, so arguments that don't fit never tell it from a name that isn't there.
              return refused(text === missingTool(tool.id) ? "unavailable" : state.invalid ? "invalid" : "other", text)
            }
            if (undone && late !== undefined) return refused("caller_ended", late)
            if (Exit.isFailure(saved)) return acted() ? yield* recover(false) : failed()
            const output = unquoted(id, own)
            const why = late === undefined ? {} : ({ reason: "caller_ended" } as const)
            if (!own.isError) return result("completed", output, why)
            // An error receipt says what the model was told, not that the server did nothing.
            if (tool.mcp && (yield* mcpUncertain(id))) return uncertain(output.text)
            return result("failed", output, why)
          })

        /** A question of the tool's own that the user denied ends the caller, as a declined approval does. */
        const withDenial = (own: NestedResult): NestedResult => {
          const reason = state.denied
          if (reason === undefined || own.fatal) return own
          return result(own.outcome === "failed" && !acted() ? "refused" : own.outcome, own.output, {
            reason,
            fatal: ENDED[reason]
          })
        }

        const save = (own: NestedResult): Effect.Effect<NestedResult> =>
          recorded && input.settled
            ? Effect.exit(Effect.suspend(() => input.settled!(own))).pipe(
                Effect.flatMap((saved) => {
                  if (Exit.isSuccess(saved)) return Effect.succeed(own)
                  ended ??= ENDED.unsaved
                  return Effect.as(hookFailed("settled", id, saved.cause), { ...own, unsaved: true, fatal: true })
                })
              )
            : Effect.succeed(own)

        // Forked uninterruptible, so it always gives its turn back: only its waits and the tool can be stopped.
        const run = Effect.gen(function* () {
          const ready = yield* Effect.exit(
            Effect.interruptible(
              Effect.andThen(
                Effect.promise(() => turn.ready),
                deps.authorize ?? Effect.succeed(true)
              )
            )
          )
          if (Exit.isFailure(ready)) return stopped()
          if (!ready.value)
            return refused("revoked", "This work is no longer allowed.", "This work is no longer allowed.")
          if (ended !== undefined) return refused("ended", ended, ended)
          const over = deps.over()
          if (over) return refused("ended", over, over)
          const callerOver = callerEnded()
          if (callerOver !== undefined) return refused("caller_ended", callerOver)
          // Arguments that don't fit can't act. The permission check answers them, so that a
          // tool turned off meanwhile stays indistinguishable from one that was never there.
          if (invalidArguments() === undefined) {
            const saved = yield* Effect.exit(Effect.suspend(() => input.record(args)))
            if (Exit.isFailure(saved)) yield* hookFailed("record", id, saved.cause)
            if (Exit.isFailure(saved) || !saved.value)
              return refused("unsaved", "The tool call could not be saved. Go on without it.")
            recorded = true
            if (mayAct(tool)) deps.irreversible(parent)
          }
          const exit = yield* Effect.exit(
            Effect.interruptible(
              Effect.suspend(() =>
                attempt({
                  tool,
                  id,
                  args,
                  parent,
                  dangling: false,
                  validate,
                  callerEnded: overAtQuestion,
                  unavailableText: missingTool(tool.id),
                  enter,
                  state
                })
              )
            )
          )
          return yield* save(withDenial(yield* conclude(exit)))
        }).pipe(Effect.ensuring(Effect.sync(() => turn.end())))

        // Taken before anything waits, so calls run in the order they were made.
        const turn = order(isIndependent(tool))
        return Effect.gen(function* () {
          // In the calling tool's own scope, so a call it stopped waiting for still ends with it.
          const fiber = yield* Effect.forkIn(run, scope, { startImmediately: true, uninterruptible: true })
          const abort = () => fiber.interruptUnsafe()
          signal?.addEventListener("abort", abort, { once: true })
          // It may have aborted since the check above, before anything listened.
          if (signal?.aborted) abort()
          const exit = yield* restore(Fiber.await(fiber)).pipe(
            Effect.onInterrupt(() => Fiber.interrupt(fiber)),
            Effect.ensuring(Effect.sync(() => signal?.removeEventListener("abort", abort)))
          )
          if (Exit.isSuccess(exit)) return exit.value
          // Only a fault in the code above ends it without a result.
          return acted() ? uncertain() : stopped()
        })
      })

    return {
      calls: { dangling, tools: catalog, call } satisfies NestedCalls,
      /** Stops what is still running and waits until each has settled; a later call is refused. */
      close: Effect.suspend(() => {
        ended ??= "This call has ended, so nothing more was done."
        return Scope.close(scope, Exit.void)
      })
    }
  }

  return { attempt, settle, mcpUncertain }
}
