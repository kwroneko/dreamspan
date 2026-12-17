// Optional story Tools defaults bundled on a prompt preset (`PresetDoc.agent_defaults`,
// spec/AGENTIC-RP.md). Any explicit setting on a chat branch overrides the preset default until
// reset. Instance-local MCP server defaults are stored by connection id only (matching
// `PresetLorebook`), never written to exported preset files, and never imported from files.
import { useAtomValue } from "@effect/atom-react"
import {
  cleanPresetAgentDefaults,
  SPLIT_WORKFLOW_OPTIONS,
  type PresetAgentDefaultsInput,
  type StoryOutputContract
} from "@dreamspan/shared/agentDefaults.ts"
import type { PresetAgentDefaults, PresetMcpServer, SplitWorkflowMode } from "@dreamspan/shared/docs/preset.ts"
import {
  DEFAULT_REQUEST_CAP,
  DEFAULT_WORKING_BUDGET,
  MAX_REQUEST_CAP,
  MAX_WORKING_BUDGET,
  MIN_WORKING_BUDGET,
  type SidecarTiming
} from "@dreamspan/shared/state.ts"
import { Link } from "@tanstack/react-router"
import { AsyncResult } from "effect/reactivity"
import { useMemo, useState } from "react"
import { AppClient } from "../../rpc.ts"
import { Button } from "../../ui/Button.tsx"
import { Checkbox } from "../../ui/Choice.tsx"
import { Field, Fieldset, Input } from "../../ui/Field.tsx"
import { Select, type SelectItem } from "../../ui/Select.tsx"
import { Card, CardHeader } from "../../ui/Surface.tsx"
import { type ModelChoice, useImageModelChoiceList, useModelChoiceList } from "../chat/modelChoices.ts"
import { ModelSelect } from "../pickers/ModelPicker.tsx"
import { type EditorStore, useValue } from "./store.ts"

const PATH = ["agent_defaults"]

const replyToolsAtom = AppClient.query("ListReplyTools", {})
const storyServersAtom = AppClient.query("ListStoryMcpServers", undefined, { reactivityKeys: ["mcp"] })

type TriBool = "unset" | "on" | "off"
const toTriBool = (value: boolean | undefined): TriBool => (value === undefined ? "unset" : value ? "on" : "off")
const fromTriBool = (value: TriBool): boolean | undefined => (value === "unset" ? undefined : value === "on")

const ENABLED_ITEMS: ReadonlyArray<SelectItem<TriBool>> = [
  { value: "unset", label: "Use app default (Off)" },
  { value: "on", label: "On by default" },
  { value: "off", label: "Off by default" }
]

const SPOILER_ITEMS: ReadonlyArray<SelectItem<TriBool>> = [
  { value: "unset", label: "Use app default (Off)" },
  { value: "on", label: "On by default" },
  { value: "off", label: "Off by default" }
]

type ContractChoice = "unset" | StoryOutputContract
const CONTRACT_ITEMS: ReadonlyArray<SelectItem<ContractChoice>> = [
  { value: "unset", label: "Use app default (Send tool)" },
  { value: "send_message", label: "Send tool" },
  { value: "final_text", label: "Plain answer" },
  { value: "both", label: "Either" }
]

type WorkflowChoice = "unset" | SplitWorkflowMode
const WORKFLOW_ITEMS: ReadonlyArray<SelectItem<WorkflowChoice>> = [
  { value: "unset", label: "Use account / chat default" },
  ...SPLIT_WORKFLOW_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))
]

type SidecarTimingChoice = "unset" | SidecarTiming
const SIDECAR_TIMING_ITEMS: ReadonlyArray<SelectItem<SidecarTimingChoice>> = [
  { value: "unset", label: "Use account default (After write)" },
  { value: "after_write", label: "After write (non-blocking)" },
  { value: "during_write", label: "During write (parallel after Prep)" }
]

const MCP_ITEMS: ReadonlyArray<SelectItem<TriBool>> = [
  { value: "unset", label: "Account setting" },
  { value: "on", label: "On with preset" },
  { value: "off", label: "Off with preset" }
]

function OptionalIntField({
  label,
  about,
  value,
  min,
  max,
  fallback,
  onSave
}: {
  label: string
  about: string
  value: number | undefined
  min: number
  max: number
  fallback: number
  onSave: (next: number | undefined) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const text = draft ?? (value === undefined ? "" : String(value))
  const trimmed = text.trim()
  const parsed = Number(trimmed)
  const valid = trimmed === "" || (/^\d+$/.test(trimmed) && parsed >= min && parsed <= max)
  const commit = () => {
    setDraft(null)
    if (!valid) return
    onSave(trimmed === "" ? undefined : parsed)
  }
  return (
    <Field
      label={label}
      about={about}
      description={value === undefined ? `App default (${fallback.toLocaleString()}).` : undefined}
      error={
        valid
          ? null
          : `Leave empty for default, or enter a whole number from ${min.toLocaleString()} to ${max.toLocaleString()}.`
      }
    >
      <div className="flex items-center gap-2">
        <Input
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          placeholder={String(fallback)}
          value={text}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit()
          }}
        />
        {value !== undefined && (
          <Button
            variant="ghost"
            className="h-8 shrink-0 px-2 text-xs"
            hint="Use the app default."
            onClick={() => {
              setDraft(null)
              onSave(undefined)
            }}
          >
            Reset
          </Button>
        )}
      </div>
    </Field>
  )
}

/** Optional story tools & MCP server defaults carried by a prompt preset. */
export function AgentDefaultsSettings({ store, workflow = false }: { store: EditorStore; workflow?: boolean }) {
  const defaults = useValue<PresetAgentDefaults | undefined>(store, PATH)
  const replyToolsResult = useAtomValue(replyToolsAtom)
  const serversResult = useAtomValue(storyServersAtom)
  const available = AsyncResult.isSuccess(replyToolsResult) ? replyToolsResult.value : null
  const servers = AsyncResult.isSuccess(serversResult) ? serversResult.value : null
  const currentPrepPick = defaults?.prep_model
  const currentPostPick = defaults?.post_sync_model
  const currentSidecarPick = defaults?.sidecar_model
  const currentImagePick = defaults?.image_model
  const extraPicks = useMemo(
    () =>
      [currentPrepPick, currentPostPick, currentSidecarPick].filter((p): p is string => Boolean(p && p.includes(" "))),
    [currentPrepPick, currentPostPick, currentSidecarPick]
  )
  const { choices: modelChoices } = useModelChoiceList(true, extraPicks)
  const { choices: imageModelChoices } = useImageModelChoiceList(true, currentImagePick ?? null)
  const prepModelChoices = useMemo<ReadonlyArray<ModelChoice>>(
    () => [
      { value: "same", label: "Same as reply model", description: "Run Prep on the same model as Write" },
      { value: "summary", label: "This chat's summary model", description: "Uses this chat's summary model when set" },
      ...modelChoices.filter((c) => c.value.includes(" "))
    ],
    [modelChoices]
  )
  const postSyncModelChoices = useMemo<ReadonlyArray<ModelChoice>>(
    () => [
      { value: "off", label: "Off", description: "No post-reply state sync pass" },
      { value: "prep", label: "Same as prep model", description: "Runs post-sync on the Prep model" },
      { value: "write", label: "Same as reply model", description: "Runs post-sync on the reply model" },
      { value: "summary", label: "This chat's summary model", description: "Uses this chat's summary model when set" },
      ...modelChoices.filter((c) => c.value.includes(" "))
    ],
    [modelChoices]
  )
  const sidecarModelChoices = useMemo<ReadonlyArray<ModelChoice>>(
    () => [
      { value: "off", label: "Off", description: "No parallel sidecar pass" },
      { value: "prep", label: "Same as prep model", description: "Runs sidecar on the Prep model (shares KV cache)" },
      {
        value: "write",
        label: "Same as reply model",
        description: "Runs sidecar on the reply model (shares KV cache)"
      },
      { value: "summary", label: "This chat's summary model", description: "Uses this chat's summary model when set" },
      ...modelChoices.filter((c) => c.value.includes(" "))
    ],
    [modelChoices]
  )

  const save = (next: PresetAgentDefaultsInput | undefined) => {
    store.setValue(PATH, cleanPresetAgentDefaults(next))
  }
  const patch = (changes: PresetAgentDefaultsInput) => {
    save({ ...(defaults ?? {}), ...changes })
  }

  const mcpList = defaults?.mcp_servers ?? []
  const mcpById = new Map(mcpList.map((entry) => [entry.id, entry]))
  const knownServerIds = new Set((servers ?? []).map((server) => server.connectionId as string))
  const danglingMcp = servers === null ? [] : mcpList.filter((entry) => !knownServerIds.has(entry.id))

  const updateMcp = (id: string, next: PresetMcpServer | null) => {
    const rest = mcpList.filter((entry) => entry.id !== id)
    patch({ mcp_servers: next === null ? rest : [...rest, next] })
  }

  const hasAny = defaults !== undefined && Object.keys(defaults).length > 0

  return (
    <Card>
      <CardHeader
        title={workflow ? "Turn workflow and limits" : "Tool defaults"}
        about="Optional defaults for This chat → Tools whenever this preset is active. Any setting changed on a chat overrides this preset until reset. MCP server selections stay on this instance and are never exported."
        actions={
          hasAny && !workflow ? (
            <Button
              variant="ghost"
              className="h-8 px-2 text-xs"
              hint="Clears tool and workflow defaults on this preset so chats follow app defaults."
              onClick={() => save(undefined)}
            >
              Clear tool and workflow defaults
            </Button>
          ) : undefined
        }
      />
      <div className="flex flex-col gap-4" data-preset-agent-defaults="">
        {!workflow && (
          <Field label="Story tools" about="Whether Tools starts on or off for chats using this preset.">
            <Select<TriBool>
              items={ENABLED_ITEMS}
              value={toTriBool(defaults?.enabled)}
              onValueChange={(next) => patch({ enabled: fromTriBool(next) })}
            />
          </Field>
        )}

        {workflow && defaults?.enabled === false && (
          <p className="text-sm text-muted">
            Story tools are off. Enable them under Tool defaults to configure the workflow.
          </p>
        )}
        {!workflow && defaults?.enabled !== false && (
          <>
            <Fieldset
              legend="Allowed built-in tools"
              about="Choose which built-in tools are checked by default when this preset is active."
            >
              {defaults?.tools === undefined ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm text-muted">Using the app default tool list.</p>
                  <Button
                    variant="ghost"
                    className="h-8 px-2 text-xs"
                    disabled={available === null}
                    hint="Pick a custom default set of built-in tools for this preset."
                    onClick={() => {
                      if (available) patch({ tools: [...available.defaultTools] })
                    }}
                  >
                    Customize
                  </Button>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs text-muted">
                      {defaults.tools.length} {defaults.tools.length === 1 ? "tool" : "tools"} enabled by default.
                    </p>
                    <Button
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      hint="Use the app default tool list instead."
                      onClick={() => patch({ tools: undefined })}
                    >
                      Reset to app default
                    </Button>
                  </div>
                  {available ? (
                    available.tools.map((tool) => {
                      const current = defaults.tools ?? []
                      const checked = current.includes(tool.id)
                      return (
                        <Checkbox
                          key={tool.id}
                          checked={checked}
                          hintInline={false}
                          hint={`Default ${tool.explanation} ${checked ? "off" : "on"} for this preset.`}
                          onCheckedChange={(next) =>
                            patch({
                              tools: available.tools
                                .map((t) => t.id)
                                .filter((id) => (id === tool.id ? next : current.includes(id)))
                            })
                          }
                        >
                          {tool.explanation}
                        </Checkbox>
                      )
                    })
                  ) : (
                    <p className="text-sm text-muted">Loading tools…</p>
                  )}
                </div>
              )}
            </Fieldset>

            <Fieldset
              legend="MCP servers for this preset"
              about="Choose MCP servers from this Dreamspan instance to turn on (or off) automatically whenever this preset is active. Stored by local server id only — never included when exporting this preset."
            >
              <div className="flex flex-col gap-2.5" data-preset-mcp-servers="">
                {servers === null ? (
                  <p className="text-sm text-muted">Loading MCP servers…</p>
                ) : servers.length === 0 && danglingMcp.length === 0 ? (
                  <p className="text-sm text-muted">
                    No MCP servers configured. Add one in{" "}
                    <Link to="/settings/mcp" className="text-accent underline-offset-4 hover:underline">
                      Settings → MCP servers
                    </Link>
                    .
                  </p>
                ) : (
                  <>
                    {servers.map((server) => {
                      const entry = mcpById.get(server.connectionId)
                      const mode: TriBool = entry === undefined ? "unset" : entry.enabled ? "on" : "off"
                      const none = server.allowedTools === 0
                      return (
                        <div
                          key={server.connectionId}
                          className="flex flex-col gap-1.5 rounded-md border border-border px-3 py-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="truncate text-sm font-medium">{server.name}</div>
                              <div className="text-xs text-muted">
                                {none
                                  ? "No tools allowed in Settings → MCP servers"
                                  : `${server.allowedTools} ${server.allowedTools === 1 ? "tool" : "tools"} · Account default: ${server.stories ? "on" : "off"}`}
                              </div>
                            </div>
                            <div className="w-44 shrink-0">
                              <Select<TriBool>
                                ariaLabel={`MCP server ${server.name} default for this preset`}
                                items={MCP_ITEMS}
                                value={mode}
                                disabled={none && mode === "unset"}
                                onValueChange={(next) => {
                                  if (next === "unset") updateMcp(server.connectionId, null)
                                  else
                                    updateMcp(server.connectionId, {
                                      id: server.connectionId,
                                      enabled: next === "on",
                                      ...(next === "on" && entry?.helper !== undefined ? { helper: entry.helper } : {}),
                                      ...(next === "on" && entry?.sidecar !== undefined
                                        ? { sidecar: entry.sidecar }
                                        : {})
                                    })
                                }}
                              />
                            </div>
                          </div>
                          {mode === "on" && !none && (
                            <div className="flex flex-col gap-1 pt-0.5">
                              <Checkbox
                                checked={entry?.helper === true}
                                hintInline={false}
                                hint={`Default story helper access to ${server.name} for chats using this preset. Enable only for read-only servers.`}
                                onCheckedChange={(next) =>
                                  updateMcp(server.connectionId, {
                                    id: server.connectionId,
                                    enabled: true,
                                    ...(next ? { helper: true } : {}),
                                    ...(entry?.sidecar === true ? { sidecar: true } : {})
                                  })
                                }
                              >
                                <span className="text-xs text-muted">Also allow in story helper (read-only)</span>
                              </Checkbox>
                              <Checkbox
                                checked={entry?.sidecar === true}
                                hintInline={false}
                                hint={`Default sidecar access to ${server.name} for chats using this preset.`}
                                onCheckedChange={(next) =>
                                  updateMcp(server.connectionId, {
                                    id: server.connectionId,
                                    enabled: true,
                                    ...(entry?.helper === true ? { helper: true } : {}),
                                    ...(next ? { sidecar: true } : {})
                                  })
                                }
                              >
                                <span className="text-xs text-muted">Also allow in sidecar</span>
                              </Checkbox>
                            </div>
                          )}
                        </div>
                      )
                    })}
                    {danglingMcp.map((entry) => (
                      <div
                        key={entry.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm text-muted"
                      >
                        <span>An MCP server no longer in this instance</span>
                        <Button variant="ghost" className="h-7 px-2 text-xs" onClick={() => updateMcp(entry.id, null)}>
                          Remove
                        </Button>
                      </div>
                    ))}
                  </>
                )}
                <p className="text-xs text-muted">
                  Instance-local: MCP server links stay on your Dreamspan instance and are never exported with the
                  preset.
                </p>
              </div>
            </Fieldset>
          </>
        )}
        {workflow && defaults?.enabled !== false && (
          <div className="grid min-w-0 grid-cols-1 gap-4 @min-[55rem]:grid-cols-2 @min-[55rem]:items-start">
            <Field
              label="Turn workflow"
              about="Portable default phase layout for chats using this preset (Single model, Agent + plain writer, Research + plain writer, or Research + agent writer)."
              description={SPLIT_WORKFLOW_OPTIONS.find((opt) => opt.value === defaults?.split_mode)?.description}
            >
              <Select<WorkflowChoice>
                items={WORKFLOW_ITEMS}
                value={defaults?.split_mode ?? "unset"}
                onValueChange={(next) => patch({ split_mode: next === "unset" ? undefined : next })}
              />
            </Field>

            <Field
              label="Prep / tools model"
              about="Optional default model for the Prep phase whenever this preset is active. Stored locally by model id — never exported with the preset."
            >
              <ModelSelect
                items={prepModelChoices}
                value={defaults?.prep_model ?? null}
                onValueChange={(next) => patch({ prep_model: next })}
                placeholder="Use account default"
                ariaLabel="Prep / tools model default for this preset"
                clear={{
                  label: "Use account default",
                  hint: "Clear this preset's Prep / tools model default so chats follow your account setting.",
                  onClear: () => patch({ prep_model: undefined })
                }}
              />
            </Field>

            <Field
              label="Post-reply note sync"
              about="Portable default: whether to run a post-reply pass to update notes, HUD, or presence after the reply is written (works with any turn workflow)."
            >
              <Select<TriBool>
                items={SPOILER_ITEMS}
                value={toTriBool(defaults?.post_sync)}
                onValueChange={(next) => patch({ post_sync: fromTriBool(next) })}
              />
            </Field>

            <Field
              label="Post-reply sync model"
              about="Optional instance-local model override for the post-reply sync pass whenever this preset is active. Stored locally by model id — never exported with the preset."
            >
              <ModelSelect
                items={postSyncModelChoices}
                value={defaults?.post_sync_model ?? null}
                onValueChange={(next) => patch({ post_sync_model: next })}
                placeholder="Use account / post-sync default"
                ariaLabel="Post-reply sync model default for this preset"
                clear={{
                  label: "Use account default",
                  hint: "Clear this preset's Post-reply sync model override so chats follow your account setting.",
                  onClear: () => patch({ post_sync_model: undefined })
                }}
              />
            </Field>

            <Field
              label="Sidecar pass"
              about="Portable default: whether to run a non-blocking parallel/background sidecar agent pass (for media generation, scene assets, or MCP side effects)."
            >
              <Select<TriBool>
                items={SPOILER_ITEMS}
                value={toTriBool(defaults?.sidecar)}
                onValueChange={(next) => patch({ sidecar: fromTriBool(next) })}
              />
            </Field>

            <Field
              label="Sidecar timing"
              about="When the sidecar runs relative to Write: After write sees the finished reply; During write runs alongside Write right after Prep."
            >
              <Select<SidecarTimingChoice>
                items={SIDECAR_TIMING_ITEMS}
                value={defaults?.sidecar_timing ?? "unset"}
                onValueChange={(next) => patch({ sidecar_timing: next === "unset" ? undefined : next })}
              />
            </Field>

            <Field
              label="Sidecar model"
              about="Optional instance-local model override for the sidecar phase whenever this preset is active. Stored locally by model id — never exported with the preset."
            >
              <ModelSelect
                items={sidecarModelChoices}
                value={defaults?.sidecar_model ?? null}
                onValueChange={(next) => patch({ sidecar_model: next })}
                placeholder="Use account / sidecar default"
                ariaLabel="Sidecar model default for this preset"
                clear={{
                  label: "Use account default",
                  hint: "Clear this preset's Sidecar model override so chats follow your account setting.",
                  onClear: () => patch({ sidecar_model: undefined })
                }}
              />
            </Field>

            <Field
              label="Image generation model"
              about="Optional instance-local image model override for generate_image whenever this preset is active. Stored locally by model id — never exported with the preset."
            >
              <ModelSelect
                items={imageModelChoices}
                value={defaults?.image_model ?? null}
                onValueChange={(next) => patch({ image_model: next })}
                placeholder="Use account default (Settings → Image models)"
                ariaLabel="Image generation model default for this preset"
                clear={{
                  label: "Use account default",
                  hint: "Clear this preset's image model override so chats follow Settings → Image models.",
                  onClear: () => patch({ image_model: undefined })
                }}
              />
            </Field>

            <Field
              label="Spoiler-safe steps (DM mode)"
              about="Keep streaming tool steps collapsed under a neutral badge while still showing public dice rolls."
            >
              <Select<TriBool>
                items={SPOILER_ITEMS}
                value={toTriBool(defaults?.spoiler_safe)}
                onValueChange={(next) => patch({ spoiler_safe: fromTriBool(next) })}
              />
            </Field>

            <Field label="How the reply is given" about="Default output contract for chats using this preset.">
              <Select<ContractChoice>
                items={CONTRACT_ITEMS}
                value={defaults?.output_contract ?? "unset"}
                onValueChange={(next) => patch({ output_contract: next === "unset" ? undefined : next })}
              />
            </Field>

            <OptionalIntField
              label="Model requests per reply"
              about={`Default request cap per agent reply (1 to ${MAX_REQUEST_CAP}).`}
              value={defaults?.request_cap}
              min={1}
              max={MAX_REQUEST_CAP}
              fallback={DEFAULT_REQUEST_CAP}
              onSave={(request_cap) => patch({ request_cap })}
            />

            <OptionalIntField
              label="Working context budget (tokens)"
              about={`Default token budget for pinned working references (${MIN_WORKING_BUDGET.toLocaleString()} to ${MAX_WORKING_BUDGET.toLocaleString()}).`}
              value={defaults?.working_budget}
              min={MIN_WORKING_BUDGET}
              max={MAX_WORKING_BUDGET}
              fallback={DEFAULT_WORKING_BUDGET}
              onSave={(working_budget) => patch({ working_budget })}
            />
          </div>
        )}
      </div>
    </Card>
  )
}
