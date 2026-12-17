import { SEND_NUDGE_PROMPT } from "@dreamspan/shared/agentInstructions.ts"
import type { FieldPath } from "@dreamspan/shared/editing.ts"
import { endOfRequestText } from "@dreamspan/shared/endOfRequest.ts"

export const presetSectionKey = (layout: "column" | "document", ref: string) => `presetSection:${layout}:${ref}`

export const presetPages = [
  { value: "prompts", label: "Prompts", description: "Prompt order, options and attached lorebooks.", sections: [] },
  {
    value: "context",
    label: "Context",
    description: "Examples, chat starters, formatting and history.",
    sections: [
      { id: "examples", label: "Text & examples", detail: "Example dialogue and blank lines" },
      { id: "starters", label: "Chat starters", detail: "New chats, examples and empty turns" },
      { id: "format", label: "Formatting", detail: "Characters, scenarios and lorebooks" },
      { id: "history", label: "Chat history", detail: "Merged chats and separate contexts" }
    ]
  },
  {
    value: "replies",
    label: "Replies",
    description: "Final instructions, prefill and thinking.",
    sections: [
      { id: "end", label: "End of request", detail: "Who speaks, continuation and guidance" },
      { id: "prefill", label: "Prefill", detail: "Reply prefixes and continuation spacing" },
      { id: "thinking", label: "Thinking", detail: "Tags and reasoning history" }
    ]
  },
  {
    value: "tools",
    label: "Tools",
    description: "Story tools, model workflow and recovery instructions.",
    sections: [
      { id: "defaults", label: "Tool defaults", detail: "Built-in tools and MCP servers" },
      { id: "workflow", label: "Workflow", detail: "Models, reply format and limits" },
      { id: "split", label: "Split models", detail: "Prep, post-reply and sidecar instructions" },
      { id: "nudge", label: "Unsent replies", detail: "Reminder to use the send tool" }
    ]
  },
  {
    value: "scripts",
    label: "Scripts",
    description: "Regex scripts, panel permissions and saved media.",
    sections: [
      { id: "regex", label: "Regex scripts", detail: "Text replacements and approval" },
      { id: "panels", label: "Panels & media", detail: "Scripts, network access and saved files" }
    ]
  }
] as const

export type PresetSection = "prompts" | (typeof presetPages)[number]["sections"][number]["id"]

/** Inspector links and search address the document by field, independent of the editor layout. */
export function presetSectionFor([key, field]: FieldPath): PresetSection {
  switch (key) {
    case "prompts": {
      const id = String(field).replace(/^identifier=/, "")
      if (endOfRequestText(id)) return "end"
      return id === SEND_NUDGE_PROMPT.identifier ? "nudge" : "prompts"
    }
    case "utility_prompts":
      switch (field) {
        case "prep_prompt":
        case "post_sync_prompt":
        case "sidecar_prompt":
          return "split"
        case "merge_section_prompt":
        case "merge_join_prompt":
        case "absent_gap_prompt":
        case "absent_join_prompt":
          return "history"
        case "card_join_prefix":
        case "card_join_suffix":
        case "wi_format":
        case "scenario_format":
        case "personality_format":
          return "format"
        default:
          return "starters"
      }
    case "pin_examples":
    case "strip_examples":
    case "collapse_newlines":
      return "examples"
    case "prefill":
      return "prefill"
    case "reply_sections":
      return "thinking"
    case "regex":
    case "regex_approved":
      return "regex"
    case "agent_defaults":
      return "defaults"
    case "html_scripts_approved":
    case "html_network_approved":
      return "panels"
    default:
      return "prompts"
  }
}
