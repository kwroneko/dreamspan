// What the Functions panel shows, as one URL value (`open=functions:<scope>:<place>`), so a reload
// or a shared link comes back to the same function: `chat`, `chat/new`, `chat/local/<name>`,
// `chat/attached/<alias>/<agent>`, `library`, `library/new`, `library/<function id>`.
import type { FunctionId } from "@dreamspan/shared/functions.ts"

export type FunctionItem =
  | { readonly source: "new" }
  | { readonly source: "local"; readonly name: string }
  /** `agent`: the one agent it's attached for; null for every agent. */
  | { readonly source: "attached"; readonly name: string; readonly agent: string | null }
  | { readonly source: "library"; readonly functionId: FunctionId }

export interface FunctionsPlace {
  readonly view: "chat" | "library"
  /** Null: the list alone. */
  readonly item: FunctionItem | null
}

export const formatPlace = ({ view, item }: FunctionsPlace): string => {
  if (item === null) return view
  switch (item.source) {
    case "new":
      return `${view}/new`
    case "local":
      return `chat/local/${item.name}`
    case "attached":
      // An agent's id has slashes of its own, so it comes last.
      return `chat/attached/${item.name}/${item.agent ?? ""}`
    case "library":
      return `library/${item.functionId}`
  }
}

/** Anything unreadable opens the list. */
export const parsePlace = (text: string): FunctionsPlace => {
  const [view, kind, name, ...rest] = text.split("/")
  if (view === "library")
    return {
      view,
      item: !kind ? null : kind === "new" ? { source: "new" } : { source: "library", functionId: kind as FunctionId }
    }
  if (kind === "new") return { view: "chat", item: { source: "new" } }
  if (kind === "local" && name) return { view: "chat", item: { source: "local", name } }
  if (kind === "attached" && name)
    return { view: "chat", item: { source: "attached", name, agent: rest.join("/") || null } }
  return { view: "chat", item: null }
}
