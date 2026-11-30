// A summary's swipes (spec/LCM-SWIPES.md, DESIGN §8 [D] 2026-11-30): the message's `‹ 2/3 ›`
// and its picker, for a summary. ‹ and › and the picker show another swipe in this branch;
// › on the last one asks for a new swipe, written from the messages as they are now with the
// next reply, and pressed again takes the ask back. Once the reply takes the ask up, › stays
// pressed and disabled while the swipe is queued or written (`newSwipe`): a queued job can't be
// taken back. Nothing here generates.
import { useEffect, useRef, useState } from "react"
import type { Version } from "@dreamspan/shared/chat.ts"
import type { LcmSummary, SummarySwipe } from "@dreamspan/shared/lcm.ts"
import type { AppError } from "../../errors.ts"
import { rangeText } from "./lcm.ts"
import type { ChatSession } from "./session.ts"
import { SwipeArrows } from "./VersionControls.tsx"
import type { Describe } from "./VersionPicker.tsx"

type Shown = Pick<
  LcmSummary,
  "id" | "from" | "to" | "rowVersion" | "revisionId" | "swipeNumber" | "swipeCount" | "rerun" | "status"
> &
  Partial<Pick<LcmSummary, "newSwipe">>

/** A swipe as the picker lists versions: no star or hide, always finished. */
const asVersion = (swipe: SummarySwipe): Version =>
  ({
    id: swipe.id,
    slotId: swipe.summaryId,
    ordinal: swipe.number - 1,
    status: "complete",
    speakerEntityId: null,
    writer: swipe.origin === "generated" ? "model" : "human",
    content: swipe.content,
    macroMode: "verbatim",
    origin: "generated",
    sourceVersionId: null,
    direction: null,
    hidden: false,
    starred: false,
    createdAt: swipe.createdAt,
    model: null,
    error: null
  }) as unknown as Version

/** Who wrote a swipe: the model it came from, you, the import, or a Search and replace. */
const writerOf =
  (swipes: ReadonlyArray<SummarySwipe>): Describe =>
  (version) => {
    const swipe = swipes.find((s) => (s.id as string) === version.id)
    if (!swipe) return ""
    if (swipe.origin === "user") return swipe.amended ? "Written by you, edited since" : "Written by you"
    if (swipe.origin === "imported") return "Imported"
    if (swipe.origin === "changeset") return "Changed by Search and replace"
    const request = swipe.requests?.at(-1)
    const model = request ? (request.responseModel ?? request.modelKey) : null
    return swipe.amended ? `${model ?? "The summary model"}, edited since` : (model ?? "The summary model")
  }

export function SummarySwipes({
  session,
  summary,
  blocked = false,
  onError
}: {
  session: ChatSession
  summary: Shown
  /** Your own summary over these messages is used instead: a new swipe here would change nothing. */
  blocked?: boolean
  onError: (error: AppError | null) => void
}) {
  const [swipes, setSwipes] = useState<ReadonlyArray<SummarySwipe> | null>(null)
  const wanted = useRef(false)
  const load = async () => {
    wanted.current = true
    const result = await session.call((client) =>
      client("ListSummarySwipes", { forkId: session.snapshot().forkId, summaryId: summary.id })
    )
    if (result.ok) setSwipes(result.value)
    else onError(result.error)
    return result.ok ? result.value : null
  }
  // Once read, the list follows the summary: a new swipe, a pick or an edit here or elsewhere.
  useEffect(() => {
    if (wanted.current) void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reread on what changes the list
  }, [summary.id, summary.rowVersion, summary.swipeCount, summary.revisionId])
  const pick = async (swipe: SummarySwipe) => {
    const result = await session.call((client) =>
      client("SelectSummaryRevision", {
        forkId: session.snapshot().forkId,
        summaryId: summary.id,
        revisionId: swipe.swipeId,
        expectedRowVersion: summary.rowVersion
      })
    )
    onError(result.ok ? null : result.error)
  }
  const ask = async (requested: boolean) => {
    const result = await session.call((client) =>
      client("SetSummaryRerun", {
        forkId: session.snapshot().forkId,
        chatId: session.id,
        target: { _tag: "Summary", summaryId: summary.id },
        requested
      })
    )
    onError(result.ok ? null : result.error)
  }
  // The swipe shown: the one the list marks, else the summary's own number, so › is named and
  // acts from the same place (a list read before a pick or a new swipe landed may mark none).
  const at = (list: ReadonlyArray<SummarySwipe> | null) => {
    const marked = list ? list.findIndex((s) => s.selected) : -1
    return marked >= 0 ? marked : summary.swipeNumber - 1
  }
  const position = at(swipes)
  const writing = summary.newSwipe !== undefined
  const step = async (direction: -1 | 1) => {
    const last = (swipes?.length ?? summary.swipeCount) - 1
    if (direction === 1 && position >= last) return writing ? undefined : ask(!summary.rerun)
    const list = swipes ?? (await load())
    const target = list?.[at(list) + direction]
    if (target) await pick(target)
  }
  const range = rangeText(summary.from, summary.to).toLowerCase()
  return (
    <SwipeArrows
      count={summary.swipeCount}
      shownId={summary.revisionId}
      title={`Swipes of the summary of ${range}`}
      generated={!writing && (!blocked || summary.rerun)}
      versions={swipes?.map(asVersion) ?? null}
      position={position}
      flags={false}
      describe={writerOf(swipes ?? [])}
      next={
        summary.newSwipe === "processing"
          ? {
              label: "New swipe being written",
              hint: "A new swipe is being written. It shows here when it's done.",
              pressed: true,
              after: "Shows the next swipe."
            }
          : summary.newSwipe === "pending"
            ? {
                label: "New swipe queued",
                hint: "A new swipe is queued to be written. It shows here when it's done.",
                pressed: true,
                after: "Shows the next swipe."
              }
            : summary.rerun
              ? {
                  label: "Cancel the new swipe",
                  hint: "A new swipe is written with your next reply. Click to take the ask back.",
                  pressed: true,
                  after: "Shows the next swipe."
                }
              : blocked
                ? {
                    label: "Ask for a new swipe",
                    hint: "Your own summary over these messages is used instead, so a new swipe here would change nothing.",
                    pressed: false,
                    after: "Shows the next swipe."
                  }
                : {
                    label: "Ask for a new swipe",
                    hint: "Asks for a new swipe, written from the messages as they are now with your next reply.",
                    pressed: false,
                    after: "Shows the next swipe."
                  }
      }
      onStep={(direction) => void step(direction)}
      onPick={(version) => {
        const swipe = swipes?.find((s) => (s.id as string) === version.id)
        if (swipe) void pick(swipe)
      }}
      onFlag={() => {}}
      onOpen={() => void load()}
    />
  )
}
