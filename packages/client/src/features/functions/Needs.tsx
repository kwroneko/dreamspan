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
  // One read for all of them, and none for another name or agent: those change only what it means.
  const asked = useSettled([...uses.functions].sort().join(" "))
  const names = asked === "" ? [] : asked.split(" ")
  const checked = useLoaded(JSON.stringify([branch?.at ?? null, asked]), version, () =>
    branch === null ? Promise.resolve({ ok: true as const, value: [] }) : branchRowsNamed(run, branch.at, names)
  )
  const called = useSettled(name)
  const problems =
    branch === null || checked.value === undefined
      ? []
      : names.flatMap((one) => {
          const reach: Reach =
            one === called
              ? { state: "itself" }
              : reachOf(
                  checked.value!.filter((row) => row.name === one),
                  agent
                )
          return reachText(one, reach, (id) => agentName(branch, id)) ?? []
        })
  if (uses.tools.length + uses.functions.length === 0) return null
  return (
    <section aria-label="What it calls" className="flex min-w-0 flex-col gap-2">
      <Names label="Calls tools" names={uses.tools} prefix="tools." />
      <Names label="Calls functions" names={uses.functions} prefix="fn." />
      {problems.length > 0 && (
        <Alert tone="warning" title="Some functions it calls aren’t available">
          <ul className="flex flex-col gap-0.5">
            {problems.map((problem) => (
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
