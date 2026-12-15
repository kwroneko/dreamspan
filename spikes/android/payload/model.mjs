// Only the provider transport is synthetic. The OpenAI client must actually
// submit the assembled story and decode the SSE response.
export const baseUrl = "https://spike.invalid/v1"
export const reply = "The lighthouse blinks twice."
export const prompt = "What signal do you see?"
export const description = "A keeper at the violet lighthouse."
export let sawStory = false

export async function syntheticFetch(input, init) {
  const request = new Request(input, init)
  if (request.url !== baseUrl + "/chat/completions" || request.method !== "POST") {
    throw Error("Only synthetic chat completions are available")
  }
  const { model, stream, messages } = await request.json()
  if (model !== "spike-model" || !stream) throw Error("Expected the streaming fixture model")
  const text = JSON.stringify(messages)
  sawStory = text.includes(description) && text.includes(prompt)
  const chunks = ["The lighthouse ", "blinks twice.", null].map((content) => ({
    id: "spike",
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: content ? null : "stop" }]
  }))
  return new Response(chunks.map((c) => "data: " + JSON.stringify(c) + "\n\n").join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" }
  })
}
