// Live code-backed registry of built-in Story Workflows (spec/WORKFLOWS.md §3, §8).
// Served directly from code (not frozen one-time database seeds) so prompt and pipeline
// improvements take effect immediately on deploy for every chat referencing `builtin:<id>`.
import { DEFAULT_REQUEST_CAP } from "../agentLimits.ts"
import { DEFAULT_POST_SYNC_PROMPT, DEFAULT_PREP_PROMPT, DEFAULT_SIDECAR_PROMPT } from "../agentInstructions.ts"
import { WORKFLOW_SCHEMA_VERSION, type WorkflowDoc } from "../docs/workflow.ts"
import { STORY_HELPER } from "../subagents.ts"
import { canonicalDocHash } from "./docHash.ts"
import { builtinIdOf, builtinModelSlot, builtinPresetSlot, builtinRefOf, builtinToolSlot } from "./slots.ts"

export const DEFAULT_WORKFLOW_REF = "builtin:plain"

export interface BuiltinWorkflow {
  readonly id: string
  readonly ref: string
  readonly label: string
  readonly description: string
  readonly order: number
  readonly doc: WorkflowDoc
  readonly docHash: string
}

const RESEARCH_TOOLS: ReadonlyArray<string> = [
  "expand_summary",
  "search_summaries",
  "search_chat",
  "read_messages",
  "lookup_lore",
  "list_notes",
  "pin_context",
  "unpin_context",
  "ref_list_files",
  "ref_search_files",
  "ref_read_file"
]

const DM_MUTATION_TOOLS: ReadonlyArray<string> = ["write_note", "edit_note", "switch_note", "set_presence", "edit_card"]

const MAP_TOOLS: ReadonlyArray<string> = ["read_board", "edit_board", "preview_board", "query_board"]

/** With the maps: art for them is found and looked at first. A bound `images` slot adds `generate_image`. */
const MAP_ART_TOOLS: ReadonlyArray<string> = ["list_assets", "inspect_image"]

const GM_ALL_TOOLS: ReadonlyArray<string> = [
  "roll_dice",
  ...RESEARCH_TOOLS,
  ...DM_MUTATION_TOOLS,
  ...MAP_TOOLS,
  ...MAP_ART_TOOLS
]

const mapImagesSlot = builtinToolSlot("images", {
  description: "Optional image models and MCP servers for the Game Master to create map artwork."
})

const SCRIBE_TOOLS: ReadonlyArray<string> = ["list_notes", ...DM_MUTATION_TOOLS, "unpin_context"]

const VISUAL_ASSET_TOOLS: ReadonlyArray<string> = [
  "list_assets",
  "inspect_image",
  "attach_image",
  "set_chat_background",
  "save_asset"
]

const RESEARCHER_INSTRUCTIONS =
  "You are a behind-the-scenes research librarian preparing context before another model writes the reply. Only look up lore, past events, notes, or reference files when the turn genuinely needs information not already in context. Do NOT write story prose, decide how the scene unfolds, or script NPC dialogue or reactions. Batch independent read calls in parallel. If this is routine dialogue or everything needed is already in context, finish immediately with an empty brief—doing nothing is the right default."

const GAME_MASTER_INSTRUCTIONS = `${DEFAULT_PREP_PROMPT} Keep a map only when positions matter to play: update it when what is on it moves, opens or appears, and leave it alone on other turns. If your brief mentions something still hidden on the map, say that it is hidden. Use image tools only to find, check or make art for a map.`

const GAME_MASTER_ILLUSTRATED_INSTRUCTIONS = `${GAME_MASTER_INSTRUCTIONS} If the turn introduces a major visual moment, new location, or atmosphere shift worth illustrating, you may also pass a brief visual cue to the Illustrator; leave the Illustrator handoff empty on routine turns.`

const defineWorkflow = (entry: {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly order: number
  readonly doc: WorkflowDoc
}): BuiltinWorkflow => ({
  id: entry.id,
  ref: builtinRefOf(entry.id),
  label: entry.label,
  description: entry.description,
  order: entry.order,
  doc: entry.doc,
  docHash: canonicalDocHash(entry.doc)
})

export const BUILTIN_WORKFLOWS: ReadonlyArray<BuiltinWorkflow> = [
  defineWorkflow({
    id: "plain",
    label: "Plain chat",
    description: "Standard roleplay chat with no agentic tools or extra stages.",
    order: 10,
    doc: {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      description: "Standard roleplay chat with no agentic tools or extra stages.",
      slots: {
        models: [builtinModelSlot("main")],
        presets: [builtinPresetSlot("main")],
        tools: []
      },
      stages: [
        {
          id: "reply",
          name: "Reply",
          enabled: true,
          kind: "reply",
          after: [],
          blocking: true,
          modelSlot: "main",
          presetSlot: "main",
          builtinTools: [],
          toolSlots: [],
          instructions: "",
          handoffs: []
        }
      ]
    }
  }),

  defineWorkflow({
    id: "story-tools",
    label: "Story tools",
    description:
      "Single-model agentic roleplay with history search, lore, notes, working-context pins, reference files, and an optional story helper.",
    order: 20,
    doc: {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      description:
        "Single-model agentic roleplay with history search, lore, notes, working-context pins, reference files, and an optional story helper.",
      slots: {
        models: [
          builtinModelSlot("main"),
          builtinModelSlot("subagents", "Models available to the story helper subagent (ask_helper).")
        ],
        presets: [builtinPresetSlot("main")],
        tools: [
          builtinToolSlot("extra", {
            description: "Optional extra MCP servers, plugin tools, or built-ins offered directly to the reply model."
          })
        ]
      },
      stages: [
        {
          id: "reply",
          name: "Reply",
          enabled: true,
          kind: "reply",
          after: [],
          blocking: true,
          modelSlot: "main",
          presetSlot: "main",
          subagentModelSlot: "subagents",
          builtinTools: [...RESEARCH_TOOLS, ...DM_MUTATION_TOOLS, STORY_HELPER],
          toolSlots: ["extra"],
          instructions: "",
          handoffs: [],
          outputContract: "send_message",
          requestCap: DEFAULT_REQUEST_CAP
        }
      ]
    }
  }),

  defineWorkflow({
    id: "research-writer",
    label: "Research + Writer",
    description:
      "A fast Researcher stage gathers lore, history, notes, and reference files before a clean zero-tool Writer drafts prose.",
    order: 30,
    doc: {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      description:
        "A fast Researcher stage gathers lore, history, notes, and reference files before a clean zero-tool Writer drafts prose.",
      slots: {
        models: [
          builtinModelSlot("main"),
          builtinModelSlot("fast", "Runs the Researcher stage before the reply is written.")
        ],
        presets: [builtinPresetSlot("main"), builtinPresetSlot("fast", "Prompt preset used by the Researcher stage.")],
        tools: [
          builtinToolSlot("research", {
            description: "Optional external lore, compendium, or search MCP servers for the Researcher."
          })
        ]
      },
      stages: [
        {
          id: "researcher",
          name: "Researcher",
          enabled: true,
          kind: "stage",
          after: [],
          blocking: true,
          modelSlot: "fast",
          presetSlot: "fast",
          builtinTools: [...RESEARCH_TOOLS],
          toolSlots: ["research"],
          instructions: RESEARCHER_INSTRUCTIONS,
          handoffs: [{ to: "reply", mode: "required", allowEmpty: true }],
          includeAutoSummary: true,
          requestCap: DEFAULT_REQUEST_CAP
        },
        {
          id: "reply",
          name: "Reply",
          enabled: true,
          kind: "reply",
          after: ["researcher"],
          blocking: true,
          modelSlot: "main",
          presetSlot: "main",
          builtinTools: [],
          toolSlots: [],
          instructions: "",
          handoffs: []
        }
      ]
    }
  }),

  defineWorkflow({
    id: "ttrpg-gm",
    label: "TTRPG (GM + Writer)",
    description:
      "Behind-the-scenes Game Master handles dice, rules, lore, and notes; a zero-tool Writer crafts prose; a State Scribe records durable changes.",
    order: 40,
    doc: {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      description:
        "Behind-the-scenes Game Master handles dice, rules, lore, and notes; a zero-tool Writer crafts prose; a State Scribe records durable changes.",
      spoiler_safe: true,
      slots: {
        models: [builtinModelSlot("main"), builtinModelSlot("agent", "Runs the Game Master and State Scribe stages.")],
        presets: [
          builtinPresetSlot("main"),
          builtinPresetSlot("agent", "Prompt preset used by the Game Master and State Scribe stages.")
        ],
        tools: [
          builtinToolSlot("research", {
            description: "Optional rulebook, compendium, or lore MCP servers for the Game Master."
          }),
          mapImagesSlot
        ]
      },
      stages: [
        {
          id: "game_master",
          name: "Game Master",
          enabled: true,
          kind: "stage",
          after: [],
          blocking: true,
          modelSlot: "agent",
          presetSlot: "agent",
          builtinTools: [...GM_ALL_TOOLS],
          toolSlots: ["research", "images"],
          instructions: GAME_MASTER_INSTRUCTIONS,
          handoffs: [{ to: "reply", mode: "required" }],
          includeAutoSummary: true,
          allowPass: true,
          requestCap: DEFAULT_REQUEST_CAP
        },
        {
          id: "reply",
          name: "Reply",
          enabled: true,
          kind: "reply",
          after: ["game_master"],
          blocking: true,
          modelSlot: "main",
          presetSlot: "main",
          builtinTools: [],
          toolSlots: [],
          instructions: "",
          handoffs: []
        },
        {
          id: "state_scribe",
          name: "State Scribe",
          enabled: true,
          kind: "stage",
          after: ["reply"],
          blocking: true,
          modelSlot: "agent",
          presetSlot: "agent",
          builtinTools: [...SCRIBE_TOOLS],
          toolSlots: [],
          instructions: DEFAULT_POST_SYNC_PROMPT,
          handoffs: [],
          receiveReplyReasoning: true,
          requestCap: DEFAULT_REQUEST_CAP
        }
      ]
    }
  }),

  defineWorkflow({
    id: "ttrpg-research-gm",
    label: "TTRPG (Research + GM Writer)",
    description:
      "A fast Researcher offloads lore, history, and MCP lookups while the main Writer owns dice rolls, notes/HUD, presence, and prose.",
    order: 50,
    doc: {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      description:
        "A fast Researcher offloads lore, history, and MCP lookups while the main Writer owns dice rolls, notes/HUD, presence, and prose.",
      spoiler_safe: true,
      slots: {
        models: [builtinModelSlot("main"), builtinModelSlot("fast", "Runs the Researcher stage before the GM Writer.")],
        presets: [builtinPresetSlot("main"), builtinPresetSlot("fast", "Prompt preset used by the Researcher stage.")],
        tools: [
          builtinToolSlot("research", {
            description: "Optional rulebook, compendium, or lore MCP servers for the Researcher."
          }),
          mapImagesSlot
        ]
      },
      stages: [
        {
          id: "researcher",
          name: "Researcher",
          enabled: true,
          kind: "stage",
          after: [],
          blocking: true,
          modelSlot: "fast",
          presetSlot: "fast",
          builtinTools: [...RESEARCH_TOOLS],
          toolSlots: ["research"],
          instructions: RESEARCHER_INSTRUCTIONS,
          handoffs: [{ to: "reply", mode: "required", allowEmpty: true }],
          includeAutoSummary: true,
          requestCap: DEFAULT_REQUEST_CAP
        },
        {
          id: "reply",
          name: "Reply",
          enabled: true,
          kind: "reply",
          after: ["researcher"],
          blocking: true,
          modelSlot: "main",
          presetSlot: "main",
          builtinTools: ["roll_dice", "list_notes", ...DM_MUTATION_TOOLS, ...MAP_TOOLS, ...MAP_ART_TOOLS],
          toolSlots: ["images"],
          instructions: "",
          handoffs: [],
          outputContract: "send_message",
          requestCap: DEFAULT_REQUEST_CAP
        }
      ]
    }
  }),

  defineWorkflow({
    id: "illustrated",
    label: "Illustrated RP",
    description:
      "Clean zero-tool prose reply followed by a non-blocking background Illustrator for scene illustrations and chat backgrounds.",
    order: 60,
    doc: {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      description:
        "Clean zero-tool prose reply followed by a non-blocking background Illustrator for scene illustrations and chat backgrounds.",
      slots: {
        models: [
          builtinModelSlot("main"),
          builtinModelSlot("vision", "Runs the background Illustrator stage to direct and inspect images.")
        ],
        presets: [
          builtinPresetSlot("main"),
          builtinPresetSlot("vision", "Prompt preset used by the background Illustrator stage.")
        ],
        tools: [
          builtinToolSlot("images", {
            required: true,
            description: "Bind one or more native image models and/or image-generating MCP servers."
          })
        ]
      },
      stages: [
        {
          id: "reply",
          name: "Reply",
          enabled: true,
          kind: "reply",
          after: [],
          blocking: true,
          modelSlot: "main",
          presetSlot: "main",
          builtinTools: [],
          toolSlots: [],
          instructions: "",
          handoffs: []
        },
        {
          id: "illustrator",
          name: "Illustrator",
          enabled: true,
          kind: "stage",
          after: ["reply"],
          blocking: false,
          modelSlot: "vision",
          presetSlot: "vision",
          builtinTools: [...VISUAL_ASSET_TOOLS],
          toolSlots: ["images"],
          instructions: DEFAULT_SIDECAR_PROMPT,
          handoffs: [],
          requestCap: DEFAULT_REQUEST_CAP
        }
      ]
    }
  }),

  defineWorkflow({
    id: "ttrpg-illustrated",
    label: "TTRPG + Illustrated",
    description:
      "Full TTRPG pipeline (Game Master, zero-tool Writer, State Scribe) plus a background Illustrator with optional visual cues from the GM.",
    order: 70,
    doc: {
      schema_version: WORKFLOW_SCHEMA_VERSION,
      description:
        "Full TTRPG pipeline (Game Master, zero-tool Writer, State Scribe) plus a background Illustrator with optional visual cues from the GM.",
      spoiler_safe: true,
      slots: {
        models: [
          builtinModelSlot("main"),
          builtinModelSlot("agent", "Runs the Game Master and State Scribe stages."),
          builtinModelSlot("vision", "Runs the background Illustrator stage to direct and inspect images.")
        ],
        presets: [
          builtinPresetSlot("main"),
          builtinPresetSlot("agent", "Prompt preset used by the Game Master and State Scribe stages."),
          builtinPresetSlot("vision", "Prompt preset used by the background Illustrator stage.")
        ],
        tools: [
          builtinToolSlot("research", {
            description: "Optional rulebook, compendium, or lore MCP servers for the Game Master."
          }),
          builtinToolSlot("images", {
            required: true,
            description: "The Game Master and Illustrator share these image models and MCP servers."
          })
        ]
      },
      stages: [
        {
          id: "game_master",
          name: "Game Master",
          enabled: true,
          kind: "stage",
          after: [],
          blocking: true,
          modelSlot: "agent",
          presetSlot: "agent",
          builtinTools: [...GM_ALL_TOOLS],
          toolSlots: ["research", "images"],
          instructions: GAME_MASTER_ILLUSTRATED_INSTRUCTIONS,
          handoffs: [
            { to: "reply", mode: "required" },
            { to: "illustrator", mode: "optional" }
          ],
          includeAutoSummary: true,
          allowPass: true,
          requestCap: DEFAULT_REQUEST_CAP
        },
        {
          id: "reply",
          name: "Reply",
          enabled: true,
          kind: "reply",
          after: ["game_master"],
          blocking: true,
          modelSlot: "main",
          presetSlot: "main",
          builtinTools: [],
          toolSlots: [],
          instructions: "",
          handoffs: []
        },
        {
          id: "state_scribe",
          name: "State Scribe",
          enabled: true,
          kind: "stage",
          after: ["reply"],
          blocking: true,
          modelSlot: "agent",
          presetSlot: "agent",
          builtinTools: [...SCRIBE_TOOLS],
          toolSlots: [],
          instructions: DEFAULT_POST_SYNC_PROMPT,
          handoffs: [],
          receiveReplyReasoning: true,
          requestCap: DEFAULT_REQUEST_CAP
        },
        {
          id: "illustrator",
          name: "Illustrator",
          enabled: true,
          kind: "stage",
          after: ["reply"],
          blocking: false,
          modelSlot: "vision",
          presetSlot: "vision",
          builtinTools: [...VISUAL_ASSET_TOOLS],
          toolSlots: ["images"],
          instructions: DEFAULT_SIDECAR_PROMPT,
          handoffs: [],
          requestCap: DEFAULT_REQUEST_CAP
        }
      ]
    }
  })
]

const workflowById = new Map<string, BuiltinWorkflow>(BUILTIN_WORKFLOWS.map((entry) => [entry.id, entry]))

/** Looks up a built-in workflow by bare ID (`"plain"`) or full ref (`"builtin:plain"`). */
export const getBuiltinWorkflow = (idOrRef: string): BuiltinWorkflow | undefined => {
  const id = builtinIdOf(idOrRef) ?? idOrRef
  return workflowById.get(id)
}

export const listBuiltinWorkflows = (): ReadonlyArray<BuiltinWorkflow> => BUILTIN_WORKFLOWS
