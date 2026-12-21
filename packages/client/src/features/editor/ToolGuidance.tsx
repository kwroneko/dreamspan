// The preset's own tool guidance (spec/WORKSHOP-PARITY.md D): a prompt outside the order, sent with
// the stage instructions. A preset without it, or with it empty, sends the app's default.
import { TOOL_GUIDANCE_PROMPT, TOOL_GUIDANCE_TEMPLATE, toolGuidance } from "@dreamspan/shared/agentInstructions.ts"
import type { PresetPrompt } from "@dreamspan/shared/docs/preset.ts"
import { newestMessage } from "@dreamspan/shared/presetOrder.ts"
import { Button } from "../../ui/Button.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Card, CardHeader } from "../../ui/Surface.tsx"
import { TextField } from "./controls.tsx"
import { type EditorStore, useValue } from "./store.ts"

const { identifier, label, hint } = TOOL_GUIDANCE_PROMPT
const path = ["prompts", `identifier=${identifier}`]
const prompt: PresetPrompt = {
  ...newestMessage,
  identifier,
  name: label,
  role: "system",
  marker: false,
  content: TOOL_GUIDANCE_TEMPLATE
}

export function ToolGuidance({ store }: { store: EditorStore }) {
  const own = useValue<PresetPrompt | undefined>(store, path)
  return (
    <Card>
      <CardHeader
        title="Tool guidance"
        about="For story replies that use tools. How the reply must be sent is added after it by the app."
      />
      <section data-tool-guidance className="flex flex-col gap-2">
        {own && <TextField store={store} path={[...path, "content"]} label={label} about={hint} rows={4} />}
        {!own?.content.trim() && (
          <div className="flex flex-col items-start gap-2">
            <p className="text-sm text-muted">
              The default is sent, with a line for each special tool the reply has: “{toolGuidance(["any"])}”
            </p>
            <Button
              hint="Puts the default text in this preset, for you to edit."
              onClick={() =>
                own ? store.setValue([...path, "content"], TOOL_GUIDANCE_TEMPLATE) : store.setValue(path, prompt)
              }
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
