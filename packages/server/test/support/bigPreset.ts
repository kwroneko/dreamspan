// A synthetic SillyTavern chat-completion preset of about `bytes`: many prompts with long
// text and as many regex scripts, written as ST writes them (pretty-printed, every field).

const paragraph =
  'The narrator describes the scene in rich detail, "quoting" speech and keeping {{char}} in character.\n' +
  "Avoid repeating {{user}}'s actions. — é ü 日本語\n"

export const bigPreset = (bytes: number) => {
  const prompts: Array<object> = []
  const order: Array<object> = []
  const scripts: Array<object> = []
  let size = 0
  for (let i = 0; size < bytes; i++) {
    const content = paragraph.repeat(40 + (i % 60))
    prompts.push({
      identifier: `p${i}`,
      name: `Prompt ${i}`,
      role: "system",
      content,
      system_prompt: false,
      marker: false,
      injection_position: 0,
      injection_depth: 4,
      injection_order: 100,
      forbid_overrides: false
    })
    order.push({ identifier: `p${i}`, enabled: i % 2 === 0 })
    scripts.push({
      id: `r${i}`,
      scriptName: `Script ${i}`,
      findRegex: `/\\b(word${i}|other)\\s+(\\w+)/gi`,
      replaceString: paragraph.repeat(5),
      trimStrings: [],
      placement: [1, 2],
      disabled: false,
      markdownOnly: false,
      promptOnly: true,
      runOnEdit: true,
      substituteRegex: 0,
      minDepth: null,
      maxDepth: null
    })
    // Bytes as written: the pretty-printing, the escapes and the multi-byte characters.
    size += content.length * 1.15 + 1500
  }
  const text = JSON.stringify(
    {
      temperature: 1,
      openai_max_context: 100000,
      prompts,
      prompt_order: [{ character_id: 100001, order }],
      extensions: { regex_scripts: scripts }
    },
    null,
    2
  )
  return { text, prompts: prompts.length, scripts: scripts.length }
}
