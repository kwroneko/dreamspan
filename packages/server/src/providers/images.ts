// Neither pi tool calls nor the providers' serialized calls contain media blocks. Treat the
// arguments and declarations as opaque even if they contain arrays of image-shaped objects.
const opaque = (node: object, key: string) =>
  key === "tools" ||
  key === "toolsAdded" ||
  key === "details" ||
  key === "nestedCalls" ||
  key === "arguments" ||
  key === "functionCall" ||
  key === "function_call" ||
  key === "tool_calls" ||
  (key === "input" && "type" in node && node.type === "tool_use")

const isImage = (node: unknown) =>
  !!node &&
  typeof node === "object" &&
  (("type" in node && ["image", "image_url", "input_image"].includes(String(node.type))) ||
    "inlineData" in node ||
    "inline_data" in node)

/** Image blocks in the final wire body, including Chat Completions payload overrides. */
export const hasImageBlocks = (node: unknown): boolean => {
  if (!node || typeof node !== "object") return false
  if (isImage(node)) return true
  return Object.entries(node).some(([key, value]) => !opaque(node, key) && hasImageBlocks(value))
}

/** Cap actual image blocks after all payload overrides, newest first, on every request. */
export const limitImages = <A>(value: A, maximum: number): A => {
  let left = Math.max(0, Math.floor(maximum))
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node))
      return node
        .slice()
        .reverse()
        .flatMap((item) => {
          if (isImage(item) && left-- <= 0) return []
          return [visit(item)]
        })
        .reverse()
    if (
      node &&
      typeof node === "object" &&
      (Object.getPrototypeOf(node) === Object.prototype || Object.getPrototypeOf(node) === null)
    )
      return {
        ...node,
        ...Object.fromEntries(
          Object.entries(node)
            .reverse()
            .map(([key, v]) => [key, opaque(node, key) ? v : visit(v)])
            .reverse()
        )
      }
    return node
  }
  return visit(value) as A
}
