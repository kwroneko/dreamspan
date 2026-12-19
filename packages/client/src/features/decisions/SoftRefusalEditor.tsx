import { useDurableText } from "../editor/durable.tsx"
// Reusable editor for soft-refusal detection settings: unified detector picker (System-One
// decision model with confidence slider OR chat-model judge), optional token-length heuristic
// (measured on stripped visible output body only), and quick connection link.
import type { SoftRefusalConfig } from "@dreamspan/shared/refusalRetry.ts"
import { Link } from "@tanstack/react-router"
import { useState } from "react"
import { Switch } from "../../ui/Choice.tsx"
import { Field, Input } from "../../ui/Field.tsx"
import { Slider } from "../../ui/Slider.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { modelValue, parseModelValue, type ModelChoice } from "../chat/modelChoices.ts"
import { ModelSelect } from "../pickers/ModelPicker.tsx"

const NONE = "none"

export function SoftRefusalEditor({
  draftScope,
  value,
  allChoices,
  isSystemOne,
  hasDecisionConnection,
  disabled = false,
  compact = false,
  onChange,
  onNavigate
}: {
  draftScope: string
  value: SoftRefusalConfig
  allChoices: ReadonlyArray<ModelChoice>
  isSystemOne: (val: string | null) => boolean
  hasDecisionConnection: boolean
  disabled?: boolean
  compact?: boolean
  onChange: (next: SoftRefusalConfig) => Promise<boolean>
  onNavigate?: () => void
}) {
  const [draggingThreshold, setDraggingThreshold] = useState<number | null>(null)
  const tokens = useDurableText(`soft-refusal:${draftScope}`, "Maximum tokens", String(value.maxTokens ?? ""))
  const chosenValue = value.detector ? modelValue(value.detector.connection, value.detector.model) : NONE
  const systemOneSelected = isSystemOne(chosenValue === NONE ? null : chosenValue)
  const items: ReadonlyArray<ModelChoice> = [
    {
      value: NONE,
      label: "No model",
      description: "Only provider stop reasons and empty reply bodies trigger retries."
    },
    ...allChoices
  ]

  const commitMaxTokens = () => {
    if (!tokens.ready || tokens.text === String(value.maxTokens ?? "")) return
    const trimmed = tokens.text.trim()
    const maxTokens = trimmed === "" ? null : Number(trimmed)
    if (maxTokens !== null && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 100_000)) {
      void tokens.discard()
      return
    }
    void tokens.commit(async () => maxTokens === value.maxTokens || onChange({ ...value, maxTokens }))
  }

  return (
    <div className={`flex flex-col ${compact ? "gap-2.5" : "gap-3.5"}`}>
      <Switch
        checked={value.enabled}
        disabled={disabled}
        onCheckedChange={(enabled) => onChange({ ...value, enabled })}
        hint="Checks finished replies that did not report a provider refusal stop reason, sending only the visible output body (no thinking or thinking tags)."
      >
        Detect soft refusals
      </Switch>

      {value.enabled && (
        <div className="flex flex-col gap-3">
          <Field
            label="Detector model"
            about="Pick a System-One decision model (e.g. Jev) or any chat model as a refusal judge. Only the reply’s visible output body is sent—thinking and thinking tags are stripped first."
          >
            <ModelSelect
              ariaLabel="Soft-refusal detector model"
              items={items}
              value={chosenValue}
              placeholder="Choose a decision or chat model"
              onValueChange={(next) => onChange({ ...value, detector: next === NONE ? null : parseModelValue(next) })}
            />
          </Field>

          {!hasDecisionConnection && (
            <p className="text-xs text-muted">
              Want a fast decision model like Jev?{" "}
              <Tooltip label="Opens New connection pre-selected for OpenRouter’s Decisions API.">
                <Link
                  to="/settings/connections/new"
                  search={{ kind: "openrouter-decisions" } as never}
                  onClick={onNavigate}
                  className="text-accent underline-offset-4 hover:underline"
                >
                  Add an OpenRouter Decisions connection
                </Link>
              </Tooltip>
              .
            </p>
          )}

          {systemOneSelected && (
            <Slider
              label="Confidence needed"
              about="Minimum probability from the decision model before treating the reply as a refusal."
              value={draggingThreshold ?? value.threshold}
              min={0.5}
              max={1}
              step={0.05}
              valueText={(v) => `${Math.round(v * 100)}%`}
              onValueChange={setDraggingThreshold}
              onValueCommitted={(threshold) => {
                setDraggingThreshold(null)
                onChange({ ...value, threshold })
              }}
            />
          )}

          <Field
            label="Only check replies up to (tokens)"
            about="Optional heuristic: leave blank to check every reply. When set, replies whose visible output exceeds this token count (excluding thinking and configured thinking tags) skip the detector call. Empty visible bodies always count as refusals."
          >
            <Input
              type="text"
              inputMode="numeric"
              aria-label="Maximum visible tokens to check for soft refusals"
              placeholder="Every reply"
              disabled={disabled}
              value={tokens.text}
              readOnly={!tokens.ready}
              onChange={(event) => tokens.setText(event.currentTarget.value)}
              onBlur={commitMaxTokens}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.currentTarget.blur()
                }
              }}
            />
          </Field>
        </div>
      )}
    </div>
  )
}
