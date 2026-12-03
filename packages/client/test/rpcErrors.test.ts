import { Cause } from "effect"
import { RpcClientError } from "effect/rpc"
import { Socket } from "effect/socket"
import { describe, expect, it, vi } from "vitest"
import { describeCause, logTransportCause } from "../src/errors.ts"
import { makeConnectionTracker } from "../src/rpcConnection.ts"

const INTERNAL_LEAK =
  /\b(?:StorageError|RpcClientError|ServerError|Unhandled(?:PromiseRejection)?|TypeError):?|\bat (?:async )?\S+ \([^\n]+:\d+:\d+\)/

describe("RpcClientError descriptions", () => {
  it("describes WebSocket close codes and safe close reasons without leaking internals", () => {
    const unexpected = describeCause(
      Cause.fail(new RpcClientError.RpcClientError({ reason: new Socket.SocketCloseError({ code: 1006 }) }))
    )
    expect(unexpected.tag).toBe("RpcClientError")
    expect(unexpected.reason).toBe("SocketCloseError")
    expect(unexpected.message).toBe(
      "Can't reach the server (connection closed unexpectedly, code 1006). Check that it's running."
    )
    expect(unexpected.message).not.toMatch(INTERNAL_LEAK)

    const withReason = describeCause(
      Cause.fail(
        new RpcClientError.RpcClientError({
          reason: new Socket.SocketCloseError({ code: 1001, closeReason: "proxy restart" })
        })
      )
    )
    expect(withReason.message).toBe(
      "Can't reach the server (server restarting or going away, code 1001: proxy restart). Check that it's running."
    )

    const unsafeReason = describeCause(
      Cause.fail(
        new RpcClientError.RpcClientError({
          reason: new Socket.SocketCloseError({ code: 1011, closeReason: "TypeError: boom at foo (a.ts:1:2)" })
        })
      )
    )
    expect(unsafeReason.message).toBe(
      "Can't reach the server (server encountered an unexpected error, code 1011). Check that it's running."
    )
    expect(unsafeReason.message).not.toMatch(INTERNAL_LEAK)
  })

  it("distinguishes keepalive ping timeouts, open failures, write failures, and decode defects", () => {
    const pingTimeout = describeCause(
      Cause.fail(
        new RpcClientError.RpcClientError({
          reason: new Socket.SocketReadError({ cause: new Error("ping timeout") })
        })
      )
    )
    expect(pingTimeout.message).toBe(
      "Can't reach the server (connection timed out waiting for server keepalive). Check that it's running."
    )

    const openTimeout = describeCause(
      Cause.fail(
        new RpcClientError.RpcClientError({
          reason: new Socket.SocketOpenError({ kind: "Timeout", cause: new Error('timeout waiting for "open"') })
        })
      )
    )
    expect(openTimeout.message).toBe(
      "Can't reach the server (timed out opening the WebSocket connection). Check that it's running."
    )

    const openUnknown = describeCause(
      Cause.fail(
        new RpcClientError.RpcClientError({
          reason: new Socket.SocketOpenError({ kind: "Unknown", cause: new Error("failed") })
        })
      )
    )
    expect(openUnknown.message).toBe(
      "Can't reach the server (could not open the WebSocket connection). Check that it's running."
    )

    const writeError = describeCause(
      Cause.fail(
        new RpcClientError.RpcClientError({
          reason: new Socket.SocketWriteError({ cause: new Error("closed") })
        })
      )
    )
    expect(writeError.message).toBe(
      "Can't reach the server (failed to send the request over the WebSocket). Check that it's running."
    )

    const decodeDefect = describeCause(
      Cause.fail(
        new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({
            message: "Error decoding message",
            cause: new SyntaxError("bad")
          })
        })
      )
    )
    expect(decodeDefect.message).toBe(
      "Can't reach the server (received an unreadable message from the server). Check that it's running."
    )
  })

  it("logs each distinct RpcClientError once via console.warn", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const error = new RpcClientError.RpcClientError({ reason: new Socket.SocketCloseError({ code: 1006 }) })
      logTransportCause(Cause.fail(error))
      logTransportCause(Cause.fail(error))
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith("[dreamspan] RPC transport error:", "SocketCloseError", error.reason)
    } finally {
      warn.mockRestore()
    }
  })
})

describe("makeConnectionTracker", () => {
  it("resolves immediately when connected or still opening for the first time", async () => {
    const tracker = makeConnectionTracker()
    const serverAnswers = vi.fn(async () => true)
    expect(await tracker.waitForReconnect({ serverAnswers })).toEqual({ ready: true })
    tracker.onConnect()
    expect(await tracker.waitForReconnect({ serverAnswers })).toEqual({ ready: true })
    expect(serverAnswers).not.toHaveBeenCalled()
  })

  it("waits for reconnect when disconnected and wakes all callers on onConnect", async () => {
    const tracker = makeConnectionTracker()
    tracker.onConnect()
    tracker.onDisconnect()
    const serverAnswers = vi.fn(async () => true)

    const first = tracker.waitForReconnect({ serverAnswers, timeoutMs: 5_000 })
    const second = tracker.waitForReconnect({ serverAnswers, timeoutMs: 5_000 })
    expect(serverAnswers).toHaveBeenCalledTimes(1)

    tracker.onConnect()
    expect(await first).toEqual({ ready: true })
    expect(await second).toEqual({ ready: true })
  })

  it("fails fast when /healthz does not answer and respects cooldown within the same disconnect episode", async () => {
    let clock = 1_000
    const tracker = makeConnectionTracker(() => clock)
    tracker.onConnect()
    tracker.onDisconnect()

    const serverAnswers = vi.fn(async () => false)
    const first = await tracker.waitForReconnect({ serverAnswers, timeoutMs: 5_000, cooldownMs: 5_000 })
    expect(first).toEqual({ ready: false, fallbackError: null })
    expect(serverAnswers).toHaveBeenCalledTimes(1)

    // Subsequent calls in the same outage during cooldown fail immediately without probing /healthz again.
    clock += 1_000
    const second = await tracker.waitForReconnect({ serverAnswers, timeoutMs: 5_000, cooldownMs: 5_000 })
    expect(second).toEqual({ ready: false, fallbackError: null })
    expect(serverAnswers).toHaveBeenCalledTimes(1)

    // After cooldown expires, a manual retry probes again and can succeed if the socket reconnects.
    clock += 5_000
    const thirdPromise = tracker.waitForReconnect({
      serverAnswers: async () => true,
      timeoutMs: 5_000,
      cooldownMs: 5_000
    })
    tracker.onConnect()
    expect(await thirdPromise).toEqual({ ready: true })
  })

  it("returns the captured transient error if the initial connect never succeeded", async () => {
    const tracker = makeConnectionTracker()
    const openError = new RpcClientError.RpcClientError({
      reason: new Socket.SocketOpenError({ kind: "Unknown", cause: new Error("blocked") })
    })
    tracker.onTransientError(openError)
    const outcome = await tracker.waitForReconnect({ serverAnswers: async () => false, timeoutMs: 5_000 })
    expect(outcome).toEqual({ ready: false, fallbackError: openError })
  })
})
