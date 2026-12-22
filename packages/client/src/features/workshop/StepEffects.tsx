// Under a workshop step that changed things outside the chat (spec/WORKSHOP.md §3.6): each change,
// with Undo and Open. Read with the reply's other changes (`ListVersionEffects`) once its call is
// done; a step that finished after the list was read reads it again, once. A script's call brings
// its own changes, also one that failed after making some, and its folded row asks for the list
// again as its calls change things, so what they binned stops opening everywhere.
import { syncClientPlugins } from "../../pluginLifecycle.ts"
import { useAtomRefresh, useAtomValue } from "@effect/atom-react"
import { AsyncResult } from "effect/reactivity"
import { useEffect, useRef, useSyncExternalStore } from "react"
import { readSoon } from "../chat/agent/scripts.ts"
import type { StepActionProps } from "../chat/agent/stepActions.ts"
import { kindShows } from "../chat/kindLooks.ts"
import { EffectRow } from "./EffectRow.tsx"
import { binnedTargets, CHANGES, effectId, type RolloutEffect, versionEffectsAtom } from "./effects.ts"

/** The calls that can change things outside the chat. */
const CHANGING = new Set(["library", "setup", "outside", "mcp", "files"])

export function StepEffects(props: StepActionProps) {
  const { step, session, effects, script } = props
  const kind = useSyncExternalStore(session.subscribe, () => session.snapshot().chat?.kind)
  const may = effects
    ? effects.length > 0
    : script
      ? script.changes > 0
      : step.status === "done" && CHANGING.has(step.effectClass ?? "")
  if (!may || !kindShows(kind, CHANGES)) return null
  return <Effects {...props} />
}

const NONE: ReadonlyArray<RolloutEffect> = []

/**
 * Whether the reply's list was read before what this row stands for was changed, by what it lacks:
 * a call's own changes, or as many as a folded script has made. Null: it lacks nothing.
 */
const lacks = (
  list: ReadonlyArray<RolloutEffect>,
  { step, effects, script }: Pick<StepActionProps, "step" | "effects" | "script">
): string | null => {
  if (effects) {
    const listed = new Set(list.map(effectId))
    const missing = effects.map(effectId).filter((id) => !listed.has(id))
    return missing.length > 0 ? missing.join(" ") : null
  }
  if (script)
    return list.filter((e) => e.outerCallId === step.id).length < script.changes ? String(script.changes) : null
  return list.some((e) => e.toolCallId === step.id) ? null : step.id
}

function Effects({ step, version, effects, script }: StepActionProps) {
  const atom = versionEffectsAtom(version.id)
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  const list = AsyncResult.isSuccess(result) ? result.value : null
  const mine = effects ?? (script ? NONE : (list?.filter((e) => e.toolCallId === step.id) ?? null))
  // A later call may have binned what this one made: the reply's list says so, and so does the
  // script's own read, which is the newer one while it runs.
  const known = new Map([...(list ?? NONE), ...(script?.effects ?? NONE)].map((e) => [effectId(e), e]))
  const binned = binnedTargets([...known.values()])
  const missing =
    list === null ? null : lacks(list, { step, ...(effects ? { effects } : {}), ...(script ? { script } : {}) })
  // Once for each thing found missing: the list may never have it (a run whose steps aren't saved).
  const asked = useRef<string | null>(null)
  useEffect(() => {
    if (missing === null || asked.current === missing) return
    asked.current = missing
    readSoon(`changes ${version.id}`, refresh)
  }, [missing, refresh, version.id])
  const synced = useRef(false)
  useEffect(() => {
    if (!synced.current && mine?.some((e) => e.kind.startsWith("plugin."))) {
      synced.current = true
      void syncClientPlugins().catch(() => undefined)
    }
  }, [mine])
  if (mine === null || mine.length === 0) return null
  return (
    <div className="ml-5 flex flex-col gap-1" aria-label="What this step changed" role="group">
      {mine.map((effect) => (
        <EffectRow key={`${effect.rolloutId}:${effect.seq}`} effect={effect} inBin={binned.has(effect.targetId)} />
      ))}
    </div>
  )
}
