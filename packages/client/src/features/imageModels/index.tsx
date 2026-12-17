// Settings → Image models: account default image model + per-connection opt-out for image models
// exposed by existing multi-modal LLM connections (OpenRouter, UnoRouter, OpenAI, Google, etc.)
// alongside dedicated image-only providers (NovelAI, fal.ai).
import { useAtomValue } from "@effect/atom-react"
import type { Connection, ConnectionId, ProviderKindInfo } from "@dreamspan/shared/providers.ts"
import { Link } from "@tanstack/react-router"
import { AsyncResult } from "effect/reactivity"
import { useMemo, useState } from "react"
import { AsyncView, ErrorAlert, useAction } from "../../actions.tsx"
import { routes } from "../../routes.tsx"
import { buttonClass } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Field } from "../../ui/Field.tsx"
import { Badge, Card, CardHeader, EmptyState } from "../../ui/Surface.tsx"
import { Tooltip } from "../../ui/Tooltip.tsx"
import {
  modelListsChanged,
  modelValue,
  parseModelValue,
  useImageModelChoiceList,
  type ModelChoice
} from "../chat/modelChoices.ts"
import { generationDefaultsAtom, providerSetupAtom } from "../connections/data.ts"
import { ModelSelect } from "../pickers/ModelPicker.tsx"
import { useTitle } from "../shell.tsx"

function ImageModelsPage() {
  useTitle("Image models")
  const defaultsResult = useAtomValue(generationDefaultsAtom)
  const defaults = AsyncResult.isSuccess(defaultsResult) ? defaultsResult.value : undefined
  const currentPick = defaults?.imageModel
    ? modelValue(defaults.imageModel.connection, defaults.imageModel.model)
    : null
  const { choices, loaded } = useImageModelChoiceList(true, currentPick)
  const defaultAction = useAction()
  const toggleAction = useAction()
  const [togglingId, setTogglingId] = useState<ConnectionId | null>(null)

  const pickerItems = useMemo<ReadonlyArray<ModelChoice>>(
    () => [
      ...(currentPick && !choices.some((c) => c.value === currentPick)
        ? [{ value: currentPick, label: "Model not found", description: "Its connection or model is disabled or gone" }]
        : []),
      ...choices
    ],
    [choices, currentPick]
  )

  const setDefault = async (pick: string | null) => {
    const imageModel = pick ? parseModelValue(pick) : null
    await defaultAction.run((client) => client("ChangeGenerationDefaults", { change: { imageModel } }), ["settings"])
  }

  const toggleConnectionImages = async (connection: Connection, enabled: boolean) => {
    setTogglingId(connection.id)
    try {
      const nextProviderSettings = { ...connection.providerSettings }
      if (enabled) delete nextProviderSettings.imageModelsDisabled
      else nextProviderSettings.imageModelsDisabled = true
      const result = await toggleAction.run(
        (client) =>
          client("UpdateConnection", {
            connectionId: connection.id,
            expectedRowVersion: connection.rowVersion,
            settings: {
              name: connection.name,
              baseUrl: connection.baseUrl,
              compat: connection.compat,
              cacheTtlS: connection.cacheTtlS,
              maxConcurrent: connection.maxConcurrent,
              presetOverrideRefId: connection.presetOverrideRefId,
              providerSettings: nextProviderSettings
            }
          }),
        ["connections", "models", "settings"]
      )
      if (result.ok) modelListsChanged()
    } finally {
      setTogglingId(null)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader
          center
          title="Image models"
          about="Choose your default image generation model for story tools and manage which connected providers supply image models."
          actions={
            <Tooltip label="Add a dedicated image provider like NovelAI or fal.ai, or manage existing connections.">
              <Link to="/settings/connections/new" className={buttonClass("primary")}>
                Add connection
              </Link>
            </Tooltip>
          }
        />
        <div className="flex flex-col gap-4">
          <Field
            label="Default image model"
            about="Used when the assistant or sidecar calls generate_image without specifying a model. Individual chats and presets can override this."
            description={
              loaded && choices.length === 0
                ? "No image models are currently available. Enable an image-capable connection below or add NovelAI, fal.ai, OpenRouter, OpenAI, or Gemini."
                : undefined
            }
          >
            <ModelSelect
              ariaLabel="Default image model"
              items={pickerItems}
              value={currentPick}
              placeholder={
                loaded
                  ? choices.length > 0
                    ? "Choose a default image model…"
                    : "No image models available"
                  : "Loading image models…"
              }
              onValueChange={(next) => void setDefault(next)}
              {...(currentPick
                ? {
                    clear: {
                      label: "None (auto-select first available)",
                      hint: "Clear your account default image model.",
                      onClear: () => void setDefault(null)
                    }
                  }
                : {})}
            />
          </Field>
          <ErrorAlert error={defaultAction.error} title="Couldn't save default image model" />
        </div>
      </Card>

      <Card>
        <CardHeader
          title="Image model sources"
          about="Connected LLM providers that host image models (such as OpenRouter, UnoRouter, Naga, InferHub, OpenAI, and Gemini) expose their image models automatically. Turn any connection off here to hide its image models without affecting its text models."
        />
        <ErrorAlert error={toggleAction.error} title="Couldn't update image model source" />
        <AsyncView atom={providerSetupAtom} loading="Loading connections…">
          {({ kinds, connections }) => {
            const kindById = new Map<string, ProviderKindInfo>(kinds.map((k) => [k.id as string, k]))
            const relevant = connections.filter((c) => {
              if (c.disabled) return false
              const kind = kindById.get(c.kind)
              return kind?.imageOnly === true || kind?.imageCapable === true
            })
            if (relevant.length === 0) {
              return (
                <EmptyState title="No image-capable connections">
                  <p>
                    Add a dedicated provider like NovelAI or fal.ai, or connect OpenRouter, UnoRouter, OpenAI, or Google
                    Gemini in{" "}
                    <Link to="/settings/connections" className="text-accent underline-offset-4 hover:underline">
                      Connections
                    </Link>
                    .
                  </p>
                </EmptyState>
              )
            }
            return (
              <ul className="flex flex-col divide-y divide-border">
                {relevant.map((connection) => {
                  const kind = kindById.get(connection.kind)
                  const isImageOnly = kind?.imageOnly === true
                  const enabled = connection.providerSettings?.imageModelsDisabled !== true
                  const busy = toggleAction.pending && togglingId === connection.id
                  return (
                    <li
                      key={connection.id}
                      className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                    >
                      <div className="flex min-w-0 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Link
                            to="/settings/connections/$connectionId"
                            params={{ connectionId: connection.id }}
                            className="font-medium text-accent underline-offset-4 hover:underline"
                          >
                            {connection.name}
                          </Link>
                          <Badge>{isImageOnly ? "Dedicated" : "Shared LLM"}</Badge>
                        </div>
                        <p className="text-xs text-muted">
                          {kind?.label ?? connection.kind}
                          {!enabled ? " · Hidden from image pickers" : ""}
                        </p>
                      </div>
                      <Switch
                        checked={enabled}
                        disabled={busy || (toggleAction.pending && togglingId !== connection.id)}
                        onCheckedChange={(next) => void toggleConnectionImages(connection, next)}
                        hint={
                          enabled
                            ? `Hide image models from ${connection.name} in image pickers.`
                            : `Show image models from ${connection.name} in image pickers.`
                        }
                      >
                        Use for image models
                      </Switch>
                    </li>
                  )
                })}
              </ul>
            )
          }}
        </AsyncView>
      </Card>
    </div>
  )
}

export const register = () => {
  routes.register({
    id: "settings.imageModels",
    parent: "settings",
    path: "image-models",
    component: ImageModelsPage,
    nav: {
      label: "Image models",
      description: "Choose your default image generation model and toggle which connections supply image models.",
      order: 16
    }
  })
}
