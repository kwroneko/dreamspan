// Client WebSocket RPC protocol with WAN-tolerant keepalive. Effect's built-in
// `RpcClient.layerProtocolSocket` hardcodes a 5-second ping/pong timeout that ignores
// non-Pong frames and background-tab throttling, causing false disconnects on
// intercontinental, Tailscale/DERP, or congested links.
import { Cause, Effect, identity, Latch, Layer, Option, Result, Schedule, Scope } from "effect"
import { RpcClient, RpcClientError, RpcMessage, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"
import { clearPendingRequests, requestEnded, requestStarted } from "./rpcTimings.ts"

// Tab-wide liveness counters for slow composer reports. Never store frame contents.
export const rpcActivity = { opens: 0, frames: 0, requests: 0 }

const DEFAULT_PING_INTERVAL_MS = 15_000
const DEFAULT_PING_TIMEOUT_MS = 30_000
const DEFAULT_DRIFT_THRESHOLD_MS = 5_000

const defaultRetryPolicy = Schedule.min([Schedule.exponential(500, 1.5), Schedule.spaced(5000)])

interface ClientProtocolSocketOptions {
  readonly retryTransientErrors?: boolean | undefined
  readonly retryPolicy?: Schedule.Schedule<unknown, Socket.SocketError> | undefined
  readonly onTransientError?: ((error: RpcClientError.RpcClientError) => Effect.Effect<void>) | undefined
  readonly pingIntervalMs?: number | undefined
  readonly pingTimeoutMs?: number | undefined
  readonly driftThresholdMs?: number | undefined
  readonly now?: (() => number) | undefined
  readonly isHidden?: (() => boolean) | undefined
  readonly subscribeVisible?: ((listener: () => void) => () => void) | undefined
}

const defaultIsHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden"

const defaultSubscribeVisible = (listener: () => void) => {
  if (typeof document === "undefined") return () => {}
  const onChange = () => {
    if (document.visibilityState === "visible") listener()
  }
  document.addEventListener("visibilitychange", onChange)
  return () => document.removeEventListener("visibilitychange", onChange)
}

/**
 * Per-connection keepalive scoped to one open WebSocket. Resets liveness on *any* incoming
 * server frame (not only `Pong`), avoids killing backgrounded/throttled tabs, and grants a
 * fresh timeout window after timer drift (sleep/freeze) or returning to foreground.
 */
const startKeepalive = (options: {
  readonly writePing: Effect.Effect<void>
  readonly pingIntervalMs: number
  readonly pingTimeoutMs: number
  readonly driftThresholdMs: number
  readonly now: () => number
  readonly isHidden: () => boolean
  readonly subscribeVisible: (listener: () => void) => () => void
}) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const run = Effect.runForkWith(yield* Effect.context<never>())
    const timedOut = Latch.makeUnsafe()
    let lastActivityAt = options.now()
    let awaitingPongSince: number | null = null
    let lastTickAt = lastActivityAt

    const onActivity = () => {
      lastActivityAt = options.now()
      awaitingPongSince = null
    }

    const probe = () => {
      const current = options.now()
      if (awaitingPongSince === null) awaitingPongSince = current
      return options.writePing
    }

    const unsubscribe = options.subscribeVisible(() => {
      const current = options.now()
      lastTickAt = current
      if (current - lastActivityAt < options.pingIntervalMs) return
      // Returning from a backgrounded tab: probe immediately with a fresh timeout window.
      awaitingPongSince = current
      run(options.writePing)
    })
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => unsubscribe())
    )

    yield* Effect.suspend((): Effect.Effect<void> => {
      const current = options.now()
      const tickElapsed = current - lastTickAt
      lastTickAt = current

      // Backgrounded tabs throttle timers aggressively; never time out while hidden.
      if (options.isHidden()) {
        awaitingPongSince = null
        return current - lastActivityAt >= options.pingIntervalMs ? options.writePing : Effect.void
      }

      // A large jump between scheduled ticks indicates tab freeze or OS sleep: probe with a fresh deadline.
      if (tickElapsed > options.pingIntervalMs + options.driftThresholdMs) {
        awaitingPongSince = current
        return options.writePing
      }

      if (awaitingPongSince !== null && current - awaitingPongSince >= options.pingTimeoutMs) {
        return timedOut.open
      }

      if (current - lastActivityAt >= options.pingIntervalMs) {
        return probe()
      }

      return Effect.void
    }).pipe(
      Effect.delay(options.pingIntervalMs),
      Effect.ignore,
      Effect.forever,
      Effect.interruptible,
      Effect.forkScoped
    )

    return { timeout: timedOut.await, onActivity } as const
  })

const makeClientProtocolSocket = (
  options: ClientProtocolSocketOptions = {}
): Effect.Effect<
  RpcClient.Protocol["Service"],
  never,
  Scope.Scope | RpcSerialization.RpcSerialization | Socket.Socket
> =>
  RpcClient.Protocol.make(
    Effect.fnUntraced(function* (writeResponse, clientIds) {
      const socket = yield* Socket.Socket
      const serialization = yield* RpcSerialization.RpcSerialization
      const hooks = yield* Effect.serviceOption(RpcClient.ConnectionHooks)
      const requestClientMap = new Map<string | number, number>()
      const writer = yield* socket.writer

      const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS
      const pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS
      const driftThresholdMs = options.driftThresholdMs ?? DEFAULT_DRIFT_THRESHOLD_MS
      const now = options.now ?? Date.now
      const isHidden = options.isHidden ?? defaultIsHidden
      const subscribeVisible = options.subscribeVisible ?? defaultSubscribeVisible

      let parser = serialization.makeUnsafe()
      let currentError: RpcClientError.RpcClientError | undefined

      const broadcast = (response: RpcMessage.FromServerEncoded) =>
        Effect.forEach(clientIds, (clientId) => writeResponse(clientId, response))
      const broadcastError = (error: RpcClientError.RpcClientError) => {
        currentError = error
        return broadcast({
          _tag: "ClientProtocolError",
          error
        })
      }

      const processData = (data: Uint8Array | string): Effect.Effect<void> => {
        try {
          const responses = parser.decode(data) as Array<RpcMessage.FromServerEncoded>
          if (responses.length === 0) return Effect.void
          let i = 0
          return Effect.whileLoop({
            while: () => i < responses.length,
            body: () => {
              const response = responses[i++]!
              if (response._tag === "Pong") {
                return Effect.void
              }
              if (Object.hasOwn(response, "requestId")) {
                const requestId = (response as RpcMessage.FromServerEncoded & { readonly requestId: string | number })
                  .requestId
                const clientId = requestClientMap.get(requestId)
                if (clientId !== undefined) {
                  if (response._tag === "Exit") {
                    requestClientMap.delete(requestId)
                    requestEnded(requestId)
                  }
                  return writeResponse(clientId, response)
                }
              }
              return broadcast(response)
            },
            step: () => {}
          })
        } catch (defect) {
          return broadcast({
            _tag: "ClientProtocolError",
            error: new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "Error decoding message",
                cause: defect
              })
            })
          })
        }
      }

      const writePing = Effect.suspend(() => {
        const encoded = parser.encode(RpcMessage.constPing)
        return encoded === undefined ? Effect.void : Effect.ignore(writer.write(encoded))
      })

      yield* Effect.suspend(() => {
        parser = serialization.makeUnsafe()
        return Effect.gen(function* () {
          const { pull } = yield* socket.reader
          rpcActivity.opens++
          currentError = undefined
          const keepalive = yield* startKeepalive({
            writePing,
            pingIntervalMs,
            pingTimeoutMs,
            driftThresholdMs,
            now,
            isHidden,
            subscribeVisible
          })
          if (Option.isSome(hooks)) {
            yield* hooks.value.onConnect
          }
          yield* Effect.raceFirst(
            Effect.gen(function* () {
              while (true) {
                const frames = yield* pull
                rpcActivity.frames += frames.length
                keepalive.onActivity()
                for (let i = 0; i < frames.length; i++) {
                  yield* processData(frames[i]!)
                }
              }
            }),
            Effect.flatMap(keepalive.timeout, () =>
              Effect.fail(
                new Socket.SocketError({
                  reason: new Socket.SocketReadError({
                    cause: new Error("ping timeout")
                  })
                })
              )
            )
          )
        }).pipe(Effect.scoped)
      }).pipe(
        Option.isSome(hooks) ? Effect.ensuring(hooks.value.onDisconnect) : identity,
        Effect.tapCause((cause) => {
          clearPendingRequests()
          const error = Cause.findError(cause)
          const hasError = Result.isSuccess(error)
          const rpcError = new RpcClientError.RpcClientError({
            reason: hasError
              ? error.success.reason
              : new RpcClientError.RpcClientDefect({
                  message: "Unknown socket error",
                  cause: Cause.squash(cause)
                })
          })
          if (options.retryTransientErrors && hasError && error.success.reason._tag === "SocketOpenError") {
            return (options.onTransientError?.(rpcError) ?? Effect.void).pipe(
              Effect.ignoreCause({
                log: true,
                message: "RpcClient onTransientError hook failed"
              })
            )
          }
          return broadcastError(rpcError)
        }),
        Effect.retryOrElse(options.retryPolicy ?? defaultRetryPolicy, (error) =>
          broadcastError(new RpcClientError.RpcClientError({ reason: error.reason }))
        ),
        Effect.annotateLogs({
          module: "RpcClient",
          method: "makeClientProtocolSocket"
        }),
        Effect.forkScoped
      )

      return {
        send(clientId, request) {
          if (currentError) {
            return Effect.fail(currentError)
          }
          if (request._tag === "Request") {
            rpcActivity.requests++
            requestClientMap.set(request.id, clientId)
            requestStarted(request.id, request.tag)
          } else if (request._tag === "Interrupt") requestEnded(request.requestId)
          const encoded = parser.encode(request)
          if (encoded === undefined) return Effect.void
          return Effect.orDie(writer.write(encoded))
        },
        supportsAck: true,
        supportsTransferables: false,
        codecFor: serialization.codecFor
      }
    })
  )

export const layerClientProtocolSocket = (
  options?: ClientProtocolSocketOptions
): Layer.Layer<RpcClient.Protocol, never, Socket.Socket | RpcSerialization.RpcSerialization> =>
  Layer.effect(RpcClient.Protocol)(makeClientProtocolSocket(options))
