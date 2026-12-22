// What a function calls, shown before it's put in force (attached, restored, published, moved to
// another revision) and beside the one being read: its tools, and its functions with those that
// aren't there to call. It warns and never blocks: a run finds the same when it calls the name.
import type { FunctionUses } from "@dreamspan/shared/functions.ts"
import { Alert, Badge } from "../../ui/Surface.tsx"
import { agentName, branchRowsNamed, type FunctionsContext, useLoaded, useSettled } from "./data.ts"
import { type Reach, reachOf } from "./reach.ts"

const Names = ({ label, names, prefix }: { label: string; names: ReadonlyArray<string>; prefix: string }) =>
  names.length === 0 ? null : (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm">
      <span className="text-muted">{label}</span>
      {names.map((name) => (
        <span key={name} className="font-mono text-xs [overflow-wrap:anywhere]">
          <Badge wrap>
            {prefix}
            {name}
          </Badge>
        </span>
      ))}
    </div>
  )

const reachText = (name: string, reach: Reach, nameOf: (agent: string) => string): string | null => {
  switch (reach.state) {
    case "ready":
      return null
    case "elsewhere":
      return `fn.${name} is attached only for ${reach.agents.map(nameOf).join(", ")}.`
    case "archived":
      return `fn.${name} is archived.`
    case "blocked":
      return `fn.${name} is here but can’t be called.`
    case "missing":
      return `fn.${name} isn’t here.`
    case "itself":
      return `fn.${name} is this function, and functions can’t call themselves.`
  }
}

/**
 * `name`: what it's called here, so a call to itself shows. `agent`: who will call it (null:
 * every agent). In the library nothing can be checked: what's there depends on the chat.
 */
export function FunctionNeeds({
  ctx,
  uses,
  name,
  agent = null
}: {
  ctx: Pick<FunctionsContext, "run" | "branch" | "version">
  uses: FunctionUses
  name: string
  agent?: string | null
}) {
  const { run, branch, version } = ctx
  const asked = useSettled(uses.functions.join(" "))
  const names = asked === "" ? [] : asked.split(" ")
  const key = JSON.stringify([branch?.at ?? null, agent, name, asked])
  const checked = useLoaded(key, version, async () => {
    if (branch === null) return { ok: true, value: [] }
    const problems: Array<string> = []
    const answers = await Promise.all(
      names.map(async (one) => ({
        one,
        rows: one === name ? null : await branchRowsNamed(run, branch.at, one)
      }))
    )
    for (const { one, rows } of answers) {
      if (rows !== null && !rows.ok) return rows
      const reach: Reach = rows === null ? { state: "itself" } : reachOf(rows.value, agent)
      const text = reachText(one, reach, (id) => agentName(branch, id))
      if (text !== null) problems.push(text)
    }
    return { ok: true, value: problems }
  })
  if (uses.tools.length + uses.functions.length === 0) return null
  return (
    <section aria-label="What it calls" className="flex min-w-0 flex-col gap-2">
      <Names label="Calls tools" names={uses.tools} prefix="tools." />
      <Names label="Calls functions" names={uses.functions} prefix="fn." />
      {checked.value !== undefined && checked.value.length > 0 && (
        <Alert tone="warning" title="Some functions it calls aren’t available">
          <ul className="flex flex-col gap-0.5">
            {checked.value.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Alert>
      )}
      {checked.error && (
        <p role="status" className="text-sm text-warning">
          The functions it calls couldn’t be checked: {checked.error.message}
        </p>
      )}
      {uses.tools.length > 0 && (
        <p className="text-xs text-muted">An agent needs these tools itself: a function never adds any.</p>
      )}
    </section>
  )
}
