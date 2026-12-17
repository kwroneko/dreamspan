// The preset editor (DESIGN §1.2, §6): the prompt list in order, with enable switches and
// drag to reorder; each prompt's role, position and depth; prefill text;
// and the regex scripts, which run only once the user allows them (ARCHITECTURE.md §9).
import { CARD_JOIN_PREFIX, CARD_JOIN_SUFFIX } from "@dreamspan/shared/docs/preset.ts"
import { MERGE_JOIN_DEFAULT, MERGE_SECTION_DEFAULT } from "@dreamspan/shared/mergeApi.ts"
import { ABSENT_GAP_DEFAULT, ABSENT_JOIN_DEFAULT } from "@dreamspan/shared/knowledge.ts"
import {
  DEFAULT_POST_SYNC_PROMPT,
  DEFAULT_PREP_PROMPT,
  DEFAULT_SIDECAR_PROMPT
} from "@dreamspan/shared/agentInstructions.ts"
import { type ReactNode, useContext, useLayoutEffect, useRef, useState } from "react"
import { usePlaceValue } from "../../usePlaceParam.ts"
import { TabRow } from "../../ui/Tabs.tsx"
import { presetPages, presetSectionFor, presetSectionKey, type PresetSection } from "./presetPages.ts"
import { SearchNavigation, type SearchMatch } from "./searchNavigation.ts"
import { PromptDocument, scrollerOf } from "./PromptDocument.tsx"
import { usePresetWorkspace } from "./PresetWorkspace.tsx"
import { DocumentRegexScripts } from "./RegexScripts.tsx"
import { presetEditorSections, presetEditorWarnings } from "./presetSections.ts"
import { SlotOutlet } from "../../slots.tsx"
import type { PresetContext } from "@dreamspan/shared/inspectorApi.ts"
import { Card, CardHeader, Disclosure } from "../../ui/Surface.tsx"
import type { Caller } from "./caller.ts"
import { SelectField, SwitchField, TextField } from "./controls.tsx"
import { type EditorStore, useValue } from "./store.ts"

const POSTFIXES = [
  { value: "", label: "Nothing", description: "The new text follows straight on, mid-word if it starts there." },
  { value: " ", label: "A space", description: "As if the message went on in the same sentence." },
  { value: "\n", label: "A new line", description: "The new text starts on the next line." },
  { value: "\n\n", label: "Two new lines", description: "The new text starts a new paragraph." }
] as const

/**
 * What wraps each character's part of a per-field marker (DESIGN §5.0, ST's group join prefix
 * and suffix). Absent, the default applies, which an empty field doesn't show.
 */
function JoinWrapper({ store, which }: { store: EditorStore; which: "card_join_prefix" | "card_join_suffix" }) {
  const stored = useValue<string | undefined>(store, ["utility_prompts", which])
  const fallback = which === "card_join_prefix" ? CARD_JOIN_PREFIX : CARD_JOIN_SUFFIX
  return (
    <TextField
      store={store}
      path={["utility_prompts", which]}
      label={which === "card_join_prefix" ? "Before each character's part" : "After each character's part"}
      rows={2}
      mono
      about="{{char}} is the character’s name; <FIELDNAME> is the name of the part, such as Description. Empty adds nothing."
      description={stored === undefined ? `Default: ${JSON.stringify(fallback)}` : undefined}
    />
  )
}

/**
 * How a chat merged into another is framed for the model (spec/CHAT-MERGE.md §4): the line before
 * its messages, and the marker where it joins. Absent, the default applies; a merge's own framing
 * line, set when merging, wins over the first.
 */
function MergeTemplate({ store, which }: { store: EditorStore; which: "merge_section_prompt" | "merge_join_prompt" }) {
  const stored = useValue<string | undefined>(store, ["utility_prompts", which])
  const fallback = which === "merge_section_prompt" ? MERGE_SECTION_DEFAULT : MERGE_JOIN_DEFAULT
  return (
    <TextField
      store={store}
      path={["utility_prompts", which]}
      label={which === "merge_section_prompt" ? "Before a merged chat" : "Where a merged chat joins"}
      rows={2}
      about="{{title}} is the merged chat's title; {{cast}} names its characters. Empty adds nothing."
      description={stored === undefined ? `Default: ${JSON.stringify(fallback)}` : undefined}
    />
  )
}

/**
 * In separate contexts (spec/CHARACTER-CONTEXT.md §2.2, unit CU4): the line that stands for the
 * messages a character wasn't present for, and the line where a merged chat's storyline is new
 * to it. Absent, the default applies (the join line's is empty: nothing is sent).
 */
function AbsentTemplate({ store, which }: { store: EditorStore; which: "absent_gap_prompt" | "absent_join_prompt" }) {
  const stored = useValue<string | undefined>(store, ["utility_prompts", which])
  const gap = which === "absent_gap_prompt"
  const fallback = gap ? ABSENT_GAP_DEFAULT : ABSENT_JOIN_DEFAULT
  return (
    <TextField
      store={store}
      path={["utility_prompts", which]}
      label={gap ? "Where a character wasn't present" : "Where a merged storyline is new to a character"}
      rows={2}
      about={
        gap
          ? "With separate contexts, a character's reply leaves out the messages written while it was away; this line stands in their place. {{char}} is the character replying, {{absentCount}} how many messages were left out, {{absentNames}} who took part in them. Example: [Wren wasn't present for 6 messages here, in which Mira and Tobin took part.] Empty adds nothing."
          : "With separate contexts, where a merged chat joins and the character replying wasn't in it. {{mergedNames}} names the merged chat's characters. Example: [Mira and Tobin were elsewhere until now.] Empty, the default, adds nothing."
      }
      description={
        stored === undefined
          ? fallback === ""
            ? "Default: nothing"
            : `Default: ${JSON.stringify(fallback)}`
          : undefined
      }
    />
  )
}

function SplitPhaseTemplate({
  store,
  which
}: {
  store: EditorStore
  which: "prep_prompt" | "post_sync_prompt" | "sidecar_prompt"
}) {
  const stored = useValue<string | undefined>(store, ["utility_prompts", which])
  const fallback =
    which === "prep_prompt"
      ? DEFAULT_PREP_PROMPT
      : which === "post_sync_prompt"
        ? DEFAULT_POST_SYNC_PROMPT
        : DEFAULT_SIDECAR_PROMPT
  const label =
    which === "prep_prompt"
      ? "Split-model prep instructions"
      : which === "post_sync_prompt"
        ? "Split-model post-sync instructions"
        : "Sidecar instructions"
  const about =
    which === "prep_prompt"
      ? "Sent to the Prep model in split-model agentic RP instead of the built-in librarian instructions. Leave empty for the default. If omitted, the finish_prep handoff contract is appended automatically."
      : which === "post_sync_prompt"
        ? "Sent to the Post-reply sync model in split-model agentic RP instead of the built-in state-sync instructions. Leave empty for the default. If omitted, the finish_post contract is appended automatically."
        : "Sent to the Sidecar model (parallel or non-blocking post-reply pass) instead of the built-in instructions. Leave empty for the default. If omitted, the finish_sidecar contract is appended automatically."
  const viewDefaultLabel =
    which === "prep_prompt"
      ? "View default prep instructions"
      : which === "post_sync_prompt"
        ? "View default post-sync instructions"
        : "View default sidecar instructions"
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <TextField store={store} path={["utility_prompts", which]} label={label} rows={3} about={about} />
      {!stored?.trim() && (
        <Disclosure title={viewDefaultLabel}>
          <span className="text-sm whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">{fallback}</span>
        </Disclosure>
      )}
    </div>
  )
}

// The group nudge, impersonation prompt, continue nudge and direction have their fixed End of
// request section (DESIGN §2.2).
const STARTERS: ReadonlyArray<readonly [key: string, label: string]> = [
  ["new_chat_prompt", "New chat"],
  ["new_group_chat_prompt", "New group chat"],
  ["new_example_chat_prompt", "New example chat"],
  ["send_if_empty", "Sent when you send nothing"]
]
const FORMATS: ReadonlyArray<readonly [key: string, label: string]> = [
  ["wi_format", "Lorebook format ({0} is the entries)"],
  ["scenario_format", "Scenario format"],
  ["personality_format", "Personality format"]
]

export function PresetEditor({
  store,
  call,
  context,
  focus,
  layout = "document",
  toolbarTarget,
  toolbarEnd,
  onSearchReveal
}: {
  store: EditorStore
  call: Caller
  context?: PresetContext | null | undefined
  focus?: string | undefined
  layout?: "document" | "column"
  toolbarTarget?: HTMLElement | null | undefined
  toolbarEnd?: ReactNode
  onSearchReveal?: ((match: SearchMatch) => void) | undefined
}) {
  const column = layout === "column"
  const workspace = usePresetWorkspace()
  const [columnToolbar, setColumnToolbar] = useState<HTMLDivElement | null>(null)
  const [goTo, setGoTo] = useState<{ readonly identifier: string } | null>(null)
  const [part, setPart] = usePlaceValue(presetSectionKey(layout, store.refId))
  const page = presetPages.find((item) => item.sections.some((section) => section.id === part)) ?? presetPages[0]
  const section = page.sections.find((item) => item.id === part)?.id ?? "prompts"
  const prompts = section === "prompts"
  const root = useRef<HTMLDivElement>(null)
  const promptScroll = useRef(0)
  const last = useRef(section)
  const remembered = useRef(new Map<string, PresetSection>())
  const select = (next: PresetSection) => {
    if (next === section) return
    remembered.current.set(page.value, section)
    if (prompts) promptScroll.current = scrollerOf(root.current)?.scrollTop ?? 0
    setPart(() => (next === "prompts" ? undefined : next))
  }
  useLayoutEffect(() => {
    if (last.current === section) return
    last.current = section
    const scroll = scrollerOf(root.current)
    if (scroll) scroll.scrollTop = prompts ? promptScroll.current : 0
  }, [section, prompts])
  const match = useContext(SearchNavigation)
  useLayoutEffect(() => {
    if (match) select(presetSectionFor(match.path))
    // Only a new search or inspector visit chooses a section.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [match])
  useLayoutEffect(() => {
    if (focus) select("prompts")
    // A link to a prompt takes priority once, not on subsequent tab changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus])
  const navigation = (
    <TabRow
      label="Preset sections"
      tabs={presetPages}
      value={page.value}
      onValueChange={(next) =>
        select(
          remembered.current.get(next) ?? presetPages.find((item) => item.value === next)?.sections[0]?.id ?? "prompts"
        )
      }
      className="@max-[24rem]:[&_[role=tab]]:px-1.5 @max-[20rem]:[&_[role=tab]]:text-xs"
    />
  )
  const document = (
    <PromptDocument
      store={store}
      layout={layout}
      navigation={column ? null : navigation}
      showPrompts={prompts}
      toolbarTarget={column ? columnToolbar : toolbarTarget}
      toolbarEnd={toolbarEnd}
      onSearchReveal={onSearchReveal}
      context={context}
      focus={focus}
      goTo={goTo}
      onOpenLarge={column ? (identifier) => workspace?.open(store.refId, identifier) : undefined}
      onOpenLorebook={workspace ? (ref) => workspace.open(ref) : undefined}
    />
  )
  return (
    <div
      ref={root}
      data-preset-editor={layout}
      className={`@container flex min-w-0 flex-col ${column ? "gap-3 [--preset-toolbar-height:4rem]" : "gap-5"}`}
    >
      {column && (
        <>
          <div ref={setColumnToolbar} />
          <div
            className="sticky -top-4 z-10 bg-surface pt-1"
            data-layout-overlay="Preset navigation above the scrolling editor"
          >
            {navigation}
          </div>
        </>
      )}
      <SlotOutlet
        slot={presetEditorWarnings}
        props={{
          store,
          onGoTo: (identifier) => {
            const path = ["prompts", `identifier=${identifier}`, "content"]
            if (presetSectionFor(path) === "end") onSearchReveal?.({ path, at: 0, length: 0, landed: true })
            else {
              select("prompts")
              setGoTo({ identifier })
            }
          }
        }}
      />
      <div hidden={!prompts}>
        {column ? (
          document
        ) : (
          <Card>
            <CardHeader
              title="Prompts"
              about="Reorder what's sent by dragging a handle or an outline name, or with the arrow keys on a focused handle."
            />
            {document}
          </Card>
        )}
      </div>
      {!prompts && (
        <div className="grid min-w-0 grid-cols-1 items-start gap-4 @min-[46rem]:grid-cols-[13rem_minmax(0,1fr)] @min-[46rem]:gap-6">
          <nav
            aria-label={`${page.label} settings`}
            className={`gap-1 @min-[46rem]:sticky @min-[46rem]:top-[var(--preset-toolbar-height)] @min-[46rem]:flex @min-[46rem]:flex-col ${page.sections.length === 4 ? "grid grid-cols-[repeat(2,minmax(0,max-content))] justify-items-start @min-[30rem]:flex" : "flex flex-wrap"}`}
          >
            {page.sections.map(({ id, label, detail }) => (
              <button
                type="button"
                key={id}
                aria-pressed={section === id}
                onClick={() => select(id)}
                className="flex min-h-8 min-w-0 flex-col justify-center gap-0.5 rounded-md px-2.5 py-1 text-left text-sm text-muted outline-none hover:bg-hover hover:text-text focus-visible:ring-2 focus-visible:ring-focus aria-pressed:bg-accent/10 aria-pressed:font-medium aria-pressed:text-accent @min-[46rem]:py-2.5"
              >
                {label}
                <span aria-hidden className="hidden text-xs font-normal text-muted @min-[46rem]:block">
                  {detail}
                </span>
              </button>
            ))}
          </nav>
          <div
            data-preset-settings={section}
            className="flex min-w-0 flex-col gap-4 @max-[30rem]:[&>section]:border-0 @max-[30rem]:[&>section]:bg-transparent @max-[30rem]:[&>section]:p-0"
          >
            <PresetSettings key={section} section={section} store={store} call={call} />
          </div>
        </div>
      )}
    </div>
  )
}

// Contributions not assigned a dedicated page stay reachable alongside panel and media permissions.
const dedicated = ["preset.end-of-request", "preset.reply-sections", "preset.agent-defaults", "preset.send-nudge"]

function PresetSettings({
  store,
  call,
  section
}: {
  store: EditorStore
  call: Caller
  section: Exclude<PresetSection, "prompts">
}) {
  switch (section) {
    case "end":
      return <SlotOutlet slot={presetEditorSections} props={{ store }} only="preset.end-of-request" />
    case "thinking":
      return <SlotOutlet slot={presetEditorSections} props={{ store }} only="preset.reply-sections" />
    case "nudge":
      return <SlotOutlet slot={presetEditorSections} props={{ store }} only="preset.send-nudge" />
    case "defaults":
    case "workflow":
      return (
        <SlotOutlet
          slot={presetEditorSections}
          props={{ store, workflow: section === "workflow" }}
          only="preset.agent-defaults"
        />
      )
    case "panels":
      return <SlotOutlet slot={presetEditorSections} props={{ store }} except={dedicated} />
    case "examples":
      return (
        <Card>
          <CardHeader title="Text and examples" />
          <div className="flex max-w-controls flex-col gap-2">
            <SwitchField
              trailing
              store={store}
              path={["pin_examples"]}
              label="Pin example dialogues"
              about="Give examples room before chat history. Off gives history priority. Examples must still fit the context limit."
            />
            <SwitchField
              trailing
              store={store}
              path={["strip_examples"]}
              label="Strip example dialogues"
              about="Leave out all example dialogues, including lorebook examples, even when pinned."
            />
            <SwitchField
              trailing
              store={store}
              path={["collapse_newlines"]}
              label="Collapse blank lines in character fields"
              about="Remove extra blank lines from character descriptions sent to the model. Messages and preset prompts keep their blank lines."
            />
          </div>
        </Card>
      )
    case "prefill":
      return (
        <Card>
          <CardHeader
            title="Prefill"
            about="Starts the model’s reply with the text below when the provider supports prefill."
          />
          <div className="flex flex-col gap-3">
            <div className="grid gap-3 @min-[56rem]:grid-cols-2 @min-[56rem]:items-end">
              <TextField store={store} path={["prefill", "assistant"]} label="Start of the reply" rows={3} />
              <TextField
                store={store}
                path={["prefill", "impersonation"]}
                label="Start of a reply written as you"
                rows={3}
              />
            </div>
            <div className="flex max-w-controls flex-col gap-1 border-y border-border py-2">
              <SwitchField
                trailing
                store={store}
                path={["prefill", "include_in_reply"]}
                label="Include prefill in the saved reply"
                about="Prepend the expanded prefill onto the start of the saved reply when the model took it (SillyTavern’s “Start reply with”)."
              />
              <SwitchField
                trailing
                store={store}
                path={["prefill", "hide_in_chat"]}
                label="Hide included prefill in chat"
                about="When included in the saved reply, hide that leading prefix in chat display while keeping it in history (SillyTavern’s “Show reply prefix in chat” off)."
              />
            </div>
            {/* No switch for ST's continue prefill (owner, 2026-11-02): nothing here reads it, and
              `prefill.continue` is kept as imported, for exports back to ST. */}
            <SelectField
              store={store}
              path={["prefill", "continue_postfix"]}
              label="After a continued message"
              about="For a model that takes no prefill: what goes between the reply so far and what Continue writes, unless the reply already ends in a space or a line break."
              items={POSTFIXES}
            />
          </div>
        </Card>
      )
    case "starters":
    case "format":
      return (
        <Card>
          <CardHeader title={section === "starters" ? "Chat starters" : "Character and lorebook formatting"} />
          <div className="flex flex-col gap-4">
            {(section === "starters" ? STARTERS : FORMATS).map(([key, label]) => (
              <TextField key={key} store={store} path={["utility_prompts", key]} label={label} rows={2} />
            ))}
            {section === "format" && (
              <>
                <JoinWrapper store={store} which="card_join_prefix" />
                <JoinWrapper store={store} which="card_join_suffix" />
              </>
            )}
          </div>
        </Card>
      )
    case "history":
      return (
        <>
          <Card>
            <CardHeader title="Merged chats" />
            <div className="flex flex-col gap-4">
              <MergeTemplate store={store} which="merge_section_prompt" />
              <MergeTemplate store={store} which="merge_join_prompt" />
            </div>
          </Card>
          <Card>
            <CardHeader title="Separate contexts" />
            <div className="flex flex-col gap-4">
              <AbsentTemplate store={store} which="absent_gap_prompt" />
              <AbsentTemplate store={store} which="absent_join_prompt" />
            </div>
          </Card>
        </>
      )
    case "split":
      return (
        <Card>
          <CardHeader title="Split-model instructions" />
          <div className="flex flex-col gap-4">
            <SplitPhaseTemplate store={store} which="prep_prompt" />
            <SplitPhaseTemplate store={store} which="post_sync_prompt" />
            <SplitPhaseTemplate store={store} which="sidecar_prompt" />
          </div>
        </Card>
      )
    case "regex":
      return (
        <Card>
          <CardHeader title="Regex scripts" />
          <DocumentRegexScripts store={store} call={call} holder="preset" />
        </Card>
      )
  }
}
