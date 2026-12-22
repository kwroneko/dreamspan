// How agents call their tools (spec/JAVASCRIPT.md §3): the account default, and under This chat →
// Model access a chat's choice to follow it, with a workshop's own mode. A story's stages choose
// theirs in the workflow editor. Hidden until the server turns the settings on.
import type { Cast, CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import {
  inheritedJavaScript,
  JAVASCRIPT_MODE_LABELS,
  JAVASCRIPT_RELEASE_DEFAULT,
  type JavaScriptMode
} from "@dreamspan/shared/javaScriptMode.ts"
import { useState, useSyncExternalStore } from "react"
import { useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field } from "../../ui/Field.tsx"
import { Select } from "../../ui/Select.tsx"
import { Card, CardHeader } from "../../ui/Surface.tsx"
import {
  inheritedHelp,
  inheritedModes,
  inheritedSource,
  javaScriptModes,
  TOOL_CALLS_ABOUT,
  useJavaScriptSettings
} from "../pickers/javaScript.ts"
import { ChatSettingRow } from "./ChatSettingRow.tsx"
import type { ChatSettingProps } from "./presentation.tsx"

/** Settings → Assistant tools: the default every agent run that inherits uses. */
export function JavaScriptDefaultSection() {
  const { enabled, account } = useJavaScriptSettings()
  const action = useAction()
  if (!enabled) return null
  const change = (javaScript: JavaScriptMode | null) =>
    void action.run((api) => api("ChangeGenerationDefaults", { change: { javaScript } }), ["settings"])
  return (
    <Card>
      <CardHeader title="JavaScript" about="The default for new chats, and for older chats you set to follow it." />
      <Field
        label="Tool calls"
        about={TOOL_CALLS_ABOUT}
        description="Only agents that use tools are affected. Plain replies, summaries and decisions stay as they are."
        error={action.error?.message}
      >
        <Select<JavaScriptMode>
          value={account === undefined ? null : (account ?? JAVASCRIPT_RELEASE_DEFAULT)}
          disabled={account === undefined || action.pending}
          items={javaScriptModes}
          onValueChange={change}
        />
      </Field>
    </Card>
  )
}

/** The chat's section under Model access, or with `openDetail` a workshop's row that opens it. */
export function JavaScriptSetting({ session, openDetail }: ChatSettingProps) {
  const { chat, cast } = useSyncExternalStore(session.subscribe, session.snapshot)
  const { enabled, account } = useJavaScriptSettings()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!enabled || account === undefined || cast === null || chat === null) return null
  const workshop = chat.kind === "workshop"
  if (openDetail) {
    const mode = (workshop ? cast.javaScript : undefined) ?? inheritedJavaScript(cast, account).mode
    return <ChatSettingRow detail="access" open={openDetail} summary={`Tool calls: ${JAVASCRIPT_MODE_LABELS[mode]}`} />
  }
  const change = async (next: CastChange) => {
    setPending(true)
    const outcome = await session.changeCast(next)
    setPending(false)
    setError(outcome.ok ? null : `The setting wasn’t changed: ${outcome.error.message}`)
  }
  return (
    <JavaScriptControls
      cast={cast}
      account={account}
      workshop={workshop}
      pending={pending}
      error={error}
      change={(next) => void change(next)}
    />
  )
}

export function JavaScriptControls({
  cast,
  account,
  workshop,
  pending,
  error,
  change
}: {
  cast: Pick<Cast, "javaScript" | "javaScriptFollowsAccount">
  account: JavaScriptMode | null
  workshop: boolean
  pending: boolean
  error: string | null
  change: (next: CastChange) => void
}) {
  const inherited = inheritedJavaScript(cast, account)
  const follows = cast.javaScriptFollowsAccount === true
  const label = JAVASCRIPT_MODE_LABELS[inherited.mode]
  return (
    <section aria-label="JavaScript" className="flex max-w-controls flex-col gap-3 border-t border-border py-3">
      {workshop && (
        <div className="flex min-w-0 items-end gap-2">
          <Field label="Tool calls" about={TOOL_CALLS_ABOUT} className="flex-1">
            <Select<JavaScriptMode | "inherit">
              value={cast.javaScript ?? "inherit"}
              disabled={pending}
              items={inheritedModes(inherited.mode, inheritedHelp(inherited.source))}
              onValueChange={(value) => change({ _tag: "JavaScriptMode", mode: value === "inherit" ? null : value })}
            />
          </Field>
          <Button
            variant="ghost"
            disabled={pending || cast.javaScript === undefined}
            focusableWhenDisabled
            hint={cast.javaScript === undefined ? "Already inherited." : `Inherits again: ${label}.`}
            onClick={() => change({ _tag: "JavaScriptMode", mode: null })}
          >
            Reset
          </Button>
        </div>
      )}
      <Switch
        trailing
        about={
          workshop
            ? "Used when Tool calls is set to Inherit. Workshops from before this setting stay off until you turn it on."
            : `${TOOL_CALLS_ABOUT} Chats from before this setting stay off until you turn it on. A workflow stage can set its own.`
        }
        checked={follows}
        disabled={pending}
        onCheckedChange={(follow) => change({ _tag: "JavaScriptDefault", follow })}
        description={
          follows
            ? `Tool calls: ${label} (${inheritedSource(inherited.source)}).`
            : "Tool calls: Off. This chat keeps calling tools directly."
        }
      >
        Follow account default for JavaScript
      </Switch>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </section>
  )
}
