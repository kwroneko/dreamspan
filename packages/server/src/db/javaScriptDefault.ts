// The mark a new chat gets (spec/JAVASCRIPT.md §3): it follows the account's JavaScript default. A
// chat without the mark was made before the release, and its tool runs stay off until the user says
// otherwise.
import { JAVASCRIPT_RELEASED } from "@dreamspan/shared/javaScriptMode.ts"
import { Context, Effect } from "effect"

/** `AppConfig.javaScriptTools`, as the database workers were started with it. */
export const JavaScriptTools = Context.Reference<boolean>("rp/db/JavaScriptTools", {
  defaultValue: () => JAVASCRIPT_RELEASED
})

/** The state event every new chat starts with, or none on a server without the settings. */
export const newChatJavaScript = Effect.map(JavaScriptTools, (on) =>
  on ? [{ key: "agent.javascript_default" as const, value: { on: true } }] : []
)
