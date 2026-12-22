// The `run_js` tool (spec/JAVASCRIPT.md §§4–7): runs one script in the runtime, carries each call it
// makes through the shared executor as a call of its own, and keeps all of it in the script journal.
//
//   const tool = javaScriptTool({ config, catalog, reader, writer, scope, resolve, ... })
//
// The run that offers it gives what only it knows (`JavaScriptHost`). Everything about one script is
// decided here: the order its calls are recorded and made in, when it must end, and what the model
// is told. A script that was recorded is never run again, and a call that was issued is never made
// again: what became of it is read from storage.
import type { TSchema } from "@earendil-works/pi-ai"
import { SCRIPT_DETAIL_LIMITS, type ScriptEndDetails } from "@dreamspan/shared/scriptDetails.ts"
import {
  SCRIPT_LIMITS,
  type ScriptError,
  type ScriptOutcome,
  type ScriptOutput,
  type ScriptRecovery,
  type ScriptResult
} from "@dreamspan/shared/scriptJournal.ts"
import { Cause, Effect, Exit, Fiber } from "effect"
import type { Reader, Writer } from "../../db/Database.ts"
import { scriptJournal, scriptRecovery } from "../scriptJournal.ts"
import { toolData } from "../toolData.ts"
import { CallerEnded, failureKind, type NestedCalls, type NestedResult } from "../toolExecutor.ts"
import { LOADERS } from "../toolLoading.ts"
import { functionErrorCode } from "../tools/functions.ts"
import { nestedCaller, type RolloutTool, type ToolContext, type ToolOutput } from "../tools.ts"
import type { JavaScriptCatalog } from "./catalog.ts"
import { journaledFunctions, scrubbedError, type ScriptFunctions } from "./journaledFunctions.ts"
import { type JavaScriptConfig, type JavaScriptLimits, resolveLimits } from "./limits.ts"
import { isRoll, type NoticedCall, rollNumbers, scriptNotice } from "./notice.ts"
import { runJavaScriptDefinition } from "./offer.ts"
import {
  imageSourceStands,
  keepScriptImages,
  recoverScriptResult,
  type ScriptImageAccess,
  SHOWN_IMAGE_BYTES,
  shownImages
} from "./recordedResult.ts"
import { type HostImage, type ProjectedToolOutput, projectToolOutput, selectResultImages } from "./results.ts"
import { LOGS_DROPPED } from "./protocol.ts"
import { JavaScriptCallError, type JavaScriptInvocation, type JavaScriptOptions, runJavaScript } from "./runtime.ts"
import { scratchNote, type ScratchReport, type ScratchReset, type ScratchStore } from "./scratch.ts"
import type { ScratchActor } from "./scratchActors.ts"

/** Image bytes (as base64) kept for one script's handles; later images are left out, marked `truncated`. */
const KEPT_IMAGE_CHARS = 64 * 2 ** 20

/** One of the script's calls, once recorded. For the host only: `output` holds what a script never gets. */
export interface ScriptCallReport {
  readonly scriptId: string
  /** The `run_js` call it was made inside. */
  readonly parentCallId: string
  readonly callId: string
  readonly ordinal: number
  readonly tool: string
  /** As the journal answered it, which may know better than the tool did. */
  readonly status: ScriptOutcome
  /** Whole: its effects, presentation, subagent and `background`. The host lets go of it here, so keep parts. */
  readonly output: ToolOutput
  /** What the script was given, as JSON. */
  readonly resultBytes: number
  /** From its issue, waits for its turn and for the user included. */
  readonly elapsedMs: number
}

/** A script that ended, once its result is recorded (or it was stopped). */
export interface ScriptEndReport {
  readonly scriptId: string
  readonly callId: string
  readonly status: "completed" | "failed" | "interrupted" | "stopped"
  /** What the script logged, as it is recorded for its step; never for the model. */
  readonly logs: ReadonlyArray<string>
  /** Some of it was left out. */
  readonly logsTruncated: boolean
  readonly error?: ScriptError
  readonly counters: Readonly<Record<string, number>>
  /** Deferred tools its loading calls really loaded, however it ended. */
  readonly loads: ReadonlyArray<string>
}

/** What one script gets beyond the run's catalog, such as its saved functions. */
interface ScriptPreparation {
  /** In place of the run's, for functions that changed since. Its tools must be the run's. */
  readonly catalog?: JavaScriptCatalog
  /** Trusted guest source, run after the catalog's. It must freeze what it defines. */
  readonly bootstrap?: string
  /** Gives the script `fn`, with an empty table too. Absent: there is none. */
  readonly functions?: ScriptFunctions
  /** Once, after the result is recorded: `true` only for a script that completed and whose result stands. */
  readonly finished?: (succeeded: boolean) => Effect.Effect<void>
}

/** A `gate`'s answer when access was taken away. */
export interface ScriptAccessRevoked {
  readonly revoked: true
  /** In place of the app's usual sentence. */
  readonly message?: string
}

/** What the run that offers `run_js` gives it. None of the callbacks may call a tool. */
export interface JavaScriptHost {
  /** `AppConfig.javaScript`. */
  readonly config: JavaScriptConfig
  readonly limits?: Partial<JavaScriptLimits>
  /** Frozen with the run. */
  readonly catalog: JavaScriptCatalog
  /** Storage as it is, without the workflow stage's own scoping: `scope` does that here. */
  readonly reader: Reader["Service"]
  readonly writer: Writer["Service"]
  /** The id of a workflow stage that shares its rollout with others; null for any other run. */
  readonly scope: string | null
  /** The tool a name runs here, after the kind's own variant is chosen. It says what a lost call proves. */
  readonly resolve: (name: string) => RolloutTool<never> | undefined
  /** The memory of the script whose call started this run and waits for it (admission.ts). */
  readonly parent?: JavaScriptInvocation | undefined
  /** Before a call is made: its script's memory, for a run that call starts and waits for (`parent`). */
  readonly onInvocation?: (callId: string, invocation: JavaScriptInvocation) => void
  /**
   * Whether scripts may go on now, beyond what the executor checks of each tool. Asked before the
   * script starts and before each use of a saved function (`tool` null), before each call is issued,
   * and again right before its tool runs. `starting`: the first of these, before anything of the
   * script runs, so what holds for a whole script is read then and not at each use.
   * A text ends the script with it and leaves scratch alone: a budget or quota is used up.
   * `ScriptAccessRevoked` ends it as `revoked` and clears `scratch`: JavaScript was turned off, or
   * whatever else the run may no longer do.
   */
  readonly gate?: (tool: string | null, starting: boolean) => Effect.Effect<string | ScriptAccessRevoked | undefined>
  /** Takes secrets out of a call's arguments, for the record alone. */
  readonly redact?: (tool: string, args: Readonly<Record<string, unknown>>) => unknown
  /**
   * Takes secrets out of a script's console output and scratch keys, for the record alone, and out of
   * the errors its code made, a saved function's and the one that ended the script, before they are
   * recorded, told to the model or given to `onEnd`. The code that catches a function's error has it
   * as it was. Without it all are kept as they are.
   */
  readonly scrub?: (text: string) => string
  /**
   * What this run's scripts keep between them, acquired for the same user, rollout and `scope`. Set
   * the catalog's `scratch` with it. Its changes are published here, once the result is recorded.
   */
  readonly scratch?: ScratchActor | undefined
  /**
   * Whether the user and the model may still see an image, asked when the script chose to show it and
   * each time its recorded result is given again. Fails where that can't be read: the image isn't
   * shown, and the notice says that it couldn't be loaded, not that it is gone.
   */
  readonly imageAllowed?: (image: ScriptImageAccess) => Effect.Effect<boolean, unknown>
  readonly prepare?: (script: {
    readonly scriptId: string
    readonly callId: string
    /** The same code was started before, and lost its process before it made any call. */
    readonly restarted: boolean
  }) => Effect.Effect<ScriptPreparation>
  /** Each call once it is recorded, before the script has its result: what to charge and show. */
  readonly onCall?: (call: ScriptCallReport) => Effect.Effect<void>
  readonly onEnd?: (end: ScriptEndReport) => Effect.Effect<void>
}

/**
 * One issued call, as it is kept until the script ends. There can be hundreds, so nothing here holds
 * its arguments, its result or an image (`Delivery` does, until the script has them).
 */
interface Child extends NoticedCall {
  readonly ordinal: number
  readonly recovery: ScriptRecovery
  readonly at: number
  /** The journal says that its tool was about to run. */
  dispatched: boolean
  status: ScriptOutcome | undefined
  changed: boolean
  roll: string | undefined
  resultBytes: number
  /** The deferred tools it loaded, if it is a loading call. */
  loads: ReadonlyArray<string>
}

/** One call on its way back to the script. */
interface Delivery {
  readonly child: Child
  /** Made once: it registers the images. */
  projected?: ProjectedToolOutput
  /** Why the gate closed right before the tool would have run. */
  closed?: ScriptError
}

const NOT_RECORDED = "The script couldn't be recorded, so it wasn't run. Try again."
const CALL_NOT_RECORDED = "A tool call couldn't be recorded, so the script was ended."
const RESULT_LOST = "The script ended, but its result couldn't be saved."
const NOT_PREPARED = "The app couldn't prepare the script, so it wasn't run."
/** The runtime's own word for a script its signal ended, too. */
const STOPPED = "The script was stopped"
const REVOKED = "Access was turned off meanwhile, so the script was ended."

/** A key that may stand in the host's own words: nothing else a script wrote does. */
const PLAIN_KEY = /^[\w.:-]{1,60}$/
/** Changes dropped, or maybe dropped, that the script's recorded result doesn't tell of, until a later result does. */
const unsaid = new WeakMap<ScratchActor, ScratchReport>()

/**
 * Console output as it is recorded. The runtime sends whole lines and then its marker, never the
 * start of a line, so `scrub` sees each secret whole. Taking them out can make lines longer: from
 * the first that no longer fits, they go whole too.
 */
const recordedLogs = (lines: ReadonlyArray<string>, scrub: (text: string) => string) => {
  const logsTruncated = lines.at(-1) === LOGS_DROPPED
  const logs: Array<string> = []
  let left = SCRIPT_DETAIL_LIMITS.logBytes - LOGS_DROPPED.length
  for (const line of logsTruncated ? lines.slice(0, -1) : lines) {
    const shown = scrub(line)
    left -= Buffer.byteLength(shown)
    if (left < 0) return { logs: [...logs, LOGS_DROPPED], logsTruncated: true }
    logs.push(shown)
  }
  return { logs: logsTruncated ? [...logs, LOGS_DROPPED] : logs, logsTruncated }
}

/** What Steps may show of a script. Undefined when there is nothing to record. */
const endDetails = (
  host: JavaScriptHost,
  logs: ReadonlyArray<string>,
  report: ScratchReport | undefined
): Effect.Effect<ScriptEndDetails> =>
  Effect.sync((): ScriptEndDetails => {
    const { scrub } = host
    if (!scrub) return { ...recordedLogs(logs, (line) => line), ...(report && { scratch: report }) }
    const keyOf = (key: string) => scrub(key).slice(0, SCRIPT_DETAIL_LIMITS.scratchKeyLength).toWellFormed() || "?"
    const keyed = <A extends { readonly key: string }>(items: ReadonlyArray<A>) =>
      items.map((item) => ({ ...item, key: keyOf(item.key) }))
    return {
      ...recordedLogs(logs, scrub),
      ...(report && {
        scratch: {
          ...report,
          read: keyed(report.read),
          missing: report.missing.map(keyOf),
          changes: keyed(report.changes)
        }
      })
    }
  }).pipe(
    // Never as they are: that secrets are out isn't known.
    Effect.catchCause((cause) =>
      Effect.as(Effect.logWarning(`run_js: scrub failed (${failureKind(cause)})`), {
        logs: [],
        logsTruncated: logs.length > 0,
        ...(report && { scratch: { ...report, read: [], missing: [], changes: [], truncated: true as const } })
      })
    )
  )

/**
 * Why a call that ended its script did so, in the app's words: what the tool returned may be a whole
 * success, and is never the reason. A refused call's text is the refusal, with the user's own note.
 */
const endedBy = (tool: string, { reason, outcome, unsaved, output }: NestedResult): ScriptError => {
  if (reason === "declined")
    return {
      code: "declined",
      message:
        outcome === "refused"
          ? `The user declined ${tool}, so the script was ended. ${output.text}`
          : `The user declined part of what ${tool} asked for, so the script was ended.`
    }
  if (reason === "revoked") return { code: "revoked", message: REVOKED }
  if (unsaved || reason === "unsaved") return { code: "unsaved", message: CALL_NOT_RECORDED }
  // The executor's own words for a call it didn't start.
  if (reason === "ended") return { code: "ended", message: output.text }
  return outcome === "unknown"
    ? { code: "result_lost", message: `The result of ${tool} was lost, so the script was ended.` }
    : { code: "stopped", message: STOPPED }
}

/** A callback of the host's: what it fails with never changes what became of the script. */
const told = (what: string, effect: Effect.Effect<void> | undefined): Effect.Effect<void> =>
  effect === undefined
    ? Effect.void
    : Effect.asVoid(effect).pipe(
        Effect.catchCause((cause) => Effect.logWarning(`run_js: ${what} failed (${failureKind(cause)})`))
      )

const invoke = (host: JavaScriptHost, context: ToolContext, nested: NestedCalls, code: string) =>
  // Only the waits before the script and for it can be stopped. What it did is always recorded first.
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const { toolCallId: outer, userId, rolloutId } = context
      const { reader, writer, scope } = host
      const given = host.scratch?.owner
      /** Given another run's or stage's scratch: the script isn't run, and that is never touched. */
      const foreign =
        given !== undefined && (given.userId !== userId || given.rolloutId !== rolloutId || given.scope !== scope)
      const scratch = foreign ? undefined : host.scratch
      const journal = scriptJournal({ reader, writer, userId, rolloutId, scope })

      /**
       * What a script's calls loaded, from the journal: the same record live, when its result is given
       * again and when it is closed after its process was lost.
       */
      const recordedLoads = (scriptId: string) =>
        journal.scripts({ scriptIds: [scriptId] }).pipe(
          Effect.map((scripts) =>
            scripts.flatMap((s) =>
              s.calls.flatMap(({ tool, status, loads }) =>
                status === "completed" && LOADERS.has(tool) && loads.length ? [{ tool, status, loads }] : []
              )
            )
          ),
          Effect.catchCause((cause) =>
            Effect.as(
              Effect.logWarning(`run_js: what script ${scriptId} loaded couldn't be read (${failureKind(cause)})`),
              undefined
            )
          )
        )
      const withLoads = (output: ToolOutput, loads: ToolOutput["scriptCallLoads"]): ToolOutput =>
        loads?.length ? { ...output, scriptCallLoads: loads } : output

      const imageAllowed = (image: ScriptImageAccess) => host.imageAllowed?.(image) ?? Effect.succeed(true)
      /** What the journal has, given again with the images the script chose. */
      const recordedOutput = (recorded: ScriptResult) =>
        recoverScriptResult({
          reader,
          media: context.media,
          userId,
          rolloutId,
          scope,
          outerCallId: outer,
          recorded,
          vision: context.vision === true,
          // A tool that isn't there any more shows nothing new to a model either.
          allowed: (image) => (host.resolve(image.tool) === undefined ? Effect.succeed(false) : imageAllowed(image)),
          resolve: host.resolve,
          context
        })

      /** Its process went with an earlier run of this very call, which nothing closed. */
      const closeLost = Effect.gen(function* () {
        const lost = (yield* journal.scripts()).find((s) => s.outerCallId === outer && s.scope === scope)
        if (!lost) return { state: "refused" as const, message: NOT_RECORDED }
        return { state: "replay" as const, scriptId: lost.id, result: yield* journal.interrupt(lost.id) }
      })
      const began = yield* journal.start(outer, code).pipe(
        Effect.catchTag("ScriptRefused", (refused) =>
          refused.reason === "busy" && nested.dangling
            ? closeLost
            : Effect.succeed({ state: "refused" as const, message: refused.message })
        ),
        Effect.catchCause(() => Effect.succeed({ state: "refused" as const, message: NOT_RECORDED }))
      )
      if (began.state === "refused") return { text: began.message, isError: true }
      if (began.state === "replay")
        return withLoads(
          yield* recordedOutput(began.result),
          began.scriptId === null ? undefined : yield* recordedLoads(began.scriptId)
        )

      const scriptId = began.scriptId
      const startedAt = performance.now()
      const limits = resolveLimits(host.config, host.limits)
      const children: Array<Child> = []
      /** All that a loading call can load. */
      const deferred = new Set((context.offer?.tools ?? []).flatMap((t) => (t.deferred === true ? [t.name] : [])))
      const images = new Map<string, { readonly image: HostImage; readonly tool: string; readonly callId: string }>()
      let imageChars = 0
      /** Set once the script must end: no call is issued after it. */
      let ending: ScriptError | undefined
      /** What the gate said when access was gone. */
      let revoked: ScriptError | undefined

      const end = (error: ScriptError, callId?: string) =>
        Effect.suspend(() => {
          ending ??= error
          return Effect.fail(
            new JavaScriptCallError(error.code, error.message, { fatal: true, ...(callId ? { callId } : {}) })
          )
        })
      const gate = (tool: string | null, starting = false) =>
        (host.gate?.(tool, starting) ?? Effect.succeed(undefined)).pipe(
          Effect.catchCause(() => Effect.succeed("The app couldn't check whether this is still allowed.")),
          Effect.map((answer): ScriptError | undefined => {
            if (answer === undefined) return undefined
            if (typeof answer === "string") return { code: "not_allowed", message: answer }
            // Kept, because clearing scratch may end the script before this error does.
            return (revoked ??= { code: "revoked", message: answer.message ?? REVOKED })
          })
        )
      /** Takes scratch with the access, for whatever refused a call or a gate that closed. */
      const denied = (reason: NestedResult["reason"]) =>
        reason !== undefined && scratch ? scratch.denied(reason) : Effect.void

      /** Records what became of a call and tells the host. Fails when it can't be recorded. */
      const settle = (delivery: Delivery, result: NestedResult) =>
        Effect.gen(function* () {
          const { child, closed } = delivery
          const { reason } = result
          // The executor only knows that its hook failed.
          const outcome = closed === undefined ? result.outcome : "refused"
          const output: ToolOutput = closed === undefined ? result.output : { text: closed.message, isError: true }
          const projected = (delivery.projected ??= projectToolOutput({
            callId: child.callId,
            output,
            // The executor took the app's quoting off already.
            framed: false,
            errorCode:
              outcome === "refused"
                ? (closed?.code ?? reason ?? "refused")
                : (functionErrorCode(output) ?? "tool_error"),
            registerImage: (image) => {
              if (imageChars + image.data.length > KEPT_IMAGE_CHARS) return undefined
              imageChars += image.data.length
              const handle = `image_${images.size + 1}`
              images.set(handle, { image, tool: child.tool, callId: child.callId })
              return handle
            }
          }))
          child.resultBytes = projected.bytes
          child.changed = (output.effects?.length ?? 0) > 0
          if (isRoll(child)) child.roll = rollNumbers(output.data)
          // Loading is a loading call's to do: what any other tool says it loaded is ignored.
          if (LOADERS.has(child.tool) && outcome === "completed")
            child.loads = (output.loaded ?? []).filter((name) => deferred.has(name))
          const text = projected.ok ? projected.result.text : projected.error.message
          // Too much to keep is cut here too, rather than copied to the writer first.
          const large = projected.bytes > SCRIPT_LIMITS.outputBytes
          const kept: ScriptOutput = {
            ...(output.presentation ? { presentation: output.presentation } : {}),
            text: large ? text.slice(0, SCRIPT_LIMITS.excerptChars).toWellFormed() : text,
            ...(projected.ok && !large && projected.result.data !== undefined ? { data: projected.result.data } : {})
          }
          const media = (output.imageInfo ?? []).flatMap((info) => (info.mediaId ? [info.mediaId] : []))
          const failed = projected.ok ? {} : { error: { code: projected.error.code, message: projected.error.message } }
          // Answered from a receipt before its tool could run, or cut off: storage says what is true.
          const status: ScriptOutcome =
            outcome === "stopped" || (outcome === "completed" && !child.dispatched) ? "cancelled" : outcome
          const record = journal.settle(scriptId, child.callId, {
            status,
            ...(status === "refused" || status === "cancelled" ? {} : { output: kept }),
            ...(status === "refused" || status === "failed" ? failed : {}),
            ...(large || (projected.ok && projected.result.truncated) ? { truncated: true } : {}),
            ...(media.length ? { media } : {}),
            ...(child.loads.length ? { loads: child.loads } : {})
          })
          // Tried again here: once this hook fails, the executor lets the script make no other call.
          const answer = yield* record.pipe(Effect.catchCause(() => record))
          child.status = answer.status
          yield* told(
            "onCall",
            host.onCall?.({
              scriptId,
              parentCallId: outer,
              callId: child.callId,
              ordinal: child.ordinal,
              tool: child.tool,
              status: answer.status,
              output,
              resultBytes: projected.bytes,
              elapsedMs: performance.now() - child.at
            })
          )
        })

      /** Before a call is issued, or a saved function used (`tool` null). Fails once the script must end. */
      const mayGoOn = (tool: string | null, signal: AbortSignal) =>
        Effect.gen(function* () {
          const refused = yield* gate(tool)
          if (refused?.code === "revoked") yield* denied("revoked")
          if (signal.aborted) return yield* end({ code: "stopped", message: STOPPED })
          if (ending) return yield* end(ending)
          if (refused !== undefined) return yield* end(refused)
        })

      /** Gets a call its id, then has it take its turn. One at a time, so ids and turns follow the script. */
      const issue = (
        tool: string,
        args: Readonly<Record<string, unknown>>,
        { signal, invocation, frame, ended }: Parameters<JavaScriptOptions["call"]>[2]
      ) =>
        Effect.gen(function* () {
          yield* mayGoOn(tool, signal)
          // Its code ended while this waited in line. Nothing was asked of anyone, so nothing is recorded.
          const over = ended()
          if (over !== undefined) return yield* Effect.fail(new JavaScriptCallError("caller_ended", over))
          const resolved = host.resolve(tool)
          const recovery = resolved ? scriptRecovery(resolved) : "external"
          const recorded = host.redact ? host.redact(tool, args) : args
          const { callId, ordinal } = yield* journal
            .issue(scriptId, { tool, recovery, args: recorded, ...(frame === undefined ? {} : { frame }) })
            .pipe(
              Effect.catchTag("ScriptRefused", (e) => end({ code: e.reason, message: e.message })),
              Effect.catchTag(["NotFound", "StorageError", "RpcClientError"], () =>
                end({ code: "unsaved", message: CALL_NOT_RECORDED })
              )
            )
          const child: Child = {
            callId,
            ordinal,
            tool,
            recovery,
            hidden: args["hidden"] === true,
            at: performance.now(),
            dispatched: false,
            status: undefined,
            changed: false,
            roll: undefined,
            resultBytes: 0,
            loads: []
          }
          children.push(child)
          const delivery: Delivery = { child }
          host.onInvocation?.(callId, invocation)
          const fiber = yield* Effect.forkDetach(
            nested.call({
              id: callId,
              tool,
              args,
              signal,
              callerEnded: ended,
              // Its intent is recorded already.
              record: () => Effect.succeed(true),
              beforeDispatch: Effect.gen(function* () {
                const closed = yield* gate(tool)
                if (closed !== undefined) {
                  delivery.closed = closed
                  return yield* Effect.fail(new Error("The gate closed."))
                }
                // The last look: from the next step on, the record says it was about to run.
                const late = ended()
                if (late !== undefined) return yield* Effect.fail(new CallerEnded({ message: late }))
                yield* journal.dispatch(scriptId, callId)
                child.dispatched = true
              }),
              settled: (result) => settle(delivery, result)
            }),
            { startImmediately: true, uninterruptible: true }
          )
          return { delivery, fiber }
        })

      const conclude = ({ delivery, fiber }: Effect.Success<ReturnType<typeof issue>>) =>
        Effect.gen(function* () {
          const result = yield* Fiber.join(fiber)
          // Refused before it was the executor's to settle, or its record failed: once more, from here.
          if (delivery.child.status === undefined) yield* Effect.exit(settle(delivery, result))
          const { child, projected, closed } = delivery
          // While its script still counts as running, so that what it had read goes with it.
          yield* denied(closed?.code === "revoked" ? "revoked" : result.reason)
          const { callId, status, tool } = child
          if (status === undefined || projected === undefined)
            return yield* end({ code: "unsaved", message: CALL_NOT_RECORDED }, callId)
          if (status === "unknown")
            return yield* end(
              { code: "uncertain", message: `${tool} may or may not have happened, so the script was ended.` },
              callId
            )
          if (closed !== undefined) return yield* end(closed, callId)
          if (result.fatal) return yield* end(endedBy(tool, result), callId)
          if (projected.ok) return projected.result
          return yield* Effect.fail(new JavaScriptCallError(projected.error.code, projected.error.message, { callId }))
        })

      /** A fault of ours in a call: the script can't go on, and closing it settles what is open. */
      const guarded = <A>(effect: Effect.Effect<A, JavaScriptCallError>) =>
        Effect.catchDefect(effect, (defect) =>
          Effect.logWarning(
            `run_js: a call of script ${scriptId} failed in the app (${failureKind(Cause.die(defect))})`
          ).pipe(
            Effect.andThen(
              end({ code: "internal", message: "The app failed at a tool call, so the script was ended." })
            )
          )
        )
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
      // Neither keeps what a call gave.
      const jobs: Array<Promise<void>> = []
      let line: Promise<void> = Promise.resolve()
      const over = () => undefined
      const inOrder = <A>(step: () => Promise<A>): Promise<A> => {
        const done = line.then(step)
        line = done.then(over, over)
        return done
      }
      const tracked = <A>(job: Promise<A>): Promise<A> => {
        jobs.push(job.then(over, over))
        return job
      }

      const controller = new AbortController()
      const ready = yield* Effect.exit(
        restore(
          Effect.gen(function* () {
            const refused = yield* gate(null, true)
            if (refused !== undefined) return { refused }
            return {
              prepared: yield* host.prepare?.({ scriptId, callId: outer, restarted: began.state === "restarted" }) ??
                Effect.succeed<ScriptPreparation>({})
            }
          })
        )
      )
      const prepared = Exit.isSuccess(ready) ? (ready.value.prepared ?? {}) : {}
      const catalog = prepared.catalog ?? host.catalog
      let stopped = Exit.hasInterrupts(ready)
      let ran: Awaited<ReturnType<typeof runJavaScript>> = { logs: [], images: [] }
      const notRun = (code: string, message: string) => {
        ending = { code, message }
        ran = { ...ran, error: message.slice(0, 2000) }
      }
      if (Exit.isFailure(ready)) {
        if (!stopped) yield* Effect.logWarning(`run_js: prepare failed (${failureKind(ready.cause)})`)
        notRun("internal", NOT_PREPARED)
      } else if (ready.value.refused !== undefined) {
        const { code: why, message } = ready.value.refused
        if (why === "revoked") yield* denied("revoked")
        notRun(why, message)
      } else if (foreign) {
        yield* Effect.logWarning(`run_js: script ${scriptId} was given another run's scratch`)
        notRun("internal", NOT_PREPARED)
      } else {
        let done = false
        const run = (kept?: { readonly store: ScratchStore; readonly signal: AbortSignal }) =>
          Effect.uninterruptibleMask((interruptible) =>
            Effect.gen(function* () {
              const running = runJavaScript({
                config: host.config,
                code,
                signal: kept ? AbortSignal.any([controller.signal, kept.signal]) : controller.signal,
                names: catalog.tools.map((tool) => tool.name),
                bootstrap: prepared.bootstrap ? `${catalog.bootstrap}\n${prepared.bootstrap}` : catalog.bootstrap,
                ...(host.limits ? { limits: host.limits } : {}),
                parent: host.parent,
                ...(kept ? { scratch: kept.store } : {}),
                functions:
                  prepared.functions &&
                  journaledFunctions({
                    functions: prepared.functions,
                    journal,
                    scriptId,
                    scrub: host.scrub,
                    mayGoOn: (signal) => mayGoOn(null, signal),
                    end,
                    run: (step, signal) => tracked(runPromise(step, signal && { signal })),
                    inOrder
                  }),
                call: (name, args, context) => {
                  const issued = inOrder(() => runPromise(guarded(issue(name, args, context))))
                  return tracked(issued.then((call) => runPromise(guarded(conclude(call)))))
                }
              })
              stopped = Exit.isFailure(yield* Effect.exit(interruptible(Effect.promise(() => running))))
              if (stopped) controller.abort()
              ran = yield* Effect.promise(() => running)
              // Its end aborted the calls it left. Each is recorded before anything is said of the script.
              yield* Effect.promise(() => Promise.all(jobs))
              if (!stopped && kept?.signal.aborted && ran.error === STOPPED) {
                // Less access ends the script. Any other reset is the end of the run, as Stop is.
                if ((kept.signal.reason as ScratchReset).reason === "permissions")
                  notRun("revoked", revoked?.message ?? REVOKED)
                else stopped = true
              }
              done = true
            })
          )
        const exit = yield* Effect.exit(restore(scratch ? scratch.script(run) : run()))
        // Before it ran, while what the actor may use was read. Afterwards all is known already.
        if (!done && Exit.isFailure(exit)) {
          stopped = Exit.hasInterrupts(exit)
          if (!stopped) yield* Effect.logWarning(`run_js: scratch failed (${failureKind(exit.cause)})`)
          notRun("internal", NOT_PREPARED)
        }
      }

      const own = children.flatMap(({ tool, status, loads }) =>
        status === "completed" && loads.length ? [{ tool, status, loads }] : []
      )
      const scriptCallLoads = own.length ? ((yield* recordedLoads(scriptId)) ?? own) : own
      const loads = [...new Set(scriptCallLoads.flatMap((call) => call.loads))]
      const counters = {
        calls: children.length,
        elapsedMs: Math.round(performance.now() - startedAt),
        resultBytes: children.reduce((sum, c) => sum + c.resultBytes, 0),
        logLines: ran.logs.length
      }
      /** What it did with scratch, by the store's own report: only that one can be published. */
      let report = ran.scratch
      const finished = (status: ScriptEndReport["status"], details: ScriptEndDetails, error?: ScriptError) =>
        Effect.andThen(
          told("finished", prepared.finished?.(status === "completed")),
          told(
            "onEnd",
            host.onEnd?.({
              scriptId,
              callId: outer,
              status,
              logs: details.logs ?? [],
              logsTruncated: details.logsTruncated === true,
              ...(error ? { error } : {}),
              counters,
              loads
            })
          )
        )

      if (stopped) {
        if (scratch && report) report = yield* scratch.discard(report)
        const details = yield* endDetails(host, ran.logs, report)
        // One that used no tool stays open: Resume may start it once more.
        if (children.length > 0)
          yield* journal
            .interrupt(scriptId, true, details)
            .pipe(Effect.catchCause(() => Effect.logWarning(`run_js: stopped script ${scriptId} is left to Resume`)))
        else
          yield* journal
            .details(scriptId, details)
            .pipe(
              Effect.catchCause(() => Effect.logWarning(`run_js: details of stopped script ${scriptId} weren't saved`))
            )
        yield* finished("stopped", details)
        return yield* Effect.interrupt
      }

      const failure: ScriptError | undefined =
        ran.error === undefined
          ? undefined
          : ending !== undefined && ran.error === ending.message.slice(0, 2000)
            ? { code: ending.code, message: ran.error }
            : // Its code's own words, a saved function's among them: the result and the reports have them too.
              yield* scrubbedError(
                host.scrub,
                { code: "script_failed", message: ran.error },
                { code: "script_failed", message: "The script failed. Its error couldn't be kept." }
              )

      /** The images the script chose, or why they aren't shown: that never costs it its result. */
      const chosen = yield* Effect.gen(function* () {
        if (failure || ran.images.length === 0) return { output: {}, notes: [], kept: [] }
        const allowed = new Map<string, HostImage>()
        /** Whose check failed: not shown, and not known to be gone. */
        const unchecked = new Set<string>()
        for (const handle of ran.images) {
          const kept = images.get(handle)
          if (!kept) continue
          const { data: _data, source, ...info } = kept.image
          const may = yield* Effect.gen(function* () {
            if (!(yield* imageAllowed({ ...info, tool: kept.tool }))) return false
            // The script may have waited since it read the file, and its access may be gone.
            return yield* imageSourceStands(host.resolve(kept.tool), context, source)
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.as(
                Effect.logWarning(
                  `run_js: whether a chosen image may be shown couldn't be read (${failureKind(cause)})`
                ),
                undefined
              )
            )
          )
          if (may === undefined) unchecked.add(handle)
          else if (may) allowed.set(handle, kept.image)
        }
        const selected = selectResultImages({
          handles: ran.images,
          resolve: (handle) => allowed.get(handle),
          vision: context.vision === true,
          maxImages: shownImages(limits.images),
          maxBytes: SHOWN_IMAGE_BYTES
        })
        if (selected.ok)
          return { output: selected.output, notes: [], kept: ran.images.flatMap((handle) => images.get(handle) ?? []) }
        // One that is known to be gone comes first: showing the same images again can't work then.
        const unread =
          selected.error.code === "image_unavailable" &&
          ran.images.every((handle) => allowed.has(handle) || unchecked.has(handle))
        const why = unread ? "An image couldn't be loaded." : selected.error.message
        return { output: {}, notes: [`No image is shown. ${why}`], kept: [] }
      })
      const { value } = ran
      const said =
        failure?.message ??
        (value === undefined
          ? "The script finished and returned nothing."
          : typeof value === "string" && value !== ""
            ? value
            : JSON.stringify(value))
      const compose = (text: string, error: ScriptError | undefined, notes: ReadonlyArray<string>) => {
        const frame = scriptNotice(children, { succeeded: error === undefined, notes })
        return { text, frame, error, whole: toolData(text, frame) }
      }
      /** Of scratch. Only what is certain by now: its changes are published after this is recorded. */
      const scratchNotes = (of: ScratchReport | undefined): ReadonlyArray<string> => {
        const nameable = (key: string) => {
          try {
            return PLAIN_KEY.test(key) && (host.scrub?.(key) ?? key) === key
          } catch {
            return false
          }
        }
        const note = of && scratchNote(of, { earlier: scratch && unsaid.get(scratch), nameable })
        return note === undefined ? [] : [note]
      }
      let result = compose(said, failure, [...chosen.notes, ...scratchNotes(report)])
      let shown: Pick<ToolOutput, "images" | "imageInfo"> = chosen.output
      // Quoting can make a returned value several times longer. Never a part that looks whole.
      if (Buffer.byteLength(result.whole) > SCRIPT_LIMITS.resultBytes) {
        const message = "The script's result is too large to show. Return less of it."
        if (scratch && report) report = yield* scratch.discard(report)
        result = compose(message, { code: "result_too_large", message }, scratchNotes(report))
        shown = {}
      }
      const details = yield* endDetails(host, ran.logs, report)

      const interrupt = Effect.map(journal.interrupt(scriptId, false, details), (recorded) => ({
        recorded,
        own: false
      }))
      const { error } = result
      // It can't be called finished while one of its actions may or may not have happened.
      const uncertain = children.some((c) => c.status === "unknown" || c.status === undefined)
      const kept = shown.images && !uncertain ? yield* keepScriptImages(context.media, rolloutId, chosen.kept) : []
      const media = kept.flatMap(({ mediaId }) => (mediaId === null ? [] : [mediaId]))
      const closed = yield* (
        uncertain
          ? interrupt
          : journal
              .finish(scriptId, {
                status: error ? "failed" : "completed",
                result: { text: result.whole, isError: error !== undefined },
                ...(error ? { error } : {}),
                ...(media.length ? { media } : {}),
                ...(kept.length ? { images: kept } : {}),
                counters,
                details
              })
              .pipe(
                Effect.map((recorded) => ({ recorded, own: !recorded.replayed })),
                Effect.catchCause(() => interrupt)
              )
      ).pipe(Effect.catchCause(() => Effect.succeed(undefined)))

      if (scratch && report) {
        // The model gets what is recorded, so a reset is told only if that is this very text.
        const told = closed?.recorded.text === result.whole
        if (told) scratch.acknowledge(report)
        const settled = yield* closed?.own && !error ? scratch.publish(report) : scratch.discard(report)
        // One recorded as waiting. If the script didn't complete, storage dropped it already. Where even
        // closing it had no answer, its result may still be stored, with these changes left waiting.
        if (report.outcome === "pending" && details.scratch) {
          const { outcome, discarded } = settled
          const record = journal.scratchSettled(scriptId, {
            ...details.scratch,
            outcome,
            ...(discarded === undefined ? {} : { discarded })
          })
          yield* record.pipe(
            // Asked too early is no fault: the script is still open, and whatever closes it drops them.
            Effect.catchTag("ScriptRefused", () => Effect.void),
            Effect.catchCause(() => record),
            Effect.catchCause((cause) =>
              Effect.logWarning(`run_js: scratch of script ${scriptId} wasn't settled (${failureKind(cause)})`)
            )
          )
        }
        if (told) unsaid.delete(scratch)
        // Dropped after the result was made, or beside a result that isn't this script's own.
        if (settled.outcome === "discarded" && (!told || report.outcome === "pending"))
          if (settled.changes.length > 0 || !unsaid.has(scratch)) unsaid.set(scratch, settled)
      }

      if (closed === undefined) {
        // Nothing says what storage has: a script still open there, which Resume settles, or one that
        // ended with its result, which stands for a later reader. The model hears what is known now.
        const lost = compose(RESULT_LOST, { code: "unsaved", message: RESULT_LOST }, [])
        yield* finished("failed", details, lost.error)
        return withLoads({ text: lost.text, frame: lost.frame, isError: true }, scriptCallLoads)
      }
      if (!closed.own) {
        yield* finished("interrupted", details, ending ?? error)
        return withLoads(yield* recordedOutput(closed.recorded), scriptCallLoads)
      }
      yield* finished(error ? "failed" : "completed", details, error)
      return withLoads(
        { text: result.text, frame: result.frame, ...(error ? { isError: true as const } : {}), ...shown },
        scriptCallLoads
      )
    })
  )

const genuine = new WeakSet<RolloutTool<never>["execute"]>()
/**
 * Whether a tool is this one, made here, and not another tool of its name. It does nothing by
 * itself: whoever lets it run still decides on each call its script makes.
 */
export const isJavaScriptTool = (tool: RolloutTool<never>) => genuine.has(tool.execute)

/**
 * `run_js` for one run. Its result comes unquoted, with the host's notice as its `frame`: the
 * executor quotes both once, into exactly the bytes the journal has.
 */
export const javaScriptTool = (host: JavaScriptHost): RolloutTool<{ readonly code: string }> => {
  const { name, label, description, parameters, effect } = runJavaScriptDefinition(host.catalog)
  const tool: RolloutTool<{ readonly code: string }> = {
    source: import.meta.url,
    id: name,
    label,
    description,
    parameters: parameters as TSchema,
    effect,
    [nestedCaller]: true,
    execute: (context, { code }): Effect.Effect<ToolOutput> =>
      context.nested
        ? invoke(host, context, context.nested, code)
        : Effect.succeed({ text: "JavaScript can't be run from here.", isError: true })
  }
  genuine.add(tool.execute)
  return tool
}
