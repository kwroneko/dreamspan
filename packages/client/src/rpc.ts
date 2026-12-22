import { TransportApi, TransportJson, type TransportRpcs } from "@dreamspan/shared/transportApi.ts"
import { Cause, Effect, Layer } from "effect"
import { AtomRpc } from "effect/reactivity"
import { RpcClient, type RpcGroup } from "effect/rpc"
import { Socket } from "effect/socket"
import { logTransportCause } from "./errors.ts"
import { rpcConnection } from "./rpcConnection.ts"
import { layerClientProtocolSocket } from "./rpcProtocol.ts"

const url = Effect.sync(() => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/rpc`)

// Inferring the RPC union from the group itself is too deep for TypeScript at this many RPCs (TS2589);
// `TransportRpcs` reads it off the group's `requests` instead, as the e2e and perf clients do.
const group: RpcGroup.RpcGroup<TransportRpcs> = TransportApi

/** The one connection to the server. Reconnects on transient socket errors. */
export class AppClient extends AtomRpc.Service<AppClient>()("rp/AppClient", {
  group,
  protocol: layerClientProtocolSocket({
    retryTransientErrors: true,
    onTransientError: (error) =>
      Effect.sync(() => {
        rpcConnection.onTransientError(error)
        logTransportCause(Cause.fail(error))
      })
  }).pipe(
    Layer.provide(Socket.layerWebSocket(url, { openTimeout: "20 seconds" })),
    Layer.provide(
      Layer.succeed(Socket.WebSocketConstructor)((address, options) => {
        if (options !== undefined && typeof options !== "string" && !Array.isArray(options))
          throw new TypeError("WebSocket client options are not supported by the browser")
        return new WebSocket(address, options)
      })
    ),
    Layer.provide(
      Layer.succeed(RpcClient.ConnectionHooks)({
        // Runs after the socket protocol clears its disconnect error, so listeners can send at once.
        onConnect: Effect.sync(() => {
          rpcConnection.onConnect()
          window.dispatchEvent(new Event("rp:connected"))
        }),
        onDisconnect: Effect.sync(() => {
          rpcConnection.onDisconnect()
          // What only a fresh answer may show goes at once (agent/ScriptScratch.tsx).
          window.dispatchEvent(new Event("rp:disconnected"))
        })
      })
    ),
    Layer.provide(TransportJson)
  )
}) {}
