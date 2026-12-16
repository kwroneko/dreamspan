// One composer attempt. Only fixed stage names, clocks, counters and explicitly
// selected result fields belong here. Never retain a payload, error or chat id.
import type { ChatSession, ChatView } from "./session.ts"
import type { SendResult } from "@dreamspan/shared/chatApi.ts"
import { rpcConnection } from "../../rpcConnection.ts"
import { rpcActivity } from "../../rpcProtocol.ts"
import { requestTimings } from "../../rpcTimings.ts"

export type HookLabel = "text editors" | "model settings" | `other hook ${number}`
export type SubmitAction = "Send" | "Generate" | "Guidance" | "Reply" | "New swipe"
type Stage =
  | "Draft queue"
  | "Draft ready"
  | "OpenComposer"
  | "SaveComposer"
  | "Prepare attachments"
  | "Finish attachments"
  | "Send route"
  | "Save editors"
  | "Cancelled before dispatch"
  | "SendMessage"
  | "Generate"
  | "Regenerate"
  | "Settle draft"
  | "Draft refused"
  | "Branch changed"
  | "Failed"
  | "Posted"
  | "Queued"
  | "Exception"

export const SLOW_SUBMIT_MS = 5000

const clientInfo = () => {
  // Report only a recognized browser family and major version, never the full user agent.
  const browser = navigator.userAgent.match(/(?:Firefox|FxiOS|Edg|CriOS|Chrome|Version)\/\d{1,4}/)?.[0] ?? "unknown"
  return `build ${import.meta.env.VITE_BUILD_ID} · ${browser}`
}

const connectionStatus = () => {
  const visibility = globalThis.document?.visibilityState ?? "unknown"
  const network = navigator.onLine === false ? "offline" : "online"
  return `${rpcConnection.status()} ${visibility} ${network}`
}

export class SubmitTrace {
  readonly started = new Date().toISOString()
  private readonly start = performance.now()
  private readonly initial = { ...rpcActivity }
  private readonly lines: string[] = []
  private lastTick = this.start
  private lag = 0
  private readonly timer: ReturnType<typeof setInterval>
  private completed: string | null = null

  private pending: Set<string> | null = null
  private cancelWait: { label: "Cancel send" | "Cancel reply"; cancel: () => void } | null = null
  private readonly listeners = new Set<() => void>()
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  readonly cancellation = () => this.cancelWait

  // Only the wait can be cancelled. Saves continue, and no late completion
  // can send a message once the caller has received false.
  async waitForEditors(
    saves: ReadonlyArray<{ label: HookLabel; task: Promise<unknown> }>,
    label: "Cancel send" | "Cancel reply"
  ) {
    const pending = new Set(saves.map((save) => save.label))
    this.pending = pending
    const cancelled = new Promise<false>((resolve) => {
      this.cancelWait = { label, cancel: () => resolve(false) }
    })
    for (const listener of this.listeners) listener()
    const done = Promise.allSettled(
      saves.map(({ label, task }) =>
        task.finally(() => {
          pending.delete(label)
          if (this.pending === pending) this.lines.push(`+${this.elapsed}ms settled: ${label}`)
        })
      )
    )
    const ready = await Promise.race([done.then(() => true), cancelled])
    this.cancelWait = null
    if (!ready) {
      this.lines.push(`  pending: ${[...pending].join(", ")}`)
      this.mark("Cancelled before dispatch")
    }
    this.pending = null
    for (const listener of this.listeners) listener()
    return ready
  }

  constructor(action: SubmitAction) {
    this.lines.push(`Action ${action} (${this.status()})`)
    this.timer = setInterval(() => this.tick(), 1000)
  }

  private tick() {
    const now = performance.now()
    this.lag = Math.max(this.lag, now - this.lastTick - 1000)
    this.lastTick = now
  }

  get elapsed() {
    return Math.round(performance.now() - this.start)
  }

  get done() {
    return this.completed !== null
  }

  private status() {
    return `${connectionStatus()} frames=${rpcActivity.frames - this.initial.frames} requests=${rpcActivity.requests - this.initial.requests}`
  }

  mark(stage: Stage) {
    this.lines.push(`+${this.elapsed}ms ${stage} (${this.status()})`)
  }

  result(result: SendResult | null) {
    this.mark(result?._tag ?? "Failed")
    const ms = result?.timingMs
    if (ms)
      this.lines.push(`  server ms: prepare=${ms.prepare} write=${ms.write} start=${ms.start} publish=${ms.publish}`)
  }

  finish() {
    clearInterval(this.timer)
    this.tick()
    this.completed = this.format("finished")
  }

  private format(state: "pending" | "finished") {
    return [
      `Dreamspan composer v1 · ${this.started} · ${clientInfo()}`,
      ...this.lines,
      ...(this.pending ? [`  pending: ${[...this.pending].join(", ")}`] : []),
      `+${this.elapsed}ms ${state} (${this.status()})`,
      `WebSocket reconnects=${rpcActivity.opens - this.initial.opens} · max timer delay=${Math.round(this.lag)}ms`
    ].join("\n")
  }

  report() {
    return this.completed ?? this.format("pending")
  }
}

// Keep a short, per-session history even when an action never reaches submit,
// or completes before the reply appears. Only fixed labels enter this buffer.
export type Blocker =
  "preferences" | "loading" | "draft" | "choices" | "saving choice" | "attachments" | "turn" | "edit"
type Activity =
  | "Hello"
  | "Slot"
  | "Version"
  | "Queue"
  | "Reload"
  | "Steps"
  | "Stream"
  | "Waiting for cache"
  | "Cache released"
  | "Swipe"
  | "Regenerate"
  | "Swipe returned"
  | "Swipe failed"
  | "Blocked Enter"
  | "Edit versions"
  | "Edit draft"
  | "Edit write"
  | "Edit saved"
  | "Edit conflict"
  | "Edit failed"
  | "Duplicate edit blocked"

type Wait = "Composer setup" | "Message edit" | "Swipe" | "Continue"
type Notice = { kind: Wait; started: number; finished: boolean }

class ChatDebug {
  private readonly listeners = new Set<() => void>()
  private readonly waiting = new Set<Notice>()
  private notice: Notice | null = null
  private lastSample: string | null = null
  readonly snapshot = () => this.notice
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private show(notice: Notice | null) {
    this.notice = notice
    for (const listener of this.listeners) listener()
  }

  readonly dismiss = () => {
    this.waiting.clear()
    this.show(null)
  }

  // Capture evidence while the wait is happening. Activity may roll out of
  // the recent list or the request may finish before the user copies it.
  sample(kind: Wait | SubmitAction) {
    this.lastSample = [
      `Slow ${kind} · ${new Date().toISOString()} · ${this.composer}`,
      `Last activity: ${this.changes.at(-1)?.label ?? "none"}`,
      requestTimings()
    ].join("\n")
  }

  // These operations can stall independently of workspace.run. Don't mark
  // the composer busy or prevent unrelated actions while observing them.
  watch(kind: Wait) {
    const started = performance.now()
    const notice: Notice = { kind, started, finished: false }
    let fired = false
    const reveal = () => {
      fired = true
      this.sample(kind)
      this.waiting.add(notice)
      this.show(notice)
    }
    const timer = setTimeout(reveal, SLOW_SUBMIT_MS)
    return () => {
      clearTimeout(timer)
      if (!fired && performance.now() - started >= SLOW_SUBMIT_MS) reveal()
      if (!this.waiting.delete(notice)) return
      this.record(`${kind} finished after ${Math.round(performance.now() - started)}ms`)
      if (this.notice === notice) this.show([...this.waiting].at(-1) ?? { ...notice, finished: true })
    }
  }

  async observe<A>(kind: Wait, work: () => Promise<A>) {
    const finish = this.watch(kind)
    try {
      return await work()
    } finally {
      finish()
    }
  }

  private readonly attempts: SubmitTrace[] = []
  private readonly changes: { label: string; first: number; last: number }[] = []
  private composer = "Not mounted"

  submit(trace: SubmitTrace) {
    this.attempts.unshift(trace)
    if (this.attempts.length > 3) this.attempts.pop()
  }

  readiness(busy: boolean, blockers: Blocker[]) {
    const next = busy ? "Submitting" : blockers.length ? `Waiting for ${blockers.join(", ")}` : "Ready"
    if (next === this.composer) return
    this.composer = next
    this.record(next)
  }

  event(label: Activity) {
    this.record(label)
  }

  private record(label: string) {
    const now = performance.now()
    const previous = this.changes.at(-1)
    if (previous?.label === label && now - previous.last < 1000) {
      previous.last = now
      return
    }
    this.changes.push({ label, first: now, last: now })
    if (this.changes.length > 24) this.changes.shift()
  }

  report(view: ChatView, slow: SubmitTrace | null) {
    const now = performance.now()
    const ago = (at: number) => `-${Math.round(now - at)}ms`
    const leaf = view.newer === null ? view.entries.at(-1) : undefined
    const attempts = [...this.attempts]
    if (slow && !attempts.includes(slow)) attempts.push(slow)
    return [
      `Dreamspan chat v2 · ${new Date().toISOString()} · ${clientInfo()}`,
      `Composer: ${this.composer} · slow notice=${slow !== null || this.notice !== null}`,
      `Chat: loading=${view.loading} error=${view.error !== null} queued=${view.queue.length} tip=${leaf?.version.status ?? "unavailable"}`,
      `Tab: ${connectionStatus()} opens=${rpcActivity.opens} frames=${rpcActivity.frames} requests=${rpcActivity.requests}`,
      requestTimings(),
      ...(this.lastSample ? [this.lastSample] : []),
      "Recent activity (relative to capture)",
      ...this.changes.map(
        ({ label, first, last }) => `${ago(first)}${first === last ? "" : ` to ${ago(last)}`} ${label}`
      ),
      ...(attempts.length === 0 ? ["No composer submission recorded."] : attempts.map((trace) => trace.report()))
    ].join("\n")
  }
}

const sessions = new WeakMap<ChatSession, ChatDebug>()
export function chatDebug(session: ChatSession) {
  let debug = sessions.get(session)
  if (!debug) sessions.set(session, (debug = new ChatDebug()))
  return debug
}
