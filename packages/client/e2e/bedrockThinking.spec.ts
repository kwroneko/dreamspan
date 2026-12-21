import { expect, test } from "@playwright/test"
import { Effect } from "effect"
import type { ServerResponse } from "node:http"
import { encodeEventStreamMessage } from "../../server/src/providers/bedrock.ts"
import { startMockProvider } from "../../server/test/support/mockProvider.ts"
import { AUTO_OPEN } from "../src/features/chat/autoOpen.ts"
import { asUser } from "./support/rpc.ts"
import { ADMIN, apiLogin, serverPerFile, withAdmin } from "./support/server.ts"

const server = serverPerFile(withAdmin)

test("Bedrock shows thinking before a delayed summary, streams it and then streams the reply", async ({ page }) => {
  const modelKey = "us.anthropic.claude-sonnet-5-6"
  const response = Promise.withResolvers<ServerResponse>()
  const provider = await startMockProvider((req, res) => {
    if (!req.path.endsWith("/invoke-with-response-stream")) return void res.writeHead(404).end()
    res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" })
    response.resolve(res)
  })
  try {
    await apiLogin(page.request, server(), ADMIN.handle, ADMIN.password)
    const chat = await asUser(server(), ADMIN.handle, ADMIN.password, (api) =>
      Effect.gen(function* () {
        yield* api.SetDisplayPrefs({ prefs: { reasoning: "expanded" } })
        const connection = yield* api.CreateConnection({
          provider: "anthropic-bedrock",
          kind: "anthropic-bedrock",
          apiKey: "synthetic-key",
          settings: {
            name: "Synthetic Bedrock",
            baseUrl: provider.url,
            compat: {},
            cacheTtlS: null,
            maxConcurrent: null,
            presetOverrideRefId: null
          }
        })
        const model = yield* api.AddUserModel({
          connectionId: connection.id,
          key: modelKey,
          overrides: { reasoning: true, settings: { samplers: { reasoning_effort: "high" } } }
        })
        yield* api.SetGenerationDefaults({
          defaults: { model: { connection: connection.id, model: model.id }, preset: null }
        })
        const chat = yield* api.CreateChat({ title: "Delayed thinking" })
        yield* api.SendMessage({ chatId: chat.id, parentSlotId: null, branch: false, content: "Can we cross?" })
        return chat
      })
    )
    await page.goto(`${server().url}/chats/${chat.id}`)
    await page
      .getByRole("button", { name: /^(Reply$|Generate(?! another))/ })
      .last()
      .click()
    const reply = page.getByRole("article").last()
    const region = reply.getByRole("region", { name: "Reasoning" })
    const res = await response.promise
    const send = (event: object) => {
      const bytes = Buffer.from(JSON.stringify(event)).toString("base64")
      res.write(
        encodeEventStreamMessage(
          { ":event-type": "chunk", ":message-type": "event" },
          Buffer.from(JSON.stringify({ bytes }))
        )
      )
    }
    send({
      type: "message_start",
      message: {
        id: "msg_sonnet",
        role: "assistant",
        model: modelKey,
        content: [],
        usage: { input_tokens: 12, output_tokens: 1 }
      }
    })
    send({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } })
    await expect(reply.getByText("Thinking…", { exact: true })).toBeVisible()
    await page.reload()
    await expect(reply.getByText("Thinking…", { exact: true })).toBeVisible()
    await page.waitForTimeout(AUTO_OPEN.afterMs + 100)
    await expect(reply.locator("[data-reasoning-panel]")).toHaveCount(0)
    // Each assertion gates the next frame, so buffering until the signature or reply fails.
    send({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Check the tide." } })
    await expect(region).toHaveText("Check the tide.")
    await expect(reply.getByText("Writing…", { exact: true })).toHaveCount(0)
    send({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: " Then the wind." } })
    await expect(region).toHaveText("Check the tide. Then the wind.")
    send({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "opaque" } })
    send({ type: "content_block_stop", index: 0 })
    send({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } })
    send({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "The tide" } })
    await expect(reply.locator("[data-reply-text]")).toHaveText("The tide")
    send({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: " is out." } })
    send({ type: "content_block_stop", index: 1 })
    send({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } })
    send({ type: "message_stop" })
    res.end()
    await expect(reply.locator("[data-reply-text]")).toHaveText("The tide is out.")
    await expect(region).toBeHidden()
    await reply.getByRole("button", { name: /^Reasoning/ }).click()
    await expect(region).toHaveText("Check the tide. Then the wind.")
    expect(provider.requests().at(-1)?.body?.thinking).toMatchObject({ type: "adaptive", display: "summarized" })
  } finally {
    await provider.close()
  }
})
