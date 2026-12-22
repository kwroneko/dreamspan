// The runtime's check of a function's body, for whoever saves one (FunctionStore.ts).
import { FunctionRefused } from "@dreamspan/shared/functions.ts"
import { Effect, Layer } from "effect"
import { javaScriptAvailability } from "../agent/javascript/availability.ts"
import { checkJavaScriptFunction } from "../agent/javascript/runtime.ts"
import { AppConfig } from "../config.ts"
import { FunctionBodyCheck } from "./FunctionStore.ts"

/**
 * Provides `FunctionBodyCheck` where the server has JavaScript turned on. Elsewhere it adds nothing,
 * so saving a body is refused as the reference's default says, and no process ever starts. Whether
 * scripts can run is asked for each save: a runtime that fails can come back. Interrupting the caller
 * ends the check.
 */
export const functionBodyCheckLayer = Layer.unwrap(
  Effect.map(AppConfig, (config) =>
    config.javaScriptTools && !config.javaScriptDisabled
      ? Layer.succeed(FunctionBodyCheck)(({ body, parameters, result }, userId) =>
          Effect.gen(function* () {
            const now = yield* javaScriptAvailability(config)
            if (!now.available)
              return yield* new FunctionRefused({
                reason: "unavailable",
                message: `The function couldn't be checked: ${now.reason}`
              })
            const checked = yield* Effect.promise((signal) =>
              checkJavaScriptFunction({ config: config.javaScript, owner: userId, body, parameters, result, signal })
            )
            if (!checked.ok) return yield* new FunctionRefused({ reason: checked.reason, message: checked.message })
          })
        )
      : Layer.empty
  )
)
