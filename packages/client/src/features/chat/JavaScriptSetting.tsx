// How agents call their tools (spec/JAVASCRIPT.md §3): the account default, and under This chat →
// Model access a chat's choice to follow it, with a workshop's own mode. A story's stages choose
// theirs in the workflow editor. Hidden until the server turns the settings on.
import type { Cast, CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import type { WorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import { inheritedJavaScript, JAVASCRIPT_MODE_LABELS, type JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import { type ReactNode, useState, useSyncExternalStore } from "react"
import { useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field } from "../../ui/Field.tsx"
import { Select } from "../../ui/Select.tsx"
import { Card, CardHeader } from "../../ui/Surface.tsx"
import {
  accountModes,
  inheritedHelp,
  inheritedModes,
  inheritedSource,
  TOOL_CALLS_ABOUT,
  useJavaScriptSettings
} from "../pickers/javaScript.ts"
import { WorkshopFunctions } from "../functions/index.tsx"
import { ChatSettingRow } from "./ChatSettingRow.tsx"
import { useWorkflowSelection } from "../pickers/workflowSelection.ts"
import type { ChatSettingProps } from "./presentation.tsx"

/** Settings → Assistant tools: the default every agent run that inherits uses. */
export function JavaScriptDefaultSection() {
  const { enabled, account } = useJavaScriptSettings()
  const action = useAction()
  if (!enabled) return null
  return (
    <Card>
      <CardHeader title="JavaScript" about="The default for new chats, and for older chats you set to follow it." />
      <JavaScriptDefaultField
        account={account}
        pending={action.pending}
        error={action.error?.message}
        change={(javaScript) =>
          void action.run((api) => api("ChangeGenerationDefaults", { change: { javaScript } }), ["settings"])
        }
      />
    </Card>
  )
}

export function JavaScriptDefaultField({
  account,
  pending,
  error,
  change
}: {
  /** Null: the account has chosen nothing. Undefined: not read yet. */
  account: JavaScriptMode | null | undefined
  pending: boolean
  error: string | undefined
  change: (mode: JavaScriptMode | null) => void
}) {
  return (
    <Field
      label="Tool calls"
      about={TOOL_CALLS_ABOUT}
      description="Only agents that use tools are affected. Plain replies, summaries and decisions stay as they are."
      error={error}
    >
      <Select<JavaScriptMode | "standard">
        value={account === undefined ? null : (account ?? "standard")}
        disabled={account === undefined || pending}
        items={accountModes}
        onValueChange={(value) => change(value === "standard" ? null : value)}
      />
    </Field>
  )
}

/** A stage of the story's workflow with a mode of its own. */
export interface StageOverride {
  readonly name: string
  readonly mode: JavaScriptMode
}

/** The chat's section under Model access, or with `openDetail` a workshop's row that opens it. */
export function JavaScriptSetting(props: ChatSettingProps) {
  const { enabled, account } = useJavaScriptSettings()
  return enabled && account !== undefined ? <ChatJavaScript {...props} account={account} /> : null
}

function ChatJavaScript({ session, openDetail, account }: ChatSettingProps & { account: JavaScriptMode | null }) {
  const { chat, cast } = useSyncExternalStore(session.subscribe, session.snapshot)
  const { doc } = useWorkflowSelection(session)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (cast === null || chat === null) return null
  const workshop = chat.kind === "workshop"
  const stages = workshop ? [] : stageOverrides(doc)
  if (openDetail)
    return (
      <ChatSettingRow detail="access" open={openDetail} summary={toolCallsSummary(cast, account, workshop, stages)} />
    )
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
      stages={stages}
      pending={pending}
      error={error}
      change={(next) => void change(next)}
      functions={workshop && <WorkshopFunctions session={session} />}
    />
  )
}

/** The stages that run with a mode of their own. */
export const stageOverrides = (doc: Pick<WorkflowDoc, "stages"> | null): ReadonlyArray<StageOverride> =>
  (doc?.stages ?? []).flatMap(({ id, name, enabled, javaScript }) =>
    enabled && javaScript !== undefined ? [{ name: name || id, mode: javaScript }] : []
  )

type ChatChoice = Pick<Cast, "javaScript" | "javaScriptFollowsAccount">

/** The row's line: what the chat's agents use, and that some stages choose for themselves. */
export const toolCallsSummary = (
  cast: ChatChoice,
  account: JavaScriptMode | null,
  workshop: boolean,
  stages: ReadonlyArray<StageOverride>
) => {
  const mode = (workshop ? cast.javaScript : undefined) ?? inheritedJavaScript(cast, account).mode
  const own =
    stages.length === 0
      ? ""
      : stages.length === 1
        ? " · 1 stage has its own"
        : ` · ${stages.length} stages have their own`
  return `Tool calls: ${JAVASCRIPT_MODE_LABELS[mode]}${own}`
}

export function JavaScriptControls({
  cast,
  account,
  workshop,
  stages,
  pending,
  error,
  change,
  functions
}: {
  cast: ChatChoice
  account: JavaScriptMode | null
  workshop: boolean
  /** The story's stages with a mode of their own, which this chat's choice doesn't reach. */
  stages: ReadonlyArray<StageOverride>
  pending: boolean
  error: string | null
  change: (next: CastChange) => void
  /** A workshop's Functions button, beside its Tool calls. */
  functions?: ReactNode
}) {
  const inherited = inheritedJavaScript(cast, account)
  const follows = cast.javaScriptFollowsAccount === true
  const label = JAVASCRIPT_MODE_LABELS[inherited.mode]
  return (
    <section aria-label="JavaScript" className="flex max-w-controls flex-col gap-3 border-t border-border py-3">
      {workshop && (
        <div className="flex min-w-0 flex-wrap items-end gap-2">
          <Field label="Tool calls" about={TOOL_CALLS_ABOUT} className="min-w-48 flex-1">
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
          {functions}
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
          // Only what Inherit gives: a mode set on the workshop or a stage is said apart, below.
          `${workshop ? "Inherit uses" : "Stages with tools inherit"} ${label}${follows ? ` (${inheritedSource(inherited.source)})` : ""}.`
        }
      >
        Follow account default for JavaScript
      </Switch>
      {workshop && cast.javaScript !== undefined && (
        <p className="text-sm text-muted">
          This workshop doesn’t inherit: Tool calls is set to {JAVASCRIPT_MODE_LABELS[cast.javaScript]}.
        </p>
      )}
      {stages.length > 0 && (
        <p className="text-sm text-muted">
          Set on the stage instead:{" "}
          {stages.map(({ name, mode }) => `${name} (${JAVASCRIPT_MODE_LABELS[mode]})`).join(", ")}.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </section>
  )
}
