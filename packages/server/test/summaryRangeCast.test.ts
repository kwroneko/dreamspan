// A summary request sees who its range's messages were written with (ARCHITECTURE §16 "The cast a
// summary sees"), not the chat's cast now: the personas the user played there, across a switch,
// and the characters their versions recorded. Synthetic chats only: one switched in the app, and
// an ST import whose user-side messages were written as two personas.
import { assert } from "@effect/vitest"
import { type ChatId, type EntityId, NewVersion, type SlotId } from "@dreamspan/shared/chat.ts"
import { Effect } from "effect"
import { Reader } from "../src/db/Database.ts"
import type { ContextSnapshot } from "../src/assembler/types.ts"
import { cardDoc } from "./support/docs.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { lcmHarness, lcmTest } from "./support/lcmHarness.ts"
import { KAREN, KIM, personaSwitchFolder, RHEE } from "./support/stPersonaSwitches.ts"
import { importStFolder } from "./support/stUpload.ts"

type Harness = Effect.Success<ReturnType<typeof lcmHarness>>

/** Enqueues, claims and assembles one L1 job over messages `from`..`to` of `chatId`'s path. */
const summarize = (h: Harness, chatId: ChatId, from: number, to: number) =>
  Effect.gen(function* () {
    const path = yield* h.reader.GetPath({ userId: h.userId, chatId, leafSlotId: null, limit: 500 })
    const [queued] = yield* h.writer.EnqueueSummaries({
      userId: h.userId,
      chatId,
      leafSlotId: path.entries.at(-1)!.slotId as SlotId,
      chunks: [
        {
          target: 100,
          inputs: path.entries
            .slice(from, to + 1)
            .map((e) => ({ slotId: e.slotId, versionId: e.version.id, amendCount: e.version.rowVersion - 1 }))
        }
      ],
      requestClass: "interactive"
    })
    assert.isDefined(queued)
    const job = (yield* h.writer.ClaimSummaryJob({ userId: h.userId }))!
    const built = yield* h.reader.AssembleSummary({ userId: h.userId, jobId: job.id, attempt: job.epoch })
    const snapshot = JSON.parse(built.snapshot) as ContextSnapshot
    // A rebuild (the inspector's) sees the same cast.
    const rebuilt = yield* h.reader.RebuildContext({ userId: h.userId, snapshot: built.snapshot })
    assert.strictEqual(rebuilt._tag, "Rebuilt")
    if (rebuilt._tag === "Rebuilt")
      assert.deepStrictEqual((JSON.parse(rebuilt.snapshot) as ContextSnapshot).inputs.cards, snapshot.inputs.cards)
    // Out of the way of the next, overlapping range: nothing is sent.
    yield* fixtureSql(h.dataDir, [
      { sql: "UPDATE summarization_jobs SET status='failed' WHERE id=?", params: [job.id] }
    ])
    return {
      snapshot,
      cards: snapshot.inputs.cards.map((c) => c.entity as string),
      text: snapshot.request.messages
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n")
    }
  })

lcmTest("a summary sees the persona its messages were written with, across an in-app switch", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 0 })
    const card = (name: string, description: string) =>
      h.writer.CreateEntity({
        userId: h.userId,
        kind: "card",
        label: name,
        subtitle: "",
        doc: cardDoc(name, { description }),
        schemaVersion: 1,
        origin: "user",
        sourcePath: null
      })
    const host = (yield* card("Host Wren", "HOST-DESCRIPTION.")).entityId as EntityId
    const alma = (yield* card("Alma", "ALMA-PERSONA-DESCRIPTION.")).entityId as EntityId
    const brin = (yield* card("Brin", "BRIN-PERSONA-DESCRIPTION.")).entityId as EntityId
    for (const persona of [alma, brin]) yield* h.api.SetPersona({ entityId: persona, persona: true })
    yield* h.api.ChangeCast({ chatId: h.chat.id, slotId: null, change: { _tag: "Join", entityId: host } })
    yield* h.api.ChangeCast({ chatId: h.chat.id, slotId: null, change: { _tag: "Persona", entityId: alma } })
    const append = (speaker: EntityId, content: string) =>
      Effect.tap(
        h.writer.AppendMessage({
          userId: h.userId,
          chatId: h.chat.id,
          parentSlotId: h.rows.at(-1)?.slotId ?? null,
          branch: false,
          commitDraft: null,
          version: new NewVersion({
            speakerEntityId: speaker,
            writer: "human",
            content,
            status: "complete",
            macroMode: "verbatim",
            origin: "user_written"
          })
        }),
        (row) => Effect.sync(() => void h.rows.push(row))
      )
    for (let n = 0; n < 4; n++) yield* append(n % 2 === 0 ? alma : host, `Turn ${n} before the switch.`)
    yield* h.api.ChangeCast({
      chatId: h.chat.id,
      slotId: h.rows.at(-1)!.slotId,
      change: { _tag: "Persona", entityId: brin }
    })
    for (let n = 4; n < 8; n++) yield* append(n % 2 === 0 ? brin : host, `Turn ${n} after the switch.`)

    const before = yield* summarize(h, h.chat.id, 0, 3)
    assert.sameMembers(before.cards, [host, alma])
    assert.strictEqual(before.snapshot.request.names.user, "Alma")
    assert.include(before.text, "ALMA-PERSONA-DESCRIPTION.")
    assert.notInclude(before.text, "BRIN-PERSONA-DESCRIPTION.")
    assert.include(before.text, "HOST-DESCRIPTION.")

    const across = yield* summarize(h, h.chat.id, 2, 5)
    assert.sameMembers(across.cards, [host, alma, brin])
    assert.strictEqual(across.snapshot.request.names.user, "Alma, Brin")
    assert.include(across.text, "ALMA-PERSONA-DESCRIPTION.")
    assert.include(across.text, "BRIN-PERSONA-DESCRIPTION.")

    const after = yield* summarize(h, h.chat.id, 4, 7)
    assert.sameMembers(after.cards, [host, brin])
    assert.strictEqual(after.snapshot.request.names.user, "Brin")
    assert.notInclude(after.text, "ALMA-PERSONA-DESCRIPTION.")

    // A reply still uses the chat's cast now.
    const reply = JSON.parse(
      (yield* h.reader.AssembleContext({
        userId: h.userId,
        chatId: h.chat.id,
        slotId: h.rows.at(-1)!.slotId,
        versionId: h.rows.at(-1)!.version.id,
        frozen: null,
        now: 1,
        timeZone: "UTC"
      })).snapshot
    ) as ContextSnapshot
    assert.sameMembers(
      reply.inputs.cards.map((c) => c.entity as string),
      [host, brin]
    )
  })
)

lcmTest("an imported chat's summary sees the persona each part was written as", (server) =>
  Effect.gen(function* () {
    const h = yield* lcmHarness(server, { messages: 0 })
    // Messages 0-5 written as Kim, 6-11 as Captain Rhee: the import selects Rhee for the chat.
    const folder = personaSwitchFolder({ messages: 12, switchEvery: 6, singleBranches: 0, groupBranches: 0 })
    yield* importStFolder(folder.files)
    const shell = yield* h.api.GetShellCards()
    const idOf = (name: string) =>
      [...shell.cards, ...shell.personas].find((c) => c.card.name === name)!.card.entityId as string
    const sources = yield* (yield* Reader).StImportSources({ userId: h.userId })
    const record = sources.chats.find((r) => r.source === `chats/${KAREN}/${KAREN} - 2025-11-01@20h00m00s.jsonl`)!
    const chatId = record.chatId as ChatId
    yield* h.writer.AddStateEvent({
      userId: h.userId,
      chatId,
      slotId: null,
      versionId: null,
      scope: null,
      data: { key: "lcm.settings", value: { enabled: true, leafInput: 500, leafTarget: 100 } }
    })
    const karen = idOf(KAREN),
      kim = idOf(KIM.name),
      rhee = idOf(RHEE.name)

    const start = yield* summarize(h, chatId, 0, 4)
    assert.sameMembers(start.cards, [karen, kim])
    assert.strictEqual(start.snapshot.request.names.user, KIM.name)
    assert.include(start.text, KIM.description)
    assert.notInclude(start.text, RHEE.description)

    // A range with no user-side message of its own goes by the persona last written as.
    const replyOnly = yield* summarize(h, chatId, 4, 4)
    assert.sameMembers(replyOnly.cards, [karen, kim])

    const across = yield* summarize(h, chatId, 4, 8)
    assert.sameMembers(across.cards, [karen, kim, rhee])
    assert.include(across.text, KIM.description)
    assert.include(across.text, RHEE.description)

    const end = yield* summarize(h, chatId, 8, 11)
    assert.sameMembers(end.cards, [karen, rhee])
    assert.notInclude(end.text, KIM.description)
  })
)
