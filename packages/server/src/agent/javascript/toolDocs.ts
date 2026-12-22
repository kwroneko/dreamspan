// What the JavaScript catalog knows about tools beyond their frozen definitions
// (spec/JAVASCRIPT.md §4): what a call returns in `data`, where that is documented, and the groups
// the built-in tools are listed in. Nothing here is guessed from a tool's text.
import { type McpConnection, mcpOfferedToolName } from "@dreamspan/shared/mcp.ts"
import { Type } from "@earendil-works/pi-ai"

export interface ToolDoc {
  /** JSON Schema of the result's `data`. */
  readonly output?: unknown
  /** The fields of `output` worth showing in the short index. */
  readonly brief?: ReadonlyArray<string>
  readonly note?: string
  readonly aliases?: ReadonlyArray<string>
  /** Arguments and an expression over `(await …)`: `.data.total`. */
  readonly example?: { readonly args: unknown; readonly then: string }
}

const sign = Type.Union([Type.Literal(1), Type.Literal(-1)])
const integers = Type.Array(Type.Integer())

/** `DiceRollResult` (agent/tools/dice.ts), which `roll_dice` returns as `data`. */
export const diceOutput = Type.Object({
  expression: Type.String(),
  normalized: Type.String({ description: "The expression as it was read." }),
  terms: Type.Array(
    Type.Union([
      Type.Object({
        kind: Type.Literal("dice"),
        sign,
        count: Type.Integer(),
        sides: Type.Integer(),
        modifier: Type.Optional(
          Type.Object({
            kind: Type.Union([Type.Literal("kh"), Type.Literal("kl"), Type.Literal("dh"), Type.Literal("dl")]),
            count: Type.Integer()
          })
        ),
        rolls: integers,
        kept: integers,
        dropped: integers,
        subtotal: Type.Integer({ description: "Signed." })
      }),
      Type.Object({
        kind: Type.Literal("flat"),
        sign,
        value: Type.Integer(),
        subtotal: Type.Integer({ description: "Signed." })
      })
    ])
  ),
  total: Type.Integer()
})

/** By the built-in tool's name. An `outputs` entry of the same name wins (catalog.ts). */
export const builtinToolDocs: Readonly<Record<string, ToolDoc>> = {
  roll_dice: {
    output: diceOutput,
    brief: ["total"],
    note: "Every call rolls again.",
    aliases: ["random", "chance", "d20", "check"],
    example: { args: { expression: "1d20+4", reason: "Guard attack" }, then: ".data.total" }
  },
  read_board: {
    brief: ["revision", "active", "board"],
    note: "board has every item exactly; {help:true} returns the item format as text.",
    aliases: ["map", "scene", "battlemap", "tokens"],
    example: { args: {}, then: ".data.revision" }
  },
  edit_board: {
    brief: ["revision"],
    note: "This makes a map; to change one, give read_board's data.revision and patch:[{id, …}]. Pass data.revision on to the next edit. Put many items in one call.",
    aliases: ["map", "move token", "draw", "door", "reveal"],
    example: {
      args: {
        revision: "",
        board: "yard",
        set: { name: "Yard", width: 12, height: 8 },
        put: [{ id: "mira", kind: "token", x: 6, y: 5, label: "Mira" }],
        active: true
      },
      then: ".data.revision"
    }
  },
  preview_board: {
    brief: ["draft"],
    note: "To see it: showImage(result.images[0].handle). data.draft goes to edit_board. Models without vision get no image.",
    aliases: ["map", "render", "see map"],
    example: { args: { patch: [{ id: "door", open: true }] }, then: ".data.draft" }
  },
  query_board: {
    brief: ["distance", "clear", "path", "length"],
    aliases: ["map", "distance", "line of sight", "path", "route"],
    example: { args: { from: "mira", to: "guard" }, then: ".data.clear" }
  }
}

/**
 * What each MCP tool said it returns, by the name it's offered under: the `outputSchema` of the
 * catalog listing, or null where the server gave none.
 */
export const mcpOutputs = (
  connections: ReadonlyArray<Pick<McpConnection, "key" | "use" | "tools">>
): ReadonlyMap<string, unknown> =>
  new Map(
    connections.flatMap(({ key, use, tools }) =>
      tools.map((tool) => [mcpOfferedToolName(tool.exposed, key, use.offeredKey), tool.outputSchema] as const)
    )
  )

export interface ToolGroup {
  readonly id: string
  readonly label: string
  /** One line, model-facing: what its tools are for. */
  readonly description: string
  /** Exact names or trailing-* globs. */
  readonly tools: ReadonlyArray<string>
}

/** The built-in tools no skill of the run covers. */
export const builtinToolGroups: ReadonlyArray<ToolGroup> = [
  { id: "dice", label: "dice", description: "Roll dice.", tools: ["roll_dice"] },
  {
    id: "notes",
    label: "notes",
    description: "Read and change story notes.",
    tools: ["list_notes", "write_note", "edit_note", "switch_note", "read_note"]
  },
  {
    id: "history",
    label: "history",
    description: "Search and read earlier messages and summaries.",
    tools: ["search_chat", "read_messages", "expand_summary", "search_summaries", "read_run"]
  },
  { id: "lore", label: "lore", description: "Look up lorebook entries.", tools: ["lookup_lore"] },
  {
    id: "characters",
    label: "characters",
    description: "Characters present and their cards.",
    tools: ["set_presence", "edit_card"]
  },
  {
    id: "reference-files",
    label: "reference files",
    description: "List, search and read the chat's reference folder.",
    tools: ["ref_*"]
  },
  {
    id: "images",
    label: "images",
    description: "Create, inspect, save and show images.",
    tools: ["list_assets", "inspect_image", "generate_image", "attach_image", "save_asset", "set_chat_background"]
  },
  {
    id: "maps",
    label: "maps",
    description: "Read, make, preview and measure the story's maps.",
    tools: ["read_board", "edit_board", "preview_board", "query_board"]
  },
  {
    id: "story",
    label: "story",
    description: "Search and read the story this conversation is beside.",
    tools: ["search_story", "read_story", "open_story_summary", "search_story_summaries"]
  },
  {
    id: "files",
    label: "files and commands",
    description: "Read and change files, and run commands.",
    tools: ["read_file", "list_files", "search_files", "write_file", "edit_file", "bash*"]
  },
  {
    id: "agents",
    label: "subagents",
    description: "Start, message and follow subagents.",
    tools: ["agent", "message_agent", "list_agents", "agent_status", "wait_agent", "cancel_agent", "report_progress"]
  },
  {
    id: "loading",
    label: "skills",
    description: "Read a skill's instructions and find tools.",
    tools: ["load_skill", "tool_search"]
  }
]
