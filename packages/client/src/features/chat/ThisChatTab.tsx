import { chatKinds } from "@dreamspan/shared/chatKinds.ts"
import { Tooltip } from "../../ui/Tooltip.tsx"
import { useUserDraft, UserDraftNotices, UserDraftUndo } from "../editor/userDraft.tsx"
import { SlotOutlet } from "../../slots.tsx"
import { chatSettingSections, summarySettingFields } from "./presentation.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { ChatSettingRow, chatDetails, type ChatDetail } from "./ChatSettingRow.tsx"
import { contextChoices } from "./contextChoices.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import type { ForkId } from "@dreamspan/shared/chat.ts"
import { BUILTIN_SUMMARY_INSTRUCTION, type ContextLcmChange, resolveLcm } from "@dreamspan/shared/lcmSettings.ts"
import { WORKSHOP_SUMMARY_INSTRUCTION, workshopLcmSizes } from "@dreamspan/shared/workshopLcm.ts"
import type { LcmSettingsView } from "@dreamspan/shared/lcm.ts"
import { MAIN_STAGE, stageParam } from "@dreamspan/shared/stageLcm.ts"
import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore
} from "react"
import { Select } from "../../ui/Select.tsx"
import type { AppError } from "../../errors.ts"
import { Button } from "../../ui/Button.tsx"
import { RadioGroup, Switch } from "../../ui/Choice.tsx"
import { CodeEditor } from "../../ui/CodeEditor.tsx"
import { type InstructionTabTarget, instructionTabHref, stageKey } from "../editor/fieldTab.ts"
import { useFieldTabLink } from "../editor/openFieldTab.ts"
import { INSTRUCTION_FIELD, instructionTarget } from "./instructionDraft.ts"
import { Field, Fieldset } from "../../ui/Field.tsx"
import { useOpenChoice } from "../editor/durable.tsx"
import { Loading } from "../../ui/Spinner.tsx"
import { useCast } from "./cast.ts"
import { EnableLcmDialog } from "./EnableLcmDialog.tsx"
import { AgentSummarySettings, agentFields, CompactionLine } from "./AgentSummarySettings.tsx"
import type { LcmFields, Owner, Write } from "./LcmFields.tsx"
import { useShowPanel } from "./panels.tsx"
import type { ChatSession } from "./session.ts"
import { summarizes, useChatKindLook } from "./kindLooks.ts"
import { ModelSelect } from "../pickers/ModelPicker.tsx"
import { modelValue, parseModelValue, useModelChoices } from "./modelChoices.ts"

const link = "text-accent hover:underline"

function Problem({ error }: { error: AppError | null }) {
  return error ? (
    <p role="alert" className="text-sm text-danger">
      {error.message}
    </p>
  ) : null
}

/** The instruction in the code editor, saved by its button; "Use account default" drops the chat's own. */
function Instruction({
  view,
  write,
  disabled,
  targetId,
  tab,
  workshop = false,
  agent = null
}: {
  /** A persistent agent's: its name and the Writer's instruction, which it follows. */
  agent?: { readonly name: string; readonly tail: string | null } | null
  view: LcmSettingsView
  write: Write
  disabled: boolean
  targetId: string
  /** The instruction's own tab (textTabs.tsx), the same draft. */
  tab: InstructionTabTarget
  workshop?: boolean
}) {
  const resolved = view.resolved.tail ?? BUILTIN_SUMMARY_INSTRUCTION
  const draft = useUserDraft(targetId, INSTRUCTION_FIELD, resolved)
  const expandTab = useFieldTabLink(instructionTabHref(tab))
  const { text, setText, saved, setSaved } = draft
  useEffect(() => setSaved(resolved), [resolved, setSaved])
  const [problem, setProblem] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const isWorkshopDefault = workshop && saved === WORKSHOP_SUMMARY_INSTRUCTION
  const own = workshop ? !isWorkshopDefault : view.resolved.from.tail === "chat"
  const save = async (tail: string | null) => {
    setPending(true)
    const message = await write({ tail })
    if (message === null)
      setSaved(tail ?? (agent ? agent.tail : resolveLcm(null, view.account).tail) ?? BUILTIN_SUMMARY_INSTRUCTION)
    setPending(false)
    setProblem(message)
    return message === null
  }
  return (
    <Fieldset legend="Instruction" about="{{words}} is the approximate word count calculated from Summary length.">
      <CodeEditor
        label={agent ? `${agent.name}'s summarization instruction` : "This chat's summarization instruction"}
        value={text}
        base={saved}
        rows={5}
        onChange={setText}
        tools={<UserDraftUndo draft={draft} place="strip" />}
        expandTab={expandTab}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          hint={
            agent ? "Saves this agent’s summarization instruction." : "Saves this chat’s summarization instruction."
          }
          disabled={disabled || text === saved || text.trim() === ""}
          pending={pending}
          onClick={() => void draft.commit(text, () => save(text))}
        >
          Save instruction
        </Button>
        {own && (
          <Button
            variant="ghost"
            disabled={disabled || pending}
            hint={
              agent
                ? "Go back to the Writer's instruction."
                : workshop
                  ? "Go back to the workshop default instruction."
                  : "Go back to your default instruction."
            }
            onClick={() => void draft.discard(() => save(workshop ? WORKSHOP_SUMMARY_INSTRUCTION : null))}
          >
            {agent ? "Use the Writer's" : workshop ? "Use workshop default" : "Use account default"}
          </Button>
        )}
        <span className="text-xs text-muted">
          {isWorkshopDefault
            ? "The workshop default."
            : own
              ? agent
                ? "This agent's own."
                : "This chat's own."
              : agent
                ? "The Writer's instruction."
                : view.resolved.from.tail === "account"
                  ? "The account default."
                  : "The built-in instruction."}
          {text !== saved && " Not saved yet."}
        </span>
      </div>
      <UserDraftNotices draft={draft} />
      {problem && <p className="text-sm text-danger">{problem}</p>}
    </Fieldset>
  )
}

/** This chat's summary settings, read again after each change and at each leaf shown. */
function useLcmSettings(session: ChatSession, stageId = MAIN_STAGE) {
  const view = useSyncExternalStore(session.subscribe, session.snapshot)
  const [error, setError] = useState<AppError | null>(null)
  const [loaded, setLoaded] = useState<{ forkId: ForkId | null; settings: LcmSettingsView } | null>(null)
  const settings = loaded?.forkId === view.forkId ? loaded.settings : null
  const [reads, setReads] = useState(0)
  const writes = useRef(0)
  useEffect(() => {
    let live = true
    const afterWrites = writes.current
    void session
      .call((client) =>
        client("GetLcmSettings", {
          chatId: session.id,
          forkId: view.forkId,
          leafSlotId: view.leafSlotId,
          ...stageParam(stageId)
        })
      )
      .then((result) => {
        if (!live || afterWrites !== writes.current) return
        if (result.ok) setLoaded({ forkId: view.forkId, settings: result.value })
        else setError(result.error)
      })
    return () => {
      live = false
    }
  }, [session, stageId, view.forkId, view.leafSlotId, view.lcmVersion, view.history, reads])
  const reread = () => setReads((n) => n + 1)
  const write = async (change: ContextLcmChange) => {
    const result = await session.call((client) =>
      client("ChangeLcmSettings", {
        chatId: session.id,
        forkId: view.forkId,
        change,
        ...stageParam(stageId),
        ...(settings?.stage ? { workflow: settings.stage.workflow } : {})
      })
    )
    if (result.ok) writes.current++
    reread()
    if (result.ok) return null
    return result.error.message
  }
  return { view, settings, error, setError, reread, write }
}

/** Opens another of the panel's tabs, as a link would. */
function PanelLink({ panel, children }: { panel: string; children: ReactNode }) {
  const show = useShowPanel()
  return (
    <Tooltip label="Opens the related chat settings panel.">
      <button
        type="button"
        className={`${link} outline-none focus-visible:ring-2 focus-visible:ring-focus`}
        onClick={() => show(panel)}
      >
        {children}
      </button>
    </Tooltip>
  )
}

/**
 * Summaries on or off for the whole chat (DESIGN §8): on for new chats, off for imported ones.
 * Turning them on for a chat with messages asks how to start and what it costs first
 * (spec/LCM.md §2.7, §2.11). Their settings are with the summaries, in the Summaries tab.
 */
export function SummariesSwitch({ session }: { session: ChatSession }) {
  const { view, settings, error, setError, reread } = useLcmSettings(session)
  const [enabling, setEnabling] = useState(false)
  const enabled = settings?.resolved.enabled ?? view.mainLcm?.enabled ?? false
  if (!summarizes(view.chat)) return null
  return (
    <section aria-label="Summaries" className="flex flex-col gap-2 border-t border-border py-2">
      <Switch
        trailing
        checked={enabled}
        onCheckedChange={(on) => {
          if (on && view.leafSlotId !== null) return setEnabling(true)
          void session
            .call((client) =>
              client("ChangeLcmSettings", { chatId: session.id, forkId: view.forkId, change: { enabled: on } })
            )
            .then((result) => {
              setError(result.ok ? null : result.error)
              reread()
            })
        }}
        about="Keep the story in context as the chat grows."
        description={<PanelLink panel="summaries">View summaries and settings</PanelLink>}
      >
        Summarize older messages
      </Switch>
      {enabling && (
        <EnableLcmDialog
          session={session}
          onOpenChange={(open) => {
            setEnabling(open)
            if (!open) reread()
          }}
        />
      )}
      <Problem error={error} />
    </section>
  )
}

/**
 * The model that writes this chat's summaries from here on (its "summarizer" binding), or the
 * account's choice, which is the chat's own model unless Settings → Chats names one.
 */
function SummaryModel({ session, account }: { session: ChatSession; account: LcmSettingsView["account"] }) {
  const { cast } = useCast()
  const own = cast?.summaryModel ?? null
  const fromAccount = account?.summarizer ?? null
  const models = useModelChoices(
    true,
    [own, fromAccount].flatMap((m) => (m ? [modelValue(m.connection, m.model)] : []))
  )
  const [error, setError] = useState<AppError | null>(null)
  const accountLabel = fromAccount
    ? (models.find((m) => m.value === modelValue(fromAccount.connection, fromAccount.model))?.label ??
      "Model unavailable")
    : null
  const choose = (model: ReturnType<typeof parseModelValue> | null) =>
    session.changeCast({ _tag: "SummaryModel", model }).then((outcome) => setError(outcome.ok ? null : outcome.error))
  const follow = accountLabel ? `Account default: ${accountLabel}` : "Same as the chat's model"
  return (
    <Field
      label="Summary model"
      about="Writes summaries from here on, on this branch. If unavailable, uses the account choice, then the chat's model."
      error={error?.message}
    >
      <ModelSelect
        ariaLabel="This chat's summary model"
        items={models}
        value={own ? modelValue(own.connection, own.model) : null}
        placeholder={follow}
        onValueChange={(value) => void choose(parseModelValue(value))}
        clear={{
          label: fromAccount ? "Use the account default" : "Use the chat's model",
          hint: "This chat stops choosing its own summary model from here on.",
          onClear: () => void choose(null)
        }}
      />
    </Field>
  )
}

/**
 * How summaries are written and sent: the chat's (the Writer's), each its own or the account
 * default's, or the chosen persistent agent's, each its own or the Writer's.
 */
export function SummarySettings({ session }: { session: ChatSession }) {
  const { forkId, cast, lcmStage: stageId } = useSyncExternalStore(session.subscribe, session.snapshot)
  const key = JSON.stringify([forkId, stageId && cast?.workflowBinding?.ref, stageId])
  return <SettingsOf key={key} session={session} stageId={stageId} />
}

const AGENT_OWNER: Owner = { own: "This agent's own", baseline: "Writer's setting" }

function SettingsOf({ session, stageId }: { session: ChatSession; stageId: string }) {
  const { view, settings, error, write } = useLcmSettings(session, stageId)
  const stage = settings?.stage ?? null
  const suffix = stageKey({ stageId, workflow: stage?.workflow })
  const isWorkshop = chatKinds.get(view.chat?.kind ?? "")?.summaryTranscript === true
  const workshopFallback =
    isWorkshop && settings !== null
      ? {
          ...workshopLcmSizes(settings.room?.context, settings.room?.reply),
          withPreset: "current" as const,
          withNotes: false,
          providerCompaction: "auto" as const
        }
      : null
  const fields = (shown: LcmSettingsView, fallback: ComponentProps<typeof LcmFields>["fallback"]) => (
    <SlotOutlet
      slot={summarySettingFields}
      props={{
        place: `chat:${session.id}${suffix}`,
        scope: "chat",
        workshop: isWorkshop,
        view: shown,
        fallback,
        write,
        disabled: false,
        ...(stage ? { owner: AGENT_OWNER } : {}),
        instruction: (
          <Instruction
            key={suffix}
            targetId={instructionTarget(session.id, view.forkId, stageId, stage?.workflow)}
            tab={{
              chatId: session.id,
              forkId: view.forkId,
              leafSlotId: view.leafSlotId,
              ...(stage ? { stageId, workflow: stage.workflow } : {})
            }}
            view={shown}
            write={write}
            disabled={false}
            workshop={isWorkshop}
            agent={stage && { name: stage.name, tail: (stage.main["tail"] as string | null | undefined) ?? null }}
          />
        )
      }}
    />
  )
  return (
    <section aria-label="Summary settings" className="flex max-w-controls flex-col gap-4">
      {isWorkshop && (
        <Tooltip label="New workshops start with summaries on. Choose Instruction and messages only to summarize the conversation and tool steps without a preset. Token use and cost appear in Activity.">
          <p tabIndex={0} className="text-sm text-muted">
            Summaries keep earlier messages and tool steps. When on, they use this chat’s summary model and add token
            costs, including during long runs.
          </p>
        </Tooltip>
      )}
      {settings === null ? (
        !error && <Loading />
      ) : stage ? (
        <AgentSummarySettings key={suffix} session={session} settings={settings} stage={stage} write={write}>
          {fields(agentFields(settings, stage), stage.main)}
        </AgentSummarySettings>
      ) : (
        <>
          <SummaryModel session={session} account={settings.account} />
          {(settings.agents?.length ?? 0) > 0 && <CompactionLine compaction={settings.compaction} />}
          {fields(
            settings,
            workshopFallback
              ? { ...resolveLcm(null, settings.account), ...workshopFallback }
              : resolveLcm(null, settings.account)
          )}
        </>
      )}
      <Problem error={error} />
    </section>
  )
}

export function RolesSetting({ session }: { session: ChatSession }) {
  const { cast } = useCast()
  const rolesProjection = cast?.rolesProjection ?? "by_writer"
  const roleOptions = cast?.roleProjections ?? []
  const unknownRoles = cast && !roleOptions.some((option) => option.id === rolesProjection) ? rolesProjection : null
  const items = roleOptions.map(({ id, label, description }) => ({ value: id, label, description }))
  if (unknownRoles)
    items.unshift({
      value: unknownRoles,
      label: `${unknownRoles} (not installed)`,
      description: "Sent by author until it's back."
    })
  const [error, setError] = useState<AppError | null>(null)
  const change = async (projection: string) => {
    const outcome = await session.changeCast({ _tag: "Roles", projection })
    setError(outcome.ok ? null : outcome.error)
  }
  if (!cast) return null
  return (
    <Field
      label="Message roles"
      description={items.find((option) => option.value === rolesProjection)?.description}
      error={error?.message}
    >
      <Select value={rolesProjection} onValueChange={(projection) => void change(projection)} items={items} />
    </Field>
  )
}

/**
 * How merged chats are laid out for the model (spec/CHAT-MERGE.md §4), shown once the chat has
 * a merge in the messages loaded, or a layout chosen.
 */
export function MergeLayoutSetting({ session }: { session: ChatSession }) {
  const { cast } = useCast()
  const view = useSyncExternalStore(session.subscribe, session.snapshot)
  const [error, setError] = useState<AppError | null>(null)
  const merged = view.entries.some((entry) => entry.version.origin === "merge")
  if (!cast || (!merged && cast.mergeLayout === undefined)) return null
  const layout = cast.mergeLayout ?? "parallel"
  const options = cast.mergeLayouts ?? []
  const unknown = options.some((option) => option.id === layout) ? null : layout
  const change = async (next: CastChange) => {
    const outcome = await session.changeCast(next)
    setError(outcome.ok ? null : outcome.error)
  }
  return (
    <section aria-label="Merged chats" className="flex flex-col gap-2">
      <Fieldset legend="Merged chats" about="Where the model reads the messages of chats merged into this one.">
        <RadioGroup
          aria-label="Merged chats"
          value={layout}
          onValueChange={(next) => void change({ _tag: "MergeLayout", layout: next })}
          options={[
            ...(unknown
              ? [
                  {
                    value: unknown,
                    label: `${unknown} (not installed)`,
                    description: "Sent in parallel until it's back."
                  }
                ]
              : []),
            ...options.map(({ id, label, description }) => ({ value: id, label, description }))
          ]}
        />
      </Fieldset>
      <Problem error={error} />
    </section>
  )
}

// The same registered sections own the editors and their writes. Unclassified
// contributions stay on the overview, in registration order.
const promptGroups = [
  { title: "Names", ids: ["settings.macro-bindings"] },
  { title: "Message formatting", ids: ["settings.roles", "settings.html-depth"] }
]
const groups: Record<ChatDetail, string[]> = {
  context: ["settings.context", "settings.merge-layout"],
  thinking: ["settings.thinking-preservation"],
  access: ["settings.agent-permissions", "settings.javascript"],
  prompt: promptGroups.flatMap(({ ids }) => ids),
  decisions: ["settings.decisions"]
}
const quick = ["settings.picture", "settings.who-replies", "settings.card-layout", "settings.summaries"]
const media = "settings.external-media"
const builtins = [...quick, ...Object.values(groups).flat(), media]

export function ThisChatTab({ session, active }: { session: ChatSession; active: boolean }) {
  const { chat, cast } = useSyncExternalStore(session.subscribe, session.snapshot)
  const hidden = useChatKindLook(chat?.kind)?.hides ?? []
  const registry = useSyncExternalStore(chatSettingSections.subscribe, chatSettingSections.snapshot)
  const visible = (id: string) => !hidden.includes(id) && registry.entries.some((entry) => entry.id === id)
  const [selected, select] = useOpenChoice(`chat-settings:${session.id}:`)
  const detail = (Object.keys(groups) as ChatDetail[]).find((key) => key === selected && groups[key].some(visible))
  const root = useRef<HTMLDivElement>(null)
  const previous = useRef(detail)
  const scroll = useRef(0)
  useLayoutEffect(() => {
    const from = previous.current
    previous.current = detail
    if (!active || from === detail) return
    const panel = root.current?.closest('[role="tabpanel"]')
    if (panel) panel.scrollTop = detail ? 0 : scroll.current
    root.current
      ?.querySelector<HTMLElement>(detail ? "[data-chat-back]" : `[data-chat-detail="${from}"]`)
      ?.focus({ preventScroll: true })
  }, [active, detail])
  const open = (key: ChatDetail) => {
    scroll.current = root.current?.closest('[role="tabpanel"]')?.scrollTop ?? 0
    select(key)
  }
  const section = (id: string, key?: ChatDetail) =>
    visible(id) ? (
      <SlotOutlet
        key={id}
        slot={chatSettingSections}
        only={id}
        props={key ? { session, openDetail: () => open(key) } : { session }}
      />
    ) : null
  const context = cast && contextChoices(cast)
  const contextLabel = context?.options.find((option) => option.value === context.value)?.label
  return (
    <div ref={root}>
      {detail ? (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <button
              type="button"
              data-chat-back
              onClick={() => select(null)}
              className="flex min-h-9 items-center gap-1 self-start rounded-sm text-sm font-medium text-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus"
            >
              <Icon name="left" size={16} />
              This chat
            </button>
            <h2 className="text-lg font-semibold">{chatDetails[detail].title}</h2>
          </div>
          {detail === "prompt" ? (
            <div className="flex max-w-controls flex-col gap-5">
              {promptGroups.map(
                ({ title, ids }) =>
                  ids.some(visible) && (
                    <div key={title} className="flex flex-col gap-3 border-t border-border pt-4">
                      <h3 className="text-xs font-semibold tracking-wide text-muted uppercase">{title}</h3>
                      {ids.map((id) => section(id))}
                    </div>
                  )
              )}
            </div>
          ) : (
            groups[detail].map((id) => section(id))
          )}
        </div>
      ) : (
        <>
          <div className="max-w-controls">
            {quick.map((id) => section(id))}
            <div className="flex flex-col divide-y divide-border border-t border-border empty:hidden">
              {groups.context.some(visible) && (
                <ChatSettingRow
                  detail="context"
                  open={() => open("context")}
                  summary={
                    context?.value === "separate"
                      ? "Each character sees their own scenes"
                      : (contextLabel ?? "Chat history and scene presence")
                  }
                />
              )}
              {section("settings.thinking-preservation", "thinking")}
              {/* One Model access row: a story's names its permissions, a workshop's its tool calls. */}
              {section(
                visible("settings.agent-permissions") ? "settings.agent-permissions" : "settings.javascript",
                "access"
              )}
              {groups.prompt.some(visible) && (
                <ChatSettingRow
                  detail="prompt"
                  open={() => open("prompt")}
                  summary="{{user}} and {{char}}, user/assistant roles, HTML"
                />
              )}
              {section("settings.decisions", "decisions")}
            </div>
            {section(media)}
          </div>
          <div className="flex flex-col gap-4 not-empty:mt-4">
            <SlotOutlet slot={chatSettingSections} props={{ session }} except={[...hidden, ...builtins]} />
          </div>
        </>
      )}
    </div>
  )
}
