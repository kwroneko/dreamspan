// What one script may use (spec/JAVASCRIPT.md §5), and the part an operator sets.
import { totalmem } from "node:os"
import { Config, Effect, Schema } from "effect"
import { serverEnvironment } from "../../serverEnvironment.ts"

const MiB = 2 ** 20

export interface JavaScriptLimits {
  /** The guest's heap. */
  readonly memoryBytes: number
  /** All helpers together: scripts past it wait for their turn. */
  readonly totalMemoryBytes: number
  /** Time the script itself runs, as the helper measures it. */
  readonly activeMs: number
  /** The server's own limit on the helper's time, tool waits excluded, for one that doesn't answer. */
  readonly elapsedMs: number
  /** How long a script waits for its turn. */
  readonly queueMs: number
  readonly sourceBytes: number
  /** The trusted bootstrap, whose size grows with the catalog. */
  readonly bootstrapBytes: number
  readonly calls: number
  readonly concurrentCalls: number
  /** One call's arguments. */
  readonly argumentBytes: number
  /** All calls' arguments and results together. */
  readonly bridgeBytes: number
  readonly returnBytes: number
  readonly logBytes: number
  readonly images: number
}

const between = (name: string, minimum: number, maximum: number, fallback: number) =>
  Config.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })), name).pipe(Config.withDefault(fallback))

/** Part of AppConfig, so a bad value stops startup. Read again here, where scripts run. */
export const javaScriptConfig = Config.all({
  memoryMb: between(serverEnvironment.JAVASCRIPT_MEMORY_MB, 16, 1024, 256),
  totalMemoryMb: between(
    serverEnvironment.JAVASCRIPT_TOTAL_MEMORY_MB,
    64,
    1_048_576,
    Math.max(512, Math.min(2048, Math.floor(totalmem() / MiB / 4)))
  ),
  activeSeconds: between(serverEnvironment.JAVASCRIPT_ACTIVE_SECONDS, 1, 600, 15)
})

export const resolveLimits = (overrides: Partial<JavaScriptLimits> = {}): JavaScriptLimits => {
  const operator = Effect.runSync(javaScriptConfig)
  const activeMs = overrides.activeMs ?? operator.activeSeconds * 1000
  return {
    memoryBytes: operator.memoryMb * MiB,
    totalMemoryBytes: operator.totalMemoryMb * MiB,
    elapsedMs: activeMs * 4,
    queueMs: 60_000,
    sourceBytes: 256 * 1024,
    bootstrapBytes: 16 * MiB,
    calls: 256,
    concurrentCalls: 8,
    argumentBytes: MiB,
    bridgeBytes: 32 * MiB,
    returnBytes: 64 * 1024,
    logBytes: 8 * 1024,
    images: 16,
    ...overrides,
    activeMs
  }
}
