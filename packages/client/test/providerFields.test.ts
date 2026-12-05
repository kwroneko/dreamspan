import { describe, expect, it } from "vitest"
import { parseProviderDraft, providerDraftOf } from "../src/features/connections/providerFields.tsx"

describe("rate limit draft parsing and roundtrip", () => {
  it("omits rateLimit when both fields are empty", () => {
    const parsed = parseProviderDraft(undefined, {})
    expect(parsed.settings.rateLimit).toBeUndefined()
    expect(parsed.changes.rateLimit).toBeUndefined()
    expect(parsed.problems.rateLimitRequests).toBeNull()
    expect(parsed.problems.rateLimitWindow).toBeNull()
  })

  it("converts seconds, minutes, and hours to canonical seconds and back", () => {
    const sec = parseProviderDraft(undefined, {
      rateLimitRequests: "5",
      rateLimitWindow: "45",
      rateLimitUnit: "seconds"
    })
    expect(sec.settings.rateLimit).toEqual({ requests: 5, windowS: 45 })
    expect(providerDraftOf(sec.settings)).toMatchObject({
      rateLimitRequests: "5",
      rateLimitWindow: "45",
      rateLimitUnit: "seconds"
    })

    const min = parseProviderDraft(undefined, {
      rateLimitRequests: "10",
      rateLimitWindow: "2",
      rateLimitUnit: "minutes"
    })
    expect(min.settings.rateLimit).toEqual({ requests: 10, windowS: 120 })
    expect(providerDraftOf(min.settings)).toMatchObject({
      rateLimitRequests: "10",
      rateLimitWindow: "2",
      rateLimitUnit: "minutes"
    })

    const hr = parseProviderDraft(undefined, {
      rateLimitRequests: "100",
      rateLimitWindow: "1",
      rateLimitUnit: "hours"
    })
    expect(hr.settings.rateLimit).toEqual({ requests: 100, windowS: 3600 })
    expect(providerDraftOf(hr.settings)).toMatchObject({
      rateLimitRequests: "100",
      rateLimitWindow: "1",
      rateLimitUnit: "hours"
    })
  })

  it("defaults concurrency and rate limit scopes to all endpoints and roundtrips inference-only", () => {
    const defaults = parseProviderDraft(undefined, {
      rateLimitRequests: "5",
      rateLimitWindow: "60",
      rateLimitUnit: "seconds",
      maxConcurrentScope: "all",
      rateLimitScope: "all"
    })
    expect(defaults.settings.maxConcurrentScope).toBeUndefined()
    expect(defaults.settings.rateLimit).toEqual({ requests: 5, windowS: 60 })

    const inferenceOnly = parseProviderDraft(undefined, {
      rateLimitRequests: "5",
      rateLimitWindow: "1",
      rateLimitUnit: "minutes",
      maxConcurrentScope: "inference",
      rateLimitScope: "inference"
    })
    expect(inferenceOnly.settings.maxConcurrentScope).toBe("inference")
    expect(inferenceOnly.settings.rateLimit).toEqual({ requests: 5, windowS: 60, scope: "inference" })
    expect(providerDraftOf(inferenceOnly.settings)).toMatchObject({
      maxConcurrentScope: "inference",
      rateLimitRequests: "5",
      rateLimitWindow: "1",
      rateLimitUnit: "minutes",
      rateLimitScope: "inference"
    })
  })

  it("reports validation problems when only one field is filled or values are invalid", () => {
    const missingWindow = parseProviderDraft(undefined, { rateLimitRequests: "5" })
    expect(missingWindow.settings.rateLimit).toBeUndefined()
    expect(missingWindow.problems.rateLimitRequests).toBeNull()
    expect(missingWindow.problems.rateLimitWindow).toContain("time window")

    const missingRequests = parseProviderDraft(undefined, { rateLimitWindow: "60" })
    expect(missingRequests.settings.rateLimit).toBeUndefined()
    expect(missingRequests.problems.rateLimitRequests).toContain("how many requests")
    expect(missingRequests.problems.rateLimitWindow).toBeNull()

    const zero = parseProviderDraft(undefined, {
      rateLimitRequests: "0",
      rateLimitWindow: "10",
      rateLimitUnit: "seconds"
    })
    expect(zero.settings.rateLimit).toBeUndefined()
    expect(zero.problems.rateLimitRequests).not.toBeNull()

    const tooLong = parseProviderDraft(undefined, {
      rateLimitRequests: "1",
      rateLimitWindow: "99999",
      rateLimitUnit: "hours"
    })
    expect(tooLong.settings.rateLimit).toBeUndefined()
    expect(tooLong.problems.rateLimitWindow).toContain("at most 1 year")
  })
})
