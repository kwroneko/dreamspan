// Settings → Decisions: centralized configuration for all decision points (next speaker,
// presence, lorebook matching), refusal auto-retry & soft-refusal defaults (separate for
// Stories and Workshops), and summary/ending refusal judge settings (spec/REFUSAL-RETRY.md).
import { useAtomValue } from "@effect/atom-react"
import type { ConnectionDecisions, DecisionPointInfo } from "@dreamspan/shared/decisions.ts"
import type { GenerationDefaults, GenerationDefaultsChange } from "@dreamspan/shared/generation.ts"
import {
  chainOf,
  DEFAULT_REFUSAL_RETRY_SETTINGS,
  type RefusalChatKind,
  type RefusalRetryKindConfig,
  type RefusalRetrySettings
} from "@dreamspan/shared/refusalRetry.ts"
import { Link } from "@tanstack/react-router"
import { AsyncResult } from "effect/reactivity"
import { useEffect, useState } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { buttonClass } from "../../ui/Button.tsx"
import { CenterHeaderContent } from "../../ui/CenterHeader.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field } from "../../ui/Field.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Slider } from "../../ui/Slider.tsx"
import { Card, CardHeader } from "../../ui/Surface.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { modelValue, parseModelValue, type ModelChoice } from "../chat/modelChoices.ts"
import { ModelSelect } from "../pickers/ModelPicker.tsx"
import { useTitle } from "../shell.tsx"
import { pointsAtom, REFUSAL_RETRY_KEYS, refusalRetryAtom, settingsAtom, useRefusalDetectorChoices } from "./data.ts"
import { FallbackChainEditor } from "./FallbackChainEditor.tsx"
import { SoftRefusalEditor } from "./SoftRefusalEditor.tsx"

const NONE = "none"

/** Find the currently active connection/model/threshold assigned to a decision point. */
const activePointAssignment = (
  entries: ReadonlyArray<ConnectionDecisions>,
  point: DecisionPointInfo
): {
  readonly connectionId: ConnectionDecisions["connectionId"]
  readonly modelId: NonNullable<ConnectionDecisions["model"]>
  readonly threshold: number
} | null => {
  for (const entry of entries) {
    if (entry.model === null) continue
    const setting = entry.points[point.id]
    if (setting?.on === true) {
      return { connectionId: entry.connectionId, modelId: entry.model, threshold: setting.threshold }
    }
  }
  return null
}

function DecisionPointRow({
  point,
  assignment,
  choices,
  onChange
}: {
  point: DecisionPointInfo
  assignment: ReturnType<typeof activePointAssignment>
  choices: ReadonlyArray<ModelChoice>
  onChange: (
    next: {
      readonly connectionId: ConnectionDecisions["connectionId"]
      readonly modelId: NonNullable<ConnectionDecisions["model"]>
      readonly threshold: number
    } | null
  ) => void
}) {
  const [dragging, setDragging] = useState<number | null>(null)
  const currentVal = assignment ? modelValue(assignment.connectionId, assignment.modelId) : NONE
  const items: ReadonlyArray<ModelChoice> = [
    { value: NONE, label: "Off", description: "Nothing is sent to a decision model for this point." },
    ...choices
  ]
  return (
    <div className="flex flex-col gap-3 border-t border-border pt-4 first:border-t-0 first:pt-0">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-text">{point.label}</div>
          <p className="text-xs text-muted">{point.description}</p>
        </div>
        <div className="w-full sm:w-72 sm:shrink-0">
          <ModelSelect
            ariaLabel={`${point.label} decision model`}
            items={items}
            value={currentVal}
            placeholder="Off"
            onValueChange={(next) => {
              if (next === NONE) return onChange(null)
              const parsed = parseModelValue(next)
              onChange({
                connectionId: parsed.connection,
                modelId: parsed.model,
                threshold: assignment?.threshold ?? point.defaultThreshold
              })
            }}
          />
        </div>
      </div>
      {assignment && (
        <div className="sm:pl-4">
          <Slider
            label="Confidence needed"
            about="How sure the decision model must be before its answer is used. Below this threshold, the app falls back to its built-in rule."
            value={dragging ?? assignment.threshold}
            min={0.5}
            max={1}
            step={0.05}
            valueText={(v) => `${Math.round(v * 100)}%`}
            onValueChange={setDragging}
            onValueCommitted={(threshold) => {
              setDragging(null)
              onChange({ ...assignment, threshold })
            }}
          />
        </div>
      )}
    </div>
  )
}

export function DecisionsPage() {
  useTitle("Decisions")
  const points = useAtomValue(pointsAtom)
  const decisionSettings = useAtomValue(settingsAtom)
  const refusalResult = useAtomValue(refusalRetryAtom)
  const action = useAction()
  const [kindTab, setKindTab] = useState<RefusalChatKind>("rp")
  const [genDefaults, setGenDefaults] = useState<GenerationDefaults | null>(null)

  const refusalSettings: RefusalRetrySettings = AsyncResult.isSuccess(refusalResult)
    ? refusalResult.value
    : DEFAULT_REFUSAL_RETRY_SETTINGS
  const activeKindConfig = refusalSettings[kindTab]
  const currentDetectorVal = activeKindConfig.softRefusal.detector
    ? modelValue(activeKindConfig.softRefusal.detector.connection, activeKindConfig.softRefusal.detector.model)
    : null
  const detectors = useRefusalDetectorChoices(true, currentDetectorVal)

  useEffect(() => {
    let live = true
    void action
      .run((client) => client("GetGenerationDefaults", undefined))
      .then((res) => {
        if (live && res.ok) setGenDefaults(res.value)
      })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const saveDecisionPoint = (
    pointId: string,
    assignment: {
      readonly connectionId: ConnectionDecisions["connectionId"]
      readonly modelId: NonNullable<ConnectionDecisions["model"]>
      readonly threshold: number
    } | null
  ) => void action.run((client) => client("SetDecisionPoint", { pointId, assignment }), ["decisions"])

  const saveRefusalKind = (kind: RefusalChatKind, config: RefusalRetryKindConfig) =>
    action
      .run(
        (client) => client("SetRefusalRetrySettings", { patch: { _tag: "Kind", kind, config } }),
        [...REFUSAL_RETRY_KEYS]
      )
      .then((result) => result.ok)

  const saveGenDefaults = (change: GenerationDefaultsChange) =>
    void action
      .run((client) => client("ChangeGenerationDefaults", { change }), ["settings"])
      .then((res) => {
        if (res.ok) setGenDefaults(res.value)
      })

  const judgeChoice = genDefaults?.judge ? modelValue(genDefaults.judge.connection, genDefaults.judge.model) : NONE
  const judgeItems: ReadonlyArray<ModelChoice> = [
    { value: NONE, label: "No model", description: "Only provider-reported refusals are caught." },
    ...detectors.allChoices
  ]

  return (
    <div className="flex flex-col gap-6">
      <CenterHeaderContent>
        <h1 className="text-base font-semibold">Decisions</h1>
      </CenterHeaderContent>

      <Card>
        <CardHeader
          title="Decision models"
          about="Assign a fast System-One decision model (such as Jev, Liquid, or Clef) to each decision point. Nothing is sent until a point has a model chosen."
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Tooltip label="Create a connection to OpenRouter’s Decisions API with live model list and pricing.">
                <Link
                  to="/settings/connections/new"
                  search={{ kind: "openrouter-decisions" } as never}
                  className={buttonClass("secondary")}
                >
                  Add OpenRouter Decisions
                </Link>
              </Tooltip>
              <Tooltip label="Create a custom System-One decision connection (TypeSafe, Cloudflare Workers AI, or self-hosted).">
                <Link
                  to="/settings/connections/new"
                  search={{ kind: "system-one" } as never}
                  className={buttonClass("ghost")}
                >
                  Add custom System-One
                </Link>
              </Tooltip>
            </div>
          }
        />

        {!detectors.hasDecisionConnection && detectors.loaded && (
          <p className="mb-4 rounded-md border border-border bg-surface-raised px-3 py-2 text-sm text-muted">
            No decision connection is set up yet. Add an OpenRouter Decisions connection (reusing your OpenRouter key
            for live models and pricing) or any custom System-One endpoint above.
          </p>
        )}

        <div className="flex flex-col gap-4">
          {AsyncResult.isSuccess(points) && AsyncResult.isSuccess(decisionSettings) ? (
            points.value.map((point) => (
              <DecisionPointRow
                key={point.id}
                point={point}
                assignment={activePointAssignment(decisionSettings.value, point)}
                choices={detectors.decisionChoices}
                onChange={(assignment) => saveDecisionPoint(point.id, assignment)}
              />
            ))
          ) : (
            <p className="text-sm text-muted">Loading decision points…</p>
          )}
        </div>
      </Card>

      <Card>
        <CardHeader
          title="Refusal auto-retry & detection"
          about="Automatically retry refused replies and fall back through an ordered list of models. Stories (roleplay) and Workshops are always configured separately."
        />
        <div className="flex flex-col gap-4">
          <Segmented
            label="Chat kind for refusal retry defaults"
            value={kindTab}
            onValueChange={setKindTab}
            options={[
              {
                value: "rp",
                label: "Stories (roleplay)",
                description: "Refusals create a new swipe; retries and fallback chains apply to that turn only."
              },
              {
                value: "workshop",
                label: "Workshops",
                description:
                  "Hard refusals retry in-rollout; soft refusals discard & fork back to the last irreversible tool call or delivered message."
              }
            ]}
          />

          <FallbackChainEditor
            value={chainOf(activeKindConfig)}
            models={detectors.chatChoices}
            onChange={(chain) => saveRefusalKind(kindTab, { ...activeKindConfig, ...chain })}
          />

          <div className="border-t border-border pt-4">
            <SoftRefusalEditor
              draftScope={kindTab}
              value={activeKindConfig.softRefusal}
              allChoices={detectors.allChoices}
              isSystemOne={detectors.isSystemOne}
              hasDecisionConnection={detectors.hasDecisionConnection}
              onChange={(softRefusal) => saveRefusalKind(kindTab, { ...activeKindConfig, softRefusal })}
            />
          </div>
        </div>
      </Card>

      <Card>
        <CardHeader
          title="Summaries & unsent endings"
          about="Refusal judge used for background summaries and agentic runs that end without sending a reply."
        />
        <div className="flex flex-col gap-4">
          <Field
            label="Refusal judge"
            about="Accepts either a System-One decision model or any chat model. None catches only provider-reported refusals."
          >
            <ModelSelect
              ariaLabel="Summaries refusal judge"
              items={judgeItems}
              value={genDefaults ? judgeChoice : null}
              placeholder="No model"
              onValueChange={(val) => saveGenDefaults({ judge: val === NONE ? null : parseModelValue(val) })}
            />
          </Field>
          <Switch
            checked={genDefaults?.judgeEndings === true}
            disabled={!genDefaults?.judge}
            onCheckedChange={(judgeEndings) => saveGenDefaults({ judgeEndings })}
            hint={
              genDefaults?.judge
                ? "When an agent reply ends without sending a message, the judge checks what it wrote instead."
                : "Choose a refusal judge first."
            }
          >
            Also check replies that were never sent
          </Switch>
        </div>
      </Card>

      <ErrorAlert error={action.error} title="Couldn’t save decision settings" />
    </div>
  )
}
