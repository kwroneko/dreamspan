import assert from "node:assert/strict"
import { createServer } from "node:http"
import { existsSync } from "node:fs"

export const reply = "The lighthouse blinks twice."
export const prompt = "What signal do you see?"
export const description = "A keeper at the violet lighthouse."
export let sawStory = false

// Separate Linux test process. Drive the unmodified provider transport over TCP.
export const model = createServer(async (req, res) => {
  assert.equal(req.method, "POST")
  assert.equal(req.url, "/v1/chat/completions")
  assert.equal(req.headers.authorization, "Bearer android-fixture-only")
  assert.ok(existsSync("../streaming"))
  let body = ""
  for await (const chunk of req) body += chunk
  const { model, stream, messages } = JSON.parse(body)
  assert.equal(model, "spike-model")
  assert.equal(stream, true)
  const text = JSON.stringify(messages)
  sawStory = text.includes(description) && text.includes(prompt)
  res.writeHead(200, { "content-type": "text/event-stream" })
  for (const content of ["The lighthouse ", "blinks twice.", null]) {
    const event = {
      id: "spike",
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: content ? null : "stop" }]
    }
    res.write("data: " + JSON.stringify(event) + "\n\n")
  }
  res.end("data: [DONE]\n\n")
})
