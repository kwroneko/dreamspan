// The preset's own tool guidance (spec/WORKSHOP-PARITY.md D): a prompt outside the order, sent with
// the stage instructions. A preset without it, or with it empty, sends the app's default.
import { TOOL_GUIDANCE_PROMPT, TOOL_GUIDANCE_TEMPLATE, toolGuidance } from "@dreamspan/shared/agentInstructions.ts"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Card, CardHeader } from "../../ui/Surface.tsx"
import { TextField } from "./controls.tsx"
import { type EditorStore, useTextDraft, useValue } from "./store.ts"

const { field, label, hint } = TOOL_GUIDANCE_PROMPT
const path = ["utility_prompts", field]

export function ToolGuidance({ store }: { store: EditorStore }) {
  const draft = useTextDraft(store, path)
  const stored = useValue<string | undefined>(store, path)
  const own = draft ?? stored ?? ""
  const editing = stored !== undefined || draft !== null
  return (
    <Card>
      <CardHeader
        title="Tool guidance"
        about="For story replies that use tools. How the reply must be sent is added after it by the app."
      />
      <section data-tool-guidance className="flex flex-col gap-2">
        {editing && <TextField store={store} path={path} label={label} about={hint} rows={4} />}
        {!own.trim() && (
          <div className="flex flex-col items-start gap-2">
            <p className="text-sm text-muted">
              The default is sent, with a line for each special tool the reply has: “{toolGuidance(["any"])}”
            </p>
            <Button
              hint="Puts the default text in this preset, for you to edit."
              onClick={() => store.setText(path, TOOL_GUIDANCE_TEMPLATE)}
            >
              <Icon name="edit" />
              Edit the default
            </Button>
          </div>
        )}
      </section>
    </Card>
  )
}
