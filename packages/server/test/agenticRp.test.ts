// Tests for spec/AGENTIC-RP.md Units 1–4:
// - `roll_dice` parser, unbiased RNG, public/hidden presentation
// - Upgraded notes (`hidden` DM-only flag, Markdown section replacement in `edit_note`)
// - Universal branch-causal working context (`pin_context` by call_id & content, replace, budget,
//   tail assembly without touching history, and swipe reversion)
// - Cached PDF extraction (`pdfjs-dist`), confined read-only story reference folder tools & manifest
// - `ask_helper` opt-in MCP access (`agent.mcp_helper`) and story reference file inheritance
import { assert, describe, it } from "@effect/vitest"
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ChatId, ForkId, SlotId, VersionId } from "@dreamspan/shared/chat.ts"
import type { UserId } from "@dreamspan/shared/domain.ts"
import {
  cleanPresetAgentDefaults,
  parsePostSyncModelPick,
  parsePrepModelPick,
  resolveAgentSettings
} from "@dreamspan/shared/agentDefaults.ts"
import { foldState, type FoldableEvent } from "@dreamspan/shared/state.ts"
import { formatWorkingContext } from "@dreamspan/shared/workingContext.ts"
import { STORY_HELPER } from "@dreamspan/shared/subagents.ts"
import { Effect } from "effect"
import { defaultMode } from "../src/agent/modes.ts"
import { stepsOf } from "../src/agent/steps.ts"
import { buildTurnPrep } from "../src/agent/splitTurn.ts"
import { evaluateDice, parseDiceExpression, rollDice } from "../src/agent/tools/dice.ts"
import { LORE_QUERY_CAP_CHARS, lookupLore } from "../src/agent/tools/lore.ts"
import { exportStPreset } from "../src/formats/preset.ts"
import { builtinPreset } from "../src/db/assemblySources.ts"
import { replaceMarkdownSection } from "../src/agent/tools/notes.ts"
import { listNotes } from "../src/agent/tools/notesPart.ts"
import { makeStoryFileTools } from "../src/agent/tools/storyFiles.ts"
import { pinContext, unpinContext } from "../src/agent/tools/workingContext.ts"
import type { ToolContext } from "../src/agent/tools.ts"
import { looksLikeContextMarkup } from "../src/assembler/contextMarkup.ts"
import { extractPdf, formatPdfOutline, formatPdfPages, parsePageSpec, searchPdf } from "../src/files/pdfReader.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { client, posted, serverLayer, testConfig } from "./support/config.ts"
import { fakeTool, startFakeMcpServer } from "./support/fakeMcpServer.ts"
import { eventually, finished, generateReply } from "./support/generation.ts"
import { sse, startMockProvider } from "./support/mockProvider.ts"
import { completions, isChild, mockProvider, scripted, TRIGGER } from "./support/subagentScript.ts"

/** Builds a minimal valid multi-page PDF with real text streams for `pdfjs-dist` testing. */
const makeMinimalPdf = (pages: ReadonlyArray<string>): Buffer => {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")
  const objects: Array<string> = []
  // 1: Catalog, 2: Pages, 3: Font
  const pageIds: Array<number> = []
  const pageObjs: Array<string> = []
  let nextId = 4
  for (const text of pages) {
    const contentId = nextId++
    const pageId = nextId++
    pageIds.push(pageId)
    const stream = `BT /F1 12 Tf 72 720 Td (${esc(text)}) Tj ET`
    pageObjs.push(
      `${contentId} 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`
    )
    pageObjs.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    )
  }
  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`)
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>\nendobj\n`
  )
  objects.push(`3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`)
  objects.push(...pageObjs)

  let body = "%PDF-1.4\n"
  const offsets: Array<number> = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body))
    body += obj
  }
  const xrefAt = Buffer.byteLength(body)
  body += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i]!).padStart(10, "0")} 00000 n \n`
  }
  body += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`
  return Buffer.from(body, "utf8")
}

describe("Unit 1: roll_dice", () => {
  it("parses and evaluates standard notation including keep/drop and arithmetic", () => {
    const seq = (values: ReadonlyArray<number>) => {
      let i = 0
      return () => values[i++]!
    }
    const adv = evaluateDice("2d20kh1 + 5", seq([4, 17]))
    assert.isTrue(adv.ok)
    if (adv.ok) {
      assert.strictEqual(adv.result.normalized, "2d20kh1+5")
      assert.strictEqual(adv.result.total, 22)
    }

    const disadv = evaluateDice("2d20kl1 - 1", seq([19, 6]))
    assert.isTrue(disadv.ok)
    if (disadv.ok) assert.strictEqual(disadv.result.total, 5)

    const stat = evaluateDice("4d6dl1", seq([2, 5, 6, 3]))
    assert.isTrue(stat.ok)
    if (stat.ok) assert.strictEqual(stat.result.total, 14)

    const multi = evaluateDice("2d6 + 1d4 - 2", seq([3, 4, 2]))
    assert.isTrue(multi.ok)
    if (multi.ok) assert.strictEqual(multi.result.total, 7)
  })

  it("rejects malformed or out-of-bounds formulas", () => {
    for (const bad of ["", "0d6", "1d1", "2d6kh3", "101d6", "1d1001", "+1d20", "foo", "1d20+"]) {
      const parsed = parseDiceExpression(bad)
      assert.isFalse(parsed.ok, `expected "${bad}" to fail`)
    }
  })

  it.effect("executes rollDice tool with unbiased bounds and presentation metadata", () =>
    Effect.gen(function* () {
      const out = yield* rollDice.execute({} as ToolContext, {
        expression: "2d20kh1+4",
        reason: "Dexterity save",
        hidden: true
      })
      assert.isFalse(out.isError === true)
      assert.include(out.text, "Dexterity save: 2d20kh1+4 = ")
      assert.include(out.text, "Visibility: hidden DM roll")
      assert.isDefined(out.presentation)
      assert.include(out.presentation!.title, "Dexterity save: 2d20kh1+4 → ")
      assert.include(out.presentation!.subtitle ?? "", "Hidden · ")
    })
  )
})

describe("Unit 2: Markdown section edits for notes", () => {
  it("replaces a heading section cleanly while keeping surrounding sections intact", () => {
    const doc = [
      "# Campaign Tracker",
      "",
      "## Party",
      "| Name | HP |",
      "| Lyra | 28/28 |",
      "",
      "## Combat",
      "Round 1: Goblin A (7 HP)",
      "### Notes",
      "Torch lit",
      "",
      "## Quests",
      "- Find the crypt"
    ].join("\n")

    const replaced = replaceMarkdownSection(doc, "Combat", "Round 2: Goblin A (2 HP)")
    assert.isTrue("text" in replaced)
    if ("text" in replaced) {
      assert.include(replaced.text, "## Party\n| Name | HP |")
      assert.include(replaced.text, "## Combat\nRound 2: Goblin A (2 HP)")
      assert.notInclude(replaced.text, "Round 1")
      assert.include(replaced.text, "## Quests\n- Find the crypt")
    }

    const missing = replaceMarkdownSection(doc, "Loot", "50 gp", false)
    assert.isTrue("error" in missing)

    const appended = replaceMarkdownSection(doc, "Loot", "- 50 gp\n- Silver dagger", true)
    assert.isTrue("text" in appended)
    if ("text" in appended) {
      assert.include(appended.text, "## Loot\n- 50 gp\n- Silver dagger")
    }
  })
})

describe("Unit 3: Working context folding and formatting", () => {
  it("folds pin, replace, unpin, budget, spoilerSafe, referenceFolder, and mcpHelper state events", () => {
    const events: Array<FoldableEvent> = [
      { scope: null, data: { key: "agent.spoiler_safe", value: { on: true } } },
      { scope: null, data: { key: "agent.working_budget", value: { tokens: 8000 } } },
      {
        scope: null,
        data: {
          key: "agent.working_pin",
          value: {
            id: "p1",
            title: "Room 14",
            content: "Hidden trap behind tapestry.",
            source: "ref_read_file",
            pinnedAtDepth: 5
          }
        }
      },
      {
        scope: null,
        data: {
          key: "agent.working_pin",
          value: { id: "p2", title: "Goblin Boss", content: "AC 17, HP 21", pinnedAtDepth: 6 }
        }
      },
      { scope: null, data: { key: "agent.working_unpin", value: { id: "p1" } } },
      { scope: null, data: { key: "story.reference_folder", value: { path: "/files/Campaign", inode: 123 } } }
    ]
    const state = foldState(events)
    assert.strictEqual(state.spoilerSafe, true)
    assert.strictEqual(state.workingBudget, 8000)
    assert.deepStrictEqual(
      state.workingPins?.map((p) => p.id),
      ["p2"]
    )
    assert.deepStrictEqual(state.storyReferenceFolder, { path: "/files/Campaign", inode: 123 })

    const rendered = formatWorkingContext(state.workingPins ?? [], state.workingBudget ?? 6000, 10)
    assert.include(rendered, `<working_context`)
    assert.include(rendered, `id="p2"`)
    assert.include(rendered, `age="4 turns ago"`)
    assert.isTrue(looksLikeContextMarkup(rendered, []))
  })
})

describe("Unit 4: Cached PDF reader and confined read-only story reference folder", () => {
  it("extracts multi-page PDF text, caches by SHA-256, parses page specs, and searches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dreamspan-pdf-"))
    try {
      const pdfBytes = makeMinimalPdf([
        "Chapter One: Barovia Village and the Blood on the Vine tavern.",
        "Chapter Two: Old Bonegrinder windmill guarded by night hags."
      ])
      const cacheDir = join(dir, "pdf-cache")
      const first = await extractPdf(pdfBytes, cacheDir)
      assert.strictEqual(first.pageCount, 2)
      assert.include(first.pages[0]!, "Barovia Village")
      assert.include(first.pages[1]!, "Old Bonegrinder")

      // Second read hits disk cache cleanly.
      const second = await extractPdf(pdfBytes, cacheDir)
      assert.deepStrictEqual(second, first)

      const spec = parsePageSpec("2", first.pageCount)
      assert.isTrue(spec.ok)
      if (spec.ok) {
        const formatted = formatPdfPages(first, spec.pages)
        assert.include(formatted, "--- Page 2 of 2 ---")
        assert.include(formatted, "night hags")
      }

      const outline = formatPdfOutline(first, "module.pdf")
      assert.include(outline, "2 pages")

      const hits = searchPdf(first, "old bonegrinder")
      assert.strictEqual(hits.length, 1)
      assert.strictEqual(hits[0]!.page, 2)
      assert.include(hits[0]!.excerpt, "Old Bonegrinder")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("reads text, PDFs, images, manifest, and refuses symlinks/path traversal in story reference folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dreamspan-storyfiles-"))
    try {
      const filesDir = join(dir, "files")
      const homesDir = join(dir, "homes")
      const userId = "user-1" as UserId
      const campaignDir = join(filesDir, userId, "Campaign")
      await mkdir(campaignDir, { recursive: true })
      await writeFile(join(campaignDir, "INDEX.md"), "# Lost Mine\nChapter 1: Goblin Arrows\n", "utf8")
      await writeFile(join(campaignDir, "room1.md"), "Line 1\nSecret door behind the altar.\n", "utf8")
      await writeFile(join(campaignDir, "module.pdf"), makeMinimalPdf(["Wave Echo Cave holds the Forge of Spells."]))
      // Plant a symlink pointing outside the reference folder.
      const secretFile = join(dir, "outside-secret.txt")
      await writeFile(secretFile, "TOP SECRET", "utf8")
      await symlink(secretFile, join(campaignDir, "evil-link.txt"))

      const host = makeStoryFileTools({
        filesDir,
        homesDir,
        dataDir: dir,
        locateFolder: (_uid, stored) => Effect.succeed(stored.path)
      })

      const manifest = await Effect.runPromise(host.manifestFor(userId, { path: "/files/Campaign", inode: null }))
      assert.isNotNull(manifest)
      assert.include(manifest!, "INDEX.md")
      assert.include(manifest!, "Lost Mine")
      assert.notInclude(manifest!, "evil-link.txt")

      const mockContext = {
        userId,
        chatId: "chat-1" as ChatId,
        forkId: null as ForkId | null,
        slotId: "slot-1" as SlotId,
        versionId: "ver-1" as VersionId,
        rolloutId: "roll-1",
        toolCallId: "call-1",
        leafSlotId: null,
        viewers: null,
        cache: new Map(),
        reader: {
          StateEventsAt: () =>
            Effect.succeed([
              {
                scope: null,
                data: { key: "story.reference_folder", value: { path: "/files/Campaign", inode: null } }
              }
            ])
        }
      } as unknown as ToolContext

      const [refList, refSearch, refRead] = host.tools as [
        (typeof host.tools)[number],
        (typeof host.tools)[number],
        (typeof host.tools)[number]
      ]

      const listed = await Effect.runPromise(refList.execute(mockContext, {} as never))
      assert.include(listed.text, "room1.md")
      assert.include(listed.text, "module.pdf")
      assert.notInclude(listed.text, "evil-link.txt")

      const readPdf = await Effect.runPromise(refRead.execute(mockContext, { path: "module.pdf", pages: "1" } as never))
      assert.isFalse(readPdf.isError === true)
      assert.include(readPdf.text, "Forge of Spells")

      const searchRes = await Effect.runPromise(refSearch.execute(mockContext, { query: "Forge Spells" } as never))
      assert.include(searchRes.text, "module.pdf (p. 1)")

      // Traversal and symlink must be refused.
      const escaped = await Effect.runPromise(refRead.execute(mockContext, { path: "../outside-secret.txt" } as never))
      assert.isTrue(escaped.isError === true)
      const linked = await Effect.runPromise(refRead.execute(mockContext, { path: "evil-link.txt" } as never))
      assert.isTrue(linked.isError === true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("End-to-end: pin_context by call_id, hidden notes, and tail context assembly", () => {
  it.live("pins from a rollout tool result, injects <working_context> in next turn, and reverts on swipe", () => {
    const config = testConfig()
    const chunk = (delta: unknown, finish: string | null) => ({
      id: "cmpl-rp",
      object: "chat.completion.chunk",
      model: "served-model",
      choices: [{ index: 0, delta, finish_reason: finish }]
    })
    const toolCall = (id: string, name: string, args: unknown) => [
      chunk(
        {
          role: "assistant",
          tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }]
        },
        null
      ),
      chunk({}, "tool_calls")
    ]

    const turns: Array<ReadonlyArray<unknown>> = [
      // Turn 1 (initial generateReply): roll dice
      toolCall("c_dice", "roll_dice", { expression: "1d20+5", reason: "Perception" }),
      // Turn 1, request 2: pin the dice call_id + write a hidden DM note
      [
        chunk(
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "c_pin",
                type: "function",
                function: {
                  name: "pin_context",
                  arguments: JSON.stringify({ call_id: "c_dice", title: "Active Perception Check", id: "check1" })
                }
              },
              {
                index: 1,
                id: "c_note",
                type: "function",
                function: {
                  name: "write_note",
                  arguments: JSON.stringify({
                    title: "DM Secrets",
                    content: "## Traps\nPit trap in hallway.",
                    hidden: true
                  })
                }
              },
              {
                index: 2,
                id: "c_hud",
                type: "function",
                function: {
                  name: "write_note",
                  arguments: JSON.stringify({
                    title: "Party",
                    content: "## Status\nHP 24/32 · AC 16",
                    hud: true,
                    summary: "HP 24/32 · AC 16"
                  })
                }
              }
            ]
          },
          null
        ),
        chunk({}, "tool_calls")
      ],
      // Turn 1, request 3: send final reply
      toolCall("c_send1", "send_message", { message: "You peer down the shadowed corridor." }),
      // Turn 2, request 1: update HUD note section & summary
      toolCall("c_edit_hud", "edit_note", {
        note: "Party",
        section: "Status",
        content: "HP 17/32 · AC 16",
        summary: "HP 17/32 · AC 16"
      }),
      // Turn 2, request 2: reply
      toolCall("c_send2", "send_message", { message: "You spot a loose flagstone ahead." }),
      // Turn 1 swipe: no pins or HUD notes created!
      toolCall("c_swipe", "send_message", { message: "Alternate corridor reply." })
    ]

    let idx = 0
    return Effect.gen(function* () {
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((_req, res) => {
            const events = turns[idx++] ?? toolCall("c_fallback", "send_message", { message: "Done." })
            sse(res, [...events, "[DONE]"])
          })
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const reader = yield* Reader
      const writer = yield* Writer
      const {
        version: v1,
        events,
        chat
      } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
        model: {},
        mira: { description: "An impartial tabletop DM." },
        state: [
          { key: "agent.enabled", value: { on: true } },
          {
            key: "agent.tools",
            value: { tools: ["roll_dice", "pin_context", "unpin_context", "list_notes", "write_note", "edit_note"] }
          },
          { key: "agent.spoiler_safe", value: { on: true } }
        ]
      })

      // Verify Cast reflects working pin, spoilerSafe, and HUD note (excluding hidden DM note).
      const castAfter1 = yield* api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: v1.slotId })
      assert.strictEqual(castAfter1.spoilerSafe, true)
      assert.strictEqual(castAfter1.workingPins?.length, 1)
      assert.strictEqual(castAfter1.workingPins![0]!.id, "check1")
      assert.include(castAfter1.workingPins![0]!.content, "Perception: 1d20+5 = ")
      assert.strictEqual(castAfter1.hudNotes?.length, 1)
      assert.strictEqual(castAfter1.hudNotes![0]!.title, "Party")
      assert.strictEqual(castAfter1.hudNotes![0]!.summary, "HP 24/32 · AC 16")
      assert.include(castAfter1.hudNotes![0]!.content, "HP 24/32")

      const notesAfter1 = yield* api.ListChatNotes({ chatId: chat.id, forkId: chat.currentForkId, slotId: v1.slotId })
      const dmNote = notesAfter1.find((n) => n.doc["title"] === "DM Secrets")
      assert.isDefined(dmNote)
      assert.strictEqual(dmNote!.doc["hidden"], true)

      // Turn 2: confirm provider request includes <working_context> at the tail!
      const u2 = yield* posted(
        api.SendMessage({
          chatId: chat.id,
          parentSlotId: v1.slotId as SlotId,
          branch: false,
          content: "I step carefully forward."
        })
      )
      const r2 = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: u2.entry.slotId, branch: false }))
      yield* eventually(() => finished(events, r2.entry.version.id) !== undefined)

      const turn2Req = mock.requests().at(-1)!
      const bodyStr = JSON.stringify(turn2Req.body)
      assert.include(bodyStr, "<working_context")
      assert.include(bodyStr, "Active Perception Check")
      assert.include(bodyStr, "Pit trap in hallway.")

      // Confirm HUD note edit updated summary and section content in Cast.
      const castAfter2 = yield* api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: r2.entry.slotId })
      assert.strictEqual(castAfter2.hudNotes?.length, 1)
      assert.strictEqual(castAfter2.hudNotes![0]!.summary, "HP 17/32 · AC 16")
      assert.include(castAfter2.hudNotes![0]!.content, "HP 17/32")

      // Unpin via ChangeCast and confirm workingPins clears cleanly.
      yield* api.ChangeCast({
        chatId: chat.id,
        forkId: chat.currentForkId,
        slotId: r2.entry.slotId,
        change: { _tag: "WorkingUnpin", id: "check1" }
      })
      const castUnpinned = yield* api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: r2.entry.slotId })
      assert.isUndefined(castUnpinned.workingPins)

      // Swipe Turn 1: pins, HUD note, and hidden DM note from v1 must disappear on the new swipe!
      const me = yield* api.Whoami()
      const { entry: slot1 } = yield* reader.GetSlot({ userId: me.id, slotId: v1.slotId })
      const swipe1 = yield* api.Regenerate({ slotId: slot1.slotId, expectedRowVersion: slot1.rowVersion })
      yield* eventually(() => finished(events, swipe1.version.id) !== undefined)
      const castSwiped = yield* api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: v1.slotId })
      assert.isUndefined(castSwiped.workingPins)
      assert.isUndefined(castSwiped.hudNotes)

      assert.isDefined(writer)
      assert.isDefined(pinContext)
      assert.isDefined(unpinContext)
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live("ask_helper receives read-only MCP tools only when opted in via agent.mcp_helper", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const mcp = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startFakeMcpServer({
            tools: [
              fakeTool("dnd_lookup", {
                description: "Look up a rule.",
                annotations: { readOnlyHint: true }
              })
            ],
            call: async () => ({
              content: [{ type: "text", text: "Fireball deals 8d6 fire damage in a 20-foot radius." }]
            })
          })
        ),
        (s) => Effect.promise(() => s.close())
      )
      const script = scripted({
        parent: [{ name: STORY_HELPER, args: { task: "Look up Fireball damage." }, id: "h1" }],
        child: (done, body) => {
          const mcpTool = (body.tools ?? []).map((t) => t.function.name).find((n) => n.startsWith("mcp_"))
          return done === 0 && mcpTool ? { name: mcpTool, args: {}, id: "m1" } : undefined
        },
        report: "Fireball deals 8d6 fire damage.",
        answer: "Flames erupt."
      })
      const provider = yield* mockProvider(script.handler)
      const api = yield* client()
      const created = yield* api.CreateMcpConnection({
        settings: { name: "DndArchive", about: "", transport: "streamable-http", url: mcp.streamableUrl, timeoutS: 30 }
      })
      assert.isTrue(created.check.ok, created.check.detail)
      const connId = created.connection.id

      // 1. MCP enabled on story, but NOT opted into story helper: helper gets NO mcp_* tool.
      yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${provider.url}/v1` },
        model: {},
        content: `${TRIGGER} cast fireball`,
        state: [
          { key: "agent.enabled", value: { on: true } },
          { key: "output.contract", value: "final_text" },
          { key: "agent.tools", value: { tools: ["search_chat", STORY_HELPER] } },
          { key: "agent.mcp", value: { connection: connId, on: true } }
        ]
      })
      const childrenBefore = completions(provider.requests()).filter(isChild)
      assert.isAbove(childrenBefore.length, 0)
      const beforeTools = (childrenBefore[0]!.tools ?? []).map((t) => t.function.name)
      assert.isEmpty(beforeTools.filter((n) => n.startsWith("mcp_")))
      assert.lengthOf(
        mcp.methods().filter((m) => m === "tools/call"),
        0
      )

      // 2. Now opt the server into story helper via agent.mcp_helper: helper gets mcp_* + read_result and calls it!
      const beforeReqCount = provider.requests().length
      yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${provider.url}/v1` },
        model: {},
        content: `${TRIGGER} cast fireball again`,
        state: [
          { key: "agent.enabled", value: { on: true } },
          { key: "output.contract", value: "final_text" },
          { key: "agent.tools", value: { tools: ["search_chat", STORY_HELPER] } },
          { key: "agent.mcp", value: { connection: connId, on: true } },
          { key: "agent.mcp_helper", value: { connection: connId, on: true } }
        ]
      })
      const childrenAfter = completions(provider.requests().slice(beforeReqCount)).filter(isChild)
      assert.isAbove(childrenAfter.length, 0)
      const afterTools = (childrenAfter[0]!.tools ?? []).map((t) => t.function.name)
      assert.isNotEmpty(afterTools.filter((n) => n.startsWith("mcp_")))
      assert.include(afterTools, "read_result")
      assert.lengthOf(
        mcp.methods().filter((m) => m === "tools/call"),
        1
      )
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live(
    "character-scoped HUD notes follow presence/away, stay in DM context while present, and remain readable on demand via list_notes",
    () => {
      const config = testConfig()
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
        id: "chatcmpl-hud",
        object: "chat.completion.chunk",
        model: "mock-model",
        choices: [{ index: 0, delta, finish_reason: finish }]
      })
      const toolCall = (id: string, name: string, args: unknown) => [
        chunk(
          {
            role: "assistant",
            tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }]
          },
          null
        ),
        chunk({}, "tool_calls")
      ]

      const turns: Array<ReadonlyArray<unknown>> = [
        // Turn 1: DM writes a HUD note scoped to Tobin (present) + a chat-wide Combat HUD note
        [
          chunk(
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "c_tobin",
                  type: "function",
                  function: {
                    name: "write_note",
                    arguments: JSON.stringify({
                      title: "Tobin Sheet",
                      for: "Tobin",
                      hud: true,
                      summary: "HP 24/32 · AC 16",
                      content: "## Stats\nHP 24/32, AC 16, Longsword +5."
                    })
                  }
                },
                {
                  index: 1,
                  id: "c_combat",
                  type: "function",
                  function: {
                    name: "write_note",
                    arguments: JSON.stringify({
                      title: "Combat",
                      hud: true,
                      summary: "Rd 1 · Road",
                      content: "Two wolves ahead."
                    })
                  }
                }
              ]
            },
            null
          ),
          chunk({}, "tool_calls")
        ],
        toolCall("c_s1", "send_message", { message: "The wolves prowl closer." }),
        // Turn 2 (while Tobin is away): DM calls list_notes({ note: "Tobin Sheet" }) to read Tobin's sheet on demand
        toolCall("c_read_away", "list_notes", { note: "Tobin Sheet" }),
        toolCall("c_s2", "send_message", { message: "Meanwhile, back at camp..." })
      ]

      let idx = 0
      return Effect.gen(function* () {
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((_req, res) => {
              const events = turns[idx++] ?? toolCall("c_fb", "send_message", { message: "Done." })
              sse(res, [...events, "[DONE]"])
            })
          ),
          (m) => Effect.promise(() => m.close())
        )
        const api = yield* client()
        const {
          version: v1,
          events,
          chat
        } = yield* generateReply(api, {
          connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
          model: {},
          mira: { description: "An impartial tabletop DM." },
          state: [
            { key: "agent.enabled", value: { on: true } },
            { key: "agent.tools", value: { tools: ["list_notes", "write_note", "edit_note"] } }
          ]
        })

        // Turn 1: both Combat (chat-wide) and Tobin Sheet (scoped to Tobin via not_muted) appear in Cast.hudNotes.
        const cast1 = yield* api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: v1.slotId })
        const tobinId = cast1.playedByMe[0]!
        assert.strictEqual(cast1.hudNotes?.length, 2)
        const tobinHud = cast1.hudNotes!.find((n) => n.title === "Tobin Sheet")
        const combatHud = cast1.hudNotes!.find((n) => n.title === "Combat")
        assert.isDefined(tobinHud)
        assert.strictEqual(tobinHud!.card, tobinId)
        assert.strictEqual(tobinHud!.summary, "HP 24/32 · AC 16")
        assert.isDefined(combatHud)
        assert.isUndefined(combatHud!.card)

        // Mark Tobin as away: Tobin Sheet disappears from Cast.hudNotes, while Combat remains!
        yield* api.ChangeCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: v1.slotId,
          change: { _tag: "Away", entityId: tobinId, away: true }
        })
        const castAway = yield* api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: v1.slotId })
        assert.deepStrictEqual(
          castAway.hudNotes?.map((n) => n.title),
          ["Combat"]
        )

        // Turn 2 while Tobin is away: Tobin Sheet is NOT auto-injected into DM context,
        // but list_notes({ note: "Tobin Sheet" }) reads its full content on demand!
        const u2 = yield* posted(
          api.SendMessage({
            chatId: chat.id,
            parentSlotId: v1.slotId as SlotId,
            branch: false,
            content: "Check on Tobin back at camp."
          })
        )
        const r2 = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: u2.entry.slotId, branch: false }))
        yield* eventually(() => finished(events, r2.entry.version.id) !== undefined)

        const reqs = mock.requests()
        // First request of Turn 2 (before list_notes ran): Combat is in context, Tobin Sheet is NOT.
        const turn2First = JSON.stringify(reqs.at(-2)!.body)
        assert.include(turn2First, "Two wolves ahead.")
        assert.notInclude(turn2First, "Longsword +5")
        // Second request of Turn 2 (after list_notes({ note: "Tobin Sheet" })): tool result carries Tobin's full sheet!
        const turn2Second = JSON.stringify(reqs.at(-1)!.body)
        assert.include(turn2Second, "Longsword +5")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    }
  )

  it("resolves PresetDoc.agent_defaults with tri-state chat overrides, reset to null, and never exports mcp_servers", () => {
    const presetDefaults = cleanPresetAgentDefaults({
      enabled: true,
      tools: ["roll_dice", "write_note"],
      spoiler_safe: true,
      output_contract: "both",
      request_cap: 18,
      working_budget: 12_000,
      mcp_servers: [{ id: "mcp-dnd", enabled: true, helper: true }]
    })
    assert.isDefined(presetDefaults)

    // 1. Fresh chat with no overrides inherits everything from preset defaults.
    const emptyState = foldState([])
    const inherited = resolveAgentSettings(emptyState, presetDefaults)
    assert.strictEqual(inherited.enabled, true)
    assert.deepStrictEqual(inherited.tools, ["roll_dice", "write_note"])
    assert.strictEqual(inherited.spoilerSafe, true)
    assert.strictEqual(inherited.outputContract, "both")
    assert.strictEqual(inherited.requestCap, 18)
    assert.strictEqual(inherited.workingBudget, 12_000)
    assert.deepStrictEqual(inherited.mcpChoices, { "mcp-dnd": true })
    assert.deepStrictEqual(inherited.mcpHelperChoices, { "mcp-dnd": true })

    const planned = defaultMode.plan({ state: emptyState, kind: "rp", presetDefaults })
    assert.strictEqual(planned.strategy, "agent")
    assert.deepStrictEqual(planned.tools, ["roll_dice", "write_note"])
    assert.strictEqual(planned.contract, "both")
    assert.strictEqual(planned.turnCap, 18)

    // 2. Explicit chat `false` overrides preset `true`, and `null` resets back to inheriting from preset.
    const ev = (data: FoldableEvent["data"]): FoldableEvent => ({ scope: null, data })
    const overridden = foldState([
      ev({ key: "agent.enabled", value: { on: false } }),
      ev({ key: "agent.spoiler_safe", value: { on: false } }),
      ev({ key: "output.contract", value: "final_text" }),
      ev({ key: "agent.mcp", value: { connection: "mcp-dnd" as never, on: false } }),
      ev({ key: "agent.mcp_helper", value: { connection: "mcp-dnd" as never, on: false } })
    ])
    const resolvedOverridden = resolveAgentSettings(overridden, presetDefaults)
    assert.strictEqual(resolvedOverridden.enabled, false)
    assert.strictEqual(resolvedOverridden.spoilerSafe, false)
    assert.strictEqual(resolvedOverridden.outputContract, "final_text")
    assert.deepStrictEqual(resolvedOverridden.mcpChoices, { "mcp-dnd": false })
    assert.deepStrictEqual(resolvedOverridden.mcpHelperChoices, { "mcp-dnd": false })

    const reset = foldState(
      [
        ev({ key: "agent.enabled", value: { on: null } }),
        ev({ key: "agent.spoiler_safe", value: { on: null } }),
        ev({ key: "output.contract", value: null }),
        ev({ key: "agent.mcp", value: { connection: "mcp-dnd" as never, on: null } }),
        ev({ key: "agent.mcp_helper", value: { connection: "mcp-dnd" as never, on: null } })
      ],
      overridden
    )
    const resolvedReset = resolveAgentSettings(reset, presetDefaults)
    assert.strictEqual(resolvedReset.enabled, true)
    assert.strictEqual(resolvedReset.spoilerSafe, true)
    assert.strictEqual(resolvedReset.outputContract, "both")
    assert.deepStrictEqual(resolvedReset.mcpChoices, { "mcp-dnd": true })
    assert.deepStrictEqual(resolvedReset.mcpHelperChoices, { "mcp-dnd": true })

    // 3. ST preset export never writes instance-local mcp_servers (or private ids).
    const exported = JSON.stringify(exportStPreset({ ...builtinPreset, agent_defaults: presetDefaults }))
    assert.notInclude(exported, "mcp-dnd")
    assert.notInclude(exported, "mcp_servers")
  })

  it.live("evaluates as_narrator and as_non_narrator preset prompt conditions per speaker role", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startMockProvider((_req, res) =>
            sse(res, [
              {
                id: "chatcmpl-narr",
                object: "chat.completion.chunk",
                model: "mock-model",
                choices: [{ index: 0, delta: { role: "assistant", content: "Noted." }, finish_reason: null }]
              },
              {
                id: "chatcmpl-narr",
                object: "chat.completion.chunk",
                model: "mock-model",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
              },
              "[DONE]"
            ])
          )
        ),
        (m) => Effect.promise(() => m.close())
      )
      const api = yield* client()
      const extraPrompts = [
        {
          identifier: "dm-only-prompt",
          name: "DM Only",
          role: "system" as const,
          content: "DM_ONLY_MARKER_TOKEN",
          system_prompt: false,
          marker: false,
          injection_position: "relative" as const,
          injection_depth: 4,
          injection_order: 100,
          injection_trigger: [] as Array<string>,
          forbid_overrides: false,
          condition: "as_narrator" as const
        },
        {
          identifier: "ally-only-prompt",
          name: "Ally Only",
          role: "system" as const,
          content: "ALLY_ONLY_MARKER_TOKEN",
          system_prompt: false,
          marker: false,
          injection_position: "relative" as const,
          injection_depth: 4,
          injection_order: 100,
          injection_trigger: [] as Array<string>,
          forbid_overrides: false,
          condition: "as_non_narrator" as const
        }
      ]
      const {
        chat,
        version: v1,
        events
      } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
        model: {},
        characters: ["Elara"],
        presetFields: {
          prompts: [...builtinPreset.prompts, ...extraPrompts],
          order: [
            ...builtinPreset.order,
            { identifier: "dm-only-prompt", enabled: true },
            { identifier: "ally-only-prompt", enabled: true }
          ]
        },
        before: (c) =>
          Effect.gen(function* () {
            const cast = yield* api.GetCast({ chatId: c.id, forkId: c.currentForkId, slotId: c.activeLeafSlotId })
            const miraId = cast.participants[0]!
            yield* api.ChangeCast({
              chatId: c.id,
              forkId: c.currentForkId,
              slotId: c.activeLeafSlotId,
              change: { _tag: "Role", entityId: miraId, role: "narrator" }
            })
          })
      })

      // 1. Mira (Narrator role) spoke first -> received DM_ONLY_MARKER_TOKEN, NOT ALLY_ONLY_MARKER_TOKEN
      const dmBody = JSON.stringify(mock.requests().at(-1)!.body)
      assert.include(dmBody, "DM_ONLY_MARKER_TOKEN")
      assert.notInclude(dmBody, "ALLY_ONLY_MARKER_TOKEN")

      // 2. Elara (non-narrator AI character) speaks -> receives ALLY_ONLY_MARKER_TOKEN, NOT DM_ONLY_MARKER_TOKEN
      const castNow = yield* api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: v1.slotId })
      const elaraId = castNow.participants[1]!
      const allyReply = yield* posted(
        api.Generate({
          chatId: chat.id,
          parentSlotId: v1.slotId as SlotId,
          branch: false,
          speakerEntityId: elaraId
        })
      )
      yield* eventually(() => finished(events, allyReply.entry.version.id) !== undefined)
      const allyBody = JSON.stringify(mock.requests().at(-1)!.body)
      assert.include(allyBody, "ALLY_ONLY_MARKER_TOKEN")
      assert.notInclude(allyBody, "DM_ONLY_MARKER_TOKEN")
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it.live(
    "applies PresetDoc.agent_defaults (including instance-local MCP + helper) with per-chat tri-state override & reset",
    () => {
      const config = testConfig()
      return Effect.gen(function* () {
        const mcp = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startFakeMcpServer({
              tools: [
                fakeTool("dnd_search", {
                  description: "Search D&D lore.",
                  annotations: { readOnlyHint: true }
                })
              ],
              call: async () => ({
                content: [{ type: "text", text: "Strahd rules Barovia." }]
              })
            })
          ),
          (s) => Effect.promise(() => s.close())
        )
        const script = scripted({
          parent: [{ name: STORY_HELPER, args: { task: "Look up Strahd." }, id: "ph1" }],
          child: (done, body) => {
            const mcpTool = (body.tools ?? []).map((t) => t.function.name).find((n) => n.startsWith("mcp_"))
            return done === 0 && mcpTool ? { name: mcpTool, args: {}, id: "pm1" } : undefined
          },
          report: "Strahd rules Barovia.",
          answer: "The mists close in."
        })
        const provider = yield* mockProvider(script.handler)
        const api = yield* client()
        const createdMcp = yield* api.CreateMcpConnection({
          settings: { name: "DndPreset", about: "", transport: "streamable-http", url: mcp.streamableUrl, timeoutS: 30 }
        })
        assert.isTrue(createdMcp.check.ok, createdMcp.check.detail)
        const mcpId = createdMcp.connection.id

        // Preset enables Tools, STORY_HELPER, spoiler_safe, final_text, AND binds DndPreset MCP + helper!
        // Zero per-chat agent state events are set!
        const { chat, version: r1 } = yield* generateReply(api, {
          connection: { kind: "openai-chat", baseUrl: `${provider.url}/v1` },
          model: {},
          content: `${TRIGGER} who rules Barovia?`,
          presetFields: {
            agent_defaults: {
              enabled: true,
              tools: ["search_chat", STORY_HELPER],
              spoiler_safe: true,
              output_contract: "final_text",
              request_cap: 16,
              working_budget: 10_000,
              mcp_servers: [{ id: mcpId, enabled: true, helper: true }]
            }
          }
        })

        // Generating with ZERO per-chat agent state events ran agentic tools + preset MCP + helper MCP!
        assert.lengthOf(
          mcp.methods().filter((m) => m === "tools/call"),
          1
        )

        // GetCast surfaces presetAgentDefaults cleanly without needing any chat state events.
        const cast = yield* api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: r1.slotId })
        assert.strictEqual(cast.agentEnabled, undefined)
        assert.strictEqual(cast.presetAgentDefaults?.enabled, true)
        assert.strictEqual(cast.presetAgentDefaults?.spoiler_safe, true)
        assert.deepStrictEqual(cast.presetAgentDefaults?.mcp_servers, [{ id: mcpId, enabled: true, helper: true }])

        // Explicitly overriding spoilerSafe to false on the chat wins over preset true, and null resets back!
        yield* api.ChangeCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: r1.slotId,
          change: { _tag: "SpoilerSafe", on: false }
        })
        const castOff = yield* api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: r1.slotId })
        assert.strictEqual(castOff.spoilerSafe, false)
        assert.strictEqual(resolveAgentSettings(castOff, castOff.presetAgentDefaults).spoilerSafe, false)

        yield* api.ChangeCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: r1.slotId,
          change: { _tag: "SpoilerSafe", on: null }
        })
        const castReset = yield* api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: r1.slotId })
        assert.strictEqual(castReset.spoilerSafe, undefined)
        assert.strictEqual(resolveAgentSettings(castReset, castReset.presetAgentDefaults).spoilerSafe, true)
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    }
  )

  it.effect("lookup_lore supports list mode, batch entries read, and caps oversized query output to excerpts", () =>
    Effect.gen(function* () {
      const longBody = (label: string) => `${label} lore details about Waterdeep. ` + "A".repeat(4500)
      const stubEntries = [
        { book: "Faerun", uid: 1, title: "Waterdeep North", keys: ["waterdeep", "north"], content: longBody("North") },
        { book: "Faerun", uid: 2, title: "Waterdeep Docks", keys: ["waterdeep", "docks"], content: longBody("Docks") },
        {
          book: "Faerun",
          uid: 3,
          title: "Yawning Portal",
          keys: ["tavern", "portal"],
          content: "Famous tavern above Undermountain."
        }
      ]
      const ctx = {
        userId: "u1" as UserId,
        chatId: "c1" as ChatId,
        forkId: null,
        slotId: "s1" as SlotId,
        rolloutId: "r1",
        toolCallId: "tc1",
        reader: {
          LookupLore: ({
            query,
            entry,
            entries,
            list,
            limit
          }: {
            query: string | null
            entry: string | null
            entries?: ReadonlyArray<string>
            list?: boolean
            limit: number
          }) => {
            const named = new Set(
              [...(entry ? [entry] : []), ...(entries ?? [])].map((s) => s.trim().toLowerCase()).filter(Boolean)
            )
            const matched =
              named.size > 0
                ? stubEntries.filter((e) => named.has(e.title.toLowerCase()) || named.has(String(e.uid)))
                : list && !query
                  ? stubEntries
                  : stubEntries.filter((e) =>
                      `${e.title} ${e.keys.join(" ")} ${e.content}`.toLowerCase().includes((query ?? "").toLowerCase())
                    )
            return Effect.succeed({ books: 1, total: matched.length, entries: matched.slice(0, limit) })
          }
        }
      } as unknown as ToolContext

      const listed = yield* lookupLore.execute(ctx, { list: true })
      assert.isUndefined(listed.isError)
      assert.include(listed.text, "“Waterdeep North”")
      assert.include(listed.text, "“Yawning Portal”")
      assert.notInclude(listed.text, "AAAA")

      const bigSearch = yield* lookupLore.execute(ctx, { query: "waterdeep" })
      assert.isBelow(bigSearch.text.length, LORE_QUERY_CAP_CHARS)
      assert.include(bigSearch.text, "Showing excerpts for 2 matches")
      assert.include(bigSearch.text, "entries:")
      assert.notInclude(bigSearch.text, "A".repeat(400))

      const smallSearch = yield* lookupLore.execute(ctx, { query: "tavern" })
      assert.include(smallSearch.text, "Famous tavern above Undermountain.")

      const batch = yield* lookupLore.execute(ctx, { entries: ["Waterdeep North", "Yawning Portal"] })
      assert.include(batch.text, "North lore details about Waterdeep.")
      assert.include(batch.text, "Famous tavern above Undermountain.")
    })
  )

  it.effect("list_notes hides disabled non-editable notes and never leaks disabled note content", () =>
    Effect.gen(function* () {
      const ctx = {
        notes: Effect.succeed([
          {
            entity: "n1" as never,
            title: "Disabled Card Note",
            owner: "Game Master",
            card: "c1" as never,
            active: false,
            editable: false,
            linked: false,
            hidden: false,
            hud: false,
            summary: undefined,
            content: "UNRELATED_AU_SECRET_CONTENT"
          },
          {
            entity: "n2" as never,
            title: "Off Editable Note",
            owner: "the chat",
            card: null,
            active: false,
            editable: true,
            linked: false,
            hidden: false,
            hud: false,
            summary: undefined,
            content: "OFF_EDITABLE_SECRET_CONTENT"
          },
          {
            entity: "n3" as never,
            title: "Active Party Sheet",
            owner: "Tobin",
            card: "c2" as never,
            active: true,
            editable: true,
            linked: false,
            hidden: false,
            hud: true,
            summary: "HP 24/32",
            content: "ACTIVE_SHEET_BODY"
          }
        ])
      }

      // 1. Listing omits disabled non-editable notes completely and never previews disabled editable note bodies.
      const listed = yield* listNotes.execute(ctx as never, {})
      assert.notInclude(listed.text, "Disabled Card Note")
      assert.notInclude(listed.text, "UNRELATED_AU_SECRET_CONTENT")
      assert.include(listed.text, "“Off Editable Note” (the chat's; off; you may change it)")
      assert.notInclude(listed.text, "OFF_EDITABLE_SECRET_CONTENT")
      assert.include(listed.text, "“Active Party Sheet”")

      // 2. Reading a disabled non-editable note by title fails as not found.
      const readDisabledLocked = yield* listNotes.execute(ctx as never, { note: "Disabled Card Note" })
      assert.isTrue(readDisabledLocked.isError)
      assert.notInclude(readDisabledLocked.text, "UNRELATED_AU_SECRET_CONTENT")

      // 3. Reading a disabled editable note by title refuses while disabled.
      const readDisabledEditable = yield* listNotes.execute(ctx as never, { note: "Off Editable Note" })
      assert.isTrue(readDisabledEditable.isError)
      assert.notInclude(readDisabledEditable.text, "OFF_EDITABLE_SECRET_CONTENT")

      // 4. Reading an active note (e.g. an away character's sheet) still returns its full content.
      const readActive = yield* listNotes.execute(ctx as never, { note: "Active Party Sheet" })
      assert.isUndefined(readActive.isError)
      assert.include(readActive.text, "ACTIVE_SHEET_BODY")
    })
  )
})

describe("Split-model Agentic RP (Prep → Write → Post + PromptPhase)", () => {
  const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
    id: "chatcmpl-split",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finish }]
  })

  const toolCall = (id: string, name: string, args: Record<string, unknown>) => [
    chunk(
      {
        role: "assistant",
        tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }]
      },
      null
    ),
    chunk({}, "tool_calls")
  ]

  const textReply = (text: string) => [chunk({ role: "assistant", content: text }, null), chunk({}, "stop")]

  it.effect(
    "resolveAgentSettings honors branch > preset > account > default for splitMode, prepModel, and postSyncModel and strips local models on ST export",
    () =>
      Effect.sync(() => {
        const account = {
          prepModel: { connection: "c_acc", model: "m_acc" },
          prepPostSync: true
        } as const
        const preset = cleanPresetAgentDefaults({
          enabled: true,
          split_mode: "research_agent",
          prep_model: "c_pre m_pre",
          post_sync: false,
          post_sync_model: "c_post m_post"
        })
        assert.isDefined(preset)
        assert.strictEqual(preset!.split_mode, "research_agent")
        assert.strictEqual(preset!.prep_model, "c_pre m_pre")
        assert.strictEqual(preset!.post_sync, false)
        assert.strictEqual(preset!.post_sync_model, "c_post m_post")

        // Backwards compatibility: account with prepModel != "same" and no explicit splitMode infers "agent_writer".
        const fromAccount = resolveAgentSettings({}, null, account)
        assert.strictEqual(fromAccount.splitMode, "agent_writer")
        assert.strictEqual(fromAccount.splitModeSource, "account")
        assert.strictEqual(fromAccount.prepModel, "c_acc m_acc")
        assert.strictEqual(fromAccount.prepModelSource, "account")
        assert.strictEqual(fromAccount.postSyncModel, "prep")
        assert.strictEqual(fromAccount.postSync, true)
        assert.strictEqual(fromAccount.postSyncSource, "account")

        // Preset default overrides account default (post_sync: false turns postSync off despite post_sync_model? No, post_sync_model overrides post_sync when explicitly set, while post_sync alone resolves portable default).
        const presetPortable = cleanPresetAgentDefaults({
          enabled: true,
          split_mode: "research_writer",
          prep_model: "c_pre m_pre",
          post_sync: false
        })
        const fromPreset = resolveAgentSettings({}, presetPortable, account)
        assert.strictEqual(fromPreset.splitMode, "research_writer")
        assert.strictEqual(fromPreset.splitModeSource, "preset")
        assert.strictEqual(fromPreset.prepModel, "c_pre m_pre")
        assert.strictEqual(fromPreset.prepModelSource, "preset")
        assert.strictEqual(fromPreset.postSyncModel, "off")
        assert.strictEqual(fromPreset.postSync, false)
        assert.strictEqual(fromPreset.postSyncSource, "preset")

        // Portable preset post_sync: true in single-model mode defaults postSyncModel to "write".
        const singleWithPost = resolveAgentSettings({}, { split_mode: "single", post_sync: true }, {})
        assert.strictEqual(singleWithPost.splitMode, "single")
        assert.strictEqual(singleWithPost.postSyncModel, "write")
        assert.strictEqual(singleWithPost.postSync, true)

        // Explicit chat branch lock overrides preset & account (including locking back to "single" + "same" + "write").
        const fromChat = resolveAgentSettings(
          { splitMode: "single", prepModel: "same", postSyncModel: "write" },
          preset,
          account
        )
        assert.strictEqual(fromChat.splitMode, "single")
        assert.strictEqual(fromChat.splitModeSource, "chat")
        assert.strictEqual(fromChat.prepModel, "same")
        assert.strictEqual(fromChat.prepModelSource, "chat")
        assert.strictEqual(fromChat.postSyncModel, "write")
        assert.strictEqual(fromChat.postSync, true)
        assert.strictEqual(fromChat.postSyncSource, "chat")

        // parsePrepModelPick & parsePostSyncModelPick parse all forms safely.
        assert.deepStrictEqual(parsePrepModelPick("same"), { kind: "same" })
        assert.deepStrictEqual(parsePrepModelPick("summary"), { kind: "summary" })
        assert.deepStrictEqual(parsePrepModelPick("c1 m1"), { kind: "model", connection: "c1", model: "m1" })
        assert.deepStrictEqual(parsePrepModelPick("malformed"), { kind: "same" })

        assert.deepStrictEqual(parsePostSyncModelPick("off"), { kind: "off" })
        assert.deepStrictEqual(parsePostSyncModelPick("prep"), { kind: "prep" })
        assert.deepStrictEqual(parsePostSyncModelPick("write"), { kind: "write" })
        assert.deepStrictEqual(parsePostSyncModelPick("summary"), { kind: "summary" })
        assert.deepStrictEqual(parsePostSyncModelPick("c1 m1"), { kind: "model", connection: "c1", model: "m1" })
        assert.deepStrictEqual(parsePostSyncModelPick("malformed"), { kind: "off" })

        // ST preset export must never leak instance-local prep_model or post_sync_model.
        const exported = exportStPreset({ ...builtinPreset, agent_defaults: preset }) as Record<string, unknown>
        assert.notProperty(exported, "agent_defaults")
        assert.notInclude(JSON.stringify(exported), "c_pre")
        assert.notInclude(JSON.stringify(exported), "c_post")

        // buildTurnPrep formats dice, state mutations, include_call_ids (unwrapping <tool_data>), and brief.
        const turnPrep = buildTurnPrep(
          [
            {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "tc_dice",
                  name: "roll_dice",
                  arguments: { expression: "1d20+3", hidden: true }
                },
                { type: "toolCall", id: "tc_note", name: "write_note", arguments: { title: "Party" } },
                { type: "toolCall", id: "tc_lore", name: "lookup_lore", arguments: { query: "Strahd" } }
              ],
              api: "openai-completions",
              provider: "openai",
              model: "prep-model",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
              },
              stopReason: "toolUse",
              timestamp: 1
            },
            {
              role: "toolResult",
              toolCallId: "tc_dice",
              toolName: "roll_dice",
              content: [{ type: "text", text: "1d20+3 = 18" }],
              details: null,
              isError: false,
              timestamp: 2
            },
            {
              role: "toolResult",
              toolCallId: "tc_note",
              toolName: "write_note",
              content: [{ type: "text", text: "Created note Party." }],
              details: null,
              isError: false,
              timestamp: 3
            },
            {
              role: "toolResult",
              toolCallId: "tc_lore",
              toolName: "lookup_lore",
              content: [{ type: "text", text: "Lord of Barovia." }],
              details: null,
              isError: false,
              timestamp: 4
            }
          ],
          [
            { name: "roll_dice", label: "Rolled", description: "", parameters: {}, effect: "read" },
            {
              name: "write_note",
              label: "Wrote note",
              description: "",
              parameters: {},
              effect: "chat_state",
              titleField: "title"
            },
            {
              name: "lookup_lore",
              label: "Looked up lore",
              description: "",
              parameters: {},
              effect: "read",
              titleField: "query"
            }
          ],
          { brief: "Keep the tone tense.", includeCallIds: ["tc_lore"] }
        )
        assert.include(turnPrep, "<turn_prep>")
        assert.include(turnPrep, "1d20+3 = 18")
        assert.include(turnPrep, "hidden DM roll")
        assert.include(turnPrep, "write_note (Party): Created note Party.")
        assert.include(turnPrep, "Lord of Barovia.")
        assert.include(turnPrep, "Keep the tone tense.")

        // stepsOf prefers semantic string keys (e.g. `query`) over leading numeric keys (`limit`).
        const [mcpStep] = stepsOf(
          [
            {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: "tc_mcp_search",
                  name: "mcp_dd_dnd_search",
                  arguments: { limit: 8, query: "berk cutter basher blood chant Sigil slang" }
                }
              ],
              api: "openai-completions",
              provider: "openai",
              model: "prep-model",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
              },
              stopReason: "toolUse",
              timestamp: 1
            }
          ],
          [
            {
              name: "mcp_dd_dnd_search",
              label: "Search D&D Corpus (D&D)",
              description: "",
              parameters: {},
              effect: "mcp"
            }
          ],
          true
        )
        assert.isDefined(mcpStep)
        assert.strictEqual(mcpStep!.kind, "tool")
        if (mcpStep!.kind === "tool") {
          assert.strictEqual(mcpStep!.title, "“berk cutter basher blood chant Sigil slang”")
        }
      })
  )

  it.live(
    "runs Prep -> Write (0 tools + <turn_prep>) -> Post-reply sync, enforces PromptPhase matrix, and reverts on swipe / pass",
    () => {
      const config = testConfig()

      // Track every HTTP request sent to the mock provider with its model, tools, and prompt text.
      const seen: Array<{
        readonly model: string
        readonly toolNames: ReadonlyArray<string>
        readonly text: string
      }> = []

      const phasePrompt = (id: string, phase: "all" | "agentic" | "prep" | "write" | "post", markerText: string) => ({
        identifier: id,
        name: id,
        role: "system" as const,
        content: markerText,
        system_prompt: false,
        marker: false,
        injection_position: "relative" as const,
        injection_depth: 4,
        injection_order: 100,
        injection_trigger: [] as Array<string>,
        forbid_overrides: false,
        ...(phase === "all" ? {} : { phase })
      })

      let reqIndex = 0
      return Effect.gen(function* () {
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((req, res) => {
              const body = req.body as {
                readonly model?: string
                readonly tools?: ReadonlyArray<{ readonly function?: { readonly name?: string } }>
              }
              const model = body.model ?? ""
              const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? "")
              seen.push({ model, toolNames, text: JSON.stringify(req.body) })

              const step = reqIndex++
              // Turn 1 (Single-model check FIRST — prepModel="same"): verify "prep" NEVER fires in single-model!
              if (step === 0) {
                sse(res, [...toolCall("s_send", "send_message", { message: "Single-model reply." }), "[DONE]"])
                return
              }
              // Turn 2 (Split-model 3-phase):
              // step 1: Phase 1 Prep req 1 (roll_dice + pin_context + list_notes; durable note mutations belong in Post-sync!)
              if (step === 1) {
                sse(res, [
                  chunk(
                    {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          id: "p_dice",
                          type: "function",
                          function: {
                            name: "roll_dice",
                            arguments: JSON.stringify({ expression: "1d20+4", reason: "Stealth" })
                          }
                        },
                        {
                          index: 1,
                          id: "p_pin",
                          type: "function",
                          function: {
                            name: "pin_context",
                            arguments: JSON.stringify({
                              id: "guard-watch",
                              title: "Guard Watch",
                              content: "Torchlit hall guarded by two sentries."
                            })
                          }
                        },
                        {
                          index: 2,
                          id: "p_list",
                          type: "function",
                          function: { name: "list_notes", arguments: JSON.stringify({}) }
                        }
                      ]
                    },
                    null
                  ),
                  chunk({}, "tool_calls"),
                  "[DONE]"
                ])
                return
              }
              // step 2: Phase 1 Prep req 2 (finish_prep with brief + include_call_ids)
              if (step === 2) {
                sse(res, [
                  ...toolCall("p_finish", "finish_prep", {
                    brief: "Stealth check succeeded; torchlit hall ahead.",
                    include_call_ids: ["p_list"]
                  }),
                  "[DONE]"
                ])
                return
              }
              // step 3: Phase 2 Write (plain text reply + private reasoning on writer-model)
              if (step === 3) {
                sse(res, [
                  chunk(
                    {
                      role: "assistant",
                      reasoning_content: "SECRET_DM_PLAN: The captain is secretly a doppelganger."
                    },
                    null
                  ),
                  ...textReply("You slip past the guard into the torchlit hall."),
                  "[DONE]"
                ])
                return
              }
              // step 4: Phase 3 Post-reply sync req 1 (write_note creating Party HUD with HP 18/32)
              if (step === 4) {
                sse(res, [
                  ...toolCall("post_write", "write_note", {
                    title: "Party",
                    content: "## Status\nHP 18/32",
                    hud: true,
                    summary: "HP 18/32"
                  }),
                  "[DONE]"
                ])
                return
              }
              // step 5: Phase 3 Post-reply sync req 2 (finish_post)
              if (step === 5) {
                sse(res, [...toolCall("post_done", "finish_post", {}), "[DONE]"])
                return
              }
              // step 6 & 7: SplitSwipe("post_sync") -> ONLY Post-sync runs (write_note HP 14/32 + finish_post)
              if (step === 6) {
                sse(res, [
                  ...toolCall("post2_write", "write_note", {
                    title: "Party",
                    content: "## Status\nHP 14/32",
                    hud: true,
                    summary: "HP 14/32"
                  }),
                  "[DONE]"
                ])
                return
              }
              if (step === 7) {
                sse(res, [...toolCall("post2_done", "finish_post", {}), "[DONE]"])
                return
              }
              // step 8, 9, 10: SplitSwipe("rewrite_keep_prep") -> Write fresh + Post-sync fresh (Prep skipped!)
              if (step === 8) {
                sse(res, [...textReply("Alternate slip past the guard."), "[DONE]"])
                return
              }
              if (step === 9) {
                sse(res, [
                  ...toolCall("post3_write", "write_note", {
                    title: "Party",
                    content: "## Status\nHP 20/32",
                    hud: true,
                    summary: "HP 20/32"
                  }),
                  "[DONE]"
                ])
                return
              }
              if (step === 10) {
                sse(res, [...toolCall("post3_done", "finish_post", {}), "[DONE]"])
                return
              }
              // step 11: Turn 2 full swipe -> finish_prep({ pass: true }) skips Writer & Post!
              if (step === 11) {
                sse(res, [...toolCall("p_pass", "finish_prep", { pass: true }), "[DONE]"])
                return
              }
              sse(res, [...textReply("Fallback."), "[DONE]"])
            })
          ),
          (m) => Effect.promise(() => m.close())
        )

        const api = yield* client()
        const reader = yield* Reader
        const customPrompts = [
          phasePrompt("p_all", "all", "PHASE_MARKER_ALL"),
          phasePrompt("p_agentic", "agentic", "PHASE_MARKER_AGENTIC"),
          phasePrompt("p_prep", "prep", "PHASE_MARKER_PREP"),
          phasePrompt("p_write", "write", "PHASE_MARKER_WRITE"),
          phasePrompt("p_post", "post", "PHASE_MARKER_POST")
        ]
        const presetFields = {
          prompts: [...builtinPreset.prompts, ...customPrompts],
          order: [...builtinPreset.order, ...customPrompts.map((p) => ({ identifier: p.identifier, enabled: true }))],
          utility_prompts: {
            ...builtinPreset.utility_prompts,
            prep_prompt: "CUSTOM_PREP_OVERRIDE for {{char}}",
            post_sync_prompt: "CUSTOM_POST_OVERRIDE for {{char}}"
          }
        }

        // Turn 1: Single-model agentic (no prepModel configured yet)
        const {
          version: v1,
          events,
          chat
        } = yield* generateReply(api, {
          connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
          modelKey: "writer-model",
          model: {},
          presetFields,
          mira: { description: "An impartial tabletop DM." },
          state: [
            { key: "agent.enabled", value: { on: true } },
            {
              key: "agent.tools",
              value: { tools: ["roll_dice", "list_notes", "write_note", "edit_note", "pin_context", "unpin_context"] }
            }
          ]
        })
        assert.strictEqual(v1.content, "Single-model reply.")
        assert.strictEqual(seen.length, 1)
        // Critical matrix check: single-model agentic gets ALL + AGENTIC + WRITE, and NEVER PREP or POST!
        assert.strictEqual(seen[0]!.model, "writer-model")
        assert.include(seen[0]!.text, "PHASE_MARKER_ALL")
        assert.include(seen[0]!.text, "PHASE_MARKER_AGENTIC")
        assert.include(seen[0]!.text, "PHASE_MARKER_WRITE")
        assert.notInclude(seen[0]!.text, "PHASE_MARKER_PREP")
        assert.notInclude(seen[0]!.text, "PHASE_MARKER_POST")

        // Add a second model ("prep-model") on the same connection and configure it as account Prep model + postSync!
        const conns = yield* api.ListConnections()
        const connId = conns[0]!.id
        const prepModel = yield* api.AddUserModel({
          connectionId: connId,
          key: "prep-model",
          overrides: {}
        })
        yield* api.ChangeGenerationDefaults({
          change: { prepModel: { connection: connId, model: prepModel.id }, prepPostSync: true }
        })

        // Turn 2: Split-model 3-phase turn (Prep -> Write -> Post)
        const u2 = yield* posted(
          api.SendMessage({
            chatId: chat.id,
            parentSlotId: v1.slotId as SlotId,
            branch: false,
            content: "I sneak past the guard."
          })
        )
        const r2 = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: u2.entry.slotId, branch: false }))
        yield* eventually(() => finished(events, r2.entry.version.id) !== undefined)
        const v2 = finished(events, r2.entry.version.id)!
        assert.strictEqual(v2.status, "complete")
        assert.strictEqual(v2.content, "You slip past the guard into the torchlit hall.")

        // Requests 1 & 2 = Phase 1 Prep on prep-model (agent_writer keeps ALL enabled tools in Prep, even when Post-sync is also enabled!)
        assert.strictEqual(seen.length, 6)
        assert.strictEqual(seen[1]!.model, "prep-model")
        assert.include(seen[1]!.toolNames, "roll_dice")
        assert.include(seen[1]!.toolNames, "pin_context")
        assert.include(seen[1]!.toolNames, "unpin_context")
        assert.include(seen[1]!.toolNames, "write_note")
        assert.include(seen[1]!.toolNames, "edit_note")
        assert.include(seen[1]!.toolNames, "finish_prep")
        assert.notInclude(seen[1]!.toolNames, "send_message")
        assert.include(seen[1]!.text, "PHASE_MARKER_ALL")
        assert.include(seen[1]!.text, "PHASE_MARKER_AGENTIC")
        assert.include(seen[1]!.text, "PHASE_MARKER_PREP")
        assert.include(seen[1]!.text, "CUSTOM_PREP_OVERRIDE for Mira")
        assert.include(seen[1]!.text, "finish_prep")
        assert.notInclude(seen[1]!.text, "PHASE_MARKER_WRITE")
        assert.notInclude(seen[1]!.text, "PHASE_MARKER_POST")

        // Request 3 = Phase 2 Write on writer-model (0 tools + <turn_prep> + <working_context> + WRITE prompt)
        assert.strictEqual(seen[3]!.model, "writer-model")
        assert.strictEqual(seen[3]!.toolNames.length, 0)
        assert.include(seen[3]!.text, "PHASE_MARKER_ALL")
        assert.include(seen[3]!.text, "PHASE_MARKER_WRITE")
        assert.notInclude(seen[3]!.text, "PHASE_MARKER_AGENTIC")
        assert.notInclude(seen[3]!.text, "PHASE_MARKER_PREP")
        assert.notInclude(seen[3]!.text, "PHASE_MARKER_POST")
        assert.include(seen[3]!.text, "<turn_prep>")
        assert.include(seen[3]!.text, "Stealth: 1d20+4 = ")
        assert.include(seen[3]!.text, "Stealth check succeeded; torchlit hall ahead.")
        assert.include(seen[3]!.text, "Torchlit hall guarded by two sentries.")

        // Requests 4 & 5 = Phase 3 Post-reply sync on prep-model (state-mutation tools + <turn_prep> + <writer_reasoning> + written reply + POST prompt)
        assert.strictEqual(seen[4]!.model, "prep-model")
        assert.include(seen[4]!.toolNames, "write_note")
        assert.include(seen[4]!.toolNames, "edit_note")
        assert.include(seen[4]!.toolNames, "finish_post")
        assert.notInclude(seen[4]!.toolNames, "roll_dice")
        assert.notInclude(seen[4]!.toolNames, "list_notes")
        assert.include(seen[4]!.text, "PHASE_MARKER_ALL")
        assert.include(seen[4]!.text, "PHASE_MARKER_POST")
        assert.include(seen[4]!.text, "CUSTOM_POST_OVERRIDE for Mira")
        assert.include(seen[4]!.text, "finish_post")
        assert.notInclude(seen[4]!.text, "PHASE_MARKER_AGENTIC")
        assert.notInclude(seen[4]!.text, "PHASE_MARKER_PREP")
        assert.notInclude(seen[4]!.text, "PHASE_MARKER_WRITE")
        assert.include(seen[4]!.text, "You slip past the guard into the torchlit hall.")
        assert.include(seen[4]!.text, "<turn_prep>")
        assert.include(seen[4]!.text, "Stealth: 1d20+4 = ")
        assert.include(seen[4]!.text, "<writer_reasoning>")
        assert.include(seen[4]!.text, "SECRET_DM_PLAN: The captain is secretly a doppelganger.")

        // Confirm Cast has HUD note updated by Phase 3 (HP 18/32)!
        const castAfter2 = yield* api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: r2.entry.slotId })
        assert.strictEqual(castAfter2.hudNotes?.length, 1)
        assert.strictEqual(castAfter2.hudNotes![0]!.summary, "HP 18/32")
        assert.include(castAfter2.hudNotes![0]!.content, "HP 18/32")

        // Confirm Request Inspector separates Write, Prep, and Post-sync into distinct exact phases:
        // 1) Default (Write): pure Writer request — exact Writer messages (<turn_prep>, PHASE_MARKER_WRITE),
        //    ONLY Write's attempt in Usage, ZERO tools, ZERO agentic steps!
        const writeInspect = yield* api.GetRunContext({ versionId: v2.id })
        assert.strictEqual(writeInspect.phase, "write")
        assert.deepStrictEqual(
          writeInspect.phases?.map((p) => ({
            phase: p.phase,
            model: p.model,
            requests: p.requests,
            capture: p.capture
          })),
          [
            { phase: "prep", model: "prep-model", requests: 2, capture: "captured" },
            { phase: "write", model: "writer-model", requests: 1, capture: "captured" },
            { phase: "post", model: "prep-model", requests: 2, capture: "captured" }
          ]
        )
        assert.strictEqual(writeInspect.model?.model, "writer-model")
        assert.deepStrictEqual(
          writeInspect.requests.map((r) => r.modelKey),
          ["writer-model"]
        )
        assert.isUndefined(writeInspect.toolDeclarations, "Write phase must have zero tool declarations")
        assert.isTrue(
          writeInspect.messages.some((m) => m.content.includes("<turn_prep>")),
          "Write Messages must include <turn_prep>"
        )
        assert.isTrue(
          writeInspect.messages.some((m) => m.content.includes("PHASE_MARKER_WRITE")),
          "Write Messages must include PHASE_MARKER_WRITE"
        )
        assert.isFalse(
          writeInspect.messages.some((m) => m.content.includes("PHASE_MARKER_PREP")),
          "Write Messages must not include PHASE_MARKER_PREP"
        )
        const writeTranscript = yield* api.GetRunTranscript({ versionId: v2.id })
        assert.strictEqual(writeTranscript.entries.length, 0, "Write phase must have zero agentic steps")
        assert.strictEqual(writeTranscript.tools.length, 0, "Write phase must have zero tools")

        // 2) Prep phase: exact Prep request (PHASE_MARKER_PREP, Prep tools, Prep's 2 requests & steps only)
        const prepInspect = yield* api.GetRunContext({ versionId: v2.id, phase: "prep" })
        assert.strictEqual(prepInspect.phase, "prep")
        assert.strictEqual(prepInspect.model?.model, "prep-model")
        assert.deepStrictEqual(
          prepInspect.requests.map((r) => r.modelKey),
          ["prep-model", "prep-model"]
        )
        assert.isDefined(prepInspect.toolDeclarations, "Prep phase must keep its tool declarations")
        assert.isTrue(prepInspect.messages.some((m) => m.content.includes("PHASE_MARKER_PREP")))
        assert.isFalse(prepInspect.messages.some((m) => m.content.includes("PHASE_MARKER_WRITE")))
        const prepTranscript = yield* api.GetRunTranscript({ versionId: v2.id, phase: "prep" })
        assert.isTrue(
          prepTranscript.entries.some(
            (e) => e.role === "assistant" && e.parts.some((p) => p.type === "toolCall" && p.name === "roll_dice")
          )
        )
        assert.isFalse(
          prepTranscript.entries.some(
            (e) => e.role === "assistant" && e.parts.some((p) => p.type === "toolCall" && p.name === "finish_post")
          )
        )

        // 3) Post-sync phase: exact Post request (PHASE_MARKER_POST, written reply, Post's 2 requests & steps only)
        const postInspect = yield* api.GetRunContext({ versionId: v2.id, phase: "post" })
        assert.strictEqual(postInspect.phase, "post")
        assert.strictEqual(postInspect.model?.model, "prep-model")
        assert.deepStrictEqual(
          postInspect.requests.map((r) => r.modelKey),
          ["prep-model", "prep-model"]
        )
        assert.isTrue(postInspect.messages.some((m) => m.content.includes("PHASE_MARKER_POST")))
        assert.isTrue(
          postInspect.messages.some((m) => m.content.includes("You slip past the guard into the torchlit hall."))
        )
        const postTranscript = yield* api.GetRunTranscript({ versionId: v2.id, phase: "post" })
        assert.isTrue(
          postTranscript.entries.some(
            (e) => e.role === "assistant" && e.parts.some((p) => p.type === "toolCall" && p.name === "finish_post")
          )
        )
        assert.isFalse(
          postTranscript.entries.some(
            (e) => e.role === "assistant" && e.parts.some((p) => p.type === "toolCall" && p.name === "roll_dice")
          )
        )

        const chatSteps2 = yield* api.GetRolloutSteps({ versionId: v2.id })
        assert.isFalse(
          chatSteps2.some((s) => s.kind === "text" && s.text.includes("You slip past the guard")),
          "Chat Steps panel must not treat the Write turn as a step"
        )

        // Editing an agentic reply preserves BOTH its causal state (HUD note + working pin) AND its
        // rollout steps trace, without copying llm_requests rows (zero cost double-counting)!
        const me = yield* api.Whoami()
        const { entry: slotBeforeEdit } = yield* reader.GetSlot({ userId: me.id, slotId: r2.entry.slotId })
        const edited = yield* api.EditVersion({
          slotId: slotBeforeEdit.slotId,
          sourceVersionId: v2.id,
          content: "You slip silently past the guard into the torchlit hall.",
          expectedRowVersion: slotBeforeEdit.rowVersion
        })
        assert.strictEqual(edited.version.steps?.count, v2.steps?.count)
        assert.strictEqual(edited.version.steps?.ms, v2.steps?.ms)
        const editedSteps = yield* api.GetRolloutSteps({ versionId: edited.version.id })
        assert.strictEqual(editedSteps.length, chatSteps2.length)
        const castAfterEdit = yield* api.GetCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: r2.entry.slotId
        })
        assert.strictEqual(castAfterEdit.hudNotes?.length, 1)
        assert.strictEqual(castAfterEdit.hudNotes![0]!.summary, "HP 18/32")
        assert.strictEqual(castAfterEdit.workingPins?.length, 1)
        assert.strictEqual(castAfterEdit.workingPins![0]!.id, "guard-watch")
        // VersionMetrics must NOT double-count or fabricate requests on the human edit.
        const metricsAfterEdit = yield* api.GetVersionMetrics({ versionIds: [v2.id, edited.version.id] })
        assert.strictEqual(metricsAfterEdit.length, 1)
        assert.strictEqual(metricsAfterEdit[0]!.versionId, v2.id)
        assert.deepStrictEqual(v2.splitPhases, ["prep", "write", "post"])

        // Partial split swipe 1: Delete post-sync (synchronous, 0 new requests) drops Post-sync HUD
        // while preserving reply text, Phase 1 working-context pin, and Prep/Write phases.
        const { entry: slotBeforeDelPost } = yield* reader.GetSlot({ userId: me.id, slotId: r2.entry.slotId })
        const delPost = yield* api.SplitSwipe({
          versionId: v2.id,
          expectedRowVersion: slotBeforeDelPost.rowVersion,
          action: "delete_post_sync"
        })
        assert.strictEqual(seen.length, 6)
        assert.strictEqual(delPost.version.content, "You slip past the guard into the torchlit hall.")
        assert.deepStrictEqual(delPost.version.splitPhases, ["prep", "write"])
        const castAfterDelPost = yield* api.GetCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: r2.entry.slotId
        })
        assert.isUndefined(castAfterDelPost.hudNotes)
        assert.strictEqual(castAfterDelPost.workingPins?.length, 1)
        assert.strictEqual(castAfterDelPost.workingPins![0]!.id, "guard-watch")

        // Partial split swipe 2: Run post-sync on the deleted-post swipe -> runs ONLY Phase 3 (2 reqs),
        // preserves reply text & working-context pin, writes new HUD (HP 14/32), never double-counts v2!
        const runPost = yield* api.SplitSwipe({
          versionId: delPost.version.id,
          expectedRowVersion: delPost.rowVersion,
          action: "post_sync"
        })
        yield* eventually(() => finished(events, runPost.version.id) !== undefined)
        const vRunPost = finished(events, runPost.version.id)!
        assert.strictEqual(seen.length, 8)
        assert.strictEqual(seen[6]!.model, "prep-model")
        assert.include(seen[6]!.text, "You slip past the guard into the torchlit hall.")
        assert.include(seen[6]!.text, "<turn_prep>")
        assert.include(seen[6]!.text, "SECRET_DM_PLAN: The captain is secretly a doppelganger.")
        assert.strictEqual(vRunPost.content, "You slip past the guard into the torchlit hall.")
        assert.deepStrictEqual(vRunPost.splitPhases, ["prep", "write", "post"])
        const castAfterRunPost = yield* api.GetCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: r2.entry.slotId
        })
        assert.strictEqual(castAfterRunPost.hudNotes?.length, 1)
        assert.strictEqual(castAfterRunPost.hudNotes![0]!.summary, "HP 14/32")
        assert.strictEqual(castAfterRunPost.workingPins?.length, 1)
        const runPostMetrics = yield* api.GetVersionMetrics({ versionIds: [vRunPost.id] })
        assert.strictEqual(runPostMetrics[0]!.requests, 2)

        // Partial split swipe 3: Rewrite (keep prep) -> skips Prep, runs Write fresh + Post-sync fresh (3 reqs)!
        const { entry: slotBeforeRewrite } = yield* reader.GetSlot({ userId: me.id, slotId: r2.entry.slotId })
        const rewrite = yield* api.SplitSwipe({
          versionId: v2.id,
          expectedRowVersion: slotBeforeRewrite.rowVersion,
          action: "rewrite_keep_prep"
        })
        yield* eventually(() => finished(events, rewrite.version.id) !== undefined)
        const vRewrite = finished(events, rewrite.version.id)!
        assert.strictEqual(seen.length, 11)
        assert.strictEqual(seen[8]!.model, "writer-model")
        assert.strictEqual(seen[8]!.toolNames.length, 0)
        assert.include(seen[8]!.text, "<turn_prep>")
        assert.include(seen[8]!.text, "Stealth: 1d20+4 = ")
        assert.include(seen[8]!.text, "Torchlit hall guarded by two sentries.")
        assert.strictEqual(seen[9]!.model, "prep-model")
        assert.include(seen[9]!.text, "Alternate slip past the guard.")
        assert.strictEqual(vRewrite.content, "Alternate slip past the guard.")
        assert.deepStrictEqual(vRewrite.splitPhases, ["prep", "write", "post"])
        const castAfterRewrite = yield* api.GetCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: r2.entry.slotId
        })
        assert.strictEqual(castAfterRewrite.hudNotes?.length, 1)
        assert.strictEqual(castAfterRewrite.hudNotes![0]!.summary, "HP 20/32")
        assert.strictEqual(castAfterRewrite.workingPins?.length, 1)
        const rewriteMetrics = yield* api.GetVersionMetrics({ versionIds: [vRewrite.id] })
        assert.strictEqual(rewriteMetrics[0]!.requests, 3)

        // Turn 2 full swipe: Prep calls finish_prep({ pass: true }) -> Writer is NOT called, version is silent,
        // and both Phase 1 + Phase 3 note mutations are cleanly reverted!
        const { entry: slot2 } = yield* reader.GetSlot({ userId: me.id, slotId: r2.entry.slotId })
        const swipe2 = yield* api.Regenerate({ slotId: slot2.slotId, expectedRowVersion: slot2.rowVersion })
        yield* eventually(() => finished(events, swipe2.version.id) !== undefined)
        const v2Swipe = finished(events, swipe2.version.id)!
        assert.strictEqual(v2Swipe.mark, "silent")
        // Only 1 request made for the pass (step 11); Writer was skipped!
        assert.strictEqual(seen.length, 12)
        assert.strictEqual(seen[11]!.model, "prep-model")
        const castAfterSwipe = yield* api.GetCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: r2.entry.slotId
        })
        assert.isUndefined(castAfterSwipe.hudNotes)

        // Chat running cost total counts every finished llm_request exactly once (zero double-counting),
        // and includes rolling 24h / 6h / 2h / 1h window totals.
        const chatCost = yield* api.GetChatCost({ chatId: chat.id })
        assert.strictEqual(chatCost.chatId, chat.id)
        assert.strictEqual(chatCost.totalRequests, seen.length)
        assert.strictEqual(chatCost.byPurpose[0]!.purpose, "generation")
        assert.strictEqual(chatCost.byPurpose[0]!.requests, seen.length)
        assert.deepStrictEqual(
          chatCost.windows.map((w) => ({ window: w.window, requests: w.requests })),
          [
            { window: "24h", requests: seen.length },
            { window: "12h", requests: seen.length },
            { window: "6h", requests: seen.length },
            { window: "2h", requests: seen.length },
            { window: "1h", requests: seen.length }
          ]
        )
        const updatedPrefs = yield* api.SetDisplayPrefs({ prefs: { chatCostWindow: "12h" } })
        assert.strictEqual(updatedPrefs.chatCostWindow, "12h")
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    }
  )

  it.live(
    "supports research_writer, research_agent (DM tools on Write), and single + independent postSyncModel workflows",
    () => {
      const config = testConfig()
      const seen: Array<{
        readonly model: string
        readonly toolNames: ReadonlyArray<string>
        readonly text: string
      }> = []
      let reqIndex = 0
      return Effect.gen(function* () {
        const mock = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startMockProvider((req, res) => {
              const body = req.body as {
                readonly model?: string
                readonly tools?: ReadonlyArray<{ readonly function?: { readonly name?: string } }>
              }
              seen.push({
                model: body.model ?? "",
                toolNames: (body.tools ?? []).map((t) => t.function?.name ?? ""),
                text: JSON.stringify(req.body)
              })
              const step = reqIndex++
              // Turn 1 (`research_writer`): Prep short-circuits with empty finish_prep -> Write plain prose (0 tools)
              if (step === 0) {
                sse(res, [...toolCall("rw_done", "finish_prep", {}), "[DONE]"])
                return
              }
              if (step === 1) {
                sse(res, [...textReply("Quiet tavern evening."), "[DONE]"])
                return
              }
              // Turn 2 (`research_agent`): Prep pins research -> Write rolls dice & sends message!
              if (step === 2) {
                sse(res, [
                  ...toolCall("ra_pin", "pin_context", {
                    id: "lock-dc",
                    title: "Chest Lock",
                    content: "DC 14 thieves' tools check."
                  }),
                  "[DONE]"
                ])
                return
              }
              if (step === 3) {
                sse(res, [...toolCall("ra_finish", "finish_prep", { brief: "Lock DC 14." }), "[DONE]"])
                return
              }
              if (step === 4) {
                sse(res, [...toolCall("ra_dice", "roll_dice", { expression: "1d20+5", reason: "Pick Lock" }), "[DONE]"])
                return
              }
              if (step === 5) {
                sse(res, [
                  ...toolCall("ra_send", "send_message", { message: "The tumbler clicks open cleanly." }),
                  "[DONE]"
                ])
                return
              }
              // Turn 3 (`single` + independent `postSyncModel: "write"`): Write sends reply -> Post-sync writes HUD note!
              if (step === 6) {
                sse(res, [...toolCall("sp_send", "send_message", { message: "You pocket the silver key." }), "[DONE]"])
                return
              }
              if (step === 7) {
                sse(res, [
                  ...toolCall("sp_note", "write_note", {
                    title: "Inventory",
                    content: "Silver key",
                    hud: true,
                    summary: "Silver key"
                  }),
                  "[DONE]"
                ])
                return
              }
              if (step === 8) {
                sse(res, [...toolCall("sp_post_done", "finish_post", {}), "[DONE]"])
                return
              }
              sse(res, [...textReply("Fallback."), "[DONE]"])
            })
          ),
          (m) => Effect.promise(() => m.close())
        )

        const api = yield* client()
        const reader = yield* Reader
        const {
          version: v1,
          events,
          chat
        } = yield* generateReply(api, {
          connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
          modelKey: "writer-model",
          model: {},
          mira: { description: "An impartial tabletop DM." },
          state: [
            { key: "agent.enabled", value: { on: true } },
            {
              key: "agent.tools",
              value: {
                tools: ["roll_dice", "list_notes", "write_note", "edit_note", "pin_context", "unpin_context"]
              }
            },
            { key: "agent.split_mode", value: { mode: "research_writer" } },
            { key: "agent.prep_model", value: { pick: "same" } },
            { key: "agent.post_sync_model", value: { pick: "off" } }
          ]
        })

        // Turn 1 (`research_writer` on same model): Prep gets research/pin tools ONLY (NO roll_dice / write_note / edit_note); Write gets 0 tools!
        assert.strictEqual(v1.content, "Quiet tavern evening.")
        assert.strictEqual(seen.length, 2)
        assert.strictEqual(seen[0]!.model, "writer-model")
        assert.include(seen[0]!.toolNames, "pin_context")
        assert.include(seen[0]!.toolNames, "list_notes")
        assert.include(seen[0]!.toolNames, "finish_prep")
        assert.notInclude(seen[0]!.toolNames, "roll_dice")
        assert.notInclude(seen[0]!.toolNames, "write_note")
        assert.notInclude(seen[0]!.toolNames, "edit_note")
        assert.strictEqual(seen[1]!.model, "writer-model")
        assert.strictEqual(seen[1]!.toolNames.length, 0)

        // Add prep-model and switch to `research_agent`!
        const conns = yield* api.ListConnections()
        const connId = conns[0]!.id
        const prepModel = yield* api.AddUserModel({ connectionId: connId, key: "prep-model", overrides: {} })
        const me = yield* api.Whoami()
        yield* api.ChangeCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: v1.slotId as SlotId,
          change: { _tag: "SplitMode", mode: "research_agent" }
        })
        yield* api.ChangeCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: v1.slotId as SlotId,
          change: { _tag: "PrepModel", pick: `${connId} ${prepModel.id}` }
        })

        // Turn 2 (`research_agent`): Prep gets research/pin tools ONLY; Write gets DM tools (roll_dice/notes) + <turn_prep> and NO pin_context!
        const u2 = yield* posted(
          api.SendMessage({
            chatId: chat.id,
            parentSlotId: v1.slotId as SlotId,
            branch: false,
            content: "I pick the chest lock."
          })
        )
        const r2 = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: u2.entry.slotId, branch: false }))
        yield* eventually(() => finished(events, r2.entry.version.id) !== undefined)
        const v2 = finished(events, r2.entry.version.id)!
        assert.strictEqual(v2.content, "The tumbler clicks open cleanly.")
        assert.strictEqual(seen.length, 6)
        // Prep (steps 2 & 3):
        assert.strictEqual(seen[2]!.model, "prep-model")
        assert.include(seen[2]!.toolNames, "pin_context")
        assert.notInclude(seen[2]!.toolNames, "roll_dice")
        assert.notInclude(seen[2]!.toolNames, "write_note")
        // Write (steps 4 & 5): DM tools only + <turn_prep>, NO pin_context!
        assert.strictEqual(seen[4]!.model, "writer-model")
        assert.include(seen[4]!.toolNames, "roll_dice")
        assert.include(seen[4]!.toolNames, "write_note")
        assert.include(seen[4]!.toolNames, "edit_note")
        assert.include(seen[4]!.toolNames, "list_notes")
        assert.include(seen[4]!.toolNames, "send_message")
        assert.notInclude(seen[4]!.toolNames, "pin_context")
        assert.notInclude(seen[4]!.toolNames, "unpin_context")
        assert.include(seen[4]!.text, "<turn_prep>")
        assert.include(seen[4]!.text, "Lock DC 14.")
        // Inspector cleanly separates Prep and agentic Write (Write shows its real toolDeclarations & transcript!).
        const raWriteInspect = yield* api.GetRunContext({ versionId: v2.id, phase: "write" })
        assert.strictEqual(raWriteInspect.phase, "write")
        assert.isDefined(raWriteInspect.toolDeclarations)
        const raWriteTranscript = yield* api.GetRunTranscript({ versionId: v2.id, phase: "write" })
        assert.isAbove(raWriteTranscript.entries.length, 0)

        // Turn 3 (`single` + independent `postSyncModel: "write"`): NO Prep; Write has all tools; Post-sync runs right after on writer-model!
        yield* api.ChangeCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: r2.entry.slotId,
          change: { _tag: "SplitMode", mode: "single" }
        })
        yield* api.ChangeCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: r2.entry.slotId,
          change: { _tag: "PostSyncModel", pick: "write" }
        })
        const u3 = yield* posted(
          api.SendMessage({
            chatId: chat.id,
            parentSlotId: r2.entry.slotId,
            branch: false,
            content: "I take the silver key."
          })
        )
        const r3 = yield* posted(api.Generate({ chatId: chat.id, parentSlotId: u3.entry.slotId, branch: false }))
        yield* eventually(() => finished(events, r3.entry.version.id) !== undefined)
        const v3 = finished(events, r3.entry.version.id)!
        assert.strictEqual(v3.content, "You pocket the silver key.")
        assert.deepStrictEqual(v3.splitPhases, ["write", "post"])
        assert.strictEqual(seen.length, 9)
        assert.strictEqual(seen[6]!.model, "writer-model")
        assert.include(seen[6]!.toolNames, "roll_dice")
        assert.include(seen[6]!.toolNames, "pin_context")
        assert.include(seen[6]!.toolNames, "send_message")
        assert.strictEqual(seen[7]!.model, "writer-model")
        assert.include(seen[7]!.toolNames, "write_note")
        assert.include(seen[7]!.toolNames, "finish_post")
        assert.notInclude(seen[7]!.toolNames, "roll_dice")
        const castAfter3 = yield* api.GetCast({ chatId: chat.id, forkId: chat.currentForkId, slotId: r3.entry.slotId })
        assert.strictEqual(castAfter3.hudNotes?.length, 1)
        assert.strictEqual(castAfter3.hudNotes![0]!.summary, "Silver key")

        // Delete post-sync on a `single + post` turn cleanly drops the Post-sync HUD note!
        const { entry: slot3 } = yield* reader.GetSlot({ userId: me.id, slotId: r3.entry.slotId })
        const delPost3 = yield* api.SplitSwipe({
          versionId: v3.id,
          expectedRowVersion: slot3.rowVersion,
          action: "delete_post_sync"
        })
        assert.deepStrictEqual(delPost3.version.splitPhases, ["write"])
        const castAfterDel3 = yield* api.GetCast({
          chatId: chat.id,
          forkId: chat.currentForkId,
          slotId: r3.entry.slotId
        })
        assert.isUndefined(castAfterDel3.hudNotes)
      }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
    }
  )
})
