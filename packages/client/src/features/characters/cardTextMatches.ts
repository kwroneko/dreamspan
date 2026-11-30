// The library's search beyond names (DESIGN §2.1 [D], owner 2026-11-30): "In:" beside the search
// box picks the parts of a card the words are looked for in. Names are matched here, from the
// shell's card list, as they always were; the other parts by the server (SearchCardText), once
// typing pauses. Until its answer comes, the last one stays, so tiles don't blink as you type.
import { useAtomRefresh, useAtomValue } from "@effect/atom-react"
import {
  type CardSearchPart,
  type CardTextHit,
  type CardTextPart,
  CARD_TEXT_PARTS,
  CARD_TEXT_QUERY_MAX,
  cardTextNeedle
} from "@dreamspan/shared/cardTextSearch.ts"
import { AsyncResult, Atom } from "effect/reactivity"
import { useEffect, useMemo, useRef, useState } from "react"
import { AppClient } from "../../rpc.ts"

/** What a list's search matches: names or not, and the cards the other parts matched, by entity id. */
export interface CardTextMatches {
  readonly names: boolean
  readonly hits: ReadonlyMap<string, CardTextHit>
}

/** Names alone: what a list without "In:" matches. */
export const NAMES_ONLY: CardTextMatches = { names: true, hits: new Map<string, CardTextHit>() }

const EMPTY: ReadonlyMap<string, CardTextHit> = new Map()
const idle = Atom.make(AsyncResult.success<ReadonlyArray<CardTextHit>>([]))

/** What's typed, once typing pauses. */
const useSettled = (value: string, ms: number) => {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms)
    return () => clearTimeout(timer)
  }, [value, ms])
  return settled
}

/**
 * The matches of `search` in `parts`. `library` is the shell's card list: when it changes (a
 * card edited, imported, archived), the server is asked again.
 */
export function useCardTextMatches(
  search: string,
  parts: ReadonlyArray<CardSearchPart>,
  library: unknown
): CardTextMatches {
  const needle = cardTextNeedle(search).slice(0, CARD_TEXT_QUERY_MAX)
  const settled = useSettled(needle, 250)
  const text: ReadonlyArray<CardTextPart> = CARD_TEXT_PARTS.filter((p) => parts.includes(p))
  const key = text.join(",")
  const atom = useMemo(
    () =>
      settled === "" || key === ""
        ? idle
        : AppClient.query("SearchCardText", { text: settled, parts: key.split(",") as Array<CardTextPart> }),
    [settled, key]
  )
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  const seen = useRef(library)
  useEffect(() => {
    if (seen.current === library) return
    seen.current = library
    refresh()
  }, [library, refresh])
  const fresh = useMemo(
    () =>
      AsyncResult.isSuccess(result) && atom !== idle
        ? new Map<string, CardTextHit>(result.value.map((hit) => [hit.entityId, hit]))
        : null,
    [result, atom]
  )
  // The last answer, kept while the next one is asked for.
  const [last, setLast] = useState<ReadonlyMap<string, CardTextHit>>(EMPTY)
  if (fresh !== null && fresh !== last) setLast(fresh)
  const names = parts.includes("name")
  // Nothing typed, or only names asked: no text matches, even while the last answer is around.
  if (needle === "" || key === "") return names ? NAMES_ONLY : { names, hits: EMPTY }
  return { names, hits: fresh ?? last }
}
