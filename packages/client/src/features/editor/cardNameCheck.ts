import { libraryListAtom } from "../library/queries.ts"
import { useAtomRefresh, useAtomValue } from "@effect/atom-react"
import { cardNameClash } from "@dreamspan/shared/cardNames.ts"
import type { LibraryRef } from "@dreamspan/shared/library.ts"
import { useEffect } from "react"
import { onLibraryChange } from "../../libraryChanges.ts"
import { AsyncResult } from "effect/reactivity"
import { allOf } from "../../actions.tsx"

const cards = allOf({
  live: libraryListAtom("card"),
  archived: libraryListAtom("card", true)
})

export function useCardNameCheck(name: string, version: string, current?: LibraryRef) {
  const result = useAtomValue(cards)
  const refresh = useAtomRefresh(cards)
  useEffect(() => onLibraryChange(refresh), [refresh])
  // A transient socket drop leaves the query failed; retry automatically once reconnected.
  useEffect(() => {
    if (!AsyncResult.isFailure(result)) return
    window.addEventListener("rp:connected", refresh)
    return () => window.removeEventListener("rp:connected", refresh)
  }, [result, refresh])
  // Unchanged name/version pairs can never introduce a clash (cardNames.ts); never block saving
  // edits to other fields while the card list is loading or transiently unavailable.
  if (current && name === current.label && version === current.subtitle) return null
  if (!AsyncResult.isSuccess(result))
    return AsyncResult.isFailure(result)
      ? "Card names could not be checked. Try reopening this page."
      : "Checking card names…"
  return cardNameClash([...result.value.live, ...result.value.archived], name, version, current)
}
