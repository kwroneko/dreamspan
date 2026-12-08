import { describe, expect, it } from "vitest"
import { isElementVisible } from "../src/visible.ts"

describe("isElementVisible", () => {
  it("delegates to checkVisibility when available", () => {
    const visible = { isConnected: true, checkVisibility: () => true } as unknown as Element
    const hidden = { isConnected: true, checkVisibility: () => false } as unknown as Element
    expect(isElementVisible(visible)).toBe(true)
    expect(isElementVisible(hidden)).toBe(false)
    expect(isElementVisible(null)).toBe(false)
  })

  it("falls back when checkVisibility is absent on older browsers", () => {
    const shown = { isConnected: true, getClientRects: () => [{ width: 10, height: 10 }] } as unknown as Element
    const empty = { isConnected: true, getClientRects: () => [] } as unknown as Element
    const detached = { isConnected: false, getClientRects: () => [{ width: 10, height: 10 }] } as unknown as Element
    expect(isElementVisible(shown)).toBe(true)
    expect(isElementVisible(empty)).toBe(false)
    expect(isElementVisible(detached)).toBe(false)
  })
})
