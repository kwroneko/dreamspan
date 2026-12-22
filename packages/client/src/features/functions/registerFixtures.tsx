// Puts the Test section in the function editor (testing.ts). register.ts calls this once `AppApi`
// has the test RPC.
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
