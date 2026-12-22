// What one script may use (spec/JAVASCRIPT.md §5), and the part an operator sets.
import { SCRIPT_LIMITS } from "@dreamspan/shared/scriptJournal.ts"
import { totalmem } from "node:os"
import { Config, ConfigProvider, Effect, Schema } from "effect"
import { serverEnvironment } from "../../serverEnvironment.ts"

const MiB = 2 ** 20

/**
 * What a helper may use besides its guest's heap, held for it (admission.ts) and enforced on Linux
 * (runtime.ts). Node with an empty guest takes about 70 MiB. The rest is for copies of text on its
 * way in or out: with a full heap, the largest bootstrap and 10 MiB results it came to 158 MiB.
 */
const OVERHEAD_MB = 192
export const HELPER_OVERHEAD_BYTES = OVERHEAD_MB * MiB
const MEMORY_MB = { least: 16, most: 1024, usual: 256 }
/** For one usual script, and some room for what's kept between scripts. */
const USUAL_TOTAL_MB = 512

/** The operator's part, `AppConfig.javaScript`. */
export interface JavaScriptConfig {
  readonly memoryMb: number
  readonly totalMemoryMb: number
  readonly activeSeconds: number
}

export interface JavaScriptLimits {
  /** The guest's heap: its script's data, the bootstrap, and text on its way in or out. */
  readonly memoryBytes: number
  /** All helpers together: scripts past it wait for their turn. */
  readonly totalMemoryBytes: number
  /** Time the script itself runs, as the helper measures it. */
  readonly activeMs: number
  /** The server's own limit on the helper's time, tool waits excluded, for one that doesn't answer. */
  readonly elapsedMs: number
  /** From starting a process to its interpreter being loaded, usually a fraction of a second. */
  readonly launchMs: number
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
  /** Console output in whole lines, with the marker that says some was dropped. */
  readonly logBytes: number
  readonly images: number
  /** Uses of saved functions, refused ones included: as many as a script's record holds. */
  readonly functionCalls: number
  /** Functions calling functions. */
  readonly functionDepth: number
  /** One use's arguments, or its result: they stay in the guest, in UTF-16 units of JSON. */
  readonly functionBytes: number
}

/** The memory this server has: its container's limit where that's lower than the machine's. */
export const serverMemoryBytes = (constrained = process.constrainedMemory(), machine = totalmem()): number =>
  // Without a limit it's 0, or a number larger than any machine.
  constrained > 0 && constrained < machine ? constrained : machine

/**
 * Both memory settings, each as set or else to suit the other and the server: a quarter of its
 * memory up to 2 GiB for all scripts, or up to half where a quarter is little. Undefined when
 * one script can never fit.
 */
export const fitMemory = (
  set: { readonly memoryMb?: number | undefined; readonly totalMemoryMb?: number | undefined },
  serverBytes: number
): { readonly memoryMb: number; readonly totalMemoryMb: number } | undefined => {
  const serverMb = serverBytes / MiB
  const share = Math.max(Math.min(2048, serverMb / 4), Math.min(USUAL_TOTAL_MB, serverMb / 2))
  const totalMemoryMb =
    set.totalMemoryMb ?? Math.max(Math.floor(share), (set.memoryMb ?? MEMORY_MB.least) + OVERHEAD_MB)
  const memoryMb = set.memoryMb ?? Math.min(MEMORY_MB.usual, totalMemoryMb - OVERHEAD_MB)
  return memoryMb + OVERHEAD_MB <= totalMemoryMb ? { memoryMb, totalMemoryMb } : undefined
}

const between = (name: string, minimum: number, maximum: number) =>
  Config.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })), name)

/** Part of AppConfig, so a bad value stops startup. */
export const javaScriptConfig: Config.Config<JavaScriptConfig> = Config.all({
  memoryMb: between(serverEnvironment.JAVASCRIPT_MEMORY_MB, MEMORY_MB.least, MEMORY_MB.most).pipe(
    Config.withDefault(undefined)
  ),
  totalMemoryMb: between(serverEnvironment.JAVASCRIPT_TOTAL_MEMORY_MB, MEMORY_MB.least + OVERHEAD_MB, 1_048_576).pipe(
    Config.withDefault(undefined)
  ),
  activeSeconds: between(serverEnvironment.JAVASCRIPT_ACTIVE_SECONDS, 1, 600).pipe(Config.withDefault(15))
}).pipe(
  Config.mapEffect(({ activeSeconds, ...set }) => {
    const memory = fitMemory(set, serverMemoryBytes())
    if (memory) return Effect.succeed({ ...memory, activeSeconds })
    const { JAVASCRIPT_MEMORY_MB: heap, JAVASCRIPT_TOTAL_MEMORY_MB: total } = serverEnvironment
    const message = `${total}=${set.totalMemoryMb} has no room for one script: ${heap}=${set.memoryMb} needs ${set.memoryMb! + OVERHEAD_MB}, its process included`
    return Effect.fail(new Config.ConfigError(new ConfigProvider.SourceError({ message })))
  })
)

export const resolveLimits = (
  operator: JavaScriptConfig,
  overrides: Partial<JavaScriptLimits> = {}
): JavaScriptLimits => {
  const activeMs = overrides.activeMs ?? operator.activeSeconds * 1000
  return {
    memoryBytes: operator.memoryMb * MiB,
    totalMemoryBytes: operator.totalMemoryMb * MiB,
    elapsedMs: activeMs * 4,
    launchMs: 30_000,
    queueMs: 60_000,
    sourceBytes: 256 * 1024,
    bootstrapBytes: 16 * MiB,
    calls: 256,
    concurrentCalls: 8,
    argumentBytes: MiB,
    bridgeBytes: 32 * MiB,
    returnBytes: 64 * 1024,
    logBytes: 8 * 1024,
    images: SCRIPT_LIMITS.images,
    functionCalls: 512,
    functionDepth: 8,
    functionBytes: 4 * MiB,
    ...overrides,
    activeMs
  }
}
