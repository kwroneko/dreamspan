// The mark a new chat gets when the JavaScript tool-call settings are on (spec/JAVASCRIPT.md §3):
// it follows the account default. A chat without the mark was made before the feature, or while
// it was off, and its tool runs stay off until the user says otherwise.
import { JAVASCRIPT_RELEASED } from "@dreamspan/shared/javaScriptMode.ts"
import { Context, Effect } from "effect"

/** `AppConfig.javaScriptTools`, as the database workers were started with it. */
export const JavaScriptTools = Context.Reference<boolean>("rp/db/JavaScriptTools", {
  defaultValue: () => JAVASCRIPT_RELEASED
})

/** The state event every new chat starts with, or none while the settings are off. */
export const newChatJavaScript = Effect.map(JavaScriptTools, (on) =>
  on ? [{ key: "agent.javascript_default" as const, value: { on: true } }] : []
)
