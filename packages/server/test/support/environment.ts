// Direct service tests use the same scrub before importing any provider modules.
import { afterAll } from "vitest"
import { scrubProviderEnvironment } from "../../src/providerEnvironment.ts"
import { cleanupTempDirs } from "./tempDirCleanup.ts"

scrubProviderEnvironment()
// Registered per test file (even with isolate: false) so temporary dirs are cleaned before each file reports done.
afterAll(() => cleanupTempDirs(globalThis))
