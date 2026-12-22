// A workflow stage's Tool calls setting (spec/JAVASCRIPT.md §3), and the mode an imported file
// asked for, which does nothing until it's accepted here.
import { JAVASCRIPT_MODE_LABELS, type JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import type { WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { useSyncExternalStore } from "react"
import { Button } from "../../ui/Button.tsx"
import { Field } from "../../ui/Field.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert } from "../../ui/Surface.tsx"
import type { ChatSession } from "../chat/session.ts"
import { noSnapshot, noSubscribe } from "../pickers/defaults.ts"
import { inheritedModes, stageJavaScript, TOOL_CALLS_ABOUT, useJavaScriptSettings } from "../pickers/javaScript.ts"

type Props = {
  stage: WorkflowStage
  hasTools: boolean
  disabled: boolean
  session: ChatSession | null | undefined
  /** `accepted`: the file's suggestion is settled, used or not. */
  change: (mode: JavaScriptMode | undefined, accepted?: boolean) => void
}

export function StageJavaScript(props: Props) {
  const { enabled, account } = useJavaScriptSettings()
  const { session } = props
  const view = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.snapshot ?? noSnapshot)
  if (!enabled || account === undefined) return null
  return (
    <StageJavaScriptField
      {...props}
      account={account}
      chat={view?.chat?.kind === "workshop" ? null : (view?.cast ?? null)}
    />
  )
}

export function StageJavaScriptField({
  stage,
  hasTools,
  disabled,
  change,
  account,
  chat
}: Omit<Props, "session"> & Pick<Parameters<typeof stageJavaScript>[0], "account" | "chat">) {
  const { javaScript: mode, importedJavaScript: suggested } = stage
  const shown = stageJavaScript({ mode, reply: stage.kind === "reply", hasTools, chat, account })
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Field
        label="Tool calls"
        about={TOOL_CALLS_ABOUT}
        description={shown.warn ? <span className="text-warning">{shown.note}</span> : shown.note}
      >
        <Select<JavaScriptMode | "inherit">
          disabled={disabled}
          value={mode ?? "inherit"}
          items={inheritedModes(shown.inherited, shown.inheritHelp)}
          onValueChange={(value) => change(value === "inherit" ? undefined : value)}
        />
      </Field>
      {suggested !== undefined && (
        <Alert
          title={`The imported file asked for ${JAVASCRIPT_MODE_LABELS[suggested]}`}
          actions={
            !disabled && (
              <>
                <Button
                  size="chip"
                  hint={`Sets this stage’s tool calls to ${JAVASCRIPT_MODE_LABELS[suggested]}.`}
                  onClick={() => change(suggested, true)}
                >
                  Use it
                </Button>
                <Button
                  size="chip"
                  variant="ghost"
                  hint="Keeps this stage’s current setting and removes the file’s suggestion."
                  onClick={() => change(mode, true)}
                >
                  Dismiss
                </Button>
              </>
            )
          }
        >
          It isn’t used unless you accept it.
        </Alert>
      )}
    </div>
  )
}
