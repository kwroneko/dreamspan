// What a workshop's assistant may look at, a library class at a time (spec/WORKSHOP-CARDS.md
// §2.1–§2.5). An item in view (attached on the reply's path, made by it, the workshop's own cast,
// a story's cast, books and presets beside it) is read and changed without asking. Anything else asks its
// class once per reply, inside the call's step, with the four scopes: Allow (this reply), Allow
// in this chat, Allow always for the workshop's assistant card, Allow always. Off refuses.
//
// The first use of a class asks the user. The user chooses the scope of that grant.
import type { ApprovalPrompt } from "@dreamspan/shared/agent.ts"
import type { ChatId, ForkId, SlotId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import { type ChatState, foldState } from "@dreamspan/shared/state.ts"
import { Deferred, Effect, Exit } from "effect"
import type { LibrarySightPosition } from "../db/ops.ts"
import { askUser, type PermitDeps } from "./approvals.ts"
import { libraryClassMode, type LibraryClass } from "./capabilities.ts"
import { libraryPresetsOf, setupInUse } from "./setupInUse.ts"
import type { ToolContext } from "./tools.ts"

export interface LibrarySight {
  /** The reply's positioned view, also used to verify a write in the database worker. */
  readonly position?: Effect.Effect<LibrarySightPosition, unknown>
  /** Whether this entity is in view for the reply now (its own creations so far included). */
  readonly inView: (entityId: string) => Effect.Effect<boolean>
  /** Whether the class is allowed for this reply already. Asks nothing and refuses nothing. */
  readonly allows?: (capability: LibraryClass) => Effect.Effect<boolean>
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
          readonly story: ChatState | null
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
    const story = context.storyAt
      ? foldState(
          yield* context.reader.StateEventsAt({
            userId: context.userId,
            chatId: context.storyAt.chatId as ChatId,
            slotId: context.storyAt.leafSlotId as SlotId | null,
            forkId: context.storyAt.forkId as ForkId
          })
        )
      : null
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
      card: own.participants.find((id) => !own.playedByMe.includes(id)) ?? null,
      story
    }
    context.cache.set(key, fixed)
    return fixed
  })

/**
 * The library presets the story's replies use, chosen there or by a default it follows. Worked out
 * for every check: a default belongs to the account or the connection, not to a story position, so
 * it can change while the reply runs. One that can't be worked out leaves only the presets out.
 */
const storyPresets = (context: ToolContext, story: ChatState | null) =>
  story
    ? setupInUse(context.reader, context.userId, story, { workflow: true }).pipe(
        Effect.map(libraryPresetsOf),
        Effect.orElseSucceed((): ReadonlyArray<string> => [])
      )
    : Effect.succeed<ReadonlyArray<string>>([])

export const makeLibrarySight =
  (deps: PermitDeps): LibrarySightFor =>
  (context, onWaiting) => {
    const position = Effect.gen(function* () {
      const { story, refs, ...fixed } = yield* fixedView(context)
      const at: LibrarySightPosition = {
        forkId: context.forkId,
        leafSlotId: context.leafSlotId,
        ...fixed,
        refs: [...refs, ...(yield* storyPresets(context, story))]
      }
      return at
    })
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
        access.pipe(
          Effect.map((found) => libraryClassMode(deps.registries, found, capability) === "allow"),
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
