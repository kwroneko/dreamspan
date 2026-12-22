// Before a function is put in force: which of the functions it calls are there to call, and what
// already has the name it's to be attached under. The server decides both again when it writes.
import type { BranchFunction } from "@dreamspan/shared/functions.ts"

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
