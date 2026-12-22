// Stored functions' registered parts (spec/JAVASCRIPT.md §9): the library in Settings → Assistant
// tools, and the editor's Test section. The buttons beside Tool calls are placed by those settings.
import { assistantToolsSections } from "../assistantTools/index.tsx"
import { FunctionLibrarySection } from "./index.tsx"
import { registerFunctionFixtures } from "./registerFixtures.tsx"

/** The Test section, over the app's own connection. */
export const registerFunctionTests = () =>
  registerFunctionFixtures((client, request) => client("RunFunctionTest", request))

export const register = () => [
  assistantToolsSections.register({ id: "function-library", order: 40, component: FunctionLibrarySection }),
  registerFunctionTests()
]
