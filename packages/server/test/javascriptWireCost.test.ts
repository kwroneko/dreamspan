// What Mixed adds to a whole request on each wire, against the same request without JavaScript
// (spec/JAVASCRIPT.md §3 "Prompt budget"), with the app's own tool definitions and synthetic text.
import { foldState } from "@dreamspan/shared/state.ts"
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { type CatalogInput, javaScriptCatalog } from "../src/agent/javascript/catalog.ts"
import type { JavaScriptMode } from "../src/agent/javascript/wireOffer.ts"
import { builtinToolLoadingProfiles, splitOffer } from "../src/agent/toolLoading.ts"
import { type FrozenTool, frozenTool, type RolloutTool, severalMessageDefinition } from "../src/agent/tools.ts"
import { ExecutionRegistry, toolForKind } from "../src/execution.ts"
import { prepareTokenizer } from "../src/importer/tokenizer.ts"
import { directRun, finish, opening, plan, request, wires } from "./support/javascriptWire.ts"
import { installPluginToolDefinitions } from "./support/pluginToolDefinitions.ts"

/** USD per million tokens, input, cache read and cache write (pi-ai's catalog, 2026-12-22). */
const prices = async (): Promise<Record<string, { input: number; cacheRead: number; cacheWrite: number }>> => {
  const [a, o, g, d] = await Promise.all([
    import("@earendil-works/pi-ai/providers/anthropic.models").then((m) => m.ANTHROPIC_MODELS),
    import("@earendil-works/pi-ai/providers/openai.models").then((m) => m.OPENAI_MODELS),
    import("@earendil-works/pi-ai/providers/google.models").then((m) => m.GOOGLE_MODELS),
    import("@earendil-works/pi-ai/providers/deepseek.models").then((m) => m.DEEPSEEK_MODELS)
  ])
  return Object.fromEntries(Object.values({ ...a, ...o, ...g, ...d }).map((m) => [m.id, m.cost]))
}

it.live("adds at most 256 tokens to a whole Mixed request, whatever scripts have", () =>
  Effect.gen(function* () {
    const registry = yield* installPluginToolDefinitions
    const planned = registry.orchestrationModes.get("workshop")!.plan({ state: foldState([]), kind: "workshop" })
    const offered = planned.tools.flatMap((name) => toolForKind(registry, "workshop", name) ?? [])
    const split = splitOffer<RolloutTool<never>>({
      tools: offered as ReadonlyArray<RolloutTool<never>>,
      profile: builtinToolLoadingProfiles.find((p) => p.id === "workshop"),
      wire: { id: "any", supports: () => true, declaresDeferred: true },
      target: { kind: "synthetic", api: "synthetic", key: "synthetic" },
      loaders: () => [...registry.toolLoaders.list()] as ReadonlyArray<RolloutTool<never>>
    })
    const workshop = split.tools.map((t) => ({
      ...frozenTool(t),
      ...(split.deferred.has(t.id) ? { deferred: true as const } : {})
    }))
    const story = ["search_chat", "read_messages", "lookup_lore", "list_notes", "write_note", "edit_note", "roll_dice"]
      .flatMap((name) => toolForKind(registry, "rp", name) ?? [])
      .map(frozenTool)
    const check = { name: "check", description: "Check a roll.", parameters: { type: "object", properties: {} } }
    const extras: ReadonlyArray<readonly [string, Omit<CatalogInput, "tools">]> = [
      ["lib", {}],
      ["scratch", { scratch: true }],
      ["scratch, fn, images", { scratch: true, functions: [check], images: true }]
    ]
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<FrozenTool>, ReadonlyArray<FrozenTool>]> = [
      ["story stage", story, [finish]],
      ["workshop", workshop, [severalMessageDefinition as FrozenTool]]
    ]
    const rows = yield* Effect.promise(async () => {
      const cost = await prices()
      const rows = []
      for (const wire of wires) {
        const count = await prepareTokenizer(wire.encoding)
        for (const [label, tools, endings] of cases) {
          const history = label === "story stage" ? opening : directRun(wire)
          const size = async (mode: JavaScriptMode, extra: Omit<CatalogInput, "tools">) =>
            count(
              JSON.stringify(
                await request(wire, plan(wire, mode, javaScriptCatalog({ tools, ...extra }), tools, endings), history)
              )
            )
          const off = await size("off", {})
          const only = await size("only", {})
          for (const [has, extra] of extras) {
            const added = (await size("mixed", extra)) - off
            const price = cost[wire.model]
            rows.push({
              wire: wire.label,
              case: label,
              has,
              off,
              added,
              ...(has === "lib" ? { only } : {}),
              ...(price
                ? {
                    "USD/1k requests uncached": +((added * (price.cacheWrite || price.input)) / 1000).toFixed(3),
                    "USD/1k requests cached": +((added * price.cacheRead) / 1000).toFixed(4)
                  }
                : {})
            })
          }
        }
      }
      return rows
    })
    console.table(rows)
    for (const row of rows) assert.isAtMost(row.added, 256, JSON.stringify(row))
  }).pipe(Effect.provide(ExecutionRegistry.layer))
)
