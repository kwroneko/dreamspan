// Before a function is put in force: which of the functions it calls are there to call, what already
// has the name it's to be attached under (the server decides both again when it writes), and
// whether the agent it's for is one this chat runs.
import type { BranchFunction } from "@dreamspan/shared/functions.ts"
import type { Branch } from "./data.ts"

export type Reach =
  | { readonly state: "ready" }
  /** Attached, but only for these other agents. */
  | { readonly state: "elsewhere"; readonly agents: ReadonlyArray<string> }
  | { readonly state: "archived" | "blocked" | "missing" | "itself" }

/**
 * Whether `agent` (null: every agent) can call a name, from every row that has it. The rows
 * include archived and removed ones, so a missing function can say it's only put away.
 */
export const reachOf = (rows: ReadonlyArray<BranchFunction>, agent: string | null): Reach => {
  const callable = rows.filter((row) => row.status === "active" && row.blocked === null)
  if (callable.some((row) => row.agent === null || row.agent === agent)) return { state: "ready" }
  if (callable.length > 0) return { state: "elsewhere", agents: callable.map((row) => row.agent!) }
  if (rows.some((row) => row.status === "archived")) return { state: "archived" }
  return { state: rows.some((row) => row.status === "active") ? "blocked" : "missing" }
}

export type AliasState =
  | { readonly state: "free" }
  /** This function is attached there: at `revision`, which attaching again moves. */
  | { readonly state: "attached"; readonly revision: BranchFunction["revisionId"] }
  | { readonly state: "taken"; readonly by: "local" | "attached" }

/** What attaching `functionId` as a name for `agent` meets, by the rules the server's write has. */
export const aliasState = (
  rows: ReadonlyArray<BranchFunction>,
  agent: string | null,
  functionId: string
): AliasState => {
  if (rows.some((row) => row.source === "local" && row.status !== "removed")) return { state: "taken", by: "local" }
  const attached = rows.filter((row) => row.source === "attached")
  const same = attached.find((row) => row.agent === agent)
  // One agent can't have the name twice: its own attachment and everyone's.
  if (attached.some((row) => row !== same && (row.agent === null || agent === null)))
    return { state: "taken", by: "attached" }
  if (same === undefined) return { state: "free" }
  return same.functionId === functionId
    ? { state: "attached", revision: same.revisionId }
    : { state: "taken", by: "attached" }
}

/** Where the agent something is attached for stands in the chat; null (every agent) and a workshop's are here. */
export type AgentStanding = "here" | "off" | "elsewhere" | Exclude<Branch["workflow"], "ready">

export const agentStanding = (branch: Branch | null, agent: string | null): AgentStanding => {
  if (agent === null || branch === null || branch.workshop) return "here"
  if (branch.workflow !== "ready") return branch.workflow
  const found = branch.agents.find((one) => one.id === agent)
  return found === undefined ? "elsewhere" : found.off ? "off" : "here"
}

/** Why the agent can't call it, or why that isn't known. `who` starts the sentence: its name, or "Its agent". */
export const agentProblem = (
  standing: AgentStanding,
  who = "Its agent"
): { readonly title: string; readonly text: string } | null => {
  switch (standing) {
    case "here":
    case "loading":
      return null
    case "elsewhere":
      return {
        title: `${who} isn’t in this chat’s workflow`,
        text: "It can’t be called until a workflow with that agent is used here."
      }
    case "off":
      return {
        title: `${who} is turned off in this chat’s workflow`,
        text: "It can’t be called until that agent is turned on."
      }
    case "invalid":
      return {
        title: "This chat’s workflow has errors",
        text: "Which agents it has isn’t known until they’re fixed in the workflow."
      }
    case "unavailable":
      return {
        title: "This chat’s workflow couldn’t be read",
        text: "Which agents it has isn’t known. It may have been deleted: check the chat’s workflow."
      }
  }
}
