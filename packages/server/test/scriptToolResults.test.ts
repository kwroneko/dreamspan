// Structured tool results and what a script gets of them (spec/JAVASCRIPT.md §4, §6): the bounded
// JSON copy, the projection of a tool's output, chosen images, and each adapter's data beside its
// unchanged text. Synthetic fixtures only.
import { assert, describe, it } from "@effect/vitest"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { McpConnection } from "@dreamspan/shared/mcp.ts"
import { Effect } from "effect"
import { projectToolOutput, selectResultImages, type HostImage } from "../src/agent/javascript/results.ts"
import { boundedJson, isCheckedJson, scrubbedJsonText } from "../src/agent/structuredData.ts"
import { toolData, toolDataParts } from "../src/agent/toolData.ts"
import type { NextArguments, RolloutTool, ToolContext, ToolOutput } from "../src/agent/tools.ts"
import { setChatBackground } from "../src/agent/tools/backgrounds.ts"
import { rollDice } from "../src/agent/tools/dice.ts"
import { expandSummary, readMessages, searchChat, searchSummaries } from "../src/agent/tools/historyPart.ts"
import { mcpOfferTools, readResultTool } from "../src/agent/tools/mcp.ts"
import { editNote, listNotes as listChatNotes, writeNote } from "../src/agent/tools/notes.ts"
import { listNotes, switchNote } from "../src/agent/tools/notesPart.ts"
import { makeStoryFileTools } from "../src/agent/tools/storyFiles.ts"
import { inspectImageTool, visualMediaTools } from "../src/agent/tools/visualMedia.ts"
import { extractPdf, outlineCut } from "../src/files/pdfReader.ts"
import type { McpConnectionsShape } from "../src/mcp/McpConnections.ts"
import { Reader, Writer } from "../src/db/Database.ts"
import { makeScrub } from "../src/providers/Providers.ts"
import { client, serverLayer, testConfig } from "./support/config.ts"
import { generateReply } from "./support/generation.ts"
import { fixtureSql } from "./support/lcmFixtures.ts"
import { completionChunks, sse, startMockProvider } from "./support/mockProvider.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const noImages = () => undefined
const project = (output: ToolOutput, more: Partial<Parameters<typeof projectToolOutput>[0]> = {}) =>
  projectToolOutput({ callId: "child-1", output, registerImage: noImages, ...more })
const resultOf = (output: ToolOutput, more: Partial<Parameters<typeof projectToolOutput>[0]> = {}) => {
  const projected = project(output, more)
  if (!projected.ok) throw new Error(projected.error.message)
  // Everything a script gets is plain JSON.
  assert.deepStrictEqual(JSON.parse(JSON.stringify(projected.result)), projected.result)
  assert.strictEqual(projected.bytes, Buffer.byteLength(JSON.stringify(projected.result)))
  return projected.result
}
/** An output as the shared executor hands it to a calling tool: its quoting undone, `replayed` kept. */
const executed = ({ dataOnly, renderPage: _page, ...output }: ToolOutput): ToolOutput =>
  dataOnly || output.replayed ? { ...output, text: toolDataParts(output.text).text } : output

describe("bounded JSON copies", () => {
  it("copies plain data, leaves undefined properties out and reports the serialized size", () => {
    const value = { a: [1, "é\n", null, true], b: undefined, c: { d: -1.5, e: {}, f: [] } }
    const copy = boundedJson(value)
    assert.isTrue(copy.ok)
    if (!copy.ok) return
    assert.deepStrictEqual(copy.value, JSON.parse(JSON.stringify(value)))
    assert.notStrictEqual((copy.value as { a: unknown }).a, value.a)
    assert.strictEqual(copy.bytes, Buffer.byteLength(JSON.stringify(value)))
  })

  it("refuses what JSON can't hold without running accessors", () => {
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    let ran = false
    const accessor = Object.defineProperty({}, "x", {
      enumerable: true,
      get: () => {
        ran = true
        return 1
      }
    })
    for (const value of [
      cycle,
      accessor,
      Number.NaN,
      Infinity,
      1n,
      () => 1,
      Symbol("x"),
      new Date(0),
      new Map(),
      [1, ,]
    ])
      // prettier-ignore
      assert.deepStrictEqual(boundedJson(value), { ok: false, reason: "unsupported" })
    assert.isFalse(ran)
  })

  it("refuses an oversized value whole", () => {
    let deep: unknown = 1
    for (let i = 0; i < 100; i++) deep = [deep]
    const refused = { ok: false, reason: "too_large" } as const
    assert.deepStrictEqual(boundedJson(deep), refused)
    assert.deepStrictEqual(boundedJson(Array.from({ length: 300_000 }, () => 0)), refused)
    assert.deepStrictEqual(boundedJson({ a: "x".repeat(20) }, { maxBytes: 27 }), refused)
    assert.isTrue(boundedJson({ a: "x".repeat(20) }, { maxBytes: 28 }).ok)
  })

  it("keeps a __proto__ key an ordinary property", () => {
    const copy = boundedJson(JSON.parse('{"__proto__":{"polluted":true}}'))
    assert.isTrue(copy.ok)
    if (!copy.ok) return
    assert.strictEqual(JSON.stringify(copy.value), '{"__proto__":{"polluted":true}}')
    assert.strictEqual(Object.getPrototypeOf(copy.value), Object.prototype)
  })

  it("scrubs keys, strings and numbers, and refuses keys that read the same afterwards", () => {
    const scrub = makeScrub(['pa"ss\\word', "884422", "first-secret", "other-secret"])
    assert.deepStrictEqual(boundedJson({ 'pa"ss\\word': ['x pa"ss\\word y', 884422, 7] }, { scrub }), {
      ok: true,
      value: { "[redacted]": ["x [redacted] y", "[redacted]", 7] },
      bytes: Buffer.byteLength('{"[redacted]":["x [redacted] y","[redacted]",7]}')
    })
    assert.deepStrictEqual(boundedJson({ "first-secret": 1, "other-secret": 2 }, { scrub }), {
      ok: false,
      reason: "ambiguous_keys"
    })
  })

  it("gives parsed JSON back uncopied, and decides everything else as the careful copy does", () => {
    const scrub = makeScrub(['pa"ss\\word', "884422", "first-secret", "other-secret"])
    const clean = JSON.parse('{"a":[1,"é\\n \\"q\\"",null,true,-0.5],"__proto__":{"x":1},"c":{}}') as object
    const same = boundedJson(clean, { scrub, parsed: true })
    assert.isTrue(same.ok && same.value === clean)
    assert.deepStrictEqual(same, boundedJson(clean, { scrub }))
    assert.isTrue(isCheckedJson(clean))
    const nested = `${"[".repeat(100)}1${"]".repeat(100)}`
    for (const json of [
      '{"k":["x pa\\"ss\\\\word y"]}',
      '{"pa\\"ss\\\\word":1}',
      '{"n":[1884422]}',
      '{"first-secret":1,"other-secret":2}',
      '{"n":1e999}',
      '"x first-secret"',
      nested,
      JSON.stringify(Array.from({ length: 300_000 }, () => 0)),
      JSON.stringify({ rows: ["é".repeat(3 * 1024 * 1024)] })
    ])
      assert.deepStrictEqual(
        boundedJson(JSON.parse(json), { scrub, parsed: true }),
        boundedJson(JSON.parse(json), { scrub }),
        json.slice(0, 60)
      )
    const size = (maxBytes: number) => boundedJson({ a: "x".repeat(20) }, { maxBytes, parsed: true }).ok
    assert.deepStrictEqual([size(27), size(28)], [false, true])
  })

  it("never runs an accessor of data a plugin changed after it was checked", () => {
    const copy = boundedJson({ a: 1 })
    assert.isTrue(copy.ok)
    if (!copy.ok) return
    let ran = false
    Object.defineProperty(copy.value, "b", { enumerable: true, get: () => (ran = true) })
    assert.deepStrictEqual(boundedJson(copy.value), { ok: false, reason: "unsupported" })
    assert.isFalse(ran)
  })
})

describe("JSON written as text", () => {
  const same = (text: string) => text
  it("is JSON.stringify's own where nothing is secret, however deep", () => {
    for (const value of [
      { a: [1, 'é\n"', null, true, -0, 1e21], b: undefined, c: { d: {}, e: [] }, "": [undefined, [[]]] },
      [],
      "x",
      7
    ])
      assert.deepStrictEqual(scrubbedJsonText(value, { scrub: same, maxChars: 1000 }), {
        text: JSON.stringify(value),
        cut: false
      })
    const deep = `${"[".repeat(50_000)}${"]".repeat(50_000)}`
    assert.strictEqual(scrubbedJsonText(JSON.parse(deep), { scrub: same, maxChars: 200_000 }).text, deep)
  })

  it("scrubs before escaping, keeps keys that become the same, and stops at its limit", () => {
    const scrub = makeScrub(['one"\\secret', "two-secret", "884422"])
    assert.strictEqual(
      scrubbedJsonText({ 'one"\\secret': 884422, "two-secret": ['a one"\\secret'] }, { scrub, maxChars: 1000 }).text,
      '{"[redacted]":"[redacted]","[redacted]":["a [redacted]"]}'
    )
    const cut = scrubbedJsonText(
      Array.from({ length: 1000 }, () => 'one"\\secret'),
      { scrub, maxChars: 100 }
    )
    assert.isTrue(cut.cut)
    assert.isBelow(cut.text.length, 120)
    assert.notInclude(cut.text, "one")
  })
})

describe("a tool's output as a script gets it", () => {
  it("passes text and data, never host metadata or image bytes", () => {
    const output: ToolOutput = {
      text: "Done.",
      data: { total: 5 },
      effects: [{ kind: "x", targetKind: "y", targetId: "z", title: "t", undo: null }],
      presentation: { title: "shown to the user" },
      frame: "<result_metadata>{}</result_metadata>",
      loaded: ["tool"],
      background: true,
      images: [
        { data: "QUJD", mimeType: "image/png" },
        { data: "REVG", mimeType: "image/webp" }
      ],
      imageInfo: [{ mediaId: "media-1", width: 4, height: 3 }]
    }
    const kept: Array<HostImage> = []
    const result = resultOf(output, {
      registerImage: (image, index) => {
        kept.push(image)
        return `img-${index}`
      }
    })
    assert.deepStrictEqual(result, {
      callId: "child-1",
      text: "Done.",
      data: { total: 5 },
      images: [
        { handle: "img-0", mimeType: "image/png", width: 4, height: 3, mediaId: "media-1" },
        { handle: "img-1", mimeType: "image/webp" }
      ]
    })
    assert.deepStrictEqual(kept[0], { data: "QUJD", mimeType: "image/png", mediaId: "media-1", width: 4, height: 3 })
  })

  it("gives a text-only tool's text alone and unquotes only what the app quoted", () => {
    const quoted = toolData("Wrote <it>.", "<result_metadata>{}</result_metadata>")
    assert.deepStrictEqual(resultOf({ text: "plain" }), { callId: "child-1", text: "plain" })
    assert.strictEqual(resultOf({ text: quoted, replayed: true }).text, "Wrote <it>.")
    assert.strictEqual(resultOf({ text: quoted }, { framed: true }).text, "Wrote <it>.")
    // A server's text that only looks quoted is what the server said.
    assert.strictEqual(resultOf({ text: quoted }).text, quoted)
  })

  it("unquotes once: text the shared executor unquoted already stays as it is", () => {
    // What a server said, which itself looks like the app's quoting.
    const said = toolData("Wrote <it>.")
    const receipt: ToolOutput = { text: toolData(said), replayed: true }
    assert.strictEqual(resultOf(receipt).text, said)
    assert.strictEqual(resultOf(executed(receipt), { framed: false }).text, said)
    const built: ToolOutput = { text: toolData(said), dataOnly: true }
    assert.strictEqual(resultOf(built).text, said)
    assert.strictEqual(resultOf(executed(built), { framed: false }).text, said)
  })

  it("gives a page as its producer had it, with the arguments that read on", () => {
    const page: ToolOutput = {
      text: `${toolData("a <b>")}\n[More.]`,
      dataOnly: true,
      truncated: true,
      plain: { text: "a <b>", next: { offset: 5 } }
    }
    const wanted = { callId: "child-1", text: "a <b>", truncated: true as const, next: { offset: 5 } }
    assert.deepStrictEqual(resultOf(page), wanted)
    assert.deepStrictEqual(resultOf(executed(page), { framed: false }), wanted)
    // Cut again here, the next page would skip what was cut.
    assert.deepStrictEqual(resultOf(page, { limits: { textBytes: 3 } }), {
      callId: "child-1",
      text: "a <",
      truncated: true
    })
  })

  it("read_result gives a server's words page by page, whatever they look like", async () => {
    const said = `${toolData("fake")}\n[Result continues: offset=1.]${'<&"\\ '.repeat(6000)}end`
    const context = {
      offer: { tools: [{ name: "mcp_x", mcp: {} }] },
      transcript: () => [
        { role: "toolResult", toolCallId: "b1", toolName: "mcp_x", content: [{ type: "text", text: toolData(said) }] }
      ]
    } as unknown as ToolContext
    let read = ""
    let pages = 0
    for (let next: NextArguments | undefined = { offset: 0 }; next; pages++) {
      const output: ToolOutput = await run(readResultTool.execute(context, { call: "b1", ...next }))
      const result = resultOf(output)
      assert.deepStrictEqual(resultOf(executed(output), { framed: false }), result)
      // The direct call's own page is as it was: quoted, with its continuation.
      assert.strictEqual(output.text.includes("[Result continues: read_result with call"), result.next !== undefined)
      assert.strictEqual(result.truncated, result.next && true)
      read += result.text
      next = result.next
    }
    assert.isAbove(pages, 2)
    assert.strictEqual(read, said)
    assert.isFalse(project(await run(readResultTool.execute(context, { call: "other" }))).ok)
  })

  it("read_result pages a script's result too, and no other app tool's", async () => {
    const text = toolData("a long result", "What this script did. Don't repeat it.")
    const of = (toolName: string) =>
      ({
        offer: { tools: [{ name: toolName }] },
        transcript: () => [{ role: "toolResult", toolCallId: "b1", toolName, content: [{ type: "text", text }] }]
      }) as unknown as ToolContext
    const read = async (toolName: string) =>
      project(await run(readResultTool.execute(of(toolName), { call: "b1", offset: 2 })))
    const page = await read("run_js")
    assert.strictEqual(page.ok && page.result.text, "long result")
    assert.isFalse((await read("list_library")).ok)
  })

  it("rejects a failed call with a bounded message", () => {
    const projected = project({ text: "x".repeat(10_000), isError: true, data: { ignored: true } })
    assert.isFalse(projected.ok)
    if (projected.ok) return
    assert.deepStrictEqual(Object.keys(projected.error), ["code", "message", "callId"])
    assert.strictEqual(projected.error.code, "tool_error")
    assert.strictEqual(projected.error.message.length, 2_001)
    const named = project({ text: "Off.", isError: true }, { errorCode: "unavailable" })
    assert.deepInclude(named, { ok: false, error: { code: "unavailable", message: "Off.", callId: "child-1" } })
  })

  it("says when something was left out, never giving part of the data", () => {
    const large = project({ text: "all", data: { rows: ["x".repeat(50)] } }, { limits: { dataBytes: 40 } })
    assert.deepInclude(large, {
      ok: true,
      dataOmitted: "too_large",
      result: { callId: "child-1", text: "all", truncated: true }
    })
    const cut = resultOf({ text: "aéé", data: 1 }, { limits: { textBytes: 4 } })
    assert.deepStrictEqual(cut, { callId: "child-1", text: "aé", data: 1, truncated: true })
    assert.isTrue(resultOf({ text: "", dataOmitted: "ambiguous_keys" }).truncated)
    // An image the session layer won't keep.
    assert.isTrue(resultOf({ text: "", images: [{ data: "QUJD", mimeType: "image/png" }] }).truncated)
  })
})

describe("images a script chose", () => {
  const images = new Map<string, HostImage>([
    ["a", { data: "QUJD", mimeType: "image/png", mediaId: "media-a" }],
    ["b", { data: "REVG", mimeType: "image/webp" }]
  ])
  const select = (handles: ReadonlyArray<string>, more: object = {}) =>
    selectResultImages({
      handles,
      resolve: (handle) => images.get(handle),
      vision: true,
      maxImages: 2,
      maxBytes: 6,
      ...more
    })

  it("returns them in order, once each, with what is known of them", () => {
    assert.deepStrictEqual(select(["b", "a", "b"]), {
      ok: true,
      output: {
        images: [
          { data: "REVG", mimeType: "image/webp" },
          { data: "QUJD", mimeType: "image/png" }
        ],
        imageInfo: [{}, { mediaId: "media-a" }]
      }
    })
    assert.deepStrictEqual(select([], { vision: false }), { ok: true, output: {} })
  })

  it("refuses all of them over an unknown handle, a limit or a text-only model", () => {
    const codeOf = (selected: ReturnType<typeof select>) => (selected.ok ? "ok" : selected.error.code)
    assert.strictEqual(codeOf(select(["a", "forged"])), "image_unavailable")
    assert.strictEqual(codeOf(select(["a", "b"], { maxImages: 1 })), "too_many_images")
    assert.strictEqual(codeOf(select(["a", "b"], { maxBytes: 5 })), "images_too_large")
    assert.strictEqual(codeOf(select(["a"], { vision: false })), "images_unsupported")
  })
})

describe("structured data of built-in tools", () => {
  it("roll_dice gives the roll it describes", async () => {
    const output = await run(rollDice.execute({} as ToolContext, { expression: "2d6+3", reason: "Damage" }))
    const { data } = resultOf(output) as unknown as {
      data: { total: number; normalized: string; terms: Array<object> }
    }
    assert.strictEqual(data.normalized, "2d6+3")
    assert.include(output.text, `Damage: 2d6+3 = ${data.total}`)
    assert.lengthOf(data.terms, 2)
    assert.isUndefined((await run(rollDice.execute({} as ToolContext, { expression: "nope" }))).data)
  })

  it("the note tools name notes by id and give a body only when it is read", async () => {
    const note = (entity: string, title: string, active: boolean, editable: boolean) => ({
      entity,
      title,
      owner: "the chat",
      active,
      editable,
      linked: false,
      content: `${title} body`
    })
    const context = {
      notes: Effect.succeed([
        note("n1", "Quest", true, true),
        note("n2", "Spare", false, true),
        note("n3", "Withheld", false, false)
      ]),
      switch: () => Effect.succeed("Switched.")
    }
    const listed = await run(listNotes.execute(context as never, {}))
    const { notes } = resultOf(listed).data as unknown as { notes: ReadonlyArray<{ id: string; active: boolean }> }
    assert.deepStrictEqual(
      notes.map((n) => [n.id, n.active]),
      [
        ["n1", true],
        ["n2", false]
      ]
    )
    assert.notInclude(JSON.stringify(notes), "body")
    const read = await run(listNotes.execute(context as never, { note: "quest" }))
    assert.deepInclude((read.data as { note: object }).note, { id: "n1", content: "Quest body" })
    const off = await run(listNotes.execute(context as never, { note: "Spare" }))
    assert.isTrue(off.isError)
    assert.isUndefined(off.data)
    const switched = await run(switchNote.execute(context as never, { note: "Spare", on: true }))
    assert.deepStrictEqual(switched, {
      text: "Switched.",
      data: { note: { id: "n2", title: "Spare", active: true } }
    })
    assert.deepStrictEqual((await run(listNotes.execute({ notes: Effect.succeed([]) } as never, {}))).data, {
      notes: []
    })
  })

  it.live("a written note comes back with the id it was given, and an edit names the same note", () => {
    const config = testConfig()
    return Effect.gen(function* () {
      const mock = yield* Effect.acquireRelease(
        Effect.promise(() => startMockProvider((_request, res) => sse(res, completionChunks(["Mira nods."], {})))),
        (server) => Effect.promise(() => server.close())
      )
      const api = yield* client()
      const reader = yield* Reader
      const writer = yield* Writer
      const me = yield* api.Whoami()
      const { chat, version } = yield* generateReply(api, {
        connection: { kind: "openai-chat", baseUrl: `${mock.url}/v1` },
        model: {}
      })
      const { rolloutId } = yield* reader.RolloutMaterial({ userId: me.id, versionId: version.id })
      // Effects are written only while the reply is: put it back to that.
      yield* fixtureSql(config.dataDir, [
        { sql: "UPDATE rollouts SET status = 'running', completed_at = NULL WHERE id = ?", params: [rolloutId] }
      ])
      const context = (toolCallId: string): ToolContext => ({
        userId: me.id,
        chatId: chat.id,
        forkId: chat.currentForkId,
        slotId: version.slotId,
        versionId: version.id,
        leafSlotId: null,
        rolloutId,
        toolCallId,
        viewers: null,
        cache: new Map(),
        reader,
        writer
      })
      const written = yield* writeNote.execute(context("call-1"), { title: "Ledger", content: "Two crowns." })
      assert.isUndefined(written.isError, written.text)
      const { note } = written.data as { note: { id: string } }
      assert.match(note.id, /^[a-f0-9-]{36}$/)
      const read = yield* listChatNotes.execute(context("call-2"), { note: "Ledger" })
      assert.deepInclude((read.data as { note: object }).note, { id: note.id, content: "Two crowns." })
      const edit = { note: "ledger", content: "One crown." }
      assert.deepStrictEqual((yield* editNote.execute(context("call-3"), edit)).data, {
        note: { id: note.id, title: "Ledger", active: true },
        changed: true
      })
      const again = yield* editNote.execute(context("call-4"), edit)
      assert.deepInclude(again.data as object, { changed: false })
    }).pipe(Effect.scoped, Effect.provide(serverLayer(config)))
  })

  it("the history tools give message numbers, private addresses and summary ranges", async () => {
    const messages = [1, 2, 3].map((n) => ({ n, speaker: "Mira", content: `Lantern ${n}` }))
    const summaries = [
      { id: "s1", level: 1, from: 1, to: 3, content: "Lanterns were lit", children: [] },
      { id: "s2", level: 2, from: 1, to: 6, content: "The long evening", children: ["s1"] }
    ]
    const context = {
      filtered: false,
      messages: Effect.succeed(messages),
      privateHistory: Effect.succeed(null),
      summaries: Effect.succeed(summaries),
      search: () => Effect.succeed(messages.toReversed())
    }
    const found = await run(searchChat.execute(context as never, { query: "lantern", limit: 2 }))
    assert.deepStrictEqual(found.data, {
      matches: [3, 2].map((n) => ({ message: n, speaker: "Mira", excerpt: `Lantern ${n}` }))
    })
    assert.deepStrictEqual((await run(searchChat.execute(context as never, { query: "absent" }))).data, { matches: [] })
    const read = await run(readMessages.execute(context as never, { from: 2 }))
    assert.strictEqual(read.text, "Message 2, Mira: Lantern 2\n\nMessage 3, Mira: Lantern 3")
    assert.deepStrictEqual(read.data, {
      messages: [2, 3].map((n) => ({ message: n, speaker: "Mira", content: `Lantern ${n}` }))
    })
    const opened = await run(expandSummary.execute(context as never, { messages: "1-3", max_tokens: 1 }))
    assert.deepStrictEqual(opened.data, {
      summary: { id: "s1", level: 1, from: 1, to: 3 },
      messages: [{ message: 1, speaker: "Mira", content: "Lantern 1" }],
      leftOut: 2
    })
    const higher = await run(expandSummary.execute(context as never, { messages: "1-6" }))
    assert.deepStrictEqual(higher.data, {
      summary: { id: "s2", level: 2, from: 1, to: 6 },
      summaries: [{ id: "s1", level: 1, from: 1, to: 3, content: "Lanterns were lit" }],
      leftOut: 0
    })
    assert.deepStrictEqual((await run(searchSummaries.execute(context as never, { query: "lit" }))).data, {
      matches: [{ id: "s1", level: 1, from: 1, to: 3, excerpt: "Lanterns were lit" }]
    })
    const address = `v${"a".repeat(24)}`
    const separate = {
      ...context,
      search: () => Effect.succeed(null),
      privateHistory: Effect.succeed({ messages: [{ ...messages[0]!, address }] })
    }
    assert.deepStrictEqual((await run(searchChat.execute(separate as never, { query: "lantern" }))).data, {
      matches: [{ message: 1, address, speaker: "Mira", excerpt: "Lantern 1" }]
    })
    assert.isUndefined((await run(searchSummaries.execute(separate as never, { query: "lit" }))).data)
  })

  it("the reference tools give paths they take back, line ranges and continuations", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dreamspan-script-results-"))
    try {
      const folder = join(dir, "files", "user-1", "Campaign", "rooms")
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, "crypt.md"), "# Crypt\nA silver door.\nA cold draft.", "utf8")
      await writeFile(join(folder, "map.png"), Buffer.from("not really a png"))
      const host = makeStoryFileTools({
        filesDir: join(dir, "files"),
        homesDir: join(dir, "homes"),
        dataDir: dir,
        locateFolder: (_user, stored) => Effect.succeed(stored.path),
        locateFolderStrictly: (_user, stored) => Effect.succeed(stored.path)
      })
      const context = {
        userId: "user-1",
        vision: true,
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
      const call = (id: string, args: object) =>
        run(host.tools.find((tool) => tool.id === id)!.execute(context, args as never))
      const listed = await call("ref_list_files", { path: "/rooms/" })
      assert.deepStrictEqual(resultOf(listed).data, {
        folder: "/files/Campaign",
        entries: [
          { path: "rooms/crypt.md", kind: "file", bytes: 36 },
          { path: "rooms/map.png", kind: "file", bytes: 16 }
        ]
      })
      const { matches } = (await call("ref_search_files", { query: "silver", path: "rooms" })).data as {
        matches: ReadonlyArray<{ path: string; line?: number; excerpt: string }>
      }
      assert.deepStrictEqual(matches, [{ path: "rooms/crypt.md", line: 2, excerpt: "A silver door." }])
      const read = await call("ref_read_file", { path: matches[0]!.path, offset: 2, limit: 1 })
      assert.include(read.text, "2: A silver door.")
      assert.deepStrictEqual(resultOf(read).data, {
        path: "rooms/crypt.md",
        kind: "text",
        fromLine: 2,
        toLine: 2,
        totalLines: 3,
        nextOffset: 3,
        content: "A silver door."
      })
      assert.deepStrictEqual((await call("ref_search_files", { query: "absent" })).data, { matches: [] })
      const capped = resultOf(await call("ref_search_files", { query: "a", max_matches: 1 }))
      assert.isTrue(capped.truncated)
      const image = resultOf(await call("ref_read_file", { path: "rooms/map.png" }), { registerImage: () => "h1" })
      assert.deepStrictEqual(image.images, [{ handle: "h1", mimeType: "image/png" }])
      assert.deepStrictEqual(image.data, { path: "rooms/map.png", kind: "image", mimeType: "image/png", bytes: 16 })

      // A folder too deep to open leaves a search, or a listing at its own depth, incomplete.
      assert.isUndefined(resultOf(await call("ref_search_files", { query: "absent" })).truncated)
      await mkdir(join(folder, "a", "b", "c", "d"), { recursive: true })
      await writeFile(join(folder, "a", "b", "c", "d", "deep.md"), "A buried bell.")
      const deep = await call("ref_search_files", { query: "buried" })
      assert.deepStrictEqual(resultOf(deep), {
        callId: "child-1",
        text: deep.text,
        data: { matches: [] },
        truncated: true
      })
      assert.strictEqual(deep.text, "No matches for “buried” in reference files.")
      const nearer = resultOf(await call("ref_search_files", { query: "buried", path: "rooms" }))
      assert.lengthOf((nearer.data as unknown as { matches: Array<object> }).matches, 1)
      assert.isUndefined(nearer.truncated)
      const shallow = await call("ref_list_files", {})
      assert.isTrue(shallow.truncated)
      assert.notInclude(shallow.text, "List capped")
      assert.isUndefined((await call("ref_list_files", { depth: 1 })).truncated)

      // A PDF whose pages and bookmarks were only partly extracted, as the cache keeps it.
      const pdf = Buffer.from("%PDF synthetic")
      await writeFile(join(folder, "long.pdf"), pdf)
      await mkdir(join(dir, "pdf-cache"))
      const outline = Array.from({ length: 400 }, (_, i) => ({ title: `Part ${i}`, page: 1, level: 0 }))
      await writeFile(
        join(dir, "pdf-cache", `${createHash("sha256").update(pdf).digest("hex")}.json`),
        JSON.stringify({ version: 1, pageCount: 4, outline, pages: ["A brass key.", ""] })
      )
      const searched = resultOf(await call("ref_search_files", { query: "brass", path: "rooms" }))
      assert.deepStrictEqual(searched.data, {
        matches: [{ path: "rooms/long.pdf", page: 1, excerpt: "A brass key." }]
      })
      assert.isTrue(searched.truncated)
      const pages = await call("ref_read_file", { path: "rooms/long.pdf", pages: "2-3" })
      assert.isTrue(resultOf(pages).truncated)
      assert.deepStrictEqual((pages.data as { pages: object }).pages, [
        { page: 2, text: "" },
        { page: 3, text: null }
      ])
      assert.include(pages.text, "--- Page 2 of 4 ---\n(no extractable text on this page)")
      assert.include(pages.text, "--- Page 3 of 4 ---\n(not read: only the first 2 pages")
      assert.isUndefined((await call("ref_read_file", { path: "rooms/long.pdf", pages: "1-2" })).truncated)
      assert.isTrue((await call("ref_read_file", { path: "rooms/long.pdf", outline: true })).truncated)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("a PDF says when its bookmarks were cut, by number or by depth", async () => {
    /** One page, with bookmarks side by side or each inside the one before. */
    const bookmarked = (count: number, nested: boolean) => {
      const at = (i: number) => `${i + 5} 0 R`
      const items = Array.from({ length: count }, (_, i) => {
        const following = i + 1 < count
        const place = nested
          ? `/Parent ${i ? at(i - 1) : "4 0 R"}${following ? ` /First ${at(i + 1)} /Last ${at(i + 1)} /Count 1` : ""}`
          : `/Parent 4 0 R${following ? ` /Next ${at(i + 1)}` : ""}${i ? ` /Prev ${at(i - 1)}` : ""}`
        return `<< /Title (Part ${i}) /Dest [3 0 R /Fit] ${place} >>`
      })
      const objects = [
        "<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>",
        `<< /Type /Outlines /First ${at(0)} /Last ${at(nested ? 0 : count - 1)} /Count ${count} >>`,
        ...items
      ]
      let body = "%PDF-1.4\n"
      const offsets = objects.map((object, i) => {
        const offset = body.length
        body += `${i + 1} 0 obj\n${object}\nendobj\n`
        return `${String(offset).padStart(10, "0")} 00000 n \n`
      })
      const size = objects.length + 1
      return Buffer.from(
        `${body}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`
      )
    }
    const read = async (count: number, nested: boolean) => {
      const pdf = await extractPdf(bookmarked(count, nested))
      return [pdf.outline.length, outlineCut(pdf)]
    }
    assert.deepStrictEqual(await read(3, false), [3, false])
    assert.deepStrictEqual(await read(401, false), [400, true])
    assert.deepStrictEqual(await read(6, true), [6, false])
    assert.deepStrictEqual(await read(7, true), [6, true])
  })

  it("generate_image says when an image was too large to show the model", async () => {
    const generate = (sizes: ReadonlyArray<number>, vision = true) => {
      let saved = 0
      const media = {
        defaultImageModel: { connection: "conn-1", model: "model-1" },
        generateImage: () =>
          Effect.succeed({ images: sizes.map((size) => ({ bytes: new Uint8Array(size), mime: "image/png" })) }),
        saveRolloutImage: () =>
          Effect.succeed({ mediaId: `media-${++saved}`, mime: "image/png", width: null, height: null })
      }
      const context = {
        vision,
        media,
        cache: new Map(),
        reader: { RolloutToolReceipt: () => Effect.succeed(null) },
        writer: { RecordRolloutEffects: ({ result }: { result: string }) => Effect.succeed(result) }
      } as unknown as ToolContext
      const tool = visualMediaTools.find((t) => t.id === "generate_image")!
      return run(tool.execute(context, { prompt: "A pier" } as never))
    }
    const limit = 5 * 1024 * 1024
    const mixed = await generate([limit + 1, 3])
    const result = resultOf(mixed, { registerImage: (_image, index) => `h${index}` })
    assert.isTrue(result.truncated)
    // The one shown is named by its own id, and both are in the data and the text.
    assert.deepStrictEqual(result.images, [{ handle: "h0", mimeType: "image/png", mediaId: "media-2" }])
    assert.lengthOf((result.data as unknown as { images: Array<object> }).images, 2)
    assert.strictEqual(mixed.text, (await generate([3, 3])).text)
    assert.isUndefined((await generate([limit])).truncated)
    // A model that takes no images was never going to be shown one.
    assert.isUndefined((await generate([limit + 1], false)).truncated)
  })

  it("the image tools give media ids, with or without vision", async () => {
    const media = {
      defaultImageModel: { connection: "conn-1", model: "model-1" },
      readOwnedMedia: () => Effect.succeed({ bytes: new Uint8Array([1, 2, 3]), mime: "image/png" }),
      generateImage: () =>
        Effect.succeed({ images: [{ bytes: new Uint8Array([4]), mime: "image/png", revisedPrompt: "A lit pier" }] }),
      saveRolloutImage: () => Effect.succeed({ mediaId: "media-2", mime: "image/png", width: 8, height: 6 })
    }
    const context = (vision: boolean) =>
      ({
        vision,
        media,
        cache: new Map(),
        reader: {
          GetMediaGeneration: () =>
            Effect.succeed({ prompt: "A pier", modelKey: "painter", connectionId: "conn-1", modelId: "model-1" }),
          RolloutToolReceipt: () => Effect.succeed(null)
        },
        writer: {
          RecordRolloutEffects: ({ result }: { result: string }) => Effect.succeed(result),
          AttachRolloutImage: () => Effect.succeed({ result: "Attached.", replayed: true }),
          ApplyRolloutEffect: () => Effect.succeed({ result: "Saved.", replayed: true })
        }
      }) as unknown as ToolContext
    const call = (id: string, args: object) =>
      run(visualMediaTools.find((tool) => tool.id === id)!.execute(context(true), args as never))

    const inspected = await run(inspectImageTool.execute(context(true), { media_id: "media-1" }))
    const details = { mediaId: "media-1", mimeType: "image/png", bytes: 3 }
    // No connection or model ids: the text doesn't show them either.
    assert.deepStrictEqual(inspected.data, { ...details, generation: { prompt: "A pier", modelKey: "painter" } })
    assert.deepStrictEqual(inspected.imageInfo, [{ mediaId: "media-1" }])
    const unseen = await run(inspectImageTool.execute(context(false), { media_id: "media-1" }))
    assert.deepInclude(unseen.data as object, details)
    assert.isUndefined(unseen.images)

    const generated = await call("generate_image", { prompt: "A pier" })
    assert.deepStrictEqual(resultOf(generated, { registerImage: () => "h1" }), {
      callId: "child-1",
      text: generated.text,
      data: {
        images: [{ mediaId: "media-2", width: 8, height: 6, mimeType: "image/png", revisedPrompt: "A lit pier" }]
      },
      images: [{ handle: "h1", mimeType: "image/png", width: 8, height: 6, mediaId: "media-2" }]
    })
    // The session sends `images` as they are, so nothing else may sit on them.
    assert.deepStrictEqual(generated.images, [{ data: "BA==", mimeType: "image/png" }])

    assert.deepStrictEqual((await call("attach_image", { media_id: "media-2" })).data, {
      mediaId: "media-2",
      inContext: false
    })
    const asset = await call("save_asset", {
      media_id: "media-2",
      name: "Pier",
      kind: "location",
      description: "A pier."
    })
    assert.deepStrictEqual(asset.data, {
      asset: { id: "location_pier", mediaId: "media-2", name: "Pier", kind: "location", description: "A pier." }
    })
    const solid = await run(setChatBackground.execute(context(true), { background: "solid" }))
    assert.deepStrictEqual(solid, { text: "Saved.", data: { background: { mode: "solid" } } })
  })
})

describe("an MCP server's structured content", () => {
  const connection = {
    id: "mcp-1",
    name: "Compendium",
    key: "compendium",
    url: "https://compendium.example/mcp",
    catalogRevision: 1,
    listedAt: 1,
    use: { stories: true, workshops: false, tools: {}, reviewedRevision: 1, offeredKey: "compendium" },
    tools: [
      {
        name: "search",
        exposed: "mcp_compendium_search",
        title: null,
        description: "Search.",
        inputSchema: { type: "object", properties: {} },
        outputSchema: null,
        annotations: null,
        firstRevision: 1,
        problem: null
      }
    ]
  } as unknown as McpConnection
  /** What the offered tool returns when the server answers `result`. */
  const answered = (result: object, secrets: ReadonlyArray<string> = [], more: Partial<ToolContext> = {}) => {
    const mcp = {
      call: () => Effect.succeed({ _tag: "Result", result, scrub: makeScrub(secrets) })
    } as unknown as McpConnectionsShape
    const [tool] = mcpOfferTools(mcp, [{ connection, grant: "allow" }]) as unknown as ReadonlyArray<
      RolloutTool<Record<string, unknown>>
    >
    const context = {
      toolCallId: "call-1",
      reader: { McpCallsFor: () => Effect.succeed([]) },
      ...more
    } as unknown as ToolContext
    return run(tool!.execute(context, {}))
  }
  const matches = { matches: [{ id: "g1", room: "chapel" }] }

  it("is kept beside text, and is the text when there is none", async () => {
    const both = await answered({
      content: [{ type: "text", text: "One guard, in the chapel." }],
      structuredContent: matches
    })
    assert.strictEqual(both.text, "One guard, in the chapel.")
    assert.deepStrictEqual(resultOf(both), { callId: "child-1", text: "One guard, in the chapel.", data: matches })
    const alone = await answered({ content: [], structuredContent: matches })
    assert.strictEqual(alone.text, JSON.stringify(matches))
    assert.deepStrictEqual(alone.data, matches)
    // JSON in text stays text.
    assert.isUndefined((await answered({ content: [{ type: "text", text: JSON.stringify(matches) }] })).data)
    const failed = await answered({
      isError: true,
      content: [{ type: "text", text: "Closed." }],
      structuredContent: {}
    })
    assert.isTrue(failed.isError)
    assert.isFalse(project(failed).ok)
  })

  it("loses its secrets in keys, values and text, escaped ones included", async () => {
    const secret = 'to"ken\\9'
    const structuredContent = { [`for ${secret}`]: [`Bearer ${secret}`, 55667788], ok: true }
    const clean = { "for [redacted]": ["Bearer [redacted]", "[redacted]"], ok: true }
    const secrets = [secret, "55667788"]
    const both = await answered({ content: [{ type: "text", text: `Key ${secret}` }], structuredContent }, secrets)
    assert.strictEqual(both.text, "Key [redacted]")
    assert.deepStrictEqual(both.data, clean)
    const alone = await answered({ structuredContent }, secrets)
    assert.strictEqual(alone.text, JSON.stringify(clean))
    assert.deepStrictEqual(alone.data, clean)
  })

  it("is left out whole when its keys become the same or it is too large", async () => {
    const same = await answered(
      { content: [{ type: "text", text: "Two." }], structuredContent: { "secret-one": 1, "secret-two": 2 } },
      ["secret-one", "secret-two"]
    )
    assert.deepStrictEqual(resultOf(same), { callId: "child-1", text: "Two.", truncated: true })
    assert.strictEqual(same.dataOmitted, "ambiguous_keys")
    const large = await answered({
      content: [{ type: "text", text: "Many." }],
      structuredContent: { rows: ["x".repeat(4 * 1024 * 1024)] }
    })
    assert.deepStrictEqual(resultOf(large), { callId: "child-1", text: "Many.", truncated: true })
    assert.strictEqual(large.dataOmitted, "too_large")
  })

  it("has no secret in the text that stands for refused data, escaped or not", async () => {
    const quoted = 'to"ken-alpha'
    const slashed = "to\\ken-beta"
    const secrets = [quoted, slashed, "55667788"]
    const clean = (text: string) => {
      for (const part of ["ken-alpha", "ken-beta", "55667788"]) assert.notInclude(text, part)
    }
    const same = await answered(
      { structuredContent: { [quoted]: [slashed, 55667788], [slashed]: `x ${quoted}` } },
      secrets
    )
    assert.strictEqual(same.dataOmitted, "ambiguous_keys")
    assert.strictEqual(same.text, '{"[redacted]":["[redacted]","[redacted]"],"[redacted]":"x [redacted]"}')
    assert.deepStrictEqual(resultOf(same), { callId: "child-1", text: same.text, truncated: true })

    // Secrets all along, so that the cut falls among them.
    const rows = Array.from({ length: 150_000 }, (_, i) => ({ [`${quoted} ${i}`]: slashed, n: 55667788 }))
    const large = await answered({ content: [], structuredContent: { rows } }, secrets)
    assert.strictEqual(large.dataOmitted, "too_large")
    assert.isTrue(large.truncated)
    assert.isTrue(large.text.startsWith('{"rows":[{"[redacted] 0":"[redacted]","n":"[redacted]"},'))
    assert.match(large.text, /\n\[cut: the server sent \d+\.\d MB\]$/)
    clean(large.text)

    const blocks = await answered(
      {
        content: [
          { type: "mystery", [quoted]: { note: slashed, n: 55667788 } },
          { type: "resource_link", uri: `test:${quoted}`, name: slashed, title: quoted },
          { type: "resource", resource: { uri: `test:${slashed}`, mimeType: quoted, text: `Body ${quoted}` } },
          { type: "resource", resource: { uri: `test:${quoted}`, blob: "QUJD" } }
        ]
      },
      secrets
    )
    assert.strictEqual(
      blocks.text,
      [
        '{"type":"mystery","[redacted]":{"note":"[redacted]","n":"[redacted]"}}',
        '{"uri":"test:[redacted]","name":"[redacted]","title":"[redacted]","mimeType":null}',
        '{"uri":"test:[redacted]","mimeType":"[redacted]"}',
        "Body [redacted]",
        "[file: test:[redacted], unknown type, 3 B]"
      ].join("\n")
    )
    // Without secrets these lines are what JSON.stringify writes.
    const block = { type: "mystery", a: ['q"\\', 1, null], b: { c: true } }
    assert.strictEqual((await answered({ content: [block] }, secrets)).text, JSON.stringify(block))
  })

  it("loses a secret its own text block holds escaped, and leaves the rest as the server wrote it", async () => {
    const secret = 'to"ken\\9/x'
    const rows = { note: `Bearer ${secret}`, path: 'C:\\docs "a/b"', n: [1, null] }
    const json = JSON.stringify(rows)
    const wanted = JSON.stringify({ ...rows, note: "Bearer [redacted]" })
    for (const written of [json, json.replaceAll("/x", "\\/x"), json.replaceAll('to\\"', "to\\u0022")]) {
      const output = await answered({ content: [{ type: "text", text: written }] }, [secret])
      assert.strictEqual(output.text, wanted)
      // Text stays text: nothing is read out of it.
      assert.deepStrictEqual(resultOf(output), { callId: "child-1", text: wanted })
    }
    assert.strictEqual((await answered({ content: [{ type: "text", text: json }] }, ["other-secret"])).text, json)
    // In an embedded resource and in a structured string that itself holds JSON.
    const nested = await answered(
      { content: [{ type: "resource", resource: { uri: "test:a", text: json } }], structuredContent: { json } },
      [secret]
    )
    assert.include(nested.text, wanted)
    assert.deepStrictEqual(nested.data, { json: wanted })
  })

  it("never leaves part of an escaped secret where long text is cut", async () => {
    const secret = 'strad"dling\\secret'
    const escaped = JSON.stringify(secret).slice(1, -1)
    for (const before of [2, 6, 7, escaped.length - 1]) {
      const text = `${"x".repeat(4 * 1024 * 1024 - before)}${escaped}${"y".repeat(100)}`
      const cut = await answered({ content: [{ type: "text", text }] }, [secret])
      assert.isTrue(cut.truncated)
      assert.notMatch(cut.text, /xs|strad|dling/)
    }
  })

  it("never leaves part of a secret where long text is cut", async () => {
    const secret = "straddling-secret"
    const text = `${"x".repeat(4 * 1024 * 1024 - 5)}${secret}`
    const cut = await answered({ content: [{ type: "text", text }] }, [secret])
    assert.isTrue(cut.truncated)
    assert.include(cut.text, "[cut: the server sent")
    assert.notInclude(cut.text, "strad")
  })

  it("names the saved copy of each image beside its bytes", async () => {
    let saves = 0
    const image = { type: "image", data: "QUJD", mimeType: "image/png" }
    const output = await answered({ content: [image, image] }, [], {
      media: {
        saveRolloutImage: () =>
          ++saves === 1
            ? Effect.fail(new Error("full"))
            : Effect.succeed({ mediaId: "media-9", mime: "image/png", width: 2, height: 1 })
      } as never
    })
    assert.deepStrictEqual(output.images, [
      { data: "QUJD", mimeType: "image/png" },
      { data: "QUJD", mimeType: "image/png" }
    ])
    assert.deepStrictEqual(output.imageInfo, [{}, { mediaId: "media-9", width: 2, height: 1 }])
  })
})
