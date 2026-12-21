import { assert, it } from "vitest"
import { selectLive, suite } from "../workshopEval/run.ts"

it.skipIf(process.env.RP_WORKSHOP_EVAL_LIVE !== "1")(
  "compares synthetic Workshop behavior across explicitly configured providers",
  async () => {
    const { available, missing } = selectLive(process.env)
    process.stdout.write(JSON.stringify({ missing }) + "\n")
    let errors = 0
    for (const target of available) {
      const report = await suite(target)
      process.stdout.write(JSON.stringify(report) + "\n")
      errors += report.errors
    }
    assert.equal(errors, 0, "Provider or evaluation failure. See the per-task statuses.")
  },
  4_500_000
)
