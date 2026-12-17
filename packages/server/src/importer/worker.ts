import { workerData } from "node:worker_threads"
import { serverLogs } from "../serverLogs.ts"
// Format worker bootstrap: every worker installs the same scoped built-ins and plugins.
import { NodeRuntime, NodeWorkerRunner } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { RpcServer } from "effect/rpc"
import type { WorkerRunner } from "effect/workers"
import { runWarmWorker } from "../db/warmWorker.ts"
import * as Importers from "./importers.ts"
import * as Exporters from "./exporters.ts"
import { FormatOps } from "./ops.ts"
import { handlers } from "./workerHandlers.ts"

// A defect answers its request without killing the worker protocol.
const serveFormats = (_data: unknown, runner: Layer.Layer<WorkerRunner.WorkerRunnerPlatform>) =>
  RpcServer.layer(FormatOps, { concurrency: 1, disableFatalDefects: true }).pipe(
    Layer.provide(handlers),
    Layer.provide([Importers.layer, Exporters.layer]),
    Layer.provide(RpcServer.layerProtocolWorkerRunner),
    Layer.provide(runner),
    Layer.launch,
    Effect.tapCause((cause) => Effect.logError("Format worker stopped", cause)),
    Effect.provide(serverLogs)
  )

if ((workerData as { readonly warmPool?: boolean } | null)?.warmPool) runWarmWorker(serveFormats)
else NodeRuntime.runMain(serveFormats(null, NodeWorkerRunner.layer), { disableErrorReporting: true })
