import { afterEach, describe, expect, it } from "vitest"
import { isOpenRouterTarget } from "../src/openrouterRouting.ts"
import { isOpenRouterEndpoint } from "../src/providerDefinitions.ts"
import { isUnoRouterTarget } from "../src/unorouterRouting.ts"
import { parseUrl } from "../src/url.ts"

const originalCanParse = Object.getOwnPropertyDescriptor(URL, "canParse")
const originalParse = Object.getOwnPropertyDescriptor(URL, "parse")

afterEach(() => {
  if (originalCanParse) Object.defineProperty(URL, "canParse", originalCanParse)
  if (originalParse) Object.defineProperty(URL, "parse", originalParse)
})

describe("parseUrl", () => {
  it("parses valid URLs and returns null for invalid ones", () => {
    expect(parseUrl("https://openrouter.ai/api/v1")?.hostname).toBe("openrouter.ai")
    expect(parseUrl("/api/v1", "https://api.unorouter.com")?.href).toBe("https://api.unorouter.com/api/v1")
    expect(parseUrl("")).toBeNull()
    expect(parseUrl("not a url")).toBeNull()
  })

  it("works when URL.canParse and URL.parse are absent on older browsers", () => {
    Object.defineProperty(URL, "canParse", { value: undefined, configurable: true, writable: true })
    Object.defineProperty(URL, "parse", { value: undefined, configurable: true, writable: true })

    expect(parseUrl("https://openrouter.ai/api/v1")?.origin).toBe("https://openrouter.ai")
    expect(parseUrl("not a url")).toBeNull()
    expect(isOpenRouterEndpoint("https://openrouter.ai/api/v1")).toBe(true)
    expect(isOpenRouterEndpoint("not a url")).toBe(false)
    expect(isOpenRouterTarget({ baseUrl: "https://openrouter.ai/api/v1" })).toBe(true)
    expect(isOpenRouterTarget({ baseUrl: "https://example.com" })).toBe(false)
    expect(isUnoRouterTarget({ baseUrl: "https://api.unorouter.com/v1" })).toBe(true)
    expect(isUnoRouterTarget({ baseUrl: "not a url" })).toBe(false)
  })
})
