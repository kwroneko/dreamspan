// The runtime's check of a function's body, for whoever saves one (FunctionStore.ts).
import { FunctionRefused } from "@dreamspan/shared/functions.ts"
import { Effect, Layer } from "effect"
import { javaScriptAvailable } from "../agent/javaScript.ts"
import { checkJavaScriptFunction } from "../agent/javascript/runtime.ts"
import { AppConfig } from "../config.ts"
import { FunctionBodyCheck } from "./FunctionStore.ts"

/**
 * Provides `FunctionBodyCheck` where scripts can run. Elsewhere it adds nothing, so saving a body is
 * refused as the reference's default says. Interrupting the caller ends the check.
 */
export const functionBodyCheckLayer = Layer.unwrap(
  Effect.map(AppConfig, (config) =>
    javaScriptAvailable(config)
      ? Layer.succeed(FunctionBodyCheck)(({ body, parameters, result }, userId) =>
          Effect.promise((signal) =>
            checkJavaScriptFunction({ config: config.javaScript, owner: userId, body, parameters, result, signal })
          ).pipe(
            Effect.flatMap((checked) =>
              checked.ok
                ? Effect.void
                : Effect.fail(new FunctionRefused({ reason: checked.reason, message: checked.message }))
            )
          )
        )
      : Layer.empty
  )
)
