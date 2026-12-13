// Cryptographically unbiased tabletop dice roller (spec/AGENTIC-RP.md §2.1).
// Pure server-side RNG (`node:crypto.randomInt`) with standard notation: NdS, keep/drop
// highest/lowest (`kh`, `kl`, `dh`, `dl`), and +/- arithmetic across multiple terms.
import { randomInt } from "node:crypto"
import { Type } from "@earendil-works/pi-ai"
import { Effect } from "effect"
import type { RolloutTool } from "../tools.ts"

const MAX_EXPR_LENGTH = 120
const MAX_TERMS = 20
const MAX_DICE = 100
const MAX_SIDES = 1000
const MAX_FLAT = 100_000

type DiceModifier = { readonly kind: "kh" | "kl" | "dh" | "dl"; readonly count: number }

export type ParsedDiceTerm =
  | { readonly sign: 1 | -1; readonly kind: "flat"; readonly value: number }
  | {
      readonly sign: 1 | -1
      readonly kind: "dice"
      readonly count: number
      readonly sides: number
      readonly modifier?: DiceModifier
    }

type RolledDiceTerm =
  | { readonly sign: 1 | -1; readonly kind: "flat"; readonly value: number; readonly subtotal: number }
  | {
      readonly sign: 1 | -1
      readonly kind: "dice"
      readonly count: number
      readonly sides: number
      readonly modifier?: DiceModifier
      readonly rolls: ReadonlyArray<number>
      readonly kept: ReadonlyArray<number>
      readonly dropped: ReadonlyArray<number>
      readonly subtotal: number
    }

export interface DiceRollResult {
  readonly expression: string
  readonly normalized: string
  readonly terms: ReadonlyArray<RolledDiceTerm>
  readonly total: number
}

const DICE_TERM_RE = /^(\d*)d(\d+)(?:(kh|kl|dh|dl)(\d*))?$/i
const FLAT_TERM_RE = /^\d+$/

/** Parses a tabletop dice expression into signed terms, or returns a plain error message. */
export const parseDiceExpression = (
  input: string
):
  | { readonly ok: true; readonly terms: ReadonlyArray<ParsedDiceTerm> }
  | { readonly ok: false; readonly error: string } => {
  const raw = input.replace(/\s+/g, "")
  if (!raw) return { ok: false, error: "Give a dice expression, such as 1d20+5 or 2d20kh1+4." }
  if (raw.length > MAX_EXPR_LENGTH)
    return { ok: false, error: `Dice expression is too long (at most ${MAX_EXPR_LENGTH} characters).` }

  const terms: Array<ParsedDiceTerm> = []
  let cursor = 0
  while (cursor < raw.length) {
    let sign: 1 | -1 = 1
    if (raw[cursor] === "+") {
      if (cursor === 0) return { ok: false, error: "Dice expression cannot start with '+'." }
      cursor++
    } else if (raw[cursor] === "-") {
      sign = -1
      cursor++
    } else if (cursor > 0) {
      return { ok: false, error: `Unexpected character near "${raw.slice(cursor, cursor + 12)}".` }
    }

    let end = cursor
    while (end < raw.length && raw[end] !== "+" && raw[end] !== "-") end++
    const token = raw.slice(cursor, end)
    if (!token) return { ok: false, error: "Incomplete operator in dice expression." }
    cursor = end

    if (terms.length >= MAX_TERMS) return { ok: false, error: `At most ${MAX_TERMS} terms per dice expression.` }

    if (FLAT_TERM_RE.test(token)) {
      const value = Number.parseInt(token, 10)
      if (!Number.isSafeInteger(value) || value > MAX_FLAT)
        return { ok: false, error: `Modifier ${token} exceeds maximum ${MAX_FLAT}.` }
      terms.push({ sign, kind: "flat", value })
      continue
    }

    const match = DICE_TERM_RE.exec(token)
    if (!match)
      return { ok: false, error: `Invalid dice term "${token}". Use forms like 1d20, 2d20kh1, 4d6dl1, or +5.` }

    const count = match[1] ? Number.parseInt(match[1], 10) : 1
    const sides = Number.parseInt(match[2]!, 10)
    if (count < 1 || count > MAX_DICE)
      return { ok: false, error: `Die count in "${token}" must be between 1 and ${MAX_DICE}.` }
    if (sides < 2 || sides > MAX_SIDES)
      return { ok: false, error: `Die sides in "${token}" must be between 2 and ${MAX_SIDES}.` }

    const modKind = match[3]?.toLowerCase() as DiceModifier["kind"] | undefined
    if (modKind) {
      const modCount = match[4] ? Number.parseInt(match[4], 10) : 1
      if (modCount < 1 || modCount > count)
        return { ok: false, error: `Keep/drop count in "${token}" must be between 1 and ${count}.` }
      terms.push({ sign, kind: "dice", count, sides, modifier: { kind: modKind, count: modCount } })
    } else {
      terms.push({ sign, kind: "dice", count, sides })
    }
  }

  return { ok: true, terms }
}

const formatTerm = (term: ParsedDiceTerm, first: boolean): string => {
  const prefix = term.sign === -1 ? "-" : first ? "" : "+"
  if (term.kind === "flat") return `${prefix}${term.value}`
  const mod = term.modifier ? `${term.modifier.kind}${term.modifier.count}` : ""
  return `${prefix}${term.count}d${term.sides}${mod}`
}

/** Rolls a parsed expression using `rng` (defaults to `crypto.randomInt(1, sides + 1)`). */
export const evaluateDice = (
  expression: string,
  rng: (sides: number) => number = (sides) => randomInt(1, sides + 1)
): { readonly ok: true; readonly result: DiceRollResult } | { readonly ok: false; readonly error: string } => {
  const parsed = parseDiceExpression(expression)
  if (!parsed.ok) return parsed

  const rolled: Array<RolledDiceTerm> = []
  let total = 0
  for (const term of parsed.terms) {
    if (term.kind === "flat") {
      const subtotal = term.sign * term.value
      total += subtotal
      rolled.push({ ...term, subtotal })
      continue
    }
    const rolls: Array<number> = []
    for (let i = 0; i < term.count; i++) rolls.push(rng(term.sides))

    let keptIndices: Set<number>
    if (!term.modifier) {
      keptIndices = new Set(rolls.map((_, idx) => idx))
    } else {
      const ordered = rolls
        .map((value, idx) => ({ value, idx }))
        .sort((a, b) => (a.value !== b.value ? a.value - b.value : a.idx - b.idx))
      const { kind, count } = term.modifier
      if (kind === "kh") keptIndices = new Set(ordered.slice(-count).map((entry) => entry.idx))
      else if (kind === "kl") keptIndices = new Set(ordered.slice(0, count).map((entry) => entry.idx))
      else if (kind === "dh") keptIndices = new Set(ordered.slice(0, ordered.length - count).map((entry) => entry.idx))
      else keptIndices = new Set(ordered.slice(count).map((entry) => entry.idx))
    }

    const kept = rolls.filter((_, idx) => keptIndices.has(idx))
    const dropped = rolls.filter((_, idx) => !keptIndices.has(idx))
    const sum = kept.reduce((acc, value) => acc + value, 0)
    const subtotal = term.sign * sum
    total += subtotal
    rolled.push({ ...term, rolls, kept, dropped, subtotal })
  }

  const normalized = parsed.terms.map((term, idx) => formatTerm(term, idx === 0)).join("")
  return { ok: true, result: { expression, normalized, terms: rolled, total } }
}

const formatBreakdown = (result: DiceRollResult): string =>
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

export const rollDice: RolloutTool<{
  readonly expression: string
  readonly reason?: string
  readonly hidden?: boolean
}> = {
  source: import.meta.url,
  id: "roll_dice",
  label: "Rolled dice",
  explanation: "Roll dice (standard tabletop notation, public or hidden)",
  effect: "read",
  description:
    "Rolls unbiased random dice using standard tabletop notation (e.g. '1d20+5', '2d20kh1+4' for advantage, '2d20kl1+4' for disadvantage, '4d6dl1', '2d6+1d4+3'). Always use this instead of inventing random numbers. Set hidden=true for secret DM/GM rolls the player shouldn't see.",
  parameters: Type.Object({
    expression: Type.String({
      description: "Dice formula, e.g. '1d20+5', '2d20kh1+3', '2d20kl1', '4d6dl1', '8d6'."
    }),
    reason: Type.Optional(
      Type.String({ description: "Short label for what the roll is for, e.g. 'Dexterity save vs DC 15'." })
    ),
    hidden: Type.Optional(
      Type.Boolean({ description: "True for a secret DM roll (hidden from public roll display in spoiler-safe mode)." })
    )
  }),
  execute: (_context, args) =>
    Effect.sync(() => {
      const evaluated = evaluateDice(args.expression)
      if (!evaluated.ok) return { text: evaluated.error, isError: true }
      const { result } = evaluated
      const reason = args.reason?.trim().slice(0, 140) || ""
      const breakdown = formatBreakdown(result)
      const hidden = args.hidden === true
      const lines = [
        `${reason ? `${reason}: ` : ""}${result.normalized} = ${result.total}`,
        `Breakdown: ${breakdown}`,
        ...(hidden ? ["Visibility: hidden DM roll"] : [])
      ]
      return {
        text: lines.join("\n"),
        presentation: {
          title: `${reason ? `${reason}: ` : ""}${result.normalized} → ${result.total}`,
          subtitle: `${hidden ? "Hidden · " : ""}${breakdown}`
        }
      }
    })
}
