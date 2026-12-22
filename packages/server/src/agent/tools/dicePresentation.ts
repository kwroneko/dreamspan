// How a roll reads as a step: "Stealth: 1d20+5 → 17" over its dice. Made from the numbers alone, so
// a roll a script made shows as a direct one does, from the result the journal kept
// (db/scriptSteps.ts). Apart from the tool, since the database worker loads this.
import { Option, Schema } from "effect"
import type { DiceRollResult } from "./dice.ts"

type Rolled = Pick<DiceRollResult, "normalized" | "terms" | "total">

export const formatBreakdown = (result: Pick<Rolled, "terms">): string =>
  result.terms
    .map((term, idx) => {
      const sign = term.sign === -1 ? " - " : idx === 0 ? "" : " + "
      if (term.kind === "flat") return `${sign}${term.value}`
      const diceStr = term.dropped.length
        ? `[${term.rolls.join(", ")} → kept ${term.kept.join(", ")}]`
        : `[${term.rolls.join(", ")}]`
      return `${sign}${term.count}d${term.sides}${term.modifier ? `${term.modifier.kind}${term.modifier.count}` : ""} ${diceStr}`
    })
    .join("")

export const rollReason = (reason: unknown) => (typeof reason === "string" ? reason.trim().slice(0, 140) : "")

export const rollPresentation = (
  result: Rolled,
  { reason, hidden }: { readonly reason: string; readonly hidden: boolean }
) => ({
  title: `${reason ? `${reason}: ` : ""}${result.normalized} → ${result.total}`,
  subtitle: `${hidden ? "Hidden · " : ""}${formatBreakdown(result)}`
})

// The roller's own limits (tools/dice.ts). A plugin may have replaced `roll_dice`, so what was kept
// under its name is shown as a roll only where it really is one: numbers and the roller's notation.
const Sign = Schema.Literals([1, -1])
const Dice = Schema.Array(Schema.Int).check(Schema.isMaxLength(100))
const StoredRoll = Schema.Struct({
  normalized: Schema.String.check(Schema.isPattern(/^[0-9dkhl+-]{1,240}$/)),
  total: Schema.Int,
  terms: Schema.Array(
    Schema.Union([
      Schema.Struct({ sign: Sign, kind: Schema.Literal("flat"), value: Schema.Int, subtotal: Schema.Int }),
      Schema.Struct({
        sign: Sign,
        kind: Schema.Literal("dice"),
        count: Schema.Int,
        sides: Schema.Int,
        modifier: Schema.optionalKey(
          Schema.Struct({ kind: Schema.Literals(["kh", "kl", "dh", "dl"]), count: Schema.Int })
        ),
        rolls: Dice,
        kept: Dice,
        dropped: Dice,
        subtotal: Schema.Int
      })
    ])
  ).check(Schema.isMaxLength(20))
})

/** A kept `roll_dice` result as its step; undefined when it isn't one (cut, or another tool's). */
export const storedRollPresentation = (data: unknown, args: unknown) => {
  const roll = Schema.decodeUnknownOption(StoredRoll)(data)
  if (Option.isNone(roll)) return undefined
  const asked = (args ?? {}) as { readonly reason?: unknown; readonly hidden?: unknown }
  return rollPresentation(roll.value, { reason: rollReason(asked.reason), hidden: asked.hidden === true })
}
