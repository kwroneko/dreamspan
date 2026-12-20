// Thinking preservation controls, sidebar Thinking Health (with actionable dismissable CTA for
// unverified/ambiguous models), quiet-when-healthy composer warning chip, account defaults,
// persisted between-turn reminder notices, and cross-provider handoff dividers
// (spec/THINKING-PRESERVATION.md §4.2, §5.4, §6.2, §7).
import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import type { ChatId } from "@dreamspan/shared/chat.ts"
import type { ModelPatches } from "@dreamspan/shared/modelPatch.ts"
import type { ThinkingHealth } from "@dreamspan/shared/thinkingSends.ts"
import {
  RP_THINKING_BUILTIN,
  THINKING_BINDING_HELP,
  WORKSHOP_THINKING_BUILTIN,
  type ContinuityMode,
  type ContextDiscipline,
  type DirectionMode,
  type ThinkingPreservationChange,
  type ThinkingPreservationMode,
  type TurnReminder
} from "@dreamspan/shared/thinkingPreservation.ts"
import { useEffect, useState, useSyncExternalStore } from "react"
import { useAction } from "../../actions.tsx"
import type { AppError } from "../../errors.ts"
import { Button } from "../../ui/Button.tsx"
import { Field, Fieldset, Input } from "../../ui/Field.tsx"
import { Popover } from "../../ui/Popover.tsx"
import { Segmented } from "../../ui/Segmented.tsx"
import { Alert, Card, CardHeader, Disclosure } from "../../ui/Surface.tsx"
import { showToast } from "../../ui/Toast.tsx"
import { useOpenPlace } from "../editor/durable.tsx"
import type { SummaryDefaultsProps } from "./ChatDefaults.tsx"
import { chipClass } from "./nextReplyStrip.tsx"
import type { ChatSession, ChatView } from "./session.ts"
import {
  timelineInputsChanged,
  type TimelineContext,
  type TimelineRow,
  type TimelineTransform
} from "./timelineContributions.tsx"

const DISMISS_PREFIX = "dreamspan.dismissThinkingBinding:"

const isBindingNoticeDismissed = (modelId: string | null) => {
  if (!modelId) return true
  try {
    return localStorage.getItem(DISMISS_PREFIX + modelId) === "1"
  } catch {
    return false
  }
}

const dismissBindingNotice = (modelId: string) => {
  try {
    localStorage.setItem(DISMISS_PREFIX + modelId, "1")
  } catch {
    /* ignore storage failures */
  }
}

function BindingHelpPopover({ trigger = "What’s this?" }: { trigger?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      title={THINKING_BINDING_HELP.title}
      trigger={trigger}
      triggerLabel="Explain prefix-locked thinking"
      triggerClassName="rounded-sm text-xs text-accent underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"
    >
      <div className="flex max-w-sm flex-col gap-2.5 text-sm text-text">
        <p>{THINKING_BINDING_HELP.summary}</p>
        <div>
          <p className="font-medium">Known prefix-locked models</p>
          <ul className="mt-1 list-disc pl-4 text-xs text-muted">
            {THINKING_BINDING_HELP.knownLocked.map((ex) => (
              <li key={ex}>{ex}</li>
            ))}
          </ul>
        </div>
        <div>
          <p className="font-medium">Known unrestricted models</p>
          <ul className="mt-1 list-disc pl-4 text-xs text-muted">
            {THINKING_BINDING_HELP.knownUnrestricted.map((ex) => (
              <li key={ex}>{ex}</li>
            ))}
          </ul>
        </div>
        <p className="text-xs text-muted">{THINKING_BINDING_HELP.ambiguousNote}</p>
      </div>
    </Popover>
  )
}

/**
 * Sidebar Thinking preservation & Thinking Health section in `This chat`.
 * Also synchronizes between-turn persisted `turn_reminders` into the timeline store.
 */
export function ThinkingPreservationSection({ session }: { session: ChatSession }) {
  const view = useSyncExternalStore(session.subscribe, session.snapshot)
  const isWorkshop = chatKinds.get(view.chat?.kind ?? "")?.summaryTranscript === true
  const health = view.history?.thinking?.health ?? null
  const [open, setOpen] = useOpenPlace(`thinking-preservation:${session.id}`)
  const [error, setError] = useState<AppError | null>(null)
  const [busy, setBusy] = useState(false)
  const [dismissedId, setDismissedId] = useState<string | null>(null)
  const editModelAction = useAction()

  const mode: ThinkingPreservationMode =
    health?.mode ?? (isWorkshop ? WORKSHOP_THINKING_BUILTIN.mode : RP_THINKING_BUILTIN.mode)
  const lastN = health?.lastN ?? (isWorkshop ? WORKSHOP_THINKING_BUILTIN.lastN : RP_THINKING_BUILTIN.lastN)
  const continuity: ContinuityMode =
    health?.continuity ?? (isWorkshop ? WORKSHOP_THINKING_BUILTIN.continuity : RP_THINKING_BUILTIN.continuity)
  const contextMode: ContextDiscipline =
    health?.contextMode ?? (isWorkshop ? WORKSHOP_THINKING_BUILTIN.contextMode : RP_THINKING_BUILTIN.contextMode)
  const direction: DirectionMode =
    health?.direction ?? (isWorkshop ? WORKSHOP_THINKING_BUILTIN.direction : RP_THINKING_BUILTIN.direction)
  const [lastNText, setLastNText] = useState(String(lastN))
  useEffect(() => {
    setLastNText(String(lastN))
  }, [lastN])

  const write = async (change: ThinkingPreservationChange) => {
    setBusy(true)
    setError(null)
    const result = await session.call((client) =>
      client("ChangeThinkingSettings", {
        chatId: session.id,
        forkId: view.forkId,
        change
      })
    )
    setBusy(false)
    if (!result.ok) {
      setError(result.error)
      return
    }
    void session.ensureNextContext()
  }

  const markModelBinding = async (binding: "unbound" | "prefix_bound") => {
    const modelId = health?.modelId
    if (!modelId) return
    const result = await editModelAction.run(
      (client) =>
        client("EditModels", {
          patches: [
            {
              modelIds: [modelId],
              paths: [["thinkingBinding"]],
              values: { thinkingBinding: binding }
            }
          ] as unknown as ModelPatches
        }),
      ["models"]
    )
    if (!result.ok) {
      setError(result.error)
      return
    }
    showToast({
      title: binding === "unbound" ? "Marked as unrestricted" : "Confirmed prefix-locked",
      description: `Saved for ${health.modelKey ?? "this model"}.`
    })
    void session.ensureNextContext()
  }

  const showAmbiguousNotice =
    health !== null &&
    health.mode !== "off" &&
    health.bindingSource === "unknown" &&
    health.modelId !== null &&
    dismissedId !== health.modelId &&
    !isBindingNoticeDismissed(health.modelId)

  const otherBlockers = (health?.blockers ?? []).filter((b) => b.code !== "ambiguous_binding")

  return (
    <Disclosure title="Thinking & context" open={open} onOpenChange={setOpen}>
      <section aria-label="Thinking preservation" className="flex flex-col gap-4">
        <Fieldset
          legend="Preserve thinking across turns"
          about="Send prior replies' provider reasoning back to the model across turns when supported."
        >
          <Segmented
            label="Preserve thinking across turns"
            value={mode}
            onValueChange={(next) => {
              if (!busy) {
                void write(next === "last_n" && lastN < 1 ? { mode: next, lastN: 5 } : { mode: next })
              }
            }}
            options={[
              { value: "off", label: "Off" },
              { value: "last_n", label: "Last N" },
              { value: "all", label: "All turns" }
            ]}
          />
          {mode === "last_n" && (
            <Field label="Number of recent replies">
              <Input
                type="number"
                min={1}
                max={200}
                value={lastNText}
                disabled={busy}
                onChange={(e) => setLastNText(e.target.value)}
                onBlur={() => {
                  const parsed = Math.max(1, Math.min(200, Math.floor(Number(lastNText) || 1)))
                  setLastNText(String(parsed))
                  if (parsed !== lastN) void write({ lastN: parsed })
                }}
              />
            </Field>
          )}
        </Fieldset>

        {!isWorkshop && (
          <>
            <Fieldset
              legend="Context discipline"
              about="Constructed (ST) rebuilds context each turn with classic sliding notes and lorebooks. Append-Only keeps earlier turns byte-stable so frontier models retain signed thinking and KV cache."
            >
              <Segmented
                label="Context discipline"
                value={contextMode}
                onValueChange={(next) => {
                  if (!busy) void write({ contextMode: next })
                }}
                options={[
                  { value: "constructed", label: "Constructed (ST)" },
                  { value: "append_only", label: "Append-Only" }
                ]}
              />
            </Fieldset>
            <Fieldset
              legend="Tool continuity"
              about="Per-turn reset keeps story prose only between turns. Persistent preserves tool calls and results across turns."
            >
              <Segmented
                label="Tool continuity"
                value={continuity}
                onValueChange={(next) => {
                  if (!busy) void write({ continuity: next })
                }}
                options={[
                  { value: "per_turn", label: "Per-turn reset" },
                  { value: "persistent", label: "Persistent" }
                ]}
              />
            </Fieldset>
            {contextMode === "constructed" && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="ghost"
                  disabled={busy}
                  hint="Switches this chat to Append-Only context with Persistent tools and All-turns thinking preservation."
                  onClick={() =>
                    void write({
                      contextMode: "append_only",
                      continuity: "persistent",
                      mode: "all"
                    })
                  }
                >
                  Enable Append-Only RP
                </Button>
              </div>
            )}
          </>
        )}

        <Fieldset
          legend="One-turn direction"
          about="Ephemeral keeps one-turn direction out of permanent history (drops only that turn's thinking on prefix-locked models). Keep in history persists it inline so that turn's thinking stays valid."
        >
          <Segmented
            label="One-turn direction"
            value={direction}
            onValueChange={(next) => {
              if (!busy) void write({ direction: next })
            }}
            options={[
              { value: "ephemeral", label: "Ephemeral" },
              { value: "persisted", label: "Keep in history" }
            ]}
          />
        </Fieldset>

        {health && (
          <div className="flex flex-col gap-2.5 rounded-md border border-border bg-surface p-3 text-sm">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-text">Thinking health</span>
              <BindingHelpPopover />
            </div>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
              <dt className="text-muted">Preserved</dt>
              <dd className="text-text">
                {health.mode === "off"
                  ? "Off"
                  : health.totalCount === 0
                    ? "Ready (no thinking yet)"
                    : `${health.preservedCount} / ${health.totalCount} ${health.totalCount === 1 ? "turn" : "turns"}`}
              </dd>
              <dt className="text-muted">Prefix rule</dt>
              <dd className="text-text">
                {health.binding === "prefix_bound" ? "Prefix-locked" : "Unrestricted"}
                <span className="ml-1 text-muted">
                  ({health.bindingSource === "unknown" ? "assumed" : health.bindingSource})
                </span>
              </dd>
              {health.compactionActive !== "none" && (
                <>
                  <dt className="text-muted">Compaction</dt>
                  <dd className="text-text">
                    {health.compactionActive === "native"
                      ? "Provider native"
                      : health.compactionActive === "degraded"
                        ? "Handoff (readable)"
                        : "LCM"}
                  </dd>
                </>
              )}
            </dl>
            {health.compactionNote && <p className="text-xs text-muted">{health.compactionNote}</p>}

            {showAmbiguousNotice && (
              <Alert tone="neutral">
                <div className="flex flex-col gap-2">
                  <p className="text-xs">
                    Dreamspan hasn’t verified whether{" "}
                    <span className="font-medium">{health.modelKey ?? "this model"}</span> enforces prefix-locked
                    thinking and is assuming it does to avoid dropped signatures.
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      variant="primary"
                      className="h-7 px-2 text-xs"
                      disabled={editModelAction.pending}
                      onClick={() => void markModelBinding("unbound")}
                    >
                      Mark as unrestricted
                    </Button>
                    <Button
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      disabled={editModelAction.pending}
                      onClick={() => void markModelBinding("prefix_bound")}
                    >
                      Confirm prefix-locked
                    </Button>
                    <BindingHelpPopover />
                    <Button
                      variant="ghost"
                      className="ml-auto h-7 px-2 text-xs text-muted"
                      onClick={() => {
                        if (health.modelId) {
                          dismissBindingNotice(health.modelId)
                          setDismissedId(health.modelId)
                        }
                      }}
                    >
                      Dismiss
                    </Button>
                  </div>
                </div>
              </Alert>
            )}

            {otherBlockers.length > 0 && (
              <ul aria-label="Thinking health notes" className="flex flex-col gap-1.5">
                {otherBlockers.map((blocker, idx) => (
                  <li
                    key={`${blocker.code}-${idx}`}
                    className={`rounded-sm border px-2 py-1.5 text-xs ${
                      blocker.severity === "error"
                        ? "border-danger/40 bg-danger/5 text-danger"
                        : blocker.severity === "warning"
                          ? "border-warning/40 bg-warning/5 text-warning"
                          : "border-border bg-surface-raised text-muted"
                    }`}
                  >
                    {blocker.message}
                  </li>
                ))}
              </ul>
            )}

            {health.stages && health.stages.length > 1 && (
              <div className="mt-1 flex flex-col gap-1 border-t border-border pt-2">
                <span className="text-xs font-medium text-muted">Workflow stages</span>
                <ul className="flex flex-col gap-1">
                  {health.stages.map((st) => (
                    <li
                      key={st.stageId}
                      className="flex items-start justify-between gap-2 text-xs"
                    >
                      <span className="min-w-0 truncate font-medium text-text">{st.stageName}</span>
                      <span className={st.healthy ? "shrink-0 text-muted" : "shrink-0 text-warning"}>
                        {st.mode === "off"
                          ? "Off"
                          : `${st.continuity === "persistent" ? "Persistent" : "Per-turn"} · ${
                              st.contextMode === "append_only" ? "Append-Only" : "Constructed"
                            }`}
                        {st.note ? ` — ${st.note}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {error && (
          <p role="alert" className="text-sm text-danger">
            {error.message}
          </p>
        )}
      </section>
    </Disclosure>
  )
}

/**
 * Compact warning chip placed beside `CacheChip` in the next-reply strip.
 * Quiet when healthy (returns `null` unless Thinking Health has active warnings/errors).
 */
export function ThinkingHealthChip({ view }: { view: ChatView }) {
  const [open, setOpen] = useState(false)
  const health: ThinkingHealth | undefined = view.history?.thinking?.health
  if (!health || health.mode === "off") return null
  const warnings = health.blockers.filter((b) => b.severity === "warning" || b.severity === "error")
  if (warnings.length === 0) return null
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      title="Thinking health"
      trigger={
        <span className="inline-flex items-center gap-1">
          <span>Thinking</span>
          <span>
            ({warnings.length} {warnings.length === 1 ? "issue" : "issues"})
          </span>
        </span>
      }
      triggerLabel={`Thinking health: ${warnings.length} ${warnings.length === 1 ? "issue" : "issues"}`}
      triggerClassName={chipClass("warning")}
    >
      <div className="flex max-w-sm flex-col gap-2 text-sm">
        <p className="text-xs text-muted">
          {health.totalCount > 0
            ? `${health.preservedCount} of ${health.totalCount} turns will send thinking to ${health.modelKey ?? "this model"}.`
            : `Model: ${health.modelKey ?? "none"} (${health.binding === "prefix_bound" ? "prefix-locked" : "unrestricted"}).`}
        </p>
        <ul className="flex flex-col gap-1.5">
          {warnings.map((w, i) => (
            <li key={`${w.code}-${i}`} className="rounded-sm border border-warning/40 bg-warning/5 px-2 py-1.5 text-xs text-warning">
              {w.message}
            </li>
          ))}
        </ul>
      </div>
    </Popover>
  )
}

/** Global defaults for Thinking preservation & context discipline (Settings → Chats). */
export function ThinkingDefaultsSection({ defaults, change, pending }: SummaryDefaultsProps) {
  const rp = defaults?.thinkingDefaults?.rp
  const ws = defaults?.thinkingDefaults?.workshop
  const rpMode = rp?.mode ?? RP_THINKING_BUILTIN.mode
  const rpLastN = rp?.lastN ?? RP_THINKING_BUILTIN.lastN
  const rpContext = rp?.contextMode ?? RP_THINKING_BUILTIN.contextMode
  const rpContinuity = rp?.continuity ?? RP_THINKING_BUILTIN.continuity
  const rpDirection = rp?.direction ?? RP_THINKING_BUILTIN.direction
  const wsMode = ws?.mode ?? WORKSHOP_THINKING_BUILTIN.mode
  const wsLastN = ws?.lastN ?? WORKSHOP_THINKING_BUILTIN.lastN
  const wsDirection = ws?.direction ?? WORKSHOP_THINKING_BUILTIN.direction
  const [rpLastNText, setRpLastNText] = useState(String(Math.max(1, rpLastN || 5)))
  const [wsLastNText, setWsLastNText] = useState(String(Math.max(1, wsLastN || 5)))

  useEffect(() => {
    setRpLastNText(String(Math.max(1, rpLastN || 5)))
  }, [rpLastN])

  useEffect(() => {
    setWsLastNText(String(Math.max(1, wsLastN || 5)))
  }, [wsLastN])

  const updateRp = (patch: ThinkingPreservationChange) =>
    void change({
      thinkingDefaults: {
        ...defaults?.thinkingDefaults,
        rp: {
          ...rp,
          ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))
        }
      }
    })

  const updateWs = (patch: ThinkingPreservationChange) =>
    void change({
      thinkingDefaults: {
        ...defaults?.thinkingDefaults,
        workshop: {
          ...ws,
          ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))
        }
      }
    })

  return (
    <Card>
      <CardHeader title="Thinking preservation" />
      <div className="flex flex-col gap-6">
        <section aria-label="Roleplay thinking defaults" className="flex flex-col gap-3">
          <h3 className="text-sm font-medium text-text">New roleplay chats</h3>
          <Fieldset legend="Preserve thinking across turns">
            <Segmented
              label="New roleplay thinking mode"
              value={rpMode}
              onValueChange={(mode) => {
                if (defaults && !pending) {
                  updateRp(mode === "last_n" && rpLastN < 1 ? { mode, lastN: 5 } : { mode })
                }
              }}
              options={[
                { value: "off", label: "Off" },
                { value: "last_n", label: "Last N" },
                { value: "all", label: "All turns" }
              ]}
            />
            {rpMode === "last_n" && (
              <Field label="Number of recent replies">
                <Input
                  type="number"
                  min={1}
                  max={200}
                  value={rpLastNText}
                  disabled={!defaults || pending}
                  onChange={(e) => setRpLastNText(e.target.value)}
                  onBlur={() => {
                    const parsed = Math.max(1, Math.min(200, Math.floor(Number(rpLastNText) || 5)))
                    setRpLastNText(String(parsed))
                    if (defaults && !pending && parsed !== rpLastN) updateRp({ lastN: parsed })
                  }}
                />
              </Field>
            )}
          </Fieldset>
          <Fieldset legend="Context discipline">
            <Segmented
              label="New roleplay context discipline"
              value={rpContext}
              onValueChange={(contextMode) => {
                if (defaults && !pending) updateRp({ contextMode })
              }}
              options={[
                { value: "constructed", label: "Constructed (ST)" },
                { value: "append_only", label: "Append-Only" }
              ]}
            />
          </Fieldset>
          <Fieldset legend="Tool continuity">
            <Segmented
              label="New roleplay tool continuity"
              value={rpContinuity}
              onValueChange={(continuity) => {
                if (defaults && !pending) updateRp({ continuity })
              }}
              options={[
                { value: "per_turn", label: "Per-turn reset" },
                { value: "persistent", label: "Persistent" }
              ]}
            />
          </Fieldset>
          <Fieldset legend="One-turn direction">
            <Segmented
              label="New roleplay direction mode"
              value={rpDirection}
              onValueChange={(direction) => {
                if (defaults && !pending) updateRp({ direction })
              }}
              options={[
                { value: "ephemeral", label: "Ephemeral" },
                { value: "persisted", label: "Keep in history" }
              ]}
            />
          </Fieldset>
        </section>

        <section aria-label="Workshop thinking defaults" className="flex flex-col gap-3 border-t border-border pt-4">
          <h3 className="text-sm font-medium text-text">New workshops</h3>
          <Fieldset legend="Preserve thinking across turns">
            <Segmented
              label="New workshop thinking mode"
              value={wsMode}
              onValueChange={(mode) => {
                if (defaults && !pending) {
                  updateWs(mode === "last_n" && wsLastN < 1 ? { mode, lastN: 5 } : { mode })
                }
              }}
              options={[
                { value: "off", label: "Off" },
                { value: "last_n", label: "Last N" },
                { value: "all", label: "All turns" }
              ]}
            />
            {wsMode === "last_n" && (
              <Field label="Number of recent replies">
                <Input
                  type="number"
                  min={1}
                  max={200}
                  value={wsLastNText}
                  disabled={!defaults || pending}
                  onChange={(e) => setWsLastNText(e.target.value)}
                  onBlur={() => {
                    const parsed = Math.max(1, Math.min(200, Math.floor(Number(wsLastNText) || 5)))
                    setWsLastNText(String(parsed))
                    if (defaults && !pending && parsed !== wsLastN) updateWs({ lastN: parsed })
                  }}
                />
              </Field>
            )}
          </Fieldset>
          <Fieldset legend="One-turn direction">
            <Segmented
              label="New workshop direction mode"
              value={wsDirection}
              onValueChange={(direction) => {
                if (defaults && !pending) updateWs({ direction })
              }}
              options={[
                { value: "ephemeral", label: "Ephemeral" },
                { value: "persisted", label: "Keep in history" }
              ]}
            />
          </Fieldset>
        </section>
      </div>
    </Card>
  )
}

// --- Between-turn persisted reminder notices & cross-provider handoff divider in chat timeline ---

const remindersByBranch = new Map<string, ReadonlyArray<TurnReminder>>()
const remindersKeyByBranch = new Map<string, string>()

const reminderBranchKey = (chatId: string, forkId: string | null | undefined, leafSlotId: string | null | undefined) =>
  `${chatId}:${forkId ?? ""}:${leafSlotId ?? ""}`

const REMINDER_LABELS: Record<TurnReminder["kind"], string> = {
  working_folder: "Working folder",
  changed_in_view: "Changed since last turn",
  reversal: "Reverted change",
  direction: "Direction note",
  lore: "Lore activated",
  note_snapshot: "Note updated",
  turn_cue: "Turn cue",
  stage_handoff: "Stage handoff",
  custom: "Context note"
}

/** Keeps the active branch's persisted `turn_reminders` cached for `thinkingTimelineTransform`. */
export function TurnRemindersSync({ session, view }: { session: ChatSession; view: ChatView }) {
  const versionStamp = view.entries.map((e) => `${e.version.id}:${e.version.status}`).join(",")
  const key = `${view.forkId ?? ""}:${view.leafSlotId ?? ""}:${versionStamp}`
  const branchKey = reminderBranchKey(session.id, view.forkId, view.leafSlotId)
  useEffect(() => {
    if (!view.chat || !view.leafSlotId) return
    if (remindersKeyByBranch.get(branchKey) === key) return
    let live = true
    void session
      .call((client) =>
        client("ListTurnReminders", {
          chatId: session.id as ChatId,
          forkId: view.forkId,
          leafSlotId: view.leafSlotId
        })
      )
      .then((res) => {
        if (!live) return
        if (!res.ok) {
          if (remindersByBranch.delete(branchKey)) {
            remindersKeyByBranch.delete(branchKey)
            timelineInputsChanged()
          }
          return
        }
        remindersKeyByBranch.set(branchKey, key)
        const prev = remindersByBranch.get(branchKey)
        if (JSON.stringify(prev) !== JSON.stringify(res.value)) {
          remindersByBranch.set(branchKey, res.value)
          timelineInputsChanged()
        }
      })
    return () => {
      live = false
    }
  }, [session, view.chat, view.forkId, view.leafSlotId, branchKey, key])
  return null
}

function TurnReminderNotice({ reminders }: { reminders: ReadonlyArray<TurnReminder> }) {
  const [expanded, setExpanded] = useState(false)
  const summary =
    reminders.length === 1
      ? `${REMINDER_LABELS[reminders[0]!.kind]}${reminders[0]!.title ? `: ${reminders[0]!.title}` : ""}`
      : `${reminders.length} context updates (${[...new Set(reminders.map((r) => REMINDER_LABELS[r.kind]))].join(", ")})`
  return (
    <div className="mx-auto my-1.5 flex w-full max-w-3xl flex-col gap-1 px-4">
      <button
        type="button"
        onClick={() => setExpanded((was) => !was)}
        aria-expanded={expanded}
        className="flex items-center gap-2 self-start rounded-md border border-border bg-surface px-2.5 py-1 text-xs text-muted outline-none hover:bg-surface-raised hover:text-text focus-visible:ring-2 focus-visible:ring-focus"
      >
        <span>{expanded ? "▾" : "▸"}</span>
        <span>{summary}</span>
      </button>
      {expanded && (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-surface p-3 text-xs text-text">
          {reminders.map((r) => (
            <div key={r.id} className="flex flex-col gap-0.5">
              <span className="font-medium text-muted">
                {REMINDER_LABELS[r.kind]}
                {r.title ? ` · ${r.title}` : ""}
              </span>
              <pre className="whitespace-pre-wrap break-words font-sans text-xs text-text">{r.content}</pre>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function CompactionHandoffDivider({ note }: { note: string }) {
  return (
    <div
      role="status"
      className="mx-auto my-2 flex w-full max-w-3xl items-center gap-3 px-4 text-xs text-muted"
    >
      <span className="h-px flex-1 bg-border" />
      <span className="rounded-md border border-border bg-surface px-2.5 py-1 text-text">{note}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  )
}

/**
 * Inserts expandable between-turn reminder notices (Working folder, Changed since, Lore, Note
 * updates, Stage handoffs) and an inline model-switch compaction handoff divider when active.
 */
export const thinkingTimelineTransform: TimelineTransform = {
  id: "timeline.thinking-reminders",
  order: 45,
  transform: (rows: ReadonlyArray<TimelineRow>, context: TimelineContext): ReadonlyArray<TimelineRow> => {
    const chatId = context.view.chat?.id
    const branchKey = chatId ? reminderBranchKey(chatId, context.view.forkId, context.view.leafSlotId) : null
    const reminders = branchKey ? (remindersByBranch.get(branchKey) ?? []) : []
    const visibleReminders = reminders.filter((r) => r.kind !== "turn_cue")
    const bySlotVersion = new Map<string, Array<TurnReminder>>()
    for (const r of visibleReminders) {
      const svKey = `${r.slotId}:${r.versionId}`
      const list = bySlotVersion.get(svKey)
      if (list) list.push(r)
      else bySlotVersion.set(svKey, [r])
    }
    const health = context.view.history?.thinking?.health
    const handoffNote = health?.compactionActive === "degraded" ? health.compactionNote : null
    if (bySlotVersion.size === 0 && !handoffNote) return rows

    const out: Array<TimelineRow> = []
    for (const row of rows) {
      const slotId = row.entry?.slotId
      const versionId = row.entry?.version?.id
      const attached = slotId && versionId ? bySlotVersion.get(`${slotId}:${versionId}`) : undefined
      const renderNotice = () => ({
        key: `reminders:${slotId}:${versionId}`,
        estimate: 36,
        from: row.from,
        to: row.from,
        render: () => <TurnReminderNotice reminders={attached!} />
      })
      // User-slot reminders (working folder, lore, note snapshot) appear after the user turn;
      // assistant-slot reminders (stage handoff, direction) appear right before the assistant turn.
      if (attached && attached.length > 0 && row.entry?.side !== "user") {
        out.push(renderNotice())
      }
      out.push(row)
      if (attached && attached.length > 0 && row.entry?.side === "user") {
        out.push(renderNotice())
      }
    }
    if (handoffNote && rows.length > 0) {
      const last = rows.at(-1)!
      out.push({
        key: "thinking-compaction-handoff",
        estimate: 40,
        from: last.to,
        to: last.to,
        render: () => <CompactionHandoffDivider note={handoffNote} />
      })
    }
    return out
  }
}
