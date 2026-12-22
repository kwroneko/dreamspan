// The private drafts' calls in memory (packages/server/src/db/drafts.ts), as a form's: a save on an
// older version than the draft has is refused, and ending one empties it.
import type { UserId } from "@dreamspan/shared/domain.ts"
import { Draft, DraftKey } from "@dreamspan/shared/drafts.ts"
import type { UserDraftSave } from "@dreamspan/shared/editorApi.ts"

export const AUTHOR = "author" as UserId

export class DraftServer {
  private drafts = new Map<string, Draft>()
  /** The texts ended by a discard. */
  recovered: Array<string> = []
  private next = 1

  readonly answer = (tag: string, payload: unknown): Draft | null | undefined => {
    const ask = payload as typeof UserDraftSave.Type & { readonly outcome: "committed" | "discarded" }
    const at = `${ask.targetId}\n${ask.field}`
    const now = this.drafts.get(at) ?? null
    const put = (change: Partial<Draft>) => {
      const draft = new Draft({
        id: now?.id ?? `draft${this.next++}`,
        key: new DraftKey({ targetKind: "user_field", targetId: ask.targetId, field: ask.field }),
        content: "",
        status: "active",
        baseRevision: null,
        rowVersion: (now?.rowVersion ?? 0) + 1,
        session: now?.session ?? 1,
        createdAt: 1,
        updatedAt: Date.now(),
        historyLength: 1,
        recovered: 0,
        displaced: null,
        ...change
      } as ConstructorParameters<typeof Draft>[0])
      this.drafts.set(at, draft)
      return draft
    }
    switch (tag) {
      case "GetUserDraft":
        return now
      case "SaveUserDraft":
        if (now?.status === "active" && now.rowVersion !== ask.expectedRowVersion && now.content !== ask.content)
          return new Draft({ ...now, refused: { content: ask.content, at: 1 } } as never)
        return put({ content: ask.content })
      case "EndUserDraft":
        if (ask.outcome === "discarded") this.recovered.push(now!.content)
        return put({ status: ask.outcome, session: now!.session + 1 })
      default:
        return undefined
    }
  }
  /** What's being typed under a key, or null. */
  text(targetId: string, field = "Function") {
    const draft = this.drafts.get(`${targetId}\n${field}`)
    return draft?.status === "active" ? draft.content : null
  }
}
