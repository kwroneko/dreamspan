import { cardChoiceLabel } from "./CardVersion.tsx"
// This chat's reply order and round limit are independent branch settings. The composer
// applies them when Next reply override is Auto (replyPolicy.ts), unless a decision model picks.
import { useState, useSyncExternalStore } from "react"
import { Switch } from "../../ui/Choice.tsx"
import { Field } from "../../ui/Field.tsx"
import { Select } from "../../ui/Select.tsx"
import { oneReplyAtATime, replyPolicies, replyPolicyOf } from "./replyPolicy.ts"
import type { EntityId } from "@dreamspan/shared/chat.ts"
import type { PendingChat } from "./pendingChat.ts"
import type { ChatSession } from "./session.ts"

export function ReplyOrderSection({ session }: { session: ChatSession }) {
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  const policies = useSyncExternalStore(replyPolicies.subscribe, replyPolicies.snapshot, replyPolicies.snapshot).entries
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  if (cast === null) return null
  const items = policies.flatMap((policy) =>
    policy.label === undefined ? [] : [{ value: policy.id, label: policy.label, description: policy.description }]
  )
  const current = pending ?? replyPolicyOf(cast)?.id ?? null
  const choose = async (order: string) => {
    if (order === current) return
    setPending(order)
    const outcome = await session.changeCast({ _tag: "ReplyOrder", order })
    setPending(null)
    setError(outcome.ok ? null : `Couldn't change who replies: ${outcome.error.message}`)
  }
  return (
    <>
      <Field
        label="Who replies"
        about="Auto uses this order. A decision model can choose the speaker when enabled. Use Next reply override to pick a character for one reply."
        className="max-w-full grow basis-36"
      >
        <Select
          items={items}
          value={current}
          disabled={pending !== null}
          onValueChange={(order) => void choose(order)}
        />
      </Field>
      {error && (
        <p role="alert" className="order-last basis-full text-sm text-danger">
          {error}
        </p>
      )}
    </>
  )
}

// Limit Auto to the first reply of a round. Explicit picks already request one reply.
export function OneReplySection({ session }: { session: ChatSession }) {
  const cast = useSyncExternalStore(session.subscribe, () => session.snapshot().cast)
  const [pending, setPending] = useState<boolean | null>(null)
  const [error, setError] = useState<string | null>(null)
  if (cast === null) return null
  const on = pending ?? oneReplyAtATime(cast)
  const change = async (next: boolean) => {
    setPending(next)
    const outcome = await session.changeCast({ _tag: "ReplySingle", on: next })
    setPending(null)
    setError(outcome.ok ? null : `Couldn't change how many reply: ${outcome.error.message}`)
  }
  return (
    <section
      aria-label="One reply at a time"
      className="flex min-h-9 max-w-full grow basis-56 flex-col justify-center gap-2"
    >
      <Switch
        trailing
        checked={on}
        disabled={pending !== null}
        onCheckedChange={(next) => void change(next)}
        about="When Auto picks several characters, only the first replies. Turn this off to let them reply in turn."
      >
        One reply at a time
      </Switch>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </section>
  )
}

/**
 * In a chat not made yet with two or more characters: who answers the first message you send
 * (the first character unless picked), in the new-chat Cast tab, which has no This chat panel.
 */
export function PendingReplyFrom({ pending }: { pending: PendingChat }) {
  const state = useSyncExternalStore(pending.subscribe, pending.snapshot)
  const repliers = state.greeters.filter((item) => item.card.entityId !== state.persona)
  if (repliers.length < 2) return null
  const value = (repliers.find((item) => item.card.entityId === state.replier) ?? repliers[0]!).card.entityId
  return (
    <section aria-label="Who replies" className="flex flex-col gap-2 border-t border-border pt-3">
      <Field label="Reply from" about="Who answers the first message you send." className="w-full sm:w-72">
        <Select
          items={repliers.map(({ card }) => ({
            value: card.entityId as string,
            label: cardChoiceLabel(card)
          }))}
          value={value}
          onValueChange={(id) => pending.setReplier(id as EntityId)}
        />
      </Field>
    </section>
  )
}
