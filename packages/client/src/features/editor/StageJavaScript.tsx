// A workflow stage's Tool calls setting (spec/JAVASCRIPT.md §3), and the mode an imported file
// asked for, which does nothing until it's accepted here.
import { JAVASCRIPT_MODE_LABELS, type JavaScriptMode } from "@dreamspan/shared/javaScriptMode.ts"
import type { WorkflowDoc, WorkflowStage } from "@dreamspan/shared/docs/workflow.ts"
import { resolveWorkflowSlots } from "@dreamspan/shared/workflowResolution.ts"
import { useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"
import { useSyncExternalStore } from "react"
import { Button } from "../../ui/Button.tsx"
import { Field } from "../../ui/Field.tsx"
import { Select } from "../../ui/Select.tsx"
import { Alert } from "../../ui/Surface.tsx"
import type { ChatSession } from "../chat/session.ts"
import { noSnapshot, noSubscribe, useRefreshOnContext } from "../pickers/defaults.ts"
import {
  asksForJavaScript,
  inheritedModes,
  stageJavaScript,
  stageTools,
  TOOL_CALLS_ABOUT,
  useJavaScriptControl,
  useJavaScriptSettings
} from "../pickers/javaScript.ts"
import { slotBindingsAtom } from "../pickers/workflowSelection.ts"

type Props = {
  stage: WorkflowStage
  /** The workflow as edited, and the key its own slots' choices are stored under. */
  doc: WorkflowDoc
  workflowKey: string
  disabled: boolean
  session: ChatSession | null | undefined
  /** `accepted`: the file's suggestion is settled, used or not. */
  change: (mode: JavaScriptMode | undefined, accepted?: boolean) => void
}

export function StageJavaScript(props: Props) {
  const { enabled, account, unavailable } = useJavaScriptSettings()
  const { id, javaScript } = props.stage
  const asks = unavailable !== undefined && asksForJavaScript(javaScript)
  const shows = useJavaScriptControl(enabled, asks, `${props.workflowKey}:${id}`)
  return shows && account !== undefined ? (
    <BoundStageJavaScript {...props} enabled={enabled} account={account} unavailable={unavailable} />
  ) : null
}

/** Reads what the stage's slots hold: the story's choices, else the account's as a new chat would. */
function BoundStageJavaScript({
  doc,
  workflowKey,
  session,
  ...props
}: Props & { enabled: boolean } & Pick<Parameters<typeof stageJavaScript>[0], "account" | "unavailable">) {
  const view = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.snapshot ?? noSnapshot)
  const bindings = useAtomValue(slotBindingsAtom)
  useRefreshOnContext(session ?? null, slotBindingsAtom)
  const story = session ? view?.chat?.kind !== "workshop" : false
  const chat = story ? (view?.cast ?? null) : null
  if ((story && chat === null) || AsyncResult.isInitial(bindings)) return null
  const slots = AsyncResult.isSuccess(bindings)
    ? resolveWorkflowSlots({
        workflowKey,
        doc,
        accountBindings: bindings.value,
        chatSlotBindings: { tools: chat?.slotToolBindings ?? {} }
      }).tools
    : null
  return (
    <StageJavaScriptField
      {...props}
      chat={chat}
      tools={stageTools(props.stage, slots, chat && chat.storyReferenceFolder !== undefined)}
    />
  )
}

export function StageJavaScriptField({
  enabled,
  stage,
  tools,
  disabled,
  change,
  account,
  chat,
  unavailable
}: Pick<Props, "stage" | "disabled" | "change"> & {
  /** Whether this server has the settings. Without them only the stage's own choice shows, to reset it. */
  enabled: boolean
} & Pick<Parameters<typeof stageJavaScript>[0], "account" | "chat" | "tools" | "unavailable">) {
  const { javaScript: mode, importedJavaScript: suggested } = stage
  const shown = stageJavaScript({ mode, reply: stage.kind === "reply", tools, chat, account, unavailable })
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
      {enabled && suggested !== undefined && (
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
