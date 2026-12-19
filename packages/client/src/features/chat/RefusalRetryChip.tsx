// Composer strip control for refusal auto-retry & fallback chains (spec/REFUSAL-RETRY.md).
// Settings are strictly separate between Stories (`rp`) and Workshops (`workshop`). Supports
// an optional per-chat lock, and (when unlocked) an explicit 2-tab scope switcher between the
// kind's default and a per-model override for the currently selected model.
import { useAtomValue } from "@effect/atom-react"
import {
  chainOf,
  DEFAULT_REFUSAL_RETRY_SETTINGS,
  refusalKindOf,
  refusalModelKey,
  resolveEffectiveRefusalRetry,
  type RefusalRetryChain,
  type RefusalRetryKindConfig,
  type RefusalRetrySettings
} from "@dreamspan/shared/refusalRetry.ts"
import { useNavigate } from "@tanstack/react-router"
import { AsyncResult } from "effect/reactivity"
import { useState, useSyncExternalStore } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import { AboutHint } from "../../ui/AboutHint.tsx"
import { Button } from "../../ui/Button.tsx"
import { Switch } from "../../ui/Choice.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Popover } from "../../ui/Popover.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { REFUSAL_RETRY_KEYS, refusalRetryAtom, useRefusalDetectorChoices } from "../decisions/data.ts"
import { FallbackChainEditor } from "../decisions/FallbackChainEditor.tsx"
import { SoftRefusalEditor } from "../decisions/SoftRefusalEditor.tsx"
import { useModelSelection } from "../pickers/modelSelection.ts"
import { PickerLockRow } from "../pickers/PickerParts.tsx"
import { modelValue, parseModelValue } from "./modelChoices.ts"
import { ChipText, chipClass, LoadingChip, PopoverRow } from "./nextReplyStrip.tsx"
import type { ChatSession, ChatView } from "./session.ts"

const noSubscribe = () => () => {}
const noSnapshot = () => null

const chipSummary = (config: RefusalRetryKindConfig): string => {
  if (!config.enabled) return "Retry: off"
  const fb = config.fallbacks.length
  if (fb === 0) return config.primaryRetries > 0 ? `Retry ×${config.primaryRetries}` : "Retry: on"
  if (config.primaryRetries === 0) return `Fallback (${fb})`
  return `Retry ×${config.primaryRetries} + ${fb}`
}

export function RefusalRetryChip({ session, view }: { session: ChatSession | null; view: ChatView }) {
  const [open, setOpen] = useState(false)
  const [scopeTab, setScopeTab] = useState<"default" | "model">("default")
  const navigate = useNavigate()
  const action = useAction()
  const settingsResult = useAtomValue(refusalRetryAtom)
  const modelSelection = useModelSelection(session)
  const liveView = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.snapshot ?? noSnapshot)

  const kind = refusalKindOf((liveView ?? view).chat?.kind)
  const kindLabel = kind === "workshop" ? "Workshops" : "Stories"
  const kindLower = kind === "workshop" ? "workshop" : "story"

  const settings: RefusalRetrySettings = AsyncResult.isSuccess(settingsResult)
    ? settingsResult.value
    : DEFAULT_REFUSAL_RETRY_SETTINGS
  const chatLock = liveView?.cast?.refusalRetry ?? view.cast?.refusalRetry ?? null

  const activeChoice = modelSelection.value ? parseModelValue(modelSelection.value) : null
  const activeModelKey = activeChoice ? refusalModelKey(activeChoice) : null
  const activeModelShort = modelSelection.current
    ? modelSelection.current.label.slice(modelSelection.current.label.indexOf(" · ") + 3)
    : activeChoice
      ? "Current model"
      : null

  const effective = resolveEffectiveRefusalRetry({
    settings,
    kind,
    activeModel: activeChoice,
    chatLock
  })
  const currentDetectorVal = effective.config.softRefusal.detector
    ? modelValue(effective.config.softRefusal.detector.connection, effective.config.softRefusal.detector.model)
    : null
  const detectors = useRefusalDetectorChoices(open, currentDetectorVal)

  if (view.loading || !AsyncResult.isSuccess(settingsResult)) return <LoadingChip label="Refusal retry" />

  const handleOpenChange = (next: boolean) => {
    if (next) {
      setScopeTab(effective.source === "model" ? "model" : "default")
    }
    setOpen(next)
  }

  const saveKindConfig = (config: RefusalRetryKindConfig) =>
    action
      .run(
        (client) => client("SetRefusalRetrySettings", { patch: { _tag: "Kind", kind, config } }),
        [...REFUSAL_RETRY_KEYS]
      )
      .then((result) => result.ok)

  const saveModelOverride = (chain: RefusalRetryChain | null) => {
    if (!activeChoice) return
    void action.run(
      (client) =>
        client("SetRefusalRetrySettings", {
          patch: {
            _tag: "ModelOverride",
            kind,
            connection: activeChoice.connection,
            model: activeChoice.model,
            chain
          }
        }),
      [...REFUSAL_RETRY_KEYS]
    )
  }

  const saveChatLock = (config: RefusalRetryKindConfig | null) => {
    if (!session) return Promise.resolve(false)
    return session.changeCast({ _tag: "RefusalRetry", config }).then((result) => result.ok)
  }

  const modelOverride = activeModelKey ? (settings.modelOverrides[kind][activeModelKey] ?? null) : null
  const locked = chatLock !== null
  const effectiveSourceNote =
    effective.source === "chat"
      ? "Locked for this chat."
      : effective.source === "model" && activeModelShort
        ? `Using ${activeModelShort}’s custom ${kindLower} chain.`
        : `Using ${kindLabel.toLowerCase()} default.`

  const summary = chipSummary(effective.config)
  const hint = (
    <div className="flex flex-col gap-0.5">
      <div className="font-medium">Refusal retry: {effective.config.enabled ? summary : "off"}</div>
      <div>{effectiveSourceNote}</div>
      {effective.config.enabled && (
        <div>
          {effective.config.softRefusal.enabled && effective.config.softRefusal.detector
            ? "Soft-refusal detection on."
            : "Provider refusals & empty replies only."}
        </div>
      )}
    </div>
  )

  return (
    <Popover
      open={open}
      onOpenChange={handleOpenChange}
      title={`Refusal retry (${kindLabel})`}
      wide
      triggerLabel={`Refusal retry: ${summary}. Configure automatic retry and fallback models`}
      hint={hint}
      triggerClassName={chipClass()}
      trigger={
        <>
          {locked && (
            <span role="img" aria-label="Refusal retry locked for this chat">
              <Icon name="lock" size={12} />
            </span>
          )}
          {!locked && effective.source === "model" && (
            <span
              className="size-1.5 shrink-0 rounded-full bg-accent"
              role="img"
              aria-label="Custom fallback override active for current model"
            />
          )}
          <Icon name="regenerate" size={12} className={effective.config.enabled ? "text-accent" : "text-muted"} />
          <ChipText>{summary}</ChipText>
        </>
      }
    >
      <div className="flex min-h-0 flex-col gap-3">
        {session && (
          <PickerLockRow
            checked={locked}
            disabled={false}
            onCheckedChange={(on) => saveChatLock(on ? effective.config : null)}
            hint="This chat keeps its own refusal retry settings when you change defaults elsewhere."
          >
            Lock for this chat
          </PickerLockRow>
        )}

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
          {locked ? (
            <>
              <div className="rounded-md border border-border bg-surface-raised px-2.5 py-1.5 text-xs text-muted">
                Locked for this chat — changes below apply only to this chat.
              </div>
              <FallbackChainEditor
                compact
                value={chainOf(chatLock)}
                models={detectors.chatChoices}
                onChange={(chain) => saveChatLock({ ...chatLock, ...chain })}
              />
              {chatLock.enabled && (
                <div className="border-t border-border pt-2.5">
                  <SoftRefusalEditor
                    compact
                    draftScope={`chat:${session?.id}:${(liveView ?? view).forkId ?? "root"}`}
                    value={chatLock.softRefusal}
                    allChoices={detectors.allChoices}
                    isSystemOne={detectors.isSystemOne}
                    hasDecisionConnection={detectors.hasDecisionConnection}
                    onChange={(softRefusal) => saveChatLock({ ...chatLock, softRefusal })}
                    onNavigate={() => setOpen(false)}
                  />
                </div>
              )}
            </>
          ) : (
            <>
              {activeChoice && activeModelShort && (
                <div className="flex flex-col gap-2">
                  <Segmented
                    label="Refusal retry scope"
                    size="compact"
                    inlineDescription={false}
                    value={scopeTab}
                    onValueChange={setScopeTab}
                    options={[
                      {
                        value: "default",
                        label: `${kindLabel} default`,
                        description: `Default refusal retry & detector for all ${kindLabel.toLowerCase()} chats.`
                      },
                      {
                        value: "model",
                        label: (
                          <span className="inline-flex items-center gap-1.5">
                            <span className="max-w-36 truncate">{activeModelShort}</span>
                            {modelOverride !== null && (
                              <span className="size-1.5 rounded-full bg-accent" aria-hidden="true" />
                            )}
                          </span>
                        ),
                        description: `Optional per-model chain override for ${activeModelShort} in ${kindLabel.toLowerCase()} chats.`
                      }
                    ]}
                  />
                </div>
              )}

              {scopeTab === "model" && activeChoice && activeModelShort ? (
                <div className="flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Switch
                        checked={modelOverride !== null}
                        onCheckedChange={(on) => saveModelOverride(on ? chainOf(settings[kind]) : null)}
                        hint={`Use a custom retry & fallback chain whenever ${activeModelShort} is selected in ${kindLabel.toLowerCase()} chats.`}
                      >
                        Use custom chain for {activeModelShort}
                      </Switch>
                      <AboutHint heading="Per-model fallback override">
                        When on, {activeModelShort} uses its own retry count and fallback chain in{" "}
                        {kindLabel.toLowerCase()} chats instead of the {kindLabel.toLowerCase()} default. Soft-refusal
                        detection still comes from the {kindLabel.toLowerCase()} default.
                      </AboutHint>
                    </div>
                  </div>

                  {modelOverride !== null ? (
                    <>
                      <div className="flex items-center justify-between gap-2 rounded-md border border-accent/30 bg-accent-surface px-2.5 py-1.5 text-xs text-text">
                        <span>
                          Editing custom chain for <strong>{activeModelShort}</strong> ({kindLabel.toLowerCase()}).
                        </span>
                        <Button
                          size="chip"
                          variant="ghost"
                          hint={`Remove ${activeModelShort}’s custom override and inherit the ${kindLabel.toLowerCase()} default.`}
                          onClick={() => saveModelOverride(null)}
                        >
                          Use default
                        </Button>
                      </div>
                      <FallbackChainEditor
                        compact
                        value={modelOverride}
                        models={detectors.chatChoices}
                        onChange={(chain) => saveModelOverride(chain)}
                      />
                    </>
                  ) : (
                    <div className="rounded-md border border-border bg-surface px-2.5 py-2 text-xs text-muted">
                      <p>
                        Inheriting <strong>{kindLabel} default</strong> ({chipSummary(settings[kind])}).
                      </p>
                      <p className="mt-1">
                        Turn on the switch above to give {activeModelShort} its own retry &amp; fallback chain in{" "}
                        {kindLabel.toLowerCase()} chats.
                      </p>
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {modelOverride !== null && activeModelShort && (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-surface-raised px-2.5 py-1.5 text-xs text-muted">
                      <span>
                        Editing {kindLabel} default. <strong>{activeModelShort}</strong> currently uses its own
                        override.
                      </span>
                      <button
                        type="button"
                        onClick={() => setScopeTab("model")}
                        className="shrink-0 font-medium text-accent underline-offset-4 hover:underline"
                      >
                        Edit model
                      </button>
                    </div>
                  )}
                  <FallbackChainEditor
                    compact
                    value={chainOf(settings[kind])}
                    models={detectors.chatChoices}
                    onChange={(chain) => saveKindConfig({ ...settings[kind], ...chain })}
                  />
                  {settings[kind].enabled && (
                    <div className="border-t border-border pt-2.5">
                      <SoftRefusalEditor
                        compact
                        draftScope={kind}
                        value={settings[kind].softRefusal}
                        allChoices={detectors.allChoices}
                        isSystemOne={detectors.isSystemOne}
                        hasDecisionConnection={detectors.hasDecisionConnection}
                        onChange={(softRefusal) => saveKindConfig({ ...settings[kind], softRefusal })}
                        onNavigate={() => setOpen(false)}
                      />
                    </div>
                  )}
                </div>
              )}
            </>
          )}
          <ErrorAlert error={action.error} title="Couldn’t save refusal retry settings" />
        </div>

        <div className="border-t border-border pt-1">
          <PopoverRow
            onClick={() => {
              setOpen(false)
              void navigate({ to: "/settings/decisions" })
            }}
          >
            Decisions &amp; refusal settings…
          </PopoverRow>
        </div>
      </div>
    </Popover>
  )
}
