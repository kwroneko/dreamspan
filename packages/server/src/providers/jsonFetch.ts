// Shared JSON response parsing primitives and authenticated GET helper for discount-router catalog/account APIs.
import { Effect, Predicate } from "effect"
import { type ListRequest, ModelListError } from "./modelLists.ts"

export const record = (value: unknown): Record<string, unknown> | null =>
  Predicate.isObject(value) ? (value as Record<string, unknown>) : null

export const finiteNum = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

export const num = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

export const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined

export const roundPrice = (n: number): number => (Number.isFinite(n) ? Number(n.toPrecision(12)) : 0)

export const getJson = (
  request: Pick<ListRequest, "fetch" | "headers" | "scrub">,
  url: string,
  auth: Record<string, string> = {}
) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        request.fetch(url, { headers: { accept: "application/json", ...auth, ...request.headers }, signal }),
      catch: (error) => new ModelListError({ reason: "network", status: null, message: String(error) })
    })
    if (!response.ok) {
      const body = yield* Effect.promise(() => response.text().catch(() => ""))
      return yield* new ModelListError({
        reason:
          response.status === 401 || response.status === 403 ? "auth" : response.status === 404 ? "not_found" : "http",
        status: response.status,
        message: `${response.status} ${response.statusText}${body ? `: ${request.scrub(body).slice(0, 300)}` : ""}`
      })
    }
    return yield* Effect.tryPromise({
      try: () => response.json() as Promise<unknown>,
      catch: () => new ModelListError({ reason: "parse", status: response.status, message: "response is not JSON" })
    })
  })
