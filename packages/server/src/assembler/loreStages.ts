import { replacingBook } from "@dreamspan/shared/lorebookLink.ts"
import { modelName } from "@dreamspan/shared/cardNames.ts"
import { canonicalJson } from "@dreamspan/shared/editing.ts"
import { createHash } from "node:crypto"
// Lorebook reads and keyword activation, in the reader worker's registered pipeline.
import { Effect } from "effect"
import { resolveThinkingPreservation } from "@dreamspan/shared/thinkingPreservation.ts"
import { reasoningSendBack, replySectionsOf } from "@dreamspan/shared/replySections.ts"
import { loreIdentity, loreEntryKey } from "./loreTiming.ts"
import { characterFilterPasses } from "@dreamspan/shared/lorebookFilters.ts"
import { matchLorebooks } from "./lorebook.ts"
import { loreAllowance, loreBudget } from "./budget.ts"
import { estimateTokens } from "./st.ts"
import { cardFields } from "./macros.ts"
import { projectedScript, withLibraryText, AssemblySources, type AssemblerStage, need } from "./pipeline.ts"
import { characterNoteText, historyLeafOf, type LorebookInput, type LoreRecord, noteCard } from "./types.ts"
import { configurationOf, previousStart } from "./cutState.ts"
import { applyScripts, PLACEMENT } from "./regex.ts"
import type { LorebookEntry } from "@dreamspan/shared/docs/lorebook.ts"

/** A separate stream: probability never consumes the macros' random draws. */
const randomFromSeed = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let n = Math.imul(seed ^ (seed >>> 15), seed | 1)
  n ^= n + Math.imul(n ^ (n >>> 7), n | 61)
  return ((n ^ (n >>> 14)) >>> 0) / 4294967296
}

const HEX = "0123456789abcdef"

/** Streaming FNV-1a (UTF-16 code units), bit-exact with `randomFor(JSON.stringify(...))`. */
const makeFnv1a = () => {
  let seed = 2166136261
  const code = (c: number) => {
    seed = Math.imul(seed ^ c, 16777619)
  }
  const str = (s: string) => {
    for (let i = 0; i < s.length; i++) seed = Math.imul(seed ^ s.charCodeAt(i), 16777619)
  }
  const hexEscape = (c: number) => {
    code(0x5c)
    code(0x75)
    code(HEX.charCodeAt((c >>> 12) & 0xf))
    code(HEX.charCodeAt((c >>> 8) & 0xf))
    code(HEX.charCodeAt((c >>> 4) & 0xf))
    code(HEX.charCodeAt(c & 0xf))
  }
  /** Feeds ECMA-262 `QuoteJSONString(s)` directly into FNV-1a with zero allocation. */
  const jsonString = (s: string) => {
    code(0x22)
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i)
      if (c === 0x22 || c === 0x5c) {
        code(0x5c)
        code(c)
      } else if (c < 0x20) {
        if (c === 0x08) {
          code(0x5c)
          code(0x62)
        } else if (c === 0x09) {
          code(0x5c)
          code(0x74)
        } else if (c === 0x0a) {
          code(0x5c)
          code(0x6e)
        } else if (c === 0x0c) {
          code(0x5c)
          code(0x66)
        } else if (c === 0x0d) {
          code(0x5c)
          code(0x72)
        } else hexEscape(c)
      } else if (c >= 0xd800 && c <= 0xdbff) {
        if (i + 1 < s.length) {
          const next = s.charCodeAt(i + 1)
          if (next >= 0xdc00 && next <= 0xdfff) {
            code(c)
            code(next)
            i++
            continue
          }
        }
        hexEscape(c)
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        hexEscape(c)
      } else {
        code(c)
      }
    }
    code(0x22)
  }
  return { code, str, jsonString, random: () => randomFromSeed(seed) }
}

export const lorebooksStage: AssemblerStage = {
  id: "lorebooks",
  run: (assembly) =>
    Effect.gen(function* () {
      const sources = yield* AssemblySources
      const cast = need(assembly, "cast")
      const state = need(assembly, "state")
      // The chat's own books, then the preset's enabled ones the chat hasn't attached (read once).
      const withPreset = (need(assembly, "preset").doc.lorebooks ?? []).flatMap((book) =>
        book.enabled && !state.lorebooks.includes(book.id) ? [book.id] : []
      )
      const attached = yield* sources.lorebooks([...state.lorebooks, ...withPreset])
      const embedded: Array<LorebookInput> = [...cast.characters, ...cast.personas].flatMap((card) =>
        card.doc.character_book &&
        // Turned off for this chat: an ST import of a card whose book ST never imported.
        state.embeddedLorebooks[card.entity] !== false &&
        replacingBook(state.lorebookBindings[card.entity], card.doc.extensions.world, attached) === null
          ? [
              {
                id: `card:${card.entity}`,
                entity: card.entity,
                revision: card.revision,
                doc: card.doc.character_book,
                card
              }
            ]
          : []
      )
      assembly.lorebooks = [...attached, ...embedded]
      const target = need(assembly, "target")
      const timed = assembly.lorebooks.some((book) => book.doc.entries.some((entry) => entry.sticky || entry.cooldown))
      if (timed && sources.loreState)
        assembly.loreState = yield* sources.loreState(
          historyLeafOf(need(assembly, "target")),
          assembly.lorebooks.flatMap((book) =>
            book.doc.entries
              .filter((entry) => entry.sticky || entry.cooldown)
              .map((entry) => loreIdentity(book.id, entry))
          ),
          target.continues?.version
        )
      // Counting walks the whole path: only an entry delayed by a message count needs it.
      assembly.loreMessageCount =
        assembly.loreState?.count ??
        (assembly.lorebooks.some((book) => book.doc.entries.some((entry) => entry.delay !== null))
          ? yield* sources.messageCount(historyLeafOf(need(assembly, "target")))
          : 0) + (target.continues?.text ? 1 : 0)
      assembly.loreScanDepth = assembly.lorebooks.reduce(
        (depth, book) =>
          book.doc.entries.reduce(
            (depth, entry) =>
              entry.enabled ? Math.min(1000, Math.max(depth, entry.scan_depth ?? book.doc.scan_depth ?? 2)) : depth,
            depth
          ),
        0
      )
      return assembly
    })
}

export const loreActivationStage: AssemblerStage = {
  id: "lore-activation",
  run: (assembly) =>
    Effect.sync(() => {
      const inputs = need(assembly, "lorebooks")
      assembly.loreTiming = []
      if (!inputs.length) {
        assembly.lore = []
        return assembly
      }
      const timedEntries = new Map(
        inputs.flatMap((book) =>
          book.doc.entries.flatMap((entry) =>
            entry.sticky || entry.cooldown
              ? [
                  [
                    loreEntryKey(book.id, entry),
                    { key: loreIdentity(book.id, entry), sticky: entry.sticky ?? 0, cooldown: entry.cooldown ?? 0 }
                  ] as const
                ]
              : []
          )
        )
      )
      const env = need(assembly, "macros")
      const cast = need(assembly, "cast")
      const replacements = [...(assembly.replacements?.values() ?? [])]
        .filter(({ record }) => record.status === "replaced" || record.status === "own_position")
        .map(({ note }) => note)
      const sharedWork = { remaining: 4_000_000 }
      const optionsFor = (book: LorebookInput) => ({
        sharedWork,
        ...(book.card
          ? {
              names: { char: modelName(book.card.doc) },
              card: cardFields(book.card, cast.personas, undefined, replacements)
            }
          : {})
      })
      const inputById = new Map<string, LorebookInput>()
      const optionsByBook = new Map<string, ReturnType<typeof optionsFor>>()
      for (const book of inputs) {
        if (!inputById.has(book.id)) {
          inputById.set(book.id, book)
          optionsByBook.set(book.id, optionsFor(book))
        }
      }
      const previewKey = (id: string, key: string, options: ReturnType<typeof optionsFor>) => {
        if (
          sharedWork.remaining > 0 &&
          key.length <= 262_144 &&
          !key.includes("{{") &&
          !key.includes("<") &&
          !key.includes("\\") &&
          !key.includes("\u0000")
        ) {
          if (key.length === 0) return ""
          const cost = key.length * 2 + 1
          if (cost <= sharedWork.remaining) {
            sharedWork.remaining -= cost
            return key
          }
        }
        return env.preview(id, key, options)
      }
      const books = inputs.map((book) => {
        const options = optionsByBook.get(book.id) ?? optionsFor(book)
        return {
          id: book.id,
          document: {
            ...book.doc,
            entries: book.doc.entries.map((entry) => {
              if (entry.placement_override)
                assembly.issues.push({
                  kind: "lorebook_issue",
                  message: `${book.id} #${entry.uid}: placement_override is unsupported; the layout's lore placement applies.`
                })
              if (!entry.enabled) return entry
              const id = `lore:${book.id}:${entry.uid}`
              return {
                ...entry,
                keys: entry.keys.map((key, i) => previewKey(`${id}:key:${i}`, key, options)),
                secondary_keys: entry.secondary_keys.map((key, i) => previewKey(`${id}:secondary:${i}`, key, options))
              }
            })
          }
        }
      })
      const messages = need(assembly, "projected")
        .toReversed()
        .map((p) => {
          const text = projectedScript(assembly.scripted, p)?.text ?? env.text(p.piece)
          return `${p.name}: ${withLibraryText(p, text)}`
        })
      const continuing = need(assembly, "target").continues
      if (continuing?.text) messages.unshift(`${cast.speaker ? modelName(cast.speaker.doc) : ""}: ${continuing.text}`)
      const char = cast.characters[0]
      const fields = cardFields(char, cast.personas, undefined, replacements)
      const preview = (field: string, text: string) => env.preview(`lore:scan:${field}`, text, { sharedWork })
      // Due notes with `scan_lore`, whole and expanded, as ST's `addInject` scans its extension
      // prompts: whatever their placement and the scan depth. A card's is expanded as it's sent
      // (`noteText`): `{{char}}` bound to the card, without card fields.
      const injections = (assembly.notes ?? []).flatMap((note) => {
        if (note.doc.scan_lore !== true || note.doc.kind === "imported_summary") return []
        const owner = [...cast.characters, ...cast.personas].find((c) => c.entity === noteCard(note.doc))
        const text = env.preview(
          `lore:scan:note:${note.entity}`,
          note.doc.content.trim(),
          owner ? { sharedWork, withoutCard: true, names: { char: modelName(owner.doc) } } : { sharedWork }
        )
        return [{ text, scan: true, name: note.doc.title || "Untitled note" }]
      })
      const speaker = cast.speaker ? { entity: cast.speaker.entity, tags: cast.speaker.doc.tags } : undefined
      const timing = new Map(
        (assembly.loreState?.effects ?? []).map(({ key, sticky, cooldown }) => [key, { sticky, cooldown }])
      )
      const effects = new Map(
        [...timedEntries].flatMap(([entry, receipt]) => {
          const effect = timing.get(receipt.key)
          return effect ? [[entry, effect] as const] : []
        })
      )
      const recent = need(assembly, "projected")
        .slice(-6)
        .map((p) => ({
          from: p.name,
          text: withLibraryText(p, projectedScript(assembly.scripted, p)?.text ?? env.text(p.piece)).slice(-2_000)
        }))
      const decisionStamp = createHash("sha256")
        .update(
          canonicalJson([
            need(assembly, "target"),
            inputs.map((book) => [book.id, book.revision]),
            need(assembly, "projected")
              .slice(-6)
              .map((p) => p.entry.versionId),
            recent
          ])
        )
        .digest("hex")
      const admissions = assembly.request.decisions?.stamp === decisionStamp ? assembly.request.decisions.lore : []
      const scan = {
        effects,
        ...(speaker ? { speaker } : {}),
        injections,
        messages,
        messageCount: need(assembly, "loreMessageCount"),
        trigger: cast.type,
        decisions: new Map(admissions.map((a) => [a.entry, a.probability])),
        descriptions: {
          persona_description: preview("persona", fields.persona ?? ""),
          character_description: preview("description", fields.description ?? ""),
          character_personality: preview("personality", fields.personality ?? ""),
          scenario: preview("scenario", fields.scenario ?? ""),
          creator_notes: preview("creator_notes", char?.doc.creator_notes ?? ""),
          character_depth_prompt: preview("depth_prompt", characterNoteText(assembly.notes, char?.entity))
        }
      }
      const beforeIssues = assembly.issues.length
      const beforeFrozen = new Set(Object.keys(assembly.frozen))
      const fallback = assembly.request.loreFallback
      if (fallback?.previewEffects) {
        Object.assign(assembly.frozen, fallback.previewEffects.frozen)
        assembly.issues.push(...fallback.previewEffects.issues)
      }
      const random = () => {
        const hash = makeFnv1a()
        const prefix = JSON.stringify([
          need(assembly, "target"),
          assembly.request.now,
          inputs.map((b) => [b.id, b.revision]),
          [...cast.characters, ...cast.personas].map((c) => c.revision)
        ])
        hash.str(prefix.slice(0, -1))
        hash.str(",[")
        const history = need(assembly, "history")
        for (let i = 0; i < history.length; i++) {
          if (i > 0) hash.code(0x2c)
          const entry = history[i]!
          hash.code(0x5b)
          hash.jsonString(entry.versionId)
          hash.code(0x2c)
          hash.jsonString(entry.content)
          hash.code(0x5d)
        }
        hash.str("]]")
        return hash.random()
      }
      const result =
        assembly.request.loreFallback ??
        matchLorebooks(
          books,
          scan,
          {
            budget: loreBudget(assembly),
            ...(need(assembly, "mode").loreBelowHistory ? { hardBudget: loreAllowance(assembly) } : {}),
            scanDepth: 2,
            wholeWords: true,
            recursive: true,
            estimateByLength: true
          },
          random(),
          estimateTokens,
          ({ book, entry }) => {
            if (!sharedWork.remaining) return undefined
            const text = env.preview(`lore:${book}:${entry.uid}:content`, entry.content, optionsByBook.get(book)!)
            return sharedWork.remaining ? text : undefined
          }
        )
      assembly.loreTiming = result.activated.flatMap((a) => timedEntries.get(loreEntryKey(a.book, a.entry)) ?? [])
      if (!fallback && !sharedWork.remaining)
        assembly.issues.push({
          kind: "lorebook_issue",
          message:
            "Lorebook preview work limit reached (4,000,000 units shared by keys, descriptions and candidate content)."
        })
      if (!result.replayable)
        assembly.loreFallback = fallback ?? {
          ...result,
          previewEffects: {
            frozen: Object.fromEntries(Object.entries(assembly.frozen).filter(([key]) => !beforeFrozen.has(key))),
            issues: assembly.issues.slice(beforeIssues)
          }
        }
      const record = (book: string, uid: number, activation: LoreRecord, text: string) => {
        const input = inputById.get(book)!
        return env.verbatim(
          `lore:${book}:${uid}`,
          { kind: "lorebook", book, revision: input.revision, uid, activation },
          text
        )
      }
      // ST's prompt scripts for world info run on each entry's content as it goes in
      // (world-info.js): with the entry's depth when it's placed at one, otherwise with none.
      const scripted = (entry: LorebookEntry, content: string, piece: number) => {
        const runner = assembly.scripts
        if (!runner || runner.list.length === 0) return piece
        const [ran] = applyScripts(assembly, runner, [
          { text: content, placement: PLACEMENT.worldInfo, depth: entry.position === "at_depth" ? entry.depth : null }
        ])
        if (!ran || ran.text === content) return piece
        assembly.pieces[piece] = {
          ...assembly.pieces[piece]!,
          text: ran.text,
          ...(ran.applied ? { scripts: ran.applied } : {})
        }
        return piece
      }
      const lore: Array<NonNullable<typeof assembly.lore>[number]> = result.activated.map((a) => ({
        entry: a.entry,
        piece: scripted(
          a.entry,
          a.entry.content,
          record(a.book, a.entry.uid, { status: "activated", step: a.step, why: a.why }, a.entry.content)
        ),
        book: a.book,
        revision: inputById.get(a.book)!.revision
      }))
      // Entries pinned above the history stay while its start holds (DESIGN §1.3), matched or
      // not; composition lets them go if the start moves this turn. A changed configuration
      // (a book switched or edited, the preset, the setting) re-evaluates everything.
      const prior = previousStart(assembly)?.state
      const pins =
        !need(assembly, "mode").loreBelowHistory && prior?.configuration === configurationOf(assembly)
          ? (prior.pinnedLore ?? [])
          : []
      const activatedKeys = new Set(lore.map((e) => `${e.book}:${e.entry.uid}`))
      const pinnedOnlyKeys = new Set<string>()
      const entriesByBook =
        pins.length > 0
          ? new Map(
              inputs.map((b) => [
                `${b.id}:${b.revision}`,
                new Map(b.doc.entries.filter((e) => e.enabled).map((e) => [e.uid, e]))
              ])
            )
          : undefined
      for (const pin of pins) {
        const pinKey = `${pin.book}:${pin.uid}`
        if (activatedKeys.has(pinKey)) continue
        const book = inputById.get(pin.book)
        if (!book || book.revision !== pin.revision) continue
        const entry = entriesByBook?.get(`${pin.book}:${pin.revision}`)?.get(pin.uid)
        if (!entry || !characterFilterPasses(entry.character_filter, speaker)) continue
        const content = env.preview(
          `lore:${book.id}:${entry.uid}:content`,
          entry.content,
          optionsByBook.get(book.id) ?? optionsFor(book)
        )
        lore.push({
          entry: { ...entry, content },
          piece: scripted(
            entry,
            content,
            record(book.id, entry.uid, { status: "activated", step: 0, why: { kind: "pinned" } }, content)
          ),
          book: book.id,
          revision: book.revision,
          pinnedOnly: true
        })
        activatedKeys.add(pinKey)
        pinnedOnlyKeys.add(pinKey)
      }
      // What the `lore` decision point would ask: enabled entries with a question that nothing
      // included. Only for a reply's first assembly; the caller asks, then assembles again.
      if (!assembly.request.decisions && !assembly.request.summaryJob && !assembly.request.rewrite) {
        const included = new Set(lore.map((e) => `${e.book}:${e.entry.uid}`))
        const candidates = result.skipped
          .filter(
            ({ book, entry, reason, keywordMiss }) =>
              (keywordMiss || reason === "no_primary" || reason === "secondary") &&
              !entry.constant &&
              (entry.decision_hint ?? "").trim() !== "" &&
              !included.has(`${book}:${entry.uid}`)
          )
          .toSorted((a, b) => b.entry.order - a.entry.order)
          .slice(0, 32)
        if (candidates.length > 0)
          assembly.loreDecision = {
            stamp: decisionStamp,
            candidates: candidates.map(({ book, entry }) => ({
              key: `${book}:${entry.uid}`,
              title: entry.comment,
              question: entry.decision_hint!.trim()
            })),
            recent
          }
      }
      // A pin takes the place activation would give it, so the pinned blocks stay byte for byte.
      const rank = new Map(
        books
          .flatMap((book) => book.document.entries.map((entry) => ({ key: `${book.id}:${entry.uid}`, entry })))
          .toSorted((a, b) => b.entry.order - a.entry.order)
          .map(({ key }, i) => [key, i])
      )
      const rankOf = (e: (typeof lore)[number]) => rank.get(`${e.book}:${e.entry.uid}`) ?? rank.size
      if (pinnedOnlyKeys.size > 0) lore.sort((a, b) => rankOf(a) - rankOf(b))

      // Append-on-trigger Lorebooks (spec/THINKING-PRESERVATION.md §8.1): in `append_only` mode,
      // lore entries are never injected into Turn 0 (`worldInfoBefore`/`worldInfoAfter`) or sliding
      // depths. Instead, newly activated entries are appended once as `<lore>` reminders on Turn T
      // and suppressed from re-triggering until Turn T is compacted out of the active epoch.
      const thinking = resolveThinkingPreservation(
        Boolean(assembly.request.agent?.workshop || assembly.request.summaryJob?.workshop),
        assembly.state?.thinkingSettings,
        assembly.thinkingDefaults,
        assembly.preset ? reasoningSendBack(replySectionsOf(assembly.preset.doc)) : 0
      )
      const effectiveContextMode = assembly.request.agent?.stageContextMode ?? thinking.contextMode
      if (effectiveContextMode === "append_only" && !assembly.request.summarizing && lore.length > 0) {
        const epochLoreKeys = new Set<string>()
        for (const h of assembly.history ?? []) {
          for (const rem of h.reminders ?? []) {
            if (rem.kind === "lore" && rem.dedupeKey) epochLoreKeys.add(rem.dedupeKey)
          }
        }
        const pending = (assembly.pendingPersistReminders ??= [])
        for (const item of lore) {
          const identity = loreIdentity(item.book, item.entry)
          if (epochLoreKeys.has(identity)) continue
          epochLoreKeys.add(identity)
          const title = item.entry.comment?.trim() || item.entry.keys[0]?.trim() || "Lore"
          const text = item.entry.content.trim()
          if (!text) continue
          pending.push({
            kind: "lore",
            dedupeKey: identity,
            title,
            content: `<lore name="${title.replaceAll('"', "'")}">\n${text}\n</lore>`
          })
        }
        assembly.lore = []
      } else {
        assembly.lore = lore
      }
      for (const s of result.skipped)
        if (!pinnedOnlyKeys.has(`${s.book}:${s.entry.uid}`))
          record(s.book, s.entry.uid, { status: "skipped", step: s.step, reason: s.reason }, "")
      for (const issue of result.issues)
        assembly.issues.push({
          kind: "lorebook_issue",
          message: `${issue.book} #${issue.uid}${issue.key ? ` (${issue.key})` : ""}: ${issue.detail}${issue.count > 1 ? ` (${issue.count} entries/keys)` : ""}`
        })
      if (result.skipped.some((s) => s.reason === "budget"))
        assembly.issues.push({
          kind: "lorebook_issue",
          message:
            "Lorebook token allowance reached; entries were left out. In our layouts this also cuts ignore_budget overflow."
        })
      return assembly
    })
}
