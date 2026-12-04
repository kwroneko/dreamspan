// Reusable editor for refusal auto-retry enabled toggle, primary retry count, and ordered
// fallback model chain (spec/REFUSAL-RETRY.md). Shared by the composer strip popover,
// Settings → Decisions, and Model settings.
import {
  MAX_REFUSAL_FALLBACKS,
  MAX_REFUSAL_RETRIES,
  type RefusalFallbackEntry,
  type RefusalRetryChain
} from "@dreamspan/shared/refusalRetry.ts"
import { useState } from "react"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field } from "../../ui/Field.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { IconButton, Tooltip } from "../../ui/Tooltip.tsx"
import { modelValue, parseModelValue, type ModelChoice } from "../chat/modelChoices.ts"
import { ModelSelect } from "../pickers/ModelPicker.tsx"

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(n)))

function Stepper({
  label,
  value,
  min,
  max,
  disabled,
  onChange
}: {
  label: string
  value: number
  min: number
  max: number
  disabled?: boolean
  onChange: (next: number) => void
}) {
  return (
    <div className="inline-flex shrink-0 items-center gap-1" role="group" aria-label={label}>
      <IconButton
        label={`Decrease ${label.toLowerCase()}`}
        icon="minus"
        disabled={disabled || value <= min}
        onClick={() => onChange(clamp(value - 1, min, max))}
        className="size-7 border border-border"
      />
      <span className="min-w-7 text-center text-xs font-medium tabular-nums text-text">{value}</span>
      <IconButton
        label={`Increase ${label.toLowerCase()}`}
        icon="plus"
        disabled={disabled || value >= max}
        onClick={() => onChange(clamp(value + 1, min, max))}
        className="size-7 border border-border"
      />
    </div>
  )
}

export function FallbackChainEditor({
  value,
  models,
  disabled = false,
  compact = false,
  onChange
}: {
  value: RefusalRetryChain
  models: ReadonlyArray<ModelChoice>
  disabled?: boolean
  compact?: boolean
  onChange: (next: RefusalRetryChain) => void
}) {
  const [adding, setAdding] = useState(false)
  const used = new Set(value.fallbacks.map((f) => modelValue(f.connection, f.model)))
  const availableToAdd = models.filter((m) => m.value.includes(" ") && !used.has(m.value))

  const updateEntry = (index: number, patch: Partial<RefusalFallbackEntry>) => {
    const next = value.fallbacks.map((entry, i) => (i === index ? { ...entry, ...patch } : entry))
    onChange({ ...value, fallbacks: next })
  }

  const moveEntry = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= value.fallbacks.length) return
    const next = [...value.fallbacks]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved!)
    onChange({ ...value, fallbacks: next })
  }

  const removeEntry = (index: number) => {
    onChange({ ...value, fallbacks: value.fallbacks.filter((_, i) => i !== index) })
  }

  const addFallback = (modelStr: string) => {
    if (!modelStr.includes(" ")) return
    const { connection, model } = parseModelValue(modelStr)
    onChange({
      ...value,
      fallbacks: [...value.fallbacks, { connection, model, attempts: 1 }]
    })
    setAdding(false)
  }

  return (
    <div className={`flex flex-col ${compact ? "gap-2.5" : "gap-3.5"}`}>
      <Switch
        checked={value.enabled}
        disabled={disabled}
        onCheckedChange={(enabled) => onChange({ ...value, enabled })}
        hint={
          value.enabled
            ? "Automatically retries on refusal (as a new swipe in stories, or in-rollout in workshops)."
            : "Turn on to retry automatically whenever a refusal is detected."
        }
      >
        Retry on refusal
      </Switch>

      {value.enabled && (
        <>
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <span className="text-xs font-medium text-text">Retries on current model</span>
              <p className="text-xs text-muted">
                {value.primaryRetries === 0
                  ? "Try once, then fall back immediately."
                  : `Up to ${value.primaryRetries} ${value.primaryRetries === 1 ? "retry" : "retries"} before fallbacks.`}
              </p>
            </div>
            <Stepper
              label="Retries on current model"
              value={value.primaryRetries}
              min={0}
              max={MAX_REFUSAL_RETRIES}
              disabled={disabled}
              onChange={(primaryRetries) => onChange({ ...value, primaryRetries })}
            />
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-text">Fallback models</span>
              {value.fallbacks.length < MAX_REFUSAL_FALLBACKS && availableToAdd.length > 0 && !adding && (
                <Button
                  size="chip"
                  variant="ghost"
                  disabled={disabled}
                  hint="Add a fallback model tried after the current model’s retries are exhausted."
                  onClick={() => setAdding(true)}
                >
                  <Icon name="plus" size={12} />
                  Add fallback
                </Button>
              )}
            </div>

            {value.fallbacks.length === 0 && !adding && (
              <p className="text-xs text-muted">
                None. Retries stay on the current model. Add fallbacks to try other models in order.
              </p>
            )}

            {value.fallbacks.map((entry, index) => {
              const currentVal = modelValue(entry.connection, entry.model)
              const rowModels = models.filter(
                (m) => m.value.includes(" ") && (m.value === currentVal || !used.has(m.value))
              )
              return (
                <div
                  key={`${currentVal}-${index}`}
                  className="flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-surface p-1.5"
                >
                  <span className="w-4 shrink-0 text-center text-xs text-muted tabular-nums">{index + 1}.</span>
                  <div className="min-w-36 flex-1">
                    <ModelSelect
                      ariaLabel={`Fallback model ${index + 1}`}
                      items={rowModels}
                      value={currentVal}
                      placeholder="Model not found"
                      onValueChange={(next) => {
                        const parsed = parseModelValue(next)
                        updateEntry(index, { connection: parsed.connection, model: parsed.model })
                      }}
                    />
                  </div>
                  <Tooltip label="Number of attempts on this fallback model before advancing to the next.">
                    <div className="flex items-center gap-1">
                      <span className="text-xs text-muted">×</span>
                      <Stepper
                        label={`Fallback ${index + 1} attempts`}
                        value={entry.attempts}
                        min={1}
                        max={MAX_REFUSAL_RETRIES}
                        disabled={disabled}
                        onChange={(attempts) => updateEntry(index, { attempts })}
                      />
                    </div>
                  </Tooltip>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <IconButton
                      label={`Move fallback ${index + 1} up`}
                      icon="up"
                      disabled={disabled || index === 0}
                      onClick={() => moveEntry(index, -1)}
                      className="size-7"
                    />
                    <IconButton
                      label={`Move fallback ${index + 1} down`}
                      icon="down"
                      disabled={disabled || index === value.fallbacks.length - 1}
                      onClick={() => moveEntry(index, 1)}
                      className="size-7"
                    />
                    <IconButton
                      label={`Remove fallback ${index + 1}`}
                      icon="close"
                      tone="danger"
                      disabled={disabled}
                      onClick={() => removeEntry(index)}
                      className="size-7"
                    />
                  </div>
                </div>
              )
            })}

            {adding && (
              <div className="flex items-center gap-1.5 rounded-md border border-border bg-surface-raised p-1.5">
                <div className="min-w-0 flex-1">
                  <Field label="Choose fallback model" labelHidden>
                    <ModelSelect
                      ariaLabel="Choose fallback model"
                      items={availableToAdd}
                      value={null}
                      placeholder="Choose a fallback model…"
                      onValueChange={addFallback}
                    />
                  </Field>
                </div>
                <IconButton
                  label="Cancel adding fallback"
                  icon="close"
                  onClick={() => setAdding(false)}
                  className="size-7"
                />
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
