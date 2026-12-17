import type { Locator, Page } from "@playwright/test"

export async function presetPage(editor: Page | Locator, page: string, section?: string) {
  await editor.getByRole("tablist", { name: "Preset sections" }).getByRole("tab", { name: page, exact: true }).click()
  if (section)
    await editor
      .getByRole("navigation", { name: page + " settings" })
      .getByRole("button", { name: section, exact: true })
      .click()
}
