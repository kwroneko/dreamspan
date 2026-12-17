// Tools and instructions are independent of card layout; the allowed list survives switching off.
import { useDurableText } from "../../editor/durable.tsx"
import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { resolveAgentSettings, type StoryOutputContract } from "@dreamspan/shared/agentDefaults.ts"
import type { CastChange } from "@dreamspan/shared/chatSetupApi.ts"
import { FILES_TOP } from "@dreamspan/shared/files.ts"
import { DEFAULT_REQUEST_CAP, MAX_REQUEST_CAP } from "@dreamspan/shared/state.ts"
import { useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"
import { onLibraryChange } from "../../../libraryChanges.ts"
import { Button } from "../../../ui/Button.tsx"
import { Checkbox, RadioGroup, Switch } from "../../../ui/Choice.tsx"
import { Field, Fieldset, Input } from "../../../ui/Field.tsx"
import { Icon } from "../../../ui/Icon.tsx"
import { Popover } from "../../../ui/Popover.tsx"
import { FolderTree } from "../../files/FolderTree.tsx"
import { useFilesSource } from "../../files/source.ts"
import { defaultsAtom } from "../../pickers/defaults.ts"
import { ModelSelect } from "../../pickers/ModelPicker.tsx"
import { useImageModelChoiceList, type ModelChoice } from "../modelChoices.ts"
import type { ChatSession } from "../session.ts"
import { McpServersFieldset } from "./McpServersFieldset.tsx"
import { useReplyTools } from "./replyTools.ts"

type SendPresence = "off" | "optional" | "required"

type Contract = StoryOutputContract

/** What each way of giving the reply does, from when, and an example. */
const CONTRACT_ABOUT =
  "How the model hands over its reply, from the next reply on this branch. Send tool: only a message it sends with a tool is the reply, and it may stay silent instead; anything it writes along the way shows in the steps, and a model that keeps writing without sending is asked again, then the reply fails so you can resume or regenerate it. Plain answer: its last answer after any tools is the reply. Either: a sent message or its last answer. Example: a model that writes “Let me check the notes” before a lookup shows that line in the steps with Send tool, never in the message."

/** Why only the send tool is a choice while every reply must say who's in the scene. */
const FORCED =
  "Replies must say who's in the scene, and they say it when they send the reply, so the send tool is used."

/** What the setting does, when, and one example. */
const PRESENT_ABOUT =
  "Requires Separate contexts. Let each reply say which characters are there for it, from the next reply on this branch. Anyone it leaves out is marked away starting with that message, and is back once a reply names them again. Example: Wren's reply has Mira walk out and names only Wren and Tobin, so Mira is away until a later reply names her. Your own character and a narrator never change this way."

/** Where a tool that starts subagents (the story helper) may send what it reads (spec/SUBAGENTS.md §5.2). */
const SUBAGENT_CONSENT =
  "It may send what it reads in this chat (messages, notes, lore) to the models picked for subagents, with the Subagents chip beside the model. By default that's only this chat's own model."

/** What the request cap is, in requests and steps, never turns (a turn is a message here). */
const CAP_ABOUT = `A reply that uses tools sends the model a request, gets back a tool call or the reply, and repeats. This caps how many requests one reply makes; the last one can't use tools, so the model writes the reply then. From 1 to ${MAX_REQUEST_CAP}; the default is ${DEFAULT_REQUEST_CAP}. Applies from the next reply on this branch. Example: at 3, a reply can look something up twice and must reply on the third request.`

/** The request cap, typed and saved when it's a whole number in range and the field is left. */
function RequestCapField({
  place,
  cap,
  fromPreset,
  overridden,
  presetCap,
  disabled,
  onSave
}: {
  /** The chat: the key what's typed is kept under. */
  place: string
  cap: number
  fromPreset: boolean
  overridden: boolean
  presetCap: number | undefined
  disabled: boolean
  onSave: (cap: number | null) => Promise<boolean>
}) {
  const typed = useDurableText(`request-cap:${place}`, "Model requests per reply", String(cap))
  const text = typed.text
  const setDraft = typed.setText
  const value = Number(text)
  const valid = /^\d+$/.test(text.trim()) && value >= 1 && value <= MAX_REQUEST_CAP
  const commit = () => {
    if (text === String(cap)) return
    // Left with a number out of range, it goes back to the saved one, as before.
    if (!valid) return void typed.discard()
    void typed.commit(
      async () =>
        value === cap || (await onSave(presetCap === undefined && value === DEFAULT_REQUEST_CAP ? null : value))
    )
  }
  return (
    <Field
      label="Model requests per reply"
      about={CAP_ABOUT}
      description={`At most ${valid ? value : cap} model requests per reply.${fromPreset ? " From preset." : ""}`}
      error={valid ? null : `A whole number from 1 to ${MAX_REQUEST_CAP}.`}
    >
      <div className="flex items-center gap-2">
        <Input
          type="number"
          inputMode="numeric"
          min={1}
          max={MAX_REQUEST_CAP}
          step={1}
          value={text}
          disabled={disabled}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit()
          }}
        />
        {overridden && (
          <Button
            variant="ghost"
            className="h-8 shrink-0 px-2 text-xs"
            disabled={disabled}
            hint={
              presetCap !== undefined
                ? `Goes back to the preset default: ${presetCap}.`
                : `Goes back to the app default: ${DEFAULT_REQUEST_CAP}.`
            }
            onClick={() => void onSave(null)}
          >
            Reset
          </Button>
        )}
      </div>
    </Field>
  )
}

/** Read-only `/files` reference folder picker for story chats (spec/AGENTIC-RP.md §5.2). */
function ReferenceFolderField({
  path,
  disabled,
  onChoose
}: {
  path: string | null
  disabled: boolean
  onChoose: (next: string | null) => Promise<boolean>
}) {
  const source = useFilesSource()
  const [open, setOpen] = useState(false)
  const [version, setVersion] = useState(0)
  return (
    <Field
      label="Reference folder (read-only)"
      about="Attach a folder from Files (PDFs, Markdown modules, maps) read-only for the model and story helper. Because it's read-only, swiping and branching stay clean."
      description={
        path
          ? `Model and story helper can read files under ${path}.`
          : "None attached. Attach a folder from Files for modules, rulebooks, or maps."
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next)
            if (next) setVersion((v) => v + 1)
          }}
          title="Choose a reference folder"
          triggerLabel="Choose a reference folder"
          triggerDisabled={disabled || !source}
          hint="Choose a read-only folder from Files for this branch."
          trigger={
            <span className="inline-flex items-center gap-1.5 truncate">
              <Icon name="folder" size={14} />
              <span className="truncate">{path ?? "Choose folder…"}</span>
            </span>
          }
        >
          <div className="flex max-h-72 w-72 flex-col gap-2 overflow-y-auto p-1">
            {source && (
              <FolderTree
                source={source}
                folder={path ?? FILES_TOP}
                version={version}
                onFolder={(chosen) => {
                  setOpen(false)
                  void onChoose(chosen)
                }}
              />
            )}
          </div>
        </Popover>
        {path && (
          <Button
            variant="ghost"
            disabled={disabled}
            hint="Detach this reference folder from the branch."
            onClick={() => void onChoose(null)}
          >
            Clear
          </Button>
        )}
      </div>
    </Field>
  )
}

export function ToolsSection({ session }: { session: ChatSession }) {
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  const { tools: available, error: readError } = useReplyTools(session)
  const defaultsResult = useAtomValue(defaultsAtom)
  const accountDefaults = AsyncResult.isSuccess(defaultsResult) ? defaultsResult.value : undefined
  const [writeError, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  useEffect(() => onLibraryChange(() => void session.rereadCast()), [session])
  const preset = cast?.presetAgentDefaults
  const resolved = resolveAgentSettings(cast, preset, accountDefaults)
  const { choices: imageModelChoices } = useImageModelChoiceList(resolved.enabled, resolved.imageModel)
  const imageItems = useMemo<ReadonlyArray<ModelChoice>>(
    () => [
      ...(resolved.imageModel && !imageModelChoices.some((c) => c.value === resolved.imageModel)
        ? [{ value: resolved.imageModel, label: "Model not found", description: "Its connection or model is gone" }]
        : []),
      ...imageModelChoices
    ],
    [imageModelChoices, resolved.imageModel]
  )
  if (cast === null) return null
  const on = resolved.enabled
  const error =
    writeError ??
    readError ??
    (on && cast.sendPresence !== undefined && (cast.contextPerSpeaker ?? "shared") === "shared"
      ? "Choose Separate contexts before asking replies to say who's in the scene. One shared context lets every character read the whole chat."
      : null)
  const tools = resolved.tools ?? available?.defaultTools ?? []
  /** "Replies must say" makes the send tool the way (the reply names who's there with it). */
  const forced = cast.sendPresence === "required"
  const write = async (change: CastChange) => {
    setPending(true)
    const outcome = await session.changeCast(change)
    setPending(false)
    setError(outcome.ok ? null : `Tools weren't changed: ${outcome.error.message}`)
    return outcome.ok
  }
  return (
    <section aria-label="Tools" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <Switch
            checked={on}
            disabled={pending}
            onCheckedChange={(next) => void write({ _tag: "AgentEnabled", on: next })}
            description={cast.agentEnabled === undefined && preset?.enabled !== undefined ? "From preset" : undefined}
            hint={on ? "Click to turn tools off." : "Click to let the model use tools while writing replies."}
            about="Let the model look things up and keep notes before replying. Applies from the next reply on this branch."
          >
            Tools
          </Switch>
        </div>
        {cast.agentEnabled !== undefined && preset?.enabled !== undefined && (
          <Button
            variant="ghost"
            className="-my-1 h-6! shrink-0 px-1.5 text-xs"
            disabled={pending}
            hint={`Goes back to the preset default: ${preset.enabled ? "on" : "off"}.`}
            onClick={() => void write({ _tag: "AgentEnabled", on: null })}
          >
            Reset
          </Button>
        )}
      </div>
      {on && available && (
        <Fieldset legend="Allowed tools" about="Choose what the model may do while writing a reply.">
          {cast.agentTools === undefined && preset?.tools !== undefined && (
            <p className="text-xs text-muted">From preset.</p>
          )}
          {cast.agentTools !== undefined && (
            <div className="flex justify-end">
              <Button
                variant="ghost"
                className="-my-1 h-6! px-1.5 text-xs"
                disabled={pending}
                hint={
                  preset?.tools !== undefined
                    ? "Goes back to the preset's default tool list."
                    : "Goes back to the app default tool list."
                }
                onClick={() => void write({ _tag: "AgentTools", tools: null })}
              >
                Reset
              </Button>
            </div>
          )}
          {available.tools.length === 0 ? (
            <p className="text-sm text-muted">No tools are installed.</p>
          ) : (
            available.tools.map((tool) => (
              <Checkbox
                key={tool.id}
                checked={tools.includes(tool.id)}
                disabled={pending}
                hint={`Click to ${tools.includes(tool.id) ? "disallow" : "allow"}: ${tool.explanation}.${tool.subagents ? ` ${SUBAGENT_CONSENT}` : ""}`}
                hintInline={false}
                onCheckedChange={(next) =>
                  void write({
                    _tag: "AgentTools",
                    tools: available.tools.map((t) => t.id).filter((id) => (id === tool.id ? next : tools.includes(id)))
                  })
                }
              >
                {tool.explanation}
              </Checkbox>
            ))
          )}
          {available.tools.some((tool) => tool.subagents && tools.includes(tool.id)) && (
            <p className="text-sm text-muted" data-subagent-consent="">
              {SUBAGENT_CONSENT}
            </p>
          )}
        </Fieldset>
      )}
      {on && (
        <McpServersFieldset
          session={session}
          choices={cast.agentMcp ?? {}}
          helperChoices={cast.agentMcpHelper ?? {}}
          sidecarChoices={cast.agentMcpSidecar ?? {}}
          presetChoices={resolved.presetMcp}
          presetHelperChoices={resolved.presetMcpHelper}
          presetSidecarChoices={resolved.presetMcpSidecar}
        />
      )}
      {on && (
        <Field
          label="Image generation model"
          about="Model used when the assistant or sidecar calls generate_image on this branch. Overrides your preset and account default."
          description={
            cast.imageModel === undefined
              ? resolved.imageModelSource === "preset"
                ? "From preset."
                : resolved.imageModelSource === "account"
                  ? "From account default (Settings → Image models)."
                  : "No default set. Configure one in Settings → Image models or pick one here."
              : undefined
          }
        >
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <ModelSelect
                ariaLabel="Image generation model for this chat"
                items={imageItems}
                value={resolved.imageModel}
                placeholder="Choose an image model…"
                onValueChange={(pick) => void write({ _tag: "ImageModel", pick })}
                {...(cast.imageModel !== undefined
                  ? {
                      clear: {
                        label: "Follow preset / account default",
                        hint: "Reset this chat's image model override.",
                        onClear: () => void write({ _tag: "ImageModel", pick: null })
                      }
                    }
                  : {})}
              />
            </div>
            {cast.imageModel !== undefined && (
              <Button
                variant="ghost"
                className="h-8 shrink-0 px-2 text-xs"
                disabled={pending}
                hint="Goes back to the preset or account default image model."
                onClick={() => void write({ _tag: "ImageModel", pick: null })}
              >
                Reset
              </Button>
            )}
          </div>
        </Field>
      )}
      {on && (
        <ReferenceFolderField
          path={cast.storyReferenceFolder?.path ?? null}
          disabled={pending}
          onChoose={(path) => write({ _tag: "StoryReferenceFolder", path })}
        />
      )}
      {on && (
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <Switch
              checked={resolved.spoilerSafe}
              disabled={pending}
              description={
                cast.spoilerSafe === undefined && preset?.spoiler_safe !== undefined ? "From preset" : undefined
              }
              onCheckedChange={(next) => void write({ _tag: "SpoilerSafe", on: next })}
              hint={
                resolved.spoilerSafe
                  ? "Click to show live tool steps normally."
                  : "Click to keep tool steps collapsed and spoiler-safe while streaming."
              }
              about="DM / spoiler-safe mode: keeps streaming steps collapsed under a neutral badge so module lookups and secret DM notes don't spoil you, while public dice rolls still display cleanly."
            >
              Spoiler-safe steps (DM mode)
            </Switch>
          </div>
          {cast.spoilerSafe !== undefined && preset?.spoiler_safe !== undefined && (
            <Button
              variant="ghost"
              className="-my-1 h-6! shrink-0 px-1.5 text-xs"
              disabled={pending}
              hint={`Goes back to the preset default: ${preset.spoiler_safe ? "on" : "off"}.`}
              onClick={() => void write({ _tag: "SpoilerSafe", on: null })}
            >
              Reset
            </Button>
          )}
        </div>
      )}
      {on && (
        <Fieldset legend="How the reply is given" about={CONTRACT_ABOUT}>
          {cast.outputContract === undefined && preset?.output_contract !== undefined && (
            <p className="text-xs text-muted">From preset.</p>
          )}
          {cast.outputContract !== undefined && preset?.output_contract !== undefined && (
            <div className="flex justify-end">
              <Button
                variant="ghost"
                className="-my-1 h-6! px-1.5 text-xs"
                disabled={pending}
                hint="Goes back to the preset default."
                onClick={() => void write({ _tag: "OutputContract", contract: null })}
              >
                Reset
              </Button>
            </div>
          )}
          <RadioGroup<Contract>
            aria-label="How the reply is given"
            value={forced ? "send_message" : resolved.outputContract}
            disabled={pending}
            onValueChange={(contract) => void write({ _tag: "OutputContract", contract })}
            options={[
              {
                value: "send_message",
                label: "Send tool",
                description: "Only a sent message is the reply; other text shows in the steps."
              },
              {
                value: "final_text",
                label: "Plain answer",
                description: "The model's last answer is the reply.",
                ...(forced ? { disabled: true, hint: FORCED } : {})
              },
              {
                value: "both",
                label: "Either",
                description: "A sent message or the last answer.",
                ...(forced ? { disabled: true, hint: FORCED } : {})
              }
            ]}
          />
          {forced && <p className="text-sm text-muted">Send tool only, while replies must say who's in the scene.</p>}
        </Fieldset>
      )}
      {on && (
        <RequestCapField
          place={session.id}
          cap={resolved.requestCap}
          fromPreset={cast.requestCap === undefined && preset?.request_cap !== undefined}
          overridden={cast.requestCap !== undefined}
          presetCap={preset?.request_cap}
          disabled={pending}
          onSave={(cap) => write({ _tag: "RequestCap", cap })}
        />
      )}
      {on && (
        <Fieldset legend="Who's in the scene" about={PRESENT_ABOUT}>
          <RadioGroup<SendPresence>
            aria-label="Who's in the scene"
            value={cast.sendPresence ?? "off"}
            disabled={pending}
            onValueChange={(mode) => void write({ _tag: "SendPresence", mode })}
            options={[
              { value: "off", label: "Replies don't say", description: "Only you, or a tool, mark someone away." },
              {
                value: "optional",
                label: "Replies may say",
                description: "A reply can name who's there when someone leaves or returns."
              },
              { value: "required", label: "Replies must say", description: "Every reply names who's there." }
            ]}
          />
        </Fieldset>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </section>
  )
}
