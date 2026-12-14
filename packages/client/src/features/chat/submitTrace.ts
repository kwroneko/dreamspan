// One composer attempt. Only fixed stage names, clocks, counters and explicitly
// selected result fields belong here. Never retain a payload, error or chat id.
import type { SendResult } from "@dreamspan/shared/chatApi.ts"
import { rpcConnection } from "../../rpcConnection.ts"
import { rpcActivity } from "../../rpcProtocol.ts"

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

export class SubmitTrace {
  readonly started = new Date().toISOString()
  private readonly start = performance.now()
  private readonly initial = { ...rpcActivity }
  private readonly lines: string[] = []
  private lastTick = this.start
  private lag = 0
  private readonly timer: ReturnType<typeof setInterval>
  private completed: string | null = null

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
    const visibility = globalThis.document?.visibilityState ?? "unknown"
    const network = navigator.onLine === false ? "offline" : "online"
    return `${rpcConnection.status()} ${visibility} ${network} frames=${rpcActivity.frames - this.initial.frames} requests=${rpcActivity.requests - this.initial.requests}`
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
    // Report only a recognized browser family and major version, never the full user agent.
    const browser = navigator.userAgent.match(/(?:Firefox|FxiOS|Edg|CriOS|Chrome|Version)\/\d{1,4}/)?.[0] ?? "unknown"
    return [
      `Dreamspan composer v1 · ${this.started} · build ${import.meta.env.VITE_BUILD_ID} · ${browser}`,
      ...this.lines,
      `+${this.elapsed}ms ${state} (${this.status()})`,
      `WebSocket reconnects=${rpcActivity.opens - this.initial.opens} · max timer delay=${Math.round(this.lag)}ms`
    ].join("\n")
  }

  report() {
    return this.completed ?? this.format("pending")
  }
}
