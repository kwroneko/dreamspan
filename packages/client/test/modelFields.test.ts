// The model form's fields by name (modelmassedit1): which fields an edit touched, what many
// models share, a copy's fields, and the patches Edit N… saves, within each model's limits.
import type { Model, ModelId } from "@dreamspan/shared/providers.ts"
import { expect, it } from "vitest"
import { commonOf, copyFields, fieldsChanged, fieldsSet, massPatches } from "../src/features/connections/modelFields.ts"
import { afterSave, draftOf } from "../src/features/connections/modelForm.ts"
import { wireApiSelectOptions } from "../src/features/connections/ModelSettingsEditor.tsx"

const model = (id: string, overrides: Model["overrides"]) => ({ id: id as ModelId, overrides }) as unknown as Model

it("an edit ticks the fields it touched, typed text included", () => {
  const before = draftOf({}, 0)
  expect(
    fieldsChanged(before, {
      ...before,
      settings: { samplers: { temperature: 0.5 }, thinkingDisplay: "omitted" },
      reasoning: "no"
    })
  ).toEqual(["reasoning", "thinkingDisplay", "temperature"])
  expect(fieldsChanged(before, { ...before, drafts: { "overrides.maxImages": "x" } })).toEqual(["maxImages"])
  expect(fieldsChanged(before, { ...before, context: "abc" })).toEqual(["context"])
  expect(fieldsChanged(before, { ...before, rows: { "settings.routing": [{ name: "sort", value: "" }] } })).toEqual([
    "routing"
  ])
})

it("what many models share, and how they differ", () => {
  const { draft, mixed } = commonOf([
    model("a", { vision: true, settings: { samplers: { temperature: 0.2 } } }),
    model("b", { vision: true }),
    model("c", { vision: true })
  ])
  expect(draft.vision).toBe("yes")
  expect(draft.settings).toEqual({})
  expect(mixed.temperature).toBe("not set on 2, 0.2 on 1")
  expect(mixed.vision).toBeUndefined()
})

it("compares bulk settings by value, preserving array order and explicit nulls", () => {
  const sampling = { top_k: 30, min_p: 0.1, extra: [1, { b: 2, a: null }] }
  const a = model("a", { sampling })
  const same = model("b", { sampling: { extra: [1, { a: null, b: 2 }], min_p: 0.1, top_k: 30 } })
  const { draft, mixed } = commonOf([a, same])
  expect(mixed.sampling).toBeUndefined()
  expect(
    massPatches(draft, ["sampling"], [{ id: a.id, limits: { context: 8192, maxOutput: 4096 } }])[0]?.values
  ).toEqual({ sampling })
  for (const other of [
    { ...sampling, extra: [{ b: 2, a: null }, 1] },
    { ...sampling, extra: [1, { b: 2 }] }
  ]) {
    expect(commonOf([a, model("b", { sampling: other })]).mixed.sampling).toBeDefined()
  }
})

it("a copy fills and names every field the source sets", () => {
  const source = { reasoning: false, settings: { samplers: { temperature: 0.4 }, stop: ["END"] }, name: "Source" }
  const fields = fieldsSet(source)
  expect(fields).toEqual(["reasoning", "stop", "temperature"])
  const copied = copyFields(draftOf({}, 0), source, fields)
  expect(copied.reasoning).toBe("no")
  expect(copied.settings).toEqual({ samplers: { temperature: 0.4 }, stop: ["END"] })
  expect(copied.name).toBe("")
})

it("patches carry only the ticked paths, each model within its limits", () => {
  const values = {
    ...draftOf({}, 0),
    settings: { samplers: { temperature: 0.7, top_p: 0.5, openai_max_context: 64_000, openai_max_tokens: 9000 } }
  }
  const patches = massPatches(
    values,
    ["temperature", "openai_max_context", "openai_max_tokens"],
    [
      { id: "small" as ModelId, limits: { context: 32_000, maxOutput: 4000 } },
      { id: "big" as ModelId, limits: { context: 200_000, maxOutput: 16_000 } },
      { id: "big2" as ModelId, limits: { context: 200_000, maxOutput: 16_000 } }
    ]
  )
  expect(patches).toEqual([
    {
      modelIds: ["small"],
      paths: [
        ["settings", "samplers", "temperature"],
        ["settings", "samplers", "openai_max_context"],
        ["settings", "samplers", "openai_max_tokens"]
      ],
      values: { settings: { samplers: { temperature: 0.7, openai_max_tokens: 4000 } } }
    },
    {
      modelIds: ["big", "big2"],
      paths: [
        ["settings", "samplers", "temperature"],
        ["settings", "samplers", "openai_max_context"],
        ["settings", "samplers", "openai_max_tokens"]
      ],
      values: { settings: { samplers: { temperature: 0.7, openai_max_context: 64_000, openai_max_tokens: 9000 } } }
    }
  ])
})

// Review of 7e301b2d9 (1): text typed while Save is on its way isn't the saved text's to clear.
it("a Save clears the typed text it saved, and keeps what was typed while it was on its way", () => {
  const submitted = { ...draftOf({ name: "Renamed" }, 1), drafts: { "settings.samplers.temperature": "0.70" } }
  const since = {
    ...submitted,
    drafts: { ...submitted.drafts, "settings.context_target": "12.5" },
    rows: { "settings.stop": [{ name: "", value: "END" }] }
  }
  expect(JSON.parse(afterSave(submitted, 2)(JSON.stringify(submitted)))).toMatchObject({
    rowVersion: 2,
    drafts: {},
    rows: {}
  })
  expect(JSON.parse(afterSave(submitted, 2)(JSON.stringify(since)))).toMatchObject({
    rowVersion: 2,
    drafts: { "settings.context_target": "12.5" },
    rows: { "settings.stop": [{ name: "", value: "END" }] }
  })
})

it("shows Gemini API wire options and Auto labels for UnoRouter and InferHub, respecting custom baseUrls and catalog endpoints", () => {
  const unoDirect = wireApiSelectOptions({
    wires: [{ provider: "unorouter", kind: "unorouter", api: "openai-completions", baseUrl: null }],
    one: { key: "gemini-4-neon", upstream: { supportedEndpoints: ["gemini", "openai"] } },
    rawWire: undefined
  })!
  expect(unoDirect.currentWire).toBe("auto")
  expect(unoDirect.items[0]?.label).toBe("Auto (Gemini API)")
  expect(unoDirect.items.map((item) => item.value)).toContain("google-generative-ai")

  const unoOpenAiOnly = wireApiSelectOptions({
    wires: [
      {
        provider: "unorouter",
        kind: "unorouter",
        api: "openai-completions",
        baseUrl: "https://api.unorouter.com/v1"
      }
    ],
    one: { key: "or-gemini-4-neon", upstream: { supportedEndpoints: ["openai"] } },
    rawWire: undefined
  })!
  expect(unoOpenAiOnly.items[0]?.label).toBe("Auto (Chat Completions)")
  expect(unoOpenAiOnly.items.map((item) => item.value)).toContain("google-generative-ai")

  const unoCustomProxy = wireApiSelectOptions({
    wires: [
      {
        provider: "unorouter",
        kind: "unorouter",
        api: "openai-completions",
        baseUrl: "https://proxy.example.com/v1"
      }
    ],
    one: { key: "gemini-4-neon", upstream: { supportedEndpoints: ["gemini", "openai"] } },
    rawWire: "google-generative-ai"
  })!
  expect(unoCustomProxy.currentWire).toBe("google-generative-ai")
  expect(unoCustomProxy.items[0]?.label).toBe("Auto (Chat Completions)")

  const inferHub = wireApiSelectOptions({
    wires: [{ provider: "inferhub", kind: "inferhub", api: "openai-completions", baseUrl: null }],
    one: { key: "ag/gemini-4-hydrogen", upstream: {} },
    rawWire: undefined
  })!
  expect(inferHub.items[0]?.label).toBe("Auto (Gemini API)")
  expect(inferHub.items.map((item) => item.value)).toContain("google-generative-ai")

  const openRouter = wireApiSelectOptions({
    wires: [{ provider: "openrouter", kind: "openrouter", api: "openai-completions", baseUrl: null }],
    one: { key: "google/gemini-4-neon", upstream: {} },
    rawWire: undefined
  })!
  expect(openRouter.items.map((item) => item.value)).not.toContain("google-generative-ai")

  const naga = wireApiSelectOptions({
    wires: [{ provider: "naga", kind: "naga", api: "openai-completions", baseUrl: null }],
    one: { key: "google/gemini-4-neon", upstream: {} },
    rawWire: undefined
  })!
  expect(naga.items.map((item) => item.value)).not.toContain("google-generative-ai")
})
