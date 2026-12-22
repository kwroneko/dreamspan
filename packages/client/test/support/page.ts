// Finding, pressing and typing in what a jsdom test rendered, as a user names it.
import { act } from "react"

/** Lets reads, their renders and the settle delays (250–300 ms) finish. */
export const settle = (ms = 0) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))
export const text = () => document.body.textContent ?? ""
/** Until it shows: a deadline, not a delay. */
export const shows = async (check: () => unknown, what = String(check)) => {
  for (let i = 0; i < 150; i++) {
    if (check()) return
    await settle(10)
  }
  throw new Error(`Never came: ${what}\n${text()}`)
}

export const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find((one) => one.textContent?.trim() === name)
export const press = async (name: string, within?: ParentNode) => {
  const target = button(name, within)
  if (!target) throw new Error(`No button “${name}”\n${text()}`)
  await act(async () => target.click())
  await settle()
}
export const box = (label: string) => {
  const direct = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]:is(input, textarea)`)
  const named = [...document.querySelectorAll("label")].find((one) => one.textContent?.trim() === label)
  const found = direct ?? (named && (document.getElementById(named.htmlFor) as HTMLInputElement | null))
  if (!found) throw new Error(`No box “${label}”`)
  return found
}
export const type = async (label: string, value: string) => {
  const target = box(label)
  const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(target, value)
    target.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
