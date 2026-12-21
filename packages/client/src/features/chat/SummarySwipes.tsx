// A summary's swipes (spec/LCM-SWIPES.md, DESIGN §8 [D] 2026-11-30): the message's `‹ 2/3 ›`
// and its picker, for a summary. ‹ and › and the picker show another swipe in this branch;
// › on the last one generates another now (owner, 2026-11-30), as a message's does: its job
// starts at once in this branch, and › stays pressed and disabled while it is queued or written
// (`writing`), so a click then adds nothing.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import type { Version } from "@dreamspan/shared/chat.ts"
import type { LcmSummary, SummarySwipe } from "@dreamspan/shared/lcm.ts"
import type { AppError } from "../../errors.ts"
import { rangeText } from "./lcm.ts"
import type { ChatSession } from "./session.ts"
import { summaryScope } from "./summaryScope.ts"
import { SwipeArrows } from "./VersionControls.tsx"
import type { Describe } from "./VersionPicker.tsx"

type Shown = Pick<
  LcmSummary,
  "id" | "from" | "to" | "rowVersion" | "revisionId" | "swipeNumber" | "swipeCount" | "status"
> &
  Partial<Pick<LcmSummary, "writing">>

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

interface SwipeProps {
  session: ChatSession
  summary: Shown
  /** Your own summary over these messages is used instead: a new swipe here would change nothing. */
  blocked?: boolean
  onError: (error: AppError | null) => void
}

export function SummarySwipes(props: SwipeProps) {
  const scope = useSyncExternalStore(props.session.subscribe, () => summaryScope(props.session, props.summary.id))
  return <ScopedSwipes key={scope} {...props} scope={scope} />
}

/** Switching away and back while the list loads still cancels the original click. */
export async function readSummarySwipes(
  session: ChatSession,
  summaryId: Shown["id"],
  target: ReturnType<ChatSession["lcmTarget"]>,
  scope: string
) {
  const changed = () => {
    const { lcmStage, lcmShown } = session.snapshot()
    return lcmStage !== lcmShown || scope !== summaryScope(session, summaryId)
  }
  if (changed()) return null
  let cancelled = false
  const off = session.subscribe(() => {
    if (changed()) cancelled = true
  })
  try {
    const result = await session.call((client) => client("ListSummarySwipes", { ...target, summaryId }))
    return cancelled || changed() ? null : result
  } finally {
    off()
  }
}

function ScopedSwipes({ scope, session, summary, blocked = false, onError }: SwipeProps & { scope: string }) {
  const target = session.lcmTarget()
  const workflow = target.stageId && session.snapshot().cast?.workflowBinding?.ref
  const generation = useRef(0)
  useLayoutEffect(
    () => () => {
      generation.current++
    },
    []
  )
  const current = (read: number) => generation.current === read && scope === summaryScope(session, summary.id)
  const [swipes, setSwipes] = useState<ReadonlyArray<SummarySwipe> | null>(null)
  const wanted = useRef(false)
  const load = async () => {
    const read = ++generation.current
    wanted.current = true
    const result = await readSummarySwipes(session, summary.id, target, scope)
    if (!result || !current(read)) return null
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
    const read = generation.current
    if (!current(read)) return
    const result = await session.call((client) =>
      client("SelectSummaryRevision", {
        ...target,
        ...(workflow ? { workflow } : {}),
        summaryId: summary.id,
        revisionId: swipe.swipeId,
        expectedRowVersion: summary.rowVersion
      })
    )
    if (current(read)) onError(result.ok ? null : result.error)
  }
  // Until the read after the click shows it on its way, a second click adds nothing.
  const [starting, setStarting] = useState(false)
  const generate = async () => {
    const leafSlotId = session.snapshot().leafSlotId
    if (starting || !leafSlotId) return
    const read = generation.current
    if (!current(read)) return
    setStarting(true)
    const result = await session.call((client) =>
      client("GenerateSummarySwipe", {
        ...target,
        chatId: session.id,
        leafSlotId,
        summaryId: summary.id
      })
    )
    setStarting(false)
    if (current(read)) onError(result.ok ? null : result.error)
  }
  // The swipe shown: the one the list marks, else the summary's own number, so › is named and
  // acts from the same place (a list read before a pick or a new swipe landed may mark none).
  const at = (list: ReadonlyArray<SummarySwipe> | null) => {
    const marked = list ? list.findIndex((s) => s.selected) : -1
    return marked >= 0 ? marked : summary.swipeNumber - 1
  }
  const position = at(swipes)
  const writing = summary.writing !== undefined || starting
  const step = async (direction: -1 | 1) => {
    const last = (swipes?.length ?? summary.swipeCount) - 1
    if (direction === 1 && position >= last) return writing || blocked ? undefined : generate()
    const list = swipes ?? (await load())
    const swipe = list?.[at(list) + direction]
    if (swipe) await pick(swipe)
  }
  const range = rangeText(summary.from, summary.to).toLowerCase()
  return (
    <SwipeArrows
      count={summary.swipeCount}
      shownId={summary.revisionId}
      title={`Swipes of the summary of ${range}`}
      generated={!writing && !blocked}
      versions={swipes?.map(asVersion) ?? null}
      position={position}
      flags={false}
      describe={writerOf(swipes ?? [])}
      next={
        summary.writing === "pending"
          ? {
              label: "New swipe queued",
              hint: "A new swipe is queued to be written. It shows here when it's done.",
              pressed: true,
              after: "Shows the next swipe."
            }
          : summary.writing === "processing" || starting
            ? {
                label: "New swipe being written",
                hint: "A new swipe is being written. It shows here when it's done.",
                pressed: true,
                after: "Shows the next swipe."
              }
            : blocked
              ? {
                  label: "Generate another swipe",
                  hint: "Your own summary over these messages is used instead, so a new swipe here would change nothing.",
                  pressed: false,
                  after: "Shows the next swipe."
                }
              : {
                  label: "Generate another swipe",
                  hint: "Generate another swipe of this summary, written now from the messages as they are.",
                  pressed: false,
                  after: "Shows the next swipe; past the last, generates another."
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
