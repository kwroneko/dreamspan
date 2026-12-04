import { RpcClientError } from "effect/rpc"
import { Socket } from "effect/socket"

type ConnectionStatus = "connecting" | "connected" | "disconnected"

type ReconnectResult =
  { readonly ready: true } | { readonly ready: false; readonly fallbackError: RpcClientError.RpcClientError | null }

interface WaitForReconnectOptions {
  /** Whether the server still answers plain HTTP health checks. */
  readonly serverAnswers: () => Promise<boolean>
  readonly timeoutMs?: number | undefined
  readonly cooldownMs?: number | undefined
}

const DEFAULT_RECONNECT_TIMEOUT_MS = 15_000
const DEFAULT_RECONNECT_COOLDOWN_MS = 5_000

/**
 * Tracks the RPC WebSocket's connection state so actions (`useAction`) can wait briefly
 * for a transient reconnect before sending, instead of failing immediately against
 * `RpcClient`'s stored disconnect error. Because waiting happens strictly before the
 * request is written to the socket, non-idempotent writes are never duplicated.
 */
export const makeConnectionTracker = (now: () => number = Date.now) => {
  let status: ConnectionStatus = "connecting"
  let connectedOnce = false
  let disconnectEpisode = 0
  let lastTransientError: RpcClientError.RpcClientError | null = null
  let lastFailedWait: { readonly episode: number; readonly at: number } | null = null
  let activeWait: { readonly episode: number; readonly promise: Promise<ReconnectResult> } | null = null
  const onConnectListeners = new Set<() => void>()

  const fallbackError = (): RpcClientError.RpcClientError | null => {
    if (connectedOnce) return null
    return (
      lastTransientError ??
      new RpcClientError.RpcClientError({
        reason: new Socket.SocketOpenError({
          kind: "Timeout",
          cause: new Error("timeout waiting for reconnect")
        })
      })
    )
  }

  const markDisconnected = () => {
    if (status === "disconnected") return
    status = "disconnected"
    disconnectEpisode += 1
    lastFailedWait = null
  }

  const onConnect = () => {
    status = "connected"
    connectedOnce = true
    lastTransientError = null
    lastFailedWait = null
    activeWait = null
    for (const listener of [...onConnectListeners]) listener()
  }

  const onDisconnect = () => {
    markDisconnected()
  }

  const onTransientError = (error: RpcClientError.RpcClientError) => {
    lastTransientError = error
    markDisconnected()
  }

  const waitForReconnect = ({
    serverAnswers,
    timeoutMs = DEFAULT_RECONNECT_TIMEOUT_MS,
    cooldownMs = DEFAULT_RECONNECT_COOLDOWN_MS
  }: WaitForReconnectOptions): Promise<ReconnectResult> => {
    if (status !== "disconnected") return Promise.resolve({ ready: true })
    const episode = disconnectEpisode
    if (activeWait !== null && activeWait.episode === episode) return activeWait.promise
    if (lastFailedWait !== null && lastFailedWait.episode === episode && now() - lastFailedWait.at < cooldownMs) {
      return Promise.resolve({ ready: false, fallbackError: fallbackError() })
    }

    const promise = new Promise<ReconnectResult>((resolve) => {
      let settled = false
      const finish = (ready: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        onConnectListeners.delete(connected)
        if (activeWait?.promise === promise) activeWait = null
        if (!ready && disconnectEpisode === episode && status === "disconnected") {
          lastFailedWait = { episode, at: now() }
        }
        resolve(ready ? { ready: true } : { ready: false, fallbackError: fallbackError() })
      }
      const connected = () => finish(true)
      onConnectListeners.add(connected)
      const timer = setTimeout(() => finish(false), timeoutMs)
      void serverAnswers().then(
        (answers) => {
          if (!answers) finish(false)
        },
        () => finish(false)
      )
    })

    activeWait = { episode, promise }
    return promise
  }

  return {
    status: () => status,
    onConnect,
    onDisconnect,
    onTransientError,
    waitForReconnect
  }
}

export const rpcConnection = makeConnectionTracker()
