import { Deferred, Effect, Exit, Fiber, Layer, Queue, Schema, Scope } from "effect"
import { Rpc, RpcClient, RpcGroup, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"
import { describe, expect, it } from "vitest"
import { layerClientProtocolSocket } from "../src/rpcProtocol.ts"

const TestApi = RpcGroup.make(
  Rpc.make("Echo", {
    payload: { value: Schema.String },
    success: Schema.String
  })
)

const makeFakeSocket = () => {
  const sent: Array<string> = []
  let incoming: Queue.Queue<string, Socket.SocketError> | null = null
  let connects = 0
  let closes = 0

  const socket = Socket.make({
    reader: Effect.gen(function* () {
      const scope = yield* Effect.scope
      const queue = yield* Queue.unbounded<string, Socket.SocketError>()
      incoming = queue
      connects += 1
      yield* Scope.addFinalizer(
        scope,
        Effect.gen(function* () {
          closes += 1
          if (incoming === queue) incoming = null
          yield* Queue.fail(queue, new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) }))
        })
      )
      return {
        pull: Queue.take(queue).pipe(Effect.map((frame) => [frame] as const)),
        upgrade: Socket.SocketUpgradeError.unsupported
      }
    }),
    writer: Effect.succeed({
      write: (chunk) =>
        Effect.sync(() => {
          if (typeof chunk === "string") sent.push(chunk)
        }),
      writeAll: (chunks) =>
        Effect.sync(() => {
          for (const chunk of chunks) {
            if (typeof chunk === "string") sent.push(chunk)
          }
        })
    })
  })

  const push = (message: unknown) => {
    if (incoming !== null) {
      Queue.offerUnsafe(incoming, JSON.stringify(message))
    }
  }

  return {
    socket,
    sent,
    push,
    connects: () => connects,
    closes: () => closes
  }
}

const waitUntil = async (check: () => boolean, timeoutMs = 2_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  expect(check()).toBe(true)
}

describe("layerClientProtocolSocket", () => {
  it("treats any incoming server frame as liveness without requiring Pong", async () => {
    const fake = makeFakeSocket()
    const connected = Deferred.makeUnsafe<void>()

    const protocolLayer = layerClientProtocolSocket({
      pingIntervalMs: 30,
      pingTimeoutMs: 60
    }).pipe(
      Layer.provide(Layer.succeed(Socket.Socket)(fake.socket)),
      Layer.provide(Layer.succeed(RpcSerialization.RpcSerialization)(RpcSerialization.json)),
      Layer.provide(
        Layer.succeed(RpcClient.ConnectionHooks)({
          onConnect: Deferred.succeed(connected, undefined).pipe(Effect.asVoid),
          onDisconnect: Effect.void
        })
      )
    )

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* RpcClient.make(TestApi, { flatten: true })
          yield* Deferred.await(connected)

          // Send requests every 25 ms and reply with Exit frames (never Pong) for well past pingTimeoutMs.
          for (let i = 0; i < 6; i++) {
            const call = yield* Effect.forkChild(client("Echo", { value: `msg-${i}` }))
            yield* Effect.promise(() =>
              waitUntil(() => fake.sent.some((frame) => frame.includes(`"value":"msg-${i}"`)))
            )
            const requestFrame = [...fake.sent].reverse().find((frame) => frame.includes(`"value":"msg-${i}"`))!
            const parsed = JSON.parse(requestFrame) as { id: string }
            fake.push({ _tag: "Exit", requestId: parsed.id, exit: { _tag: "Success", value: `ok-${i}` } })
            const reply = yield* Fiber.await(call)
            expect(Exit.isSuccess(reply) && reply.value).toBe(`ok-${i}`)
            yield* Effect.sleep(25)
          }

          expect(fake.closes()).toBe(0)
          expect(fake.connects()).toBe(1)
        })
      ).pipe(Effect.provide(protocolLayer))
    )
  })

  it("times out with ping timeout when the server stays completely silent past pingTimeoutMs", async () => {
    const fake = makeFakeSocket()
    const connected = Deferred.makeUnsafe<void>()

    const protocolLayer = layerClientProtocolSocket({
      pingIntervalMs: 25,
      pingTimeoutMs: 55
    }).pipe(
      Layer.provide(Layer.succeed(Socket.Socket)(fake.socket)),
      Layer.provide(Layer.succeed(RpcSerialization.RpcSerialization)(RpcSerialization.json)),
      Layer.provide(
        Layer.succeed(RpcClient.ConnectionHooks)({
          onConnect: Deferred.succeed(connected, undefined).pipe(Effect.asVoid),
          onDisconnect: Effect.void
        })
      )
    )

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* RpcClient.make(TestApi, { flatten: true })
          yield* Deferred.await(connected)

          const outcome = yield* Effect.exit(client("Echo", { value: "stuck" }))
          expect(Exit.isFailure(outcome)).toBe(true)
          if (Exit.isFailure(outcome)) {
            const error = outcome.cause.reasons[0]
            expect(error?._tag).toBe("Fail")
            if (error?._tag === "Fail") {
              expect(error.error._tag).toBe("RpcClientError")
              expect(error.error.reason._tag).toBe("SocketReadError")
            }
          }
          expect(fake.closes()).toBeGreaterThanOrEqual(1)
        })
      ).pipe(Effect.provide(protocolLayer))
    )
  })

  it("does not time out while the tab is hidden and probes cleanly on visibility resume", async () => {
    const fake = makeFakeSocket()
    const connected = Deferred.makeUnsafe<void>()
    let hidden = true
    let onVisible: (() => void) | null = null

    const protocolLayer = layerClientProtocolSocket({
      pingIntervalMs: 25,
      pingTimeoutMs: 50,
      isHidden: () => hidden,
      subscribeVisible: (listener) => {
        onVisible = listener
        return () => {
          onVisible = null
        }
      }
    }).pipe(
      Layer.provide(Layer.succeed(Socket.Socket)(fake.socket)),
      Layer.provide(Layer.succeed(RpcSerialization.RpcSerialization)(RpcSerialization.json)),
      Layer.provide(
        Layer.succeed(RpcClient.ConnectionHooks)({
          onConnect: Deferred.succeed(connected, undefined).pipe(Effect.asVoid),
          onDisconnect: Effect.void
        })
      )
    )

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* RpcClient.make(TestApi, { flatten: true })
          yield* Deferred.await(connected)

          // Stay hidden well past pingTimeoutMs with zero server replies.
          yield* Effect.sleep(150)
          expect(fake.closes()).toBe(0)

          // Return to foreground: keepalive sends an immediate probe Ping and stays healthy when Pong arrives.
          const before = fake.sent.filter((frame) => frame.includes('"Ping"')).length
          hidden = false
          onVisible?.()
          yield* Effect.promise(() =>
            waitUntil(() => fake.sent.filter((frame) => frame.includes('"Ping"')).length > before)
          )
          fake.push({ _tag: "Pong" })
          yield* Effect.sleep(40)
          expect(fake.closes()).toBe(0)
        })
      ).pipe(Effect.provide(protocolLayer))
    )
  })

  it("grants a fresh probe window after timer drift instead of closing immediately", async () => {
    const fake = makeFakeSocket()
    const connected = Deferred.makeUnsafe<void>()
    let clock = 1_000

    const protocolLayer = layerClientProtocolSocket({
      pingIntervalMs: 25,
      pingTimeoutMs: 60,
      driftThresholdMs: 50,
      now: () => clock
    }).pipe(
      Layer.provide(Layer.succeed(Socket.Socket)(fake.socket)),
      Layer.provide(Layer.succeed(RpcSerialization.RpcSerialization)(RpcSerialization.json)),
      Layer.provide(
        Layer.succeed(RpcClient.ConnectionHooks)({
          onConnect: Deferred.succeed(connected, undefined).pipe(Effect.asVoid),
          onDisconnect: Effect.void
        })
      )
    )

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* RpcClient.make(TestApi, { flatten: true })
          yield* Deferred.await(connected)

          // Advance the synthetic clock by 30 ms so the first Ping fires and sets awaitingPongSince.
          clock += 30
          yield* Effect.promise(() => waitUntil(() => fake.sent.some((frame) => frame.includes('"Ping"'))))

          // Simulate a 60-second OS sleep / background freeze before the next tick fires.
          const pingsBeforeWake = fake.sent.filter((frame) => frame.includes('"Ping"')).length
          clock += 60_000
          yield* Effect.promise(() =>
            waitUntil(() => fake.sent.filter((frame) => frame.includes('"Ping"')).length > pingsBeforeWake)
          )
          // Socket was NOT closed on the drifted tick; answering the fresh probe keeps it alive.
          expect(fake.closes()).toBe(0)
          fake.push({ _tag: "Pong" })
          clock += 30
          yield* Effect.sleep(40)
          expect(fake.closes()).toBe(0)
        })
      ).pipe(Effect.provide(protocolLayer))
    )
  })
})
