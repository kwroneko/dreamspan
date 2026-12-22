// The runtime's check of a function's body, for whoever saves one (FunctionStore.ts).
import type { UserId } from "@dreamspan/shared/domain.ts"
import { type FunctionDefinition, FunctionRefused } from "@dreamspan/shared/functions.ts"
import { Effect, Layer } from "effect"
import { javaScriptAvailability } from "../agent/javascript/availability.ts"
import { checkJavaScriptFunction } from "../agent/javascript/runtime.ts"
import { AppConfig } from "../config.ts"
import { FunctionBodyCheck } from "./FunctionStore.ts"

/**
 * Provides `FunctionBodyCheck`. Whether scripts can run here is asked for each check, as a runtime
 * can fail and recover: while they can't, saving a body is refused with why. Interrupting the caller
 * ends the check.
 */
export const functionBodyCheckLayer = Layer.effect(
  FunctionBodyCheck,
  Effect.map(
    AppConfig,
    (config) =>
      ({ body, parameters, result }: FunctionDefinition, userId: UserId) =>
        Effect.gen(function* () {
          const now = yield* javaScriptAvailability(config)
          if (!now.available)
            return yield* new FunctionRefused({
              reason: "unavailable",
              message: `The function can't be checked: ${now.reason}.`
            })
          const checked = yield* Effect.promise((signal) =>
            checkJavaScriptFunction({ config: config.javaScript, owner: userId, body, parameters, result, signal })
          )
          if (!checked.ok) return yield* new FunctionRefused({ reason: checked.reason, message: checked.message })
        })
  )
)
