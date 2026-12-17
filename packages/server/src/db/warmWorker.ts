// Test-only reusable worker host: runs one writer or reader layer per MessageChannel bind
// inside an already-warm V8 worker thread, keeping real worker_threads RPC & fresh SQLite DBs
// without paying V8 isolate cold-start 3,500+ times per test run. Never used in production.
import { parentPort, type MessagePort } from "node:worker_threads"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { WorkerError, WorkerRunner } from "effect/workers"

const messagePortRunner = (port: MessagePort, onClose: () => void): Layer.Layer<WorkerRunner.WorkerRunnerPlatform> =>
  Layer.succeed(WorkerRunner.WorkerRunnerPlatform)({
    start() {
      return Effect.succeed({
        send: (_portId, message, transfers) =>
          Effect.sync(() => {
            port.postMessage([1, message], transfers as never)
          }),
        sendUnsafe: (_portId, message, transfers) => {
          port.postMessage([1, message], transfers as never)
        },
        run: (handler) =>
          Effect.scopedWith(
            Effect.fnUntraced(function* (scope) {
              const closeLatch = Deferred.makeUnsafe<void, WorkerError.WorkerError>()
              const trackFiber = Fiber.runIn(scope)
              const services = yield* Effect.context<never>()
              const runFork = Effect.runForkWith(services)
              const onExit = (exit: Exit.Exit<unknown, unknown>) => {
                if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
                  runFork(Effect.logError("unhandled error in warm worker", exit.cause))
                }
              }
              const onMessage = (message: readonly [number, unknown?]) => {
                if (message[0] === 0) {
                  const result = handler(0, message[1] as never)
                  if (Effect.isEffect(result)) {
                    const fiber = runFork(result as unknown as Effect.Effect<void, unknown, never>)
                    fiber.addObserver(onExit)
                    trackFiber(fiber)
                  }
                } else {
                  Deferred.doneUnsafe(closeLatch, Exit.void)
                  onClose()
                }
              }
              const onMessageError = (cause: unknown) => {
                Deferred.doneUnsafe(
                  closeLatch,
                  Exit.fail(
                    new WorkerError.WorkerError({
                      reason: new WorkerError.WorkerReceiveError({
                        message: "received messageerror event",
                        cause
                      })
                    })
                  )
                )
              }
              const onError = (cause: unknown) => {
                Deferred.doneUnsafe(
                  closeLatch,
                  Exit.fail(
                    new WorkerError.WorkerError({
                      reason: new WorkerError.WorkerReceiveError({
                        message: "received error event",
                        cause
                      })
                    })
                  )
                )
              }
              port.on("message", onMessage)
              port.on("messageerror", onMessageError)
              port.on("error", onError)
              yield* Scope.addFinalizer(
                scope,
                Effect.sync(() => {
                  port.off("message", onMessage)
                  port.off("messageerror", onMessageError)
                  port.off("error", onError)
                })
              )
              port.postMessage([0])
              return yield* Deferred.await(closeLatch)
            })
          )
      })
    }
  })

/** Serves sequential test DB bindings over MessagePort on this already-warm Worker thread. */
export const runWarmWorker = <D>(
  serve: (data: D, runner: Layer.Layer<WorkerRunner.WorkerRunnerPlatform>) => Effect.Effect<void, unknown>
) => {
  parentPort!.on("message", ({ port, data }: { readonly port: MessagePort; readonly data: D }) => {
    const stop = Deferred.makeUnsafe<void>()
    const program = Effect.raceFirst(
      serve(
        data,
        messagePortRunner(port, () => Deferred.doneUnsafe(stop, Exit.void))
      ),
      Deferred.await(stop)
    )
    void Effect.runPromise(program).then(
      () => {
        port.close()
        parentPort!.postMessage({ released: true })
      },
      (error) => {
        port.close()
        parentPort!.postMessage({ released: true, error: String(error) })
      }
    )
  })
}
