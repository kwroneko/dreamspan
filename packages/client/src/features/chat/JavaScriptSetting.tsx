// How agents call their tools (spec/JAVASCRIPT.md §3): the account default, and under This chat →
// Model access a chat's choice to follow it, with a workshop's own mode. A story's stages choose
// theirs in the workflow editor. Hidden until the server turns the settings on, but for a mode that
// was chosen before and can't run now.
import type { Cast, CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import type { WorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import {
  JAVASCRIPT_MODE_LABELS,
  type JavaScriptMode,
  resolveStageJavaScript,
  resolveWorkshopJavaScript
} from "@dreamspan/shared/javaScriptMode.ts"
import { type ReactNode, useState, useSyncExternalStore } from "react"
import { useAction } from "../../actions.tsx"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field } from "../../ui/Field.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert, Card, CardHeader } from "../../ui/Surface.tsx"
import {
  accountModes,
  asksForJavaScript,
  inheritedHelp,
  inheritedHere,
  inheritedModes,
  inheritedSource,
  TOOL_CALLS_ABOUT,
  useJavaScriptControl,
  useJavaScriptSettings
} from "../pickers/javaScript.ts"
import { WorkshopFunctions } from "../functions/index.tsx"
import { ChatSettingRow } from "./ChatSettingRow.tsx"
import { useWorkflowSelection } from "../pickers/workflowSelection.ts"
import type { ChatSettingProps } from "./presentation.tsx"

/** Settings → Assistant tools: the default every agent run that inherits uses. */
export function JavaScriptDefaultSection() {
  const { enabled, account, unavailable } = useJavaScriptSettings()
  const action = useAction()
  if (!enabled) return null
  return (
    <Card>
      <CardHeader title="JavaScript" about="The default for new chats, and for older chats you set to follow it." />
      {unavailable !== undefined && <JavaScriptUnavailable reason={unavailable} />}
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

/** Why the default does nothing on this server now; the choice itself stays. */
export function JavaScriptUnavailable({ reason }: { reason: string }) {
  return (
    <Alert tone="warning" title={`${reason}.`}>
      Until an administrator makes it available, agents that use this default call their tools directly.
    </Alert>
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

/** What a chat's tool calls are shown from; null until it's all read. */
function useToolCalls(session: ChatSettingProps["session"]) {
  const { enabled, account, unavailable } = useJavaScriptSettings()
  const { chat, cast } = useSyncExternalStore(session.subscribe, session.snapshot)
  const { doc } = useWorkflowSelection(session)
  if (cast === null || chat === null || account === undefined) return null
  const workshop = chat.kind === "workshop"
  const stages = workshop ? [] : stageOverrides(doc)
  /** A mode of the workshop's own, or of a stage's, can't run now. */
  const refused =
    unavailable !== undefined &&
    (workshop ? asksForJavaScript(cast.javaScript) : stages.some(({ mode }) => asksForJavaScript(mode)))
  return { enabled, account, unavailable, cast, workshop, stages, refused }
}

/** For the Model access row: what can't run in this chat because JavaScript can't, or undefined. */
export function useToolCallsWarning(session: ChatSettingProps["session"]): string | undefined {
  const calls = useToolCalls(session)
  return calls?.refused ? toolCallsSummary(calls).warning : undefined
}

/** The chat's section under Model access, or with `openDetail` a workshop's row that opens it. */
export function JavaScriptSetting({ session, openDetail }: ChatSettingProps) {
  const calls = useToolCalls(session)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const shows = useJavaScriptControl(calls?.enabled ?? false, calls?.refused ?? false, session.id)
  if (calls === null || !shows) return null
  if (openDetail) return <ChatSettingRow detail="access" open={openDetail} {...toolCallsSummary(calls)} />
  const change = async (next: CastChange) => {
    setPending(true)
    const outcome = await session.changeCast(next)
    setPending(false)
    setError(outcome.ok ? null : `The setting wasn’t changed: ${outcome.error.message}`)
  }
  return (
    <JavaScriptControls
      {...calls}
      pending={pending}
      error={error}
      change={(next) => void change(next)}
      functions={calls.workshop && <WorkshopFunctions session={session} />}
    />
  )
}

/** The stages that run with a mode of their own. */
export const stageOverrides = (doc: Pick<WorkflowDoc, "stages"> | null): ReadonlyArray<StageOverride> =>
  (doc?.stages ?? []).flatMap(({ id, name, enabled, javaScript }) =>
    enabled && javaScript !== undefined ? [{ name: name || id, mode: javaScript }] : []
  )

type ChatChoice = Pick<Cast, "javaScript" | "javaScriptFollowsAccount">

/** Why a workshop's own mode can't run here; undefined when it can, or has none. */
const workshopRefusal = (cast: ChatChoice, account: JavaScriptMode | null, unavailable: string | undefined) => {
  const own = resolveWorkshopJavaScript({ available: unavailable === undefined, unavailable, chat: cast, account })
  return own._tag === "Unavailable" ? own.message : undefined
}

/** The stages whose own mode can't run here. */
const refusedStages = (stages: ReadonlyArray<StageOverride>, unavailable: string | undefined) =>
  stages.filter(
    ({ mode }) =>
      resolveStageJavaScript({
        available: unavailable === undefined,
        stage: { javaScript: mode },
        hasTools: true,
        chat: {},
        account: null
      })._tag === "Unavailable"
  )

/** The row's lines: what the chat's agents use, that some stages choose for themselves, and what can't run. */
export const toolCallsSummary = ({
  cast,
  account,
  unavailable,
  workshop,
  stages
}: {
  cast: ChatChoice
  account: JavaScriptMode | null
  unavailable: string | undefined
  workshop: boolean
  stages: ReadonlyArray<StageOverride>
}): { readonly summary: string; readonly warning: string | undefined } => {
  const mode = (workshop ? cast.javaScript : undefined) ?? inheritedHere(cast, account, unavailable).mode
  const own =
    stages.length === 0
      ? ""
      : stages.length === 1
        ? " · 1 stage has its own"
        : ` · ${stages.length} stages have their own`
  const refused = refusedStages(stages, unavailable).length
  return {
    summary: `Tool calls: ${JAVASCRIPT_MODE_LABELS[mode]}${own}`,
    warning:
      workshop && workshopRefusal(cast, account, unavailable) !== undefined
        ? "This workshop can’t reply: JavaScript isn’t available"
        : refused > 0
          ? `${refused} ${refused === 1 ? "stage" : "stages"} can’t run: JavaScript isn’t available`
          : undefined
  }
}

export function JavaScriptControls({
  enabled,
  cast,
  account,
  workshop,
  stages,
  unavailable,
  pending,
  error,
  change,
  functions
}: {
  /** Whether this server has the settings. Without them only a choice that can't run shows, to reset it. */
  enabled: boolean
  cast: ChatChoice
  account: JavaScriptMode | null
  workshop: boolean
  /** The story's stages with a mode of their own, which this chat's choice doesn't reach. */
  stages: ReadonlyArray<StageOverride>
  /** Why scripts can't run on this server; undefined when they can. */
  unavailable: string | undefined
  pending: boolean
  error: string | null
  change: (next: CastChange) => void
  /** A workshop's Functions button, beside its Tool calls. */
  functions?: ReactNode
}) {
  const inherited = inheritedHere(cast, account, unavailable)
  const follows = cast.javaScriptFollowsAccount === true
  const label = JAVASCRIPT_MODE_LABELS[inherited.mode]
  const refusal = workshop ? workshopRefusal(cast, account, unavailable) : undefined
  const refused = refusedStages(stages, unavailable)
  return (
    <section aria-label="JavaScript" className="flex max-w-controls flex-col gap-3 border-t border-border py-3">
      {workshop && (
        <div className="flex min-w-0 flex-wrap items-end gap-2">
          <Field label="Tool calls" about={TOOL_CALLS_ABOUT} className="min-w-48 flex-1">
            <Select<JavaScriptMode | "inherit">
              value={cast.javaScript ?? "inherit"}
              disabled={pending}
              items={inheritedModes(inherited.mode, inheritedHelp(inherited, unavailable))}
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
      {enabled && (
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
            `${workshop ? "Inherit uses" : "Stages with tools inherit"} ${label}${
              inherited.withheld !== undefined
                ? ` instead of ${JAVASCRIPT_MODE_LABELS[inherited.withheld]}, ${inheritedSource(inherited.source)}. ${unavailable}`
                : follows
                  ? ` (${inheritedSource(inherited.source)})`
                  : ""
            }.`
          }
        >
          Follow account default for JavaScript
        </Switch>
      )}
      {workshop && cast.javaScript !== undefined && (
        <p className="text-sm text-muted">
          This workshop doesn’t inherit: Tool calls is set to {JAVASCRIPT_MODE_LABELS[cast.javaScript]}.
        </p>
      )}
      {refusal !== undefined && (
        <Alert tone="warning" title="This workshop can’t reply">
          {refusal}
        </Alert>
      )}
      {stages.length > 0 && (
        <p className="text-sm text-muted">
          Set on the stage instead:{" "}
          {stages.map(({ name, mode }) => `${name} (${JAVASCRIPT_MODE_LABELS[mode]})`).join(", ")}.
        </p>
      )}
      {refused.length > 0 && (
        <Alert tone="warning" title={`${refused.map(({ name }) => name).join(", ")} can’t run`}>
          {unavailable}. In the workflow editor, set Tool calls to Off or Inherit there, or ask an administrator to make
          JavaScript available.
        </Alert>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </section>
  )
}
