// The app's copies of what the account's custom CSS loads from the web (owner, 2026-11-29): the
// server makes them when the CSS is saved (api/customCssCopies.ts) and says so with a display
// notice, so they're read again then, and every few seconds while some are still being made.
import { useAtomRefresh, useAtomValue } from "@effect/atom-react"
import type { CustomCssCopies } from "@dreamspan/shared/chatApi.ts"
import { NO_CUSTOM_CSS_COPIES } from "@dreamspan/shared/customCssSources.ts"
import { Effect } from "effect"
import { AsyncResult, Atom } from "effect/reactivity"
import { useEffect } from "react"
import { AppClient } from "../rpc.ts"
import { useSession } from "../session.ts"
import { onDisplayPrefsChanged } from "./viewPrefs.ts"

/** While copies are still being made, how often they're read again. */
const POLL_MS = 3_000

const copiesFor = Atom.family((userId: string) =>
  AppClient.runtime
    .atom(
      Effect.gen(function* () {
        const client = yield* AppClient
        return yield* client("GetCustomCssCopies", {})
      })
    )
    .pipe(AppClient.runtime.factory.withReactivity([`customCssCopies:${userId}`]))
)

/** The account's copies; `copying` asks for them again every few seconds until it's false. */
export function useCustomCssCopies(copying: (copies: CustomCssCopies) => boolean = () => false) {
  const userId = useSession().user.id
  const result = useAtomValue(copiesFor(userId))
  const refresh = useAtomRefresh(copiesFor(userId))
  const copies = AsyncResult.isSuccess(result) ? result.value : NO_CUSTOM_CSS_COPIES
  const ready = AsyncResult.isSuccess(result)
  useEffect(() => onDisplayPrefsChanged(refresh), [refresh])
  const waiting = ready && copying(copies)
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(refresh, POLL_MS)
    return () => clearInterval(timer)
  }, [waiting, refresh])
  return { copies, ready }
}
