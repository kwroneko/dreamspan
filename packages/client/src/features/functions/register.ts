// Stored functions' registered parts (spec/JAVASCRIPT.md §9): the library in Settings → Assistant
// tools, and the editor's Test section. The buttons beside Tool calls are placed by those settings.
import { AppApi } from "@dreamspan/shared/api.ts"
import type { FunctionTestRequest, FunctionTestResult } from "@dreamspan/shared/functionTestApi.ts"
import type { Effect } from "effect"
import { assistantToolsSections } from "../assistantTools/index.tsx"
import type { RunFunctionTest } from "./fixtures.ts"
import { FunctionLibrarySection } from "./index.tsx"
import { registerFunctionFixtures } from "./registerFixtures.tsx"

const TEST = "RunFunctionTest"

/** Typed here because `AppApi` has the call only once `FunctionTestApi` is merged into it. */
const runTest: RunFunctionTest = (client, request) =>
  (client as unknown as (tag: typeof TEST, request: FunctionTestRequest) => Effect.Effect<FunctionTestResult, unknown>)(
    TEST,
    request
  )

/** The Test section, where the app's API can run one: without the call, its button could only fail. */
export const registerFunctionTests = (calls: Pick<ReadonlyMap<string, unknown>, "has"> = AppApi.requests) =>
  calls.has(TEST) ? [registerFunctionFixtures(runTest)] : []

export const register = () => [
  assistantToolsSections.register({ id: "function-library", order: 40, component: FunctionLibrarySection }),
  ...registerFunctionTests()
]
