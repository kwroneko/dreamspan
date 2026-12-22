// What each provider is sent when a run has JavaScript (spec/JAVASCRIPT.md §3), from synthetic runs.
import type { Message } from "@earendil-works/pi-ai"
import { assert, describe, it } from "@effect/vitest"
import { CALL_TOOL, DISPATCH_DEFINITIONS } from "../src/agent/dispatcher.ts"
import { CatalogRefused, javaScriptCatalog, NATIVE_TOOLS, RUN_JS } from "../src/agent/javascript/catalog.ts"
import { javaScriptOnlyGuidance } from "../src/agent/javascript/offer.ts"
import {
  directRefusal,
  forkOffer,
  type FrozenJavaScript,
  freezeJavaScript,
  loadedTools,
  offeredTools,
  requestLoading,
  type ScriptLoads,
  scriptLoads,
  wireOffer
} from "../src/agent/javascript/wireOffer.ts"
import { LOAD_SKILL, loadPoints } from "../src/agent/toolLoading.ts"
import {
  finishPostDefinition,
  finishPrepDefinition,
  finishSidecarDefinition,
  noReplyDefinition,
  sendMessageDefinition
} from "../src/agent/tools.ts"
import { FINISH_STAGE } from "../src/agent/workflowEngine.ts"
import { captureRequestTools } from "../src/providers/requestTools.ts"
import { LOADED_DEFINITIONS } from "../src/providers/toolLoading.ts"
import {
  anthropic,
  ask,
  assembled,
  callId,
  chat,
  deferredTools,
  definition,
  dice,
  directRun,
  finish,
  type Json,
  names,
  opening,
  plan,
  request,
  responses,
  scriptRun,
  signature,
  tool,
  turn,
  user,
  wires,
  work
} from "./support/javascriptWire.ts"

const definitions = (body: Json): Array<Json> =>
  ((body.tools ?? (body.config as Json | undefined)?.tools ?? []) as Array<Json>).flatMap((item) =>
    ((item.functionDeclarations as Array<Json> | undefined) ?? [item]).map((d) => (d.function as Json | undefined) ?? d)
  )
const declared = (body: Json) => definitions(body).map((d) => d.name as string)
const waiting = (body: Json) =>
  definitions(body)
    .filter((d) => d.defer_loading === true)
    .map((d) => d.name as string)
const items = (body: Json) => (body.messages ?? body.input ?? body.contents) as Array<Json>
/** Without cache markers, which move to each request's end by design. */
const unmarked = (value: unknown) =>
  JSON.parse(JSON.stringify(value, (key, child: unknown) => (key === "cache_control" ? undefined : child))) as unknown

/** Each call and its result, as [call id, name] pairs, in the order the provider reads them. */
const pairs = (body: Json) => {
  const calls: Array<[string, string]> = []
  const results: Array<string> = []
  for (const item of items(body)) {
    if (item.type === "function_call") calls.push([item.call_id as string, item.name as string])
    if (item.type === "function_call_output") results.push(item.call_id as string)
    if (item.role === "tool") results.push(item.tool_call_id as string)
    for (const call of (item.tool_calls ?? []) as Array<Json>)
      calls.push([call.id as string, (call.function as Json).name as string])
    for (const part of [item.content, item.parts].flatMap((c) => (Array.isArray(c) ? (c as Array<Json>) : []))) {
      if (part.type === "tool_use") calls.push([part.id as string, part.name as string])
      if (part.type === "tool_result") results.push(part.tool_use_id as string)
      // Gemini pairs by name and order.
      const { functionCall, functionResponse } = part as Record<string, { name: string } | undefined>
      if (functionCall) calls.push([functionCall.name, functionCall.name])
      if (functionResponse) results.push(functionResponse.name)
    }
  }
  assert.deepStrictEqual(
    results,
    calls.map(([id]) => id)
  )
  return calls.map(([, name]) => name)
}

const everyLoad = (body: Json) => {
  const text = JSON.stringify(body)
  return [
    "tool_reference",
    "tool_search_output",
    "defer_loading",
    '"namespace"',
    DISPATCH_DEFINITIONS,
    LOADED_DEFINITIONS
  ].filter((mark) => text.includes(mark))
}

describe.each(wires)("$label", (wire) => {
  it("sends today's request when off, and that plus run_js in Mixed", async () => {
    const base = assembled(wire, work, [finish])
    const off = plan(wire, "off")
    assert.isNull(off.javaScript)
    assert.deepStrictEqual(off.offer, {
      tools: base.direct,
      deferred: base.deferred,
      dispatch: base.dispatch,
      native: null
    })
    assert.strictEqual(offeredTools(base.direct, base.deferred, null, undefined), base.direct)

    const mixed = plan(wire, "mixed")
    assert.isNull(mixed.javaScript!.guidance)
    for (const history of [opening, directRun(wire)]) {
      const [before, after] = [await request(wire, off, history), await request(wire, mixed, history)]
      assert.deepStrictEqual(declared(after), [...declared(before), RUN_JS])
      assert.deepStrictEqual(unmarked(definitions(after).slice(0, -1)), unmarked(definitions(before)))
      // run_js never waits for a load, and nothing outside the tool list changes.
      assert.deepStrictEqual(waiting(after), wire.loading === "declared" ? names(deferredTools) : [])
      assert.deepStrictEqual(unmarked(items(after)), unmarked(items(before)))
      assert.deepStrictEqual(everyLoad(after), everyLoad(before))
    }
    // The load reached the provider, so the comparison above covered it.
    assert.isNotEmpty(everyLoad(await request(wire, mixed, directRun(wire))))
  })

  it("sends run_js and the native controls alone in Only, on every request and after Resume", async () => {
    const only = plan(wire, "only")
    const history = scriptRun(wire)
    const resumed = JSON.parse(JSON.stringify(only.javaScript)) as FrozenJavaScript
    const base = assembled(wire, work, [finish])
    const first = await request(wire, only, history.slice(0, 1))
    for (const [i, body] of (
      await Promise.all([
        ...[1, 3, 5, 7].map((end) => request(wire, only, history.slice(0, end))),
        request(wire, { javaScript: resumed, offer: wireOffer({ ...base, javaScript: resumed }) }, history)
      ])
    ).entries()) {
      assert.deepStrictEqual(declared(body), [RUN_JS, "ask_user", FINISH_STAGE], `request ${i}`)
      assert.deepStrictEqual(everyLoad(body), [], `request ${i}`)
      // Earlier requests are the exact start of later ones, so the provider's cache holds.
      assert.deepStrictEqual(unmarked(definitions(body)), unmarked(definitions(first)))
      assert.deepStrictEqual(unmarked(items(body).slice(0, items(first).length)), unmarked(items(first)))
      const text = JSON.stringify(body)
      for (const hidden of [CALL_TOOL, "Definition of"])
        assert.notInclude(text.replaceAll(`Definition of ${FINISH_STAGE}`, ""), hidden)
      assert.include(text, JSON.stringify(only.javaScript!.guidance).slice(1, -1))
    }
    const last = await request(wire, only, history)
    assert.deepStrictEqual(pairs(last), [RUN_JS, RUN_JS, RUN_JS])
  })

  it("keeps signed turns whole, and direct calls from before JavaScript only as they happened", async () => {
    const history = [
      ...directRun(wire),
      user("Now check it."),
      ...scriptRun(wire)
        .slice(1)
        .map((m, i) => {
          // The same turns under fresh call ids.
          const id = callId(wire, 10 + Math.floor(i / 2))
          return m.role === "assistant"
            ? { ...m, content: m.content.map((p) => (p.type === "toolCall" ? { ...p, id } : p)) }
            : { ...m, toolCallId: id }
        })
    ] as Array<Message>
    const calls = [LOAD_SKILL, "read_card", RUN_JS, RUN_JS, RUN_JS]
    for (const mode of ["mixed", "only"] as const) {
      const body = await request(wire, plan(wire, mode), history)
      const wrapped = mode === "mixed" && wire.loading === "dispatcher"
      assert.deepStrictEqual(pairs(body), wrapped ? calls.map((c) => (c === "read_card" ? CALL_TOOL : c)) : calls)
      if (mode === "only") assert.deepStrictEqual(everyLoad(body), [])
      const text = JSON.stringify(items(body))
      if (wire === chat) assert.strictEqual(text.split("Private thought").length - 1, 5)
      else assert.isAtLeast(text.split(signature).length - 1, 5)
    }
  })

  it("carries what a script loaded to the direct tools, at that script's result", async () => {
    const history = [...opening, ...turn(wire, 1, RUN_JS, { code: 'await tools.load_skill({name:"cards"})' })]
    const scripts: ScriptLoads = [
      { toolCallId: callId(wire, 1), occurrence: 0, names: ["read_card", "read_card", "not_offered"] }
    ]
    const mixed = await request(wire, plan(wire, "mixed"), history, { scripts })
    assert.isNotEmpty(everyLoad(mixed))
    assert.deepStrictEqual(pairs(mixed), [RUN_JS])
    if (wire.loading === "dispatcher") assert.include(JSON.stringify(items(mixed)), "Definition of read_card.")
    assert.deepStrictEqual(everyLoad(await request(wire, plan(wire, "only"), history, { scripts })), [])
  })

  it("sends a fork its parent's whole wire, load points included, and then its own turns", async () => {
    const loads = new Map([[callId(wire, 3), ["edit_card"]]])
    const history = [...directRun(wire), ...turn(wire, 3, RUN_JS, { code: "return 1" })]
    for (const mode of ["off", "mixed", "only"] as const) {
      const parent = plan(wire, mode)
      const offer = forkOffer({ parent: parent.offer, javaScript: parent.javaScript, own: [dice] })
      const fork = { ...parent, offer }
      const child = [...history, user("Your task: check the card."), ...turn(wire, 1, RUN_JS, { code: "return 2" })]
      const sent = await request(wire, parent, history, { scripts: scriptLoads([{ messages: history, loads }]) })
      const scripts = scriptLoads([
        { messages: history, loads },
        { messages: child.slice(history.length), loads: new Map() }
      ])
      for (const messages of [child.slice(0, history.length + 1), child]) {
        const body = await request(wire, fork, messages, { scripts })
        // The definitions are the parent's to the byte, cache marker and deferral included.
        assert.strictEqual(
          JSON.stringify(body.tools ?? (body.config as Json).tools),
          JSON.stringify(sent.tools ?? (sent.config as Json).tools)
        )
        const [before, after] = [items(sent), items(body)].map((list) => JSON.stringify(unmarked(list)))
        assert.isTrue(after!.startsWith(before!.slice(0, -1)), mode)
      }
      assert.strictEqual(everyLoad(sent).length > 0, mode !== "only")
    }
  })

  it("keeps each load at its own turn when a later run reuses call ids", async () => {
    const mixed = plan(wire, "mixed")
    // An earlier run loaded read_card directly; two later ones use the same ids for scripts.
    const first = directRun(wire)
    const second = [user("Now the title."), ...turn(wire, 1, RUN_JS, { code: "return 1" })]
    const third = [
      user("Now the tags."),
      ...turn(wire, 2, RUN_JS, { code: "return 2" }),
      ...turn(wire, 1, LOAD_SKILL, { name: "cards" }, { loaded: ["read_card", "edit_card"] })
    ]
    const direct = [...first, ...third]
    const all = [...first, ...second, ...third]
    const parts = (loads: ReadonlyMap<string, ReadonlyArray<string>>) =>
      scriptLoads([{ messages: first }, { messages: second, loads }, { messages: third, loads: new Map() }])
    const loaded = parts(new Map([[callId(wire, 1), ["edit_card"]]]))
    const none = parts(new Map())
    const before = await request(wire, mixed, first)
    for (const [messages, scripts, end] of [
      [direct, [], first.length + 5],
      [all, loaded, first.length + 3],
      // A record that loaded nothing doesn't hide the direct loads around it.
      [all, none, all.length]
    ] as const) {
      const steps = [first.length + 1, end, messages.length]
      let previous = before
      for (const step of steps) {
        const body = await request(wire, mixed, messages.slice(0, step), { scripts })
        const [old, now] = [items(previous), items(body)].map((list) => JSON.stringify(unmarked(list)))
        assert.isTrue(now!.startsWith(old!.slice(0, -1)), `rewritten at ${step}`)
        pairs(body)
        previous = body
      }
      // Each tool arrives once, at the turn that loaded it.
      const text = items(previous).map((item) => JSON.stringify(item))
      for (const name of ["read_card", "edit_card"]) {
        const mark = wire === anthropic ? `"tool_name":"${name}"` : `Definition of ${name}.`
        assert.strictEqual(text.join("").split(mark).length - 1, 1, name)
      }
      const reads = text.findIndex((t) =>
        t.includes(wire === anthropic ? '"tool_name":"read_card"' : "Definition of read_card.")
      )
      assert.isBelow(reads, items(before).length)
      if (wire !== wires[3]) {
        // The inspector finds them there too.
        const loading = requestLoading(mixed.offer, messages, { api: wire.api, offerTools: true, scripts })
        const { definitions } = captureRequestTools(previous, "request", loading, (value) => value).declarations
        const shown = Object.values(definitions).map((d) => JSON.parse(d) as { name: string; loadedBy?: string })
        assert.strictEqual(shown.find((d) => d.name === "read_card")?.loadedBy, LOAD_SKILL)
        assert.strictEqual(
          shown.find((d) => d.name === "edit_card")?.loadedBy,
          scripts === loaded ? RUN_JS : LOAD_SKILL
        )
      }
    }
    if (wire === responses) {
      const searches = items(await request(wire, mixed, all, { scripts: loaded })).filter(
        (item) => item.type === "tool_search_call"
      )
      assert.deepStrictEqual(
        searches.map((item) => item.call_id),
        ["rp_tool_load_call_1", "rp_tool_load_call_1_2"]
      )
    }
  })

  it("sends no definitions with a request that offers no tools", async () => {
    for (const mode of ["mixed", "only"] as const) {
      const planned = plan(wire, mode)
      assert.deepStrictEqual(declared(await request(wire, planned, scriptRun(wire), { offerTools: false })), [])
      const loading = requestLoading(planned.offer, directRun(wire), { api: wire.api, offerTools: false })
      // A dispatcher's definitions are part of its transcript, tools or not.
      assert.strictEqual(loading?.api, mode === "mixed" && planned.offer.dispatch ? "dispatcher" : undefined)
    }
  })
})

describe("controls", () => {
  const endings = [
    sendMessageDefinition,
    noReplyDefinition,
    finishPrepDefinition(true),
    finishPostDefinition,
    finishSidecarDefinition,
    finish
  ]

  it("keeps every ending and ask_user in the offer's order and says exactly those are native", () => {
    const { offer, javaScript } = plan(anthropic, "only", undefined, undefined, endings)
    const native = ["ask_user", ...names(endings)]
    assert.sameMembers([...native, RUN_JS, CALL_TOOL], [...NATIVE_TOOLS])
    assert.deepStrictEqual(names(offer.tools), [RUN_JS, ...native])
    assert.deepStrictEqual(javaScript!.controls, native)
    // Their definitions are the run's own, and the ones a snapshot selects are the same.
    for (const t of offer.tools.slice(1))
      assert.deepStrictEqual(t, definition([ask, ...endings].find((e) => e.name === t.name)!))
    assert.deepStrictEqual(
      names(offeredTools([...work, ...endings], [], javaScript, javaScript!.tool)),
      names(offer.tools)
    )
    assert.strictEqual(javaScript!.guidance, javaScriptOnlyGuidance(javaScriptCatalog({ tools: work }), native))
    for (const name of native) assert.include(javaScript!.guidance!, name)
  })

  it("adds none that the run doesn't have, for free text and computation alone", () => {
    const { offer, javaScript } = plan(chat, "only", javaScriptCatalog({ tools: [] }), [], [])
    assert.deepStrictEqual(names(offer.tools), [RUN_JS])
    for (const name of NATIVE_TOOLS) if (name !== RUN_JS) assert.notInclude(javaScript!.guidance!, name)
  })

  it("keeps a control native when loading would have deferred it, or a plugin registered it", () => {
    const own = tool("end_scene")
    const tools = [dice, own, { ...ask, deferred: true as const }]
    const base = assembled(responses, tools, [])
    assert.deepStrictEqual(names(base.direct), ["roll_dice", "end_scene"])
    const catalog = javaScriptCatalog({ tools, controls: [own.name] })
    const javaScript = freezeJavaScript({ mode: "only", catalog, ...base, controls: [own.name] })
    assert.deepStrictEqual(names(wireOffer({ ...base, javaScript }).tools), [RUN_JS, "end_scene", "ask_user"])
  })

  it("selects the frozen controls in their frozen order, whatever the app calls native by then", () => {
    const base = assembled(chat, work, [finish, sendMessageDefinition])
    const frozen = plan(chat, "only", undefined, undefined, [finish, sendMessageDefinition]).javaScript!
    assert.deepStrictEqual(frozen.controls, ["ask_user", FINISH_STAGE, "send_message"])
    // An app that has since made list_library native, and ask_user and send_message not.
    const older = { ...frozen, controls: ["list_library", FINISH_STAGE] }
    for (const [javaScript, controls] of [
      [frozen, frozen.controls],
      [older, older.controls]
    ] as const) {
      const reordered = { ...base, direct: base.direct.toReversed(), javaScript }
      for (const input of [{ ...base, javaScript }, reordered]) {
        const offer = wireOffer(input)
        assert.deepStrictEqual(names(offer.tools), [RUN_JS, ...controls])
        assert.deepStrictEqual([...offer.native!], [RUN_JS, ...controls])
      }
    }
  })

  it("agrees between a snapshot and its request when loading deferred ask_user", () => {
    const waiting = { ...ask, deferred: true as const }
    const tools = [waiting, ...work.filter((t) => t.name !== ask.name)]
    for (const wire of wires) {
      const { offer, javaScript } = plan(wire, "only", undefined, tools)
      // A snapshot keeps the run's plan order; the request has declarations after the endings.
      const all = [...tools, finish]
      for (const [direct, deferred] of [
        [all, []],
        [all.filter((t) => !t.deferred), all.filter((t) => t.deferred)]
      ] as const) {
        const kept = offeredTools(direct, deferred, javaScript, javaScript!.tool)
        assert.deepStrictEqual(kept.slice(1).map(definition), offer.tools.slice(1))
        assert.isTrue(kept.every((t) => !("deferred" in t)))
        // Read back from the snapshot, they select themselves.
        assert.deepStrictEqual(offeredTools(kept, [], javaScript, javaScript!.tool), kept)
      }
    }
    assert.isTrue(waiting.deferred)
  })

  it("refuses a control that scripts are offered too, in both modes", () => {
    const tools = [...work, tool("end_scene")]
    const base = assembled(chat, tools, [finish])
    for (const mode of ["mixed", "only"] as const) {
      const freeze = (catalog: ReturnType<typeof javaScriptCatalog>, controls = ["end_scene"]) =>
        freezeJavaScript({ mode, catalog, ...base, controls })
      assert.throws(() => freeze(javaScriptCatalog({ tools })), CatalogRefused, /"end_scene" can't be both/)
      // Also when this offer doesn't have it.
      assert.throws(() => freeze(javaScriptCatalog({ tools }), ["end_scene", "roll_dice"]), CatalogRefused)
      assert.include(freeze(javaScriptCatalog({ tools, controls: ["end_scene"] }))!.controls, "end_scene")
    }
  })

  it("refuses a work tool called run_js, and takes the frozen one back", () => {
    const other = tool(RUN_JS)
    for (const wire of wires)
      for (const mode of ["mixed", "only"] as const)
        for (const deferred of [{}, { deferred: true as const }]) {
          const base = assembled(wire, [...work, { ...other, ...deferred }], [finish])
          const catalog = javaScriptCatalog({ tools: work })
          assert.throws(() => freezeJavaScript({ mode, catalog, ...base }), CatalogRefused, /"run_js"/)
          const { javaScript, offer } = plan(wire, mode)
          assert.throws(() => wireOffer({ ...base, javaScript }), CatalogRefused, /"run_js"/)
          const resumed = JSON.parse(JSON.stringify(javaScript)) as FrozenJavaScript
          const again = wireOffer({ ...assembled(wire, work, [finish]), direct: offer.tools, javaScript: resumed })
          assert.deepStrictEqual(names(again.tools), names(offer.tools))
        }
    // Off leaves the name to today's rules.
    const base = assembled(chat, [...work, other], [finish])
    assert.isNull(freezeJavaScript({ mode: "off", catalog: javaScriptCatalog({ tools: work }), ...base }))
  })
})

it("refuses Only when a work tool would be left with no way to call it", () => {
  const catalog = javaScriptCatalog({ tools: work.filter((t) => t.name !== "edit_card") })
  for (const wire of wires) assert.throws(() => plan(wire, "only", catalog), CatalogRefused, /"edit_card"/)
  assert.isNotNull(plan(chat, "mixed", catalog).javaScript)
})

it("refuses fabricated direct calls in Only alone, alike for hidden, unknown and transport names", () => {
  const only = plan(chat, "only").offer
  for (const name of [RUN_JS, "ask_user", FINISH_STAGE]) assert.isUndefined(directRefusal(only, name))
  for (const name of ["roll_dice", "read_card", LOAD_SKILL, "never_existed", CALL_TOOL, "send_message"])
    assert.strictEqual(directRefusal(only, name), `Tool ${name} not found. Do all work through run_js.`)
  assert.isBelow(directRefusal(only, "x".repeat(10_000))!.length, 200)
  for (const mode of ["off", "mixed"] as const)
    assert.isUndefined(directRefusal(plan(chat, mode).offer, "never_existed"))
})

it("judges a fork's calls by its own tools, never by its parent's offer", () => {
  const waiting = [{ ...ask, deferred: true as const }, ...work.filter((t) => t.name !== ask.name)]
  for (const wire of wires)
    for (const mode of ["off", "mixed", "only"] as const) {
      const parent = plan(wire, mode, undefined, waiting)
      const { tools, deferred, dispatch } = parent.offer
      // What a Resume has: the parent's wire and frozen mode as JSON.
      const stored = JSON.parse(JSON.stringify({ parent: { tools, deferred, dispatch }, ...parent })) as Pick<
        Parameters<typeof forkOffer>[0],
        "parent" | "javaScript"
      >
      const live = { parent: parent.offer, javaScript: parent.javaScript }
      for (const { native, ...wireOf } of [live, stored].map((from) => forkOffer({ ...from, own: [dice] }))) {
        assert.strictEqual(JSON.stringify(wireOf), JSON.stringify({ tools, deferred, dispatch }))
        assert.deepStrictEqual(native, mode === "only" ? new Set([RUN_JS]) : null)
      }
      if (mode !== "only") continue
      const fork = forkOffer({ ...live, own: [dice] })
      assert.include(names(fork.tools), "ask_user")
      assert.isUndefined(directRefusal(fork, RUN_JS))
      for (const name of [FINISH_STAGE, "ask_user", "roll_dice"]) assert.isDefined(directRefusal(fork, name))
      const asks = forkOffer({ ...live, own: [dice, ask] })
      assert.isUndefined(directRefusal(asks, "ask_user"))
      // A fork of the fork goes by its own tools again.
      const nested = forkOffer({ parent: asks, javaScript: parent.javaScript, own: [dice] })
      assert.isDefined(directRefusal(nested, "ask_user"))
    }
})

it("keeps real loads for scripts and Resume in every mode, each at its first point", () => {
  const deferred = new Set(names(deferredTools))
  const history = [
    ...opening,
    ...turn(anthropic, 1, RUN_JS, { code: "…" }, { loaded: ["edit_card"] }),
    ...turn(anthropic, 2, LOAD_SKILL, { name: "cards" }, { loaded: ["read_card", "edit_card"] })
  ]
  // A script's own result can't claim a load; only the host's record does.
  assert.deepStrictEqual([...loadedTools(history.slice(0, 3), deferred)], [])
  assert.deepStrictEqual([...loadedTools(history, deferred)], ["read_card", "edit_card"])
  const loads = new Map([
    [callId(anthropic, 1), ["read_card"]],
    ["dropped_with_an_edited_step", ["edit_card"]]
  ])
  const scripts = scriptLoads([{ messages: history, loads }])
  assert.deepStrictEqual(scripts, [{ toolCallId: callId(anthropic, 1), occurrence: 0, names: ["read_card"] }])
  assert.deepStrictEqual([...loadedTools(history.slice(0, 3), deferred, scripts)], ["read_card"])
  const { offer } = plan(anthropic, "mixed")
  assert.deepStrictEqual(requestLoading(offer, history, { api: anthropic.api, offerTools: true, scripts })?.loads, [
    { toolCallId: callId(anthropic, 1), names: ["read_card"], loader: RUN_JS },
    { toolCallId: callId(anthropic, 2), names: ["edit_card"], loader: LOAD_SKILL }
  ])
  assert.deepStrictEqual(
    requestLoading(offer, history, { api: anthropic.api, offerTools: true })?.loads.map(({ toolCallId, names }) => ({
      toolCallId,
      names
    })),
    loadPoints(history, deferred)
  )
})

it("pairs a script's load with its own call only", () => {
  const deferred = new Set(names(deferredTools))
  const id = callId(responses, 1)
  const [call, result] = turn(responses, 1, RUN_JS, { code: "return 1" })
  const scripts = (occurrence: number): ScriptLoads => [{ toolCallId: id, occurrence, names: ["read_card"] }]
  // No call, or another tool's call, before the result.
  assert.deepStrictEqual([...loadedTools([result!], deferred, scripts(0))], [])
  const [other] = turn(responses, 1, "list_library", { card: "" })
  assert.deepStrictEqual([...loadedTools([other!, result!], deferred, scripts(0))], [])
  const twice = [call!, result!, call!, result!]
  const { offer } = plan(responses, "mixed")
  const points = (messages: ReadonlyArray<Message>, occurrence: number) =>
    requestLoading(offer, messages, { api: responses.api, offerTools: true, scripts: scripts(occurrence) })?.loads
  const point = { toolCallId: id, names: ["read_card"], loader: RUN_JS }
  assert.deepStrictEqual(points(twice, 0), [{ ...point, callsAfter: 1 }])
  assert.deepStrictEqual(points(twice, 1), [{ ...point, callsAfter: 0 }])
  assert.deepStrictEqual(points(twice, 2), [])
  // Responses sends only the first half of an id, so these two are one id on the wire.
  const half = (message: Message): Message =>
    message.role === "assistant"
      ? { ...message, content: message.content.map((p) => (p.type === "toolCall" ? { ...p, id: "call_1|fc_9" } : p)) }
      : { ...(message as Message & { role: "toolResult" }), toolCallId: "call_1|fc_9" }
  assert.deepStrictEqual(points([...twice.slice(0, 2), ...twice.slice(0, 2).map(half)], 0), [
    { ...point, callsAfter: 1 }
  ])
})

it("freezes the same bytes for a preview and its run", () => {
  for (const mode of ["mixed", "only"] as const)
    assert.strictEqual(JSON.stringify(plan(chat, mode)), JSON.stringify(plan(chat, mode)))
})
