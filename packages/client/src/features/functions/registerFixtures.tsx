// Puts the Test section in the function editor (testing.ts). Nothing calls this yet: the server
// has no handler for the test RPC. Once `AppApi` has it, the app registers it with
//   registerFunctionFixtures((client, request) => client("RunFunctionTest", request))
import { lazy, Suspense } from "react"
import { Loading } from "../../ui/Spinner.tsx"
import type { RunFunctionTest } from "./fixtures.ts"
import { type FunctionTestProps, functionTests } from "./testing.ts"

const Fixtures = lazy(() => import("./FunctionFixtures.tsx").then((module) => ({ default: module.FunctionFixtures })))

/** Returns what takes it out again. */
export const registerFunctionFixtures = (runTest: RunFunctionTest) =>
  functionTests.register({
    id: "functions.fixture",
    order: 10,
    component: (props: FunctionTestProps) => (
      <Suspense fallback={<Loading label="Loading…" />}>
        <Fixtures {...props} runTest={runTest} />
      </Suspense>
    )
  })
