// Whether agents can call their tools from JavaScript on this server now (spec/JAVASCRIPT.md §3,
// §5). The one answer for planners and settings pages. Having the settings at all is a separate
// question: `config.javaScriptTools`.
import { Effect } from "effect"
import type { AppConfigShape } from "../../config.ts"
import { javaScriptReadiness } from "./runtime.ts"

type JavaScriptSettings = Pick<AppConfigShape, "javaScript" | "javaScriptTools" | "javaScriptDisabled">

export type JavaScriptAvailability =
  | { readonly available: true }
  /** `reason`: for a user, a sentence without its period. */
  | { readonly available: false; readonly reason: string }

const TURNED_OFF: JavaScriptAvailability = {
  available: false,
  reason: "JavaScript tool calls are turned off on this server"
}

/**
 * Ask for each run: a runtime that fails later is found out, and one that recovers comes back. The
 * runtime answers from memory (`javaScriptReadiness`). A server without the feature, or with it
 * turned off, never starts a script process.
 */
export const javaScriptAvailability = (config: JavaScriptSettings): Effect.Effect<JavaScriptAvailability> =>
  !config.javaScriptTools || config.javaScriptDisabled
    ? Effect.succeed(TURNED_OFF)
    : Effect.map(
        Effect.promise(() => javaScriptReadiness(config.javaScript)),
        (ready) => (ready.available ? { available: true } : { available: false, reason: ready.reason })
      )

/** At startup, so the log says why scripts can't run and nobody waits for the first check. Never fails. */
export const checkJavaScriptAtStartup = (config: JavaScriptSettings): Effect.Effect<void> =>
  config.javaScriptTools
    ? Effect.flatMap(javaScriptAvailability(config), (now) =>
        now.available
          ? Effect.void
          : config.javaScriptDisabled
            ? Effect.logInfo(now.reason)
            : Effect.logWarning(`Agents can't use JavaScript: ${now.reason}`)
      )
    : Effect.void
