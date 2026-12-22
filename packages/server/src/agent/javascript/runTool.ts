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
import {
  SCRIPT_LIMITS,
  type ScriptError,
  type ScriptOutcome,
  type ScriptOutput,
  type ScriptRecovery
} from "@dreamspan/shared/scriptJournal.ts"
import { Cause, Effect, Exit, Fiber } from "effect"
import type { Reader, Writer } from "../../db/Database.ts"
import { scriptJournal, scriptRecovery } from "../scriptJournal.ts"
import { toolData, toolDataParts } from "../toolData.ts"
import type { NestedCalls, NestedResult } from "../toolExecutor.ts"
import { nestedCaller, type RolloutTool, type ToolContext, type ToolOutput } from "../tools.ts"
import type { JavaScriptCatalog } from "./catalog.ts"
import { type JavaScriptConfig, type JavaScriptLimits, resolveLimits } from "./limits.ts"
import { type NoticedCall, scriptNotice } from "./notice.ts"
import { runJavaScriptDefinition } from "./offer.ts"
import { type HostImage, type ProjectedToolOutput, projectToolOutput, selectResultImages } from "./results.ts"
import { JavaScriptCallError, type JavaScriptInvocation, runJavaScript } from "./runtime.ts"

/** Image bytes (as base64) kept for one script's handles; later images are left out, marked `truncated`. */
const KEPT_IMAGE_CHARS = 64 * 2 ** 20
/** The images one result shows together. */
const SHOWN_IMAGE_BYTES = 20 * 2 ** 20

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
  /** Whole: its effects, presentation, loaded tools, subagent and `background`. */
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
  /** What the script logged, for its step; never for the model. */
  readonly logs: ReadonlyArray<string>
  readonly error?: ScriptError
  readonly counters: Readonly<Record<string, number>>
  /** Deferred tools its calls really loaded. */
  readonly loads: ReadonlyArray<string>
}

/** What one script gets beyond the run's catalog: its saved functions, its scratch. */
interface ScriptPreparation {
  /** In place of the run's, for functions that changed since. Its tools must be the run's. */
  readonly catalog?: JavaScriptCatalog
  /** Trusted guest source, run after the catalog's. It must freeze what it defines. */
  readonly bootstrap?: string
  /**
   * Once, after the result is recorded: `true` only for a script that completed and whose result
   * stands. So scratch is published here, or dropped.
   */
  readonly finished?: (succeeded: boolean) => Effect.Effect<void>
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
   * Whether scripts may go on now, beyond what the executor checks of each tool: access to
   * JavaScript, budgets, quotas. A text ends the script with it. Asked before the script starts
   * (`tool` null), before each call is issued, and again right before its tool runs.
   */
  readonly gate?: (tool: string | null) => Effect.Effect<string | undefined>
  /** Takes secrets out of a call's arguments, for the record alone. */
  readonly redact?: (tool: string, args: Readonly<Record<string, unknown>>) => unknown
  /** Whether the user and the model may still see an image, asked when the script chose to show it. */
  readonly imageAllowed?: (image: Omit<HostImage, "data"> & { readonly tool: string }) => Effect.Effect<boolean>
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

/** One issued call. */
interface Child {
  readonly callId: string
  readonly ordinal: number
  readonly tool: string
  readonly recovery: ScriptRecovery
  readonly args: Readonly<Record<string, unknown>>
  readonly at: number
  /** The journal says that its tool was about to run. */
  dispatched: boolean
  projected?: ProjectedToolOutput
  output?: ToolOutput
  status?: ScriptOutcome
}

const NOT_RECORDED = "The script couldn't be recorded, so it wasn't run. Try again."
const CALL_NOT_RECORDED = "A tool call couldn't be recorded, so the script was ended."
const RESULT_LOST = "The script ended, but its result couldn't be saved."
const STOPPED = "The script was stopped"

/** A recorded result, sent as the same bytes. Unquoted where quoting it again gives them, so it can be paged. */
const recordedOutput = (recorded: { readonly text: string; readonly isError: boolean }): ToolOutput => {
  const error = recorded.isError ? { isError: true as const } : {}
  const { text, frame } = toolDataParts(recorded.text)
  return toolData(text, frame) === recorded.text
    ? { text, ...(frame ? { frame } : {}), ...error }
    : { text: recorded.text, replayed: true, ...error }
}

/** A callback of the host's: what it fails with never changes what became of the script. */
const told = (what: string, effect: Effect.Effect<void> | undefined): Effect.Effect<void> =>
  effect === undefined
    ? Effect.void
    : Effect.asVoid(effect).pipe(
        Effect.catchCause((cause) => Effect.logWarning(`run_js: ${what} failed: ${Cause.pretty(cause)}`))
      )

const invoke = (host: JavaScriptHost, context: ToolContext, nested: NestedCalls, code: string) =>
  // Only the waits before the script and for it can be stopped. What it did is always recorded first.
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const { toolCallId: outer, userId, rolloutId } = context
      const { reader, writer, scope } = host
      const journal = scriptJournal({ reader, writer, userId, rolloutId, scope })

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
      if (began.state === "refused") return { text: began.message, isError: true } satisfies ToolOutput
      if (began.state === "replay") {
        const scripts =
          began.scriptId === null
            ? []
            : yield* journal.scripts({ scriptIds: [began.scriptId] }).pipe(Effect.catchCause(() => Effect.succeed([])))
        const loaded = [...new Set(scripts.flatMap((s) => s.calls.flatMap((c) => c.loads)))]
        return { ...recordedOutput(began.result), ...(loaded.length ? { loaded } : {}) } satisfies ToolOutput
      }

      const scriptId = began.scriptId
      const startedAt = performance.now()
      const limits = resolveLimits(host.config, host.limits)
      const children: Array<Child> = []
      const images = new Map<string, { readonly image: HostImage; readonly tool: string }>()
      let imageChars = 0
      /** Set once the script must end: no call is issued after it. */
      let ending: ScriptError | undefined

      const end = (error: ScriptError, callId?: string) =>
        Effect.suspend(() => {
          ending ??= error
          return Effect.fail(
            new JavaScriptCallError(error.code, error.message, { fatal: true, ...(callId ? { callId } : {}) })
          )
        })
      const gate = (tool: string | null) =>
        (host.gate?.(tool) ?? Effect.succeed(undefined)).pipe(
          Effect.catchCause(() => Effect.succeed("The app couldn't check whether this is still allowed."))
        )

      /** Records what became of a call and tells the host. Fails when it can't be recorded. */
      const settle = (child: Child, result: NestedResult) =>
        Effect.gen(function* () {
          const { output, outcome, reason } = result
          child.output = output
          child.projected ??= projectToolOutput({
            callId: child.callId,
            output,
            // The executor took the app's quoting off already.
            framed: false,
            ...(outcome === "refused" ? { errorCode: reason ?? "refused" } : {}),
            registerImage: (image) => {
              if (imageChars + image.data.length > KEPT_IMAGE_CHARS) return undefined
              imageChars += image.data.length
              const handle = `image_${images.size + 1}`
              images.set(handle, { image, tool: child.tool })
              return handle
            }
          })
          const { projected } = child
          const text = projected.ok ? projected.result.text : projected.error.message
          // Too much to keep is cut here too, rather than copied to the writer first.
          const large = projected.bytes > SCRIPT_LIMITS.outputBytes
          const kept: ScriptOutput = {
            text: large ? text.slice(0, SCRIPT_LIMITS.excerptChars).toWellFormed() : text,
            ...(projected.ok && !large && projected.result.data !== undefined ? { data: projected.result.data } : {})
          }
          const media = (output.imageInfo ?? []).flatMap((info) => (info.mediaId ? [info.mediaId] : []))
          const failed = projected.ok ? {} : { error: { code: projected.error.code, message: projected.error.message } }
          // Answered from a receipt before its tool could run, or cut off: storage says what is true.
          const status: ScriptOutcome =
            outcome === "stopped" || (outcome === "completed" && !child.dispatched) ? "cancelled" : outcome
          const answer = yield* journal.settle(scriptId, child.callId, {
            status,
            ...(status === "refused" || status === "cancelled" ? {} : { output: kept }),
            ...(status === "refused" || status === "failed" ? failed : {}),
            ...(large || (projected.ok && projected.result.truncated) ? { truncated: true } : {}),
            ...(media.length ? { media } : {}),
            ...(output.loaded?.length && !output.isError ? { loads: output.loaded } : {})
          })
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

      /** Gets a call its id, then has it take its turn. One at a time, so ids and turns follow the script. */
      const issue = (
        tool: string,
        args: Readonly<Record<string, unknown>>,
        signal: AbortSignal,
        invocation: JavaScriptInvocation
      ) =>
        Effect.gen(function* () {
          const refused = yield* gate(tool)
          if (signal.aborted) return yield* end({ code: "stopped", message: STOPPED })
          if (ending) return yield* end(ending)
          if (refused !== undefined) return yield* end({ code: "not_allowed", message: refused })
          const resolved = host.resolve(tool)
          const recovery = resolved ? scriptRecovery(resolved) : "external"
          const recorded = host.redact ? host.redact(tool, args) : args
          const { callId, ordinal } = yield* journal.issue(scriptId, { tool, recovery, args: recorded }).pipe(
            Effect.catchTag("ScriptRefused", (e) => end({ code: e.reason, message: e.message })),
            Effect.catchTag(["NotFound", "StorageError", "RpcClientError"], () =>
              end({ code: "unsaved", message: CALL_NOT_RECORDED })
            )
          )
          const child: Child = { callId, ordinal, tool, recovery, args, at: performance.now(), dispatched: false }
          children.push(child)
          host.onInvocation?.(callId, invocation)
          /** Why the gate closed while the call waited, in place of the executor's own words. */
          let closed: string | undefined
          const fiber = yield* Effect.forkDetach(
            nested.call({
              id: callId,
              tool,
              args,
              signal,
              // Its intent is recorded already.
              record: () => Effect.succeed(true),
              beforeDispatch: Effect.gen(function* () {
                closed = yield* gate(tool)
                if (closed !== undefined) return yield* Effect.fail(new Error("The gate closed."))
                yield* journal.dispatch(scriptId, callId)
                child.dispatched = true
              }),
              settled: (result) => settle(child, result)
            }),
            { startImmediately: true, uninterruptible: true }
          )
          return { child, fiber, closed: () => closed }
        })

      const conclude = ({ child, fiber, closed }: Effect.Success<ReturnType<typeof issue>>) =>
        Effect.gen(function* () {
          const result = yield* Fiber.join(fiber)
          // Refused before it was the executor's to settle, or its record failed: once more, from here.
          if (child.status === undefined) yield* Effect.exit(settle(child, result))
          const { callId, status, projected } = child
          const { text } = result.output
          if (status === undefined) return yield* end({ code: "unsaved", message: CALL_NOT_RECORDED }, callId)
          if (status === "unknown") return yield* end({ code: "uncertain", message: text }, callId)
          if (result.fatal)
            return yield* end(
              closed() === undefined
                ? { code: result.reason ?? result.outcome, message: text }
                : { code: "not_allowed", message: closed()! },
              callId
            )
          if (projected?.ok) return projected.result
          return yield* Effect.fail(
            new JavaScriptCallError(projected?.error.code ?? "tool_error", projected?.error.message ?? text, { callId })
          )
        })

      /** A fault of ours in a call: the script can't go on, and closing it settles what is open. */
      const guarded = <A>(effect: Effect.Effect<A, JavaScriptCallError>) =>
        Effect.catchDefect(effect, (defect) =>
          Effect.logWarning(`run_js: a call of script ${scriptId} failed in the app: ${String(defect)}`).pipe(
            Effect.andThen(
              end({ code: "internal", message: "The app failed at a tool call, so the script was ended." })
            )
          )
        )
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
      const jobs: Array<Promise<unknown>> = []
      let line: Promise<unknown> = Promise.resolve()

      const controller = new AbortController()
      const ready = yield* Effect.exit(
        restore(
          Effect.gen(function* () {
            const refused = yield* gate(null)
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
      if (Exit.isFailure(ready)) {
        if (!stopped) yield* Effect.logWarning(`run_js: prepare failed: ${Cause.pretty(ready.cause)}`)
        ran = { ...ran, error: "The app couldn't prepare the script, so it wasn't run." }
      } else if (ready.value.refused !== undefined) ran = { ...ran, error: ready.value.refused }
      else {
        const running = runJavaScript({
          config: host.config,
          code,
          signal: controller.signal,
          names: catalog.tools.map((tool) => tool.name),
          bootstrap: prepared.bootstrap ? `${catalog.bootstrap}\n${prepared.bootstrap}` : catalog.bootstrap,
          ...(host.limits ? { limits: host.limits } : {}),
          parent: host.parent,
          call: (name, args, { signal, invocation }) => {
            const issued = line.then(() => runPromise(guarded(issue(name, args, signal, invocation))))
            line = issued.catch(() => undefined)
            const job = issued.then((call) => runPromise(guarded(conclude(call))))
            jobs.push(job.catch(() => undefined))
            return job
          }
        })
        stopped = Exit.isFailure(yield* Effect.exit(restore(Effect.promise(() => running))))
        if (stopped) controller.abort()
        ran = yield* Effect.promise(() => running)
        // Its end aborted the calls it left. Each is recorded before anything is said of the script.
        yield* Effect.promise(() => Promise.all(jobs))
      }

      const loads = [...new Set(children.flatMap((c) => (c.status === "completed" ? (c.output?.loaded ?? []) : [])))]
      const counters = {
        calls: children.length,
        elapsedMs: Math.round(performance.now() - startedAt),
        resultBytes: children.reduce((sum, c) => sum + (c.projected?.bytes ?? 0), 0),
        logLines: ran.logs.length
      }
      const finished = (status: ScriptEndReport["status"], error?: ScriptError) =>
        Effect.andThen(
          told("finished", prepared.finished?.(status === "completed")),
          told(
            "onEnd",
            host.onEnd?.({
              scriptId,
              callId: outer,
              status,
              logs: ran.logs,
              ...(error ? { error } : {}),
              counters,
              loads
            })
          )
        )

      if (stopped) {
        // One that used no tool stays open: Resume may start it once more.
        if (children.length > 0)
          yield* journal
            .interrupt(scriptId, true)
            .pipe(Effect.catchCause(() => Effect.logWarning(`run_js: stopped script ${scriptId} is left to Resume`)))
        yield* finished("stopped")
        return yield* Effect.interrupt
      }

      const failure: ScriptError | undefined =
        ran.error === undefined
          ? undefined
          : {
              code: ending !== undefined && ran.error === ending.message.slice(0, 2000) ? ending.code : "script_failed",
              message: ran.error
            }
      const noticed = children.map((c): NoticedCall => ({
        callId: c.callId,
        tool: c.tool,
        recovery: c.recovery,
        status: c.status,
        args: c.args,
        data: c.output?.data,
        changed: (c.output?.effects?.length ?? 0) > 0
      }))

      /** The images the script chose, or why they aren't shown: that never costs it its result. */
      const chosen = yield* Effect.gen(function* () {
        if (failure || ran.images.length === 0) return { output: {}, notes: [] }
        const allowed = new Map<string, HostImage>()
        for (const handle of ran.images) {
          const kept = images.get(handle)
          if (!kept) continue
          const { data: _data, ...info } = kept.image
          const may = yield* (host.imageAllowed?.({ ...info, tool: kept.tool }) ?? Effect.succeed(true)).pipe(
            Effect.catchCause(() => Effect.succeed(false))
          )
          if (may) allowed.set(handle, kept.image)
        }
        const selected = selectResultImages({
          handles: ran.images,
          resolve: (handle) => allowed.get(handle),
          vision: context.vision === true,
          maxImages: limits.images,
          maxBytes: SHOWN_IMAGE_BYTES
        })
        return selected.ok
          ? { output: selected.output, notes: [] }
          : { output: {}, notes: [`No image is shown. ${selected.error.message}`] }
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
        const frame = scriptNotice(noticed, { succeeded: error === undefined, notes })
        return { text, frame, error, whole: toolData(text, frame) }
      }
      let result = compose(said, failure, chosen.notes)
      let shown: Pick<ToolOutput, "images" | "imageInfo"> = chosen.output
      // Quoting can make a returned value several times longer. Never a part that looks whole.
      if (Buffer.byteLength(result.whole) > SCRIPT_LIMITS.resultBytes) {
        const message = "The script's result is too large to show. Return less of it."
        result = compose(message, { code: "result_too_large", message }, [])
        shown = {}
      }

      const interrupt = Effect.map(journal.interrupt(scriptId), (recorded) => ({ recorded, own: false }))
      const { error } = result
      const media = (shown.imageInfo ?? []).flatMap((info) => (info.mediaId ? [info.mediaId] : []))
      const closed = yield* // It can't be called finished while one of its actions may or may not have happened.
      (
        children.some((c) => c.status === "unknown" || c.status === undefined)
          ? interrupt
          : journal
              .finish(scriptId, {
                status: error ? "failed" : "completed",
                result: { text: result.whole, isError: error !== undefined },
                ...(error ? { error } : {}),
                ...(media.length ? { media } : {}),
                counters
              })
              .pipe(
                Effect.map((recorded) => ({ recorded, own: !recorded.replayed })),
                Effect.catchCause(() => interrupt)
              )
      ).pipe(Effect.catchCause(() => Effect.succeed(undefined)))

      if (closed === undefined) {
        // Still open in storage, so Resume settles it. The model hears what is known now.
        const lost = compose(RESULT_LOST, { code: "unsaved", message: RESULT_LOST }, [])
        yield* finished("failed", lost.error)
        return { text: lost.text, ...(lost.frame ? { frame: lost.frame } : {}), isError: true } satisfies ToolOutput
      }
      if (!closed.own) {
        yield* finished("interrupted", ending ?? error)
        return recordedOutput(closed.recorded)
      }
      yield* finished(error ? "failed" : "completed", error)
      return {
        text: result.text,
        ...(result.frame ? { frame: result.frame } : {}),
        ...(error ? { isError: true } : {}),
        ...shown,
        ...(loads.length && !error ? { loaded: loads } : {})
      } satisfies ToolOutput
    })
  )

/**
 * `run_js` for one run. Its result comes unquoted, with the host's notice as its `frame`: the
 * executor quotes both once, into exactly the bytes the journal has.
 */
export const javaScriptTool = (host: JavaScriptHost): RolloutTool<{ readonly code: string }> => {
  const { name, label, description, parameters, effect } = runJavaScriptDefinition(host.catalog)
  return {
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
}
