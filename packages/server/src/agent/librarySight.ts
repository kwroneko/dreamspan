// What a workshop's assistant may look at, a library class at a time (spec/WORKSHOP-CARDS.md
// §2.1–§2.5). An item in view (attached on the reply's path, made by it, the workshop's own cast,
// a story's cast, books, presets and their books beside it) is read and changed without asking. Anything else asks its
// class once per reply, inside the call's step, with the four scopes: Allow (this reply), Allow
// in this chat, Allow always for the workshop's assistant card, Allow always. Off refuses.
//
// The first use of a class asks the user. The user chooses the scope of that grant.
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import type { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import { isBuiltinRef } from "@dreamspan/shared/builtins/slots.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import type { LibraryRef, RefId } from "@dreamspan/shared/library.ts"
import { foldState } from "@dreamspan/shared/state.ts"
import { Deferred, Effect, Exit } from "effect"
import type { LibrarySightPosition } from "../db/ops.ts"
import { askUser, type PermitDeps } from "./approvals.ts"
import { classOfKind, libraryClassMode, type LibraryClass } from "./capabilities.ts"
import { libraryPresetsOf, type SetupInUse, setupInUse } from "./setupInUse.ts"
import type { ToolContext } from "./tools.ts"

export interface LibrarySight {
  /** The reply's positioned view, also used to verify a write in the database worker. */
  readonly position?: Effect.Effect<LibrarySightPosition, unknown>
  /** Whether this entity is in view for the reply now (its own creations so far included). */
  readonly inView: (entityId: string) => Effect.Effect<boolean>
  /** Whether the class is allowed for this reply already. Asks nothing and refuses nothing. */
  readonly allows?: (capability: LibraryClass) => Effect.Effect<boolean>
  /** Whether the class is Off here, so that nothing would be asked. */
  readonly isOff?: (capability: LibraryClass) => Effect.Effect<boolean>
  /**
   * The class's standing for this call, asking the user first where it says so; `line` says what
   * the call does ("search your characters and personas for “lighthouse”"). Use `current` to
   * recheck consent without opening a new question. `callerEnded` is `ToolContext.callerEnded`, which
   * a nested call's executor passes: asked before a question is shown or joined, and once it was allowed.
   */
  readonly gate: (
    capability: LibraryClass,
    line: string,
    mode?: "current",
    callerEnded?: () => string | undefined
  ) => Effect.Effect<Decision>
}

type Decision =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly text: string
      /**
       * The user refused it for this reply, access it had was withdrawn, or the code that made the call
       * was over (`callerEnded`). Absent: off, or it couldn't be checked.
       */
      readonly reason?: "declined" | "revoked" | "caller_ended"
    }

/** One displayed question for a class across the reply and its subagents. */
const questions = new Map<string, Deferred.Deferred<Decision | null>>()

/** Made with a run's permit deps; each call gets its own, showing its question on its own step. */
export type LibrarySightFor = (context: ToolContext, onWaiting: (prompt: ApprovalPrompt | null) => void) => LibrarySight

const declinedText = (noun: string, note: string | null) =>
  `The user declined letting you look through their ${noun}. Ask them to attach the ones they want you to work on.${note ? ` Their note: ${note}` : ""}`

/** The story's state where the reply reads it. */
export const storyState = (context: ToolContext, at: NonNullable<ToolContext["storyAt"]>) =>
  context.reader
    .StateEventsAt({
      userId: context.userId,
      chatId: at.chatId as ChatId,
      slotId: at.leafSlotId as SlotId | null,
      forkId: at.forkId as ForkId
    })
    .pipe(Effect.map(foldState))

/**
 * What the branch's state puts in view (§2.1 points 1 and 4): the workshop's cast (its assistant
 * card and persona) at the reply's position, and beside a story, that story's cast and its books
 * (the chat's and its cards' own), at the position the reply reads. Once per run.
 */
const fixedView = (context: ToolContext) =>
  Effect.gen(function* () {
    const key = "library-sight:fixed"
    const known = context.cache.get(key) as
      | {
          readonly entities: ReadonlyArray<string>
          readonly refs: ReadonlyArray<string>
          readonly card: string | null
        }
      | undefined
    if (known) return known
    const own = foldState(
      yield* context.reader.StateEventsAt({
        userId: context.userId,
        chatId: context.chatId,
        slotId: context.leafSlotId,
        forkId: context.forkId
      })
    )
    const story = context.storyAt ? yield* storyState(context, context.storyAt) : null
    const storyCast = story ? [...story.participants, ...story.playedByMe] : []
    const fixed = {
      entities: [...own.participants, ...own.playedByMe, ...storyCast],
      refs: story
        ? [
            ...story.lorebooks,
            ...story.listedLorebooks.map((book) => book.ref),
            ...storyCast.map((id) => story.lorebookBindings[id]).filter((ref): ref is string => typeof ref === "string")
          ]
        : [],
      // The workshop's assistant: its cast member who isn't the user's persona (§2.4 [character]).
      card: own.participants.find((id) => !own.playedByMe.includes(id)) ?? null
    }
    context.cache.set(key, fixed)
    return fixed
  })

/**
 * The setup the story's replies use, chosen there or by a default it follows: its library presets,
 * the lorebooks linked from them (on or off), and its workflow, if it's the user's own. Worked out
 * for every check: a default belongs to the account or the connection, not to a story position, and
 * the assistant may choose another preset meanwhile. What can't be worked out is left out alone.
 */
const storySetup = (context: ToolContext) =>
  Effect.gen(function* () {
    if (!context.storyAt) return []
    const { reader, userId } = context
    const setup = yield* setupInUse(reader, userId, yield* storyState(context, context.storyAt), { workflow: true })
    const books = yield* booksOfSetup(context, setup).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    return [...ownItemsOf(setup), ...books]
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
const booksOfSetup = ({ reader, userId }: ToolContext, setup: SetupInUse) =>
  reader.LorebooksOfPresets({ userId, presets: libraryPresetsOf(setup) })
const ownItemsOf = (setup: SetupInUse): ReadonlyArray<string> => [
  ...libraryPresetsOf(setup).map((preset) => preset.ref),
  ...(setup.workflow && !isBuiltinRef(setup.workflow.ref) ? [setup.workflow.ref] : [])
]

/**
 * What the story's setup, as a change would leave it, puts in view that isn't yet: each class of it
 * is asked for as if the assistant opened it, so a change never opens what the user keeps from it.
 * `whose`, for the question: “the setup of “Ledger””.
 * Fails with what to tell the model; also when it can't be worked out.
 */
export const openedBySetup = (context: ToolContext, setup: SetupInUse, whose: string) =>
  Effect.gen(function* () {
    const { sight, reader, userId } = context
    if (!sight || !context.storyAt) return []
    const opened = yield* Effect.gen(function* () {
      const found: Array<LibraryRef> = []
      for (const refId of new Set([...ownItemsOf(setup), ...(yield* booksOfSetup(context, setup))])) {
        const ref = yield* reader
          .GetLibraryRef({ userId, refId: refId as RefId })
          .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
        // A linked book the user deleted opens nothing.
        if (ref !== null && !(yield* sight.inView(ref.entityId))) found.push(ref)
      }
      return found
    }).pipe(Effect.mapError(() => new Error(CANT_WORK_OUT)))
    for (const capability of new Set(opened.map((ref) => classOfKind(ref.kind)))) {
      const names = namedItems(opened.filter((ref) => classOfKind(ref.kind) === capability))
      const allowed = yield* sight.gate(capability, `It wants to change ${whose}, which lets it open ${names}.`)
      if (!allowed.ok)
        return yield* Effect.fail(new Error(`This change would open library items outside your view. ${allowed.text}`))
    }
    return opened
  })
/** Said wherever a change is refused because its reach is unknown. */
export const CANT_WORK_OUT = "The app couldn't work out what this change would open, so it wasn't made. Try again."
const NAMED = 5
/** “the preset “A” and the lorebook “B””; a long list ends in how many more. */
export const namedItems = (refs: ReadonlyArray<LibraryRef>) => {
  const names = refs.slice(0, NAMED).map((ref) => `the ${ref.kind.replaceAll("_", " ")} “${ref.label}”`)
  if (refs.length > NAMED) names.push(`${refs.length - NAMED} more`)
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
}

/**
 * Whether the assistant may link these lorebooks to a preset, for the ones the preset doesn't link
 * now: in effect, a preset puts its books in view, so one outside view is asked for as if it was
 * opened. Null: it may; otherwise why not, for the model.
 */
export const linkRefusal = (context: ToolContext, now: unknown, next: unknown) =>
  Effect.gen(function* () {
    const { sight, reader, userId } = context
    if (!sight) return null
    const linked = new Set(linkedBooks(now))
    for (const refId of linkedBooks(next)) {
      if (linked.has(refId)) continue
      const ref = yield* reader
        .GetLibraryRef({ userId, refId: refId as RefId })
        .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)))
      // No such book: the change itself refuses that.
      if (ref === null || (yield* sight.inView(ref.entityId))) continue
      const allowed = yield* sight.gate(
        "library.lorebooks",
        `It wants to link the lorebook “${ref.label}” to a preset.`
      )
      if (!allowed.ok) return allowed.text
    }
    return null
  })
const linkedBooks = (books: unknown): ReadonlyArray<string> =>
  Array.isArray(books)
    ? books.flatMap((book: { readonly id?: unknown } | null) => (typeof book?.id === "string" ? [book.id] : []))
    : []

export const makeLibrarySight =
  (deps: PermitDeps): LibrarySightFor =>
  (context, onWaiting) => {
    const position = Effect.gen(function* () {
      const { refs, ...fixed } = yield* fixedView(context)
      const at: LibrarySightPosition = {
        forkId: context.forkId,
        leafSlotId: context.leafSlotId,
        ...fixed,
        refs: [...refs, ...(yield* storySetup(context))]
      }
      return at
    })
    const modeOf = (capability: LibraryClass) =>
      Effect.map(access, (found) => libraryClassMode(deps.registries, found, capability))
    const access = Effect.flatMap(position, (at) =>
      context.reader.LibraryAccess({
        userId: deps.userId as UserId,
        chatId: deps.chatId as ChatId,
        rolloutId: deps.rolloutId,
        ...at
      })
    )
    return {
      position,
      inView: (entityId) =>
        access.pipe(
          Effect.map((found) => found.inView.includes(entityId)),
          Effect.orElseSucceed(() => false)
        ),
      allows: (capability) =>
        modeOf(capability).pipe(
          Effect.map((now) => now === "allow"),
          Effect.orElseSucceed(() => false)
        ),
      isOff: (capability) =>
        modeOf(capability).pipe(
          Effect.map((now) => now === "off"),
          Effect.orElseSucceed(() => false)
        ),
      gate: (capability, line, mode, callerEnded) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const entry = deps.registries.workshopCapabilities.get(capability)
            const noun = entry?.scoped?.noun ?? "library"
            const label = entry?.label ?? capability
            const decide = (found: Effect.Success<typeof access>): Decision | null => {
              const mode = libraryClassMode(deps.registries, found, capability)
              if (mode === "off")
                return {
                  ok: false,
                  text: `“${label}” is turned off in this workshop, so this wasn't done. Ask the user to attach what you need, or to turn it on.`
                }
              if (mode === "allow") return { ok: true }
              const declined = found.replyDeclined.find((answer) => answer.capability === capability)
              return declined ? { ok: false, text: declinedText(noun, declined.note), reason: "declined" } : null
            }
            /** After it was allowed, or while it was asked: Off by now means the user withdrew it. */
            const recheck = (found: Effect.Success<typeof access>): Decision | null => {
              const decided = decide(found)
              return decided?.ok === false ? { ...decided, reason: decided.reason ?? "revoked" } : decided
            }
            /** A question's outcome for this call: allowed too late counts for nothing, but a refusal stands. */
            const timely = (decided: Decision): Decision => {
              const over = decided.ok ? callerEnded?.() : undefined
              return over === undefined ? decided : { ok: false, text: over, reason: "caller_ended" }
            }
            let found = yield* restore(access)
            const key = `${found.replyId}:${capability}`
            while (true) {
              const decided = mode === "current" ? recheck(found) : decide(found)
              if (decided) return decided
              if (mode === "current")
                return {
                  ok: false,
                  text: `“${label}” needs a current approval. Try again.`,
                  reason: "revoked"
                } as const
              const over = callerEnded?.()
              if (over !== undefined) return { ok: false, text: over, reason: "caller_ended" } as const
              const pending = questions.get(key)
              if (pending) {
                const answered = yield* restore(Deferred.await(pending))
                found = yield* restore(access)
                const fresh = recheck(found) ?? answered
                if (fresh) return timely(fresh)
                continue
              }
              const answer = Deferred.makeUnsafe<Decision | null>()
              questions.set(key, answer)
              const own = yield* restore(
                Effect.gen(function* () {
                  // Another call may have settled between our read and taking over this key.
                  const fresh = yield* access
                  const settled = decide(fresh)
                  if (settled) return settled
                  const asked = yield* askUser(deps, {
                    toolCallId: context.toolCallId,
                    capability,
                    key: `class:${capability}`,
                    onWaiting,
                    callerEnded,
                    prompt: {
                      capabilityLabel: label,
                      title: entry?.scoped?.title ?? label,
                      rows: [],
                      uncertain: false,
                      scoped: { line, ...(fresh.card ? { card: fresh.card } : {}) }
                    }
                  })
                  const now = recheck(yield* access)
                  // Over before it was asked: whoever waits for the same answer asks for itself.
                  if (!now && asked.callerEnded !== undefined) return null
                  return (
                    now ??
                    (asked.allow
                      ? ({ ok: true } as const)
                      : ({ ok: false, text: declinedText(noun, asked.note), reason: "declined" } as const))
                  )
                })
              ).pipe(
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    questions.delete(key)
                    Deferred.doneUnsafe(answer, Effect.succeed(Exit.isSuccess(exit) ? exit.value : null))
                  })
                )
              )
              if (own) return timely(own)
            }
          })
        ).pipe(
          Effect.catch(() =>
            Effect.succeed({ ok: false, text: "The app couldn't check whether this is allowed. Try again." } as const)
          )
        )
    }
  }
