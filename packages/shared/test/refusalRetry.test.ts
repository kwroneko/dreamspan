import { describe, expect, it } from "vitest"
import type { ConnectionId, ModelId } from "../src/providers.ts"
import {
  buildAttemptPlan,
  DEFAULT_REFUSAL_RETRY_SETTINGS,
  refusalKindOf,
  refusalModelKey,
  resolveEffectiveRefusalRetry,
  type RefusalRetryKindConfig,
  type RefusalRetrySettings
} from "../src/refusalRetry.ts"

const c1 = "conn-1" as ConnectionId
const c2 = "conn-2" as ConnectionId
const m1 = "model-1" as ModelId
const m2 = "model-2" as ModelId
const m3 = "model-3" as ModelId

describe("refusalRetry helpers", () => {
  it("keeps Stories (rp) and Workshops completely separate", () => {
    expect(refusalKindOf("workshop")).toBe("workshop")
    expect(refusalKindOf("rp")).toBe("rp")
    expect(refusalKindOf(null)).toBe("rp")

    const settings: RefusalRetrySettings = {
      ...DEFAULT_REFUSAL_RETRY_SETTINGS,
      rp: { ...DEFAULT_REFUSAL_RETRY_SETTINGS.rp, enabled: true, primaryRetries: 3 }
    }
    const rp = resolveEffectiveRefusalRetry({ settings, kind: "rp", activeModel: { connection: c1, model: m1 } })
    const workshop = resolveEffectiveRefusalRetry({
      settings,
      kind: "workshop",
      activeModel: { connection: c1, model: m1 }
    })
    expect(rp.config.enabled).toBe(true)
    expect(rp.config.primaryRetries).toBe(3)
    expect(workshop.config.enabled).toBe(false)
    expect(workshop.config.primaryRetries).toBe(2)
  })

  it("enforces precedence: chat lock > per-model override (for kind) > kind default", () => {
    const key = refusalModelKey({ connection: c1, model: m1 })
    const settings: RefusalRetrySettings = {
      rp: {
        enabled: true,
        primaryRetries: 1,
        fallbacks: [{ connection: c2, model: m2, attempts: 1 }],
        softRefusal: { enabled: true, detector: { connection: c2, model: m3 }, threshold: 0.8, maxTokens: 500 }
      },
      workshop: DEFAULT_REFUSAL_RETRY_SETTINGS.workshop,
      modelOverrides: {
        rp: {
          [key]: {
            enabled: true,
            primaryRetries: 0,
            fallbacks: [{ connection: c2, model: m3, attempts: 2 }]
          }
        },
        workshop: {}
      }
    }

    // Per-model override wins over kind default, preserving kind's softRefusal config.
    const overridden = resolveEffectiveRefusalRetry({
      settings,
      kind: "rp",
      activeModel: { connection: c1, model: m1 }
    })
    expect(overridden.source).toBe("model")
    expect(overridden.hasModelOverride).toBe(true)
    expect(overridden.config.primaryRetries).toBe(0)
    expect(overridden.config.fallbacks).toEqual([{ connection: c2, model: m3, attempts: 2 }])
    expect(overridden.config.softRefusal.maxTokens).toBe(500)

    // Workshop kind does NOT inherit the RP per-model override.
    const workshopSameModel = resolveEffectiveRefusalRetry({
      settings,
      kind: "workshop",
      activeModel: { connection: c1, model: m1 }
    })
    expect(workshopSameModel.source).toBe("default")
    expect(workshopSameModel.hasModelOverride).toBe(false)
    expect(workshopSameModel.config.enabled).toBe(false)

    // Chat lock beats both model override and kind default.
    const lock: RefusalRetryKindConfig = {
      enabled: false,
      primaryRetries: 0,
      fallbacks: [],
      softRefusal: { enabled: false, detector: null, threshold: 0.75, maxTokens: null }
    }
    const locked = resolveEffectiveRefusalRetry({
      settings,
      kind: "rp",
      activeModel: { connection: c1, model: m1 },
      chatLock: lock
    })
    expect(locked.source).toBe("chat")
    expect(locked.hasModelOverride).toBe(true)
    expect(locked.config.enabled).toBe(false)
  })

  it("builds an ordered attempt plan and auto-skips the primary model if duplicated in fallbacks", () => {
    const plan = buildAttemptPlan(
      { connection: c1, model: m1 },
      {
        enabled: true,
        primaryRetries: 2,
        fallbacks: [
          { connection: c1, model: m1, attempts: 3 }, // duplicate of active model: auto-skipped
          { connection: c2, model: m2, attempts: 2 },
          { connection: c2, model: m3, attempts: 1 }
        ]
      }
    )
    expect(plan.map((p) => [p.connection, p.model, p.stage])).toEqual([
      [c1, m1, "primary"],
      [c1, m1, "primary"],
      [c1, m1, "primary"],
      [c2, m2, "fallback"],
      [c2, m2, "fallback"],
      [c2, m3, "fallback"]
    ])

    // primaryRetries === 0 means 1 initial try, then immediately fall back.
    const immediateFallback = buildAttemptPlan(
      { connection: c1, model: m1 },
      { enabled: true, primaryRetries: 0, fallbacks: [{ connection: c2, model: m2, attempts: 1 }] }
    )
    expect(immediateFallback.map((p) => [p.connection, p.model, p.stage])).toEqual([
      [c1, m1, "primary"],
      [c2, m2, "fallback"]
    ])

    // Disabled means only the initial attempt.
    const disabled = buildAttemptPlan(
      { connection: c1, model: m1 },
      { enabled: false, primaryRetries: 3, fallbacks: [{ connection: c2, model: m2, attempts: 2 }] }
    )
    expect(disabled.map((p) => [p.connection, p.model, p.stage])).toEqual([[c1, m1, "primary"]])
  })
})
