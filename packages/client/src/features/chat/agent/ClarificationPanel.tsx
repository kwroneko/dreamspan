import type { Clarification } from "@dreamspan/shared/agent.ts"
import { ErrorAlert, useAction } from "../../../actions.tsx"
import { Button } from "../../../ui/Button.tsx"
import { Field, Textarea } from "../../../ui/Field.tsx"
import { useDurableText } from "../../editor/durable.tsx"
import { UserDraftNotices } from "../../editor/userDraft.tsx"
import type { StepActionProps } from "./stepActions.ts"

export function ClarificationPanel(props: StepActionProps) {
  const { step } = props
  return step.status === "waiting" && step.clarification ? (
    <Question key={step.clarification.id} {...props} prompt={step.clarification} />
  ) : null
}

function Question({ prompt, version, session }: StepActionProps & { prompt: Clarification }) {
  const action = useAction()
  const draft = useDurableText(`clarification:${prompt.id}`, "Answer", "")
  const answer = () =>
    draft.commit(async (text) => {
      const result = await action.run(
        (client) =>
          client("SubmitWorkshopInput", {
            chatId: session.chatId,
            versionId: version.id,
            input: { kind: "answer", id: prompt.id },
            text
          }),
        []
      )
      return result.ok
    })
  return (
    <div
      data-clarification={prompt.id}
      role="group"
      aria-label="Assistant question"
      className="ml-5 flex min-w-0 flex-col gap-2 rounded-md border border-border bg-surface p-3 text-sm"
    >
      <p className="font-medium whitespace-pre-wrap [overflow-wrap:anywhere]">{prompt.question}</p>
      {prompt.choices.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {prompt.choices.map((choice, i) => (
            <Button
              key={i}
              disabled={!draft.ready || action.pending}
              hint="Use this answer. You can edit it before sending."
              onClick={() => draft.setText(choice)}
            >
              <span className="whitespace-normal [overflow-wrap:anywhere]">{choice}</span>
            </Button>
          ))}
        </div>
      )}
      <Field
        label="Your answer"
        description="The assistant will continue after you answer. This grants no permissions."
      >
        <Textarea
          value={draft.text}
          readOnly={!draft.ready || action.pending}
          maxLength={16000}
          rows={2}
          onChange={(event) => draft.setText(event.target.value)}
        />
      </Field>
      <UserDraftNotices draft={draft.draft} />
      <ErrorAlert error={action.error} title="Your answer wasn’t sent" />
      <Button
        variant="primary"
        pending={action.pending}
        disabled={!draft.ready || !draft.text.trim() || action.pending}
        hint="Send your answer and continue this reply."
        onClick={() => void answer()}
      >
        Send answer
      </Button>
    </div>
  )
}
