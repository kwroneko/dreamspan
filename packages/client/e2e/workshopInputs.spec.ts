import { expect, test } from "@playwright/test"
import { Effect } from "effect"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"
import { startWorkshopProvider } from "./support/workshopProvider.ts"

const server = serverPerFile(withAdmin)

test("steer, reconnect and answer an editable choice in a Workshop", async ({ page }) => {
  const provider = await startWorkshopProvider({
    calls: [{ name: "ask_user", arguments: { question: "Which sky?", choices: ["Blue", "Green"] } }],
    answer: "The sky is ready."
  })
  try {
    const chat = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
      Effect.gen(function* () {
        const connection = yield* api.CreateConnection({
          kind: "openai-chat",
          settings: {
            name: "Synthetic",
            baseUrl: provider.baseUrl,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          }
        })
        const model = yield* api.AddUserModel({ connectionId: connection.id, key: "workshop-small", overrides: {} })
        yield* api.SetGenerationDefaults({
          defaults: { model: { connection: connection.id, model: model.id }, preset: null }
        })
        return yield* api.CreateWorkshop({})
      })
    )
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`${server().url}/chats/${chat.id}`)
    const composer = page.getByLabel("Message", { exact: true })
    await composer.fill("Draw a sky")
    await page.getByRole("button", { name: /^Send( as .+)?$/ }).click()
    const question = page.getByRole("group", { name: "Assistant question" })
    await expect(question).toContainText("Which sky?")
    await composer.fill("Keep the moon")
    await page.getByRole("button", { name: "Steer now" }).click()
    await expect(page.getByText("Waiting for the next model request")).toBeVisible()
    await page.reload()
    await expect(question).toBeVisible()
    await expect(page.getByText("Keep the moon", { exact: true })).toBeVisible()
    await question.getByRole("button", { name: "Blue" }).click()
    const answer = question.getByLabel("Your answer")
    await expect(answer).toHaveValue("Blue")
    await answer.fill("Blue with clouds")
    await question.getByRole("button", { name: "Send answer" }).click()
    await expect(page.getByText("The sky is ready.", { exact: true })).toBeVisible()
    const messages = JSON.stringify(provider.bodies.at(-1)?.messages)
    expect(messages).toContain("Keep the moon")
    expect(messages).toContain("Blue with clouds")
    await expect(page.getByText("Waiting for the next model request")).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  } finally {
    await provider.stop()
  }
})
